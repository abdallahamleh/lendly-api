import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import { createApp } from "../app.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import {
  registerAsLender,
  registerAsClient,
  validItemBody,
  TEST_CUSTOMER_PICKUP_POINT_ID,
} from "../test-helpers/items.js";
import {
  requestBooking,
  acceptBooking,
  payBooking,
  createPaidBooking,
  completeHandover,
  packetRow,
  paymentRow,
  setPacket,
  setPayment,
} from "../test-helpers/bookings.js";
import {
  DECISION_WINDOW_MS,
  PAYMENT_WINDOW_MS,
  PARCEL_DROPOFF_WINDOW_MS,
  IN_PERSON_HANDOVER_WINDOW_MS,
  HANDOVER_CONFIRM_WINDOW_MS,
  REVIEW_WINDOW_MS,
} from "./statuses.js";
import { formatPragueDateTime } from "../mail/templates.js";
import { env } from "../env.js";
import { bookings, items, reviews, users } from "../db/schema.js";
import { FakePaymentProvider } from "../payments/fake-payment-provider.js";
import { FakePacketProvider } from "../packeta/fake-packet-provider.js";
import type { Mailer } from "../mail/mailer.js";

class FakeMailer implements Mailer {
  sent: { to: string; subject: string; html: string }[] = [];

  async sendEmail(to: string, subject: string, html: string): Promise<void> {
    this.sent.push({ to, subject, html });
  }
}

// Flushes the microtask queue so fire-and-forget email/provider calls (never
// awaited by the handlers) land before assertions run.
async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("GET /bookings/mine", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("returns only the caller's own bookings as customer", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    await requestBooking(app, createRes.body.item.id, clientCookie);

    const res = await request(app).get("/api/v1/bookings/mine").set("Cookie", clientCookie);

    expect(res.status).toBe(200);
    expect(res.body.bookings).toHaveLength(1);
    expect(res.body.bookings[0].status).toBe("pending");
  });

  it("rejects with 401 when there is no session", async () => {
    const app = createApp({ db: testDb });
    const res = await request(app).get("/api/v1/bookings/mine");
    expect(res.status).toBe(401);
  });

  it("includes item.handoverMethod matching the source item's value", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    await requestBooking(app, createRes.body.item.id, clientCookie);

    const res = await request(app).get("/api/v1/bookings/mine").set("Cookie", clientCookie);

    expect(res.body.bookings[0].item.handoverMethod).toBe(validItemBody.handoverMethod);
  });
});

describe("GET /bookings/incoming", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("returns pending requests against the caller's own items", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    await requestBooking(app, createRes.body.item.id, clientCookie);

    const res = await request(app).get("/api/v1/bookings/incoming").set("Cookie", lenderCookie);

    expect(res.status).toBe(200);
    expect(res.body.bookings).toHaveLength(1);
    expect(res.body.bookings[0].status).toBe("pending");
    expect(res.body.bookings[0].counterparty.name).toBe("Test Client");
  });

  // the lender now sees awaiting_payment requests too — the customer
  // still needs to pay, but the lender already committed to the request.
  it("includes awaiting_payment bookings", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    await acceptBooking(app, bookingRes.body.booking.id, lenderCookie);

    const res = await request(app).get("/api/v1/bookings/incoming").set("Cookie", lenderCookie);

    expect(res.status).toBe(200);
    expect(res.body.bookings).toHaveLength(1);
    expect(res.body.bookings[0].status).toBe("awaiting_payment");
  });

  it("returns an empty list for a caller with no listings", async () => {
    const app = createApp({ db: testDb });
    const clientCookie = await registerAsClient(app);

    const res = await request(app).get("/api/v1/bookings/incoming").set("Cookie", clientCookie);

    expect(res.status).toBe(200);
    expect(res.body.bookings).toHaveLength(0);
  });

  it("includes item.handoverMethod matching the source item's value", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    await requestBooking(app, createRes.body.item.id, clientCookie);

    const res = await request(app).get("/api/v1/bookings/incoming").set("Cookie", lenderCookie);

    expect(res.body.bookings[0].item.handoverMethod).toBe(validItemBody.handoverMethod);
  });
});

describe("POST /bookings/:id/accept", () => {
  const fakeMailer = new FakeMailer();

  beforeEach(async () => {
    await truncateAllTables();
    fakeMailer.sent = [];
  });

  async function createPendingBooking(app: ReturnType<typeof createApp>) {
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    return {
      lenderCookie,
      clientCookie,
      itemId: createRes.body.item.id as string,
      bookingId: bookingRes.body.booking.id as string,
    };
  }

  it("lets the lender accept a pending booking", async () => {
    const app = createApp({ db: testDb });
    const { lenderCookie, bookingId } = await createPendingBooking(app);

    const res = await acceptBooking(app, bookingId, lenderCookie);

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("awaiting_payment");
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    expect(row.acceptedAt).not.toBeNull();
  });

  it("409s lender_not_payout_ready when the lender's payouts were switched off after the request", async () => {
    const app = createApp({ db: testDb });
    const { lenderCookie, bookingId } = await createPendingBooking(app);
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    await testDb.update(users).set({ stripePayoutsEnabled: false }).where(eq(users.id, row.lenderId));

    const res = await acceptBooking(app, bookingId, lenderCookie);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("lender_not_payout_ready");
    expect((await testDb.select().from(bookings).where(eq(bookings.id, bookingId)))[0].status).toBe("pending");
  });

  it("rejects with 403 when the caller isn't the lender", async () => {
    const app = createApp({ db: testDb });
    const { clientCookie, bookingId } = await createPendingBooking(app);

    const res = await acceptBooking(app, bookingId, clientCookie);

    expect(res.status).toBe(403);
  });

  it("rejects accepting an already-accepted booking with 409", async () => {
    const app = createApp({ db: testDb });
    const { lenderCookie, bookingId } = await createPendingBooking(app);
    await acceptBooking(app, bookingId, lenderCookie);

    const res = await acceptBooking(app, bookingId, lenderCookie);

    expect(res.status).toBe(409);
  });

  it("rejects accepting a box_fitting booking with 409 when the lender has no Packeta pickup point set", async () => {
    const app = createApp({ db: testDb });
    const { lenderCookie, bookingId } = await createPendingBooking(app);
    await testDb.update(users).set({ packetaDefaultPickupPointId: null }).where(eq(users.email, "lender@example.com"));

    const res = await acceptBooking(app, bookingId, lenderCookie);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("packeta_pickup_point_required");
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    expect(row.status).toBe("pending");
  });

  it("does not require a lender pickup point for an oversized_hazmat booking (accept regression check)", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    await testDb.update(users).set({ packetaDefaultPickupPointId: null }).where(eq(users.email, "lender@example.com"));
    const createRes = await request(app)
      .post("/api/v1/items")
      .set("Cookie", lenderCookie)
      .send({ ...validItemBody, handoverMethod: "oversized_hazmat" });
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);

    const res = await acceptBooking(app, bookingRes.body.booking.id, lenderCookie);

    expect(res.status).toBe(200);
  });

  // Packets are created by the sweep after payment, never by the accept handler.
  it("does not create a Packeta packet on accept, even for a box_fitting booking", async () => {
    const app = createApp({ db: testDb });
    const { lenderCookie, bookingId } = await createPendingBooking(app);

    const res = await acceptBooking(app, bookingId, lenderCookie);

    expect(res.status).toBe(200);
    expect((await packetRow(bookingId, "dropoff")).packetId).toBeNull();
  });

  it("emails the customer that the booking was accepted", async () => {
    const app = createApp({ db: testDb, mailer: fakeMailer });
    const { lenderCookie, bookingId } = await createPendingBooking(app);
    // requestBooking fires a new-request email to the lender — clear it
    // before asserting on the accept-triggered email specifically.
    fakeMailer.sent = [];

    const res = await acceptBooking(app, bookingId, lenderCookie);
    expect(res.status).toBe(200);
    await flush();

    expect(fakeMailer.sent).toHaveLength(1);
    expect(fakeMailer.sent[0]).toMatchObject({ to: "client@example.com" });
    expect(fakeMailer.sent[0].subject).toContain("accepted");
  });

  it("auto-declines sibling pending requests for the same item, with reason other_request_accepted, and emails them", async () => {
    const app = createApp({ db: testDb, mailer: fakeMailer });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const client1Cookie = await registerAsClient(app, "client1@example.com");
    const client2Cookie = await registerAsClient(app, "client2@example.com");
    const booking1Res = await requestBooking(app, createRes.body.item.id, client1Cookie);
    const booking2Res = await requestBooking(app, createRes.body.item.id, client2Cookie);
    fakeMailer.sent = [];

    const res = await acceptBooking(app, booking1Res.body.booking.id, lenderCookie);
    expect(res.status).toBe(200);
    await flush();

    const [declinedRow] = await testDb.select().from(bookings).where(eq(bookings.id, booking2Res.body.booking.id));
    expect(declinedRow.status).toBe("rejected");
    expect(declinedRow.closeReason).toBe("other_request_accepted");

    expect(fakeMailer.sent).toContainEqual(
      expect.objectContaining({ to: "client1@example.com", subject: expect.stringContaining("accepted") }),
    );
    expect(fakeMailer.sent).toContainEqual(
      expect.objectContaining({ to: "client2@example.com", subject: expect.stringContaining("declined") }),
    );
  });

  it("accepts exactly one of two concurrent accept requests for different pending bookings on the same item", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const client1Cookie = await registerAsClient(app, "client1@example.com");
    const client2Cookie = await registerAsClient(app, "client2@example.com");
    const booking1Res = await requestBooking(app, createRes.body.item.id, client1Cookie);
    const booking2Res = await requestBooking(app, createRes.body.item.id, client2Cookie);

    const [res1, res2] = await Promise.all([
      acceptBooking(app, booking1Res.body.booking.id, lenderCookie),
      acceptBooking(app, booking2Res.body.booking.id, lenderCookie),
    ]);

    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([200, 409]);

    // The winner's own accept transaction auto-declines its sibling pending
    // request for the same item (step 3) before releasing the item-row lock
    // it took in step 1, so by the time the loser's transaction is unblocked
    // its own booking has typically already flipped to "rejected" — the CAS
    // in step 2 (and the bookings_one_out_per_item unique index it can hit)
    // is what actually produces the loser's 409 either way. Only one
    // booking may ever reach awaiting_payment for the item.
    const rows = await testDb.select().from(bookings).where(eq(bookings.itemId, createRes.body.item.id));
    const awaitingPayment = rows.filter((r) => r.status === "awaiting_payment");
    expect(awaitingPayment).toHaveLength(1);
    expect(rows).toHaveLength(2);
  });

  it("refuses a 4th accept for a customer who already has 3 awaiting_payment bookings, leaving it pending and its siblings untouched", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const clientCookie = await registerAsClient(app, "capped-client@example.com");
    const otherClientCookie = await registerAsClient(app, "sibling-client@example.com");

    const bookingIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const itemRes = await request(app)
        .post("/api/v1/items")
        .set("Cookie", lenderCookie)
        .send({ ...validItemBody, title: `Cap item ${i}` });
      const bookingRes = await requestBooking(app, itemRes.body.item.id, clientCookie);
      expect(bookingRes.status).toBe(201);
      bookingIds.push(bookingRes.body.booking.id);
    }
    const [fourthBooking] = await testDb.select().from(bookings).where(eq(bookings.id, bookingIds[3]));
    const siblingRes = await requestBooking(app, fourthBooking.itemId, otherClientCookie);
    expect(siblingRes.status).toBe(201);

    for (const id of bookingIds.slice(0, 3)) {
      expect((await acceptBooking(app, id, lenderCookie)).status).toBe(200);
    }
    const res = await acceptBooking(app, bookingIds[3], lenderCookie);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("too_many_unpaid");
    expect(res.body.error).toBe("This customer already has too many unpaid bookings");
    const [fourthRow] = await testDb.select().from(bookings).where(eq(bookings.id, bookingIds[3]));
    expect(fourthRow.status).toBe("pending");
    const [siblingRow] = await testDb.select().from(bookings).where(eq(bookings.id, siblingRes.body.booking.id));
    expect(siblingRow.status).toBe("pending");
  });

  it("returns 409 when accepting after the item has been retired", async () => {
    const app = createApp({ db: testDb });
    const { lenderCookie, bookingId, itemId } = await createPendingBooking(app);
    await testDb.update(items).set({ status: "retired" }).where(eq(items.id, itemId));

    const res = await acceptBooking(app, bookingId, lenderCookie);

    expect(res.status).toBe(409);
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    expect(row.status).toBe("pending");
  });
});

