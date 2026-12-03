import { Router } from "express";
import { desc, eq, isNotNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { db as dbType } from "../db/client.js";
import { bookingPayments, bookings, items, users, type BookingRow } from "../db/schema.js";
import { requireAuth } from "../auth/require-auth.js";
import { requireAdmin } from "../auth/require-admin.js";
import { createAdminUsersRouter } from "./users.js";
import { validateBody, packetaUnavailable } from "../http.js";
import { adminCompleteBooking, clearNeedsAttention } from "../bookings/transitions.js";
import { loadPayment, type BookingDeps, type ParcelDeps } from "../bookings/rental-fee.js";
import { cancelBooking } from "../bookings/cancel.js";
import { dropoffLeg, dropoffLegOf, returnLeg, returnLegOf } from "../bookings/packets.js";
import { BLOCKING_STATUSES, type CloseReason } from "../bookings/statuses.js";
import type { PaymentProvider } from "../payments/payment-provider.js";
import type { PacketProvider } from "../packeta/packet-provider.js";
import type { Mailer } from "../mail/mailer.js";
import { notifyCancelled, notifyRentalCompleted } from "../bookings/notify.js";

const lenders = alias(users, "lender");
const customers = alias(users, "customer");

export interface AdminBooking {
  id: string;
  status: string;
  reason: string | null;
  message: string | null;
  flaggedAt: string | null;
  itemTitle: string;
  lender: { name: string | null; email: string };
  customer: { name: string | null; email: string };
  paymentError: string | null;
  packetError: string | null;
  charged: boolean;
}

const idParamSchema = z.uuid();

const resolveBodySchema = z.object({ action: z.enum(["complete", "cancel", "clear"]) });

// Administrator resolve: complete a booking past handover; cancel any open booking (pending to returning).
const COMPLETE_FROM_STATUSES = ["handed_over", "active", "returning"] as const;
const CANCEL_FROM_STATUSES = BLOCKING_STATUSES;

const ADMIN_CANCEL_REASON: CloseReason = "cancelled_by_lendly";

// Admins only; anyone else gets 404, so the endpoints aren't disclosed.
export function createAdminRouter(
  db: typeof dbType,
  mailer: Mailer,
  paymentProvider: PaymentProvider,
  packetProvider: PacketProvider,
): Router {
  const router = Router();
  const deps: BookingDeps = { db, provider: paymentProvider, mailer };
  const parcelCancelDeps: ParcelDeps = { ...deps, packetProvider };

  // An admin cancel tells both parties.
  const notifyAdminCancelled = (booking: BookingRow, charged: boolean) =>
    notifyCancelled(deps, booking, ["customer", "lender"], ADMIN_CANCEL_REASON, { charged });

  router.use(requireAuth(db), requireAdmin(db));
  router.use("/users", createAdminUsersRouter(db));

  router.get("/bookings", async (_req, res) => {
    const rows = await db
      .select({
        booking: bookings,
        itemTitle: items.title,
        lender: { name: lenders.name, email: lenders.email },
        customer: { name: customers.name, email: customers.email },
        dropoffError: dropoffLeg.error,
        returnError: returnLeg.error,
        paymentError: bookingPayments.error,
        capturedAt: bookingPayments.capturedAt,
      })
      .from(bookings)
      .innerJoin(items, eq(items.id, bookings.itemId))
      .innerJoin(lenders, eq(lenders.id, bookings.lenderId))
      .innerJoin(customers, eq(customers.id, bookings.customerId))
      .innerJoin(bookingPayments, eq(bookingPayments.bookingId, bookings.id))
      .leftJoin(dropoffLeg, dropoffLegOf)
      .leftJoin(returnLeg, returnLegOf)
      .where(isNotNull(bookings.needsAttentionAt))
      .orderBy(desc(bookings.needsAttentionAt));
    const list: AdminBooking[] = rows.map(
      ({ booking, itemTitle, lender, customer, dropoffError, returnError, paymentError, capturedAt }) => ({
        id: booking.id,
        status: booking.status,
        reason: booking.needsAttentionReason,
        message: booking.problemMessage,
        flaggedAt: booking.needsAttentionAt?.toISOString() ?? null,
        itemTitle,
        lender,
        customer,
        paymentError,
        // The return leg runs only after the drop-off leg succeeded, so its error is the latest.
        packetError: returnError ?? dropoffError,
        charged: capturedAt !== null,
      }),
    );
    res.status(200).json({ bookings: list });
  });

  router.post("/bookings/:id/resolve", validateBody(resolveBodySchema), async (req, res) => {
    const parsedId = idParamSchema.safeParse(req.params.id);
    if (!parsedId.success) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }
    const { action } = req.body as z.infer<typeof resolveBodySchema>;

    const [booking] = await db.select().from(bookings).where(eq(bookings.id, parsedId.data));
    if (!booking) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }

    if (action === "clear") {
      const updated = await clearNeedsAttention(deps, booking.id);
      res.status(200).json({ booking: updated });
      return;
    }

    if (action === "complete") {
      if (!(COMPLETE_FROM_STATUSES as readonly string[]).includes(booking.status)) {
        res.status(409).json({ error: "This booking can't be completed from its current status" });
        return;
      }
      const result = await adminCompleteBooking(deps, booking.id, COMPLETE_FROM_STATUSES);
      if (!result.ok && result.code === "not_charged") {
        res.status(409).json({
          error: "The card hasn't been charged yet — use Cancel to release the hold, or Clear to retry the charge",
        });
        return;
      }
      if (!result.ok) {
        res.status(409).json({ error: "This booking can't be completed from its current status" });
        return;
      }
      await notifyRentalCompleted(deps, result.booking);
      res.status(200).json({ booking: result.booking });
      return;
    }

    // action === "cancel"
    if (!(CANCEL_FROM_STATUSES as readonly string[]).includes(booking.status)) {
      res.status(409).json({ error: "This booking can't be canceled from its current status" });
      return;
    }
    // A captured booking can be canceled too: no release, never transferred; the charge is refunded
    // by hand in Stripe. A paid parcel booking still goes through the Packeta arbiter.
    const result = await cancelBooking(parcelCancelDeps, booking, ADMIN_CANCEL_REASON, {
      from: CANCEL_FROM_STATUSES,
      clearNeedsAttention: true,
    });
    if (!result.ok) {
      switch (result.code) {
        case "already_shipped":
          res.status(409).json({ error: "The lender has already shipped this item", code: "already_shipped" });
          return;
        case "unavailable":
          packetaUnavailable(res);
          return;
        case "no_longer_paid":
          res.status(409).json({ error: "This booking can no longer be canceled" });
          return;
        case "changed":
          res.status(409).json({ error: "This booking can't be canceled from its current status" });
          return;
      }
    }
    const updated = result.booking;
    const { capturedAt } = await loadPayment(db, updated.id);
    await notifyAdminCancelled(updated, capturedAt !== null);
    res
      .status(200)
      .json(
        capturedAt
          ? { booking: updated, note: "The rental fee was already captured: refund the charge manually in Stripe." }
          : { booking: updated },
      );
  });

  return router;
}
