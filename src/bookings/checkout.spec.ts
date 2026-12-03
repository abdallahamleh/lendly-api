import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import { createApp } from "../app.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { registerAsLender, registerAsClient, validItemBody } from "../test-helpers/items.js";
import { requestBooking, acceptBooking, paymentRow, setPayment } from "../test-helpers/bookings.js";
import { bookings } from "../db/schema.js";
import { FakePaymentProvider } from "../payments/fake-payment-provider.js";
import type { Mailer } from "../mail/mailer.js";
import { applyCheckoutCompleted, reapAwaitingPaymentBooking, startCheckout } from "./checkout.js";
import type { BookingDeps } from "./rental-fee.js";

class FakeMailer implements Mailer {
  sent: { to: string; subject: string; html: string }[] = [];

  async sendEmail(to: string, subject: string, html: string): Promise<void> {
    this.sent.push({ to, subject, html });
  }
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

async function bookingRow(bookingId: string) {
  const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
  return row;
}

// An accepted (awaiting_payment) booking. With `startCheckout`, the customer
// also clicked "Pay now", so an open Checkout session is stored.
async function setup(opts: { startCheckout?: boolean } = {}) {
  const paymentProvider = new FakePaymentProvider();
  paymentProvider.autoAuthorize = false;
  const mailer = new FakeMailer();
  const app = createApp({ db: testDb, paymentProvider, mailer });
  const lenderCookie = await registerAsLender(app);
  const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
  const clientCookie = await registerAsClient(app);
  const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
  const bookingId = bookingRes.body.booking.id as string;
  await acceptBooking(app, bookingId, lenderCookie);
  let sessionId: string | null = null;
  if (opts.startCheckout ?? true) {
    const checkout = await request(app).post(`/api/v1/bookings/${bookingId}/checkout`).set("Cookie", clientCookie);
    expect(checkout.status).toBe(200);
    sessionId = (await paymentRow(bookingId)).stripeCheckoutSessionId;
  }
  await flush();
  mailer.sent = [];
  const deps: BookingDeps = { db: testDb, provider: paymentProvider, mailer };
  return { app, paymentProvider, mailer, deps, bookingId, sessionId, clientCookie };
}

// startCheckout takes the booking and payment rows the caller has loaded.
async function startCheckoutFor(deps: BookingDeps, bookingId: string) {
  return startCheckout(deps, await bookingRow(bookingId), await paymentRow(bookingId));
}

describe("startCheckout (Pay now)", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("creates a session, stores it on the payment row and returns its url", async () => {
    const { deps, paymentProvider, bookingId } = await setup({ startCheckout: false });

    const result = await startCheckoutFor(deps, bookingId);

    const storedId = (await paymentRow(bookingId)).stripeCheckoutSessionId!;
    expect(paymentProvider.createdSessions).toHaveLength(1);
    expect(result).toEqual({ ok: true, checkoutUrl: `https://checkout.fake/${storedId}` });
  });

  it("reuses an open stored session instead of creating another", async () => {
    const { deps, paymentProvider, bookingId, sessionId } = await setup();

    const result = await startCheckoutFor(deps, bookingId);

    expect(result).toEqual({ ok: true, checkoutUrl: `https://checkout.fake/${sessionId}` });
    expect(paymentProvider.createdSessions).toHaveLength(1);
    expect((await paymentRow(bookingId)).stripeCheckoutSessionId).toBe(sessionId);
  });

  it("replaces an expired stored session with a new one", async () => {
    const { deps, paymentProvider, bookingId, sessionId } = await setup();
    await paymentProvider.expireCheckoutSession(sessionId!);

    const result = await startCheckoutFor(deps, bookingId);

    const storedId = (await paymentRow(bookingId)).stripeCheckoutSessionId;
    expect(storedId).not.toBe(sessionId);
    expect(paymentProvider.createdSessions).toHaveLength(2);
    expect(result).toEqual({ ok: true, checkoutUrl: `https://checkout.fake/${storedId}` });
  });

  it("applies a stored session the customer already paid and answers already_paid", async () => {
    const { deps, paymentProvider, bookingId, sessionId } = await setup();
    paymentProvider.completeSession(sessionId!);

    const result = await startCheckoutFor(deps, bookingId);

    expect(result).toEqual({ ok: false, code: "already_paid" });
    expect((await bookingRow(bookingId)).status).toBe("paid");
  });

  it("answers payment_processing when the paid session's PaymentIntent is not authorized yet", async () => {
    const { deps, paymentProvider, bookingId, sessionId } = await setup();
    paymentProvider.completeSession(sessionId!);
    paymentProvider.canceledIntents.add(paymentProvider.sessions.get(sessionId!)!.paymentIntentId);

    const result = await startCheckoutFor(deps, bookingId);

    expect(result).toEqual({ ok: false, code: "payment_processing" });
    expect((await bookingRow(bookingId)).status).toBe("awaiting_payment");
  });

  it("answers not_awaiting_payment for a booking in another status", async () => {
    const { deps, bookingId } = await setup({ startCheckout: false });
    await testDb.update(bookings).set({ status: "cancelled" }).where(eq(bookings.id, bookingId));

    expect(await startCheckoutFor(deps, bookingId)).toEqual({ ok: false, code: "not_awaiting_payment" });
  });

  it("answers already_paid for a paid booking", async () => {
    const { deps, bookingId } = await setup({ startCheckout: false });
    await testDb.update(bookings).set({ status: "paid" }).where(eq(bookings.id, bookingId));

    expect(await startCheckoutFor(deps, bookingId)).toEqual({ ok: false, code: "already_paid" });
  });

  it("answers payment_window_closed once the 24h window has passed", async () => {
    const { deps, paymentProvider, bookingId } = await setup({ startCheckout: false });
    await testDb
      .update(bookings)
      .set({ acceptedAt: new Date(Date.now() - 25 * 3600_000) })
      .where(eq(bookings.id, bookingId));

    expect(await startCheckoutFor(deps, bookingId)).toEqual({ ok: false, code: "payment_window_closed" });
    expect(paymentProvider.createdSessions).toHaveLength(0);
  });

  it("answers provider_unavailable when the stored session cannot be retrieved", async () => {
    const { deps, paymentProvider, bookingId } = await setup();
    paymentProvider.failNext("retrieveCheckoutSession");

    expect(await startCheckoutFor(deps, bookingId)).toEqual({ ok: false, code: "provider_unavailable" });
  });

  it("answers provider_unavailable when a new session cannot be created", async () => {
    const { deps, paymentProvider, bookingId } = await setup({ startCheckout: false });
    paymentProvider.failNext("createCheckoutSession");

    expect(await startCheckoutFor(deps, bookingId)).toEqual({ ok: false, code: "provider_unavailable" });
    expect((await paymentRow(bookingId)).stripeCheckoutSessionId).toBeNull();
  });

  it("answers not_awaiting_payment when the booking row is gone by the time the session is stored", async () => {
    const { deps, bookingId } = await setup({ startCheckout: false });
    const booking = await bookingRow(bookingId);
    const payment = await paymentRow(bookingId);
    await testDb.delete(bookings).where(eq(bookings.id, bookingId));

    expect(await startCheckout(deps, booking, payment)).toEqual({ ok: false, code: "not_awaiting_payment" });
  });
});

