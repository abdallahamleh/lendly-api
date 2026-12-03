import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import request from "supertest";
import { and, eq, lt } from "drizzle-orm";

// Admin alerts (needsAttention) are only sent when ADMIN_ALERT_EMAIL is set;
// set it for this file so they show up on the FakeMailer.
vi.mock("../env.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../env.js")>();
  return { env: { ...actual.env, ADMIN_ALERT_EMAIL: "admin@example.com" } };
});

import { createApp } from "../app.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { registerAsLender, registerAsClient, validItemBody } from "../test-helpers/items.js";
import {
  requestBooking,
  acceptBooking,
  createPaidBooking,
  completeHandover,
  packetRow,
  paymentRow,
  setPacket,
  setPayment,
} from "../test-helpers/bookings.js";
import { bookings, stripeEvents, tokens, users } from "../db/schema.js";
import { clearNeedsAttention } from "../bookings/transitions.js";
import { FakePaymentProvider } from "../payments/fake-payment-provider.js";
import { FakePacketProvider } from "../packeta/fake-packet-provider.js";
import {
  PACKET_STATUS_IN_NETWORK,
  PACKET_STATUS_DELIVERED,
  PACKET_STATUS_RETURNED,
  PACKET_STATUS_CANCELLED,
  PACKET_STATUS_REJECTED,
  PACKET_STATUS_UNKNOWN,
  type PacketProvider,
  type PacketStatusState,
} from "../packeta/packet-provider.js";
import { runSweep, startSweeper, each } from "./sweeper.js";
import type { ParcelDeps } from "../bookings/rental-fee.js";
import { RECONCILE_GRACE_MS } from "../bookings/statuses.js";
import type { Mailer } from "../mail/mailer.js";

const PACKET_STATUS_READY_FOR_PICKUP = 5;
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const ADMIN = "admin@example.com";
// Just past the reconcile steps' grace window.
const PAST_GRACE_MS = RECONCILE_GRACE_MS + 60_000;

class FakeMailer implements Mailer {
  sent: { to: string; subject: string; html: string }[] = [];

  async sendEmail(to: string, subject: string, html: string): Promise<void> {
    this.sent.push({ to, subject, html });
  }

  to(email: string) {
    return this.sent.filter((m) => m.to === email);
  }
}

type App = ReturnType<typeof createApp>;
type Method = "box_fitting" | "oversized_hazmat";

let counter = 0;
function uniqueEmail(role: "lender" | "client"): string {
  counter += 1;
  return `sweeper-${role}-${counter}@example.com`;
}

async function bookingRow(bookingId: string) {
  const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
  return row!;
}

async function setBooking(bookingId: string, values: Partial<typeof bookings.$inferInsert>) {
  await testDb.update(bookings).set(values).where(eq(bookings.id, bookingId));
}

// A fresh lender + item + customer per scenario, so every booking is on its
// own item and email/provider counts are easy to reason about.
async function setupParties(app: App, method: Method = "box_fitting") {
  const lenderEmail = uniqueEmail("lender");
  const lenderCookie = await registerAsLender(app, lenderEmail);
  const itemRes = await request(app)
    .post("/api/v1/items")
    .set("Cookie", lenderCookie)
    .send({ ...validItemBody, handoverMethod: method });
  expect(itemRes.status).toBe(201);
  const customerEmail = uniqueEmail("client");
  const customerCookie = await registerAsClient(app, customerEmail);
  return { lenderEmail, lenderCookie, customerEmail, customerCookie, itemId: itemRes.body.item.id as string };
}

// Wraps the fake so getPacketStatus reports a chosen Packeta status time /
// storage deadline (the fake itself always reports at: null).
function withStatusMeta(inner: FakePacketProvider, meta: Omit<PacketStatusState, "status">): PacketProvider {
  return {
    createPacket: (input) => inner.createPacket(input),
    getPacketStatus: async (packetId) => ({ ...(await inner.getPacketStatus(packetId)), ...meta }),
    getLabelPdf: (packetId) => inner.getLabelPdf(packetId),
    cancelPacket: (packetId) => inner.cancelPacket(packetId),
  };
}

describe("each()", () => {
  // Unit tests for the isolation helper itself, independent of any call
  // site's own internal try/catch.
  it("does not propagate a row's synchronous throw out of the loop", async () => {
    const seen: number[] = [];
    await expect(
      each([1, 2, 3], async (row) => {
        seen.push(row);
        if (row === 1) throw new Error("boom");
      }),
    ).resolves.toBeUndefined();
    expect(seen).toEqual([1, 2, 3]);
  });

  it("continues processing later rows after an earlier row's function rejects", async () => {
    const processed: number[] = [];
    await each([1, 2, 3], async (row) => {
      if (row === 2) throw new Error("row 2 failed");
      processed.push(row);
    });
    expect(processed).toEqual([1, 3]);
  });
});

