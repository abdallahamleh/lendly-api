export const BOOKING_STATUSES = [
  "pending",
  "awaiting_payment",
  "paid",
  "handed_over",
  "active",
  "returning",
  "completed",
  "rejected",
  "cancelled",
] as const;
export type BookingStatus = (typeof BOOKING_STATUSES)[number];

export const OUT_STATUSES = [
  "awaiting_payment",
  "paid",
  "handed_over",
  "active",
  "returning",
] as const satisfies readonly BookingStatus[];

export const CANCELLABLE_STATUSES = ["pending", "awaiting_payment", "paid"] as const satisfies readonly BookingStatus[];

// Gates the handover-method change and the admin cancel; retire and pause use OUT_STATUSES.
export const BLOCKING_STATUSES = ["pending", ...OUT_STATUSES] as const;

export const BOOKING_ROLES = ["lender", "customer"] as const;
export type BookingRole = (typeof BOOKING_ROLES)[number];

export const CLOSE_REASONS = [
  "declined",
  "decision_expired",
  "other_request_accepted",
  "item_withdrawn",
  "payment_expired",
  "handover_expired",
  "packet_cancelled_externally",
  "cancelled_by_customer",
  "cancelled_by_lender",
  "cancelled_by_lendly",
] as const;
export type CloseReason = (typeof CLOSE_REASONS)[number];

export const MIN_RENTAL_DAYS = 1,
  MAX_RENTAL_DAYS = 14;
export const MIN_BOOKING_TOTAL_CZK = 100,
  MIN_PRICE_PER_DAY_CZK = 8;
// Stripe Checkout rejects unit_amount above 99,999,999 haléř.
export const MAX_BOOKING_TOTAL_CZK = 999_999;
export const DECISION_WINDOW_MS = 24 * 3600_000,
  PAYMENT_WINDOW_MS = 24 * 3600_000;
export const PARCEL_DROPOFF_WINDOW_MS = 48 * 3600_000,
  IN_PERSON_HANDOVER_WINDOW_MS = 5 * 24 * 3600_000;
// Both in-person taps must fall within this window; an expired first tap counts for nothing.
export const HANDOVER_CONFIRM_WINDOW_MS = 10 * 60_000;
export const DUE_REMINDER_BEFORE_MS = 24 * 3600_000;
// Staleness: 10 days in handed_over or returning, or 3 days past due while active.
export const STALE_IN_TRANSIT_MS = 10 * 24 * 3600_000,
  STALE_ACTIVE_AFTER_DUE_MS = 3 * 24 * 3600_000;
export const MAX_AWAITING_PAYMENT_PER_CUSTOMER = 3;
// The sweep's capture and payout retries skip bookings handed over or completed within this window,
// so they never overlap the live Stripe call.
export const RECONCILE_GRACE_MS = 5 * 60_000;

// "Report a problem": either party, once the item has left the lender.
export const REPORTABLE_STATUSES = ["handed_over", "active", "returning"] as const satisfies readonly BookingStatus[];

// A flag raised by "Report a problem", as opposed to an automatic sweep flag.
export function isProblemReport(reason: string | null): boolean {
  return reason?.startsWith("reported_by_") ?? false;
}
export const MAX_PROBLEM_MESSAGE_LENGTH = 500;

// The handover deadline after payment (method spelled out so this file imports nothing).
export function handoverDeadline(paidAt: Date, handoverMethod: "box_fitting" | "oversized_hazmat"): Date {
  const windowMs = handoverMethod === "box_fitting" ? PARCEL_DROPOFF_WINDOW_MS : IN_PERSON_HANDOVER_WINDOW_MS;
  return new Date(paidAt.getTime() + windowMs);
}

// Reviews: the customer rates a completed rental once, within this window of completedAt.
export const REVIEW_WINDOW_MS = 14 * 24 * 3600_000;
export const MAX_REVIEW_COMMENT_LENGTH = 500;
