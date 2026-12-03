// Booking transitions triggered by people (lender, customer, admin).
// Packeta-driven transitions live in parcel.ts, the cancel entry point in cancel.ts.
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { isUniqueViolation } from "../db/client.js";
import {
  bookingPackets,
  bookingPayments,
  bookings,
  items,
  users,
  type BookingRow,
  type ItemRow,
} from "../db/schema.js";
import {
  captureRentalFee,
  loadPayment,
  releaseRentalFee,
  transferLenderPayout,
  type BookingDeps,
} from "./rental-fee.js";
import {
  HANDOVER_CONFIRM_WINDOW_MS,
  MAX_AWAITING_PAYMENT_PER_CUSTOMER,
  OUT_STATUSES,
  REPORTABLE_STATUSES,
  type BookingRole,
  type BookingStatus,
  type CloseReason,
} from "./statuses.js";

export type RequestBookingResult =
  { ok: true; booking: BookingRow } | { ok: false; code: "not_found" | "item_unavailable" | "already_requested" };

// Thrown when the locked re-check fails (a concurrent retire or accept won).
class BookingRequestGuardError extends Error {
  constructor(public readonly kind: "not_found" | "item_unavailable") {
    super(kind);
  }
}

// A booking request: a new pending booking with its payment row. The item is re-checked under
// FOR SHARE so a concurrent retire can't orphan it; a duplicate pending request hits a unique index.
export async function requestBooking(
  deps: Pick<BookingDeps, "db">,
  request: {
    itemId: string;
    lenderId: string;
    customerId: string;
    rentalDays: number;
    rentalFeeCzk: number;
    commissionCzk: number;
    pointId?: string;
    pointName?: string;
    preferredPickupDate?: string | null;
  },
): Promise<RequestBookingResult> {
  try {
    const booking = await deps.db.transaction(async (tx) => {
      const [lockedItem] = await tx.select().from(items).where(eq(items.id, request.itemId)).for("share");
      if (!lockedItem || lockedItem.status !== "available") {
        throw new BookingRequestGuardError("not_found");
      }
      const [outBookingRecheck] = await tx
        .select({ id: bookings.id })
        .from(bookings)
        .where(and(eq(bookings.itemId, request.itemId), inArray(bookings.status, OUT_STATUSES)));
      if (outBookingRecheck) {
        throw new BookingRequestGuardError("item_unavailable");
      }

      const [inserted] = await tx
        .insert(bookings)
        .values({
          itemId: request.itemId,
          customerId: request.customerId,
          lenderId: request.lenderId,
          status: "pending",
          rentalDays: request.rentalDays,
          rentalFeeCzk: request.rentalFeeCzk,
          commissionCzk: request.commissionCzk,
          preferredPickupDate: request.preferredPickupDate ?? null,
        })
        .returning();
      // Every booking has exactly one payment row from the start.
      await tx.insert(bookingPayments).values({ bookingId: inserted.id });
      const { pointId, pointName } = request;
      if (pointId || pointName) {
        await tx
          .insert(bookingPackets)
          .values({ bookingId: inserted.id, leg: "dropoff", pointId: pointId ?? null, pointName: pointName ?? null });
      }
      return inserted;
    });
    return { ok: true, booking };
  } catch (err) {
    if (err instanceof BookingRequestGuardError) return { ok: false, code: err.kind };
    if (isUniqueViolation(err)) return { ok: false, code: "already_requested" };
    throw err;
  }
}

export type AcceptBookingResult =
  | { ok: true; booking: BookingRow; declined: BookingRow[] }
  | { ok: false; code: "not_found" | "not_pending" | "item_unavailable" | "item_taken" | "too_many_unpaid" };

class AcceptGuardError extends Error {
  constructor(public readonly code: "not_found" | "not_pending" | "item_unavailable" | "too_many_unpaid") {
    super(code);
  }
}

