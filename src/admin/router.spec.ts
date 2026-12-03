import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import { createApp } from "../app.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { registerAsLender, registerAsClient, validItemBody } from "../test-helpers/items.js";
import {
  acceptBooking,
  completeHandover,
  createPaidBooking,
  paymentRow,
  requestBooking,
  setPacket,
  setPayment,
} from "../test-helpers/bookings.js";
import { bookings, users } from "../db/schema.js";
import { FakePaymentProvider } from "../payments/fake-payment-provider.js";
import { FakePacketProvider } from "../packeta/fake-packet-provider.js";
import { PACKET_STATUS_IN_NETWORK } from "../packeta/packet-provider.js";

async function bookingRow(bookingId: string) {
  const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
  return row;
}

const ADMIN_EMAIL = "admin@example.com";

// Admin is a column, set by hand (no API grants the first admin).
async function registerAsAdmin(app: ReturnType<typeof createApp>, email = ADMIN_EMAIL): Promise<string[]> {
  const cookie = await registerAsClient(app, email);
  await testDb.update(users).set({ isAdmin: true }).where(eq(users.email, email));
  return cookie;
}

// A paid in-person (oversized_hazmat) booking — the simplest fixture; tests
// that need a specific post-paid status jump there with a direct DB write,
// same convention as bookings/router.spec.ts and bookings/parcel.spec.ts.
// `parties`, when given, reuses an already-registered lender/customer pair
// (e.g. for a second booking in the same test) instead of registering a
// fresh one — registering the same default email twice in one test 409s.
async function setupPaidBooking(
  app: ReturnType<typeof createApp>,
  paymentProvider: FakePaymentProvider,
  parties?: { lenderCookie: string[]; clientCookie: string[] },
) {
  const lenderCookie = parties?.lenderCookie ?? (await registerAsLender(app));
  const clientCookie = parties?.clientCookie ?? (await registerAsClient(app));
  const createRes = await request(app)
    .post("/api/v1/items")
    .set("Cookie", lenderCookie)
    .send({ ...validItemBody, handoverMethod: "oversized_hazmat" });
  const itemId = createRes.body.item.id as string;
  const { bookingId } = await createPaidBooking(app, itemId, clientCookie, lenderCookie, paymentProvider);
  return { lenderCookie, clientCookie, itemId, bookingId };
}

async function setupPaidParcelBooking(
  app: ReturnType<typeof createApp>,
  paymentProvider: FakePaymentProvider,
  parties?: { lenderCookie: string[]; clientCookie: string[] },
) {
  const lenderCookie = parties?.lenderCookie ?? (await registerAsLender(app));
  const clientCookie = parties?.clientCookie ?? (await registerAsClient(app));
  const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody); // box_fitting default
  const itemId = createRes.body.item.id as string;
  const { bookingId } = await createPaidBooking(app, itemId, clientCookie, lenderCookie, paymentProvider);
  return { lenderCookie, clientCookie, itemId, bookingId };
}

describe("admin router mounting and auth gate", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("returns 404 for an authenticated non-admin user", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const { bookingId } = await setupPaidBooking(app, paymentProvider);
    const outsiderCookie = await registerAsClient(app, "outsider@example.com");

    const res = await request(app)
      .post(`/api/v1/admin/bookings/${bookingId}/resolve`)
      .set("Cookie", outsiderCookie)
      .send({ action: "clear" });

    expect(res.status).toBe(404);
  });

  it("lets an isAdmin user in without any env config", async () => {
    const app = createApp({ db: testDb });
    const adminCookie = await registerAsAdmin(app);

    const res = await request(app).get("/api/v1/admin/bookings").set("Cookie", adminCookie);

    expect(res.status).toBe(200);
  });

  it("returns 401 for an unauthenticated request", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const { bookingId } = await setupPaidBooking(app, paymentProvider);

    const res = await request(app).post(`/api/v1/admin/bookings/${bookingId}/resolve`).send({ action: "clear" });

    expect(res.status).toBe(401);
  });
});

