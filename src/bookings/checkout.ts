import { and, eq, isNull, TransactionRollbackError } from "drizzle-orm";
import { bookingPayments, bookings, items, users, type BookingRow, type PaymentRow } from "../db/schema.js";
import { env } from "../env.js";
import type { CheckoutSessionState } from "../payments/payment-provider.js";
import { loadPayment, recordPaymentError, releaseRentalFee, type BookingDeps } from "./rental-fee.js";
import { notifyPaymentReceived } from "./notify.js";
import { closeBooking } from "./transitions.js";
import { PAYMENT_WINDOW_MS } from "./statuses.js";

export type CheckoutCompletedResult = "applied" | "already" | "not-authorized" | "not-found";

// Releases a payment that landed after cancellation. Claiming the PaymentIntent first
// (CAS on cancelled + empty slot) means it is released at most once. Returns whether it did.
async function claimAndReleaseIfCancelled(
  deps: BookingDeps,
  bookingId: string,
  paymentIntentId: string,
): Promise<boolean> {
  const [booking] = await deps.db.select({ status: bookings.status }).from(bookings).where(eq(bookings.id, bookingId));
  if (booking?.status !== "cancelled") return false;
  const [claimed] = await deps.db
    .update(bookingPayments)
    .set({ stripePaymentIntentId: paymentIntentId, updatedAt: new Date() })
    .where(and(eq(bookingPayments.bookingId, bookingId), isNull(bookingPayments.stripePaymentIntentId)))
    .returning({ bookingId: bookingPayments.bookingId });
  if (!claimed) return false;
  await releaseRentalFee(deps, { bookingId, stripePaymentIntentId: paymentIntentId });
  return true;
}

// A completed session whose PaymentIntent isn't the booking's: release it (late payment) or
// cancel it (orphan). Errors propagate so Stripe's webhook redelivery retries.
async function settleUnappliedPaymentIntent(
  deps: BookingDeps,
  bookingId: string,
  paymentIntentId: string,
): Promise<void> {
  if (await claimAndReleaseIfCancelled(deps, bookingId, paymentIntentId)) return;
  const fresh = await loadPayment(deps.db, bookingId);
  if (fresh.stripePaymentIntentId === paymentIntentId) return;
  console.warn(`[payments] booking ${bookingId}: cancelling orphan PaymentIntent ${paymentIntentId}`);
  await deps.provider.cancelPaymentIntent(paymentIntentId);
}

// Used by the webhook, confirm-payment, checkout and the payment timeout. Idempotent:
// awaiting_payment -> paid when the session's PaymentIntent is authorized; any other one is released.
export async function applyCheckoutCompleted(
  deps: BookingDeps,
  bookingId: string,
  sessionId?: string,
): Promise<CheckoutCompletedResult> {
  const { db, provider } = deps;
  const [found] = await db
    .select({ booking: bookings, payment: bookingPayments })
    .from(bookings)
    .innerJoin(bookingPayments, eq(bookingPayments.bookingId, bookings.id))
    .where(eq(bookings.id, bookingId));
  if (!found) return "not-found";
  const { booking, payment } = found;

  // Without a session only the stored one counts; once a PaymentIntent is stored there is nothing to do.
  if (sessionId === undefined && payment.stripePaymentIntentId) return "already";
  const targetSessionId = sessionId ?? payment.stripeCheckoutSessionId;
  if (!targetSessionId) return booking.status === "awaiting_payment" ? "not-authorized" : "already";

  const state = await provider.retrieveCheckoutSession(targetSessionId);
  // Verify the PaymentIntent, not session.payment_status (unreliable for manual capture).
  if (state.paymentIntentStatus !== "requires_capture" || !state.paymentIntentId) {
    return booking.status === "awaiting_payment" ? "not-authorized" : "already";
  }
  const paymentIntentId = state.paymentIntentId;
  if (payment.stripePaymentIntentId === paymentIntentId) return "already";

  if (booking.status !== "awaiting_payment" || payment.stripePaymentIntentId) {
    await settleUnappliedPaymentIntent(deps, bookingId, paymentIntentId);
    return "already";
  }

  const paidAt = new Date();
  // One transaction: CAS awaiting_payment -> paid, then store the PaymentIntent; if either misses, nothing is written.
  let updated: BookingRow | null;
  try {
    updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(bookings)
        .set({ status: "paid", paidAt, updatedAt: paidAt })
        .where(and(eq(bookings.id, bookingId), eq(bookings.status, "awaiting_payment")))
        .returning();
      if (!row) return null;
      const [claimed] = await tx
        .update(bookingPayments)
        .set({
          stripePaymentIntentId: paymentIntentId,
          stripeCheckoutSessionId: targetSessionId,
          error: null,
          updatedAt: paidAt,
        })
        .where(and(eq(bookingPayments.bookingId, bookingId), isNull(bookingPayments.stripePaymentIntentId)))
        .returning({ bookingId: bookingPayments.bookingId });
      if (!claimed) tx.rollback();
      return row;
    });
  } catch (err) {
    if (!(err instanceof TransactionRollbackError)) throw err;
    updated = null;
  }

  if (!updated) {
    // Lost a race: cancelled (release this late payment), the same PaymentIntent already applied
    // by the other caller (no-op), or another session won (cancel this orphan).
    await settleUnappliedPaymentIntent(deps, bookingId, paymentIntentId);
    return "already";
  }

  await notifyPaymentReceived(deps, updated, paidAt);
  return "applied";
}