describe("POST /bookings/:id/reject", () => {
  const fakeMailer = new FakeMailer();

  beforeEach(async () => {
    await truncateAllTables();
    fakeMailer.sent = [];
  });

  it("lets the lender reject a pending booking", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);

    const res = await request(app)
      .post(`/api/v1/bookings/${bookingRes.body.booking.id}/reject`)
      .set("Cookie", lenderCookie);

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("rejected");
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingRes.body.booking.id));
    expect(row.closeReason).toBe("declined");
    expect(row.closedAt).not.toBeNull();
  });

  it("rejects with 403 when the caller isn't the lender", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);

    const res = await request(app)
      .post(`/api/v1/bookings/${bookingRes.body.booking.id}/reject`)
      .set("Cookie", clientCookie);

    expect(res.status).toBe(403);
  });

  it("rejects rejecting an already-decided booking with 409", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    await acceptBooking(app, bookingRes.body.booking.id, lenderCookie);

    const res = await request(app)
      .post(`/api/v1/bookings/${bookingRes.body.booking.id}/reject`)
      .set("Cookie", lenderCookie);

    expect(res.status).toBe(409);
  });

  it("emails the customer that the booking was declined", async () => {
    const app = createApp({ db: testDb, mailer: fakeMailer });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    fakeMailer.sent = [];

    const res = await request(app)
      .post(`/api/v1/bookings/${bookingRes.body.booking.id}/reject`)
      .set("Cookie", lenderCookie);
    expect(res.status).toBe(200);
    await flush();

    expect(fakeMailer.sent).toHaveLength(1);
    expect(fakeMailer.sent[0]).toMatchObject({ to: "client@example.com" });
    expect(fakeMailer.sent[0].subject).toContain("declined");
  });

  it("frees the item for a new request after rejection", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    await request(app).post(`/api/v1/bookings/${bookingRes.body.booking.id}/reject`).set("Cookie", lenderCookie);

    const res = await requestBooking(app, createRes.body.item.id, clientCookie);

    expect(res.status).toBe(201);
  });
});