describe("POST /api/v1/admin/bookings/:id/resolve — complete", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("emails both parties when an admin completes a booking", async () => {
    const paymentProvider = new FakePaymentProvider();
    const sent: { to: string; subject: string; html: string }[] = [];
    const mailer = {
      sendEmail: async (to: string, subject: string, html: string) => void sent.push({ to, subject, html }),
    };
    const app = createApp({ db: testDb, paymentProvider, mailer });
    const adminCookie = await registerAsAdmin(app);
    const { lenderCookie, clientCookie, bookingId } = await setupPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    const row = await bookingRow(bookingId);
    const [lender] = await testDb.select().from(users).where(eq(users.id, row.lenderId));
    const [customer] = await testDb.select().from(users).where(eq(users.id, row.customerId));
    sent.length = 0;

    const res = await request(app)
      .post(`/api/v1/admin/bookings/${bookingId}/resolve`)
      .set("Cookie", adminCookie)
      .send({ action: "complete" });

    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(sent.map((m) => m.to).sort()).toEqual([customer.email, lender.email].sort()));
    expect(sent.find((m) => m.to === lender.email)!.html).toContain("has been sent");
  });

  it("completes an active, captured booking and transfers the payout", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const adminCookie = await registerAsAdmin(app);
    const { lenderCookie, clientCookie, bookingId } = await setupPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    expect((await bookingRow(bookingId)).status).toBe("active");
    expect((await paymentRow(bookingId)).capturedAt).not.toBeNull();

    const res = await request(app)
      .post(`/api/v1/admin/bookings/${bookingId}/resolve`)
      .set("Cookie", adminCookie)
      .send({ action: "complete" });

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("completed");
    expect(paymentProvider.transfers).toHaveLength(1);
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("completed");
    expect((await paymentRow(bookingId)).stripeTransferId).not.toBeNull();
  });

  it("clears needsAttentionAt/Reason as part of completing", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const adminCookie = await registerAsAdmin(app);
    const { lenderCookie, clientCookie, bookingId } = await setupPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    await testDb
      .update(bookings)
      .set({ needsAttentionAt: new Date(), needsAttentionReason: "reported_by_customer" })
      .where(eq(bookings.id, bookingId));

    const res = await request(app)
      .post(`/api/v1/admin/bookings/${bookingId}/resolve`)
      .set("Cookie", adminCookie)
      .send({ action: "complete" });

    expect(res.status).toBe(200);
    const row = await bookingRow(bookingId);
    expect(row.needsAttentionAt).toBeNull();
    expect(row.needsAttentionReason).toBeNull();
    // transferLenderPayout's own guard means the flag had to actually be
    // cleared in the same CAS for this transfer to have happened.
    expect(paymentProvider.transfers).toHaveLength(1);
  });

  it("refuses to complete an uncharged booking with 409 and leaves it flagged", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const adminCookie = await registerAsAdmin(app);
    const { bookingId } = await setupPaidParcelBooking(app, paymentProvider);
    await testDb
      .update(bookings)
      .set({
        status: "handed_over",
        handedOverAt: new Date(),
        needsAttentionAt: new Date(),
        needsAttentionReason: "capture_failed",
      })
      .where(eq(bookings.id, bookingId));

    const res = await request(app)
      .post(`/api/v1/admin/bookings/${bookingId}/resolve`)
      .set("Cookie", adminCookie)
      .send({ action: "complete" });

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("hasn't been charged yet");
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("handed_over");
    expect(row.needsAttentionReason).toBe("capture_failed");
    expect(paymentProvider.transfers).toHaveLength(0);
  });

  it("returns 409 for a status complete doesn't accept", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const adminCookie = await registerAsAdmin(app);
    const { bookingId } = await setupPaidBooking(app, paymentProvider); // still "paid"

    const res = await request(app)
      .post(`/api/v1/admin/bookings/${bookingId}/resolve`)
      .set("Cookie", adminCookie)
      .send({ action: "complete" });

    expect(res.status).toBe(409);
    expect((await bookingRow(bookingId)).status).toBe("paid");
  });
});

