import { describe, it, expect, beforeEach, afterAll } from "vitest";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { createApp } from "../app.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { registerAsLender, registerAsClient, validItemBody } from "../test-helpers/items.js";
import { createPaidBooking } from "../test-helpers/bookings.js";
import { bookings, mockPackets } from "../db/schema.js";
import { FakePaymentProvider } from "../payments/fake-payment-provider.js";
import { MockPacketProvider } from "../packeta/mock-packet-provider.js";
import { runSweep } from "../jobs/sweeper.js";
import type { Mailer } from "../mail/mailer.js";

class FakeMailer implements Mailer {
  async sendEmail(): Promise<void> {}
}

let counter = 0;

describe("POST /bookings/:id/simulate-parcel", () => {
  let paymentProvider: FakePaymentProvider;
  let packetProvider: MockPacketProvider;
  let mailer: FakeMailer;
  let app: ReturnType<typeof createApp>;
  let lender: string[];
  let customer: string[];
  let bookingId: string;

  const deps = () => ({ db: testDb, provider: paymentProvider, mailer, packetProvider });
  const press = (id: string, cookie: string[]) =>
    request(app).post(`/api/v1/bookings/${id}/simulate-parcel`).set("Cookie", cookie);
  const sweep = () => runSweep(deps());

  async function legStatus(leg: "dropoff" | "return") {
    const [row] = await testDb
      .select()
      .from(mockPackets)
      .where(and(eq(mockPackets.bookingId, bookingId), eq(mockPackets.leg, leg)));
    return row?.status;
  }
  async function bookingStatus() {
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    return row!.status;
  }
  async function simulationFor(cookie: string[]) {
    const res = await request(app).get("/api/v1/bookings/mine").set("Cookie", cookie);
    const incoming = await request(app).get("/api/v1/bookings/incoming").set("Cookie", cookie);
    const all = [...res.body.bookings, ...incoming.body.bookings];
    return all.find((b: { id: string }) => b.id === bookingId).parcelSimulation;
  }

  // Paid parcel booking; the sweep creates the mock drop-off packet.
  async function setup(method = "box_fitting") {
    lender = await registerAsLender(app, `lender-${++counter}@example.com`);
    const itemRes = await request(app)
      .post("/api/v1/items")
      .set("Cookie", lender)
      .send({ ...validItemBody, handoverMethod: method });
    customer = await registerAsClient(app, `client-${++counter}@example.com`);
    ({ bookingId } = await createPaidBooking(app, itemRes.body.item.id, customer, lender, paymentProvider));
    await sweep();
  }

  // Walks the booking forward to a state using the endpoint and the sweep.
  async function advanceTo(target: "handed_over" | "active" | "returning") {
    await press(bookingId, lender);
    await sweep();
    if (target === "handed_over") return;
    await press(bookingId, customer);
    await sweep();
    if (target === "active") return;
    await press(bookingId, customer);
    await sweep();
  }

  beforeEach(async () => {
    await truncateAllTables();
    paymentProvider = new FakePaymentProvider();
    packetProvider = new MockPacketProvider(testDb);
    mailer = new FakeMailer();
    app = createApp({ db: testDb, paymentProvider, mailer, packetProvider });
  });
  afterAll(closeTestDb);

  it("lender drops off a paid parcel booking", async () => {
    await setup();
    const res = await press(bookingId, lender);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ step: "dropoff_dropped" });
    expect(await legStatus("dropoff")).toBe(2);
  });

  it("customer collects after handed_over", async () => {
    await setup();
    await advanceTo("handed_over");
    expect(await bookingStatus()).toBe("handed_over");
    const res = await press(bookingId, customer);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ step: "dropoff_collected" });
    expect(await legStatus("dropoff")).toBe(7);
  });

  it("customer drops the return when active", async () => {
    await setup();
    await advanceTo("active");
    expect(await bookingStatus()).toBe("active");
    const res = await press(bookingId, customer);
    expect(res.body).toEqual({ step: "return_dropped" });
    expect(await legStatus("return")).toBe(2);
  });

  it("lender confirms the return arrived when returning", async () => {
    await setup();
    await advanceTo("returning");
    expect(await bookingStatus()).toBe("returning");
    const res = await press(bookingId, lender);
    expect(res.body).toEqual({ step: "return_arrived" });
    expect(await legStatus("return")).toBe(5);
  });

  it("second press before the sweep is 409 already_simulated and changes nothing", async () => {
    await setup();
    await press(bookingId, lender);
    const second = await press(bookingId, lender);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe("already_simulated");
    expect(await legStatus("dropoff")).toBe(2);
    expect(await bookingStatus()).toBe("paid");
  });

  it("wrong party, stranger and in-person are refused with nothing written", async () => {
    await setup();
    const wrong = await press(bookingId, customer);
    expect(wrong.status).toBe(409);
    expect(wrong.body.code).toBe("already_simulated");
    const stranger = await press(bookingId, await registerAsClient(app, "stranger@example.com"));
    expect(stranger.status).toBe(403);
    expect(await legStatus("dropoff")).toBe(1);

    await setup("oversized_hazmat");
    const inPerson = await press(bookingId, lender);
    expect(inPerson.status).toBe(409);
    expect(inPerson.body.code).toBe("not_parcel");
  });

  it("a flagged booking offers no step and the endpoint answers 409", async () => {
    await setup();
    await testDb
      .update(bookings)
      .set({ needsAttentionAt: new Date(), needsAttentionReason: "test" })
      .where(eq(bookings.id, bookingId));
    const res = await press(bookingId, lender);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("already_simulated");
    expect(await simulationFor(lender)).toBeNull();
    expect(await legStatus("dropoff")).toBe(1);
  });

  it("the booking list shows the step to the party who may press it", async () => {
    await setup();
    expect(await simulationFor(lender)).toBe("dropoff_dropped");
    expect(await simulationFor(customer)).toBeNull();
    await advanceTo("handed_over");
    expect(await simulationFor(customer)).toBe("dropoff_collected");
    expect(await simulationFor(lender)).toBeNull();
  });

  it("runs end to end with the sweep", async () => {
    await setup();
    await press(bookingId, lender);
    await sweep();
    expect(await bookingStatus()).toBe("handed_over");
    await press(bookingId, customer);
    await sweep();
    expect(await bookingStatus()).toBe("active");
    await press(bookingId, customer);
    await sweep();
    expect(await bookingStatus()).toBe("returning");
    await press(bookingId, lender);
    await sweep();
    expect(await bookingStatus()).toBe("completed");
  });

  it("a paid cancel after the simulated drop-off is 409", async () => {
    await setup();
    await press(bookingId, lender);
    const res = await request(app).post(`/api/v1/bookings/${bookingId}/cancel`).set("Cookie", customer);
    expect(res.status).toBe(409);
    expect(await bookingStatus()).toBe("paid");
  });
});
