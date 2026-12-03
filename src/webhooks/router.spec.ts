import { describe, it, expect, beforeEach, afterAll } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import { createApp } from "../app.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { bookings, stripeEvents, users } from "../db/schema.js";
import { registerAsLender, registerAsClient, validItemBody } from "../test-helpers/items.js";
import { requestBooking, acceptBooking, paymentRow } from "../test-helpers/bookings.js";
import { FakePaymentProvider } from "../payments/fake-payment-provider.js";
import type { Mailer } from "../mail/mailer.js";

class FakeMailer implements Mailer {
  sent: { to: string; subject: string; html: string }[] = [];

  async sendEmail(to: string, subject: string, html: string): Promise<void> {
    this.sent.push({ to, subject, html });
  }
}

type WebhookEventBody = { id: string; type: string; data: { object: Record<string, unknown> } };

// Per FakePaymentProvider.constructWebhookEvent's documented test contract:
// header "stripe-signature", body JSON { id, type, data: { object } }.
// Pass signature = null to omit the header entirely (the "missing" case).
function postEvent(
  app: ReturnType<typeof createApp>,
  event: WebhookEventBody,
  signature: string | null = "valid-signature",
) {
  const req = request(app).post("/api/v1/webhooks/stripe").set("content-type", "application/json");
  if (signature !== null) req.set("stripe-signature", signature);
  return req.send(JSON.stringify(event));
}

// Request + accept + "Pay now": an awaiting_payment booking with a stored,
// still-open Checkout session. Paying it (completeSession) is left to the test.
async function createAwaitingPaymentBooking(
  app: ReturnType<typeof createApp>,
  paymentProvider: FakePaymentProvider,
  lenderEmail: string,
  clientEmail: string,
): Promise<{ bookingId: string; sessionId: string; lenderCookie: string[]; clientCookie: string[] }> {
  const lenderCookie = await registerAsLender(app, lenderEmail);
  const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
  const clientCookie = await registerAsClient(app, clientEmail);
  const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
  const bookingId = bookingRes.body.booking.id as string;
  await acceptBooking(app, bookingId, lenderCookie);
  const checkoutRes = await request(app).post(`/api/v1/bookings/${bookingId}/checkout`).set("Cookie", clientCookie);
  expect(checkoutRes.status).toBe(200);
  const { stripeCheckoutSessionId } = await paymentRow(bookingId);
  expect(stripeCheckoutSessionId).not.toBeNull();
  return { bookingId, sessionId: stripeCheckoutSessionId!, lenderCookie, clientCookie };
}

function completedEvent(id: string, bookingId: string, sessionId: string): WebhookEventBody {
  return {
    id,
    type: "checkout.session.completed",
    data: { object: { id: sessionId, client_reference_id: bookingId } },
  };
}

