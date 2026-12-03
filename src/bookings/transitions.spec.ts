import { describe, it, expect, beforeEach, afterAll } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import { createApp } from "../app.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { registerAsLender, registerAsClient, validItemBody } from "../test-helpers/items.js";
import {
  requestBooking as requestBookingOverHttp,
  paymentRow,
  packetRow,
  setPayment,
} from "../test-helpers/bookings.js";
import { bookings, items, users } from "../db/schema.js";
import { FakePaymentProvider } from "../payments/fake-payment-provider.js";
import type { Mailer } from "../mail/mailer.js";
import { adminCompleteBooking, clearNeedsAttention, requestBooking, withdrawItem } from "./transitions.js";
import type { BookingDeps } from "./rental-fee.js";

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

async function itemStatus(itemId: string) {
  const [row] = await testDb.select({ status: items.status }).from(items).where(eq(items.id, itemId));
  return row.status;
}

async function userId(email: string) {
  const [row] = await testDb.select({ id: users.id }).from(users).where(eq(users.email, email));
  return row.id;
}

// A lender with one item and a client. Bookings are seeded through the
// request endpoint (the HTTP helper) so every row has its payment row; the
// operations under test are then called directly.
async function setup() {
  const paymentProvider = new FakePaymentProvider();
  const deps: BookingDeps = { db: testDb, provider: paymentProvider, mailer: new FakeMailer() };
  const app = createApp({ db: testDb, paymentProvider, mailer: deps.mailer });
  const lenderCookie = await registerAsLender(app);
  const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
  const itemId = createRes.body.item.id as string;
  const clientCookie = await registerAsClient(app);
  const lenderId = await userId("lender@example.com");
  const customerId = await userId("client@example.com");
  const seedBooking = async (status: (typeof bookings.$inferSelect)["status"] = "pending") => {
    const res = await requestBookingOverHttp(app, itemId, clientCookie);
    const bookingId = res.body.booking.id as string;
    if (status !== "pending") await testDb.update(bookings).set({ status }).where(eq(bookings.id, bookingId));
    return bookingId;
  };
  const newRequest = { itemId, lenderId, customerId, rentalDays: 2, rentalFeeCzk: 300, commissionCzk: 30 };
  return { app, paymentProvider, deps, itemId, lenderId, customerId, seedBooking, newRequest };
}

describe("requestBooking", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("creates a pending booking with its payment row", async () => {
    const { deps, newRequest } = await setup();

    const result = await requestBooking(deps, newRequest);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.booking.status).toBe("pending");
    expect(result.booking.rentalFeeCzk).toBe(300);
    expect((await paymentRow(result.booking.id)).stripePaymentIntentId).toBeNull();
    expect((await packetRow(result.booking.id, "dropoff")).pointId).toBeNull();
  });

  it("creates the drop-off packet row when a pickup point is given", async () => {
    const { deps, newRequest } = await setup();

    const result = await requestBooking(deps, { ...newRequest, pointId: "130001", pointName: "Z-BOX Brno" });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const packet = await packetRow(result.booking.id, "dropoff");
    expect(packet.pointId).toBe("130001");
    expect(packet.pointName).toBe("Z-BOX Brno");
  });

  it("is not_found when the item is not available", async () => {
    const { deps, itemId, newRequest } = await setup();
    await testDb.update(items).set({ status: "maintenance" }).where(eq(items.id, itemId));

    expect(await requestBooking(deps, newRequest)).toEqual({ ok: false, code: "not_found" });
  });

  it("is item_unavailable while a booking for the item is out", async () => {
    const { deps, seedBooking, newRequest } = await setup();
    await seedBooking("awaiting_payment");

    expect(await requestBooking(deps, newRequest)).toEqual({ ok: false, code: "item_unavailable" });
  });

  it("is already_requested for a second pending request by the same customer", async () => {
    const { deps, newRequest } = await setup();
    expect((await requestBooking(deps, newRequest)).ok).toBe(true);

    expect(await requestBooking(deps, newRequest)).toEqual({ ok: false, code: "already_requested" });
  });
});

