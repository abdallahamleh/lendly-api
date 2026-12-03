import { describe, it, expect, beforeEach } from "vitest";
import { FakePaymentProvider } from "./fake-payment-provider.js";

const input = {
  bookingId: "booking_1",
  itemTitle: "Drill",
  amountCzk: 300,
  customerEmail: "renter@example.com",
  successUrl: "https://app.example.com/success",
  cancelUrl: "https://app.example.com/cancel",
  expiresAt: new Date(Date.now() + 3600_000),
};

describe("FakePaymentProvider checkout sessions", () => {
  let provider: FakePaymentProvider;

  beforeEach(() => {
    provider = new FakePaymentProvider();
    provider.autoAuthorize = false;
  });

  it("reports a new session as open, with its url and no PaymentIntent", async () => {
    const created = await provider.createCheckoutSession(input);

    const state = await provider.retrieveCheckoutSession(created.id);

    expect(state).toEqual({
      id: created.id,
      status: "open",
      url: created.url,
      paymentIntentId: null,
      paymentIntentStatus: null,
    });
  });

  it("reports a completed session as complete with an authorized PaymentIntent and no url", async () => {
    const created = await provider.createCheckoutSession(input);
    provider.completeSession(created.id);

    const state = await provider.retrieveCheckoutSession(created.id);

    expect(state.status).toBe("complete");
    expect(state.url).toBeNull();
    expect(state.paymentIntentId).toBe(provider.sessions.get(created.id)!.paymentIntentId);
    expect(state.paymentIntentStatus).toBe("requires_capture");
  });

  it("with autoAuthorize on, treats any non-expired session as complete", async () => {
    provider.autoAuthorize = true;
    const created = await provider.createCheckoutSession(input);

    expect((await provider.retrieveCheckoutSession(created.id)).status).toBe("complete");
    await provider.expireCheckoutSession(created.id);
    expect((await provider.retrieveCheckoutSession(created.id)).status).toBe("expired");
  });

  it("expires an open session, and refuses to expire a completed or already-expired one (like Stripe)", async () => {
    const open = await provider.createCheckoutSession(input);
    const paid = await provider.createCheckoutSession(input);
    provider.completeSession(paid.id);

    await provider.expireCheckoutSession(open.id);

    expect((await provider.retrieveCheckoutSession(open.id)).status).toBe("expired");
    await expect(provider.expireCheckoutSession(open.id)).rejects.toThrow(/already expired/);
    await expect(provider.expireCheckoutSession(paid.id)).rejects.toThrow(/already complete/);
    expect(provider.expireCalls).toEqual([open.id, open.id, paid.id]);
  });

  it("failNext('expireCheckoutSession') fails the next expire once and leaves the session open", async () => {
    const created = await provider.createCheckoutSession(input);
    provider.failNext("expireCheckoutSession");

    await expect(provider.expireCheckoutSession(created.id)).rejects.toThrow();
    expect((await provider.retrieveCheckoutSession(created.id)).status).toBe("open");

    await provider.expireCheckoutSession(created.id);
    expect((await provider.retrieveCheckoutSession(created.id)).status).toBe("expired");
  });

  it("records every created session's input", async () => {
    await provider.createCheckoutSession(input);

    expect(provider.createdSessions).toEqual([input]);
  });
});