// One transaction: lock and re-check the item; cap unpaid bookings per customer;
// CAS pending -> awaiting_payment (a concurrent accept hits the unique index);
// decline the other pending requests (the caller emails them after commit).
export async function acceptBooking(
  deps: BookingDeps,
  bookingId: string,
  lenderId: string,
): Promise<AcceptBookingResult> {
  try {
    const { booking, declined } = await deps.db.transaction(async (tx) => {
      const [existing] = await tx.select().from(bookings).where(eq(bookings.id, bookingId));
      if (!existing || existing.lenderId !== lenderId) throw new AcceptGuardError("not_found");
      if (existing.status !== "pending") throw new AcceptGuardError("not_pending");

      const [item] = await tx.select().from(items).where(eq(items.id, existing.itemId)).for("update");
      if (!item || item.status !== "available") throw new AcceptGuardError("item_unavailable");

      await tx.select({ id: users.id }).from(users).where(eq(users.id, existing.customerId)).for("update");
      const [{ awaitingPaymentCount }] = await tx
        .select({ awaitingPaymentCount: sql`count(*)`.mapWith(Number) })
        .from(bookings)
        .where(and(eq(bookings.customerId, existing.customerId), eq(bookings.status, "awaiting_payment")));
      if (awaitingPaymentCount >= MAX_AWAITING_PAYMENT_PER_CUSTOMER) throw new AcceptGuardError("too_many_unpaid");

      const now = new Date();
      const [updated] = await tx
        .update(bookings)
        .set({ status: "awaiting_payment", acceptedAt: now, updatedAt: now })
        .where(and(eq(bookings.id, bookingId), eq(bookings.status, "pending")))
        .returning();
      if (!updated) throw new AcceptGuardError("not_pending");

      const declinedRows = await tx
        .update(bookings)
        .set({ status: "rejected", closeReason: "other_request_accepted", closedAt: now, updatedAt: now })
        .where(and(eq(bookings.itemId, existing.itemId), eq(bookings.status, "pending"), ne(bookings.id, bookingId)))
        .returning();

      return { booking: updated, declined: declinedRows };
    });
    return { ok: true, booking, declined };
  } catch (err) {
    if (err instanceof AcceptGuardError) return { ok: false, code: err.code };
    if (isUniqueViolation(err)) return { ok: false, code: "item_taken" };
    throw err;
  }
}

export type WithdrawItemResult =
  { ok: true; item: ItemRow; declinedEmails: string[] } | { ok: false; conflict: string };

// Retire and pause: lock the item, re-check nothing is out, flip the status and decline
// pending requests. `conflict` is the current status or "out". The caller emails after commit.
export async function withdrawItem(
  deps: Pick<BookingDeps, "db">,
  itemId: string,
  target: "retired" | "maintenance",
): Promise<WithdrawItemResult> {
  return deps.db.transaction(async (tx) => {
    const [locked] = await tx.select().from(items).where(eq(items.id, itemId)).for("update");
    const allowed = target === "retired" ? locked.status !== "retired" : locked.status === "available";
    if (!allowed) return { ok: false, conflict: locked.status };
    const [out] = await tx
      .select({ id: bookings.id })
      .from(bookings)
      .where(and(eq(bookings.itemId, itemId), inArray(bookings.status, OUT_STATUSES)))
      .limit(1);
    if (out) return { ok: false, conflict: "out" };

    const [item] = await tx
      .update(items)
      .set({ status: target, updatedAt: new Date() })
      .where(eq(items.id, itemId))
      .returning();
    const declined = await tx
      .update(bookings)
      .set({ status: "rejected", closeReason: "item_withdrawn", closedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(bookings.itemId, itemId), eq(bookings.status, "pending")))
      .returning({ customerId: bookings.customerId });
    const customers =
      declined.length === 0
        ? []
        : await tx
            .select({ email: users.email })
            .from(users)
            .where(
              inArray(
                users.id,
                declined.map((b) => b.customerId),
              ),
            );
    return { ok: true, item, declinedEmails: customers.map((c) => c.email) };
  });
}