describe("POST /bookings/:id/cancel", () => {
  const fakeMailer = new FakeMailer();

  beforeEach(async () => {
    await truncateAllTables();
    fakeMailer.sent = [];
  });

  async function createPendingBooking(
    app: ReturnType<typeof createApp>,
    handoverMethod: "box_fitting" | "oversized_hazmat" = "box_fitting",
  ) {
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app)
      .post("/api/v1/items")
      .set("Cookie", lenderCookie)
      .send({ ...validItemBody, handoverMethod });
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    return {
      lenderCookie,
      clientCookie,
      itemId: createRes.body.item.id as string,
      bookingId: bookingRes.body.booking.id as string,
    };
  }

  it("lets the customer cancel a pending booking", async () => {
    const app = createApp({ db: testDb });
    const { clientCookie, bookingId } = await createPendingBooking(app);

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie);

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("cancelled");
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    expect(row.closeReason).toBe("cancelled_by_customer");
  });

  it("refuses a lender cancel on a pending booking (the lender declines instead)", async () => {
    const app = createApp({ db: testDb });
    const { lenderCookie, bookingId } = await createPendingBooking(app);

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", lenderCookie);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Decline the request instead");
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    expect(row.status).toBe("pending");
  });

  it("rejects with 403 when the caller is neither party", async () => {
    const app = createApp({ db: testDb });
    const { bookingId } = await createPendingBooking(app);
    const strangerCookie = await registerAsClient(app, "stranger@example.com");

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", strangerCookie);

    expect(res.status).toBe(403);
  });

  it("expires the stored checkout session when cancelling an awaiting_payment booking with no PI yet", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const { lenderCookie, clientCookie, bookingId } = await createPendingBooking(app);
    await acceptBooking(app, bookingId, lenderCookie);
    const sessionId = "cs_test_fake";
    paymentProvider.sessions.set(sessionId, {
      paymentIntentId: "pi_test_fake",
      authorized: false,
      expired: false,
    });
    await setPayment(bookingId, { stripeCheckoutSessionId: sessionId });

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie);
    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("cancelled");
    await flush();

    expect(paymentProvider.sessions.get(sessionId)?.expired).toBe(true);
    expect(paymentProvider.canceledIntents.size).toBe(0);
  });

  it("releases the payment hold exactly once when the customer cancels a paid in-person booking", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const { lenderCookie, clientCookie, bookingId } = await createPendingBooking(app, "oversized_hazmat");
    await acceptBooking(app, bookingId, lenderCookie);
    await testDb.update(bookings).set({ status: "paid", paidAt: new Date() }).where(eq(bookings.id, bookingId));
    await setPayment(bookingId, { stripePaymentIntentId: "pi_test_fake" });

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie);

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("cancelled");
    expect(paymentProvider.canceledIntents.has("pi_test_fake")).toBe(true);
    expect(paymentProvider.canceledIntents.size).toBe(1);

    const again = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie);
    expect(again.status).toBe(409);
    expect(paymentProvider.canceledIntents.size).toBe(1);
  });

  it("lets the lender cancel a paid in-person booking, releasing the hold once and emailing the customer", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider, mailer: fakeMailer });
    const { lenderCookie, bookingId } = await createPendingBooking(app, "oversized_hazmat");
    await acceptBooking(app, bookingId, lenderCookie);
    await testDb.update(bookings).set({ status: "paid", paidAt: new Date() }).where(eq(bookings.id, bookingId));
    await setPayment(bookingId, { stripePaymentIntentId: "pi_test_fake" });
    fakeMailer.sent = [];

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", lenderCookie);

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("cancelled");
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    expect(row.closeReason).toBe("cancelled_by_lender");
    expect(paymentProvider.canceledIntents.has("pi_test_fake")).toBe(true);
    expect(paymentProvider.canceledIntents.size).toBe(1);
    await flush();
    expect(fakeMailer.sent).toHaveLength(1);
    expect(fakeMailer.sent[0]).toMatchObject({ to: "client@example.com" });
    expect(fakeMailer.sent[0].subject).toContain("canceled");
  });

  it("releases the payment hold exactly once when the customer and the lender race to cancel the same paid in-person booking", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const { lenderCookie, clientCookie, bookingId } = await createPendingBooking(app, "oversized_hazmat");
    await acceptBooking(app, bookingId, lenderCookie);
    await testDb.update(bookings).set({ status: "paid", paidAt: new Date() }).where(eq(bookings.id, bookingId));
    await setPayment(bookingId, { stripePaymentIntentId: "pi_test_fake_race" });

    const [customerRes, lenderRes] = await Promise.all([
      request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie),
      request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", lenderCookie),
    ]);

    const statuses = [customerRes.status, lenderRes.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = customerRes.status === 409 ? customerRes : lenderRes;
    // Depending on timing the loser reads the booking already cancelled (not
    // cancellable) or loses the close; never "already shipped".
    expect(loser.body.error).toMatch(/^This booking (changed\. Refresh and try again\.|can no longer be canceled)$/);
    expect(loser.body.code).toBeUndefined();
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    expect(row.status).toBe("cancelled");
    expect(paymentProvider.canceledIntents.has("pi_test_fake_race")).toBe(true);
    expect(paymentProvider.canceledIntents.size).toBe(1);
  });

  // canceling a paid parcel (box_fitting) booking goes through the
  // Packeta arbiter instead of a plain CAS — Packeta's status
  // can lag the physical drop-off, so the cancel asks Packeta first and only
  // releases the hold if Packeta agrees the packet can still be canceled.
  async function createDropoffPacket(packetProvider: FakePacketProvider, bookingId: string) {
    return packetProvider.createPacket({
      bookingId,
      leg: "dropoff",
      recipientName: "Test Client",
      recipientEmail: "client@example.com",
      addressId: TEST_CUSTOMER_PICKUP_POINT_ID,
      weight: 5,
      valueCzk: 450,
    });
  }

  it("cancels a paid box_fitting booking with no drop-off packet yet, releasing the hold and emailing the lender", async () => {
    const paymentProvider = new FakePaymentProvider();
    const packetProvider = new FakePacketProvider();
    const app = createApp({ db: testDb, paymentProvider, packetProvider, mailer: fakeMailer });
    const { lenderCookie, clientCookie, bookingId } = await createPendingBooking(app, "box_fitting");
    await acceptBooking(app, bookingId, lenderCookie);
    await testDb.update(bookings).set({ status: "paid", paidAt: new Date() }).where(eq(bookings.id, bookingId));
    await setPayment(bookingId, { stripePaymentIntentId: "pi_test_fake" });
    fakeMailer.sent = [];

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie);

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("cancelled");
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    expect(row.closeReason).toBe("cancelled_by_customer");
    expect(paymentProvider.canceledIntents.has("pi_test_fake")).toBe(true);
    await flush();
    expect(fakeMailer.sent).toHaveLength(1);
    expect(fakeMailer.sent[0]).toMatchObject({ to: "lender@example.com" });
  });

  it("cancels a paid box_fitting booking by cancelling the drop-off packet at Packeta first, when it hasn't shipped yet", async () => {
    const paymentProvider = new FakePaymentProvider();
    const packetProvider = new FakePacketProvider();
    const app = createApp({ db: testDb, paymentProvider, packetProvider });
    const { lenderCookie, clientCookie, bookingId } = await createPendingBooking(app, "box_fitting");
    await acceptBooking(app, bookingId, lenderCookie);
    const { packetId } = await createDropoffPacket(packetProvider, bookingId);
    await testDb.update(bookings).set({ status: "paid", paidAt: new Date() }).where(eq(bookings.id, bookingId));
    await setPayment(bookingId, { stripePaymentIntentId: "pi_test_fake" });
    await setPacket(bookingId, "dropoff", { packetId });

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie);

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("cancelled");
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    expect(row.status).toBe("cancelled");
    expect(paymentProvider.canceledIntents.has("pi_test_fake")).toBe(true);
  });

  it("returns 409 already_shipped, leaving the booking paid and the hold intact, when Packeta refuses to cancel an already-submitted drop-off packet", async () => {
    const paymentProvider = new FakePaymentProvider();
    const packetProvider = new FakePacketProvider();
    const app = createApp({ db: testDb, paymentProvider, packetProvider });
    const { lenderCookie, clientCookie, bookingId } = await createPendingBooking(app, "box_fitting");
    await acceptBooking(app, bookingId, lenderCookie);
    const { packetId } = await createDropoffPacket(packetProvider, bookingId);
    packetProvider.setStatus(packetId, 2); // already in Packeta's network
    await testDb.update(bookings).set({ status: "paid", paidAt: new Date() }).where(eq(bookings.id, bookingId));
    await setPayment(bookingId, { stripePaymentIntentId: "pi_test_fake" });
    await setPacket(bookingId, "dropoff", { packetId });

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie);

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "The lender has already shipped this item", code: "already_shipped" });
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    expect(row.status).toBe("paid");
    expect(paymentProvider.canceledIntents.size).toBe(0);
  });

  it("returns 503 packeta_unavailable, leaving the booking paid and the hold intact, when Packeta can't be reached", async () => {
    const paymentProvider = new FakePaymentProvider();
    const packetProvider = new FakePacketProvider();
    const app = createApp({ db: testDb, paymentProvider, packetProvider });
    const { lenderCookie, bookingId } = await createPendingBooking(app, "box_fitting");
    await acceptBooking(app, bookingId, lenderCookie);
    const { packetId } = await createDropoffPacket(packetProvider, bookingId);
    await testDb.update(bookings).set({ status: "paid", paidAt: new Date() }).where(eq(bookings.id, bookingId));
    await setPayment(bookingId, { stripePaymentIntentId: "pi_test_fake" });
    await setPacket(bookingId, "dropoff", { packetId });
    packetProvider.failNext("cancelPacket");

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", lenderCookie);

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "Packeta is unavailable. Try again shortly.", code: "packeta_unavailable" });
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    expect(row.status).toBe("paid");
    expect(paymentProvider.canceledIntents.size).toBe(0);
  });

  // the customer and the lender racing to cancel the same
  // paid parcel booking must behave like the pre-existing in-person race
  // test above — exactly one winner, exactly one release, never two.
  it("releases the payment hold exactly once when the customer and the lender race to cancel the same paid box_fitting booking", async () => {
    const paymentProvider = new FakePaymentProvider();
    const packetProvider = new FakePacketProvider();
    const app = createApp({ db: testDb, paymentProvider, packetProvider });
    const { lenderCookie, clientCookie, bookingId } = await createPendingBooking(app, "box_fitting");
    await acceptBooking(app, bookingId, lenderCookie);
    const { packetId } = await createDropoffPacket(packetProvider, bookingId);
    await testDb.update(bookings).set({ status: "paid", paidAt: new Date() }).where(eq(bookings.id, bookingId));
    await setPayment(bookingId, { stripePaymentIntentId: "pi_test_fake_parcel_race" });
    await setPacket(bookingId, "dropoff", { packetId });
    // Deterministic: the loser's refused cancelPacket returns only once the
    // winner's close has committed, so its re-read always sees `cancelled`.
    const realCancel = packetProvider.cancelPacket.bind(packetProvider);
    vi.spyOn(packetProvider, "cancelPacket").mockImplementation(async (id) => {
      const result = await realCancel(id);
      if (result === "not_cancellable") {
        await vi.waitFor(async () => {
          const [r] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
          expect(r.status).toBe("cancelled");
        });
      }
      return result;
    });

    const [customerRes, lenderRes] = await Promise.all([
      request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie),
      request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", lenderCookie),
    ]);

    const statuses = [customerRes.status, lenderRes.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = customerRes.status === 409 ? customerRes : lenderRes;
    // Depending on timing the loser reads the booking already cancelled (not
    // cancellable) or loses the close; never "already shipped".
    expect(loser.body.error).toMatch(/^This booking (changed\. Refresh and try again\.|can no longer be canceled)$/);
    expect(loser.body.code).toBeUndefined();
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    expect(row.status).toBe("cancelled");
    expect(paymentProvider.canceledIntents.has("pi_test_fake_parcel_race")).toBe(true);
    expect(paymentProvider.canceledIntents.size).toBe(1);
  });

  it("answers 409 when Packeta already cancelled the packet and the booking was closed for it, sending no email", async () => {
    const app = createApp({ db: testDb, mailer: fakeMailer });
    const { lenderCookie, clientCookie, bookingId } = await createPendingBooking(app, "box_fitting");
    await acceptBooking(app, bookingId, lenderCookie);
    await testDb
      .update(bookings)
      .set({ status: "cancelled", closeReason: "packet_cancelled_externally", closedAt: new Date() })
      .where(eq(bookings.id, bookingId));
    fakeMailer.sent = [];

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie);
    await flush();

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("This booking can no longer be canceled");
    expect(fakeMailer.sent).toHaveLength(0);
  });

  it("answers 200 when releasing the hold fails; the booking is cancelled and the error recorded for the sweep's reconcile step", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const { lenderCookie, clientCookie, bookingId } = await createPendingBooking(app, "oversized_hazmat");
    await acceptBooking(app, bookingId, lenderCookie);
    await testDb.update(bookings).set({ status: "paid", paidAt: new Date() }).where(eq(bookings.id, bookingId));
    await setPayment(bookingId, { stripePaymentIntentId: "pi_release_fails" });
    paymentProvider.failNext("cancelPaymentIntent");

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie);

    expect(res.status).toBe(200);
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    expect(row.status).toBe("cancelled");
    const payment = await paymentRow(bookingId);
    expect(payment.releasedAt).toBeNull();
    expect(payment.error).not.toBeNull();
  });

  it("returns 409 'can no longer be canceled' for a booking that is already past handover", async () => {
    const app = createApp({ db: testDb });
    const { lenderCookie, clientCookie, bookingId } = await createPendingBooking(app, "oversized_hazmat");
    await acceptBooking(app, bookingId, lenderCookie);
    await testDb.update(bookings).set({ status: "active" }).where(eq(bookings.id, bookingId));

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("This booking can no longer be canceled");
  });

  it("emails the lender when the customer cancels a pending booking", async () => {
    const app = createApp({ db: testDb, mailer: fakeMailer });
    const { lenderCookie: _lenderCookie, clientCookie, bookingId } = await createPendingBooking(app);
    fakeMailer.sent = [];

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie);
    expect(res.status).toBe(200);
    await flush();

    expect(fakeMailer.sent).toHaveLength(1);
    expect(fakeMailer.sent[0]).toMatchObject({ to: "lender@example.com" });
    expect(fakeMailer.sent[0].subject).toContain("canceled");
  });

  it("emails the customer and expires the stored checkout session when the lender cancels an awaiting_payment booking", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider, mailer: fakeMailer });
    const { lenderCookie, bookingId } = await createPendingBooking(app);
    await acceptBooking(app, bookingId, lenderCookie);
    const sessionId = "cs_test_fake_lender_cancel";
    paymentProvider.sessions.set(sessionId, {
      paymentIntentId: "pi_test_fake",
      authorized: false,
      expired: false,
    });
    await setPayment(bookingId, { stripeCheckoutSessionId: sessionId });
    fakeMailer.sent = [];

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", lenderCookie);
    expect(res.status).toBe(200);
    await flush();

    expect(fakeMailer.sent).toHaveLength(1);
    expect(fakeMailer.sent[0]).toMatchObject({ to: "client@example.com" });
    expect(fakeMailer.sent[0].subject).toContain("canceled");
    expect(paymentProvider.sessions.get(sessionId)?.expired).toBe(true);
    expect(paymentProvider.canceledIntents.size).toBe(0);
  });

  // Both outcomes here are legitimate: cancel can beat accept outright
  // (booking closes while still pending, accept then fails not_pending), or
  // accept can win first and cancel still applies on top of it —
  // awaiting_payment is itself in CANCELLABLE_STATUSES, so a cancel that
  // only reaches the row after accept has already moved it there still
  // succeeds. What must never happen is either call succeeding against a
  // state the other call already closed out from under it, or the row
  // ending up anywhere other than cancelled/awaiting_payment/rejected.
  it("accept and cancel racing never leave the booking in an inconsistent state", async () => {
    const app = createApp({ db: testDb });
    const { lenderCookie, clientCookie, bookingId } = await createPendingBooking(app);

    const [acceptRes, cancelRes] = await Promise.all([
      acceptBooking(app, bookingId, lenderCookie),
      request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie),
    ]);

    expect([acceptRes.status, cancelRes.status].every((status) => status === 200 || status === 409)).toBe(true);
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    if (cancelRes.status === 200) {
      // Cancel applied — whether or not accept also won first, the row must
      // end up cancelled (accept winning first doesn't block a subsequent
      // cancel of the resulting awaiting_payment booking).
      expect(row.status).toBe("cancelled");
    } else {
      // Cancel lost outright, which only happens if accept's own
      // transaction had already moved the row somewhere cancel's CAS no
      // longer matched.
      expect(acceptRes.status).toBe(200);
      expect(row.status).toBe("awaiting_payment");
    }
  });
});

// Customer's request accepted by the lender: status awaiting_payment, no
// Checkout session yet (the session is only created on "Pay now").
async function setupAwaitingPayment(
  handoverMethod: "box_fitting" | "oversized_hazmat" = "box_fitting",
  opts: { autoAuthorize?: boolean } = {},
) {
  const paymentProvider = new FakePaymentProvider();
  paymentProvider.autoAuthorize = opts.autoAuthorize ?? false;
  const mailer = new FakeMailer();
  const app = createApp({ db: testDb, paymentProvider, mailer });
  const lenderCookie = await registerAsLender(app);
  const createRes = await request(app)
    .post("/api/v1/items")
    .set("Cookie", lenderCookie)
    .send({ ...validItemBody, handoverMethod });
  const clientCookie = await registerAsClient(app);
  const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
  const bookingId = bookingRes.body.booking.id as string;
  const accepted = await acceptBooking(app, bookingId, lenderCookie);
  expect(accepted.status).toBe(200);
  await flush();
  mailer.sent = [];
  return {
    app,
    paymentProvider,
    mailer,
    lenderCookie,
    clientCookie,
    bookingId,
    itemId: createRes.body.item.id as string,
  };
}

