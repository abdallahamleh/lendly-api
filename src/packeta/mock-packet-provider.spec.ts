import { describe, it, expect, beforeEach, afterAll } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import { createApp } from "../app.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { registerAsLender, registerAsClient, validItemBody } from "../test-helpers/items.js";
import { requestBooking } from "../test-helpers/bookings.js";
import { mockPackets } from "../db/schema.js";
import { MockPacketProvider } from "./mock-packet-provider.js";

async function setup() {
  const app = createApp({ db: testDb });
  const lenderCookie = await registerAsLender(app);
  const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
  const clientCookie = await registerAsClient(app);
  const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
  const bookingId = bookingRes.body.booking.id as string;
  const provider = new MockPacketProvider(testDb);
  const create = () =>
    provider.createPacket({
      bookingId,
      leg: "dropoff",
      recipientName: "Test Client",
      recipientEmail: "client@example.com",
      addressId: "130001",
      weight: 5,
      valueCzk: 450,
    });
  return { provider, bookingId, create, ...(await create()) };
}

async function row(packetId: string) {
  const [r] = await testDb.select().from(mockPackets).where(eq(mockPackets.packetId, packetId));
  return r!;
}

describe("MockPacketProvider", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });
  afterAll(async () => {
    await closeTestDb();
  });

  it("createPacket stores a status-1 row and returns a mock_ id and a Z barcode", async () => {
    const { packetId, barcode } = await setup();
    expect(packetId).toMatch(/^mock_/);
    expect(barcode).toMatch(/^Z\d{10}$/);
    expect((await row(packetId)).status).toBe(1);
  });

  it("getPacketStatus reads the stored status; a new instance sees the same", async () => {
    const { packetId } = await setup();
    await testDb.update(mockPackets).set({ status: 2 }).where(eq(mockPackets.packetId, packetId));
    expect(await new MockPacketProvider(testDb).getPacketStatus(packetId)).toMatchObject({ status: 2 });
  });

  it("storedUntil is 7 days after status_at at status 5", async () => {
    const { provider, packetId } = await setup();
    const at = new Date("2026-11-01T10:00:00Z");
    await testDb.update(mockPackets).set({ status: 5, statusAt: at }).where(eq(mockPackets.packetId, packetId));
    const state = await provider.getPacketStatus(packetId);
    expect(state.at).toEqual(at);
    expect(state.storedUntil).toEqual(new Date("2026-11-08T10:00:00Z"));
  });

  it("cancelPacket cancels below 2 and refuses from 2", async () => {
    const first = await setup();
    expect(await first.provider.cancelPacket(first.packetId)).toBe("cancelled");
    expect((await row(first.packetId)).status).toBe(11);

    const second = await first.create();
    await testDb.update(mockPackets).set({ status: 2 }).where(eq(mockPackets.packetId, second.packetId));
    expect(await first.provider.cancelPacket(second.packetId)).toBe("not_cancellable");
    expect((await row(second.packetId)).status).toBe(2);
  });

  it("getLabelPdf returns a PDF", async () => {
    const { provider, packetId } = await setup();
    const pdf = await provider.getLabelPdf(packetId);
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.toString("latin1")).toContain(packetId);
  });

  it("getPacketStatus throws for an unknown id", async () => {
    const { provider } = await setup();
    await expect(provider.getPacketStatus("mock_nope")).rejects.toThrow("unknown mock packet mock_nope");
  });
});