// Shared CAS close for reject and cancel; releases an uncaptured hold.
// Returns null if the status wasn't one of `from`.
export async function closeBooking(
  deps: BookingDeps,
  bookingId: string,
  from: readonly BookingStatus[],
  to: "rejected" | "cancelled",
  reason: CloseReason,
  clearNeedsAttention = false,
): Promise<BookingRow | null> {
  const now = new Date();
  // The CAS and the payment read share one transaction; the release runs after commit.
  const closed = await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .update(bookings)
      .set({
        status: to,
        closeReason: reason,
        closedAt: now,
        updatedAt: now,
        handoverPendingBy: null,
        handoverPendingAt: null,
        ...(clearNeedsAttention ? { needsAttentionAt: null, needsAttentionReason: null, problemMessage: null } : {}),
      })
      .where(and(eq(bookings.id, bookingId), inArray(bookings.status, from)))
      .returning();
    if (!row) return null;
    const [payment] = await tx.select().from(bookingPayments).where(eq(bookingPayments.bookingId, bookingId));
    return { row, payment };
  });
  if (!closed) return null;
  if (closed.payment?.stripePaymentIntentId && !closed.payment.capturedAt) {
    await releaseRentalFee(deps, closed.payment);
  }
  return closed.row;
}

// In-person handover: a tap completes if the other party tapped within the window
// (paid -> active, then capture), otherwise it is recorded. The row lock makes
// simultaneous taps produce exactly one activation and one capture.
export async function tapHandover(deps: BookingDeps, bookingId: string, role: BookingRole): Promise<BookingRow | null> {
  const now = new Date();
  const nowIso = now.toISOString();
  const windowStart = new Date(now.getTime() - HANDOVER_CONFIRM_WINDOW_MS).toISOString();
  const completes = sql`(${bookings.handoverPendingBy} is not null and ${bookings.handoverPendingBy} <> ${role}::booking_role and ${bookings.handoverPendingAt} > ${windowStart}::timestamptz)`;
  const [updated] = await deps.db
    .update(bookings)
    .set({
      status: sql`case when ${completes} then 'active'::booking_status else ${bookings.status} end`,
      handedOverAt: sql`case when ${completes} then ${nowIso}::timestamptz else ${bookings.handedOverAt} end`,
      pickedUpAt: sql`case when ${completes} then ${nowIso}::timestamptz else ${bookings.pickedUpAt} end`,
      dueAt: sql`case when ${completes} then ${nowIso}::timestamptz + (${bookings.rentalDays} * interval '24 hours') else ${bookings.dueAt} end`,
      handoverPendingBy: sql`case when ${completes} then null else ${role}::booking_role end`,
      handoverPendingAt: sql`case when ${completes} then null else ${nowIso}::timestamptz end`,
      updatedAt: now,
    })
    .where(and(eq(bookings.id, bookingId), eq(bookings.status, "paid")))
    .returning();
  if (!updated) return null;
  // Only the completing tap captures; a failure is recorded for the reconcile step.
  if (updated.status === "active") await captureRentalFee(deps, updated.id);
  return updated;
}

// Customer's "I returned it" (in person): active -> returning. Refused while a
// reported problem is under review; an automatic flag still allows it.
export async function markReturned(deps: BookingDeps, bookingId: string): Promise<BookingRow | null> {
  const now = new Date();
  const [updated] = await deps.db
    .update(bookings)
    .set({ status: "returning", returnedAt: now, updatedAt: now })
    .where(
      and(
        eq(bookings.id, bookingId),
        eq(bookings.status, "active"),
        sql`coalesce(${bookings.needsAttentionReason}, '') not like 'reported_by_%'`,
      ),
    )
    .returning();
  return updated ?? null;
}

export type ReceivedBackResult =
  { ok: true; booking: BookingRow } | { ok: false; code: "not_found" | "wrong_status" | "under_review" };