function postCheckout(app: ReturnType<typeof createApp>, bookingId: string, cookie: string[]) {
  return request(app).post(`/api/v1/bookings/${bookingId}/checkout`).set("Cookie", cookie);
}

async function bookingRow(bookingId: string) {
  const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
  return row;
}

// request + accept + pay an oversized_hazmat (in-person) item, ending
// in status "paid". Mirrors createPaidBooking but always creates the item
// itself so the handover method is guaranteed in-person.
async function createInPersonPaidBooking(
  app: ReturnType<typeof createApp>,
  paymentProvider: FakePaymentProvider,
  days = 3,
) {
  const lenderCookie = await registerAsLender(app);
  const createRes = await request(app)
    .post("/api/v1/items")
    .set("Cookie", lenderCookie)
    .send({ ...validItemBody, handoverMethod: "oversized_hazmat" });
  const itemId = createRes.body.item.id as string;
  const clientCookie = await registerAsClient(app);
  const { bookingId } = await createPaidBooking(app, itemId, clientCookie, lenderCookie, paymentProvider, days);
  return { lenderCookie, clientCookie, itemId, bookingId };
}

function postHandover(app: ReturnType<typeof createApp>, bookingId: string, cookie: string[]) {
  return request(app).post(`/api/v1/bookings/${bookingId}/handover`).set("Cookie", cookie);
}

async function fetchAs(
  app: ReturnType<typeof createApp>,
  bookingId: string,
  cookie: string[],
  as: "mine" | "incoming",
) {
  const res = await request(app).get(`/api/v1/bookings/${as}`).set("Cookie", cookie);
  return res.body.bookings.find((b: { id: string }) => b.id === bookingId);
}

describe("POST /bookings/:id/checkout", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("creates a Checkout session on the first click, stores it, and returns its url", async () => {
    const { app, paymentProvider, clientCookie, bookingId } = await setupAwaitingPayment();

    const res = await postCheckout(app, bookingId, clientCookie);

    expect(res.status).toBe(200);
    const row = await bookingRow(bookingId);
    const payment = await paymentRow(bookingId);
    expect(row.status).toBe("awaiting_payment");
    expect(payment.stripeCheckoutSessionId).not.toBeNull();
    expect(res.body.checkoutUrl).toBe(`https://checkout.fake/${payment.stripeCheckoutSessionId}`);
    expect(paymentProvider.createdSessions).toHaveLength(1);
    const input = paymentProvider.createdSessions[0];
    expect(input.bookingId).toBe(bookingId);
    expect(input.amountCzk).toBe(row.rentalFeeCzk);
    expect(input.customerEmail).toBe("client@example.com");
    expect(input.expiresAt.getTime()).toBe(row.acceptedAt!.getTime() + PAYMENT_WINDOW_MS);
    expect(input.successUrl).toBe(`${env.FRONTEND_URL}/my-bookings?checkout=success&booking=${bookingId}`);
    expect(input.cancelUrl).toBe(`${env.FRONTEND_URL}/my-bookings?checkout=cancelled&booking=${bookingId}`);
  });

  it("reuses a stored open session: a second click returns the same url and creates nothing", async () => {
    const { app, paymentProvider, clientCookie, bookingId } = await setupAwaitingPayment();

    const first = await postCheckout(app, bookingId, clientCookie);
    const second = await postCheckout(app, bookingId, clientCookie);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.checkoutUrl).toBe(first.body.checkoutUrl);
    expect(paymentProvider.createdSessions).toHaveLength(1);
    expect(paymentProvider.expireCalls).toHaveLength(0);
  });

  it("replaces an expired stored session with a new one", async () => {
    const { app, paymentProvider, clientCookie, bookingId } = await setupAwaitingPayment();
    await postCheckout(app, bookingId, clientCookie);
    const oldSessionId = (await paymentRow(bookingId)).stripeCheckoutSessionId!;
    // The customer left the Checkout page open until it hit expires_at.
    await paymentProvider.expireCheckoutSession(oldSessionId);

    const res = await postCheckout(app, bookingId, clientCookie);

    expect(res.status).toBe(200);
    const row = await bookingRow(bookingId);
    const payment = await paymentRow(bookingId);
    expect(payment.stripeCheckoutSessionId).not.toBe(oldSessionId);
    expect(res.body.checkoutUrl).toBe(`https://checkout.fake/${payment.stripeCheckoutSessionId}`);
    expect(paymentProvider.sessionStatus(oldSessionId)).toBe("expired");
    expect(paymentProvider.sessionStatus(payment.stripeCheckoutSessionId!)).toBe("open");
    expect(paymentProvider.createdSessions).toHaveLength(2);
  });

  it("replaces a stored open session it can't redirect to with a new one, expiring nothing", async () => {
    const { app, paymentProvider, clientCookie, bookingId } = await setupAwaitingPayment();
    await postCheckout(app, bookingId, clientCookie);
    const oldSessionId = (await paymentRow(bookingId)).stripeCheckoutSessionId!;
    const realRetrieve = paymentProvider.retrieveCheckoutSession.bind(paymentProvider);
    vi.spyOn(paymentProvider, "retrieveCheckoutSession").mockImplementation(async (id) => ({
      ...(await realRetrieve(id)),
      url: null,
    }));

    const res = await postCheckout(app, bookingId, clientCookie);

    expect(res.status).toBe(200);
    const stored = (await paymentRow(bookingId)).stripeCheckoutSessionId!;
    expect(stored).not.toBe(oldSessionId);
    expect(res.body.checkoutUrl).toBe(`https://checkout.fake/${stored}`);
    expect(paymentProvider.expireCalls).toHaveLength(0);
  });

  it("applies a stored session the customer already completed and returns 409 already_paid", async () => {
    const { app, paymentProvider, mailer, clientCookie, bookingId } = await setupAwaitingPayment("oversized_hazmat");
    await postCheckout(app, bookingId, clientCookie);
    const sessionId = (await paymentRow(bookingId)).stripeCheckoutSessionId!;
    paymentProvider.completeSession(sessionId);

    const res = await postCheckout(app, bookingId, clientCookie);
    await flush();

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("already_paid");
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("paid");
    expect(row.paidAt).not.toBeNull();
    expect((await paymentRow(bookingId)).stripePaymentIntentId).toBe(
      paymentProvider.sessions.get(sessionId)!.paymentIntentId,
    );
    expect(paymentProvider.createdSessions).toHaveLength(1);
    expect(mailer.sent.map((m) => m.to).sort()).toEqual(["client@example.com", "lender@example.com"]);
    // In person: the lender's hand-over deadline is paidAt + 5 days.
    const lenderMail = mailer.sent.find((m) => m.to === "lender@example.com")!;
    expect(lenderMail.html).toContain(
      formatPragueDateTime(new Date(row.paidAt!.getTime() + IN_PERSON_HANDOVER_WINDOW_MS)),
    );

    const again = await postCheckout(app, bookingId, clientCookie);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("already_paid");
  });

  it("two concurrent clicks with no live session both get a url; the last writer's session is stored and nothing is expired", async () => {
    const { app, paymentProvider, clientCookie, bookingId } = await setupAwaitingPayment();
    const realCreate = paymentProvider.createCheckoutSession.bind(paymentProvider);
    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    paymentProvider.createCheckoutSession = async (input) => {
      const session = await realCreate(input);
      arrived += 1;
      if (arrived === 2) releaseBarrier();
      await barrier;
      return session;
    };

    const [a, b] = await Promise.all([
      postCheckout(app, bookingId, clientCookie),
      postCheckout(app, bookingId, clientCookie),
    ]);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const stored = (await paymentRow(bookingId)).stripeCheckoutSessionId!;
    expect([a.body.checkoutUrl, b.body.checkoutUrl]).toContain(`https://checkout.fake/${stored}`);
    expect(paymentProvider.createdSessions).toHaveLength(2);
    expect(paymentProvider.expireCalls).toHaveLength(0);
  });

  it("returns 503 (not 500) when applying a completed stored session fails at the provider", async () => {
    const { app, paymentProvider, clientCookie, bookingId } = await setupAwaitingPayment();
    await postCheckout(app, bookingId, clientCookie);
    const sessionId = (await paymentRow(bookingId)).stripeCheckoutSessionId!;
    paymentProvider.completeSession(sessionId);
    const realRetrieve = paymentProvider.retrieveCheckoutSession.bind(paymentProvider);
    // The route's own retrieve succeeds; the one inside applyCheckoutCompleted fails.
    vi.spyOn(paymentProvider, "retrieveCheckoutSession")
      .mockImplementationOnce(realRetrieve)
      .mockRejectedValueOnce(new Error("stripe down"));

    const res = await postCheckout(app, bookingId, clientCookie);

    expect(res.status).toBe(503);
    expect(res.body.code).toBe("payment_provider_unavailable");
    expect((await bookingRow(bookingId)).status).toBe("awaiting_payment");
    expect(paymentProvider.createdSessions).toHaveLength(1);
  });

  it("returns 409 payment_window_closed once the 24h payment window has passed, creating nothing", async () => {
    const { app, paymentProvider, clientCookie, bookingId } = await setupAwaitingPayment();
    await testDb
      .update(bookings)
      .set({ acceptedAt: new Date(Date.now() - PAYMENT_WINDOW_MS - 1000) })
      .where(eq(bookings.id, bookingId));

    const res = await postCheckout(app, bookingId, clientCookie);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("payment_window_closed");
    expect(paymentProvider.createdSessions).toHaveLength(0);
  });

  it("rejects with 403 when the caller isn't the customer", async () => {
    const { app, paymentProvider, lenderCookie, bookingId } = await setupAwaitingPayment();

    const res = await postCheckout(app, bookingId, lenderCookie);

    expect(res.status).toBe(403);
    expect(paymentProvider.createdSessions).toHaveLength(0);
  });

  it("returns 409 for a booking that isn't awaiting payment (still pending)", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);

    const res = await postCheckout(app, bookingRes.body.booking.id, clientCookie);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("not_awaiting_payment");
    expect(paymentProvider.createdSessions).toHaveLength(0);
  });

  it("returns 503 and stores nothing when the provider fails to create the session", async () => {
    const { app, paymentProvider, clientCookie, bookingId } = await setupAwaitingPayment();
    paymentProvider.failNext("createCheckoutSession");

    const res = await postCheckout(app, bookingId, clientCookie);

    expect(res.status).toBe(503);
    expect((await paymentRow(bookingId)).stripeCheckoutSessionId).toBeNull();
  });

  it("returns 503 and creates nothing when the stored session can't be retrieved", async () => {
    const { app, paymentProvider, clientCookie, bookingId } = await setupAwaitingPayment();
    await postCheckout(app, bookingId, clientCookie);
    paymentProvider.failNext("retrieveCheckoutSession");

    const res = await postCheckout(app, bookingId, clientCookie);

    expect(res.status).toBe(503);
    expect(paymentProvider.createdSessions).toHaveLength(1);
  });
});

