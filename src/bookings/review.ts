// The customer's review of a completed rental: 1-5 stars and an optional
// comment, once per booking, within REVIEW_WINDOW_MS of completion. The
// reviews.booking_id unique constraint (23505) turns a second try, including
// a concurrent one, into already_reviewed.
import { isUniqueViolation } from "../db/client.js";
import { reviews, type BookingRow, type ReviewRow } from "../db/schema.js";
import type { BookingDeps } from "./rental-fee.js";
import { REVIEW_WINDOW_MS } from "./statuses.js";

export type LeaveReviewResult =
  { ok: true; review: ReviewRow } | { ok: false; code: "not_completed" | "window_closed" | "already_reviewed" };

// Completed (by anyone, including the admin) and still within the window.
export function reviewWindowOpen(booking: BookingRow, now = Date.now()): boolean {
  return (
    booking.status === "completed" &&
    booking.completedAt !== null &&
    now <= booking.completedAt.getTime() + REVIEW_WINDOW_MS
  );
}

export async function leaveReview(
  deps: Pick<BookingDeps, "db">,
  booking: BookingRow,
  rating: number,
  comment: string | null,
): Promise<LeaveReviewResult> {
  if (booking.status !== "completed") return { ok: false, code: "not_completed" };
  if (!reviewWindowOpen(booking)) return { ok: false, code: "window_closed" };
  try {
    const [review] = await deps.db.insert(reviews).values({ bookingId: booking.id, rating, comment }).returning();
    return { ok: true, review };
  } catch (err) {
    if (isUniqueViolation(err)) return { ok: false, code: "already_reviewed" };
    throw err;
  }
}
