export interface CreatePacketInput {
  bookingId: string;
  leg: "dropoff" | "return";
  recipientName: string;
  recipientEmail: string;
  addressId: string; // destination pickup-point ID (Packeta's own point ID)
  weight: number; // kg
  valueCzk: number;
}

export interface PacketStatusState {
  status: number; // Packeta's numeric status code
  // Packeta's time of this status (null when not reported).
  at: Date | null;
  // The last day to collect the packet from a Z-BOX; used in the lender's collect-by email.
  storedUntil?: Date | null;
}

export interface PacketProvider {
  createPacket(input: CreatePacketInput): Promise<{ packetId: string; barcode: string | null }>;
  getPacketStatus(packetId: string): Promise<PacketStatusState>;
  getLabelPdf(packetId: string): Promise<Buffer>;
  // Cancels a packet not yet in the network; "not_cancellable" when it already is.
  // Throws for anything else.
  cancelPacket(packetId: string): Promise<"cancelled" | "not_cancellable">;
}

// Flat weight sent for every packet.
const DEFAULT_PACKET_WEIGHT_KG = 5;

// A leg's CreatePacketInput: drop-off goes to the customer's Z-BOX, return to the lender's default Z-BOX.
export function buildPacketInput(
  leg: "dropoff" | "return",
  booking: { id: string; rentalFeeCzk: number },
  pointId: string,
  recipient: { name: string | null; email: string },
): CreatePacketInput {
  return {
    bookingId: booking.id,
    leg,
    recipientName: recipient.name ?? (leg === "dropoff" ? "Customer" : "Lender"),
    recipientEmail: recipient.email,
    addressId: pointId,
    weight: DEFAULT_PACKET_WEIGHT_KG,
    valueCzk: booking.rentalFeeCzk,
  };
}

// Packeta status codes this integration acts on; others pass through as numbers.
export const PACKET_STATUS_IN_NETWORK = 2; // sender has handed it to Packeta
export const PACKET_STATUS_READY_FOR_PICKUP = 5; // waiting in the recipient's Z-BOX / pickup point (return leg only)
export const PACKET_STATUS_DELIVERED = 7; // recipient has picked it up
export const PACKET_STATUS_RETURNED = 10; // returned to sender
export const PACKET_STATUS_CANCELLED = 11;
export const PACKET_STATUS_REJECTED = 17; // rejected by the recipient
export const PACKET_STATUS_UNKNOWN = 999;

// "In network": the sender has handed the packet to Packeta. True for status 2 and later,
// except 11 (cancelled) and 999 (unknown); 10 and 17 still count.
export function isInNetwork(status: number): boolean {
  return status >= PACKET_STATUS_IN_NETWORK && status !== PACKET_STATUS_CANCELLED && status !== PACKET_STATUS_UNKNOWN;
}
