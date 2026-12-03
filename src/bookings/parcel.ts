// Packeta-driven parcel transitions (drop-off, pickup, return) plus the arbiter
// behind every paid -> cancelled on a parcel booking.
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { bookings, type BookingRow } from "../db/schema.js";
import { loadPacket } from "./packets.js";
import type { CloseReason } from "./statuses.js";
import { captureRentalFee, transferLenderPayout, type BookingDeps, type ParcelDeps } from "./rental-fee.js";
import { closeBooking } from "./transitions.js";

// "no_longer_paid": the booking left `paid` meanwhile (usually the other party's cancel won).
export type CancelPaidParcelBookingResult = "cancelled" | "already_shipped" | "unavailable" | "no_longer_paid";

// The Packeta arbiter, behind every paid -> cancelled on a parcel booking:
// cancelled -> close (hold released); not_cancellable -> "already_shipped";
// cancelPacket threw -> "unavailable" (retry, never a blind cancel).
export async function cancelPaidParcelBooking(
  deps: ParcelDeps,
  bookingId: string,
  reason: CloseReason,
): Promise<CancelPaidParcelBookingResult> {
  const [row] = await deps.db.select().from(bookings).where(eq(bookings.id, bookingId));
  if (!row || row.status !== "paid") return "no_longer_paid";

  const dropoffPacketId = (await loadPacket(deps.db, bookingId, "dropoff"))?.packetId;
  if (dropoffPacketId) {
    let result: "cancelled" | "not_cancellable";
    try {
      result = await deps.packetProvider.cancelPacket(dropoffPacketId);
    } catch (err) {
      console.error(`[packeta] cancelPacket failed for booking ${bookingId}:`, err);
      return "unavailable";
    }
    if (result === "not_cancellable") return "already_shipped";
  }

  const closed = await closeBooking(deps, bookingId, ["paid"], "cancelled", reason);
  return closed ? "cancelled" : "no_longer_paid";
}

// Sweep-driven transitions: one CAS each, null on a miss. All require no flag except
// markParcelHandedOver (a stray flag must not skip a deadline).

// Drop-off: paid -> handed_over at Packeta's time, then capture (a failure is left for reconcile).
export async function markParcelHandedOver(deps: BookingDeps, bookingId: string, at: Date): Promise<BookingRow | null> {
  const [updated] = await deps.db
    .update(bookings)
    .set({ status: "handed_over", handedOverAt: at, updatedAt: new Date() })
    .where(and(eq(bookings.id, bookingId), eq(bookings.status, "paid")))
    .returning();
  if (!updated) return null;
  await captureRentalFee(deps, updated.id);
  return updated;
}

// Pickup (status 7): handed_over -> active, dueAt = pickedUpAt + N x 24h.
export async function markParcelPickedUp(
  deps: BookingDeps,
  bookingId: string,
  pickedUpAt: Date,
): Promise<BookingRow | null> {
  const [updated] = await deps.db
    .update(bookings)
    .set({
      status: "active",
      pickedUpAt,
      dueAt: sql`${pickedUpAt.toISOString()}::timestamptz + (${bookings.rentalDays} * interval '24 hours')`,
      updatedAt: new Date(),
    })
    .where(and(eq(bookings.id, bookingId), eq(bookings.status, "handed_over"), isNull(bookings.needsAttentionAt)))
    .returning();
  return updated ?? null;
}

// Return packet in the network: active -> returning (stops the overdue clock).
export async function markParcelReturning(
  deps: BookingDeps,
  bookingId: string,
  returnedAt: Date,
): Promise<BookingRow | null> {
  const [updated] = await deps.db
    .update(bookings)
    .set({ status: "returning", returnedAt, updatedAt: new Date() })
    .where(and(eq(bookings.id, bookingId), eq(bookings.status, "active"), isNull(bookings.needsAttentionAt)))
    .returning();
  return updated ?? null;
}

// Return completes at status 5 or 7 (also from active, as polling can skip 2), then the payout.
export async function completeParcelReturn(deps: BookingDeps, bookingId: string, at: Date): Promise<BookingRow | null> {
  const now = new Date();
  const [updated] = await deps.db
    .update(bookings)
    .set({
      status: "completed",
      completedAt: now,
      returnedAt: sql`coalesce(${bookings.returnedAt}, ${at.toISOString()}::timestamptz)`,
      updatedAt: now,
    })
    .where(
      and(
        eq(bookings.id, bookingId),
        inArray(bookings.status, ["active", "returning"]),
        isNull(bookings.needsAttentionAt),
      ),
    )
    .returning();
  if (!updated) return null;
  await transferLenderPayout(deps, updated);
  return updated;
}
