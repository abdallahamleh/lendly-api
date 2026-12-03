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
import { createPaidBooking, paymentRow, setPacket } from "../test-helpers/bookings.js";
import { bookings } from "../db/schema.js";
import { FakePaymentProvider } from "../payments/fake-payment-provider.js";
import { FakePacketProvider } from "../packeta/fake-packet-provider.js";
import type { Mailer } from "../mail/mailer.js";
import { cancelPaidParcelBooking } from "./parcel.js";
import type { ParcelDeps } from "./rental-fee.js";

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

// A paid box_fitting booking, no drop-off packet yet — packets are only ever
// created by the sweep, so tests that want one create it directly
// against the FakePacketProvider and stamp the id onto the row.
async function setupPaidParcelBooking() {
  const paymentProvider = new FakePaymentProvider();
  const packetProvider = new FakePacketProvider();
  const mailer = new FakeMailer();
  const app = createApp({ db: testDb, paymentProvider, packetProvider, mailer });
  const lenderCookie = await registerAsLender(app);
  const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
  const itemId = createRes.body.item.id as string;
  const clientCookie = await registerAsClient(app);
  const { bookingId } = await createPaidBooking(app, itemId, clientCookie, lenderCookie, paymentProvider);
  const deps: ParcelDeps = { db: testDb, provider: paymentProvider, mailer, packetProvider };
  return { app, paymentProvider, packetProvider, mailer, deps, bookingId, itemId, lenderCookie, clientCookie };
}

async function attachDropoffPacket(packetProvider: FakePacketProvider, bookingId: string) {
  const { packetId } = await packetProvider.createPacket({
    bookingId,
    leg: "dropoff",
    recipientName: "Test Client",
    recipientEmail: "client@example.com",
    addressId: TEST_CUSTOMER_PICKUP_POINT_ID,
    weight: 5,
    valueCzk: 450,
  });
  await setPacket(bookingId, "dropoff", { packetId });
  return packetId;
}

// Unit-level tests for the Packeta arbiter itself, called
// directly rather than through the HTTP layer — src/bookings/router.spec.ts
// covers the same outcomes end-to-end through POST /bookings/:id/cancel.
describe("cancelPaidParcelBooking (the Packeta arbiter)", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it("cancels and releases the hold when there is no drop-off packet yet (cancel before drop-off)", async () => {
    const { deps, paymentProvider, bookingId } = await setupPaidParcelBooking();

    const result = await cancelPaidParcelBooking(deps, bookingId, "cancelled_by_customer");

    expect(result).toBe("cancelled");
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("cancelled");
    expect(row.closeReason).toBe("cancelled_by_customer");
    expect(row.closedAt).not.toBeNull();
    expect(paymentProvider.canceledIntents.has((await paymentRow(bookingId)).stripePaymentIntentId!)).toBe(true);
  });

  it("cancels the drop-off packet at Packeta first, then releases the hold, when the packet exists but hasn't shipped", async () => {
    const { deps, paymentProvider, packetProvider, bookingId } = await setupPaidParcelBooking();
    await attachDropoffPacket(packetProvider, bookingId);

    const result = await cancelPaidParcelBooking(deps, bookingId, "cancelled_by_lender");

    expect(result).toBe("cancelled");
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("cancelled");
    expect(row.closeReason).toBe("cancelled_by_lender");
    expect(paymentProvider.canceledIntents.has((await paymentRow(bookingId)).stripePaymentIntentId!)).toBe(true);
  });

  it("returns already_shipped and touches nothing when the packet is already in Packeta's network (status 2)", async () => {
    const { deps, paymentProvider, packetProvider, bookingId } = await setupPaidParcelBooking();
    const packetId = await attachDropoffPacket(packetProvider, bookingId);
    packetProvider.setStatus(packetId, 2);

    const result = await cancelPaidParcelBooking(deps, bookingId, "cancelled_by_customer");

    expect(result).toBe("already_shipped");
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("paid");
    expect(row.closeReason).toBeNull();
    expect(row.closedAt).toBeNull();
    expect(paymentProvider.canceledIntents.size).toBe(0);
  });

  it("returns unavailable and touches nothing when Packeta can't be reached", async () => {
    const { deps, paymentProvider, packetProvider, bookingId } = await setupPaidParcelBooking();
    await attachDropoffPacket(packetProvider, bookingId);
    packetProvider.failNext("cancelPacket");
    const statusSpy = vi.spyOn(packetProvider, "getPacketStatus");

    const result = await cancelPaidParcelBooking(deps, bookingId, "cancelled_by_customer");

    expect(result).toBe("unavailable");
    expect(statusSpy).not.toHaveBeenCalled();
    const row = await bookingRow(bookingId);
    expect(row.status).toBe("paid");
    expect(row.closeReason).toBeNull();
    expect(paymentProvider.canceledIntents.size).toBe(0);
  });

  it("closes with handover_expired when the 48h deadline hits and no drop-off packet was ever created", async () => {
    const { deps, bookingId } = await setupPaidParcelBooking();

    const result = await cancelPaidParcelBooking(deps, bookingId, "handover_expired");

    expect(result).toBe("cancelled");
    expect((await bookingRow(bookingId)).closeReason).toBe("handover_expired");
  });

  it("keeps handover_expired as the close reason when a packet exists and Packeta cancels it", async () => {
    const { deps, packetProvider, bookingId } = await setupPaidParcelBooking();
    await attachDropoffPacket(packetProvider, bookingId);

    const result = await cancelPaidParcelBooking(deps, bookingId, "handover_expired");

    expect(result).toBe("cancelled");
    const row = await bookingRow(bookingId);
    expect(row.closeReason).toBe("handover_expired");
  });

  // "no longer paid because someone else's cancel already
  // won" is not the same thing as "already shipped" — conflating them would
  // tell whoever loses this race that the lender already shipped the item,
  // which isn't what happened.
  it("returns no_longer_paid (not already_shipped) without calling Packeta when the booking is no longer paid", async () => {
    const { deps, packetProvider, bookingId } = await setupPaidParcelBooking();
    // No packet attached, but if the booking isn't `paid` any more the
    // arbiter must short-circuit before ever asking Packeta anything.
    packetProvider.failNext("cancelPacket");
    await testDb
      .update(bookings)
      .set({ status: "cancelled", closeReason: "cancelled_by_customer", closedAt: new Date() })
      .where(eq(bookings.id, bookingId));

    const result = await cancelPaidParcelBooking(deps, bookingId, "cancelled_by_lender");

    expect(result).toBe("no_longer_paid");
    const row = await bookingRow(bookingId);
    expect(row.closeReason).toBe("cancelled_by_customer"); // untouched
  });

  it("maps a refused double-cancel to already_shipped and leaves the booking paid (sweep step 4 closes it on 11)", async () => {
    const { deps, paymentProvider, packetProvider, bookingId } = await setupPaidParcelBooking();
    const packetId = await attachDropoffPacket(packetProvider, bookingId);
    await packetProvider.cancelPacket(packetId); // cancelled at Packeta, not seen by us yet

    const result = await cancelPaidParcelBooking(deps, bookingId, "cancelled_by_customer");

    expect(result).toBe("already_shipped");
    expect((await bookingRow(bookingId)).status).toBe("paid");
    expect(paymentProvider.canceledIntents.size).toBe(0);
  });
});