describe("POST /api/v1/admin/bookings/:id/resolve — cancel", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("cancels an uncaptured paid booking and releases the hold", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const adminCookie = await registerAsAdmin(app);
    const { bookingId } = await setupPaidBooking(app, paymentProvider);
    const beforePayment = await paymentRow(bookingId);

    const res = await request(app)
      .post(`/api/v1/admin/bookings/${bookingId}/resolve`)
      .set("Cookie", adminCookie)
      .send({ action: "cancel" });

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("cancelled");
    expect(paymentProvider.canceledIntents.has(beforePayment.stripePaymentIntentId!)).toBe(true);
    expect((await bookingRow(bookingId)).closeReason).toBe("cancelled_by_lendly");
  });

  it("expires the open Checkout session when cancelling an awaiting_payment booking", async () => {
    const paymentProvider = new FakePaymentProvider();
    paymentProvider.autoAuthorize = false;
    const app = createApp({ db: testDb, paymentProvider });
    const adminCookie = await registerAsAdmin(app);
    const lenderCookie = await registerAsLender(app);
    const clientCookie = await registerAsClient(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    const bookingId = bookingRes.body.booking.id as string;
    await acceptBooking(app, bookingId, lenderCookie);
    await request(app).post(`/api/v1/bookings/${bookingId}/checkout`).set("Cookie", clientCookie);
    const sessionId = (await paymentRow(bookingId)).stripeCheckoutSessionId!;

    const res = await request(app)
      .post(`/api/v1/admin/bookings/${bookingId}/resolve`)
      .set("Cookie", adminCookie)
      .send({ action: "cancel" });

    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(paymentProvider.sessionStatus(sessionId)).toBe("expired"));
  });

  it("emails both the customer and the lender when cancelling", async () => {
    const paymentProvider = new FakePaymentProvider();
    const sent: { to: string; subject: string }[] = [];
    const mailer = { sendEmail: async (to: string, subject: string) => void sent.push({ to, subject }) };
    const app = createApp({ db: testDb, paymentProvider, mailer });
    const adminCookie = await registerAsAdmin(app);
    const { bookingId } = await setupPaidBooking(app, paymentProvider);
    const row = await bookingRow(bookingId);
    const [lender] = await testDb.select().from(users).where(eq(users.id, row.lenderId));
    const [customer] = await testDb.select().from(users).where(eq(users.id, row.customerId));
    sent.length = 0;

    const res = await request(app)
      .post(`/api/v1/admin/bookings/${bookingId}/resolve`)
      .set("Cookie", adminCookie)
      .send({ action: "cancel" });

    expect(res.status).toBe(200);
    await vi.waitFor(() => {
      expect(sent.map((m) => m.to).sort()).toEqual([customer.email, lender.email].sort());
    });
  });

  it("cancels a captured, flagged booking without releasing or transferring, clears the flag, and says to refund in Stripe", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const adminCookie = await registerAsAdmin(app);
    const { lenderCookie, clientCookie, bookingId } = await setupPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie); // captures
    await testDb
      .update(bookings)
      .set({ needsAttentionAt: new Date(), needsAttentionReason: "reported_by_customer" })
      .where(eq(bookings.id, bookingId));
    const beforePayment = await paymentRow(bookingId);
    expect(beforePayment.capturedAt).not.toBeNull();

    const res = await request(app)
      .post(`/api/v1/admin/bookings/${bookingId}/resolve`)
      .set("Cookie", adminCookie)
      .send({ action: "cancel" });

    expect(res.status).toBe(200);
    expect(res.body.note).toMatch(/refund the charge manually in Stripe/);
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("cancelled");
    expect(row.needsAttentionAt).toBeNull();
    expect(row.needsAttentionReason).toBeNull();
    expect(paymentProvider.canceledIntents.has(beforePayment.stripePaymentIntentId!)).toBe(false);
    expect(paymentProvider.transfers).toHaveLength(0);
  });

  it("tells both parties of a captured booking about the charge in the cancel email", async () => {
    const paymentProvider = new FakePaymentProvider();
    const sent: { to: string; subject: string; html: string }[] = [];
    const mailer = {
      sendEmail: async (to: string, subject: string, html: string) => void sent.push({ to, subject, html }),
    };
    const app = createApp({ db: testDb, paymentProvider, mailer });
    const adminCookie = await registerAsAdmin(app);
    const { lenderCookie, clientCookie, bookingId } = await setupPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie); // captures
    const row = await bookingRow(bookingId);
    const [lender] = await testDb.select().from(users).where(eq(users.id, row.lenderId));
    const [customer] = await testDb.select().from(users).where(eq(users.id, row.customerId));
    sent.length = 0;

    const res = await request(app)
      .post(`/api/v1/admin/bookings/${bookingId}/resolve`)
      .set("Cookie", adminCookie)
      .send({ action: "cancel" });

    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(sent.filter((m) => m.subject.includes("was canceled"))).toHaveLength(2));
    const cancelMail = (to: string) => sent.find((m) => m.to === to && m.subject.includes("was canceled"))!;
    expect(cancelMail(customer.email).html).toContain("Lendly will refund the charge to your card.");
    expect(cancelMail(lender.email).html).toContain("there is no payout for this booking.");
  });

  it("returns 409 for a status cancel doesn't accept", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const adminCookie = await registerAsAdmin(app);
    const { bookingId } = await setupPaidBooking(app, paymentProvider);
    await testDb
      .update(bookings)
      .set({ status: "completed", completedAt: new Date() })
      .where(eq(bookings.id, bookingId));

    const res = await request(app)
      .post(`/api/v1/admin/bookings/${bookingId}/resolve`)
      .set("Cookie", adminCookie)
      .send({ action: "cancel" });

    expect(res.status).toBe(409);
  });

  it("routes a paid box_fitting booking through the parcel arbiter and returns 409 already_shipped when Packeta refuses", async () => {
    const paymentProvider = new FakePaymentProvider();
    const packetProvider = new FakePacketProvider();
    const app = createApp({ db: testDb, paymentProvider, packetProvider });
    const adminCookie = await registerAsAdmin(app);
    const { bookingId } = await setupPaidParcelBooking(app, paymentProvider);
    const { packetId } = await packetProvider.createPacket({
      bookingId,
      leg: "dropoff",
      recipientName: "Test Client",
      recipientEmail: "client@example.com",
      addressId: "130001",
      weight: 5,
      valueCzk: 450,
    });
    packetProvider.setStatus(packetId, PACKET_STATUS_IN_NETWORK);
    await setPacket(bookingId, "dropoff", { packetId });

    const res = await request(app)
      .post(`/api/v1/admin/bookings/${bookingId}/resolve`)
      .set("Cookie", adminCookie)
      .send({ action: "cancel" });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("already_shipped");
    expect((await bookingRow(bookingId)).status).toBe("paid");
  });

  it("routes a paid box_fitting booking through the parcel arbiter and returns 503 when Packeta is unavailable", async () => {
    const paymentProvider = new FakePaymentProvider();
    const packetProvider = new FakePacketProvider();
    const app = createApp({ db: testDb, paymentProvider, packetProvider });
    const adminCookie = await registerAsAdmin(app);
    const { bookingId } = await setupPaidParcelBooking(app, paymentProvider);
    const { packetId } = await packetProvider.createPacket({
      bookingId,
      leg: "dropoff",
      recipientName: "Test Client",
      recipientEmail: "client@example.com",
      addressId: "130001",
      weight: 5,
      valueCzk: 450,
    });
    await setPacket(bookingId, "dropoff", { packetId });
    packetProvider.failNext("cancelPacket");

    const res = await request(app)
      .post(`/api/v1/admin/bookings/${bookingId}/resolve`)
      .set("Cookie", adminCookie)
      .send({ action: "cancel" });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe("packeta_unavailable");
    expect((await bookingRow(bookingId)).status).toBe("paid");
  });

  it("cancels a paid box_fitting booking via the arbiter when Packeta agrees it hasn't shipped", async () => {
    const paymentProvider = new FakePaymentProvider();
    const packetProvider = new FakePacketProvider();
    const app = createApp({ db: testDb, paymentProvider, packetProvider });
    const adminCookie = await registerAsAdmin(app);
    const { bookingId } = await setupPaidParcelBooking(app, paymentProvider);
    const { packetId } = await packetProvider.createPacket({
      bookingId,
      leg: "dropoff",
      recipientName: "Test Client",
      recipientEmail: "client@example.com",
      addressId: "130001",
      weight: 5,
      valueCzk: 450,
    });
    await setPacket(bookingId, "dropoff", { packetId });

    const res = await request(app)
      .post(`/api/v1/admin/bookings/${bookingId}/resolve`)
      .set("Cookie", adminCookie)
      .send({ action: "cancel" });

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe("cancelled");
  });
});