function expiredEvent(id: string, bookingId: string, sessionId: string): WebhookEventBody {
  return { id, type: "checkout.session.expired", data: { object: { id: sessionId, client_reference_id: bookingId } } };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

async function bookingRow(bookingId: string) {
  const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
  return row;
}

describe("POST /webhooks/stripe", () => {
  let paymentProvider: FakePaymentProvider;
  let mailer: FakeMailer;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    await truncateAllTables();
    paymentProvider = new FakePaymentProvider();
    paymentProvider.autoAuthorize = false;
    mailer = new FakeMailer();
    mailer.sent = [];
    app = createApp({ db: testDb, paymentProvider, mailer });
  });

  it("rejects a missing signature with 400 and writes no stripe_events row", async () => {
    const res = await postEvent(
      app,
      { id: "evt_missing_sig", type: "checkout.session.completed", data: { object: {} } },
      null,
    );

    expect(res.status).toBe(400);
    const rows = await testDb.select().from(stripeEvents).where(eq(stripeEvents.id, "evt_missing_sig"));
    expect(rows).toHaveLength(0);
  });

  it("rejects an invalid signature with 400 and writes no stripe_events row", async () => {
    const res = await postEvent(
      app,
      { id: "evt_bad_sig", type: "checkout.session.completed", data: { object: {} } },
      "not-the-right-signature",
    );

    expect(res.status).toBe(400);
    const rows = await testDb.select().from(stripeEvents).where(eq(stripeEvents.id, "evt_bad_sig"));
    expect(rows).toHaveLength(0);
  });

  it("checkout.session.completed moves the booking to paid and emails the lender and the customer once", async () => {
    const { bookingId, sessionId } = await createAwaitingPaymentBooking(
      app,
      paymentProvider,
      "wh-lender-1@example.com",
      "wh-client-1@example.com",
    );
    paymentProvider.completeSession(sessionId);
    // Registration/accept emails — clear them so we only assert on the webhook's.
    await flush();
    mailer.sent = [];

    const res = await postEvent(app, completedEvent("evt_completed_1", bookingId, sessionId));
    await flush();

    expect(res.status).toBe(200);
    const booking = await bookingRow(bookingId);
    expect(booking.status).toBe("paid");
    expect(booking.paidAt).not.toBeNull();
    expect((await paymentRow(bookingId)).stripePaymentIntentId).toBe(
      paymentProvider.sessions.get(sessionId)!.paymentIntentId,
    );
    expect(mailer.sent.map((m) => m.to).sort()).toEqual(["wh-client-1@example.com", "wh-lender-1@example.com"]);
  });

  it("redelivering the same event id is a no-op the second time", async () => {
    const { bookingId, sessionId } = await createAwaitingPaymentBooking(
      app,
      paymentProvider,
      "wh-lender-2@example.com",
      "wh-client-2@example.com",
    );
    paymentProvider.completeSession(sessionId);
    await flush();
    mailer.sent = [];
    const event = completedEvent("evt_completed_dup", bookingId, sessionId);

    const first = await postEvent(app, event);
    await flush();
    const second = await postEvent(app, event);
    await flush();

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(true);
    expect((await bookingRow(bookingId)).status).toBe("paid");
    expect(mailer.sent).toHaveLength(2);
  });

  it("a second, different completed event for the same session is also a no-op", async () => {
    const { bookingId, sessionId } = await createAwaitingPaymentBooking(
      app,
      paymentProvider,
      "wh-lender-2b@example.com",
      "wh-client-2b@example.com",
    );
    paymentProvider.completeSession(sessionId);
    await postEvent(app, completedEvent("evt_completed_a", bookingId, sessionId));
    await flush();
    mailer.sent = [];

    const res = await postEvent(app, completedEvent("evt_completed_b", bookingId, sessionId));
    await flush();

    expect(res.status).toBe(200);
    expect((await bookingRow(bookingId)).status).toBe("paid");
    expect(paymentProvider.canceledIntents.size).toBe(0);
    expect(mailer.sent).toHaveLength(0);
  });

  it("deletes the stripe_events row on handler failure so a redelivery reprocesses", async () => {
    const { bookingId, sessionId } = await createAwaitingPaymentBooking(
      app,
      paymentProvider,
      "wh-lender-3@example.com",
      "wh-client-3@example.com",
    );
    paymentProvider.completeSession(sessionId);
    const event = completedEvent("evt_completed_fail", bookingId, sessionId);
    paymentProvider.failNext("retrieveCheckoutSession");

    const failedRes = await postEvent(app, event);

    expect(failedRes.status).toBe(500);
    const rowsAfterFailure = await testDb.select().from(stripeEvents).where(eq(stripeEvents.id, "evt_completed_fail"));
    expect(rowsAfterFailure).toHaveLength(0);
    expect((await bookingRow(bookingId)).status).toBe("awaiting_payment");

    const retryRes = await postEvent(app, event);
    await flush();

    expect(retryRes.status).toBe(200);
    expect((await bookingRow(bookingId)).status).toBe("paid");
  });

  it("cancels an orphan PaymentIntent completing on an already-paid booking, leaving the booking's own hold alone", async () => {
    const { bookingId, sessionId } = await createAwaitingPaymentBooking(
      app,
      paymentProvider,
      "wh-lender-4@example.com",
      "wh-client-4@example.com",
    );
    paymentProvider.completeSession(sessionId);
    await postEvent(app, completedEvent("evt_completed_paid", bookingId, sessionId));
    const paid = await bookingRow(bookingId);
    const paidPayment = await paymentRow(bookingId);
    expect(paid.status).toBe("paid");

    // A duplicate session for the same booking (e.g. a second tab) that the
    // customer also paid.
    const orphan = await paymentProvider.createCheckoutSession({
      bookingId,
      itemTitle: "Cordless Drill",
      amountCzk: paid.rentalFeeCzk,
      customerEmail: "wh-client-4@example.com",
      successUrl: "https://example.test/s",
      cancelUrl: "https://example.test/c",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    paymentProvider.completeSession(orphan.id);
    const orphanPi = paymentProvider.sessions.get(orphan.id)!.paymentIntentId;

    const res = await postEvent(app, completedEvent("evt_completed_orphan", bookingId, orphan.id));

    expect(res.status).toBe(200);
    expect(paymentProvider.canceledIntents.has(orphanPi)).toBe(true);
    expect(paymentProvider.canceledIntents.has(paidPayment.stripePaymentIntentId!)).toBe(false);
    const after = await bookingRow(bookingId);
    expect(after.status).toBe("paid");
    expect((await paymentRow(bookingId)).stripePaymentIntentId).toBe(paidPayment.stripePaymentIntentId);
  });

  it("releases a late payment that completes after the booking was cancelled", async () => {
    const { bookingId, sessionId, clientCookie } = await createAwaitingPaymentBooking(
      app,
      paymentProvider,
      "wh-lender-5@example.com",
      "wh-client-5@example.com",
    );
    const cancelRes = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie);
    expect(cancelRes.status).toBe(200);
    await flush();
    // The customer finished paying in another tab just before the expire landed.
    paymentProvider.sessions.get(sessionId)!.expired = false;
    paymentProvider.completeSession(sessionId);
    const pi = paymentProvider.sessions.get(sessionId)!.paymentIntentId;

    const res = await postEvent(app, completedEvent("evt_completed_late", bookingId, sessionId));

    expect(res.status).toBe(200);
    const after = await bookingRow(bookingId);
    expect(after.status).toBe("cancelled");
    expect((await paymentRow(bookingId)).stripePaymentIntentId).toBe(pi);
    expect((await paymentRow(bookingId)).releasedAt).not.toBeNull();
    expect(paymentProvider.canceledIntents.has(pi)).toBe(true);
  });

  it("checkout.session.expired is recorded and ignored: the booking and its stored session are untouched", async () => {
    const { bookingId, sessionId } = await createAwaitingPaymentBooking(
      app,
      paymentProvider,
      "wh-lender-6@example.com",
      "wh-client-6@example.com",
    );
    await paymentProvider.expireCheckoutSession(sessionId);

    const res = await postEvent(app, expiredEvent("evt_expired_1", bookingId, sessionId));

    expect(res.status).toBe(200);
    const booking = await bookingRow(bookingId);
    expect(booking.status).toBe("awaiting_payment");
    expect(booking.closeReason).toBeNull();
    expect((await paymentRow(bookingId)).stripeCheckoutSessionId).toBe(sessionId);
  });

  it("account.updated sets stripePayoutsEnabled for a known account and ignores an unknown one", async () => {
    const email = "wh-lender-6@example.com";
    await registerAsLender(app, email);
    await testDb.update(users).set({ stripePayoutsEnabled: false }).where(eq(users.email, email));
    const [user] = await testDb.select().from(users).where(eq(users.email, email));
    const accountId = user.stripeAccountId!;

    const unknownRes = await postEvent(app, {
      id: "evt_account_unknown",
      type: "account.updated",
      data: { object: { id: "acct_does_not_exist", payouts_enabled: true } },
    });
    expect(unknownRes.status).toBe(200);
    const [afterUnknown] = await testDb.select().from(users).where(eq(users.email, email));
    expect(afterUnknown.stripePayoutsEnabled).toBe(false);

    const knownRes = await postEvent(app, {
      id: "evt_account_known",
      type: "account.updated",
      data: { object: { id: accountId, payouts_enabled: true } },
    });
    expect(knownRes.status).toBe(200);
    const [afterKnown] = await testDb.select().from(users).where(eq(users.email, email));
    expect(afterKnown.stripePayoutsEnabled).toBe(true);
  });

  it("ignores an unknown event type but still records it", async () => {
    const res = await postEvent(app, {
      id: "evt_unknown_type",
      type: "some.unhandled.event",
      data: { object: {} },
    });

    expect(res.status).toBe(200);
    const rows = await testDb.select().from(stripeEvents).where(eq(stripeEvents.id, "evt_unknown_type"));
    expect(rows).toHaveLength(1);
  });

  it("returns 200 for a completed event referencing an unknown booking id", async () => {
    const res = await postEvent(app, {
      id: "evt_completed_unknown_booking",
      type: "checkout.session.completed",
      data: { object: { id: "cs_unknown", client_reference_id: "00000000-0000-0000-0000-000000000000" } },
    });

    expect(res.status).toBe(200);
  });
});

afterAll(async () => {
  await closeTestDb();
});
