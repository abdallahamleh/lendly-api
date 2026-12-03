import { eq, asc, inArray } from "drizzle-orm";
import type { db as dbType } from "../db/client.js";
import {
  bookingPackets,
  mockPackets,
  items,
  itemPhotos,
  reviews,
  users,
  type BookingRow,
  type ItemHandoverMethod,
  type ItemRow,
  type PacketRow,
  type ReviewRow,
  type UserRow,
} from "../db/schema.js";
import {
  loadMockStatuses,
  mockStatusesFromRows,
  nextSimulationStep,
  type MockStatusByLeg,
  type ParcelSimulationStep,
} from "./simulate-parcel.js";
import { reviewWindowOpen } from "./review.js";
import { coverPhotoByItem } from "../items/item-response.js";
import {
  DECISION_WINDOW_MS,
  HANDOVER_CONFIRM_WINDOW_MS,
  PAYMENT_WINDOW_MS,
  handoverDeadline as computeHandoverDeadline,
  isProblemReport,
  type BookingRole,
} from "./statuses.js";

export interface PublicBooking {
  id: string;
  status: string;
  rentalDays: number;
  paidAt: string | null;
  pickedUpAt: string | null;
  dueAt: string | null;
  closeReason: string | null;
  needsAttention: boolean;
  // The flag came from "Report a problem" (not an automatic sweep flag).
  problemReported: boolean;
  overdue: boolean;
  // The deadline of the current state: decision, payment or handover; otherwise null.
  deadline: string | null;
  // In-person `paid` only: the first handover tap while its HANDOVER_CONFIRM_WINDOW_MS window is open; null otherwise.
  handoverPendingBy: BookingRole | null;
  handoverPendingUntil: string | null;
  // The customer's preferred pickup day (YYYY-MM-DD); null = agree over text.
  preferredPickupDate: string | null;
  // The pickup address: in person only, once contact details are revealed.
  pickupAddress: string | null;
  rentalFeeCzk: number;
  commissionCzk: number;
  lenderPayoutCzk: number;
  packetaCustomerPickupPointId: string | null;
  packetaCustomerPickupPointName: string | null;
  // The drop-off barcode is shown only to the lender, the return barcode only to the customer.
  packetaDropoffBarcode: string | null;
  packetaReturnBarcode: string | null;
  canDownloadDropoffLabel: boolean;
  canDownloadReturnLabel: boolean;
  // The mock-Packeta step the viewer may press now (demo mode); null otherwise.
  parcelSimulation: ParcelSimulationStep | null;
  // The customer's review, shown to both; canReview: completed, within the window, not yet rated.
  review: { rating: number; comment: string | null; createdAt: string } | null;
  canReview: boolean;
  item: {
    id: string;
    title: string;
    pricePerDayCzk: number;
    photoUrl: string | null;
    handoverMethod: ItemHandoverMethod;
  };
  counterparty: {
    id: string;
    name: string | null;
    email: string | null;
    phoneNumber: string | null;
  };
}

// Contact details are shared only while a handover is actually happening (paid to returning).
const CONTACT_REVEAL_STATUSES: readonly string[] = ["paid", "handed_over", "active", "returning"];

function contactFields(booking: BookingRow, counterparty: UserRow) {
  const canRevealContact = CONTACT_REVEAL_STATUSES.includes(booking.status);
  return {
    email: canRevealContact ? counterparty.email : null,
    phoneNumber: canRevealContact ? counterparty.phoneNumber : null,
  };
}

function pickupFields(booking: BookingRow, item: ItemRow) {
  const showAddress = CONTACT_REVEAL_STATUSES.includes(booking.status) && item.handoverMethod !== "box_fitting";
  return {
    preferredPickupDate: booking.preferredPickupDate,
    pickupAddress: showAddress ? item.pickupAddress : null,
  };
}

function pricingFields(booking: BookingRow) {
  return {
    rentalFeeCzk: booking.rentalFeeCzk,
    commissionCzk: booking.commissionCzk,
    lenderPayoutCzk: booking.rentalFeeCzk - booking.commissionCzk,
  };
}

// Only the deadline of the current state is shown.
function deadline(booking: BookingRow, handoverMethod: ItemHandoverMethod): string | null {
  if (booking.status === "pending") return new Date(booking.createdAt.getTime() + DECISION_WINDOW_MS).toISOString();
  if (booking.status === "awaiting_payment" && booking.acceptedAt) {
    return new Date(booking.acceptedAt.getTime() + PAYMENT_WINDOW_MS).toISOString();
  }
  if (booking.status === "paid" && booking.paidAt)
    return computeHandoverDeadline(booking.paidAt, handoverMethod).toISOString();
  return null;
}

function packetaFields(booking: BookingRow, packets: PacketRow[], viewerId: string) {
  const isLender = viewerId === booking.lenderId;
  const isCustomer = viewerId === booking.customerId;
  const dropoff = packets.find((packet) => packet.leg === "dropoff");
  const ret = packets.find((packet) => packet.leg === "return");
  return {
    packetaCustomerPickupPointId: dropoff?.pointId ?? null,
    packetaCustomerPickupPointName: dropoff?.pointName ?? null,
    packetaDropoffBarcode: isLender && booking.status === "paid" ? (dropoff?.barcode ?? null) : null,
    packetaReturnBarcode: isCustomer && booking.status === "active" ? (ret?.barcode ?? null) : null,
    canDownloadDropoffLabel: isLender && booking.status === "paid" && (dropoff?.packetId ?? null) !== null,
    canDownloadReturnLabel: isCustomer && booking.status === "active" && (ret?.packetId ?? null) !== null,
  };
}

