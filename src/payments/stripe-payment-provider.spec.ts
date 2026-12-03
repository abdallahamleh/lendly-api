import { describe, it, expect, vi, beforeEach } from "vitest";
import type Stripe from "stripe";
import { StripePaymentProvider, clampCheckoutExpiresAt } from "./stripe-payment-provider.js";

function createStripeStub() {
  return {
    checkout: { sessions: { create: vi.fn(), retrieve: vi.fn(), expire: vi.fn() } },
    paymentIntents: { retrieve: vi.fn(), capture: vi.fn(), cancel: vi.fn() },
    transfers: { create: vi.fn(), list: vi.fn() },
    accounts: { create: vi.fn(), retrieve: vi.fn() },
    accountLinks: { create: vi.fn() },
    webhooks: { constructEvent: vi.fn() },
  };
}

describe("StripePaymentProvider", () => {
  let stripeStub: ReturnType<typeof createStripeStub>;
  let provider: StripePaymentProvider;

  beforeEach(() => {
    stripeStub = createStripeStub();
    const stripe = stripeStub as unknown as Stripe;
    provider = new StripePaymentProvider(stripe, {
      webhookSecrets: ["whsec_x", ""],
      frontendUrl: "http://localhost:4200",
    });
  });

  describe("createCheckoutSession", () => {
    it("creates a manual-capture Checkout Session with the expected params and no idempotency key", async () => {
      stripeStub.checkout.sessions.create.mockResolvedValue({ id: "cs_1", url: "https://checkout.stripe.com/cs_1" });

      const before = Math.floor(Date.now() / 1000);
      const result = await provider.createCheckoutSession({
        bookingId: "booking_1",
        itemTitle: "Drill",
        amountCzk: 300,
        customerEmail: "renter@example.com",
        successUrl: "https://app.example.com/success",
        cancelUrl: "https://app.example.com/cancel",
        expiresAt: new Date(Date.now() + 5 * 3600_000),
      });
      const after = Math.floor(Date.now() / 1000);

      expect(result).toEqual({ id: "cs_1", url: "https://checkout.stripe.com/cs_1" });
      expect(stripeStub.checkout.sessions.create).toHaveBeenCalledTimes(1);

      const call = stripeStub.checkout.sessions.create.mock.calls[0]!;
      const [params] = call;
      expect(params.mode).toBe("payment");
      expect(params.client_reference_id).toBe("booking_1");
      expect(params.line_items[0].price_data).toEqual({
        currency: "czk",
        unit_amount: 30000,
        product_data: { name: "Rental: Drill" },
      });
      expect(params.payment_intent_data.capture_method).toBe("manual");
      expect(params.payment_intent_data.transfer_group).toBe("booking_1");
      expect(params.metadata.bookingId).toBe("booking_1");
      expect(params.success_url).toBe("https://app.example.com/success");
      expect(params.cancel_url).toBe("https://app.example.com/cancel");
      // The requested deadline (5h out) is inside Stripe's range: used as is.
      expect(params.expires_at).toBeGreaterThanOrEqual(before + 5 * 3600 - 1);
      expect(params.expires_at).toBeLessThanOrEqual(after + 5 * 3600);
      // Every click must be able to get a fresh session: no request options at all.
      expect(call).toHaveLength(1);
    });

    it("throws if Stripe returns a session without a url", async () => {
      stripeStub.checkout.sessions.create.mockResolvedValue({ id: "cs_1", url: null });

      await expect(
        provider.createCheckoutSession({
          bookingId: "booking_1",
          itemTitle: "Drill",
          amountCzk: 300,
          customerEmail: "renter@example.com",
          successUrl: "https://app.example.com/success",
          cancelUrl: "https://app.example.com/cancel",
          expiresAt: new Date(Date.now() + 3600_000),
        }),
      ).rejects.toThrow();
    });

    it("clamps expires_at up to 30 min out when the payment deadline is sooner (or already past)", async () => {
      stripeStub.checkout.sessions.create.mockResolvedValue({ id: "cs_1", url: "https://checkout.stripe.com/cs_1" });

      const before = Math.floor(Date.now() / 1000);
      await provider.createCheckoutSession({
        bookingId: "booking_1",
        itemTitle: "Drill",
        amountCzk: 300,
        customerEmail: "renter@example.com",
        successUrl: "https://app.example.com/success",
        cancelUrl: "https://app.example.com/cancel",
        expiresAt: new Date(Date.now() + 5 * 60_000),
      });
      const after = Math.floor(Date.now() / 1000);

      const [params] = stripeStub.checkout.sessions.create.mock.calls[0]!;
      expect(params.expires_at).toBeGreaterThanOrEqual(before + 30 * 60);
      expect(params.expires_at).toBeLessThanOrEqual(after + 32 * 60);
    });

    it("clamps expires_at down to at most 24h out", async () => {
      stripeStub.checkout.sessions.create.mockResolvedValue({ id: "cs_1", url: "https://checkout.stripe.com/cs_1" });

      const before = Math.floor(Date.now() / 1000);
      await provider.createCheckoutSession({
        bookingId: "booking_1",
        itemTitle: "Drill",
        amountCzk: 300,
        customerEmail: "renter@example.com",
        successUrl: "https://app.example.com/success",
        cancelUrl: "https://app.example.com/cancel",
        expiresAt: new Date(Date.now() + 48 * 3600_000),
      });
      const after = Math.floor(Date.now() / 1000);

      const [params] = stripeStub.checkout.sessions.create.mock.calls[0]!;
      expect(params.expires_at).toBeGreaterThanOrEqual(before + 23 * 3600);
      expect(params.expires_at).toBeLessThanOrEqual(after + 24 * 3600);
    });
  });

  describe("clampCheckoutExpiresAt", () => {
    const now = new Date("2026-09-28T10:00:00Z");
    const nowS = now.getTime() / 1000;

    it("keeps a deadline inside [now+30min, now+24h]", () => {
      expect(clampCheckoutExpiresAt(new Date(now.getTime() + 2 * 3600_000), now)).toBe(nowS + 2 * 3600);
    });

    it("raises a deadline below 30 min to just over 30 min", () => {
      const clamped = clampCheckoutExpiresAt(new Date(now.getTime() - 3600_000), now);
      expect(clamped).toBeGreaterThanOrEqual(nowS + 30 * 60);
      expect(clamped).toBeLessThanOrEqual(nowS + 32 * 60);
    });

    it("lowers a deadline above 24h to just under 24h", () => {
      const clamped = clampCheckoutExpiresAt(new Date(now.getTime() + 30 * 3600_000), now);
      expect(clamped).toBeLessThanOrEqual(nowS + 24 * 3600);
      expect(clamped).toBeGreaterThanOrEqual(nowS + 24 * 3600 - 5 * 60);
    });
  });

  describe("retrieveCheckoutSession", () => {
    it("retrieves the session then its PaymentIntent, returning the PI status", async () => {
      stripeStub.checkout.sessions.retrieve.mockResolvedValue({
        id: "cs_1",
        status: "complete",
        url: null,
        payment_intent: "pi_1",
      });
      stripeStub.paymentIntents.retrieve.mockResolvedValue({ id: "pi_1", status: "requires_capture" });

      const result = await provider.retrieveCheckoutSession("cs_1");

      expect(stripeStub.checkout.sessions.retrieve).toHaveBeenCalledWith("cs_1");
      expect(stripeStub.paymentIntents.retrieve).toHaveBeenCalledWith("pi_1");
      expect(result).toEqual({
        id: "cs_1",
        status: "complete",
        url: null,
        paymentIntentId: "pi_1",
        paymentIntentStatus: "requires_capture",
      });
    });

    it("returns an open session's url and null PaymentIntent fields when it has no payment_intent yet", async () => {
      stripeStub.checkout.sessions.retrieve.mockResolvedValue({
        id: "cs_1",
        status: "open",
        url: "https://checkout.stripe.com/cs_1",
        payment_intent: null,
      });

      const result = await provider.retrieveCheckoutSession("cs_1");

      expect(stripeStub.paymentIntents.retrieve).not.toHaveBeenCalled();
      expect(result).toEqual({
        id: "cs_1",
        status: "open",
        url: "https://checkout.stripe.com/cs_1",
        paymentIntentId: null,
        paymentIntentStatus: null,
      });
    });

    it("reports an expired session with no url", async () => {
      stripeStub.checkout.sessions.retrieve.mockResolvedValue({
        id: "cs_1",
        status: "expired",
        url: "https://checkout.stripe.com/cs_1",
        payment_intent: null,
      });

      const result = await provider.retrieveCheckoutSession("cs_1");

      expect(result.status).toBe("expired");
      expect(result.url).toBeNull();
    });

    it("throws on an unknown session status instead of guessing", async () => {
      stripeStub.checkout.sessions.retrieve.mockResolvedValue({
        id: "cs_1",
        status: null,
        url: null,
        payment_intent: null,
      });

      await expect(provider.retrieveCheckoutSession("cs_1")).rejects.toThrow(/unexpected status/);
    });
  });

  describe("expireCheckoutSession", () => {
    it("delegates to Stripe's expire endpoint", async () => {
      stripeStub.checkout.sessions.expire.mockResolvedValue({ id: "cs_1" });

      await provider.expireCheckoutSession("cs_1");

      expect(stripeStub.checkout.sessions.expire).toHaveBeenCalledWith("cs_1");
    });
  });

  describe("capturePaymentIntent", () => {
    it("captures the PaymentIntent and returns the charge id", async () => {
      stripeStub.paymentIntents.capture.mockResolvedValue({ id: "pi_1", latest_charge: "ch_1" });

      const result = await provider.capturePaymentIntent("pi_1", "booking_1");

      expect(stripeStub.paymentIntents.capture).toHaveBeenCalledWith(
        "pi_1",
        {},
        { idempotencyKey: expect.stringMatching(/^capture-booking_1-/) },
      );
      expect(result).toEqual({ chargeId: "ch_1" });
    });

    it("uses a fresh idempotency key on every attempt, so a retry is not answered with the first error", async () => {
      stripeStub.paymentIntents.capture.mockResolvedValue({ id: "pi_1", latest_charge: "ch_1" });

      await provider.capturePaymentIntent("pi_1", "booking_1");
      await provider.capturePaymentIntent("pi_1", "booking_1");

      const firstKey = stripeStub.paymentIntents.capture.mock.calls[0][2].idempotencyKey;
      const secondKey = stripeStub.paymentIntents.capture.mock.calls[1][2].idempotencyKey;
      expect(firstKey).not.toBe(secondKey);
    });

    it("returns the existing charge when capture fails because the PI was already captured", async () => {
      stripeStub.paymentIntents.capture.mockRejectedValue(new Error("This PaymentIntent has already been captured"));
      stripeStub.paymentIntents.retrieve.mockResolvedValue({ id: "pi_1", status: "succeeded", latest_charge: "ch_1" });

      const result = await provider.capturePaymentIntent("pi_1", "booking_1");

      expect(stripeStub.paymentIntents.retrieve).toHaveBeenCalledWith("pi_1");
      expect(result).toEqual({ chargeId: "ch_1" });
    });

    it("rethrows when capture fails and the PI is not captured", async () => {
      const error = new Error("temporary Stripe error");
      stripeStub.paymentIntents.capture.mockRejectedValue(error);
      stripeStub.paymentIntents.retrieve.mockResolvedValue({
        id: "pi_1",
        status: "requires_capture",
        latest_charge: null,
      });

      await expect(provider.capturePaymentIntent("pi_1", "booking_1")).rejects.toThrow(error);
    });

    it("throws when the captured PaymentIntent has no charge", async () => {
      stripeStub.paymentIntents.capture.mockResolvedValue({ id: "pi_1", latest_charge: null });

      await expect(provider.capturePaymentIntent("pi_1", "booking_1")).rejects.toThrow();
    });
  });

  describe("cancelPaymentIntent", () => {
    it("cancels the PaymentIntent on the success path", async () => {
      stripeStub.paymentIntents.cancel.mockResolvedValue({ id: "pi_1", status: "canceled" });

      await expect(provider.cancelPaymentIntent("pi_1")).resolves.toBeUndefined();

      expect(stripeStub.paymentIntents.cancel).toHaveBeenCalledWith("pi_1");
      expect(stripeStub.paymentIntents.retrieve).not.toHaveBeenCalled();
    });

    it("resolves without throwing when cancel fails but the PI is already canceled", async () => {
      stripeStub.paymentIntents.cancel.mockRejectedValue(new Error("already canceled"));
      stripeStub.paymentIntents.retrieve.mockResolvedValue({ id: "pi_1", status: "canceled" });

      await expect(provider.cancelPaymentIntent("pi_1")).resolves.toBeUndefined();

      expect(stripeStub.paymentIntents.retrieve).toHaveBeenCalledWith("pi_1");
    });

    it("rethrows when cancel fails and the PI is not canceled", async () => {
      const error = new Error("cannot cancel");
      stripeStub.paymentIntents.cancel.mockRejectedValue(error);
      stripeStub.paymentIntents.retrieve.mockResolvedValue({ id: "pi_1", status: "requires_capture" });

      await expect(provider.cancelPaymentIntent("pi_1")).rejects.toThrow(error);
    });
  });

  describe("createTransfer", () => {
    it("creates a transfer to the lender's connected account, sourced from the charge", async () => {
      stripeStub.transfers.list.mockResolvedValue({ data: [] });
      stripeStub.transfers.create.mockResolvedValue({ id: "tr_1" });

      const result = await provider.createTransfer({
        bookingId: "booking_1",
        amountCzk: 270,
        destinationAccountId: "acct_1",
        chargeId: "ch_1",
      });

      expect(stripeStub.transfers.create).toHaveBeenCalledWith({
        amount: 27000,
        currency: "czk",
        destination: "acct_1",
        source_transaction: "ch_1",
        transfer_group: "booking_1",
      });
      expect(stripeStub.transfers.list).toHaveBeenCalledWith({ transfer_group: "booking_1", limit: 1 });
      expect(result).toEqual({ transferId: "tr_1" });
    });

    it("returns the booking's existing transfer instead of paying the lender twice", async () => {
      stripeStub.transfers.list.mockResolvedValue({ data: [{ id: "tr_earlier" }] });

      const result = await provider.createTransfer({
        bookingId: "booking_1",
        amountCzk: 270,
        destinationAccountId: "acct_1",
        chargeId: "ch_1",
      });

      expect(stripeStub.transfers.create).not.toHaveBeenCalled();
      expect(result).toEqual({ transferId: "tr_earlier" });
    });
  });

  describe("createConnectAccount", () => {
    it("creates an Express connected account for individuals in CZ", async () => {
      stripeStub.accounts.create.mockResolvedValue({ id: "acct_1" });

      const result = await provider.createConnectAccount("lender@example.com");

      expect(stripeStub.accounts.create).toHaveBeenCalledWith({
        type: "express",
        country: "CZ",
        email: "lender@example.com",
        business_type: "individual",
        capabilities: { transfers: { requested: true } },
      });
      expect(result).toEqual({ accountId: "acct_1" });
    });
  });

  describe("createAccountLink", () => {
    it("creates an onboarding account link pointing back at the frontend", async () => {
      stripeStub.accountLinks.create.mockResolvedValue({ url: "https://connect.stripe.com/link" });

      const result = await provider.createAccountLink("acct_1");

      expect(stripeStub.accountLinks.create).toHaveBeenCalledWith({
        account: "acct_1",
        type: "account_onboarding",
        return_url: "http://localhost:4200/connect/return",
        refresh_url: "http://localhost:4200/connect",
      });
      expect(result).toEqual({ url: "https://connect.stripe.com/link" });
    });
  });

  describe("retrieveConnectAccount", () => {
    it("maps payouts_enabled", async () => {
      stripeStub.accounts.retrieve.mockResolvedValue({ id: "acct_1", payouts_enabled: true });

      const result = await provider.retrieveConnectAccount("acct_1");

      expect(stripeStub.accounts.retrieve).toHaveBeenCalledWith("acct_1");
      expect(result).toEqual({ id: "acct_1", payoutsEnabled: true });
    });

    it("defaults payoutsEnabled to false when Stripe omits it", async () => {
      stripeStub.accounts.retrieve.mockResolvedValue({ id: "acct_1", payouts_enabled: undefined });

      const result = await provider.retrieveConnectAccount("acct_1");

      expect(result).toEqual({ id: "acct_1", payoutsEnabled: false });
    });
  });

  describe("constructWebhookEvent", () => {
    it("verifies the signature and maps the event", () => {
      const rawBody = Buffer.from('{"id":"evt_1"}');
      stripeStub.webhooks.constructEvent.mockReturnValue({
        id: "evt_1",
        type: "checkout.session.completed",
        data: { object: { id: "cs_1" } },
      });

      const result = provider.constructWebhookEvent(rawBody, "t=1,v1=abc");

      expect(stripeStub.webhooks.constructEvent).toHaveBeenCalledWith(rawBody, "t=1,v1=abc", "whsec_x");
      expect(result).toEqual({ id: "evt_1", type: "checkout.session.completed", object: { id: "cs_1" } });
      expect(stripeStub.webhooks.constructEvent).toHaveBeenCalledTimes(1);
    });

    describe("with a second (Connect) endpoint secret", () => {
      const rawBody = Buffer.from('{"id":"evt_2"}');

      beforeEach(() => {
        provider = new StripePaymentProvider(stripeStub as unknown as Stripe, {
          webhookSecrets: ["whsec_platform", "whsec_connect"],
          frontendUrl: "http://localhost:4200",
        });
      });

      it("accepts an event signed with the Connect secret after the platform secret fails", () => {
        stripeStub.webhooks.constructEvent
          .mockImplementationOnce(() => {
            throw new Error("No signatures found matching the expected signature");
          })
          .mockReturnValueOnce({ id: "evt_2", type: "account.updated", data: { object: { id: "acct_1" } } });

        const result = provider.constructWebhookEvent(rawBody, "t=1,v1=def");

        expect(stripeStub.webhooks.constructEvent).toHaveBeenNthCalledWith(1, rawBody, "t=1,v1=def", "whsec_platform");
        expect(stripeStub.webhooks.constructEvent).toHaveBeenNthCalledWith(2, rawBody, "t=1,v1=def", "whsec_connect");
        expect(result).toEqual({ id: "evt_2", type: "account.updated", object: { id: "acct_1" } });
      });

      it("throws when neither secret verifies the signature", () => {
        stripeStub.webhooks.constructEvent.mockImplementation(() => {
          throw new Error("No signatures found matching the expected signature");
        });

        expect(() => provider.constructWebhookEvent(rawBody, "t=1,v1=bad")).toThrow("No signatures found");
        expect(stripeStub.webhooks.constructEvent).toHaveBeenCalledTimes(2);
      });
    });

    it("throws without calling Stripe when no secret is configured", () => {
      provider = new StripePaymentProvider(stripeStub as unknown as Stripe, {
        webhookSecrets: ["", ""],
        frontendUrl: "http://localhost:4200",
      });

      expect(() => provider.constructWebhookEvent(Buffer.from("{}"), "t=1,v1=x")).toThrow("No Stripe webhook secret");
      expect(stripeStub.webhooks.constructEvent).not.toHaveBeenCalled();
    });
  });
});