export type StartCheckoutResult =
  | { ok: true; checkoutUrl: string }
  | {
      ok: false;
      code:
        | "already_paid"
        | "not_awaiting_payment"
        | "payment_window_closed"
        | "payment_processing"
        | "provider_unavailable"
        | "not_found";
    };

function notPayable(status: string, paymentIntentId: string | null): "already_paid" | "not_awaiting_payment" {
  return status === "paid" || paymentIntentId ? "already_paid" : "not_awaiting_payment";
}

// "Pay now": reuse an open session, apply a completed one, otherwise create a new one.
// If a double click leaves two paid sessions, the orphan rule cancels the extra hold.
export async function startCheckout(
  deps: BookingDeps,
  booking: BookingRow,
  payment: PaymentRow,
): Promise<StartCheckoutResult> {
  const { db, provider } = deps;
  if (booking.status !== "awaiting_payment") {
    return { ok: false, code: notPayable(booking.status, payment.stripePaymentIntentId) };
  }
  const paymentDeadline = booking.acceptedAt ? new Date(booking.acceptedAt.getTime() + PAYMENT_WINDOW_MS) : null;
  if (!paymentDeadline || Date.now() >= paymentDeadline.getTime()) {
    return { ok: false, code: "payment_window_closed" };
  }

  const storedSessionId = payment.stripeCheckoutSessionId;
  if (storedSessionId) {
    let state: CheckoutSessionState;
    try {
      state = await provider.retrieveCheckoutSession(storedSessionId);
    } catch (err) {
      console.error(`[bookings] Failed to retrieve checkout session for booking ${booking.id}:`, err);
      return { ok: false, code: "provider_unavailable" };
    }
    if (state.status === "open" && state.url) {
      return { ok: true, checkoutUrl: state.url };
    }
    if (state.status === "complete") {
      let result: CheckoutCompletedResult;
      try {
        result = await applyCheckoutCompleted(deps, booking.id, storedSessionId);
      } catch (err) {
        // The customer may retry; the webhook applies it regardless.
        console.error(`[bookings] Failed to apply completed checkout for booking ${booking.id}:`, err);
        return { ok: false, code: "provider_unavailable" };
      }
      return { ok: false, code: result === "not-authorized" ? "payment_processing" : "already_paid" };
    }
    // expired, or open with no url: fall through and create a new one.
  }

  const [item] = await db.select({ title: items.title }).from(items).where(eq(items.id, booking.itemId));
  const [customer] = await db.select({ email: users.email }).from(users).where(eq(users.id, booking.customerId));
  if (!item || !customer) {
    return { ok: false, code: "not_found" };
  }

  let created: { id: string; url: string };
  try {
    created = await provider.createCheckoutSession({
      bookingId: booking.id,
      itemTitle: item.title,
      amountCzk: booking.rentalFeeCzk,
      customerEmail: customer.email,
      successUrl: `${env.FRONTEND_URL}/my-bookings?checkout=success&booking=${booking.id}`,
      cancelUrl: `${env.FRONTEND_URL}/my-bookings?checkout=cancelled&booking=${booking.id}`,
      expiresAt: paymentDeadline,
    });
  } catch (err) {
    console.error(`[bookings] Failed to create checkout session for booking ${booking.id}:`, err);
    return { ok: false, code: "provider_unavailable" };
  }

  // Store the session only while the locked booking is still awaiting_payment.
  const stored = await db.transaction(async (tx) => {
    const [awaiting] = await tx
      .select({ id: bookings.id })
      .from(bookings)
      .where(and(eq(bookings.id, booking.id), eq(bookings.status, "awaiting_payment")))
      .for("update");
    if (!awaiting) return false;
    await tx
      .update(bookingPayments)
      .set({ stripeCheckoutSessionId: created.id, updatedAt: new Date() })
      .where(eq(bookingPayments.bookingId, booking.id));
    return true;
  });
  if (!stored) {
    const [current] = await db
      .select({ status: bookings.status, paymentIntentId: bookingPayments.stripePaymentIntentId })
      .from(bookings)
      .innerJoin(bookingPayments, eq(bookingPayments.bookingId, bookings.id))
      .where(eq(bookings.id, booking.id));
    return { ok: false, code: current ? notPayable(current.status, current.paymentIntentId) : "not_awaiting_payment" };
  }
  return { ok: true, checkoutUrl: created.url };
}

