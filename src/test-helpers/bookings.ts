import request from "supertest";
import { and, eq } from "drizzle-orm";
import type { createApp } from "../app.js";
import { testDb } from "./db.js";
import { bookingPackets, bookingPayments } from "../db/schema.js";
import type { FakePaymentProvider } from "../payments/fake-payment-provider.js";
import { TEST_CUSTOMER_PICKUP_POINT_ID } from "./items.js";

// `extra` overrides the defaults below (undefined keys are dropped by supertest's JSON body).
export async function requestBooking(
  app: ReturnType<typeof createApp>,
  itemId: string,
  customerCookie: string[],
  days = 3,
  extra: Record<string, unknown> = {},
) {
  return request(app)
    .post(`/api/v1/items/${itemId}/bookings`)
    .set("Cookie", customerCookie)
    .send({ days, packetaCustomerPickupPointId: TEST_CUSTOMER_PICKUP_POINT_ID, ...extra });
}

// lender accepts a pending booking (pending -> awaiting_payment).
export async function acceptBooking(app: ReturnType<typeof createApp>, bookingId: string, lenderCookie: string[]) {
  return request(app).post(`/api/v1/bookings/${bookingId}/accept`).set("Cookie", lenderCookie);
}

// The customer pays the way the real flow does: POST /checkout, pay on the fake Stripe page,
// then confirm-payment. `paymentProvider` must be the app's FakePaymentProvider.
export async function payBooking(
  app: ReturnType<typeof createApp>,
  bookingId: string,
  customerCookie: string[],
  paymentProvider: FakePaymentProvider,
) {
  const checkout = await request(app).post(`/api/v1/bookings/${bookingId}/checkout`).set("Cookie", customerCookie);
  if (checkout.status !== 200) {
    throw new Error(`payBooking: POST /checkout returned ${checkout.status}: ${JSON.stringify(checkout.body)}`);
  }
  const sessionId = (await paymentRow(bookingId)).stripeCheckoutSessionId;
  if (!sessionId) throw new Error("payBooking: no checkout session stored after POST /checkout");
  paymentProvider.completeSession(sessionId);
  const confirmed = await request(app)
    .post(`/api/v1/bookings/${bookingId}/confirm-payment`)
    .set("Cookie", customerCookie);
  return { checkout, confirmed, sessionId };
}

// request + accept + pay, ending in status "paid". `days`/`extra`
// are passed to requestBooking.
export async function createPaidBooking(
  app: ReturnType<typeof createApp>,
  itemId: string,
  customerCookie: string[],
  lenderCookie: string[],
  paymentProvider: FakePaymentProvider,
  days = 3,
  extra: Record<string, unknown> = {},
) {
  const requested = await requestBooking(app, itemId, customerCookie, days, extra);
  if (requested.status !== 201) {
    throw new Error(`createPaidBooking: request returned ${requested.status}: ${JSON.stringify(requested.body)}`);
  }
  const bookingId = requested.body.booking.id as string;
  const accepted = await acceptBooking(app, bookingId, lenderCookie);
  if (accepted.status !== 200) {
    throw new Error(`createPaidBooking: accept returned ${accepted.status}: ${JSON.stringify(accepted.body)}`);
  }
  const { checkout, confirmed, sessionId } = await payBooking(app, bookingId, customerCookie, paymentProvider);
  return { bookingId, requested, accepted, checkout, confirmed, sessionId };
}

type PacketLeg = "dropoff" | "return";

// A leg's packet row; a leg with no row reads as all-null.
const NO_PACKET = { pointId: null, pointName: null, packetId: null, status: null, barcode: null, error: null };

export async function packetRow(bookingId: string, leg: PacketLeg) {
  const [row] = await testDb
    .select()
    .from(bookingPackets)
    .where(and(eq(bookingPackets.bookingId, bookingId), eq(bookingPackets.leg, leg)));
  return row ?? NO_PACKET;
}

// Seeds a leg's packet columns, creating the leg's row if needed.
export async function setPacket(
  bookingId: string,
  leg: PacketLeg,
  values: Omit<Partial<typeof bookingPackets.$inferInsert>, "id" | "bookingId" | "leg">,
) {
  await testDb
    .insert(bookingPackets)
    .values({ bookingId, leg, ...values })
    .onConflictDoUpdate({ target: [bookingPackets.bookingId, bookingPackets.leg], set: values });
}

export async function paymentRow(bookingId: string) {
  const [row] = await testDb.select().from(bookingPayments).where(eq(bookingPayments.bookingId, bookingId));
  return row!;
}

// Seeds the booking's payment columns (its row always exists).
export async function setPayment(
  bookingId: string,
  values: Omit<Partial<typeof bookingPayments.$inferInsert>, "bookingId">,
) {
  await testDb.update(bookingPayments).set(values).where(eq(bookingPayments.bookingId, bookingId));
}

// In person: lender taps, then the customer confirms within the window -> active.
export async function completeHandover(
  app: ReturnType<typeof createApp>,
  bookingId: string,
  lenderCookie: string[],
  customerCookie: string[],
) {
  const first = await request(app).post(`/api/v1/bookings/${bookingId}/handover`).set("Cookie", lenderCookie);
  if (first.status !== 200)
    throw new Error(`completeHandover: first tap ${first.status}: ${JSON.stringify(first.body)}`);
  const second = await request(app).post(`/api/v1/bookings/${bookingId}/handover`).set("Cookie", customerCookie);
  if (second.status !== 200 || second.body.booking.status !== "active") {
    throw new Error(`completeHandover: second tap ${second.status}: ${JSON.stringify(second.body)}`);
  }
  return second;
}