describe("POST /bookings/:id/confirm-payment", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("moves a paid-for booking to paid, stores the PaymentIntent, emails both parties once, and is idempotent", async () => {
    const { app, paymentProvider, mailer, clientCookie, bookingId } = await setupAwaitingPayment();
    await postCheckout(app, bookingId, clientCookie);
    const sessionId = (await paymentRow(bookingId)).stripeCheckoutSessionId!;
    paymentProvider.completeSession(sessionId);

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/confirm-payment`).set("Cookie", clientCookie);
    await flush();

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("paid");
    const row = await bookingRow(bookingId);
    const payment = await paymentRow(bookingId);
    expect(row.status).toBe("paid");
    expect(row.paidAt).not.toBeNull();
    expect(payment.stripePaymentIntentId).toBe(paymentProvider.sessions.get(sessionId)!.paymentIntentId);
    expect(mailer.sent).toHaveLength(2);
    const lenderMail = mailer.sent.find((m) => m.to === "lender@example.com");
    expect(lenderMail).toBeDefined();
    expect(mailer.sent.find((m) => m.to === "client@example.com")).toBeDefined();
    // box_fitting: the lender's deadline is paidAt + 48h (parcel drop-off window).
    const deadline = new Date(row.paidAt!.getTime() + PARCEL_DROPOFF_WINDOW_MS);
    expect(lenderMail!.html).toContain(formatPragueDateTime(deadline));
    expect(mailer.sent.find((m) => m.to === "client@example.com")!.html).toContain(`${row.rentalFeeCzk} Kč`);

    const again = await request(app).post(`/api/v1/bookings/${bookingId}/confirm-payment`).set("Cookie", clientCookie);
    await flush();
    expect(again.status).toBe(200);
    expect(again.body.booking.status).toBe("paid");
    expect(mailer.sent).toHaveLength(2);
    expect(paymentProvider.canceledIntents.size).toBe(0);
    expect((await paymentRow(bookingId)).stripePaymentIntentId).toBe(payment.stripePaymentIntentId);
  });

  it("returns 409 and leaves the booking awaiting_payment when the session hasn't been paid", async () => {
    const { app, clientCookie, bookingId } = await setupAwaitingPayment();
    await postCheckout(app, bookingId, clientCookie);

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/confirm-payment`).set("Cookie", clientCookie);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Payment has not been completed");
    expect((await bookingRow(bookingId)).status).toBe("awaiting_payment");
  });

  it("returns 409 when no Checkout session was ever started", async () => {
    const { app, clientCookie, bookingId } = await setupAwaitingPayment();

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/confirm-payment`).set("Cookie", clientCookie);

    expect(res.status).toBe(409);
  });

  it("rejects with 403 when called by a user who isn't the customer", async () => {
    const { app, clientCookie, lenderCookie, bookingId } = await setupAwaitingPayment();
    await postCheckout(app, bookingId, clientCookie);

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/confirm-payment`).set("Cookie", lenderCookie);

    expect(res.status).toBe(403);
  });

  it("payBooking / createPaidBooking helpers end in a paid booking", async () => {
    const paymentProvider = new FakePaymentProvider();
    paymentProvider.autoAuthorize = false;
    const app = createApp({ db: testDb, paymentProvider });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);

    const { bookingId, confirmed, sessionId } = await createPaidBooking(
      app,
      createRes.body.item.id,
      clientCookie,
      lenderCookie,
      paymentProvider,
    );

    expect(confirmed.status).toBe(200);
    expect(confirmed.body.booking.status).toBe("paid");
    expect((await paymentRow(bookingId)).stripeCheckoutSessionId).toBe(sessionId);
    // payBooking on an already-paid booking fails loudly (409 from /checkout).
    await expect(payBooking(app, bookingId, clientCookie, paymentProvider)).rejects.toThrow(/409/);
  });
});

describe("POST /bookings/:id/handover", () => {
  let mailer: FakeMailer;
  let paymentProvider: FakePaymentProvider;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    await truncateAllTables();
    mailer = new FakeMailer();
    paymentProvider = new FakePaymentProvider();
    app = createApp({ db: testDb, paymentProvider, mailer });
  });

  async function backdatePendingTap(bookingId: string, ms: number) {
    await testDb
      .update(bookings)
      .set({ handoverPendingAt: new Date(Date.now() - ms) })
      .where(eq(bookings.id, bookingId));
  }

  it("a first tap only records a pending tap: still paid, nothing charged, no emails", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await flush();
    mailer.sent = [];

    const res = await postHandover(app, bookingId, lenderCookie);
    await flush();

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("paid");
    const row = await bookingRow(bookingId);
    expect(row.handoverPendingBy).toBe("lender");
    expect(row.handedOverAt).toBeNull();
    expect(res.body.booking.handoverPendingBy).toBe("lender");
    expect(new Date(res.body.booking.handoverPendingUntil).getTime()).toBe(
      row.handoverPendingAt!.getTime() + HANDOVER_CONFIRM_WINDOW_MS,
    );
    expect((await fetchAs(app, bookingId, clientCookie, "mine")).handoverPendingBy).toBe("lender");
    expect(paymentProvider.capturedIntents.size).toBe(0);
    expect(mailer.sent).toHaveLength(0);
  });

  it("the other party's tap within 10 minutes activates, captures once, computes dueAt exactly, and emails both parties", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider, 3);
    await postHandover(app, bookingId, lenderCookie);
    await backdatePendingTap(bookingId, HANDOVER_CONFIRM_WINDOW_MS - 30_000);
    await flush();
    mailer.sent = [];

    const res = await postHandover(app, bookingId, clientCookie);
    await flush();

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("active");
    expect(res.body.booking.handoverPendingBy).toBeNull();
    expect(res.body.booking.handoverPendingUntil).toBeNull();
    const row = await bookingRow(bookingId);
    expect(row.handoverPendingBy).toBeNull();
    expect(row.handoverPendingAt).toBeNull();
    expect(row.handedOverAt).not.toBeNull();
    expect(row.pickedUpAt).not.toBeNull();
    expect(row.dueAt!.getTime() - row.pickedUpAt!.getTime()).toBe(3 * 24 * 3600_000);
    expect((await paymentRow(bookingId)).capturedAt).not.toBeNull();
    expect(paymentProvider.capturedIntents.size).toBe(1);

    expect(mailer.sent).toHaveLength(2);
    const customerMail = mailer.sent.find((m) => m.to === "client@example.com" && m.subject.includes("has started"));
    const lenderMail = mailer.sent.find(
      (m) => m.to === "lender@example.com" && m.subject.includes("Handover confirmed"),
    );
    expect(customerMail?.html).toContain("Report a problem");
    expect(lenderMail?.html).toContain("Report a problem");
  });

  it("works the other way round too: customer first, lender confirms", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider, 2);
    expect((await postHandover(app, bookingId, clientCookie)).body.booking.handoverPendingBy).toBe("customer");

    const res = await postHandover(app, bookingId, lenderCookie);

    expect(res.body.booking.status).toBe("active");
    expect(paymentProvider.capturedIntents.size).toBe(1);
  });

  it("a tap on a booking that was cancelled says so", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie);

    const res = await postHandover(app, bookingId, lenderCookie);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("This booking was canceled");
  });

  it("a tap on a booking that hasn't been paid says so", async () => {
    const lenderCookie = await registerAsLender(app);
    const itemRes = await request(app)
      .post("/api/v1/items")
      .set("Cookie", lenderCookie)
      .send({ ...validItemBody, handoverMethod: "oversized_hazmat" });
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, itemRes.body.item.id, clientCookie);

    const res = await postHandover(app, bookingRes.body.booking.id, lenderCookie);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("This booking hasn't been paid for yet");
  });

  it("the same party tapping again restarts their window and never activates", async () => {
    const { lenderCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await postHandover(app, bookingId, lenderCookie);
    await backdatePendingTap(bookingId, 5 * 60_000);
    const before = (await bookingRow(bookingId)).handoverPendingAt!;

    const res = await postHandover(app, bookingId, lenderCookie);

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("paid");
    const row = await bookingRow(bookingId);
    expect(row.handoverPendingBy).toBe("lender");
    expect(row.handoverPendingAt!.getTime()).toBeGreaterThan(before.getTime());
    expect(paymentProvider.capturedIntents.size).toBe(0);
  });

  it("an expired pending tap counts for nothing: the DTO hides it and a late tap starts a new pending tap", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await postHandover(app, bookingId, lenderCookie);
    await backdatePendingTap(bookingId, HANDOVER_CONFIRM_WINDOW_MS + 1_000);

    const dto = await fetchAs(app, bookingId, clientCookie, "mine");
    expect(dto.handoverPendingBy).toBeNull();
    expect(dto.handoverPendingUntil).toBeNull();

    const res = await postHandover(app, bookingId, clientCookie);
    expect(res.body.booking.status).toBe("paid");
    expect(res.body.booking.handoverPendingBy).toBe("customer");
    expect(paymentProvider.capturedIntents.size).toBe(0);
  });

  // Pins the outcome under any interleaving of the two UPDATEs (it does not
  // force the row-lock wait path): exactly one activation, one capture call.
  it("two taps from both parties at the same moment activate exactly once and capture once (any interleaving)", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    const capture = vi.spyOn(paymentProvider, "capturePaymentIntent");

    const [a, b] = await Promise.all([
      postHandover(app, bookingId, lenderCookie),
      postHandover(app, bookingId, clientCookie),
    ]);

    expect([a.status, b.status]).toEqual([200, 200]);
    expect([a.body.booking.status, b.body.booking.status].sort()).toEqual(["active", "paid"]);
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("active");
    expect(row.handoverPendingBy).toBeNull();
    expect(capture).toHaveBeenCalledTimes(1);
    expect((await paymentRow(bookingId)).error).toBeNull();
  });

  it("a tap after the handover completed returns 409 and never captures twice", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    const capture = vi.spyOn(paymentProvider, "capturePaymentIntent");
    await completeHandover(app, bookingId, lenderCookie, clientCookie);

    const third = await postHandover(app, bookingId, lenderCookie);
    expect(third.status).toBe(409);
    expect(capture).toHaveBeenCalledTimes(1);
    expect((await paymentRow(bookingId)).error).toBeNull();
  });

  it("cancel while a tap is pending succeeds, releases the hold, and clears the pending tap", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await postHandover(app, bookingId, lenderCookie);

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie);

    expect(res.status).toBe(200);
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("cancelled");
    expect(row.handoverPendingBy).toBeNull();
    expect(row.handoverPendingAt).toBeNull();
    expect((await paymentRow(bookingId)).releasedAt).not.toBeNull();
    expect(paymentProvider.capturedIntents.size).toBe(0);
  });

  it("cancel after the handover completed returns 409 (no dispute path leaves the authorization in paid)", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", clientCookie);
    expect(res.status).toBe(409);
  });

  it("403s a caller who isn't a party to the booking", async () => {
    const { bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    const stranger = await registerAsClient(app, "stranger@example.com");

    const res = await postHandover(app, bookingId, stranger);
    expect(res.status).toBe(403);
  });
});