describe("reapAwaitingPaymentBooking (payment timeout)", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("applies a session the customer actually paid instead of cancelling (-> paid)", async () => {
    const { deps, paymentProvider, bookingId, sessionId } = await setup();
    paymentProvider.completeSession(sessionId!);

    const result = await reapAwaitingPaymentBooking(deps, bookingId);

    expect(result).toBe("applied");
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("paid");
    expect((await paymentRow(bookingId)).stripePaymentIntentId).toBe(
      paymentProvider.sessions.get(sessionId!)!.paymentIntentId,
    );
    expect(row.closeReason).toBeNull();
    expect(paymentProvider.canceledIntents.size).toBe(0);
  });

  it("cancels the booking of an unpaid open session with payment_expired and expires the session", async () => {
    const { deps, paymentProvider, bookingId, sessionId } = await setup();

    const result = await reapAwaitingPaymentBooking(deps, bookingId);
    await flush();

    expect(result).toBe("cancelled");
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("cancelled");
    expect(row.closeReason).toBe("payment_expired");
    expect(row.closedAt).not.toBeNull();
    expect(paymentProvider.expireCalls).toEqual([sessionId]);
    expect(paymentProvider.sessionStatus(sessionId!)).toBe("expired");
  });

  it("still cancels when expiring the session fails", async () => {
    const { deps, paymentProvider, bookingId } = await setup();
    paymentProvider.failNext("expireCheckoutSession");

    const result = await reapAwaitingPaymentBooking(deps, bookingId);
    await flush();

    expect(result).toBe("cancelled");
    expect((await bookingRow(bookingId)).closeReason).toBe("payment_expired");
  });

  it("releases a payment that completes on the session after the reaper closed the booking (the expire lost the race)", async () => {
    const { deps, paymentProvider, bookingId, sessionId } = await setup();
    paymentProvider.failNext("expireCheckoutSession"); // Stripe: the session completed first
    await reapAwaitingPaymentBooking(deps, bookingId);
    await flush();

    paymentProvider.completeSession(sessionId!); // paid in the <=31 min expires_at overrun
    await applyCheckoutCompleted(deps, bookingId, sessionId!);

    const pi = paymentProvider.sessions.get(sessionId!)!.paymentIntentId;
    expect(paymentProvider.canceledIntents.has(pi)).toBe(true);
    expect((await bookingRow(bookingId)).status).toBe("cancelled");
  });

  it("cancels with payment_expired when the customer never clicked Pay now (no session)", async () => {
    const { deps, bookingId } = await setup({ startCheckout: false });

    const result = await reapAwaitingPaymentBooking(deps, bookingId);

    expect(result).toBe("cancelled");
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("cancelled");
    expect(row.closeReason).toBe("payment_expired");
  });

  it("cancels when the stored session already expired, without expiring it again", async () => {
    const { deps, paymentProvider, bookingId, sessionId } = await setup();
    await paymentProvider.expireCheckoutSession(sessionId!);

    const result = await reapAwaitingPaymentBooking(deps, bookingId);
    await flush();
    expect(paymentProvider.expireCalls).toEqual([sessionId]); // only the setup's own call

    expect(result).toBe("cancelled");
    expect((await bookingRow(bookingId)).closeReason).toBe("payment_expired");
  });

  it("cancels with payment_expired when Stripe no longer knows the session (resource_missing)", async () => {
    const { deps, paymentProvider, bookingId } = await setup();
    paymentProvider.failNext(
      "retrieveCheckoutSession",
      Object.assign(new Error("No such checkout.session"), { code: "resource_missing" }),
    );

    const result = await reapAwaitingPaymentBooking(deps, bookingId);

    expect(result).toBe("cancelled");
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("cancelled");
    expect(row.closeReason).toBe("payment_expired");
  });

  it("leaves the row alone and records paymentError when Stripe can't be asked", async () => {
    const { deps, paymentProvider, bookingId } = await setup();
    paymentProvider.failNext("retrieveCheckoutSession");

    const result = await reapAwaitingPaymentBooking(deps, bookingId);

    expect(result).toBe("payment-error");
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("awaiting_payment");
    expect(row.closeReason).toBeNull();
    expect((await paymentRow(bookingId)).error).toContain("retrieveCheckoutSession");
  });

  it("treats a completed session whose PaymentIntent was canceled as unpaid and closes the booking", async () => {
    const { deps, paymentProvider, bookingId, sessionId } = await setup();
    paymentProvider.completeSession(sessionId!);
    await paymentProvider.cancelPaymentIntent(paymentProvider.sessions.get(sessionId!)!.paymentIntentId);

    const result = await reapAwaitingPaymentBooking(deps, bookingId);

    expect(result).toBe("cancelled");
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("cancelled");
    expect(row.closeReason).toBe("payment_expired");
    expect((await paymentRow(bookingId)).stripePaymentIntentId).toBeNull();
  });

  it("leaves the row alone when a completed session's PaymentIntent may still turn into money (processing)", async () => {
    const { deps, paymentProvider, bookingId, sessionId } = await setup();
    paymentProvider.completeSession(sessionId!);
    const real = await paymentProvider.retrieveCheckoutSession(sessionId!);
    vi.spyOn(paymentProvider, "retrieveCheckoutSession").mockResolvedValue({
      ...real,
      paymentIntentStatus: "processing",
    });

    const result = await reapAwaitingPaymentBooking(deps, bookingId);

    expect(result).toBe("payment-error");
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("awaiting_payment");
    expect((await paymentRow(bookingId)).error).toContain("processing");
  });

  it("is a no-op for a booking that is no longer awaiting payment", async () => {
    const { deps, paymentProvider, bookingId, sessionId } = await setup();
    paymentProvider.completeSession(sessionId!);
    await applyCheckoutCompleted(deps, bookingId, sessionId!);

    const result = await reapAwaitingPaymentBooking(deps, bookingId);

    expect(result).toBe("noop");
    expect((await bookingRow(bookingId)).status).toBe("paid");
    expect(paymentProvider.canceledIntents.size).toBe(0);
  });
});