function reviewFields(booking: BookingRow, review: ReviewRow | undefined, viewerId: string) {
  return {
    review: review
      ? { rating: review.rating, comment: review.comment, createdAt: review.createdAt.toISOString() }
      : null,
    canReview: viewerId === booking.customerId && !review && reviewWindowOpen(booking),
  };
}

function handoverPendingFields(booking: BookingRow) {
  const until =
    booking.status === "paid" && booking.handoverPendingAt
      ? booking.handoverPendingAt.getTime() + HANDOVER_CONFIRM_WINDOW_MS
      : null;
  const open = until !== null && until > Date.now();
  return {
    handoverPendingBy: open ? booking.handoverPendingBy : null,
    handoverPendingUntil: open ? new Date(until).toISOString() : null,
  };
}

// The one mapper behind toPublicBooking(s), so the per-status and per-viewer rules live in one place.
function toPublicBookingFields(
  booking: BookingRow,
  packets: PacketRow[],
  item: ItemRow,
  photoUrl: string | null,
  counterparty: UserRow,
  review: ReviewRow | undefined,
  viewerId: string,
  mockStatuses: MockStatusByLeg,
): PublicBooking {
  return {
    id: booking.id,
    status: booking.status,
    rentalDays: booking.rentalDays,
    paidAt: booking.paidAt?.toISOString() ?? null,
    pickedUpAt: booking.pickedUpAt?.toISOString() ?? null,
    dueAt: booking.dueAt?.toISOString() ?? null,
    closeReason: booking.closeReason,
    needsAttention: booking.needsAttentionAt !== null,
    problemReported: booking.needsAttentionAt !== null && isProblemReport(booking.needsAttentionReason),
    overdue: booking.status === "active" && booking.dueAt !== null && Date.now() > booking.dueAt.getTime(),
    deadline: deadline(booking, item.handoverMethod),
    ...handoverPendingFields(booking),
    ...pickupFields(booking, item),
    ...pricingFields(booking),
    ...packetaFields(booking, packets, viewerId),
    parcelSimulation: nextSimulationStep(booking, item.handoverMethod, viewerId, mockStatuses),
    ...reviewFields(booking, review, viewerId),
    item: {
      id: item.id,
      title: item.title,
      pricePerDayCzk: item.pricePerDayCzk,
      photoUrl,
      handoverMethod: item.handoverMethod,
    },
    counterparty: {
      id: counterparty.id,
      name: counterparty.name,
      ...contactFields(booking, counterparty),
    },
  };
}

export async function toPublicBooking(
  db: typeof dbType,
  booking: BookingRow,
  viewerId: string,
): Promise<PublicBooking> {
  const [item] = await db.select().from(items).where(eq(items.id, booking.itemId));
  const [coverPhoto] = await db
    .select()
    .from(itemPhotos)
    .where(eq(itemPhotos.itemId, booking.itemId))
    .orderBy(asc(itemPhotos.position))
    .limit(1);

  const counterpartyId = viewerId === booking.lenderId ? booking.customerId : booking.lenderId;
  const [counterparty] = await db.select().from(users).where(eq(users.id, counterpartyId));
  const packets = await db.select().from(bookingPackets).where(eq(bookingPackets.bookingId, booking.id));
  const [review] = await db.select().from(reviews).where(eq(reviews.bookingId, booking.id));
  const mockStatuses = await loadMockStatuses(db, booking.id);

  return toPublicBookingFields(
    booking,
    packets,
    item,
    coverPhoto?.url ?? null,
    counterparty,
    review,
    viewerId,
    mockStatuses,
  );
}

export async function toPublicBookings(
  db: typeof dbType,
  bookingRows: BookingRow[],
  viewerId: string,
): Promise<PublicBooking[]> {
  if (bookingRows.length === 0) return [];

  const itemIds = [...new Set(bookingRows.map((booking) => booking.itemId))];
  const counterpartyIds = [
    ...new Set(bookingRows.map((booking) => (viewerId === booking.lenderId ? booking.customerId : booking.lenderId))),
  ];

  const bookingIds = bookingRows.map((booking) => booking.id);
  const [allItems, allPhotos, counterpartyRows, packetRows, reviewRows, mockRows] = await Promise.all([
    db.select().from(items).where(inArray(items.id, itemIds)),
    db.select().from(itemPhotos).where(inArray(itemPhotos.itemId, itemIds)),
    db.select().from(users).where(inArray(users.id, counterpartyIds)),
    db.select().from(bookingPackets).where(inArray(bookingPackets.bookingId, bookingIds)),
    db.select().from(reviews).where(inArray(reviews.bookingId, bookingIds)),
    db.select().from(mockPackets).where(inArray(mockPackets.bookingId, bookingIds)),
  ]);

  const itemById = new Map(allItems.map((item) => [item.id, item]));

  const coverPhotos = coverPhotoByItem(allPhotos);

  const counterpartyById = new Map(counterpartyRows.map((user) => [user.id, user]));
  const reviewByBooking = new Map(reviewRows.map((review) => [review.bookingId, review]));

  return bookingRows.map((booking) => {
    const item = itemById.get(booking.itemId)!;
    const counterpartyId = viewerId === booking.lenderId ? booking.customerId : booking.lenderId;
    const counterparty = counterpartyById.get(counterpartyId)!;
    const packets = packetRows.filter((packet) => packet.bookingId === booking.id);
    const mockStatuses = mockStatusesFromRows(mockRows.filter((row) => row.bookingId === booking.id));
    return toPublicBookingFields(
      booking,
      packets,
      item,
      coverPhotos.get(item.id) ?? null,
      counterparty,
      reviewByBooking.get(booking.id),
      viewerId,
      mockStatuses,
    );
  });
}
