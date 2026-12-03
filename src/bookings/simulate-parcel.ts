import { and, eq } from "drizzle-orm";
import type { db as dbType } from "../db/client.js";
import { mockPackets, type BookingRow, type ItemHandoverMethod } from "../db/schema.js";
import {
  PACKET_STATUS_DELIVERED,
  PACKET_STATUS_IN_NETWORK,
  PACKET_STATUS_READY_FOR_PICKUP,
} from "../packeta/packet-provider.js";
import type { BookingRole, BookingStatus } from "./statuses.js";

export type ParcelSimulationStep = "dropoff_dropped" | "dropoff_collected" | "return_dropped" | "return_arrived";

export interface MockStatusByLeg {
  dropoff?: number;
  return?: number;
}

const PACKET_STATUS_CREATED = 1;

// Each step: who presses, in which booking status, which leg, and the mock packet status before and after.
const SIMULATION_STEPS: Record<
  ParcelSimulationStep,
  { role: BookingRole; bookingStatus: BookingStatus; leg: "dropoff" | "return"; from: number; to: number }
> = {
  dropoff_dropped: {
    role: "lender",
    bookingStatus: "paid",
    leg: "dropoff",
    from: PACKET_STATUS_CREATED,
    to: PACKET_STATUS_IN_NETWORK,
  },
  dropoff_collected: {
    role: "customer",
    bookingStatus: "handed_over",
    leg: "dropoff",
    from: PACKET_STATUS_IN_NETWORK,
    to: PACKET_STATUS_DELIVERED,
  },
  return_dropped: {
    role: "customer",
    bookingStatus: "active",
    leg: "return",
    from: PACKET_STATUS_CREATED,
    to: PACKET_STATUS_IN_NETWORK,
  },
  return_arrived: {
    role: "lender",
    bookingStatus: "returning",
    leg: "return",
    from: PACKET_STATUS_IN_NETWORK,
    to: PACKET_STATUS_READY_FOR_PICKUP,
  },
};

// The step this viewer may press now, or null.
export function nextSimulationStep(
  booking: BookingRow,
  handoverMethod: ItemHandoverMethod,
  viewerId: string,
  mockStatusByLeg: MockStatusByLeg,
): ParcelSimulationStep | null {
  if (handoverMethod !== "box_fitting" || booking.needsAttentionAt !== null) return null;
  const role = viewerId === booking.lenderId ? "lender" : viewerId === booking.customerId ? "customer" : null;
  if (!role) return null;
  for (const [step, rule] of Object.entries(SIMULATION_STEPS) as [
    ParcelSimulationStep,
    (typeof SIMULATION_STEPS)[ParcelSimulationStep],
  ][]) {
    if (rule.role === role && rule.bookingStatus === booking.status && mockStatusByLeg[rule.leg] === rule.from)
      return step;
  }
  return null;
}

// One booking's mock packet rows as a status per leg.
export function mockStatusesFromRows(rows: { leg: "dropoff" | "return"; status: number }[]): MockStatusByLeg {
  const result: MockStatusByLeg = {};
  for (const row of rows) result[row.leg] = row.status;
  return result;
}

export async function loadMockStatuses(db: typeof dbType, bookingId: string): Promise<MockStatusByLeg> {
  return mockStatusesFromRows(await db.select().from(mockPackets).where(eq(mockPackets.bookingId, bookingId)));
}

// Moves the leg's mock packet one step; false when it was no longer at the "from" status.
export async function applySimulationStep(
  db: typeof dbType,
  bookingId: string,
  step: ParcelSimulationStep,
): Promise<boolean> {
  const rule = SIMULATION_STEPS[step];
  const updated = await db
    .update(mockPackets)
    .set({ status: rule.to, statusAt: new Date() })
    .where(and(eq(mockPackets.bookingId, bookingId), eq(mockPackets.leg, rule.leg), eq(mockPackets.status, rule.from)))
    .returning({ packetId: mockPackets.packetId });
  return updated.length > 0;
}
