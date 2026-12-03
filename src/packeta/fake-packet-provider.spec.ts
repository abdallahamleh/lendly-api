import { describe, it, expect } from "vitest";
import { FakePacketProvider } from "./fake-packet-provider.js";
import type { CreatePacketInput } from "./packet-provider.js";

const input: CreatePacketInput = {
  bookingId: "booking_1",
  leg: "dropoff",
  recipientName: "Jane Doe",
  recipientEmail: "jane@example.com",
  addressId: "point_123",
  weight: 2,
  valueCzk: 1500,
};

describe("FakePacketProvider", () => {
  it("creates a packet and returns an incrementing fake packetId", async () => {
    const provider = new FakePacketProvider();

    const first = await provider.createPacket(input);
    const second = await provider.createPacket(input);

    expect(first.packetId).toBe("packet_fake_1");
    expect(second.packetId).toBe("packet_fake_2");
    expect(provider.packets.get(first.packetId)?.input).toEqual(input);
  });

  it("returns a barcode derived from the fake packetId", async () => {
    const provider = new FakePacketProvider();

    const { packetId, barcode } = await provider.createPacket(input);

    expect(barcode).toBe(`Z${packetId}`);
  });

  it("starts a newly created packet at status 1", async () => {
    const provider = new FakePacketProvider();

    const { packetId } = await provider.createPacket(input);
    const state = await provider.getPacketStatus(packetId);

    expect(state).toEqual({ status: 1, at: null });
  });

  it("lets tests move a packet's status forward with setStatus", async () => {
    const provider = new FakePacketProvider();
    const { packetId } = await provider.createPacket(input);

    provider.setStatus(packetId, 7);

    expect(await provider.getPacketStatus(packetId)).toEqual({ status: 7, at: null });
  });

  it("setStatus on an unknown packetId is a silent no-op", () => {
    const provider = new FakePacketProvider();

    expect(() => provider.setStatus("unknown", 7)).not.toThrow();
  });

  it("throws when asked for the status of an unknown packetId", async () => {
    const provider = new FakePacketProvider();

    await expect(provider.getPacketStatus("unknown")).rejects.toThrow("unknown fake packet unknown");
  });

  it("failNext makes only the next createPacket call fail, then recovers", async () => {
    const provider = new FakePacketProvider();
    provider.failNext("createPacket");

    await expect(provider.createPacket(input)).rejects.toThrow("fake createPacket failure");
    const { packetId } = await provider.createPacket(input);
    expect(packetId).toBe("packet_fake_1");
  });

  it("failNext makes only the next getPacketStatus call fail, then recovers", async () => {
    const provider = new FakePacketProvider();
    const { packetId } = await provider.createPacket(input);
    provider.failNext("getPacketStatus");

    await expect(provider.getPacketStatus(packetId)).rejects.toThrow("fake getPacketStatus failure");
    expect(await provider.getPacketStatus(packetId)).toEqual({ status: 1, at: null });
  });

  it("failNext accepts a custom error", async () => {
    const provider = new FakePacketProvider();
    provider.failNext("createPacket", new Error("packeta is down"));

    await expect(provider.createPacket(input)).rejects.toThrow("packeta is down");
  });

  describe("cancelPacket", () => {
    it("cancels a packet that hasn't reached Packeta's network yet (status 1)", async () => {
      const provider = new FakePacketProvider();
      const { packetId } = await provider.createPacket(input);

      expect(await provider.cancelPacket(packetId)).toBe("cancelled");
    });

    it("returns not_cancellable once the packet has reached status 2 (Packeta's network) or later", async () => {
      const provider = new FakePacketProvider();
      const { packetId } = await provider.createPacket(input);
      provider.setStatus(packetId, 2);

      expect(await provider.cancelPacket(packetId)).toBe("not_cancellable");
    });

    it("throws when asked to cancel an unknown packetId", async () => {
      const provider = new FakePacketProvider();

      await expect(provider.cancelPacket("unknown")).rejects.toThrow("unknown fake packet unknown");
    });

    it("failNext makes only the next cancelPacket call fail, then recovers", async () => {
      const provider = new FakePacketProvider();
      const { packetId } = await provider.createPacket(input);
      provider.failNext("cancelPacket");

      await expect(provider.cancelPacket(packetId)).rejects.toThrow("fake cancelPacket failure");
      expect(await provider.cancelPacket(packetId)).toBe("cancelled");
    });
  });

  describe("getLabelPdf", () => {
    it("returns a deterministic fake PDF buffer for the given packetId", async () => {
      const provider = new FakePacketProvider();

      const pdf = await provider.getLabelPdf("packet_fake_1");

      expect(pdf).toEqual(Buffer.from("%PDF-fake packet_fake_1"));
    });

    it("failNext makes only the next getLabelPdf call fail, then recovers", async () => {
      const provider = new FakePacketProvider();
      provider.failNext("getLabelPdf");

      await expect(provider.getLabelPdf("packet_fake_1")).rejects.toThrow("fake getLabelPdf failure");
      const pdf = await provider.getLabelPdf("packet_fake_1");
      expect(pdf).toEqual(Buffer.from("%PDF-fake packet_fake_1"));
    });
  });
});
