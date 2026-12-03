import { describe, it, expect, beforeEach, afterAll } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import { createApp } from "../app.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { registerAsLender, registerAsClient, validItemBody } from "../test-helpers/items.js";
import { requestBooking, acceptBooking, paymentRow, setPayment } from "../test-helpers/bookings.js";
import { bookings } from "../db/schema.js";
import { FakePaymentProvider } from "../payments/fake-payment-provider.js";
import type { Mailer } from "../mail/mailer.js";
import { captureRentalFee, transferLenderPayout, type BookingDeps } from "./rental-fee.js";

class FakeMailer implements Mailer {
  sent: { to: string; subject: string; html: string }[] = [];

  async sendEmail(to: string, subject: string, html: string): Promise<void> {
    this.sent.push({ to, subject, html });
  }
}

async function bookingRow(bookingId: string) {
  const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
  return row;
}

describe("transferLenderPayout", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("does not transfer a captured booking that is flagged needsAttention", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app)
      .post("/api/v1/items")
      .set("Cookie", lenderCookie)
      .send({ ...validItemBody, handoverMethod: "oversized_hazmat" });
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    const bookingId = bookingRes.body.booking.id as string;
    await acceptBooking(app, bookingId, lenderCookie);

    // Seed a row that looks captured and ready to pay out, but flagged.
    await testDb
      .update(bookings)
      .set({ status: "returning", needsAttentionAt: new Date(), needsAttentionReason: "reported_by_customer" })
      .where(eq(bookings.id, bookingId));
    await setPayment(bookingId, {
      stripePaymentIntentId: "pi_test_fake",
      capturedAt: new Date(),
      stripeChargeId: "ch_test_fake",
    });

    const row = await bookingRow(bookingId);
    const deps: BookingDeps = { db: testDb, provider: paymentProvider, mailer: new FakeMailer() };
    await transferLenderPayout(deps, row);

    expect(paymentProvider.transfers).toHaveLength(0);
    expect((await paymentRow(bookingId)).stripeTransferId).toBeNull();
  });

  it("does not pay the lender twice when the first transfer went out but its id was not saved", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    const bookingId = bookingRes.body.booking.id as string;
    await acceptBooking(app, bookingId, lenderCookie);
    await testDb.update(bookings).set({ status: "completed" }).where(eq(bookings.id, bookingId));
    await setPayment(bookingId, {
      stripePaymentIntentId: "pi_test_fake",
      capturedAt: new Date(),
      stripeChargeId: "ch_test_fake",
    });

    // The first payout reached Stripe, then the process died before stripeTransferId was saved.
    const row = await bookingRow(bookingId);
    const deps: BookingDeps = { db: testDb, provider: paymentProvider, mailer: new FakeMailer() };
    const { transferId: firstId } = await paymentProvider.createTransfer({
      bookingId,
      amountCzk: row.rentalFeeCzk - row.commissionCzk,
      destinationAccountId: "acct_any",
      chargeId: "ch_test_fake",
    });

    // The sweep's retry.
    expect(await transferLenderPayout(deps, row)).toBe(true);

    expect(paymentProvider.transfers).toHaveLength(1);
    expect((await paymentRow(bookingId)).stripeTransferId).toBe(firstId);
  });
});

describe("captureRentalFee", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("records the capture and succeeds when Stripe had already captured the PaymentIntent", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    const bookingId = bookingRes.body.booking.id as string;
    await acceptBooking(app, bookingId, lenderCookie);

    // Stripe captured, but the process died before captured_at was saved.
    await setPayment(bookingId, { stripePaymentIntentId: "pi_already_captured" });
    paymentProvider.capturedIntents.set("pi_already_captured", "ch_already_captured");

    const deps: BookingDeps = { db: testDb, provider: paymentProvider, mailer: new FakeMailer() };
    const captured = await captureRentalFee(deps, bookingId);

    expect(captured).toBe(true);
    const payment = await paymentRow(bookingId);
    expect(payment.capturedAt).not.toBeNull();
    expect(payment.stripeChargeId).toBe("ch_already_captured");
    expect(payment.error).toBeNull();
  });
});

afterAll(async () => {
  await closeTestDb();
});
