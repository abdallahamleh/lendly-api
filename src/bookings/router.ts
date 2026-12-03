import { Router, type Request, type Response } from "express";
import { eq, inArray, desc, asc } from "drizzle-orm";
import { z } from "zod";
import type { db as dbType } from "../db/client.js";
import { bookingPayments, bookings, items, users, type BookingRow } from "../db/schema.js";
import { requireAuth, type AuthedRequest } from "../auth/require-auth.js";
import { toPublicBookings, toPublicBooking } from "./booking-response.js";
import { sendRequestAcceptedEmail, sendBookingRejectedEmail, fireAndForget, type Mailer } from "../mail/mailer.js";
import { notifyCancelled, notifyAdminIfFlagged, notifyRentalCompleted, notifyRentalStarted } from "./notify.js";
import { noNul, NO_NUL_MESSAGE, packetaUnavailable, paymentProviderUnavailable } from "../http.js";
import { applyCheckoutCompleted, startCheckout } from "./checkout.js";
import type { BookingDeps, ParcelDeps } from "./rental-fee.js";
import {
  acceptBooking,
  closeBooking,
  reportProblem,
  tapHandover,
  markReturned,
  markReceivedBack,
} from "./transitions.js";
import {
  CANCELLABLE_STATUSES,
  MAX_PROBLEM_MESSAGE_LENGTH,
  MAX_REVIEW_COMMENT_LENGTH,
  PAYMENT_WINDOW_MS,
  isProblemReport,
  type BookingRole,
  type CloseReason,
} from "./statuses.js";
import { cancelBooking } from "./cancel.js";
import { leaveReview } from "./review.js";
import { loadPacket } from "./packets.js";
import { applySimulationStep, loadMockStatuses, nextSimulationStep } from "./simulate-parcel.js";
import type { PaymentProvider } from "../payments/payment-provider.js";
import type { PacketProvider } from "../packeta/packet-provider.js";

const idParamSchema = z.uuid();

const packetLabelLegSchema = z.enum(["dropoff", "return"]);

const reportProblemSchema = z.object({
  message: z.string().refine(noNul, NO_NUL_MESSAGE).trim().max(MAX_PROBLEM_MESSAGE_LENGTH).nullish(),
});

const reviewSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().refine(noNul, NO_NUL_MESSAGE).trim().max(MAX_REVIEW_COMMENT_LENGTH).nullish(),
});

function reviewBodyError(issue: z.core.$ZodIssue): string {
  if (issue.path[0] === "rating") return "The rating must be a whole number from 1 to 5";
  if (issue.code === "too_big") return `The comment can be at most ${MAX_REVIEW_COMMENT_LENGTH} characters`;
  if (issue.code === "custom") return NO_NUL_MESSAGE;
  return "Invalid request body";
}