describe("POST /bookings/:id/report-problem", () => {
  let paymentProvider: FakePaymentProvider;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    await truncateAllTables();
    paymentProvider = new FakePaymentProvider();
    app = createApp({ db: testDb, paymentProvider });
  });

  function report(bookingId: string, cookie: string[], body?: object) {
    const req = request(app).post(`/api/v1/bookings/${bookingId}/report-problem`).set("Cookie", cookie);
    return body === undefined ? req : req.send(body);
  }

  it("the customer reports an active booking with a message: flagged reported_by_customer, message stored", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);

    const res = await report(bookingId, clientCookie, { message: "  Never got the drill  " });

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("active");
    expect(res.body.booking.needsAttention).toBe(true);
    const row = await bookingRow(bookingId);
    expect(row.needsAttentionReason).toBe("reported_by_customer");
    expect(row.problemMessage).toBe("Never got the drill");
  });

  it("the lender reports a handed_over parcel booking with no body at all: message is null", async () => {
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    const { bookingId } = await createPaidBooking(
      app,
      createRes.body.item.id,
      clientCookie,
      lenderCookie,
      paymentProvider,
    );
    await testDb
      .update(bookings)
      .set({ status: "handed_over", handedOverAt: new Date() })
      .where(eq(bookings.id, bookingId));

    const res = await report(bookingId, lenderCookie);

    expect(res.status).toBe(200);
    const row = await bookingRow(bookingId);
    expect(row.needsAttentionReason).toBe("reported_by_lender");
    expect(row.problemMessage).toBeNull();
  });

  it("stores a whitespace-only message as null", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);

    await report(bookingId, clientCookie, { message: "   " });

    expect((await bookingRow(bookingId)).problemMessage).toBeNull();
  });

  it("400s a message over 500 characters and flags nothing", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);

    const res = await report(bookingId, clientCookie, { message: "x".repeat(501) });

    expect(res.status).toBe(400);
    expect((await bookingRow(bookingId)).needsAttentionAt).toBeNull();
  });

  it("409s before handover (still paid) and on a repeat report", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);

    expect((await report(bookingId, clientCookie, {})).status).toBe(409);

    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    expect((await report(bookingId, clientCookie, {})).status).toBe(200);
    const repeat = await report(bookingId, lenderCookie, {});
    expect(repeat.status).toBe(409);
    expect(repeat.body.error).toBe("This booking can't be reported right now");
  });

  it("403s a caller who isn't a party", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    const stranger = await registerAsClient(app, "stranger@example.com");

    expect((await report(bookingId, stranger, {})).status).toBe(403);
  });

  it("a reported returning booking can't be completed by the lender, so no payout", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    await request(app).post(`/api/v1/bookings/${bookingId}/returned`).set("Cookie", clientCookie);
    await report(bookingId, lenderCookie, { message: "It came back broken" });

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/received-back`).set("Cookie", lenderCookie);

    expect(res.status).toBe(409);
    expect(paymentProvider.transfers).toHaveLength(0);
  });
});

describe("POST /bookings/:id/returned", () => {
  let paymentProvider: FakePaymentProvider;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    await truncateAllTables();
    paymentProvider = new FakePaymentProvider();
    app = createApp({ db: testDb, paymentProvider });
  });

  it("customer: active -> returning, sets returnedAt", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/returned`).set("Cookie", clientCookie);

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("returning");
    const row = await bookingRow(bookingId);
    expect(row.returnedAt).not.toBeNull();
  });

  it("403s the lender", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/returned`).set("Cookie", lenderCookie);
    expect(res.status).toBe(403);
  });

  it("409s before the booking is active (still paid)", async () => {
    const { clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/returned`).set("Cookie", clientCookie);
    expect(res.status).toBe(409);
  });

  it("409s under_review while the booking is flagged, and leaves it active", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    await request(app).post(`/api/v1/bookings/${bookingId}/report-problem`).set("Cookie", clientCookie).send({});

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/returned`).set("Cookie", clientCookie);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("under_review");
    expect((await bookingRow(bookingId)).status).toBe("active");
  });

  it("still lets the customer record the return under an automatic flag (very late), and the DTO says no problem was reported", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    await testDb
      .update(bookings)
      .set({ needsAttentionAt: new Date(), needsAttentionReason: "stale_active" })
      .where(eq(bookings.id, bookingId));

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/returned`).set("Cookie", clientCookie);

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("returning");
    expect(res.body.booking.needsAttention).toBe(true);
    expect(res.body.booking.problemReported).toBe(false);
  });
});

