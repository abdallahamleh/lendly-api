import { and, eq, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { db as dbType } from "../db/client.js";
import { bookingPackets, bookings, type PacketRow } from "../db/schema.js";
import { errorMessage } from "./rental-fee.js";

export type PacketLeg = PacketRow["leg"];

// The two legs as join targets; a leg without a row reads as null.
export const dropoffLeg = alias(bookingPackets, "dropoff_leg");
export const returnLeg = alias(bookingPackets, "return_leg");
export const dropoffLegOf = and(eq(dropoffLeg.bookingId, bookings.id), eq(dropoffLeg.leg, "dropoff"));
export const returnLegOf = and(eq(returnLeg.bookingId, bookings.id), eq(returnLeg.leg, "return"));

// A leg's row, or undefined while that leg has no data yet.
export async function loadPacket(db: typeof dbType, bookingId: string, leg: PacketLeg): Promise<PacketRow | undefined> {
  const [row] = await db
    .select()
    .from(bookingPackets)
    .where(and(eq(bookingPackets.bookingId, bookingId), eq(bookingPackets.leg, leg)));
  return row;
}

// Records a leg's Packeta failure (creating the row if needed); cleared by its next success.
export async function recordPacketError(
  db: typeof dbType,
  bookingId: string,
  leg: PacketLeg,
  err: unknown,
  now: Date,
): Promise<void> {
  const error = errorMessage(err);
  await db
    .insert(bookingPackets)
    .values({ bookingId, leg, error, updatedAt: now })
    .onConflictDoUpdate({ target: [bookingPackets.bookingId, bookingPackets.leg], set: { error, updatedAt: now } });
}

// Stores a polled Packeta status on the leg's row and clears its last error.
export async function savePacketStatus(
  db: typeof dbType,
  packetRowId: string,
  status: number,
  now: Date,
): Promise<void> {
  await db
    .update(bookingPackets)
    .set({ status, error: null, updatedAt: now })
    .where(eq(bookingPackets.id, packetRowId));
}

// Stamps only while the booking is still paid and packet-less; the booking row is locked first,
// so a concurrent cancel either waits or wins.
export async function stampDropoffPacket(
  db: typeof dbType,
  bookingId: string,
  created: { packetId: string; barcode: string | null },
  now: Date,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [stillPaid] = await tx
      .select({ id: bookings.id })
      .from(bookings)
      .where(and(eq(bookings.id, bookingId), eq(bookings.status, "paid")))
      .for("update");
    if (!stillPaid) return false;
    const rows = await tx
      .update(bookingPackets)
      .set({ packetId: created.packetId, barcode: created.barcode, error: null, updatedAt: now })
      .where(
        and(
          eq(bookingPackets.bookingId, bookingId),
          eq(bookingPackets.leg, "dropoff"),
          isNull(bookingPackets.packetId),
        ),
      )
      .returning({ id: bookingPackets.id });
    return rows.length > 0;
  });
}

// Upserts the return leg's packet and point, unless that leg already has a packet.
export async function saveReturnPacket(
  db: typeof dbType,
  bookingId: string,
  values: Omit<typeof bookingPackets.$inferInsert, "bookingId" | "leg">,
): Promise<void> {
  await db
    .insert(bookingPackets)
    .values({ bookingId, leg: "return", ...values })
    .onConflictDoUpdate({
      target: [bookingPackets.bookingId, bookingPackets.leg],
      set: values,
      setWhere: isNull(bookingPackets.packetId),
    });
}