describe("POST /api/v1/admin/bookings/:id/resolve — clear", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("nulls needsAttentionAt/Reason without changing status", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const adminCookie = await registerAsAdmin(app);
    const { lenderCookie, clientCookie, bookingId } = await setupPaidBooking(app, paymentProvider);
    await completeHandover(app, bookingId, lenderCookie, clientCookie);
    await testDb
      .update(bookings)
      .set({ needsAttentionAt: new Date(), needsAttentionReason: "reported_by_lender", problemMessage: "broken" })
      .where(eq(bookings.id, bookingId));

    const res = await request(app)
      .post(`/api/v1/admin/bookings/${bookingId}/resolve`)
      .set("Cookie", adminCookie)
      .send({ action: "clear" });

    expect(res.status).toBe(200);
    const row = await bookingRow(bookingId);
    expect(row.needsAttentionAt).toBeNull();
    expect(row.needsAttentionReason).toBeNull();
    expect(row.problemMessage).toBeNull();
    expect(row.status).toBe("active");
  });
});

describe("GET /api/v1/admin/bookings", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("lists only flagged bookings, with reason, reporter's message, parties and errors", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const adminCookie = await registerAsAdmin(app);
    const { lenderCookie, clientCookie, bookingId: flaggedId } = await setupPaidBooking(app, paymentProvider);
    await testDb
      .update(bookings)
      .set({
        needsAttentionAt: new Date(),
        needsAttentionReason: "reported_by_customer",
        problemMessage: "Never got it",
      })
      .where(eq(bookings.id, flaggedId));
    await setPayment(flaggedId, { error: "card declined" });
    await setPacket(flaggedId, "dropoff", { error: "packeta down" });
    const { bookingId: unflaggedId } = await setupPaidBooking(app, paymentProvider, { lenderCookie, clientCookie });

    const res = await request(app).get("/api/v1/admin/bookings").set("Cookie", adminCookie);

    expect(res.status).toBe(200);
    const ids = (res.body.bookings as { id: string }[]).map((b) => b.id);
    expect(ids).toEqual([flaggedId]);
    expect(ids).not.toContain(unflaggedId);
    expect(res.body.bookings[0]).toMatchObject({
      id: flaggedId,
      status: "paid",
      reason: "reported_by_customer",
      message: "Never got it",
      itemTitle: validItemBody.title,
      lender: { email: "lender@example.com", name: "Test Lender" },
      customer: { email: "client@example.com", name: "Test Client" },
      paymentError: "card declined",
      packetError: "packeta down",
      charged: false,
    });
    expect(Object.keys(res.body.bookings[0])).toEqual([
      "id",
      "status",
      "reason",
      "message",
      "flaggedAt",
      "itemTitle",
      "lender",
      "customer",
      "paymentError",
      "packetError",
      "charged",
    ]);
    expect(typeof res.body.bookings[0].flaggedAt).toBe("string");
  });

  it("includes a closed booking flagged release_failed", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const adminCookie = await registerAsAdmin(app);
    const { bookingId } = await setupPaidBooking(app, paymentProvider);
    await testDb
      .update(bookings)
      .set({ status: "cancelled", needsAttentionAt: new Date(), needsAttentionReason: "release_failed" })
      .where(eq(bookings.id, bookingId));

    const res = await request(app).get("/api/v1/admin/bookings").set("Cookie", adminCookie);

    expect(res.status).toBe(200);
    expect(res.body.bookings).toHaveLength(1);
    expect(res.body.bookings[0]).toMatchObject({ id: bookingId, status: "cancelled", reason: "release_failed" });
  });

  it("shows the return leg's packet error when both legs have one (the return leg runs last)", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const adminCookie = await registerAsAdmin(app);
    const { bookingId } = await setupPaidBooking(app, paymentProvider);
    await testDb
      .update(bookings)
      .set({ needsAttentionAt: new Date(), needsAttentionReason: "stale_returning" })
      .where(eq(bookings.id, bookingId));
    await setPacket(bookingId, "dropoff", { error: "dropoff down" });
    await setPacket(bookingId, "return", { error: "return down" });

    const res = await request(app).get("/api/v1/admin/bookings").set("Cookie", adminCookie);

    expect(res.status).toBe(200);
    expect(res.body.bookings[0].packetError).toBe("return down");
  });
});

describe("GET /api/v1/auth/me isAdmin", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("follows the is_admin column", async () => {
    const app = createApp({ db: testDb });
    const adminCookie = await registerAsAdmin(app);
    const otherCookie = await registerAsClient(app, "someone@example.com");

    expect((await request(app).get("/api/v1/auth/me").set("Cookie", adminCookie)).body.isAdmin).toBe(true);
    expect((await request(app).get("/api/v1/auth/me").set("Cookie", otherCookie)).body.isAdmin).toBe(false);

    await testDb.update(users).set({ isAdmin: false }).where(eq(users.email, ADMIN_EMAIL));
    expect((await request(app).get("/api/v1/auth/me").set("Cookie", adminCookie)).body.isAdmin).toBe(false);
  });
});

afterAll(async () => {
  await closeTestDb();
});