// After a cancel before payment: expire an open session. A payment that still lands is released.
export async function expireOpenCheckout(deps: BookingDeps, bookingId: string): Promise<void> {
  const payment = await loadPayment(deps.db, bookingId);
  if (!payment.stripePaymentIntentId && payment.stripeCheckoutSessionId) {
    deps.provider
      .expireCheckoutSession(payment.stripeCheckoutSessionId)
      .catch((err) => console.error("[bookings] Failed to expire checkout session:", err));
  }
}

export type ReapAwaitingPaymentResult = "applied" | "payment-error" | "cancelled" | "noop";

// Sweep step 2: asks Stripe first. A paid session is applied; one that may still pay waits a tick;
// otherwise payment_expired and the open session is expired. Emails are the caller's job.
export async function reapAwaitingPaymentBooking(
  deps: BookingDeps,
  bookingId: string,
): Promise<ReapAwaitingPaymentResult> {
  const { stripeCheckoutSessionId: sessionId } = await loadPayment(deps.db, bookingId);
  let sessionOpen = false;
  if (sessionId) {
    try {
      const state = await deps.provider.retrieveCheckoutSession(sessionId);
      sessionOpen = state.status === "open";
      if (state.status === "complete") {
        const piStatus = state.paymentIntentId ? state.paymentIntentStatus : null;
        if (piStatus === "requires_capture") {
          const result = await applyCheckoutCompleted(deps, bookingId, sessionId);
          return result === "applied" ? "applied" : "noop";
        }
        // Money may still arrive, so the booking is not closed yet.
        if (piStatus !== null && piStatus !== "canceled") {
          throw new Error(
            `Checkout session ${sessionId} is complete but its PaymentIntent is ${piStatus}, not requires_capture`,
          );
        }
      }
    } catch (err) {
      if ((err as { code?: string })?.code !== "resource_missing") {
        await recordPaymentError(deps.db, bookingId, err);
        return "payment-error";
      }
    }
  }
  const closed = await closeBooking(deps, bookingId, ["awaiting_payment"], "cancelled", "payment_expired");
  if (!closed) return "noop";
  if (sessionOpen) await expireOpenCheckout(deps, bookingId);
  return "cancelled";
}
