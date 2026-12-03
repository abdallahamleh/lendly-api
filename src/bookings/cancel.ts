import { eq } from "drizzle-orm";
import { bookings, items, type BookingRow } from "../db/schema.js";
import type { BookingStatus, CloseReason } from "./statuses.js";
import type { ParcelDeps } from "./rental-fee.js";
import { cancelPaidParcelBooking } from "./parcel.js";
import { closeBooking } from "./transitions.js";
import { expireOpenCheckout } from "./checkout.js";

// "changed": the plain CAS missed; the other codes are the arbiter's refusals.
export type CancelBookingResult =
  | { ok: true; booking: BookingRow }
  | { ok: false; code: "already_shipped" | "unavailable" | "no_longer_paid" | "changed" };

// A party's or the admin's cancel. A paid parcel booking goes through the Packeta arbiter;
// anything else is a plain CAS from `from` (which never matches a parcel `paid`, so the arbiter
// can't be bypassed). Afterwards an open Checkout session is expired. Emails are the caller's job.
export async function cancelBooking(
  deps: ParcelDeps,
  booking: Pick<BookingRow, "id" | "itemId" | "status">,
  reason: CloseReason,
  opts: { from: readonly BookingStatus[]; clearNeedsAttention?: boolean },
): Promise<CancelBookingResult> {
  const [item] = await deps.db.select().from(items).where(eq(items.id, booking.itemId));
  const isParcel = item?.handoverMethod === "box_fitting";

  let updated: BookingRow | null;
  if (isParcel && booking.status === "paid") {
    const result = await cancelPaidParcelBooking(deps, booking.id, reason);
    if (result !== "cancelled") return { ok: false, code: result };
    [updated] = await deps.db.select().from(bookings).where(eq(bookings.id, booking.id));
  } else {
    const from = isParcel ? opts.from.filter((s) => s !== "paid") : opts.from;
    updated = await closeBooking(deps, booking.id, from, "cancelled", reason, opts.clearNeedsAttention ?? false);
  }
  if (!updated) return { ok: false, code: "changed" };

  await expireOpenCheckout(deps, updated.id);
  return { ok: true, booking: updated };
}
