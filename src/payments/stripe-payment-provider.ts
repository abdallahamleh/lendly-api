import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import type {
  PaymentProvider,
  CreateCheckoutSessionInput,
  CheckoutSession,
  CheckoutSessionState,
  CreateTransferInput,
  ConnectAccountState,
  PaymentWebhookEvent,
} from "./payment-provider.js";
import { toMinorUnits } from "./money.js";

// Stripe accepts expires_at from 30 min to 24 h ahead; a minute of slack on each side.
const MIN_CHECKOUT_TTL_SECONDS = 31 * 60;
const MAX_CHECKOUT_TTL_SECONDS = 24 * 3600 - 60;

export function clampCheckoutExpiresAt(expiresAt: Date, now: Date = new Date()): number {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const wanted = Math.floor(expiresAt.getTime() / 1000);
  return Math.min(Math.max(wanted, nowSeconds + MIN_CHECKOUT_TTL_SECONDS), nowSeconds + MAX_CHECKOUT_TTL_SECONDS);
}

export class StripePaymentProvider implements PaymentProvider {
  constructor(
    private readonly stripe: Stripe,
    private readonly options: { webhookSecrets: string[]; frontendUrl: string },
  ) {}

  async createCheckoutSession(input: CreateCheckoutSessionInput): Promise<CheckoutSession> {
    // No idempotency key: every "Pay now" must get a fresh session (a keyed retry returns the expired one).
    // Concurrent clicks may each create a session; a second paid one is canceled as an orphan.
    const session = await this.stripe.checkout.sessions.create({
      mode: "payment",
      client_reference_id: input.bookingId,
      customer_email: input.customerEmail,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "czk",
            unit_amount: toMinorUnits(input.amountCzk),
            product_data: { name: `Rental: ${input.itemTitle}` },
          },
        },
      ],
      payment_intent_data: {
        capture_method: "manual",
        transfer_group: input.bookingId,
        metadata: { bookingId: input.bookingId },
      },
      metadata: { bookingId: input.bookingId },
      expires_at: clampCheckoutExpiresAt(input.expiresAt),
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
    });
    if (!session.url) throw new Error("Stripe returned a Checkout Session without a URL");
    return { id: session.id, url: session.url };
  }

  async retrieveCheckoutSession(sessionId: string): Promise<CheckoutSessionState> {
    const session = await this.stripe.checkout.sessions.retrieve(sessionId);
    const paymentIntentId =
      typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent?.id ?? null);
    let paymentIntentStatus: string | null = null;
    if (paymentIntentId) {
      paymentIntentStatus = (await this.stripe.paymentIntents.retrieve(paymentIntentId)).status;
    }
    const status: string | null = session.status;
    // Unknown state: fail rather than guess (callers then leave the booking alone).
    if (status !== "open" && status !== "complete" && status !== "expired") {
      throw new Error(`Checkout Session ${session.id} has unexpected status ${String(status)}`);
    }
    return {
      id: session.id,
      status,
      url: status === "open" ? (session.url ?? null) : null,
      paymentIntentId,
      paymentIntentStatus,
    };
  }

  async expireCheckoutSession(sessionId: string): Promise<void> {
    await this.stripe.checkout.sessions.expire(sessionId);
  }

  async capturePaymentIntent(paymentIntentId: string, bookingId: string): Promise<{ chargeId: string }> {
    // A fresh key per attempt: a fixed key would replay the first error for 24 hours.
    // Retries never overlap a running capture (5-minute grace window, CAS on captured_at).
    let intent: Stripe.PaymentIntent;
    try {
      intent = await this.stripe.paymentIntents.capture(
        paymentIntentId,
        {},
        { idempotencyKey: `capture-${bookingId}-${randomUUID()}` },
      );
    } catch (err) {
      // Already captured (e.g. a crash before we saved it) counts as success.
      intent = await this.stripe.paymentIntents.retrieve(paymentIntentId);
      if (intent.status !== "succeeded") throw err;
    }
    const chargeId = typeof intent.latest_charge === "string" ? intent.latest_charge : intent.latest_charge?.id;
    if (!chargeId) throw new Error(`Captured PaymentIntent ${paymentIntentId} has no charge`);
    return { chargeId };
  }

  async cancelPaymentIntent(paymentIntentId: string): Promise<void> {
    try {
      await this.stripe.paymentIntents.cancel(paymentIntentId);
    } catch (err) {
      // Already canceled (e.g. a retried release) counts as success.
      const intent = await this.stripe.paymentIntents.retrieve(paymentIntentId);
      if (intent.status === "canceled") return;
      throw err;
    }
  }

  async createTransfer(input: CreateTransferInput): Promise<{ transferId: string }> {
    // A transfer sent before its id was saved is found by its transfer group, so a retry never pays twice.
    // No idempotency key: it would replay the first error for 24 hours.
    const existing = await this.stripe.transfers.list({ transfer_group: input.bookingId, limit: 1 });
    if (existing.data[0]) return { transferId: existing.data[0].id };
    const transfer = await this.stripe.transfers.create({
      amount: toMinorUnits(input.amountCzk),
      currency: "czk",
      destination: input.destinationAccountId,
      source_transaction: input.chargeId,
      transfer_group: input.bookingId,
    });
    return { transferId: transfer.id };
  }

  async createConnectAccount(email: string): Promise<{ accountId: string }> {
    const account = await this.stripe.accounts.create({
      type: "express",
      country: "CZ",
      email,
      business_type: "individual",
      // Lenders only receive transfers, so card_payments is skipped and onboarding asks for less.
      capabilities: { transfers: { requested: true } },
    });
    return { accountId: account.id };
  }

  async createAccountLink(accountId: string): Promise<{ url: string }> {
    const link = await this.stripe.accountLinks.create({
      account: accountId,
      type: "account_onboarding",
      return_url: `${this.options.frontendUrl}/connect/return`,
      refresh_url: `${this.options.frontendUrl}/connect`,
    });
    return { url: link.url };
  }

  async retrieveConnectAccount(accountId: string): Promise<ConnectAccountState> {
    const account = await this.stripe.accounts.retrieve(accountId);
    return { id: account.id, payoutsEnabled: account.payouts_enabled ?? false };
  }

  // One secret per Dashboard endpoint (platform, connected accounts): the event is accepted
  // when any of them verifies the signature.
  constructWebhookEvent(rawBody: Buffer, signature: string): PaymentWebhookEvent {
    const secrets = this.options.webhookSecrets.filter(Boolean);
    if (secrets.length === 0) throw new Error("No Stripe webhook secret configured");
    let lastError: unknown;
    for (const secret of secrets) {
      try {
        const event = this.stripe.webhooks.constructEvent(rawBody, signature, secret);
        return { id: event.id, type: event.type, object: event.data.object as unknown as Record<string, unknown> };
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  }
}