// Lender's "I got it back": the in-person path to `completed` and to a payout.
// A flagged booking never completes.
export async function markReceivedBack(deps: BookingDeps, bookingId: string): Promise<ReceivedBackResult> {
  const [existing] = await deps.db.select().from(bookings).where(eq(bookings.id, bookingId));
  if (!existing) return { ok: false, code: "not_found" };

  const now = new Date();
  const [updated] = await deps.db
    .update(bookings)
    .set({ status: "completed", completedAt: now, updatedAt: now })
    .where(
      and(
        eq(bookings.id, bookingId),
        inArray(bookings.status, ["active", "returning"]),
        isNull(bookings.needsAttentionAt),
      ),
    )
    .returning();
  if (!updated) {
    return { ok: false, code: existing.needsAttentionAt !== null ? "under_review" : "wrong_status" };
  }
  await transferLenderPayout(deps, updated);
  return { ok: true, booking: updated };
}

// "Report a problem": either party while the item is out; sets the flag once. The flag pauses
// the sweep and blocks return, completion and payout until the administrator resolves it.
export async function reportProblem(
  deps: BookingDeps,
  bookingId: string,
  role: BookingRole,
  message: string | null,
): Promise<BookingRow | null> {
  const now = new Date();
  const [updated] = await deps.db
    .update(bookings)
    .set({
      needsAttentionAt: now,
      needsAttentionReason: `reported_by_${role}`,
      problemMessage: message,
      updatedAt: now,
    })
    .where(
      and(eq(bookings.id, bookingId), inArray(bookings.status, REPORTABLE_STATUSES), isNull(bookings.needsAttentionAt)),
    )
    .returning();
  return updated ?? null;
}

// Sets the flag once, so the administrator is emailed at most once per flag.
export async function flagNeedsAttention(
  deps: BookingDeps,
  bookingId: string,
  from: readonly BookingStatus[],
  reason: string,
): Promise<BookingRow | null> {
  const now = new Date();
  const [updated] = await deps.db
    .update(bookings)
    .set({ needsAttentionAt: now, needsAttentionReason: reason, updatedAt: now })
    .where(and(eq(bookings.id, bookingId), inArray(bookings.status, from), isNull(bookings.needsAttentionAt)))
    .returning();
  return updated ?? null;
}

export type AdminCompleteResult =
  { ok: true; booking: BookingRow } | { ok: false; code: "not_charged" | "wrong_status" };

// The administrator's "complete" on a flagged booking. Refused if the card was never charged.
export async function adminCompleteBooking(
  deps: BookingDeps,
  bookingId: string,
  from: readonly BookingStatus[],
): Promise<AdminCompleteResult> {
  if (!(await loadPayment(deps.db, bookingId)).capturedAt) return { ok: false, code: "not_charged" };
  const now = new Date();
  // Clears the flag in the same CAS, or the payout's own flag guard would refuse it.
  const [updated] = await deps.db
    .update(bookings)
    .set({
      status: "completed",
      completedAt: now,
      needsAttentionAt: null,
      needsAttentionReason: null,
      problemMessage: null,
      updatedAt: now,
    })
    .where(and(eq(bookings.id, bookingId), inArray(bookings.status, from)))
    .returning();
  if (!updated) return { ok: false, code: "wrong_status" };
  await transferLenderPayout(deps, updated);
  return { ok: true, booking: updated };
}

// The administrator's "clear": resolves the flag without changing the status.
export async function clearNeedsAttention(
  deps: Pick<BookingDeps, "db">,
  bookingId: string,
): Promise<BookingRow | undefined> {
  const [updated] = await deps.db
    .update(bookings)
    .set({ needsAttentionAt: null, needsAttentionReason: null, problemMessage: null, updatedAt: new Date() })
    .where(eq(bookings.id, bookingId))
    .returning();
  return updated;
}