describe("withdrawItem", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("retires the item and rejects pending requests as item_withdrawn, returning their emails", async () => {
    const { deps, itemId, seedBooking } = await setup();
    const bookingId = await seedBooking();

    const result = await withdrawItem(deps, itemId, "retired");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.item.status).toBe("retired");
    expect(result.declinedEmails).toEqual(["client@example.com"]);
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("rejected");
    expect(row.closeReason).toBe("item_withdrawn");
    expect(row.closedAt).not.toBeNull();
  });

  it("pauses an available item (maintenance)", async () => {
    const { deps, itemId } = await setup();

    const result = await withdrawItem(deps, itemId, "maintenance");

    expect(result.ok).toBe(true);
    expect(await itemStatus(itemId)).toBe("maintenance");
  });

  it("conflicts with the current status when the item is already retired", async () => {
    const { deps, itemId } = await setup();
    await testDb.update(items).set({ status: "retired" }).where(eq(items.id, itemId));

    expect(await withdrawItem(deps, itemId, "retired")).toEqual({ ok: false, conflict: "retired" });
  });

  it("conflicts with the current status when pausing an item that is not available", async () => {
    const { deps, itemId } = await setup();
    await testDb.update(items).set({ status: "maintenance" }).where(eq(items.id, itemId));

    expect(await withdrawItem(deps, itemId, "maintenance")).toEqual({ ok: false, conflict: "maintenance" });
  });

  it('conflicts with "out" while a booking is out, changing nothing', async () => {
    const { deps, itemId, seedBooking } = await setup();
    await seedBooking("active");

    expect(await withdrawItem(deps, itemId, "retired")).toEqual({ ok: false, conflict: "out" });
    expect(await itemStatus(itemId)).toBe("available");
  });
});

describe("adminCompleteBooking", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  const FROM = ["active", "returning"] as const;

  async function flaggedReturningBooking() {
    const ctx = await setup();
    const bookingId = await ctx.seedBooking("returning");
    await testDb
      .update(bookings)
      .set({ needsAttentionAt: new Date(), needsAttentionReason: "reported_by_customer", problemMessage: "broken" })
      .where(eq(bookings.id, bookingId));
    return { ...ctx, bookingId };
  }

  it("refuses with not_charged when the card was never charged", async () => {
    const { deps, bookingId } = await flaggedReturningBooking();

    expect(await adminCompleteBooking(deps, bookingId, FROM)).toEqual({ ok: false, code: "not_charged" });
    expect((await bookingRow(bookingId)).status).toBe("returning");
  });

  it("refuses with wrong_status when the booking is not in an allowed status", async () => {
    const { deps, bookingId } = await flaggedReturningBooking();
    await setPayment(bookingId, {
      stripePaymentIntentId: "pi_test",
      stripeChargeId: "ch_test",
      capturedAt: new Date(),
    });

    expect(await adminCompleteBooking(deps, bookingId, ["handed_over"])).toEqual({ ok: false, code: "wrong_status" });
  });

  it("completes, clears the flag and attempts the lender payout", async () => {
    const { deps, paymentProvider, bookingId } = await flaggedReturningBooking();
    await setPayment(bookingId, {
      stripePaymentIntentId: "pi_test",
      stripeChargeId: "ch_test",
      capturedAt: new Date(),
    });

    const result = await adminCompleteBooking(deps, bookingId, FROM);

    expect(result.ok).toBe(true);
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("completed");
    expect(row.completedAt).not.toBeNull();
    expect(row.needsAttentionAt).toBeNull();
    expect(row.needsAttentionReason).toBeNull();
    expect(row.problemMessage).toBeNull();
    expect(paymentProvider.transfers).toHaveLength(1);
    expect((await paymentRow(bookingId)).stripeTransferId).not.toBeNull();
  });
});

describe("clearNeedsAttention", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("clears the three flag columns and leaves the status alone", async () => {
    const { deps, seedBooking } = await setup();
    const bookingId = await seedBooking("active");
    await testDb
      .update(bookings)
      .set({ needsAttentionAt: new Date(), needsAttentionReason: "reported_by_lender", problemMessage: "late" })
      .where(eq(bookings.id, bookingId));

    await clearNeedsAttention(deps, bookingId);

    const row = await bookingRow(bookingId);
    expect(row.status).toBe("active");
    expect(row.needsAttentionAt).toBeNull();
    expect(row.needsAttentionReason).toBeNull();
    expect(row.problemMessage).toBeNull();
  });
});

afterAll(async () => {
  await closeTestDb();
});
