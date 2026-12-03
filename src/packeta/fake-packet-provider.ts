import {
  PACKET_STATUS_IN_NETWORK,
  PACKET_STATUS_CANCELLED,
  type PacketProvider,
  type CreatePacketInput,
  type PacketStatusState,
} from "./packet-provider.js";

export class FakePacketProvider implements PacketProvider {
  readonly packets = new Map<string, { input: CreatePacketInput; status: number }>();
  private failures = new Map<string, Error>();
  private counter = 0;

  failNext(method: keyof PacketProvider, error: Error = new Error(`fake ${method} failure`)): void {
    this.failures.set(method, error);
  }

  private maybeFail(method: keyof PacketProvider): void {
    const error = this.failures.get(method);
    if (error) {
      this.failures.delete(method);
      throw error;
    }
  }

  // Test convenience: move a packet's status forward directly.
  setStatus(packetId: string, status: number): void {
    const packet = this.packets.get(packetId);
    if (packet) packet.status = status;
  }

  async createPacket(input: CreatePacketInput): Promise<{ packetId: string; barcode: string | null }> {
    this.maybeFail("createPacket");
    this.counter += 1;
    const packetId = `packet_fake_${this.counter}`;
    this.packets.set(packetId, { input, status: 1 });
    return { packetId, barcode: `Z${packetId}` };
  }

  async getPacketStatus(packetId: string): Promise<PacketStatusState> {
    this.maybeFail("getPacketStatus");
    const packet = this.packets.get(packetId);
    if (!packet) throw new Error(`unknown fake packet ${packetId}`);
    // The fake doesn't simulate Packeta's status timestamp — always null.
    return { status: packet.status, at: null };
  }

  // Like Packeta: a packet in the network (status >= 2) can't be cancelled. A cancelled packet
  // moves to 11, so a second cancel is refused too (real Packeta's behavior there is undocumented).
  async cancelPacket(packetId: string): Promise<"cancelled" | "not_cancellable"> {
    this.maybeFail("cancelPacket");
    const packet = this.packets.get(packetId);
    if (!packet) throw new Error(`unknown fake packet ${packetId}`);
    if (packet.status >= PACKET_STATUS_IN_NETWORK) return "not_cancellable";
    packet.status = PACKET_STATUS_CANCELLED;
    return "cancelled";
  }

  async getLabelPdf(packetId: string): Promise<Buffer> {
    this.maybeFail("getLabelPdf");
    return Buffer.from(`%PDF-fake ${packetId}`);
  }
}
