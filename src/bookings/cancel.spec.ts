import { describe, it, expect, beforeEach, afterAll } from "vitest";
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
import { requestBooking, acceptBooking, createPaidBooking, paymentRow, setPacket } from "../test-helpers/bookings.js";
import { bookings } from "../db/schema.js";
import { FakePaymentProvider } from "../payments/fake-payment-provider.js";
import { FakePacketProvider } from "../packeta/fake-packet-provider.js";
import type { Mailer } from "../mail/mailer.js";
import { cancelBooking } from "./cancel.js";
import { CANCELLABLE_STATUSES } from "./statuses.js";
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

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

// A lender, a client and one item of the given handover method. In person is
// "oversized_hazmat"; box_fitting items go through Packeta.
async function setup(handoverMethod: "box_fitting" | "oversized_hazmat") {
  const paymentProvider = new FakePaymentProvider();
  paymentProvider.autoAuthorize = false;
  const packetProvider = new FakePacketProvider();
  const mailer = new FakeMailer();
  const app = createApp({ db: testDb, paymentProvider, packetProvider, mailer });
  const lenderCookie = await registerAsLender(app);
  const createRes = await request(app)
    .post("/api/v1/items")
    .set("Cookie", lenderCookie)
    .send({ ...validItemBody, handoverMethod });
  const itemId = createRes.body.item.id as string;
  const clientCookie = await registerAsClient(app);
  const deps: ParcelDeps = { db: testDb, provider: paymentProvider, mailer, packetProvider };
  return { app, paymentProvider, packetProvider, deps, itemId, lenderCookie, clientCookie };
}

async function awaitingPaymentBooking(ctx: Awaited<ReturnType<typeof setup>>, opts: { startCheckout?: boolean } = {}) {
  const requested = await requestBooking(ctx.app, ctx.itemId, ctx.clientCookie);
  const bookingId = requested.body.booking.id as string;
  await acceptBooking(ctx.app, bookingId, ctx.lenderCookie);
  if (opts.startCheckout) {
    await request(ctx.app).post(`/api/v1/bookings/${bookingId}/checkout`).set("Cookie", ctx.clientCookie);
  }
  return bookingId;
}

async function paidParcelBooking(ctx: Awaited<ReturnType<typeof setup>>) {
  const { bookingId } = await createPaidBooking(
    ctx.app,
    ctx.itemId,
    ctx.clientCookie,
    ctx.lenderCookie,
    ctx.paymentProvider,
  );
  return bookingId;
}

// A drop-off packet at the fake Packeta, stamped onto the booking.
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

