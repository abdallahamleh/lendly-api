import { randomUUID, randomInt } from "node:crypto";
import { and, eq, lt } from "drizzle-orm";
import type { db as defaultDb } from "../db/client.js";
import { mockPackets, bookingPackets } from "../db/schema.js";
import {
  PACKET_STATUS_IN_NETWORK,
  PACKET_STATUS_READY_FOR_PICKUP,
  PACKET_STATUS_CANCELLED,
  type PacketProvider,
  type CreatePacketInput,
  type PacketStatusState,
} from "./packet-provider.js";

type Db = typeof defaultDb;

const STORED_DAYS = 7;

// A stand-in for Packeta that keeps its packets in the mock_packets table.
export class MockPacketProvider implements PacketProvider {
  constructor(private readonly db: Db) {}

  async createPacket(input: CreatePacketInput): Promise<{ packetId: string; barcode: string | null }> {
    const packetId = `mock_${randomUUID()}`;
    await this.db.insert(mockPackets).values({
      packetId,
      bookingId: input.bookingId,
      leg: input.leg,
      pointId: input.addressId,
    });
    return { packetId, barcode: `Z${randomInt(0, 10_000_000_000).toString().padStart(10, "0")}` };
  }

  private async load(packetId: string) {
    const [row] = await this.db.select().from(mockPackets).where(eq(mockPackets.packetId, packetId));
    if (!row) throw new Error(`unknown mock packet ${packetId}`);
    return row;
  }

  async getPacketStatus(packetId: string): Promise<PacketStatusState> {
    const row = await this.load(packetId);
    const storedUntil =
      row.status === PACKET_STATUS_READY_FOR_PICKUP && row.statusAt
        ? new Date(row.statusAt.getTime() + STORED_DAYS * 24 * 60 * 60 * 1000)
        : null;
    return { status: row.status, at: row.statusAt, storedUntil };
  }

  // Like Packeta: a packet in the network (status >= 2) can't be cancelled.
  async cancelPacket(packetId: string): Promise<"cancelled" | "not_cancellable"> {
    const row = await this.load(packetId);
    if (row.status >= PACKET_STATUS_IN_NETWORK) return "not_cancellable";
    // Conditional update: a status change since the read must not be overwritten.
    const updated = await this.db
      .update(mockPackets)
      .set({ status: PACKET_STATUS_CANCELLED, statusAt: new Date() })
      .where(and(eq(mockPackets.packetId, packetId), lt(mockPackets.status, PACKET_STATUS_IN_NETWORK)))
      .returning({ packetId: mockPackets.packetId });
    if (updated.length === 0) return "not_cancellable";
    return "cancelled";
  }

  async getLabelPdf(packetId: string): Promise<Buffer> {
    const row = await this.load(packetId);
    // The barcode lives on the booking's packet row, not in mock_packets.
    const [packet] = await this.db
      .select({ barcode: bookingPackets.barcode })
      .from(bookingPackets)
      .where(eq(bookingPackets.packetId, packetId));
    return buildPdf([
      "MOCK PACKETA LABEL — not a real shipment",
      `Packet: ${packetId}`,
      `Barcode: ${packet?.barcode ?? "-"}`,
      `Leg: ${row.leg}`,
    ]);
  }
}

// A minimal one-page PDF: Helvetica text lines, xref offsets computed from the bytes.
function buildPdf(lines: string[]): Buffer {
  const escape = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`).replace("—", "\\227"); // 0x97 = em dash in WinAnsi
  const text = lines.map((line, i) => `${i === 0 ? "" : "0 -24 Td "}(${escape(line)}) Tj`).join("\n");
  const stream = `BT /F1 14 Tf 50 780 Td\n${text}\nET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