describe("runSweep", () => {
  let paymentProvider: FakePaymentProvider;
  let packetProvider: FakePacketProvider;
  let mailer: FakeMailer;
  let app: App;
  let deps: ParcelDeps;

  beforeEach(async () => {
    await truncateAllTables();
    paymentProvider = new FakePaymentProvider();
    packetProvider = new FakePacketProvider();
    mailer = new FakeMailer();
    app = createApp({ db: testDb, paymentProvider, mailer, packetProvider });
    deps = { db: testDb, provider: paymentProvider, mailer, packetProvider };
  });

  async function paidBooking(method: Method = "box_fitting", days = 3) {
    const parties = await setupParties(app, method);
    const { bookingId } = await createPaidBooking(
      app,
      parties.itemId,
      parties.customerCookie,
      parties.lenderCookie,
      paymentProvider,
      days,
    );
    expect((await bookingRow(bookingId)).status).toBe("paid");
    mailer.sent = [];
    return { ...parties, bookingId };
  }

  // Paid parcel booking -> sweep creates the drop-off packet -> packet at 7
  // -> sweep activates it (and, same tick, creates the return packet).
  async function activeParcelBooking(days = 3) {
    const b = await paidBooking("box_fitting", days);
    await runSweep(deps);
    const packetId = (await packetRow(b.bookingId, "dropoff")).packetId!;
    packetProvider.setStatus(packetId, PACKET_STATUS_DELIVERED);
    await runSweep(deps);
    const row = await bookingRow(b.bookingId);
    expect(row.status).toBe("active");
    mailer.sent = [];
    return { ...b, dropoffPacketId: packetId, returnPacketId: (await packetRow(b.bookingId, "return")).packetId };
  }

  async function activeInPersonBooking(days = 3) {
    const b = await paidBooking("oversized_hazmat", days);
    await completeHandover(app, b.bookingId, b.lenderCookie, b.customerCookie);
    mailer.sent = [];
    return b;
  }

  describe("step 1: decision timeout", () => {
    it("rejects a pending request older than 24h (decision_expired) and emails both parties; leaves a 23h-old one", async () => {
      const oldP = await setupParties(app);
      const old = await requestBooking(app, oldP.itemId, oldP.customerCookie);
      const youngP = await setupParties(app);
      const young = await requestBooking(app, youngP.itemId, youngP.customerCookie);
      await setBooking(old.body.booking.id, { createdAt: new Date(Date.now() - 25 * HOUR) });
      await setBooking(young.body.booking.id, { createdAt: new Date(Date.now() - 23 * HOUR) });
      mailer.sent = [];

      await runSweep(deps);

      const oldRow = await bookingRow(old.body.booking.id);
      expect(oldRow.status).toBe("rejected");
      expect(oldRow.closeReason).toBe("decision_expired");
      expect((await bookingRow(young.body.booking.id)).status).toBe("pending");
      expect(mailer.to(oldP.customerEmail)).toHaveLength(1);
      expect(mailer.to(oldP.lenderEmail)).toHaveLength(1);
    });
  });

  describe("step 2: payment timeout", () => {
    async function acceptedBooking() {
      const p = await setupParties(app);
      const req = await requestBooking(app, p.itemId, p.customerCookie);
      const bookingId = req.body.booking.id as string;
      expect((await acceptBooking(app, bookingId, p.lenderCookie)).status).toBe(200);
      mailer.sent = [];
      return { ...p, bookingId };
    }

    it("cancels an awaiting_payment booking accepted more than 24h ago (payment_expired), emails both; leaves a 23h one", async () => {
      paymentProvider.autoAuthorize = false;
      const old = await acceptedBooking();
      const young = await acceptedBooking();
      await setBooking(old.bookingId, { acceptedAt: new Date(Date.now() - 25 * HOUR) });
      await setBooking(young.bookingId, { acceptedAt: new Date(Date.now() - 23 * HOUR) });

      await runSweep(deps);

      const row = await bookingRow(old.bookingId);
      expect(row.status).toBe("cancelled");
      expect(row.closeReason).toBe("payment_expired");
      expect((await bookingRow(young.bookingId)).status).toBe("awaiting_payment");
      expect(mailer.to(old.customerEmail)).toHaveLength(1);
      expect(mailer.to(old.lenderEmail)).toHaveLength(1);
    });

    it("applies a checkout that was actually completed instead of cancelling (asks Stripe first)", async () => {
      paymentProvider.autoAuthorize = false;
      const b = await acceptedBooking();
      const checkout = await request(app)
        .post(`/api/v1/bookings/${b.bookingId}/checkout`)
        .set("Cookie", b.customerCookie);
      expect(checkout.status).toBe(200);
      paymentProvider.completeSession((await paymentRow(b.bookingId)).stripeCheckoutSessionId!);
      await setBooking(b.bookingId, { acceptedAt: new Date(Date.now() - 25 * HOUR) });

      await runSweep(deps);

      expect((await bookingRow(b.bookingId)).status).toBe("paid");
    });
  });

  describe("step 3: drop-off packet creation", () => {
    it("creates the drop-off packet for a paid parcel booking and stores the barcode", async () => {
      const b = await paidBooking();
      await runSweep(deps);
      const row = await bookingRow(b.bookingId);
      const packet = await packetRow(b.bookingId, "dropoff");
      expect(packet.packetId).toMatch(/^packet_fake_/);
      expect(packet.barcode).toBe(`Z${packet.packetId}`);
      expect(row.status).toBe("paid");
    });

    it("records packetError on a createPacket failure and retries on the next tick", async () => {
      const b = await paidBooking();
      packetProvider.failNext("createPacket");
      await runSweep(deps);
      let packet = await packetRow(b.bookingId, "dropoff");
      expect(packet.packetId).toBeNull();
      expect(packet.error).toContain("fake createPacket failure");

      await runSweep(deps);
      packet = await packetRow(b.bookingId, "dropoff");
      expect(packet.packetId).not.toBeNull();
      expect(packet.error).toBeNull();
    });

    it("never creates a packet for an in-person booking", async () => {
      const b = await paidBooking("oversized_hazmat");
      await runSweep(deps);
      expect((await packetRow(b.bookingId, "dropoff")).packetId).toBeNull();
      expect(packetProvider.packets.size).toBe(0);
    });

    // the booking leaves `paid` while Packeta is creating the packet.
    it("only logs an orphan packet when the stamp CAS misses because the booking left paid (no cancel call)", async () => {
      const b = await paidBooking();
      const cancelSpy = vi.spyOn(packetProvider, "cancelPacket");
      const racing: PacketProvider = {
        createPacket: async (input) => {
          const created = await packetProvider.createPacket(input);
          await setBooking(b.bookingId, { status: "cancelled", closeReason: "cancelled_by_customer" });
          return created;
        },
        getPacketStatus: (id) => packetProvider.getPacketStatus(id),
        getLabelPdf: (id) => packetProvider.getLabelPdf(id),
        cancelPacket: (id) => packetProvider.cancelPacket(id),
      };
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      await runSweep({ ...deps, packetProvider: racing });

      const row = await bookingRow(b.bookingId);
      expect(row.status).toBe("cancelled");
      expect((await packetRow(b.bookingId, "dropoff")).packetId).toBeNull();
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("orphan drop-off packet"))).toBe(true);
      warnSpy.mockRestore();
    });
  });

  describe("step 4: drop-off polling", () => {
    async function paidWithPacket(method: Method = "box_fitting", days = 3) {
      const b = await paidBooking(method, days);
      await runSweep(deps);
      const packetId = (await packetRow(b.bookingId, "dropoff")).packetId!;
      mailer.sent = [];
      return { ...b, packetId };
    }

    it("leaves a packet at status 1 alone", async () => {
      const b = await paidWithPacket();
      await runSweep(deps);
      const row = await bookingRow(b.bookingId);
      const payment = await paymentRow(b.bookingId);
      expect(row.status).toBe("paid");
      expect((await packetRow(b.bookingId, "dropoff")).status).toBe(1);
      expect(payment.capturedAt).toBeNull();
    });

    it("paid + in network -> handed_over, captured, handedOverAt = Packeta status time", async () => {
      const b = await paidWithPacket();
      packetProvider.setStatus(b.packetId, PACKET_STATUS_IN_NETWORK);
      const at = new Date(Date.now() - 2 * HOUR);
      await runSweep({ ...deps, packetProvider: withStatusMeta(packetProvider, { at }) });

      const row = await bookingRow(b.bookingId);
      const payment = await paymentRow(b.bookingId);
      expect(row.status).toBe("handed_over");
      expect(row.handedOverAt!.getTime()).toBe(at.getTime());
      expect(payment.capturedAt).not.toBeNull();
      expect(paymentProvider.capturedIntents.has(payment.stripePaymentIntentId!)).toBe(true);
    });

    // Status jump.
    it("paid seen at 7 in the first poll -> captured AND active in one tick, dueAt = Packeta pickup time + N x 24h", async () => {
      const b = await paidWithPacket("box_fitting", 4);
      packetProvider.setStatus(b.packetId, PACKET_STATUS_DELIVERED);
      const at = new Date(Date.now() - 30 * 60_000);
      await runSweep({ ...deps, packetProvider: withStatusMeta(packetProvider, { at }) });

      const row = await bookingRow(b.bookingId);
      const payment = await paymentRow(b.bookingId);
      expect(row.status).toBe("active");
      expect(payment.capturedAt).not.toBeNull();
      expect(row.pickedUpAt!.getTime()).toBe(at.getTime());
      expect(row.dueAt!.getTime()).toBe(at.getTime() + 4 * DAY);
      expect(mailer.to(b.customerEmail).length).toBeGreaterThanOrEqual(1);
      expect(mailer.to(b.lenderEmail).length).toBeGreaterThanOrEqual(1);
    });

    it("dueAt is exactly N x 24h after pickup across the Europe/Prague DST change (2026-10-25)", async () => {
      const b = await paidWithPacket("box_fitting", 4);
      packetProvider.setStatus(b.packetId, PACKET_STATUS_DELIVERED);
      const at = new Date("2026-10-23T10:00:00Z");
      await runSweep({ ...deps, packetProvider: withStatusMeta(packetProvider, { at }) });

      const row = await bookingRow(b.bookingId);
      expect(row.status).toBe("active");
      expect(row.dueAt!.toISOString()).toBe("2026-10-27T10:00:00.000Z");
      expect(row.dueAt!.getTime() - at.getTime()).toBe(96 * HOUR);
    });

    // Status jump.
    it("paid first seen at 5 (already in the customer's Z-BOX) -> captured and handed_over", async () => {
      const b = await paidWithPacket();
      packetProvider.setStatus(b.packetId, PACKET_STATUS_READY_FOR_PICKUP);
      await runSweep(deps);

      const row = await bookingRow(b.bookingId);
      const payment = await paymentRow(b.bookingId);
      expect(row.status).toBe("handed_over");
      expect(row.handedOverAt).not.toBeNull();
      expect(payment.capturedAt).not.toBeNull();
      expect(paymentProvider.capturedIntents.has(payment.stripePaymentIntentId!)).toBe(true);
    });

    // Status jump.
    it("paid seen at 10 -> captured, then flagged not_collected_or_refused, admin alerted", async () => {
      const b = await paidWithPacket();
      packetProvider.setStatus(b.packetId, PACKET_STATUS_RETURNED);
      await runSweep(deps);

      const row = await bookingRow(b.bookingId);
      const payment = await paymentRow(b.bookingId);
      expect(row.status).toBe("handed_over");
      expect(payment.capturedAt).not.toBeNull();
      expect(row.needsAttentionAt).not.toBeNull();
      expect(row.needsAttentionReason).toBe("not_collected_or_refused");
      expect(mailer.to(ADMIN)).toHaveLength(1);
    });

    it("handed_over + 17 -> flagged; a second sweep neither re-flags nor re-emails", async () => {
      const b = await paidWithPacket();
      packetProvider.setStatus(b.packetId, PACKET_STATUS_IN_NETWORK);
      await runSweep(deps);
      packetProvider.setStatus(b.packetId, PACKET_STATUS_REJECTED);
      await runSweep(deps);
      await runSweep(deps);

      const row = await bookingRow(b.bookingId);
      expect(row.status).toBe("handed_over");
      expect(row.needsAttentionReason).toBe("not_collected_or_refused");
      expect(mailer.to(ADMIN)).toHaveLength(1);
    });

    it("paid + 11 -> cancelled (packet_cancelled_externally), hold released, both emailed", async () => {
      const b = await paidWithPacket();
      packetProvider.setStatus(b.packetId, PACKET_STATUS_CANCELLED);
      await runSweep(deps);

      const row = await bookingRow(b.bookingId);
      const payment = await paymentRow(b.bookingId);
      expect(row.status).toBe("cancelled");
      expect(row.closeReason).toBe("packet_cancelled_externally");
      expect(payment.releasedAt).not.toBeNull();
      expect(paymentProvider.canceledIntents.has(payment.stripePaymentIntentId!)).toBe(true);
      expect(mailer.to(b.customerEmail)).toHaveLength(1);
      expect(mailer.to(b.lenderEmail)).toHaveLength(1);
    });

    it("a getPacketStatus failure records packetError for that booking and does not stop the others", async () => {
      const a = await paidWithPacket();
      const c = await paidWithPacket();
      packetProvider.setStatus(a.packetId, PACKET_STATUS_IN_NETWORK);
      packetProvider.setStatus(c.packetId, PACKET_STATUS_IN_NETWORK);
      packetProvider.failNext("getPacketStatus");
      await runSweep(deps);

      const rows = [await bookingRow(a.bookingId), await bookingRow(c.bookingId)];
      expect(rows.filter((r) => r.status === "handed_over")).toHaveLength(1);
      expect(
        (await Promise.all([packetRow(a.bookingId, "dropoff"), packetRow(c.bookingId, "dropoff")])).filter((p) =>
          p.error?.includes("fake getPacketStatus failure"),
        ),
      ).toHaveLength(1);

      await runSweep(deps);
      for (const id of [a.bookingId, c.bookingId]) {
        const row = await bookingRow(id);
        expect(row.status).toBe("handed_over");
        expect((await packetRow(id, "dropoff")).error).toBeNull();
      }
    });

    it("skips a flagged booking entirely", async () => {
      const b = await paidWithPacket();
      packetProvider.setStatus(b.packetId, PACKET_STATUS_IN_NETWORK);
      await runSweep(deps);
      await setBooking(b.bookingId, { needsAttentionAt: new Date(), needsAttentionReason: "test" });
      packetProvider.setStatus(b.packetId, PACKET_STATUS_DELIVERED);
      await runSweep(deps);
      expect((await bookingRow(b.bookingId)).status).toBe("handed_over");
    });
  });

  describe("step 5: handover deadlines and the authorization invariant", () => {
    const IN_PERSON_WINDOW = 5 * DAY;
    const pastInvariant = () => new Date(Date.now() - IN_PERSON_WINDOW - 60_000);

    // Step 4 sees a stale status (1) for the first poll only, so step 5
    // meets the booking still `paid`; later calls go to the real fake.
    function staleFirstPoll(): PacketProvider {
      let calls = 0;
      return {
        createPacket: (input) => packetProvider.createPacket(input),
        getPacketStatus: async (id) => {
          calls += 1;
          if (calls === 1) return { status: 1, at: null };
          return packetProvider.getPacketStatus(id);
        },
        getLabelPdf: (id) => packetProvider.getLabelPdf(id),
        cancelPacket: (id) => packetProvider.cancelPacket(id),
      };
    }

    it("no capture when the deadline cancel is refused because a user's cancel already cancelled the packet (status 11)", async () => {
      const b = await paidBooking();
      await runSweep(deps); // creates the drop-off packet
      const packetId = (await packetRow(b.bookingId, "dropoff")).packetId!;
      await packetProvider.cancelPacket(packetId); // the user's cancel won at Packeta; its closeBooking hasn't landed yet
      await setBooking(b.bookingId, { paidAt: new Date(Date.now() - 49 * HOUR) });

      await runSweep({ ...deps, packetProvider: staleFirstPoll() });

      const row = await bookingRow(b.bookingId);
      const payment = await paymentRow(b.bookingId);
      expect(row.status).toBe("paid");
      expect(payment.capturedAt).toBeNull();
      expect(paymentProvider.capturedIntents.size).toBe(0);

      await runSweep(deps); // step 4 now sees 11 and closes it
      const closed = await bookingRow(b.bookingId);
      expect(closed.status).toBe("cancelled");
      expect(closed.closeReason).toBe("packet_cancelled_externally");
    });

    it("a refused deadline cancel (already dropped off) leaves it paid; step 4 captures it next tick", async () => {
      const b = await paidBooking();
      await runSweep(deps);
      const packetId = (await packetRow(b.bookingId, "dropoff")).packetId!;
      packetProvider.setStatus(packetId, PACKET_STATUS_IN_NETWORK); // genuinely dropped off: the cancel is refused
      await setBooking(b.bookingId, { paidAt: new Date(Date.now() - 49 * HOUR) });

      await runSweep({ ...deps, packetProvider: staleFirstPoll() });

      expect((await bookingRow(b.bookingId)).status).toBe("paid");
      expect(paymentProvider.capturedIntents.size).toBe(0);

      await runSweep(deps); // step 4 sees 2 and captures
      expect((await bookingRow(b.bookingId)).status).toBe("handed_over");
      expect(paymentProvider.capturedIntents.size).toBe(1);
    });

    it("still expires a pending request and a paid in-person booking that carry a stray needsAttention flag", async () => {
      const pending = await setupParties(app, "oversized_hazmat");
      const reqRes = await requestBooking(app, pending.itemId, pending.customerCookie);
      const pendingId = reqRes.body.booking.id as string;
      await setBooking(pendingId, {
        createdAt: new Date(Date.now() - 25 * HOUR),
        needsAttentionAt: new Date(),
        needsAttentionReason: "manual",
      });
      const paid = await paidBooking("oversized_hazmat");
      await setBooking(paid.bookingId, {
        paidAt: pastInvariant(),
        needsAttentionAt: new Date(),
        needsAttentionReason: "manual",
      });

      await runSweep(deps);

      expect((await bookingRow(pendingId)).status).toBe("rejected");
      const closed = await bookingRow(paid.bookingId);
      expect(closed.status).toBe("cancelled");
      expect(closed.closeReason).toBe("handover_expired");
    });

    it("still cancels an in-person booking with a pending tap after 5 days, releases the hold, clears the tap", async () => {
      const b = await paidBooking("oversized_hazmat");
      await request(app).post(`/api/v1/bookings/${b.bookingId}/handover`).set("Cookie", b.lenderCookie);
      await setBooking(b.bookingId, { paidAt: pastInvariant() });

      await runSweep(deps);

      const row = await bookingRow(b.bookingId);
      expect(row.status).toBe("cancelled");
      expect(row.closeReason).toBe("handover_expired");
      expect(row.handoverPendingBy).toBeNull();
      expect(row.handoverPendingAt).toBeNull();
      expect((await paymentRow(b.bookingId)).releasedAt).not.toBeNull();
    });

    it("invariant: one sweep leaves no paid row whose paidAt is older than 5 days (parcel with/without packet, in person)", async () => {
      const withPacket = await paidBooking();
      await runSweep(deps); // creates its packet (status 1)
      const noPacket = await paidBooking();
      const inPerson = await paidBooking("oversized_hazmat");
      for (const b of [withPacket, noPacket, inPerson]) await setBooking(b.bookingId, { paidAt: pastInvariant() });
      mailer.sent = [];

      await runSweep(deps);

      const stuck = await testDb
        .select()
        .from(bookings)
        .where(and(eq(bookings.status, "paid"), lt(bookings.paidAt, new Date(Date.now() - IN_PERSON_WINDOW))));
      expect(stuck).toHaveLength(0);

      const a = await bookingRow(withPacket.bookingId);
      expect(a.status).toBe("cancelled");
      expect(a.closeReason).toBe("handover_expired");
      expect(packetProvider.packets.get((await packetRow(withPacket.bookingId, "dropoff")).packetId!)!.status).toBe(
        PACKET_STATUS_CANCELLED,
      );
      const n = await bookingRow(noPacket.bookingId);
      expect(n.status).toBe("cancelled");
      expect(n.closeReason).toBe("handover_expired");
      expect((await packetRow(noPacket.bookingId, "dropoff")).packetId).toBeNull(); // step 3 does not create a label for an expired booking
      const p = await bookingRow(inPerson.bookingId);
      expect(p.status).toBe("cancelled");
      expect(p.closeReason).toBe("handover_expired");
      for (const b of [withPacket, noPacket, inPerson])
        expect((await paymentRow(b.bookingId)).releasedAt).not.toBeNull();
      for (const b of [withPacket, noPacket, inPerson]) {
        expect(mailer.to(b.customerEmail)).toHaveLength(1);
        expect(mailer.to(b.lenderEmail)).toHaveLength(1);
      }
    });

    it("leaves a parcel booking paid 47h ago and an in-person booking paid 4 days 23h ago", async () => {
      const parcel = await paidBooking();
      const inPerson = await paidBooking("oversized_hazmat");
      await setBooking(parcel.bookingId, { paidAt: new Date(Date.now() - 47 * HOUR) });
      await setBooking(inPerson.bookingId, { paidAt: new Date(Date.now() - (4 * 24 + 23) * HOUR) });
      await runSweep(deps);
      expect((await bookingRow(parcel.bookingId)).status).toBe("paid");
      expect((await bookingRow(inPerson.bookingId)).status).toBe("paid");
    });

    it("expires an in-person booking paid 5 days + 1 min ago (handover_expired)", async () => {
      const inPerson = await paidBooking("oversized_hazmat");
      await setBooking(inPerson.bookingId, { paidAt: new Date(Date.now() - IN_PERSON_WINDOW - 60_000) });
      await runSweep(deps);
      const row = await bookingRow(inPerson.bookingId);
      expect(row.status).toBe("cancelled");
      expect(row.closeReason).toBe("handover_expired");
    });

    it("the parcel deadline hits 48h, not 5 days", async () => {
      const parcel = await paidBooking();
      await runSweep(deps);
      await setBooking(parcel.bookingId, { paidAt: new Date(Date.now() - 49 * HOUR) });
      await runSweep(deps);
      expect((await bookingRow(parcel.bookingId)).status).toBe("cancelled");
    });

    // The packet reaches status 2 after the booking hit the deadline but
    // before cancelPacket runs.
    it("race: packet moves to 2 right before cancelPacket -> already_shipped -> never cancelled; handed_over and captured next tick", async () => {
      const b = await paidBooking();
      await runSweep(deps);
      const packetId = (await packetRow(b.bookingId, "dropoff")).packetId!;
      await setBooking(b.bookingId, { paidAt: pastInvariant() });
      const racing: PacketProvider = {
        createPacket: (input) => packetProvider.createPacket(input),
        getPacketStatus: (id) => packetProvider.getPacketStatus(id),
        getLabelPdf: (id) => packetProvider.getLabelPdf(id),
        cancelPacket: async (id) => {
          packetProvider.setStatus(id, PACKET_STATUS_IN_NETWORK); // the lender drops it off just now
          return packetProvider.cancelPacket(id);
        },
      };

      await runSweep({ ...deps, packetProvider: racing });
      expect((await bookingRow(b.bookingId)).status).toBe("paid");

      await runSweep(deps);
      const row = await bookingRow(b.bookingId);
      const payment = await paymentRow(b.bookingId);
      expect(payment.releasedAt).toBeNull();
      expect(paymentProvider.canceledIntents.has(payment.stripePaymentIntentId!)).toBe(false);
      expect(packetProvider.packets.get(packetId)!.status).toBe(PACKET_STATUS_IN_NETWORK);
      expect(row.status).toBe("handed_over");
      expect(payment.capturedAt).not.toBeNull();
      expect(row.closeReason).toBeNull();
    });

    it("arbiter unavailable (Packeta cancel errors) -> stays paid, hold kept, retried and cancelled on the next tick", async () => {
      const b = await paidBooking();
      await runSweep(deps);
      await setBooking(b.bookingId, { paidAt: pastInvariant() });
      packetProvider.failNext("cancelPacket");

      await runSweep(deps);
      let row = await bookingRow(b.bookingId);
      let payment = await paymentRow(b.bookingId);
      expect(row.status).toBe("paid");
      expect(payment.releasedAt).toBeNull();

      await runSweep(deps);
      row = await bookingRow(b.bookingId);
      payment = await paymentRow(b.bookingId);
      expect(row.status).toBe("cancelled");
      expect(row.closeReason).toBe("handover_expired");
      expect(payment.releasedAt).not.toBeNull();
    });
  });

  describe("step 6: return packet creation", () => {
    it("creates the return packet once a parcel booking goes active", async () => {
      const b = await activeParcelBooking();
      expect(b.returnPacketId).toMatch(/^packet_fake_/);
      const packet = packetProvider.packets.get(b.returnPacketId!)!;
      expect(packet.input.leg).toBe("return");
      expect(packet.input.addressId).toBe("140001");
    });

    it("never creates one for an in-person booking", async () => {
      const b = await activeInPersonBooking();
      await runSweep(deps);
      expect((await packetRow(b.bookingId, "return")).packetId).toBeNull();
    });
  });

  describe("step 7: return polling", () => {
    it("the 'collect it' email names the return point stored on the booking, not the lender's current default", async () => {
      const b = await paidBooking();
      await testDb
        .update(users)
        .set({ packetaDefaultPickupPointName: "Z-BOX Old Street" })
        .where(eq(users.email, b.lenderEmail));
      await runSweep(deps); // drop-off packet
      packetProvider.setStatus((await packetRow(b.bookingId, "dropoff")).packetId!, PACKET_STATUS_DELIVERED);
      await runSweep(deps); // active + return packet created with the Old Street point
      const ret = await packetRow(b.bookingId, "return");
      expect(ret.pointId).toBe("140001");
      expect(ret.pointName).toBe("Z-BOX Old Street");

      await testDb
        .update(users)
        .set({ packetaDefaultPickupPointName: "Z-BOX New Square" })
        .where(eq(users.email, b.lenderEmail));
      mailer.sent = [];
      packetProvider.setStatus(ret.packetId!, PACKET_STATUS_READY_FOR_PICKUP);
      await runSweep(deps);

      const [mail] = mailer.to(b.lenderEmail);
      expect(mail!.html).toContain("Z-BOX Old Street");
      expect(mail!.html).not.toContain("New Square");
    });

    it("in network -> returning (returnedAt = Packeta time); then 5 -> completed, paid out, lender emailed with the storage deadline", async () => {
      const b = await activeParcelBooking();
      packetProvider.setStatus(b.returnPacketId!, PACKET_STATUS_IN_NETWORK);
      const at = new Date(Date.now() - HOUR);
      await runSweep({ ...deps, packetProvider: withStatusMeta(packetProvider, { at }) });
      let row = await bookingRow(b.bookingId);
      expect(row.status).toBe("returning");
      expect(row.returnedAt!.getTime()).toBe(at.getTime());

      packetProvider.setStatus(b.returnPacketId!, PACKET_STATUS_READY_FOR_PICKUP);
      const storedUntil = new Date(Date.now() + 2 * DAY);
      await runSweep({ ...deps, packetProvider: withStatusMeta(packetProvider, { at: new Date(), storedUntil }) });
      row = await bookingRow(b.bookingId);
      const payment = await paymentRow(b.bookingId);
      expect(row.status).toBe("completed");
      expect(row.returnedAt!.getTime()).toBe(at.getTime()); // kept from the status-2 poll
      expect(payment.stripeTransferId).not.toBeNull();
      expect(paymentProvider.transfers).toHaveLength(1);
      const lenderMail = mailer.to(b.lenderEmail);
      expect(lenderMail).toHaveLength(2); // collect it, then rental completed
      expect(lenderMail[0]!.html).not.toContain("within 2 days"); // storedUntil was passed through
      expect(lenderMail[1]!.html).toContain("has been sent");
      expect(mailer.to(b.customerEmail)).toHaveLength(1);

      await runSweep(deps);
      expect(mailer.to(b.lenderEmail)).toHaveLength(2);
      expect(mailer.to(b.customerEmail)).toHaveLength(1);
      expect(paymentProvider.transfers).toHaveLength(1);
    });

    // Status jump.
    it("return seen at 7 without 2/5 -> completed and paid out", async () => {
      const b = await activeParcelBooking();
      packetProvider.setStatus(b.returnPacketId!, PACKET_STATUS_DELIVERED);
      await runSweep(deps);
      const row = await bookingRow(b.bookingId);
      const payment = await paymentRow(b.bookingId);
      expect(row.status).toBe("completed");
      expect(row.returnedAt).not.toBeNull();
      expect(payment.stripeTransferId).not.toBeNull();
      expect(mailer.to(b.lenderEmail)).toHaveLength(1);
      expect(mailer.to(b.lenderEmail)[0]!.html).toContain("has been sent");
      expect(mailer.to(b.customerEmail)).toHaveLength(1);
      expect(mailer.to(b.customerEmail)[0]!.html).toContain("Thanks for using Lendly");

      await runSweep(deps);
      expect(mailer.to(b.lenderEmail)).toHaveLength(1);
      expect(mailer.to(b.customerEmail)).toHaveLength(1);
    });

    // A booking can't naturally stay active/returning with status 5 recorded:
    // the same tick that records 5 completes it, and completed rows are no
    // longer polled. So what actually happens to a later 9/10 is "nothing".
    it("a return 9/10 after 5 changes nothing: the booking already completed at 5, no flag, one payout", async () => {
      const b = await activeParcelBooking();
      packetProvider.setStatus(b.returnPacketId!, PACKET_STATUS_READY_FOR_PICKUP);
      await runSweep(deps);
      expect((await bookingRow(b.bookingId)).status).toBe("completed");

      for (const status of [9, PACKET_STATUS_RETURNED]) {
        packetProvider.setStatus(b.returnPacketId!, status);
        await runSweep(deps);
      }

      const row = await bookingRow(b.bookingId);
      expect(row.status).toBe("completed");
      expect(row.needsAttentionAt).toBeNull();
      expect(paymentProvider.transfers).toHaveLength(1);
      expect(mailer.to(ADMIN)).toHaveLength(0);
    });

    it("a failed return (10 / 999) is neither flagged nor completed by the poll; staleness owns it", async () => {
      const b = await activeParcelBooking();
      packetProvider.setStatus(b.returnPacketId!, PACKET_STATUS_IN_NETWORK);
      await runSweep(deps);
      for (const status of [PACKET_STATUS_RETURNED, PACKET_STATUS_UNKNOWN]) {
        packetProvider.setStatus(b.returnPacketId!, status);
        await runSweep(deps);
      }
      const row = await bookingRow(b.bookingId);
      expect(row.status).toBe("returning");
      expect(row.needsAttentionAt).toBeNull();
      expect(paymentProvider.transfers).toHaveLength(0);
      expect(mailer.to(ADMIN)).toHaveLength(0);
    });
  });

  describe("step 8: due reminder", () => {
    it("emails the customer once when dueAt is within 24h; not when it is further out", async () => {
      const soon = await activeInPersonBooking();
      const later = await activeInPersonBooking();
      await setBooking(soon.bookingId, { dueAt: new Date(Date.now() + 20 * HOUR) });
      await setBooking(later.bookingId, { dueAt: new Date(Date.now() + 30 * HOUR) });

      await runSweep(deps);
      await runSweep(deps);

      expect(mailer.to(soon.customerEmail)).toHaveLength(1);
      expect((await bookingRow(soon.bookingId)).dueReminderSentAt).not.toBeNull();
      expect(mailer.to(later.customerEmail)).toHaveLength(0);
    });

    it("sends no reminder for a 1-day rental right after pickup, but does for a 2-day rental", async () => {
      const oneDay = await activeInPersonBooking(1);
      const twoDay = await activeInPersonBooking(2);
      await setBooking(oneDay.bookingId, { dueAt: new Date(Date.now() + 20 * HOUR) });
      await setBooking(twoDay.bookingId, { dueAt: new Date(Date.now() + 20 * HOUR) });

      await runSweep(deps);

      expect(mailer.to(oneDay.customerEmail)).toHaveLength(0);
      expect((await bookingRow(oneDay.bookingId)).dueReminderSentAt).toBeNull();
      expect(mailer.to(twoDay.customerEmail)).toHaveLength(1);
    });

    it("skips needsAttention rows: no reminder, no stamp", async () => {
      const b = await activeInPersonBooking();
      await setBooking(b.bookingId, {
        dueAt: new Date(Date.now() + 20 * HOUR),
        needsAttentionAt: new Date(),
        needsAttentionReason: "reported_by_customer",
      });
      await runSweep(deps);
      expect(mailer.to(b.customerEmail)).toHaveLength(0);
      expect((await bookingRow(b.bookingId)).dueReminderSentAt).toBeNull();
    });
  });

  describe("step 9: overdue", () => {
    it("emails both parties once at dueAt (in person)", async () => {
      const b = await activeInPersonBooking();
      await setBooking(b.bookingId, { dueAt: new Date(Date.now() - HOUR), dueReminderSentAt: new Date() });
      await runSweep(deps);
      await runSweep(deps);
      expect(mailer.to(b.customerEmail)).toHaveLength(1);
      expect(mailer.to(b.lenderEmail)).toHaveLength(1);
      expect((await bookingRow(b.bookingId)).overdueNotifiedAt).not.toBeNull();
    });

    it("no overdue email for a parcel booking with no return packet", async () => {
      const b = await activeParcelBooking();
      await setPacket(b.bookingId, "return", { packetId: null });
      await setBooking(b.bookingId, {
        dueAt: new Date(Date.now() - 2 * DAY),
        dueReminderSentAt: new Date(),
      });
      packetProvider.failNext("createPacket"); // step 6 can't create the label this tick
      await runSweep(deps);
      expect(mailer.to(b.customerEmail)).toHaveLength(0);
    });

    it("skips needsAttention rows: no overdue emails", async () => {
      const b = await activeInPersonBooking();
      await setBooking(b.bookingId, {
        dueAt: new Date(Date.now() - 73 * HOUR),
        dueReminderSentAt: new Date(),
        needsAttentionAt: new Date(),
        needsAttentionReason: "reported_by_customer",
      });
      await runSweep(deps);
      expect(mailer.to(b.customerEmail)).toHaveLength(0);
      expect(mailer.to(b.lenderEmail)).toHaveLength(0);
      expect((await bookingRow(b.bookingId)).overdueNotifiedAt).toBeNull();
    });
  });

  describe("step 10: staleness backstop", () => {
    it("flags handed_over > 10d, returning > 10d and active > 3d past due, once, alerting the admin each time", async () => {
      const handedOver = await paidBooking();
      await runSweep(deps);
      packetProvider.setStatus((await packetRow(handedOver.bookingId, "dropoff")).packetId!, PACKET_STATUS_IN_NETWORK);
      await runSweep(deps);
      await setBooking(handedOver.bookingId, { handedOverAt: new Date(Date.now() - 11 * DAY) });

      const returning = await activeInPersonBooking();
      await setBooking(returning.bookingId, { status: "returning", returnedAt: new Date(Date.now() - 11 * DAY) });

      const active = await activeInPersonBooking();
      await setBooking(active.bookingId, { dueAt: new Date(Date.now() - 4 * DAY) });

      const fresh = await activeInPersonBooking();
      await setBooking(fresh.bookingId, { dueAt: new Date(Date.now() - 2 * DAY) });
      mailer.sent = [];

      await runSweep(deps);
      await runSweep(deps);

      expect((await bookingRow(handedOver.bookingId)).needsAttentionReason).toBe("stale_handed_over");
      expect((await bookingRow(returning.bookingId)).needsAttentionReason).toBe("stale_returning");
      expect((await bookingRow(active.bookingId)).needsAttentionReason).toBe("stale_active");
      expect((await bookingRow(fresh.bookingId)).needsAttentionAt).toBeNull();
      expect(mailer.to(ADMIN)).toHaveLength(3);
    });
  });

  describe("step 11: reconcile capture", () => {
    it("captures an active booking whose capture failed at handover and clears paymentError", async () => {
      const b = await paidBooking("oversized_hazmat");
      paymentProvider.failNext("capturePaymentIntent");
      await completeHandover(app, b.bookingId, b.lenderCookie, b.customerCookie);
      let row = await bookingRow(b.bookingId);
      let payment = await paymentRow(b.bookingId);
      expect(row.status).toBe("active");
      expect(payment.capturedAt).toBeNull();
      expect(payment.error).not.toBeNull();
      await setBooking(b.bookingId, { handedOverAt: new Date(Date.now() - PAST_GRACE_MS) });

      await runSweep(deps);
      row = await bookingRow(b.bookingId);
      payment = await paymentRow(b.bookingId);
      expect(payment.capturedAt).not.toBeNull();
      expect(payment.error).toBeNull();
    });

    it("leaves a fresh uncaptured handover alone inside the grace window, then retries it after", async () => {
      const b = await paidBooking("oversized_hazmat");
      paymentProvider.failNext("capturePaymentIntent");
      await completeHandover(app, b.bookingId, b.lenderCookie, b.customerCookie);
      expect((await paymentRow(b.bookingId)).capturedAt).toBeNull();
      const captureSpy = vi.spyOn(paymentProvider, "capturePaymentIntent");

      await runSweep(deps);
      expect(captureSpy).not.toHaveBeenCalled();
      expect((await paymentRow(b.bookingId)).capturedAt).toBeNull();
      expect((await bookingRow(b.bookingId)).needsAttentionAt).toBeNull();

      await runSweep(deps, new Date(Date.now() + PAST_GRACE_MS));
      expect(captureSpy).toHaveBeenCalledTimes(1);
      expect((await paymentRow(b.bookingId)).capturedAt).not.toBeNull();
      expect((await bookingRow(b.bookingId)).needsAttentionAt).toBeNull();
    });

    it("flags capture_failed on the first failed reconcile attempt and stops retrying", async () => {
      const b = await activeInPersonBooking();
      const pi = (await paymentRow(b.bookingId)).stripePaymentIntentId!;
      await setPayment(b.bookingId, { capturedAt: null, stripeChargeId: null });
      await setBooking(b.bookingId, { handedOverAt: new Date(Date.now() - PAST_GRACE_MS) });
      paymentProvider.capturedIntents.delete(pi);
      paymentProvider.canceledIntents.add(pi); // the authorization lapsed: capture fails every time
      const captureSpy = vi.spyOn(paymentProvider, "capturePaymentIntent");

      await runSweep(deps);
      await runSweep(deps);

      const row = await bookingRow(b.bookingId);
      expect(row.needsAttentionReason).toBe("capture_failed");
      expect(captureSpy).toHaveBeenCalledTimes(1);
      expect(mailer.to(ADMIN)).toHaveLength(1);
    });

    it("does not capture a flagged booking", async () => {
      const b = await paidBooking("oversized_hazmat");
      paymentProvider.failNext("capturePaymentIntent");
      await completeHandover(app, b.bookingId, b.lenderCookie, b.customerCookie);
      await setBooking(b.bookingId, {
        handedOverAt: new Date(Date.now() - PAST_GRACE_MS),
        needsAttentionAt: new Date(),
        needsAttentionReason: "reported_by_customer",
      });
      await runSweep(deps);
      expect((await paymentRow(b.bookingId)).capturedAt).toBeNull();
    });
  });

  describe("step 12: reconcile transfer", () => {
    it("transfers once for a completed booking whose transfer failed; skips a flagged one", async () => {
      const b = await activeInPersonBooking();
      paymentProvider.failNext("createTransfer");
      const res = await request(app)
        .post(`/api/v1/bookings/${b.bookingId}/received-back`)
        .set("Cookie", b.lenderCookie);
      expect(res.status).toBe(200);
      expect((await paymentRow(b.bookingId)).stripeTransferId).toBeNull();
      await setBooking(b.bookingId, { completedAt: new Date(Date.now() - PAST_GRACE_MS) });

      const flagged = await activeInPersonBooking();
      paymentProvider.failNext("createTransfer");
      await request(app)
        .post(`/api/v1/bookings/${flagged.bookingId}/received-back`)
        .set("Cookie", flagged.lenderCookie);
      await setBooking(flagged.bookingId, {
        completedAt: new Date(Date.now() - PAST_GRACE_MS),
        needsAttentionAt: new Date(),
        needsAttentionReason: "manual_refund",
      });

      await runSweep(deps);
      await runSweep(deps);

      expect((await paymentRow(b.bookingId)).stripeTransferId).not.toBeNull();
      expect((await paymentRow(flagged.bookingId)).stripeTransferId).toBeNull();
      expect(paymentProvider.transfers.filter((t) => t.bookingId === b.bookingId)).toHaveLength(1);
      expect(paymentProvider.transfers.filter((t) => t.bookingId === flagged.bookingId)).toHaveLength(0);
    });

    it("flags transfer_failed on the first failed reconcile retry and stops retrying", async () => {
      const b = await activeInPersonBooking();
      paymentProvider.failNext("createTransfer");
      await request(app).post(`/api/v1/bookings/${b.bookingId}/received-back`).set("Cookie", b.lenderCookie);
      expect((await paymentRow(b.bookingId)).stripeTransferId).toBeNull();
      await setBooking(b.bookingId, { completedAt: new Date(Date.now() - PAST_GRACE_MS) });
      paymentProvider.failNext("createTransfer");
      const transferSpy = vi.spyOn(paymentProvider, "createTransfer");

      await runSweep(deps);
      await runSweep(deps);

      const row = await bookingRow(b.bookingId);
      const payment = await paymentRow(b.bookingId);
      expect(row.needsAttentionReason).toBe("transfer_failed");
      expect(row.status).toBe("completed");
      expect(payment.stripeTransferId).toBeNull();
      expect(transferSpy).toHaveBeenCalledTimes(1);
      expect(mailer.to(ADMIN)).toHaveLength(1);
    });

    it("leaves a freshly completed booking without a payout alone inside the grace window, then retries it after", async () => {
      const b = await activeInPersonBooking();
      paymentProvider.failNext("createTransfer");
      const res = await request(app)
        .post(`/api/v1/bookings/${b.bookingId}/received-back`)
        .set("Cookie", b.lenderCookie);
      expect(res.status).toBe(200);
      expect((await paymentRow(b.bookingId)).stripeTransferId).toBeNull();
      const transferSpy = vi.spyOn(paymentProvider, "createTransfer");

      await runSweep(deps);
      expect(transferSpy).not.toHaveBeenCalled();
      expect((await paymentRow(b.bookingId)).stripeTransferId).toBeNull();
      expect((await bookingRow(b.bookingId)).needsAttentionAt).toBeNull();

      await runSweep(deps, new Date(Date.now() + PAST_GRACE_MS));
      expect(transferSpy).toHaveBeenCalledTimes(1);
      expect((await paymentRow(b.bookingId)).stripeTransferId).not.toBeNull();
      expect((await bookingRow(b.bookingId)).needsAttentionAt).toBeNull();
    });
  });

  describe("step 13: reconcile release", () => {
    it("releases a cancelled booking whose release failed earlier", async () => {
      const b = await paidBooking("oversized_hazmat");
      paymentProvider.failNext("cancelPaymentIntent");
      const res = await request(app).post(`/api/v1/bookings/${b.bookingId}/cancel`).set("Cookie", b.customerCookie);
      expect(res.status).toBe(200);
      let row = await bookingRow(b.bookingId);
      let payment = await paymentRow(b.bookingId);
      expect(row.status).toBe("cancelled");
      expect(payment.releasedAt).toBeNull();

      await runSweep(deps);
      row = await bookingRow(b.bookingId);
      payment = await paymentRow(b.bookingId);
      expect(payment.releasedAt).not.toBeNull();
      expect(paymentProvider.canceledIntents.has(payment.stripePaymentIntentId!)).toBe(true);
    });

    it("flags release_failed on the first failed reconcile retry, alerts the admin once and stops retrying; clearing retries", async () => {
      const b = await paidBooking("oversized_hazmat");
      paymentProvider.failNext("cancelPaymentIntent");
      await request(app).post(`/api/v1/bookings/${b.bookingId}/cancel`).set("Cookie", b.customerCookie);
      // The release at close was attempt 1: no flag for that alone.
      expect((await bookingRow(b.bookingId)).needsAttentionAt).toBeNull();
      expect((await paymentRow(b.bookingId)).releasedAt).toBeNull();
      mailer.sent = [];

      paymentProvider.failNext("cancelPaymentIntent");
      const releaseSpy = vi.spyOn(paymentProvider, "cancelPaymentIntent");
      await runSweep(deps);
      await runSweep(deps);

      let row = await bookingRow(b.bookingId);
      expect(row.status).toBe("cancelled");
      expect(row.needsAttentionReason).toBe("release_failed");
      expect((await paymentRow(b.bookingId)).releasedAt).toBeNull();
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      expect(mailer.to(ADMIN)).toHaveLength(1);

      // The admin's Clear works on the closed booking and the next tick retries.
      await clearNeedsAttention(deps, b.bookingId);
      await runSweep(deps);
      row = await bookingRow(b.bookingId);
      expect(row.needsAttentionAt).toBeNull();
      expect((await paymentRow(b.bookingId)).releasedAt).not.toBeNull();
    });
  });

  describe("step 14: pruning", () => {
    it("deletes tokens expired or used more than 7 days ago; keeps recent and live ones", async () => {
      const { lenderEmail } = await setupParties(app, "oversized_hazmat");
      const [user] = await testDb.select().from(users).where(eq(users.email, lenderEmail));
      await testDb.delete(tokens);
      const now = new Date();
      const at = (ms: number) => new Date(now.getTime() + ms);
      const base = { userId: user!.id, type: "password_reset" as const };
      await testDb.insert(tokens).values([
        { ...base, tokenHash: "old-expired", expiresAt: at(-8 * DAY) },
        { ...base, tokenHash: "old-used", expiresAt: at(DAY), usedAt: at(-8 * DAY) },
        { ...base, tokenHash: "recently-expired", expiresAt: at(-6 * DAY) },
        { ...base, tokenHash: "recently-used", expiresAt: at(DAY), usedAt: at(-6 * DAY) },
        { ...base, tokenHash: "live", expiresAt: at(DAY) },
      ]);

      await runSweep(deps, now);

      const left = (await testDb.select().from(tokens)).map((t) => t.tokenHash).sort();
      expect(left).toEqual(["live", "recently-expired", "recently-used"]);
    });

    it("deletes stripe_events processed more than 30 days ago; keeps recent ones", async () => {
      const now = new Date();
      await testDb.insert(stripeEvents).values([
        { id: "evt_old", type: "checkout.session.completed", processedAt: new Date(now.getTime() - 31 * DAY) },
        { id: "evt_recent", type: "checkout.session.completed", processedAt: new Date(now.getTime() - 29 * DAY) },
      ]);

      await runSweep(deps, now);

      const left = (await testDb.select().from(stripeEvents)).map((e) => e.id);
      expect(left).toEqual(["evt_recent"]);
    });
  });

  describe("per-step isolation", () => {
    it("a step whose query throws is logged and the later steps still run", async () => {
      const b = await paidBooking("oversized_hazmat");
      paymentProvider.failNext("cancelPaymentIntent");
      await request(app).post(`/api/v1/bookings/${b.bookingId}/cancel`).set("Cookie", b.customerCookie);
      expect((await paymentRow(b.bookingId)).releasedAt).toBeNull();

      // The first query of the tick (step 1's) throws; everything after it is the real DB.
      let failed = false;
      const flakyDb = new Proxy(testDb, {
        get(target, prop, receiver) {
          if (prop === "select" && !failed) {
            failed = true;
            return () => {
              throw new Error("simulated step failure");
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await runSweep({ ...deps, db: flakyDb });

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("expireUndecidedRequests"),
        expect.objectContaining({ message: "simulated step failure" }),
      );
      // Step 13 still released the hold.
      expect((await paymentRow(b.bookingId)).releasedAt).not.toBeNull();
      errorSpy.mockRestore();
    });
  });

  describe("idempotence", () => {
    it("a second sweep right after a full lifecycle tick changes nothing", async () => {
      const b = await activeParcelBooking();
      const before = await bookingRow(b.bookingId);
      const beforeReturn = await packetRow(b.bookingId, "return");
      const mails = mailer.sent.length;
      await runSweep(deps);
      const after = await bookingRow(b.bookingId);
      expect(after.status).toBe(before.status);
      expect((await packetRow(b.bookingId, "return")).packetId).toBe(beforeReturn.packetId);
      expect(mailer.sent.length).toBe(mails);
      expect(packetProvider.packets.size).toBe(2);
    });
  });
});

describe("startSweeper", () => {
  let paymentProvider: FakePaymentProvider;
  let packetProvider: FakePacketProvider;
  let mailer: FakeMailer;
  let app: App;

  beforeEach(async () => {
    await truncateAllTables();
    paymentProvider = new FakePaymentProvider();
    packetProvider = new FakePacketProvider();
    mailer = new FakeMailer();
    app = createApp({ db: testDb, paymentProvider, mailer, packetProvider });
  });

  // A pending request past the 24h decision window: the sweep rejects it.
  async function expiredPendingBooking(): Promise<string> {
    const p = await setupParties(app);
    const res = await requestBooking(app, p.itemId, p.customerCookie);
    const bookingId = res.body.booking.id as string;
    await setBooking(bookingId, { createdAt: new Date(Date.now() - 25 * HOUR) });
    return bookingId;
  }

  it("runs runSweep on an interval and stops running it once stopped", async () => {
    const bookingId = await expiredPendingBooking();

    const stop = startSweeper({ db: testDb, provider: paymentProvider, mailer, packetProvider }, 20);
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect((await bookingRow(bookingId)).status).toBe("rejected");
    } finally {
      stop();
    }

    // After stop(), further ticks must not fire: flip the booking back and
    // confirm the sweeper no longer touches it.
    await setBooking(bookingId, { status: "pending", closeReason: null, closedAt: null });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await bookingRow(bookingId)).status).toBe("pending");
  });

  it("stop() resolves only after the in-flight tick has finished", async () => {
    const p = await setupParties(app);
    await createPaidBooking(app, p.itemId, p.customerCookie, p.lenderCookie, paymentProvider);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    const gatedProvider: PacketProvider = {
      createPacket: async (input) => {
        entered = true;
        await gate;
        return packetProvider.createPacket(input);
      },
      getPacketStatus: (id) => packetProvider.getPacketStatus(id),
      getLabelPdf: (id) => packetProvider.getLabelPdf(id),
      cancelPacket: (id) => packetProvider.cancelPacket(id),
    };

    const stop = startSweeper({ db: testDb, provider: paymentProvider, mailer, packetProvider: gatedProvider }, 5);
    await vi.waitFor(() => expect(entered).toBe(true));
    let stopped = false;
    const stopping = stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(stopped).toBe(false);

    release();
    await stopping;
    expect(stopped).toBe(true);
    expect(packetProvider.packets.size).toBe(1);
  });

  // A slow runSweep must not let a later tick start a second, overlapping
  // runSweep. Uses a gate we control instead of a fixed delay.
  it("skips a tick while the previous runSweep is still in flight, and resumes once it finishes", async () => {
    const p = await setupParties(app);
    await createPaidBooking(app, p.itemId, p.customerCookie, p.lenderCookie, paymentProvider);

    let releaseFirstCall = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseFirstCall = resolve;
    });
    let callCount = 0;
    const gatedProvider: PacketProvider = {
      createPacket: async (input) => {
        callCount += 1;
        if (callCount === 1) await gate; // block only the first call
        return packetProvider.createPacket(input);
      },
      getPacketStatus: (packetId) => packetProvider.getPacketStatus(packetId),
      getLabelPdf: (packetId) => packetProvider.getLabelPdf(packetId),
      cancelPacket: (packetId) => packetProvider.cancelPacket(packetId),
    };

    const stop = startSweeper({ db: testDb, provider: paymentProvider, mailer, packetProvider: gatedProvider }, 5);
    try {
      // The first tick gets stuck on the gate inside step 3's createPacket.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(callCount).toBe(1);

      releaseFirstCall();
      await new Promise((resolve) => setTimeout(resolve, 100));
      // The first run stamped its packet; later ticks have nothing to create.
      expect(packetProvider.packets.size).toBe(1);
    } finally {
      stop();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });
});

afterAll(async () => {
  await closeTestDb();
});