describe("cancelBooking", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  describe("in person (plain CAS)", () => {
    it("cancels an awaiting_payment booking and expires its open Checkout session", async () => {
      const ctx = await setup("oversized_hazmat");
      const bookingId = await awaitingPaymentBooking(ctx, { startCheckout: true });
      const sessionId = (await paymentRow(bookingId)).stripeCheckoutSessionId!;

      const result = await cancelBooking(ctx.deps, await bookingRow(bookingId), "cancelled_by_customer", {
        from: CANCELLABLE_STATUSES,
      });
      await flush();

      expect(result.ok).toBe(true);
      const row = await bookingRow(bookingId);
      expect(row.status).toBe("cancelled");
      expect(row.closeReason).toBe("cancelled_by_customer");
      expect(ctx.paymentProvider.sessionStatus(sessionId)).toBe("expired");
    });

    it("answers changed when the booking is no longer in one of the allowed statuses", async () => {
      const ctx = await setup("oversized_hazmat");
      const bookingId = await awaitingPaymentBooking(ctx);

      const result = await cancelBooking(ctx.deps, await bookingRow(bookingId), "cancelled_by_customer", {
        from: ["pending"],
      });

      expect(result).toEqual({ ok: false, code: "changed" });
      expect((await bookingRow(bookingId)).status).toBe("awaiting_payment");
    });

    it("clears the needs-attention flag when asked to (admin cancel)", async () => {
      const ctx = await setup("oversized_hazmat");
      const bookingId = await awaitingPaymentBooking(ctx);
      await testDb
        .update(bookings)
        .set({ needsAttentionAt: new Date(), needsAttentionReason: "payment_failed", problemMessage: "x" })
        .where(eq(bookings.id, bookingId));

      const result = await cancelBooking(ctx.deps, await bookingRow(bookingId), "cancelled_by_lendly", {
        from: ["awaiting_payment"],
        clearNeedsAttention: true,
      });

      expect(result.ok).toBe(true);
      const row = await bookingRow(bookingId);
      expect(row.status).toBe("cancelled");
      expect(row.needsAttentionAt).toBeNull();
      expect(row.needsAttentionReason).toBeNull();
      expect(row.problemMessage).toBeNull();
    });
  });

  describe("paid parcel booking (through the Packeta arbiter)", () => {
    it("cancels the packet and the booking when Packeta agrees", async () => {
      const ctx = await setup("box_fitting");
      const bookingId = await paidParcelBooking(ctx);
      const packetId = await attachDropoffPacket(ctx.packetProvider, bookingId);

      const result = await cancelBooking(ctx.deps, await bookingRow(bookingId), "cancelled_by_lender", {
        from: CANCELLABLE_STATUSES,
      });

      expect(result.ok).toBe(true);
      expect((await bookingRow(bookingId)).status).toBe("cancelled");
      expect(ctx.packetProvider.packets.get(packetId)!.status).toBe(11);
    });

    it("answers already_shipped and keeps the booking paid when Packeta refuses", async () => {
      const ctx = await setup("box_fitting");
      const bookingId = await paidParcelBooking(ctx);
      const packetId = await attachDropoffPacket(ctx.packetProvider, bookingId);
      ctx.packetProvider.setStatus(packetId, 2);

      const result = await cancelBooking(ctx.deps, await bookingRow(bookingId), "cancelled_by_customer", {
        from: CANCELLABLE_STATUSES,
      });

      expect(result).toEqual({ ok: false, code: "already_shipped" });
      expect((await bookingRow(bookingId)).status).toBe("paid");
    });

    it("answers unavailable and keeps the booking paid when Packeta is down", async () => {
      const ctx = await setup("box_fitting");
      const bookingId = await paidParcelBooking(ctx);
      await attachDropoffPacket(ctx.packetProvider, bookingId);
      ctx.packetProvider.failNext("cancelPacket");

      const result = await cancelBooking(ctx.deps, await bookingRow(bookingId), "cancelled_by_customer", {
        from: CANCELLABLE_STATUSES,
      });

      expect(result).toEqual({ ok: false, code: "unavailable" });
      expect((await bookingRow(bookingId)).status).toBe("paid");
    });

    it("answers no_longer_paid when the booking left paid since the caller's read", async () => {
      const ctx = await setup("box_fitting");
      const bookingId = await paidParcelBooking(ctx);
      const staleBooking = await bookingRow(bookingId);
      await testDb.update(bookings).set({ status: "cancelled" }).where(eq(bookings.id, bookingId));

      const result = await cancelBooking(ctx.deps, staleBooking, "cancelled_by_customer", {
        from: CANCELLABLE_STATUSES,
      });

      expect(result).toEqual({ ok: false, code: "no_longer_paid" });
    });

    it("never closes a parcel booking that turned paid since the read by a plain CAS", async () => {
      const ctx = await setup("box_fitting");
      const bookingId = await paidParcelBooking(ctx);
      const staleBooking = { ...(await bookingRow(bookingId)), status: "awaiting_payment" as const };

      const result = await cancelBooking(ctx.deps, staleBooking, "cancelled_by_customer", {
        from: CANCELLABLE_STATUSES,
      });

      expect(result).toEqual({ ok: false, code: "changed" });
      expect((await bookingRow(bookingId)).status).toBe("paid");
    });
  });
});

afterAll(async () => {
  await closeTestDb();
});
