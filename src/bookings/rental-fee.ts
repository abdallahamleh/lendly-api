import { and, eq, isNull } from "drizzle-orm";
import type { db as dbType } from "../db/client.js";
import { bookingPayments, users, type BookingRow, type PaymentRow } from "../db/schema.js";
import type { PaymentProvider } from "../payments/payment-provider.js";
import type { PacketProvider } from "../packeta/packet-provider.js";
import type { Mailer } from "../mail/mailer.js";

export interface BookingDeps {
  db: typeof dbType;
  provider: PaymentProvider;
  mailer: Mailer;
}

export interface ParcelDeps extends BookingDeps {
  packetProvider: PacketProvider;
}

export function errorMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

// Every booking has exactly one payment row, created with it (requestBooking in transitions.ts).
export async function loadPayment(db: typeof dbType, bookingId: string): Promise<PaymentRow> {
  const [payment] = await db.select().from(bookingPayments).where(eq(bookingPayments.bookingId, bookingId));
  if (!payment) throw new Error(`Booking ${bookingId} has no payment row`);
  return payment;
}

export async function recordPaymentError(db: typeof dbType, bookingId: string, err: unknown): Promise<void> {
  console.error(`[payments] booking ${bookingId}:`, err);
  await db
    .update(bookingPayments)
    .set({ error: errorMessage(err), updatedAt: new Date() })
    .where(eq(bookingPayments.bookingId, bookingId));
}

// Cancels the hold. Never throws; returns whether it is released, so the sweep can flag a failed retry.
export async function releaseRentalFee(
  deps: BookingDeps,
  payment: Pick<PaymentRow, "bookingId" | "stripePaymentIntentId">,
): Promise<boolean> {
  if (!payment.stripePaymentIntentId) return false;
  try {
    await deps.provider.cancelPaymentIntent(payment.stripePaymentIntentId);
    await deps.db
      .update(bookingPayments)
      .set({ releasedAt: new Date(), error: null, updatedAt: new Date() })
      .where(eq(bookingPayments.bookingId, payment.bookingId));
    return true;
  } catch (err) {
    await recordPaymentError(deps.db, payment.bookingId, err);
    return false;
  }
}

// Captures the stored PaymentIntent, only ever after a handover. Never throws;
// returns whether the fee is captured (true also when it already was).
export async function captureRentalFee(deps: BookingDeps, bookingId: string): Promise<boolean> {
  const payment = await loadPayment(deps.db, bookingId);
  if (payment.capturedAt) return true;
  if (!payment.stripePaymentIntentId) return false;
  try {
    // The provider reports success when Stripe already captured, so the row catches up.
    const { chargeId } = await deps.provider.capturePaymentIntent(payment.stripePaymentIntentId, bookingId);
    // Compare-and-set: captured_at is written once, even if two captures overlap.
    await deps.db
      .update(bookingPayments)
      .set({ stripeChargeId: chargeId, capturedAt: new Date(), error: null, updatedAt: new Date() })
      .where(and(eq(bookingPayments.bookingId, bookingId), isNull(bookingPayments.capturedAt)));
    return true;
  } catch (err) {
    await recordPaymentError(deps.db, bookingId, err);
    return false;
  }
}

// Requires a completed capture; if it is not there yet the sweep captures first, then transfers.
// Never throws; returns whether the payout is sent (true also when it already was).
export async function transferLenderPayout(deps: BookingDeps, booking: BookingRow): Promise<boolean> {
  // Defensive check: a flagged booking gets no payout until the administrator clears the flag.
  if (booking.needsAttentionAt) return false;
  const payment = await loadPayment(deps.db, booking.id);
  if (payment.stripeTransferId) return true;
  if (!payment.capturedAt || !payment.stripeChargeId) return false;
  try {
    const [lender] = await deps.db.select().from(users).where(eq(users.id, booking.lenderId));
    if (!lender?.stripeAccountId) throw new Error("Lender has no connected Stripe account");
    const { transferId } = await deps.provider.createTransfer({
      bookingId: booking.id,
      amountCzk: booking.rentalFeeCzk - booking.commissionCzk,
      destinationAccountId: lender.stripeAccountId,
      chargeId: payment.stripeChargeId,
    });
    await deps.db
      .update(bookingPayments)
      .set({ stripeTransferId: transferId, error: null, updatedAt: new Date() })
      .where(eq(bookingPayments.bookingId, booking.id));
    return true;
  } catch (err) {
    await recordPaymentError(deps.db, booking.id, err);
    return false;
  }
}