export function createBookingsRouter(
  db: typeof dbType,
  mailer: Mailer,
  paymentProvider: PaymentProvider,
  packetProvider: PacketProvider,
): Router {
  const router = Router();
  const deps: BookingDeps = { db, provider: paymentProvider, mailer };
  // The Packeta arbiter's deps (shared with the sweep).
  const parcelCancelDeps: ParcelDeps = { ...deps, packetProvider };

  // GET /mine (customer) and GET /incoming (lender), newest first.
  function listBookings(column: typeof bookings.customerId | typeof bookings.lenderId) {
    return async (req: Request, res: Response) => {
      const { userId } = req as AuthedRequest;
      const rows = await db
        .select()
        .from(bookings)
        .where(eq(column, userId))
        .orderBy(desc(bookings.createdAt), asc(bookings.id));
      res.status(200).json({ bookings: await toPublicBookings(db, rows, userId) });
    };
  }

  router.get("/mine", requireAuth(db), listBookings(bookings.customerId));
  router.get("/incoming", requireAuth(db), listBookings(bookings.lenderId));

  // Shared preamble for the /:id routes: 404 for a bad id or missing row (null = response sent).
  async function loadBookingForUser(req: Request, res: Response) {
    const { userId } = req as AuthedRequest;
    const parsedId = idParamSchema.safeParse(req.params.id);
    const [booking] = parsedId.success ? await db.select().from(bookings).where(eq(bookings.id, parsedId.data)) : [];
    if (!booking) {
      res.status(404).json({ error: "Booking not found" });
      return null;
    }
    const role: BookingRole | null =
      booking.customerId === userId ? "customer" : booking.lenderId === userId ? "lender" : null;
    return { booking, role, userId };
  }

  router.get("/:id/packet-label", requireAuth(db), async (req, res) => {
    const loaded = await loadBookingForUser(req, res);
    if (!loaded) return;
    const { booking, role, userId } = loaded;
    // A stranger gets 404, not 403: the label route doesn't confirm the booking exists.
    if (!role) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }
    const parsedLeg = packetLabelLegSchema.safeParse(req.query.leg);
    if (!parsedLeg.success) {
      res.status(400).json({ error: "leg must be 'dropoff' or 'return'" });
      return;
    }
    const leg = parsedLeg.data;
    if (leg === "dropoff" && booking.lenderId !== userId) {
      res.status(403).json({ error: "Only the lender can download the drop-off label" });
      return;
    }
    if (leg === "return" && booking.customerId !== userId) {
      res.status(403).json({ error: "Only the customer can download the return label" });
      return;
    }
    if ((leg === "dropoff" && booking.status !== "paid") || (leg === "return" && booking.status !== "active")) {
      res.status(409).json({ error: "This booking's shipment is no longer active" });
      return;
    }
    const packetId = (await loadPacket(db, booking.id, leg))?.packetId;
    if (!packetId) {
      res.status(404).json({ error: "No packet for this leg yet" });
      return;
    }
    let pdf: Buffer;
    try {
      pdf = await packetProvider.getLabelPdf(packetId);
    } catch (err) {
      console.error(`[packeta] Failed to fetch ${leg} label for booking ${booking.id}:`, err);
      packetaUnavailable(res);
      return;
    }
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="lendly-${leg}-label-${booking.id}.pdf"`);
    res.status(200).send(pdf);
  });

  router.post("/:id/accept", requireAuth(db), async (req, res) => {
    const loaded = await loadBookingForUser(req, res);
    if (!loaded) return;
    const { booking, role, userId } = loaded;
    if (role !== "lender") {
      res.status(403).json({ error: "Not your listing" });
      return;
    }
    const [item] = await db.select().from(items).where(eq(items.id, booking.itemId));
    const [lenderRow] = await db.select().from(users).where(eq(users.id, userId));
    // A lender who can't be paid can't take bookings (same rule as requesting).
    if (!lenderRow?.stripePayoutsEnabled) {
      res
        .status(409)
        .json({ error: "Finish setting up payouts in Settings before accepting", code: "lender_not_payout_ready" });
      return;
    }
    if (item?.handoverMethod === "box_fitting") {
      if (!lenderRow.packetaDefaultPickupPointId) {
        res
          .status(409)
          .json({ error: "Set your return Z-BOX in Settings first", code: "packeta_pickup_point_required" });
        return;
      }
    }

    const result = await acceptBooking(deps, booking.id, userId);
    if (!result.ok) {
      if (result.code === "not_found") {
        res.status(404).json({ error: "Booking not found" });
        return;
      }
      if (result.code === "too_many_unpaid") {
        res.status(409).json({ error: "This customer already has too many unpaid bookings", code: "too_many_unpaid" });
        return;
      }
      const errorByCode: Record<Exclude<typeof result.code, "not_found" | "too_many_unpaid">, string> = {
        not_pending: "This booking is no longer pending",
        item_unavailable: "This item is no longer available",
        item_taken: "This item was just accepted for another request",
      };
      res.status(409).json({ error: errorByCode[result.code] });
      return;
    }

    const publicBooking = await toPublicBooking(db, result.booking, userId);

    // Emails after commit, fire-and-forget: a mail failure must not fail the accept.
    if (item) {
      const recipients = await db
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(inArray(users.id, [result.booking.customerId, ...result.declined.map((b) => b.customerId)]));
      const emailById = new Map(recipients.map((u) => [u.id, u.email]));

      const acceptedEmail = emailById.get(result.booking.customerId);
      if (acceptedEmail) {
        const deadline = new Date(result.booking.acceptedAt!.getTime() + PAYMENT_WINDOW_MS);
        fireAndForget(
          sendRequestAcceptedEmail(mailer, acceptedEmail, item.title, deadline, result.booking.id),
          "request-accepted",
        );
      }
      for (const declinedBooking of result.declined) {
        const declinedEmail = emailById.get(declinedBooking.customerId);
        if (declinedEmail) {
          fireAndForget(
            sendBookingRejectedEmail(mailer, declinedEmail, item.title, "other_request_accepted"),
            "booking-rejected",
          );
        }
      }
    }

    res.status(200).json({ booking: publicBooking });
  });

  router.post("/:id/reject", requireAuth(db), async (req, res) => {
    const loaded = await loadBookingForUser(req, res);
    if (!loaded) return;
    const { booking, role, userId } = loaded;
    if (role !== "lender") {
      res.status(403).json({ error: "Not your listing" });
      return;
    }

    const updated = await closeBooking(deps, booking.id, ["pending"], "rejected", "declined");
    if (!updated) {
      res.status(409).json({ error: "This booking is no longer pending" });
      return;
    }

    const publicBooking = await toPublicBooking(db, updated, userId);
    const [customer] = await db.select({ email: users.email }).from(users).where(eq(users.id, updated.customerId));
    if (customer?.email) {
      fireAndForget(
        sendBookingRejectedEmail(mailer, customer.email, publicBooking.item.title, "declined"),
        "booking-rejected",
      );
    }
    res.status(200).json({ booking: publicBooking });
  });

  router.post("/:id/cancel", requireAuth(db), async (req, res) => {
    const loaded = await loadBookingForUser(req, res);
    if (!loaded) return;
    const { booking, role, userId } = loaded;
    if (!role) {
      res.status(403).json({ error: "Not your booking" });
      return;
    }

    const reason: CloseReason = role === "customer" ? "cancelled_by_customer" : "cancelled_by_lender";

    if (!(CANCELLABLE_STATUSES as readonly string[]).includes(booking.status)) {
      res.status(409).json({ error: "This booking can no longer be canceled" });
      return;
    }
    // A lender answers a request with Decline, never Cancel.
    if (role === "lender" && booking.status === "pending") {
      res.status(409).json({ error: "Decline the request instead" });
      return;
    }

    const result = await cancelBooking(parcelCancelDeps, booking, reason, { from: CANCELLABLE_STATUSES });
    if (!result.ok) {
      if (result.code === "unavailable") {
        packetaUnavailable(res);
        return;
      }
      const [current] = await db.select().from(bookings).where(eq(bookings.id, booking.id));
      // The other party's cancel or the sweep may have just won: say "shipped" only if still paid.
      if (result.code === "already_shipped" && current?.status === "paid") {
        res.status(409).json({ error: "The lender has already shipped this item", code: "already_shipped" });
        return;
      }
      res.status(409).json({ error: "This booking changed. Refresh and try again." });
      return;
    }
    const updated = result.booking;

    // A party cancel tells only the counterparty.
    await notifyCancelled(deps, updated, [role === "customer" ? "lender" : "customer"], reason);

    res.status(200).json({ booking: await toPublicBooking(db, updated, userId) });
  });

  // Demo mode: moves the booking's mock Packeta packet one step; the sweep then reacts as to a real status.
  router.post("/:id/simulate-parcel", requireAuth(db), async (req, res) => {
    const loaded = await loadBookingForUser(req, res);
    if (!loaded) return;
    const { booking, role, userId } = loaded;
    if (!role) {
      res.status(403).json({ error: "Not your booking" });
      return;
    }
    const [item] = await db.select().from(items).where(eq(items.id, booking.itemId));
    if (!item || item.handoverMethod !== "box_fitting") {
      res.status(409).json({ error: "This booking is not a parcel booking", code: "not_parcel" });
      return;
    }
    const step = nextSimulationStep(booking, item.handoverMethod, userId, await loadMockStatuses(db, booking.id));
    if (!step || !(await applySimulationStep(db, booking.id, step))) {
      res.status(409).json({ error: "Nothing to simulate right now", code: "already_simulated" });
      return;
    }
    res.status(200).json({ step });
  });

  // Parcel bookings move by Packeta status, not taps (null = response sent).
  async function requireInPersonItem(booking: BookingRow, res: Response) {
    const [item] = await db.select().from(items).where(eq(items.id, booking.itemId));
    if (!item) {
      res.status(404).json({ error: "Booking not found" });
      return null;
    }
    if (item.handoverMethod === "box_fitting") {
      res.status(409).json({ error: "This item's handover is tracked via Packeta" });
      return null;
    }
    return item;
  }

  // 409 text for a failed tap, based on the booking's actual status.
  function handoverNotAvailableMessage(status: string): string {
    switch (status) {
      case "pending":
      case "awaiting_payment":
        return "This booking hasn't been paid for yet";
      case "rejected":
        return "This booking was declined";
      case "cancelled":
        return "This booking was canceled";
      default:
        return "This booking has already been handed over";
    }
  }

  // In-person handover: the second tap within HANDOVER_CONFIRM_WINDOW_MS starts the rental and captures.
  router.post("/:id/handover", requireAuth(db), async (req, res) => {
    const loaded = await loadBookingForUser(req, res);
    if (!loaded) return;
    const { booking, role, userId } = loaded;
    if (!role) {
      res.status(403).json({ error: "Not your booking" });
      return;
    }
    const item = await requireInPersonItem(booking, res);
    if (!item) return;

    const updated = await tapHandover(deps, booking.id, role);
    if (!updated) {
      const [current] = await db.select({ status: bookings.status }).from(bookings).where(eq(bookings.id, booking.id));
      res.status(409).json({ error: handoverNotAvailableMessage(current?.status ?? booking.status) });
      return;
    }

    const publicBooking = await toPublicBooking(db, updated, userId);
    // A pending (first) tap starts nothing, so no emails.
    if (updated.status === "active") await notifyRentalStarted(deps, updated);
    res.status(200).json({ booking: publicBooking });
  });

  // Customer's "I returned it" (in person). active -> returning.
  router.post("/:id/returned", requireAuth(db), async (req, res) => {
    const loaded = await loadBookingForUser(req, res);
    if (!loaded) return;
    const { booking, role, userId } = loaded;
    if (role !== "customer") {
      res.status(403).json({ error: "Only the customer can mark this returned" });
      return;
    }
    const item = await requireInPersonItem(booking, res);
    if (!item) return;

    const updated = await markReturned(deps, booking.id);
    if (!updated) {
      if (isProblemReport(booking.needsAttentionReason)) {
        res.status(409).json({ error: "This booking is under review", code: "under_review" });
        return;
      }
      res.status(409).json({ error: "This booking can't be marked returned right now" });
      return;
    }
    res.status(200).json({ booking: await toPublicBooking(db, updated, userId) });
  });

  // Lender's "I got it back" (in person): completes the booking and transfers the payout.
  router.post("/:id/received-back", requireAuth(db), async (req, res) => {
    const loaded = await loadBookingForUser(req, res);
    if (!loaded) return;
    const { booking, role, userId } = loaded;
    if (role !== "lender") {
      res.status(403).json({ error: "Only the lender can confirm receiving this back" });
      return;
    }
    const item = await requireInPersonItem(booking, res);
    if (!item) return;

    const result = await markReceivedBack(deps, booking.id);
    if (!result.ok) {
      if (result.code === "not_found") {
        res.status(404).json({ error: "Booking not found" });
        return;
      }
      if (result.code === "under_review") {
        res.status(409).json({ error: "This booking is under review", code: "under_review" });
        return;
      }
      res.status(409).json({ error: "This booking can't be completed right now" });
      return;
    }
    await notifyRentalCompleted(deps, result.booking);
    res.status(200).json({ booking: await toPublicBooking(db, result.booking, userId) });
  });

  // "Report a problem": flags the booking and emails the administrator.
  router.post("/:id/report-problem", requireAuth(db), async (req, res) => {
    const loaded = await loadBookingForUser(req, res);
    if (!loaded) return;
    const { booking, role, userId } = loaded;
    if (!role) {
      res.status(403).json({ error: "Not your booking" });
      return;
    }
    // Validated after the party check, so a stranger gets 403, not 400 (Express 5 leaves an empty body undefined).
    const parsedBody = reportProblemSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      const tooLong = parsedBody.error.issues.some((issue) => issue.code === "too_big");
      res.status(400).json({
        error: tooLong ? `The message can be at most ${MAX_PROBLEM_MESSAGE_LENGTH} characters` : NO_NUL_MESSAGE,
      });
      return;
    }

    const message = parsedBody.data.message || null;
    const updated = await reportProblem(deps, booking.id, role, message);
    if (!updated) {
      res.status(409).json({ error: "This booking can't be reported right now" });
      return;
    }

    notifyAdminIfFlagged(deps, updated, message);
    res.status(200).json({ booking: await toPublicBooking(db, updated, userId) });
  });

  // "Rate this rental": the customer only, once, within REVIEW_WINDOW_MS; a flag doesn't block it.
  router.post("/:id/review", requireAuth(db), async (req, res) => {
    const loaded = await loadBookingForUser(req, res);
    if (!loaded) return;
    const { booking, role, userId } = loaded;
    if (role !== "customer") {
      res.status(403).json({ error: "Only the customer can rate this rental" });
      return;
    }
    // Validated after the party check, so a stranger gets 403, not 400.
    const parsedBody = reviewSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      res.status(400).json({ error: reviewBodyError(parsedBody.error.issues[0]) });
      return;
    }

    const result = await leaveReview(deps, booking, parsedBody.data.rating, parsedBody.data.comment || null);
    if (!result.ok) {
      const errorByCode: Record<typeof result.code, string> = {
        not_completed: "Only a completed rental can be rated",
        window_closed: "The time to rate this rental has passed",
        already_reviewed: "You already rated this rental",
      };
      res.status(409).json({ error: errorByCode[result.code], code: result.code });
      return;
    }
    res.status(201).json({ booking: await toPublicBooking(db, booking, userId) });
  });

  // "Pay now": only the booking's customer.
  router.post("/:id/checkout", requireAuth(db), async (req, res) => {
    const { userId } = req as AuthedRequest;
    const parsedId = idParamSchema.safeParse(req.params.id);
    if (!parsedId.success) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }
    const [found] = await db
      .select({ booking: bookings, payment: bookingPayments })
      .from(bookings)
      .innerJoin(bookingPayments, eq(bookingPayments.bookingId, bookings.id))
      .where(eq(bookings.id, parsedId.data));
    if (!found) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }
    const { booking, payment } = found;
    if (booking.customerId !== userId) {
      res.status(403).json({ error: "Not your booking" });
      return;
    }
    const result = await startCheckout(deps, booking, payment);
    if (result.ok) {
      res.status(200).json({ checkoutUrl: result.checkoutUrl });
      return;
    }
    switch (result.code) {
      case "already_paid":
        res.status(409).json({ error: "This booking is already paid", code: "already_paid" });
        return;
      case "not_awaiting_payment":
        res.status(409).json({ error: "This booking is not awaiting payment", code: "not_awaiting_payment" });
        return;
      case "payment_window_closed":
        res
          .status(409)
          .json({ error: "The payment window for this booking has closed", code: "payment_window_closed" });
        return;
      case "payment_processing":
        res.status(409).json({ error: "The payment is still being processed", code: "payment_processing" });
        return;
      case "provider_unavailable":
        paymentProviderUnavailable(res);
        return;
      case "not_found":
        res.status(404).json({ error: "Booking not found" });
        return;
    }
  });

  router.post("/:id/confirm-payment", requireAuth(db), async (req, res) => {
    const loaded = await loadBookingForUser(req, res);
    if (!loaded) return;
    const { booking, role, userId } = loaded;
    if (role !== "customer") {
      res.status(403).json({ error: "Not your booking" });
      return;
    }

    let result;
    try {
      result = await applyCheckoutCompleted(deps, booking.id);
    } catch (err) {
      console.error(`[payments] confirm-payment failed for booking ${booking.id}:`, err);
      paymentProviderUnavailable(res);
      return;
    }
    if (result === "not-found") {
      res.status(404).json({ error: "Booking not found" });
      return;
    }
    if (result === "not-authorized") {
      res.status(409).json({ error: "Payment has not been completed" });
      return;
    }

    const [current] = await db.select().from(bookings).where(eq(bookings.id, booking.id));
    res.status(200).json({ booking: await toPublicBooking(db, current, userId) });
  });

  return router;
}