describe("applyCheckoutCompleted races and orphans", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("applies exactly once, without releasing the winner's hold, when the webhook and confirm-payment race on the same payment", async () => {
    const { deps, paymentProvider, mailer, bookingId, sessionId } = await setup();
    paymentProvider.completeSession(sessionId!);

    const results = await Promise.all([
      applyCheckoutCompleted(deps, bookingId, sessionId!), // webhook
      applyCheckoutCompleted(deps, bookingId), // confirm-payment
    ]);
    await flush();

    expect(results.filter((r) => r === "applied")).toHaveLength(1);
    expect(results.filter((r) => r === "already")).toHaveLength(1);
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("paid");
    expect(paymentProvider.canceledIntents.size).toBe(0);
    expect(mailer.sent).toHaveLength(2);
  });

  it("releases the hold when a concurrent cancellation wins the race (lost race -> claimAndReleaseIfCancelled)", async () => {
    const { deps, paymentProvider, bookingId, sessionId } = await setup();
    paymentProvider.completeSession(sessionId!);

    // Hold an uncommitted cancel on the row so applyCheckoutCompleted reads
    // the still-committed awaiting_payment row, then blocks on its CAS and
    // loses once the cancel commits. Deterministic, not timing-dependent.
    let releaseHold!: () => void;
    const holdReleased = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const holdingTx = testDb.transaction(async (tx) => {
      await tx
        .update(bookings)
        .set({ status: "cancelled", closeReason: "cancelled_by_customer", closedAt: new Date() })
        .where(eq(bookings.id, bookingId));
      await holdReleased;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const applyPromise = applyCheckoutCompleted(deps, bookingId, sessionId!);
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseHold();
    const [result] = await Promise.all([applyPromise, holdingTx]);

    expect(result).toBe("already");
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("cancelled");
    const pi = paymentProvider.sessions.get(sessionId!)!.paymentIntentId;
    expect((await paymentRow(bookingId)).stripePaymentIntentId).toBe(pi);
    expect((await paymentRow(bookingId)).releasedAt).not.toBeNull();
    expect(paymentProvider.canceledIntents.has(pi)).toBe(true);
  });

  it("releases a late payment on an already-cancelled booking once, even when delivered twice", async () => {
    const { deps, paymentProvider, bookingId, sessionId } = await setup();
    await testDb
      .update(bookings)
      .set({ status: "cancelled", closeReason: "payment_expired", closedAt: new Date() })
      .where(eq(bookings.id, bookingId));
    paymentProvider.completeSession(sessionId!);
    const pi = paymentProvider.sessions.get(sessionId!)!.paymentIntentId;

    expect(await applyCheckoutCompleted(deps, bookingId, sessionId!)).toBe("already");
    expect(await applyCheckoutCompleted(deps, bookingId, sessionId!)).toBe("already");

    const row = await bookingRow(bookingId);
    expect(row.status).toBe("cancelled");
    expect((await paymentRow(bookingId)).stripePaymentIntentId).toBe(pi);
    expect(paymentProvider.canceledIntents).toEqual(new Set([pi]));
  });

  it("cancels an orphan PaymentIntent from a second session completing on a paid booking", async () => {
    const { deps, paymentProvider, bookingId, sessionId } = await setup();
    paymentProvider.completeSession(sessionId!);
    await applyCheckoutCompleted(deps, bookingId, sessionId!);
    const paid = await bookingRow(bookingId);
    const paidPayment = await paymentRow(bookingId);
    const orphan = await paymentProvider.createCheckoutSession({
      bookingId,
      itemTitle: "Cordless Drill",
      amountCzk: paid.rentalFeeCzk,
      customerEmail: "client@example.com",
      successUrl: "https://example.test/s",
      cancelUrl: "https://example.test/c",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    paymentProvider.completeSession(orphan.id);
    const orphanPi = paymentProvider.sessions.get(orphan.id)!.paymentIntentId;

    const result = await applyCheckoutCompleted(deps, bookingId, orphan.id);

    expect(result).toBe("already");
    expect(paymentProvider.canceledIntents).toEqual(new Set([orphanPi]));
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("paid");
    expect((await paymentRow(bookingId)).stripePaymentIntentId).toBe(paidPayment.stripePaymentIntentId);
  });

  it("cancels an orphan PaymentIntent completing on a cancelled booking that already released a different one", async () => {
    const { deps, paymentProvider, bookingId, sessionId } = await setup();
    await testDb
      .update(bookings)
      .set({ status: "cancelled", closeReason: "payment_expired", closedAt: new Date() })
      .where(eq(bookings.id, bookingId));
    paymentProvider.completeSession(sessionId!);
    await applyCheckoutCompleted(deps, bookingId, sessionId!); // claims + releases the first PI
    const orphan = await paymentProvider.createCheckoutSession({
      bookingId,
      itemTitle: "Cordless Drill",
      amountCzk: 300,
      customerEmail: "client@example.com",
      successUrl: "https://example.test/s",
      cancelUrl: "https://example.test/c",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    paymentProvider.completeSession(orphan.id);

    await applyCheckoutCompleted(deps, bookingId, orphan.id);

    expect(paymentProvider.canceledIntents).toEqual(
      new Set([
        paymentProvider.sessions.get(sessionId!)!.paymentIntentId,
        paymentProvider.sessions.get(orphan.id)!.paymentIntentId,
      ]),
    );
  });

  it("returns not-authorized and changes nothing for a session that isn't paid yet", async () => {
    const { deps, bookingId, sessionId } = await setup();

    expect(await applyCheckoutCompleted(deps, bookingId, sessionId!)).toBe("not-authorized");
    expect((await bookingRow(bookingId)).status).toBe("awaiting_payment");
  });
});

afterAll(async () => {
  await closeTestDb();
});