describe("POST /bookings/:id/received-back", () => {
  let paymentProvider: FakePaymentProvider;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    await truncateAllTables();
    paymentProvider = new FakePaymentProvider();
    app = createApp({ db: testDb, paymentProvider });
  });

  it("completes from returning and transfers the lender payout", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    await request(app).post(`/api/v1/bookings/${bookingId}/returned`).set("Cookie", clientCookie);

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/received-back`).set("Cookie", lenderCookie);

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("completed");
    const row = await bookingRow(bookingId);
    expect(row.completedAt).not.toBeNull();
    expect((await paymentRow(bookingId)).stripeTransferId).not.toBeNull();
    expect(paymentProvider.transfers).toHaveLength(1);
  });

  it("completes directly from active when the customer never tapped 'returned' (no auto-complete, but the lender doesn't have to wait for it)", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/received-back`).set("Cookie", lenderCookie);

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("completed");
    expect(paymentProvider.transfers).toHaveLength(1);
  });

  it("emails both parties that the rental is complete, the lender with the payout sent", async () => {
    const mailer = new FakeMailer();
    const mailApp = createApp({ db: testDb, paymentProvider, mailer });
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(mailApp, paymentProvider);
    await completeHandover(mailApp, bookingId, lenderCookie, clientCookie);
    mailer.sent = [];

    const res = await request(mailApp).post(`/api/v1/bookings/${bookingId}/received-back`).set("Cookie", lenderCookie);
    await flush();

    expect(res.status).toBe(200);
    expect(mailer.sent).toHaveLength(2);
    const customerMail = mailer.sent.find((m) => m.to === "client@example.com")!;
    const lenderMail = mailer.sent.find((m) => m.to === "lender@example.com")!;
    expect(customerMail.subject).toContain("complete");
    expect(customerMail.html).toContain("Thanks for using Lendly");
    expect(lenderMail.html).toContain("has been sent");
    expect(lenderMail.html).not.toContain("Payout delayed");
  });

  it("tells the lender the payout is delayed when the transfer failed", async () => {
    const mailer = new FakeMailer();
    const mailApp = createApp({ db: testDb, paymentProvider, mailer });
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(mailApp, paymentProvider);
    await completeHandover(mailApp, bookingId, lenderCookie, clientCookie);
    mailer.sent = [];
    paymentProvider.failNext("createTransfer");

    const res = await request(mailApp).post(`/api/v1/bookings/${bookingId}/received-back`).set("Cookie", lenderCookie);
    await flush();

    expect(res.status).toBe(200);
    expect((await paymentRow(bookingId)).stripeTransferId).toBeNull();
    const lenderMail = mailer.sent.find((m) => m.to === "lender@example.com")!;
    expect(lenderMail.html).toContain("Payout delayed — Lendly is on it");
    expect(mailer.sent.filter((m) => m.to === "client@example.com")).toHaveLength(1);
  });

  it("sends no completed email when the lender's request is refused", async () => {
    const mailer = new FakeMailer();
    const mailApp = createApp({ db: testDb, paymentProvider, mailer });
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(mailApp, paymentProvider);
    await completeHandover(mailApp, bookingId, lenderCookie, clientCookie);
    await testDb
      .update(bookings)
      .set({ needsAttentionAt: new Date(), needsAttentionReason: "reported_by_customer" })
      .where(eq(bookings.id, bookingId));
    mailer.sent = [];

    const res = await request(mailApp).post(`/api/v1/bookings/${bookingId}/received-back`).set("Cookie", lenderCookie);
    await flush();

    expect(res.status).toBe(409);
    expect(mailer.sent).toHaveLength(0);
  });

  it("403s the customer", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/received-back`).set("Cookie", clientCookie);
    expect(res.status).toBe(403);
  });

  it("409s before any handover (still paid)", async () => {
    const { lenderCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/received-back`).set("Cookie", lenderCookie);
    expect(res.status).toBe(409);
  });

  // A flagged booking must not complete or pay out while under review.
  it("409s 'under review' on a needsAttention-flagged booking, never completing or transferring", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    await request(app).post(`/api/v1/bookings/${bookingId}/report-problem`).set("Cookie", clientCookie).send({});

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/received-back`).set("Cookie", lenderCookie);

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "This booking is under review", code: "under_review" });
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("active");
    expect(row.completedAt).toBeNull();
    expect((await paymentRow(bookingId)).stripeTransferId).toBeNull();
    expect(paymentProvider.transfers).toHaveLength(0);
  });
});

describe("in-person handover/return endpoints reject box_fitting (parcel) bookings", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("all three in-person endpoints return 409 'tracked via Packeta'", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    const { bookingId } = await createPaidBooking(
      app,
      createRes.body.item.id,
      clientCookie,
      lenderCookie,
      paymentProvider,
    );

    const endpoints: Array<{ path: string; cookie: string[] }> = [
      { path: "handover", cookie: lenderCookie },
      { path: "returned", cookie: clientCookie },
      { path: "received-back", cookie: lenderCookie },
    ];
    for (const { path, cookie } of endpoints) {
      const res = await request(app).post(`/api/v1/bookings/${bookingId}/${path}`).set("Cookie", cookie);
      expect(res.status).toBe(409);
      expect(res.body.error).toContain("Packeta");
    }
    // Never touched: still paid, no capture attempted.
    expect((await bookingRow(bookingId)).status).toBe("paid");
    expect(paymentProvider.capturedIntents.size).toBe(0);
  });
});

describe("PublicBooking DTO", () => {
  let paymentProvider: FakePaymentProvider;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    await truncateAllTables();
    paymentProvider = new FakePaymentProvider();
    app = createApp({ db: testDb, paymentProvider });
  });

  it("reveals counterparty contact only in paid/active/returning, for both viewers, and hides it again once completed", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);

    let asCustomer = await fetchAs(app, bookingId, clientCookie, "mine");
    let asLender = await fetchAs(app, bookingId, lenderCookie, "incoming");
    expect(asCustomer.counterparty.email).not.toBeNull();
    expect(asLender.counterparty.email).not.toBeNull();

    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    asCustomer = await fetchAs(app, bookingId, clientCookie, "mine");
    asLender = await fetchAs(app, bookingId, lenderCookie, "incoming");
    expect(asCustomer.counterparty.email).not.toBeNull();
    expect(asLender.counterparty.email).not.toBeNull();

    await request(app).post(`/api/v1/bookings/${bookingId}/returned`).set("Cookie", clientCookie);
    asCustomer = await fetchAs(app, bookingId, clientCookie, "mine");
    asLender = await fetchAs(app, bookingId, lenderCookie, "incoming");
    expect(asCustomer.counterparty.email).not.toBeNull();
    expect(asLender.counterparty.email).not.toBeNull();

    await request(app).post(`/api/v1/bookings/${bookingId}/received-back`).set("Cookie", lenderCookie);
    asCustomer = await fetchAs(app, bookingId, clientCookie, "mine");
    asLender = await fetchAs(app, bookingId, lenderCookie, "incoming");
    expect(asCustomer.counterparty.email).toBeNull();
    expect(asLender.counterparty.email).toBeNull();
  });

  it("reveals contact in handed_over (parcel, pre-Task-7) and hides it in rejected and cancelled", async () => {
    // handed_over only exists for parcel bookings, driven by the Packeta
    // sweep, which doesn't exist yet — seed it by hand, same
    // pattern the cancel tests already use for states nothing here can
    // reach through an endpoint.
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    const bookingId = bookingRes.body.booking.id as string;
    await acceptBooking(app, bookingId, lenderCookie);
    await testDb
      .update(bookings)
      .set({ status: "handed_over", paidAt: new Date(), handedOverAt: new Date() })
      .where(eq(bookings.id, bookingId));

    let asCustomer = await fetchAs(app, bookingId, clientCookie, "mine");
    let asLender = await fetchAs(app, bookingId, lenderCookie, "incoming");
    expect(asCustomer.counterparty.email).not.toBeNull();
    expect(asLender.counterparty.email).not.toBeNull();

    await testDb
      .update(bookings)
      .set({ status: "rejected", closeReason: "declined" })
      .where(eq(bookings.id, bookingId));
    asCustomer = await fetchAs(app, bookingId, clientCookie, "mine");
    expect(asCustomer.counterparty.email).toBeNull();

    await testDb
      .update(bookings)
      .set({ status: "cancelled", closeReason: "cancelled_by_customer" })
      .where(eq(bookings.id, bookingId));
    asCustomer = await fetchAs(app, bookingId, clientCookie, "mine");
    asLender = await fetchAs(app, bookingId, lenderCookie, "incoming");
    expect(asCustomer.counterparty.email).toBeNull();
    expect(asLender.counterparty.email).toBeNull();
  });

  it("hides contact while pending and awaiting_payment", async () => {
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    const bookingId = bookingRes.body.booking.id as string;

    let asCustomer = await fetchAs(app, bookingId, clientCookie, "mine");
    expect(asCustomer.counterparty.email).toBeNull();

    await acceptBooking(app, bookingId, lenderCookie);
    asCustomer = await fetchAs(app, bookingId, clientCookie, "mine");
    expect(asCustomer.counterparty.email).toBeNull();
  });

  it("shows the item's pickup address only from paid on, to both parties; preferredPickupDate always", async () => {
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app)
      .post("/api/v1/items")
      .set("Cookie", lenderCookie)
      .send({ ...validItemBody, handoverMethod: "oversized_hazmat", pickupAddress: "Kounicova 67a" });
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    const bookingId = bookingRes.body.booking.id as string;
    await testDb.update(bookings).set({ preferredPickupDate: "2026-11-05" }).where(eq(bookings.id, bookingId));

    let asCustomer = await fetchAs(app, bookingId, clientCookie, "mine");
    let asLender = await fetchAs(app, bookingId, lenderCookie, "incoming");
    expect(asCustomer.pickupAddress).toBeNull();
    expect(asLender.pickupAddress).toBeNull();
    expect(asCustomer.preferredPickupDate).toBe("2026-11-05");
    expect(asLender.preferredPickupDate).toBe("2026-11-05");

    await acceptBooking(app, bookingId, lenderCookie);
    asCustomer = await fetchAs(app, bookingId, clientCookie, "mine");
    expect(asCustomer.pickupAddress).toBeNull();

    await payBooking(app, bookingId, clientCookie, paymentProvider);
    asCustomer = await fetchAs(app, bookingId, clientCookie, "mine");
    asLender = await fetchAs(app, bookingId, lenderCookie, "incoming");
    expect(asCustomer.status).toBe("paid");
    expect(asCustomer.pickupAddress).toBe("Kounicova 67a");
    expect(asLender.pickupAddress).toBe("Kounicova 67a");
    expect(asCustomer.preferredPickupDate).toBe("2026-11-05");
  });

  it("gives a parcel (box_fitting) booking a null pickupAddress even when its item has one", async () => {
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const itemId = createRes.body.item.id as string;
    await testDb.update(items).set({ pickupAddress: "Kounicova 67a" }).where(eq(items.id, itemId));
    const clientCookie = await registerAsClient(app);
    const { bookingId } = await createPaidBooking(app, itemId, clientCookie, lenderCookie, paymentProvider);

    const asCustomer = await fetchAs(app, bookingId, clientCookie, "mine");
    expect(asCustomer.status).toBe("paid");
    expect(asCustomer.pickupAddress).toBeNull();
    expect(asCustomer.preferredPickupDate).toBeNull();
  });

  it("shows the drop-off barcode/label to the lender only while paid, never to the customer", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await setPacket(bookingId, "dropoff", { packetId: "pkt1", barcode: "BARCODE1" });

    const asLenderPaid = await fetchAs(app, bookingId, lenderCookie, "incoming");
    expect(asLenderPaid.packetaDropoffBarcode).toBe("BARCODE1");
    expect(asLenderPaid.canDownloadDropoffLabel).toBe(true);
    const asCustomerPaid = await fetchAs(app, bookingId, clientCookie, "mine");
    expect(asCustomerPaid.packetaDropoffBarcode).toBeNull();
    expect(asCustomerPaid.canDownloadDropoffLabel).toBe(false);

    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    const asLenderActive = await fetchAs(app, bookingId, lenderCookie, "incoming");
    expect(asLenderActive.packetaDropoffBarcode).toBeNull();
    expect(asLenderActive.canDownloadDropoffLabel).toBe(false);
  });

  it("shows the return barcode/label to the customer only while active, never to the lender", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    await setPacket(bookingId, "return", { packetId: "pkt2", barcode: "BARCODE2" });

    const asCustomerActive = await fetchAs(app, bookingId, clientCookie, "mine");
    expect(asCustomerActive.packetaReturnBarcode).toBe("BARCODE2");
    expect(asCustomerActive.canDownloadReturnLabel).toBe(true);
    const asLenderActive = await fetchAs(app, bookingId, lenderCookie, "incoming");
    expect(asLenderActive.packetaReturnBarcode).toBeNull();
    expect(asLenderActive.canDownloadReturnLabel).toBe(false);
  });

  it("computes one deadline: decision while pending, payment while awaiting_payment, handover while paid, none after", async () => {
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app)
      .post("/api/v1/items")
      .set("Cookie", lenderCookie)
      .send({ ...validItemBody, handoverMethod: "oversized_hazmat" });
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    const bookingId = bookingRes.body.booking.id as string;

    let dto = await fetchAs(app, bookingId, clientCookie, "mine");
    let row = await bookingRow(bookingId);
    expect(new Date(dto.deadline).getTime()).toBe(row.createdAt.getTime() + DECISION_WINDOW_MS);

    await acceptBooking(app, bookingId, lenderCookie);
    dto = await fetchAs(app, bookingId, clientCookie, "mine");
    row = await bookingRow(bookingId);
    expect(new Date(dto.deadline).getTime()).toBe(row.acceptedAt!.getTime() + PAYMENT_WINDOW_MS);

    await payBooking(app, bookingId, clientCookie, paymentProvider);
    dto = await fetchAs(app, bookingId, clientCookie, "mine");
    row = await bookingRow(bookingId);
    expect(new Date(dto.deadline).getTime()).toBe(row.paidAt!.getTime() + IN_PERSON_HANDOVER_WINDOW_MS);

    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    dto = await fetchAs(app, bookingId, clientCookie, "mine");
    expect(dto.deadline).toBeNull();
  });

  it("exposes no raw Packeta status codes, no extra lifecycle timestamps and no per-state deadline fields", async () => {
    const { clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);

    const dto = await fetchAs(app, bookingId, clientCookie, "mine");

    for (const key of [
      "packetaDropoffStatus",
      "packetaReturnStatus",
      "handedOverAt",
      "returnedAt",
      "completedAt",
      "decisionDeadline",
      "paymentDeadline",
      "handoverDeadline",
    ]) {
      expect(dto).not.toHaveProperty(key);
    }
    expect(dto).toHaveProperty("paidAt");
    expect(dto).toHaveProperty("pickedUpAt");
    expect(dto).toHaveProperty("dueAt");
  });

  it("keeps the booking JSON's exact keys in order (the frontend contract)", async () => {
    const { clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);

    const dto = await fetchAs(app, bookingId, clientCookie, "mine");

    expect(Object.keys(dto)).toEqual([
      "id",
      "status",
      "rentalDays",
      "paidAt",
      "pickedUpAt",
      "dueAt",
      "closeReason",
      "needsAttention",
      "problemReported",
      "overdue",
      "deadline",
      "handoverPendingBy",
      "handoverPendingUntil",
      "preferredPickupDate",
      "pickupAddress",
      "rentalFeeCzk",
      "commissionCzk",
      "lenderPayoutCzk",
      "packetaCustomerPickupPointId",
      "packetaCustomerPickupPointName",
      "packetaDropoffBarcode",
      "packetaReturnBarcode",
      "canDownloadDropoffLabel",
      "canDownloadReturnLabel",
      "parcelSimulation",
      "review",
      "canReview",
      "item",
      "counterparty",
    ]);
    expect(dto.packetaCustomerPickupPointId).toBe(TEST_CUSTOMER_PICKUP_POINT_ID);
  });

  it("computes a parcel (box_fitting) handover deadline as paidAt + 48h, not the in-person 5-day window", async () => {
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    const { bookingId } = await createPaidBooking(
      app,
      createRes.body.item.id,
      clientCookie,
      lenderCookie,
      paymentProvider,
    );

    const dto = await fetchAs(app, bookingId, clientCookie, "mine");
    const row = await bookingRow(bookingId);
    expect(dto.deadline).not.toBeNull();
    expect(new Date(dto.deadline).getTime()).toBe(row.paidAt!.getTime() + PARCEL_DROPOFF_WINDOW_MS);
  });

  it("computes needsAttention and overdue", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider, 1);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);

    let dto = await fetchAs(app, bookingId, clientCookie, "mine");
    expect(dto.needsAttention).toBe(false);
    expect(dto.overdue).toBe(false);

    await request(app).post(`/api/v1/bookings/${bookingId}/report-problem`).set("Cookie", clientCookie).send({});
    dto = await fetchAs(app, bookingId, clientCookie, "mine");
    expect(dto.needsAttention).toBe(true);

    await testDb
      .update(bookings)
      .set({ dueAt: new Date(Date.now() - 1000) })
      .where(eq(bookings.id, bookingId));
    dto = await fetchAs(app, bookingId, clientCookie, "mine");
    expect(dto.overdue).toBe(true);
  });
});

describe("POST /bookings/:id/review", () => {
  let paymentProvider: FakePaymentProvider;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    await truncateAllTables();
    paymentProvider = new FakePaymentProvider();
    app = createApp({ db: testDb, paymentProvider });
  });

  // In person: paid -> active -> completed by the lender's "I got it back".
  async function createCompletedBooking() {
    const booking = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, booking.bookingId, booking.lenderCookie, booking.clientCookie);
    const res = await request(app)
      .post(`/api/v1/bookings/${booking.bookingId}/received-back`)
      .set("Cookie", booking.lenderCookie);
    expect(res.body.booking.status).toBe("completed");
    return booking;
  }

  function review(bookingId: string, cookie: string[], body?: object) {
    const req = request(app).post(`/api/v1/bookings/${bookingId}/review`).set("Cookie", cookie);
    return body === undefined ? req : req.send(body);
  }

  async function reviewRows(bookingId: string) {
    return testDb.select().from(reviews).where(eq(reviews.bookingId, bookingId));
  }

  it("the customer rates a completed rental: 201 with the booking JSON, comment trimmed", async () => {
    const { clientCookie, bookingId } = await createCompletedBooking();

    const res = await review(bookingId, clientCookie, { rating: 4, comment: "  Worked great  " });

    expect(res.status).toBe(201);
    expect(res.body.booking.id).toBe(bookingId);
    expect(res.body.booking.review).toMatchObject({ rating: 4, comment: "Worked great" });
    expect(typeof res.body.booking.review.createdAt).toBe("string");
    expect(res.body.booking.canReview).toBe(false);
    const rows = await reviewRows(bookingId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ rating: 4, comment: "Worked great" });
  });

  it("stores a missing, null, empty or whitespace-only comment as null", async () => {
    for (const body of [
      { rating: 5 },
      { rating: 5, comment: null },
      { rating: 5, comment: "" },
      { rating: 5, comment: "   " },
    ]) {
      await truncateAllTables();
      const { clientCookie, bookingId } = await createCompletedBooking();

      const res = await review(bookingId, clientCookie, body);

      expect(res.status).toBe(201);
      expect((await reviewRows(bookingId))[0].comment).toBeNull();
    }
  });

  it("accepts a comment of exactly 500 characters", async () => {
    const { clientCookie, bookingId } = await createCompletedBooking();

    const res = await review(bookingId, clientCookie, { rating: 3, comment: "x".repeat(500) });

    expect(res.status).toBe(201);
  });

  it("400s a comment over 500 characters and stores nothing", async () => {
    const { clientCookie, bookingId } = await createCompletedBooking();

    const res = await review(bookingId, clientCookie, { rating: 3, comment: "x".repeat(501) });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("The comment can be at most 500 characters");
    expect(await reviewRows(bookingId)).toHaveLength(0);
  });

  it("400s a NUL byte in the comment", async () => {
    const { clientCookie, bookingId } = await createCompletedBooking();

    const res = await review(bookingId, clientCookie, { rating: 3, comment: "bad\u0000comment" });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Invalid characters");
  });

  it("400s a rating that is missing, out of 1-5, not an integer or not a number", async () => {
    const { clientCookie, bookingId } = await createCompletedBooking();

    for (const body of [
      undefined,
      {},
      { rating: 0 },
      { rating: 6 },
      { rating: 3.5 },
      { rating: "4" },
      { rating: null },
    ]) {
      const res = await review(bookingId, clientCookie, body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("The rating must be a whole number from 1 to 5");
    }
    expect(await reviewRows(bookingId)).toHaveLength(0);
  });

  it("accepts the bounds 1 and 5", async () => {
    const first = await createCompletedBooking();
    expect((await review(first.bookingId, first.clientCookie, { rating: 1 })).status).toBe(201);

    await truncateAllTables();
    const second = await createCompletedBooking();
    expect((await review(second.bookingId, second.clientCookie, { rating: 5 })).status).toBe(201);
  });

  it("403s the lender", async () => {
    const { lenderCookie, bookingId } = await createCompletedBooking();

    const res = await review(bookingId, lenderCookie, { rating: 5 });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Only the customer can rate this rental");
    expect(await reviewRows(bookingId)).toHaveLength(0);
  });

  it("403s a stranger, even with an invalid body", async () => {
    const { bookingId } = await createCompletedBooking();
    const stranger = await registerAsClient(app, "stranger@example.com");

    for (const body of [{ rating: 5 }, { rating: 9 }]) {
      const res = await review(bookingId, stranger, body);
      expect(res.status).toBe(403);
      expect(res.body.error).toBe("Only the customer can rate this rental");
    }
    expect(await reviewRows(bookingId)).toHaveLength(0);
  });

  it("404s an unknown or malformed booking id and 401s without a session", async () => {
    const clientCookie = await registerAsClient(app);

    expect((await review("00000000-0000-0000-0000-000000000000", clientCookie, { rating: 5 })).status).toBe(404);
    expect((await review("not-a-uuid", clientCookie, { rating: 5 })).status).toBe(404);
    expect((await request(app).post("/api/v1/bookings/not-a-uuid/review").send({ rating: 5 })).status).toBe(401);
  });

  it("409s a booking that isn't completed (active, cancelled)", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);

    const active = await review(bookingId, clientCookie, { rating: 5 });
    expect(active.status).toBe(409);
    expect(active.body).toEqual({ error: "Only a completed rental can be rated", code: "not_completed" });

    await testDb
      .update(bookings)
      .set({ status: "cancelled", closeReason: "cancelled_by_lendly" })
      .where(eq(bookings.id, bookingId));
    expect((await review(bookingId, clientCookie, { rating: 5 })).body.code).toBe("not_completed");
    expect(await reviewRows(bookingId)).toHaveLength(0);
  });

  it("409s once the 14-day window after completedAt has passed", async () => {
    const { clientCookie, bookingId } = await createCompletedBooking();
    await testDb
      .update(bookings)
      .set({ completedAt: new Date(Date.now() - REVIEW_WINDOW_MS - 60_000) })
      .where(eq(bookings.id, bookingId));

    const res = await review(bookingId, clientCookie, { rating: 5 });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "The time to rate this rental has passed", code: "window_closed" });
  });

  it("still accepts a review on day 13", async () => {
    const { clientCookie, bookingId } = await createCompletedBooking();
    await testDb
      .update(bookings)
      .set({ completedAt: new Date(Date.now() - 13 * 24 * 3600_000) })
      .where(eq(bookings.id, bookingId));

    expect((await review(bookingId, clientCookie, { rating: 5 })).status).toBe(201);
  });

  it("409s a second review and keeps the first", async () => {
    const { clientCookie, bookingId } = await createCompletedBooking();
    await review(bookingId, clientCookie, { rating: 2, comment: "First" });

    const res = await review(bookingId, clientCookie, { rating: 5, comment: "Second" });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "You already rated this rental", code: "already_reviewed" });
    const rows = await reviewRows(bookingId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ rating: 2, comment: "First" });
  });

  it("two simultaneous reviews: the unique constraint turns the loser into a 409, not a 500", async () => {
    const { clientCookie, bookingId } = await createCompletedBooking();

    const results = await Promise.all([
      review(bookingId, clientCookie, { rating: 4 }),
      review(bookingId, clientCookie, { rating: 5 }),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)!.body.code).toBe("already_reviewed");
    expect(await reviewRows(bookingId)).toHaveLength(1);
  });

  it("a flagged completed booking can still be rated", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    await testDb
      .update(bookings)
      .set({
        status: "completed",
        completedAt: new Date(),
        needsAttentionAt: new Date(),
        needsAttentionReason: "reported_by_customer",
      })
      .where(eq(bookings.id, bookingId));

    expect((await review(bookingId, clientCookie, { rating: 1, comment: "Broken" })).status).toBe(201);
  });

  it("booking JSON: canReview only for the customer of an open, unrated completed booking; both see the review", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createCompletedBooking();

    let asCustomer = await fetchAs(app, bookingId, clientCookie, "mine");
    let asLender = await fetchAs(app, bookingId, lenderCookie, "incoming");
    expect(asCustomer).toMatchObject({ review: null, canReview: true });
    expect(asLender).toMatchObject({ review: null, canReview: false });

    await review(bookingId, clientCookie, { rating: 4, comment: "Nice drill" });

    asCustomer = await fetchAs(app, bookingId, clientCookie, "mine");
    asLender = await fetchAs(app, bookingId, lenderCookie, "incoming");
    expect(asCustomer.canReview).toBe(false);
    expect(asLender.canReview).toBe(false);
    expect(asCustomer.review).toMatchObject({ rating: 4, comment: "Nice drill" });
    expect(asLender.review).toEqual(asCustomer.review);
  });

  it("booking JSON: canReview is false before completion and after the window", async () => {
    const { lenderCookie, clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    expect((await fetchAs(app, bookingId, clientCookie, "mine")).canReview).toBe(false);

    await request(app).post(`/api/v1/bookings/${bookingId}/received-back`).set("Cookie", lenderCookie);
    await testDb
      .update(bookings)
      .set({ completedAt: new Date(Date.now() - REVIEW_WINDOW_MS - 60_000) })
      .where(eq(bookings.id, bookingId));
    expect((await fetchAs(app, bookingId, clientCookie, "mine")).canReview).toBe(false);
  });
});

describe("provider outages and input hardening", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("confirm-payment returns 503 payment_provider_unavailable when the provider throws", async () => {
    const { app, paymentProvider, clientCookie, bookingId } = await setupAwaitingPayment();
    await postCheckout(app, bookingId, clientCookie);
    paymentProvider.failNext("retrieveCheckoutSession");

    const res = await request(app).post(`/api/v1/bookings/${bookingId}/confirm-payment`).set("Cookie", clientCookie);

    expect(res.status).toBe(503);
    expect(res.body.code).toBe("payment_provider_unavailable");
  });

  it("label download returns 503 packeta_unavailable when Packeta is down", async () => {
    const paymentProvider = new FakePaymentProvider();
    const packetProvider = new FakePacketProvider();
    const app = createApp({ db: testDb, paymentProvider, packetProvider });
    const { lenderCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await setPacket(bookingId, "dropoff", { packetId: "pkt1" });
    packetProvider.failNext("getLabelPdf");

    const res = await request(app)
      .get(`/api/v1/bookings/${bookingId}/packet-label`)
      .query({ leg: "dropoff" })
      .set("Cookie", lenderCookie);

    expect(res.status).toBe(503);
    expect(res.body.code).toBe("packeta_unavailable");
  });

  it("rejects a NUL byte in the problem message with 400", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const { clientCookie, bookingId } = await createInPersonPaidBooking(app, paymentProvider);
    await testDb
      .update(bookings)
      .set({ status: "handed_over", handedOverAt: new Date() })
      .where(eq(bookings.id, bookingId));

    const res = await request(app)
      .post(`/api/v1/bookings/${bookingId}/report-problem`)
      .set("Cookie", clientCookie)
      .send({ message: "bad\u0000message" });

    expect(res.status).toBe(400);
  });
});

afterAll(async () => {
  await closeTestDb();
});
