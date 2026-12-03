import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import { rm, mkdtemp, readdir } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../app.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { items, users, itemPhotos, bookings, bookingPackets, reviews } from "../db/schema.js";
import { OUT_STATUSES } from "../bookings/statuses.js";
import { LocalFileStorage } from "../storage/photo-storage.js";
import { FakePaymentProvider } from "../payments/fake-payment-provider.js";
import type { Mailer } from "../mail/mailer.js";
import {
  TEST_CUSTOMER_PICKUP_POINT_ID,
  registerAsLender,
  registerAsClient,
  validItemBody,
} from "../test-helpers/items.js";
import { packetRow, paymentRow, requestBooking } from "../test-helpers/bookings.js";
import { pickupDateRange } from "../bookings/pickup-date.js";

// Photo uploads are checked by their first bytes, so test files need a real
// image signature in front of the filler.
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function jpegBytes(tag = ""): Buffer {
  return Buffer.concat([JPEG_SIGNATURE, Buffer.from(`fake-image-bytes${tag}`)]);
}

class FakeMailer implements Mailer {
  sent: { to: string; subject: string; html: string }[] = [];

  async sendEmail(to: string, subject: string, html: string): Promise<void> {
    this.sent.push({ to, subject, html });
  }
}

// Sets a booking directly to an OUT status (e.g. "active"), skipping accept, payment and handover.
async function markOut(bookingId: string, status: (typeof OUT_STATUSES)[number] = "active"): Promise<void> {
  await testDb.update(bookings).set({ status, updatedAt: new Date() }).where(eq(bookings.id, bookingId));
}

describe("POST /items", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("creates an item for a lender and returns it with an empty photos array", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);

    const res = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    expect(res.status).toBe(201);
    expect(res.body.item).toMatchObject({
      title: "Cordless Drill",
      category: "power_tools",
      pricePerDayCzk: 150,
      status: "available",
      handoverMethod: "box_fitting",
      location: "Brno-střed",
      photos: [],
      availability: "available",
      dueAt: null,
    });
    expect(res.body.item.id).toBeTypeOf("string");
  });

  it("rejects with 403 when the caller is a client, not a lender", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsClient(app);

    const res = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    expect(res.status).toBe(403);
  });

  it("rejects with 401 when there is no session", async () => {
    const app = createApp({ db: testDb });
    const res = await request(app).post("/api/v1/items").send(validItemBody);
    expect(res.status).toBe(401);
  });

  it("rejects an invalid category with 400", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);

    const res = await request(app)
      .post("/api/v1/items")
      .set("Cookie", cookie)
      .send({ ...validItemBody, category: "electronics" });

    expect(res.status).toBe(400);
  });

  it("rejects a pricePerDayCzk above the upper bound with 400", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);

    const res = await request(app)
      .post("/api/v1/items")
      .set("Cookie", cookie)
      .send({ ...validItemBody, pricePerDayCzk: 100001 });

    expect(res.status).toBe(400);
  });

  it("accepts a pricePerDayCzk at the upper bound", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);

    const res = await request(app)
      .post("/api/v1/items")
      .set("Cookie", cookie)
      .send({ ...validItemBody, pricePerDayCzk: 100000 });

    expect(res.status).toBe(201);
    expect(res.body.item.pricePerDayCzk).toBe(100000);
  });

  it("rejects a pricePerDayCzk below the 8 Kč floor with 400", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);

    const res = await request(app)
      .post("/api/v1/items")
      .set("Cookie", cookie)
      .send({ ...validItemBody, pricePerDayCzk: 7 });

    expect(res.status).toBe(400);
  });

  it("accepts a pricePerDayCzk exactly at the 8 Kč floor", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);

    const res = await request(app)
      .post("/api/v1/items")
      .set("Cookie", cookie)
      .send({ ...validItemBody, pricePerDayCzk: 8 });

    expect(res.status).toBe(201);
    expect(res.body.item.pricePerDayCzk).toBe(8);
  });

  it("rejects with 403 connect_required when the lender hasn't enabled payouts, then allows it once enabled", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app, "not-payout-ready@example.com");
    await testDb
      .update(users)
      .set({ stripePayoutsEnabled: false })
      .where(eq(users.email, "not-payout-ready@example.com"));

    const blockedRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    expect(blockedRes.status).toBe(403);
    expect(blockedRes.body.code).toBe("connect_required");

    await testDb
      .update(users)
      .set({ stripePayoutsEnabled: true })
      .where(eq(users.email, "not-payout-ready@example.com"));

    const allowedRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    expect(allowedRes.status).toBe(201);
  });
});

describe("GET /items/mine", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("returns only the caller's own items, any status", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app, "mine-lender@example.com");
    await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const otherCookie = await registerAsLender(app, "other-lender@example.com");
    await request(app).post("/api/v1/items").set("Cookie", otherCookie).send(validItemBody);

    const res = await request(app).get("/api/v1/items/mine").set("Cookie", cookie);

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].title).toBe("Cordless Drill");
  });

  it("rejects with 401 when there is no session", async () => {
    const app = createApp({ db: testDb });
    const res = await request(app).get("/api/v1/items/mine");
    expect(res.status).toBe(401);
  });

  it("still shows an out item to its owner, with availability out", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app, "mine-out-lender@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app, "mine-out-client@example.com");
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    await markOut(bookingRes.body.booking.id);

    const res = await request(app).get("/api/v1/items/mine").set("Cookie", lenderCookie);

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].availability).toBe("out");
  });
});

describe("GET /items/:id", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("returns 401 without a session", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const res = await request(app).get(`/api/v1/items/${createRes.body.item.id}`);

    expect(res.status).toBe(401);
  });

  it("returns an available item to a logged-in user who is not the owner", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const viewerCookie = await registerAsClient(app);
    const res = await request(app).get(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", viewerCookie);

    expect(res.status).toBe(200);
    expect(res.body.item.title).toBe("Cordless Drill");
    expect(res.body.item.availability).toBe("available");
    expect(res.body.item.commissionRate).toBe(0.1);
  });

  it("returns 404 for a non-existent id", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsClient(app);
    const res = await request(app).get("/api/v1/items/00000000-0000-0000-0000-000000000000").set("Cookie", cookie);
    expect(res.status).toBe(404);
  });

  it("returns 404 for a malformed id", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsClient(app);
    const res = await request(app).get("/api/v1/items/not-a-uuid").set("Cookie", cookie);
    expect(res.status).toBe(404);
  });

  it("returns 404 for a maintenance item viewed by a non-owner", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    await testDb.update(items).set({ status: "maintenance" }).where(eq(items.id, createRes.body.item.id));

    const viewerCookie = await registerAsClient(app);
    const res = await request(app).get(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", viewerCookie);
    expect(res.status).toBe(404);
  });

  it("returns a maintenance item to its owner", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    await testDb.update(items).set({ status: "maintenance" }).where(eq(items.id, createRes.body.item.id));

    const res = await request(app).get(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", cookie);
    expect(res.status).toBe(200);
    expect(res.body.item.status).toBe("maintenance");
  });

  it("still returns an out item (direct link), with availability out — safety net", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app, "detail-out-lender@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app, "detail-out-client@example.com");
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    await markOut(bookingRes.body.booking.id);

    const res = await request(app).get(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", clientCookie);

    expect(res.status).toBe(200);
    expect(res.body.item.availability).toBe("out");
  });

  it("returns dueAt only while the booking is active, not once it is returning", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app, "due-lender@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app, "due-client@example.com");
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    const dueAt = new Date("2026-10-05T10:00:00Z");
    await testDb.update(bookings).set({ dueAt }).where(eq(bookings.id, bookingRes.body.booking.id));

    await markOut(bookingRes.body.booking.id, "active");
    const activeRes = await request(app).get(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", clientCookie);
    expect(activeRes.body.item.dueAt).toBe(dueAt.toISOString());

    await markOut(bookingRes.body.booking.id, "returning");
    const returningRes = await request(app).get(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", clientCookie);
    expect(returningRes.body.item.availability).toBe("out");
    expect(returningRes.body.item.dueAt).toBeNull();
    const listRes = await request(app).get("/api/v1/items/mine").set("Cookie", lenderCookie);
    expect(listRes.body.items[0].dueAt).toBeNull();
  });
});

describe("GET /items", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("returns only available items matching a text query", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    await request(app)
      .post("/api/v1/items")
      .set("Cookie", cookie)
      .send({
        ...validItemBody,
        title: "Lawn Mower",
        description: "Petrol-powered lawn mower for medium gardens.",
        category: "garden",
      });

    const res = await request(app).get("/api/v1/items").query({ q: "Drill" });

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].title).toBe("Cordless Drill");
    expect(res.body.total).toBe(1);
  });

  it("filters by category", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    await request(app)
      .post("/api/v1/items")
      .set("Cookie", cookie)
      .send({ ...validItemBody, title: "Lawn Mower", category: "garden" });

    const res = await request(app).get("/api/v1/items").query({ category: "garden" });

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].category).toBe("garden");
  });

  it("filters by multiple categories", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody); // power_tools
    await request(app)
      .post("/api/v1/items")
      .set("Cookie", cookie)
      .send({ ...validItemBody, title: "Lawn Mower", category: "garden" });
    await request(app)
      .post("/api/v1/items")
      .set("Cookie", cookie)
      .send({ ...validItemBody, title: "Mop", category: "cleaning" });

    const res = await request(app)
      .get("/api/v1/items")
      .query({ category: ["power_tools", "garden"] });

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(2);
    const titles = res.body.items.map((item: { title: string }) => item.title).sort();
    expect(titles).toEqual(["Cordless Drill", "Lawn Mower"]);
  });

  it("filters by price range", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    await request(app)
      .post("/api/v1/items")
      .set("Cookie", cookie)
      .send({ ...validItemBody, title: "Premium Drill", pricePerDayCzk: 500 });

    const res = await request(app).get("/api/v1/items").query({ minPrice: 300 });

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].title).toBe("Premium Drill");
  });

  it("excludes non-available (maintenance/retired) items", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    await testDb.update(items).set({ status: "maintenance" }).where(eq(items.id, createRes.body.item.id));

    const res = await request(app).get("/api/v1/items");

    expect(res.body.items).toHaveLength(0);
  });

  it("paginates with limit and offset", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    for (let i = 0; i < 3; i++) {
      await request(app)
        .post("/api/v1/items")
        .set("Cookie", cookie)
        .send({ ...validItemBody, title: `Drill ${i}` });
    }

    const res = await request(app).get("/api/v1/items").query({ limit: 2, offset: 1 });

    expect(res.body.items).toHaveLength(2);
    expect(res.body.total).toBe(3);
  });

  it("treats a literal % in the query as a literal character, not a wildcard", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const res = await request(app).get("/api/v1/items").query({ q: "%" });

    expect(res.body.items).toHaveLength(0);
  });

  // Out items are hidden from search results, but still reachable via
  // /items/:id and /items/mine (covered above).
  it("hides an out item from search and drops total by one, then it reappears once the booking closes", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app, "search-out-lender@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app, "search-out-client@example.com");
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    const bookingId = bookingRes.body.booking.id as string;

    await markOut(bookingId, "awaiting_payment");
    const outRes = await request(app).get("/api/v1/items").query({ q: "Drill" });
    expect(outRes.body.items).toHaveLength(0);
    expect(outRes.body.total).toBe(0);

    await testDb.update(bookings).set({ status: "completed" }).where(eq(bookings.id, bookingId));
    const backRes = await request(app).get("/api/v1/items").query({ q: "Drill" });
    expect(backRes.body.items).toHaveLength(1);
    expect(backRes.body.total).toBe(1);
  });

  // A lender who can't be paid can't take bookings, so their items are
  // hidden from search until payouts work again.
  it("hides items whose lender's payouts are off, and shows them again once payouts are back", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app, "search-payouts-lender@example.com");
    await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);

    await testDb
      .update(users)
      .set({ stripePayoutsEnabled: false })
      .where(eq(users.email, "search-payouts-lender@example.com"));
    const hiddenRes = await request(app).get("/api/v1/items").query({ q: "Drill" });
    expect(hiddenRes.body.items).toHaveLength(0);
    expect(hiddenRes.body.total).toBe(0);

    await testDb
      .update(users)
      .set({ stripePayoutsEnabled: true })
      .where(eq(users.email, "search-payouts-lender@example.com"));
    const backRes = await request(app).get("/api/v1/items").query({ q: "Drill" });
    expect(backRes.body.items).toHaveLength(1);
    expect(backRes.body.total).toBe(1);
  });

  it("keeps unrelated items with no booking visible in search alongside a mix", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app, "search-mix-lender@example.com");
    await request(app)
      .post("/api/v1/items")
      .set("Cookie", lenderCookie)
      .send({ ...validItemBody, title: "Untouched Drill" });

    const res = await request(app).get("/api/v1/items");

    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].availability).toBe("available");
  });
});

describe("PATCH /items/:id", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("updates fields for the owner", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const res = await request(app)
      .patch(`/api/v1/items/${createRes.body.item.id}`)
      .set("Cookie", cookie)
      .send({ title: "Cordless Drill (Updated)", pricePerDayCzk: 200 });

    expect(res.status).toBe(200);
    expect(res.body.item.title).toBe("Cordless Drill (Updated)");
    expect(res.body.item.pricePerDayCzk).toBe(200);
  });

  it("rejects a pricePerDayCzk above the upper bound with 400", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const res = await request(app)
      .patch(`/api/v1/items/${createRes.body.item.id}`)
      .set("Cookie", cookie)
      .send({ pricePerDayCzk: 100001 });

    expect(res.status).toBe(400);
  });

  it("rejects a pricePerDayCzk below the 8 Kč floor with 400", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const res = await request(app)
      .patch(`/api/v1/items/${createRes.body.item.id}`)
      .set("Cookie", cookie)
      .send({ pricePerDayCzk: 7 });

    expect(res.status).toBe(400);
  });

  it("ignores a status field: pausing goes through POST /pause", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const res = await request(app)
      .patch(`/api/v1/items/${createRes.body.item.id}`)
      .set("Cookie", cookie)
      .send({ status: "maintenance", title: "Renamed" });

    expect(res.status).toBe(200);
    expect(res.body.item.title).toBe("Renamed");
    expect(res.body.item.status).toBe("available");
  });

  it("rejects with 403 when the caller doesn't own the item", async () => {
    const app = createApp({ db: testDb });
    const ownerCookie = await registerAsLender(app, "owner@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", ownerCookie).send(validItemBody);

    const otherCookie = await registerAsLender(app, "other@example.com");
    const res = await request(app)
      .patch(`/api/v1/items/${createRes.body.item.id}`)
      .set("Cookie", otherCookie)
      .send({ title: "Hijacked" });

    expect(res.status).toBe(403);
  });

  it("rejects with 404 for a non-existent item", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    const res = await request(app)
      .patch("/api/v1/items/00000000-0000-0000-0000-000000000000")
      .set("Cookie", cookie)
      .send({ title: "Ghost" });
    expect(res.status).toBe(404);
  });

  describe("handoverMethod lock while a booking is live", () => {
    it("rejects changing handoverMethod with 409 while the item has a pending request", async () => {
      const app = createApp({ db: testDb });
      const lenderCookie = await registerAsLender(app, "handover-lock-pending-lender@example.com");
      const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
      const clientCookie = await registerAsClient(app, "handover-lock-pending-client@example.com");
      await requestBooking(app, createRes.body.item.id, clientCookie);

      const res = await request(app)
        .patch(`/api/v1/items/${createRes.body.item.id}`)
        .set("Cookie", lenderCookie)
        .send({ handoverMethod: "oversized_hazmat" });

      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        error: "Can't change the handover method while this item has an open request or booking",
        code: "handover_method_locked",
      });
    });

    it("rejects changing handoverMethod with 409 while the item has an out (e.g. active) booking", async () => {
      const app = createApp({ db: testDb });
      const lenderCookie = await registerAsLender(app, "handover-lock-out-lender@example.com");
      const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
      const clientCookie = await registerAsClient(app, "handover-lock-out-client@example.com");
      const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
      await markOut(bookingRes.body.booking.id);

      const res = await request(app)
        .patch(`/api/v1/items/${createRes.body.item.id}`)
        .set("Cookie", lenderCookie)
        .send({ handoverMethod: "oversized_hazmat" });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe("handover_method_locked");
    });

    it("allows changing handoverMethod when there is no live booking", async () => {
      const app = createApp({ db: testDb });
      const lenderCookie = await registerAsLender(app, "handover-unlocked-lender@example.com");
      const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);

      const res = await request(app)
        .patch(`/api/v1/items/${createRes.body.item.id}`)
        .set("Cookie", lenderCookie)
        .send({ handoverMethod: "oversized_hazmat" });

      expect(res.status).toBe(200);
      expect(res.body.item.handoverMethod).toBe("oversized_hazmat");
    });

    it("allows editing other fields while a booking is live, as long as handoverMethod isn't changed", async () => {
      const app = createApp({ db: testDb });
      const lenderCookie = await registerAsLender(app, "handover-lock-other-fields-lender@example.com");
      const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
      const clientCookie = await registerAsClient(app, "handover-lock-other-fields-client@example.com");
      await requestBooking(app, createRes.body.item.id, clientCookie);

      const res = await request(app)
        .patch(`/api/v1/items/${createRes.body.item.id}`)
        .set("Cookie", lenderCookie)
        .send({ title: "Still editable", pricePerDayCzk: 175 });

      expect(res.status).toBe(200);
      expect(res.body.item.title).toBe("Still editable");
      expect(res.body.item.pricePerDayCzk).toBe(175);
    });

    it("allows re-sending the same handoverMethod value while a booking is live (not a real change)", async () => {
      const app = createApp({ db: testDb });
      const lenderCookie = await registerAsLender(app, "handover-lock-same-value-lender@example.com");
      const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
      const clientCookie = await registerAsClient(app, "handover-lock-same-value-client@example.com");
      await requestBooking(app, createRes.body.item.id, clientCookie);

      const res = await request(app)
        .patch(`/api/v1/items/${createRes.body.item.id}`)
        .set("Cookie", lenderCookie)
        .send({ handoverMethod: validItemBody.handoverMethod });

      expect(res.status).toBe(200);
    });
  });
});

describe("DELETE /items/:id (retire)", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("retires the item for its owner", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const res = await request(app).delete(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", cookie);

    expect(res.status).toBe(200);
    expect(res.body.item.status).toBe("retired");
  });

  it("still shows the retired item to its owner via /items/mine", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    await request(app).delete(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", cookie);

    const res = await request(app).get("/api/v1/items/mine").set("Cookie", cookie);

    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].status).toBe("retired");
  });

  it("404s a retired item for a non-owner", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    await request(app).delete(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", cookie);

    const viewerCookie = await registerAsClient(app);
    const res = await request(app).get(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", viewerCookie);
    expect(res.status).toBe(404);
  });

  it("404s a repeat DELETE on an already-retired item", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    await request(app).delete(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", cookie);

    const res = await request(app).delete(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", cookie);
    expect(res.status).toBe(404);
  });

  it("rejects with 403 when the caller doesn't own the item", async () => {
    const app = createApp({ db: testDb });
    const ownerCookie = await registerAsLender(app, "owner2@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", ownerCookie).send(validItemBody);

    const otherCookie = await registerAsLender(app, "other2@example.com");
    const res = await request(app).delete(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", otherCookie);

    expect(res.status).toBe(403);
  });

  it("rejects retiring an out item with 409", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app, "retire-out-lender@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app, "retire-out-client@example.com");
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    await markOut(bookingRes.body.booking.id);

    const res = await request(app).delete(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", lenderCookie);

    expect(res.status).toBe(409);
  });

  it("allows retiring an item with a pending request, rejecting that request with item_withdrawn and emailing the customer", async () => {
    const mailer = new FakeMailer();
    const app = createApp({ db: testDb, mailer });
    const lenderCookie = await registerAsLender(app, "retire-pending-lender@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app, "retire-pending-client@example.com");
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie);
    const bookingId = bookingRes.body.booking.id as string;
    mailer.sent = [];

    const res = await request(app).delete(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", lenderCookie);

    expect(res.status).toBe(200);
    expect(res.body.item.status).toBe("retired");

    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    expect(row.status).toBe("rejected");
    expect(row.closeReason).toBe("item_withdrawn");

    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({ to: "retire-pending-client@example.com" });
  });
});

describe("POST /items/:id/pause and /resume", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  async function setupItem(mailer?: FakeMailer) {
    const app = createApp({ db: testDb, ...(mailer ? { mailer } : {}) });
    const lenderCookie = await registerAsLender(app, "pause-lender@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    return { app, lenderCookie, itemId: createRes.body.item.id as string };
  }

  it("pauses: hidden from search, 404 for others, can't be requested; resume brings it back", async () => {
    const { app, lenderCookie, itemId } = await setupItem();
    const clientCookie = await registerAsClient(app, "pause-client@example.com");

    const paused = await request(app).post(`/api/v1/items/${itemId}/pause`).set("Cookie", lenderCookie);
    expect(paused.status).toBe(200);
    expect(paused.body.item.status).toBe("maintenance");
    expect((await request(app).get("/api/v1/items")).body.total).toBe(0);
    expect((await request(app).get(`/api/v1/items/${itemId}`).set("Cookie", clientCookie)).status).toBe(404);
    expect((await requestBooking(app, itemId, clientCookie)).status).toBe(404);

    const resumed = await request(app).post(`/api/v1/items/${itemId}/resume`).set("Cookie", lenderCookie);
    expect(resumed.status).toBe(200);
    expect(resumed.body.item.status).toBe("available");
    expect((await request(app).get("/api/v1/items")).body.total).toBe(1);
    expect((await requestBooking(app, itemId, clientCookie)).status).toBe(201);
  });

  it("declines pending requests with item_withdrawn and emails each customer", async () => {
    const mailer = new FakeMailer();
    const { app, lenderCookie, itemId } = await setupItem(mailer);
    const clientCookie = await registerAsClient(app, "pause-pending@example.com");
    const bookingRes = await requestBooking(app, itemId, clientCookie);
    mailer.sent = [];

    await request(app).post(`/api/v1/items/${itemId}/pause`).set("Cookie", lenderCookie);

    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingRes.body.booking.id));
    expect(row.status).toBe("rejected");
    expect(row.closeReason).toBe("item_withdrawn");
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({ to: "pause-pending@example.com" });
  });

  it("409s pausing an out item and leaves the booking alone", async () => {
    const { app, lenderCookie, itemId } = await setupItem();
    const clientCookie = await registerAsClient(app, "pause-out@example.com");
    const bookingRes = await requestBooking(app, itemId, clientCookie);
    await markOut(bookingRes.body.booking.id);

    const res = await request(app).post(`/api/v1/items/${itemId}/pause`).set("Cookie", lenderCookie);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("This listing has an accepted booking or is out, so it can't be paused");
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, bookingRes.body.booking.id));
    expect(row.status).toBe("active");
  });

  it("409s a second pause and a resume of an item that isn't paused", async () => {
    const { app, lenderCookie, itemId } = await setupItem();

    expect((await request(app).post(`/api/v1/items/${itemId}/resume`).set("Cookie", lenderCookie)).status).toBe(409);
    await request(app).post(`/api/v1/items/${itemId}/pause`).set("Cookie", lenderCookie);
    const again = await request(app).post(`/api/v1/items/${itemId}/pause`).set("Cookie", lenderCookie);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("This listing is already paused");
  });

  it("403s a non-owner and 404s a retired item", async () => {
    const { app, lenderCookie, itemId } = await setupItem();
    const otherCookie = await registerAsLender(app, "pause-other@example.com");

    expect((await request(app).post(`/api/v1/items/${itemId}/pause`).set("Cookie", otherCookie)).status).toBe(403);
    await request(app).delete(`/api/v1/items/${itemId}`).set("Cookie", lenderCookie);
    expect((await request(app).post(`/api/v1/items/${itemId}/pause`).set("Cookie", lenderCookie)).status).toBe(404);
  });
});

describe("item photos", () => {
  let photoTestDir: string;
  let photoStorage: LocalFileStorage;

  beforeEach(async () => {
    await truncateAllTables();
    photoTestDir = await mkdtemp(path.join(tmpdir(), "lendly-photo-test-"));
    photoStorage = new LocalFileStorage(photoTestDir, 3000);
  });

  afterAll(async () => {
    await rm(photoTestDir, { recursive: true, force: true });
  });

  it("uploads a photo and includes it in the item's detail response", async () => {
    const app = createApp({ db: testDb, photoStorage });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const uploadRes = await request(app)
      .post(`/api/v1/items/${createRes.body.item.id}/photos`)
      .set("Cookie", cookie)
      .attach("photo", jpegBytes(), { filename: "drill.jpg", contentType: "image/jpeg" });

    expect(uploadRes.status).toBe(201);
    expect(uploadRes.body.item.photos).toHaveLength(1);
    expect(uploadRes.body.item.photos[0].url).toMatch(/^https?:\/\//);
    expect(uploadRes.body.item.photos[0].id).toBeTypeOf("string");
  });

  it("rejects a disallowed photo type with a clear 400", async () => {
    const app = createApp({ db: testDb, photoStorage });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const res = await request(app)
      .post(`/api/v1/items/${createRes.body.item.id}/photos`)
      .set("Cookie", cookie)
      .attach("photo", Buffer.from("GIF89a"), { filename: "x.gif", contentType: "image/gif" });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Photos must be JPEG, PNG or WebP");
  });

  it("accepts a real PNG", async () => {
    const app = createApp({ db: testDb, photoStorage });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const res = await request(app)
      .post(`/api/v1/items/${createRes.body.item.id}/photos`)
      .set("Cookie", cookie)
      .attach("photo", Buffer.concat([PNG_SIGNATURE, Buffer.from("png-body")]), {
        filename: "x.png",
        contentType: "image/png",
      });

    expect(res.status).toBe(201);
  });

  it("accepts a real WebP", async () => {
    const app = createApp({ db: testDb, photoStorage });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x10, 0, 0, 0]), Buffer.from("WEBPVP8 body")]);

    const res = await request(app)
      .post(`/api/v1/items/${createRes.body.item.id}/photos`)
      .set("Cookie", cookie)
      .attach("photo", webp, { filename: "x.webp", contentType: "image/webp" });

    expect(res.status).toBe(201);
  });

  it("rejects a text file declared as image/png with the unsupported-type 400 and stores nothing", async () => {
    const app = createApp({ db: testDb, photoStorage });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const res = await request(app)
      .post(`/api/v1/items/${createRes.body.item.id}/photos`)
      .set("Cookie", cookie)
      .attach("photo", Buffer.from("just some text, not a picture"), {
        filename: "notes.png",
        contentType: "image/png",
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Photos must be JPEG, PNG or WebP");
    expect(await readdir(photoTestDir, { recursive: true })).toHaveLength(0);
  });

  it("rejects a JPEG declared as image/png (the declared type must match the bytes)", async () => {
    const app = createApp({ db: testDb, photoStorage });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const res = await request(app)
      .post(`/api/v1/items/${createRes.body.item.id}/photos`)
      .set("Cookie", cookie)
      .attach("photo", jpegBytes(), { filename: "x.png", contentType: "image/png" });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Photos must be JPEG, PNG or WebP");
  });

  it("doesn't store the file when the item already has 5 photos", async () => {
    const app = createApp({ db: testDb, photoStorage });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    const url = `/api/v1/items/${createRes.body.item.id}/photos`;
    for (let i = 0; i < 5; i++) {
      const ok = await request(app)
        .post(url)
        .set("Cookie", cookie)
        .attach("photo", jpegBytes(`img${i}`), { filename: "a.jpg", contentType: "image/jpeg" });
      expect(ok.status).toBe(201);
    }
    const filesBefore = (await readdir(photoTestDir, { recursive: true })).length;

    const res = await request(app)
      .post(url)
      .set("Cookie", cookie)
      .attach("photo", jpegBytes("extra"), { filename: "a.jpg", contentType: "image/jpeg" });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("A listing can have at most 5 photos");
    expect((await readdir(photoTestDir, { recursive: true })).length).toBe(filesBefore);
  });

  it("rejects with 403 when the caller doesn't own the item", async () => {
    const app = createApp({ db: testDb, photoStorage });
    const ownerCookie = await registerAsLender(app, "photo-owner@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", ownerCookie).send(validItemBody);

    const otherCookie = await registerAsLender(app, "photo-other@example.com");
    const res = await request(app)
      .post(`/api/v1/items/${createRes.body.item.id}/photos`)
      .set("Cookie", otherCookie)
      .attach("photo", jpegBytes(), { filename: "drill.jpg", contentType: "image/jpeg" });

    expect(res.status).toBe(403);
  });

  it("deletes a photo", async () => {
    const app = createApp({ db: testDb, photoStorage });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    const uploadRes = await request(app)
      .post(`/api/v1/items/${createRes.body.item.id}/photos`)
      .set("Cookie", cookie)
      .attach("photo", jpegBytes(), { filename: "drill.jpg", contentType: "image/jpeg" });
    const photoId = uploadRes.body.item.photos[0].id;

    const deleteRes = await request(app)
      .delete(`/api/v1/items/${createRes.body.item.id}/photos/${photoId}`)
      .set("Cookie", cookie);

    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.item.photos).toHaveLength(0);
  });

  it("answers 503 with a clear message when photo storage is down on upload", async () => {
    const app = createApp({ db: testDb, photoStorage });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    vi.spyOn(photoStorage, "uploadPhoto").mockRejectedValueOnce(new Error("storage down"));
    vi.spyOn(console, "error").mockImplementationOnce(() => {});

    const res = await request(app)
      .post(`/api/v1/items/${createRes.body.item.id}/photos`)
      .set("Cookie", cookie)
      .attach("photo", jpegBytes(), { filename: "drill.jpg", contentType: "image/jpeg" });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: "Photo storage is unavailable. Try again shortly.",
      code: "photo_storage_unavailable",
    });
    expect(await testDb.select().from(itemPhotos)).toHaveLength(0);
  });

  it("answers 503 and keeps the photo when photo storage is down on delete", async () => {
    const app = createApp({ db: testDb, photoStorage });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    const uploadRes = await request(app)
      .post(`/api/v1/items/${createRes.body.item.id}/photos`)
      .set("Cookie", cookie)
      .attach("photo", jpegBytes(), { filename: "drill.jpg", contentType: "image/jpeg" });
    const photoId = uploadRes.body.item.photos[0].id;
    vi.spyOn(photoStorage, "deletePhoto").mockRejectedValueOnce(new Error("storage down"));
    vi.spyOn(console, "error").mockImplementationOnce(() => {});

    const res = await request(app)
      .delete(`/api/v1/items/${createRes.body.item.id}/photos/${photoId}`)
      .set("Cookie", cookie);

    expect(res.status).toBe(503);
    expect(res.body.error).toBe("Photo storage is unavailable. Try again shortly.");
    expect(await testDb.select().from(itemPhotos)).toHaveLength(1);
  });

  it("rejects a non-image file with 400", async () => {
    const app = createApp({ db: testDb, photoStorage });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const res = await request(app)
      .post(`/api/v1/items/${createRes.body.item.id}/photos`)
      .set("Cookie", cookie)
      .attach("photo", Buffer.from("<script>alert(1)</script>"), { filename: "evil.html", contentType: "text/html" });

    expect(res.status).toBe(400);
  });

  it("rejects an oversized photo (>10MB) with 400, not 500", async () => {
    const app = createApp({ db: testDb, photoStorage });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const oversized = Buffer.alloc(11 * 1024 * 1024, 1);
    const res = await request(app)
      .post(`/api/v1/items/${createRes.body.item.id}/photos`)
      .set("Cookie", cookie)
      .attach("photo", oversized, { filename: "huge.jpg", contentType: "image/jpeg" });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Photo must be under 10MB");
  });

  it("rejects a 6th photo upload with 400", async () => {
    const app = createApp({ db: testDb, photoStorage });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    for (let i = 0; i < 5; i++) {
      const res = await request(app)
        .post(`/api/v1/items/${createRes.body.item.id}/photos`)
        .set("Cookie", cookie)
        .attach("photo", jpegBytes(), { filename: `p${i}.jpg`, contentType: "image/jpeg" });
      expect(res.status).toBe(201);
    }

    const sixthRes = await request(app)
      .post(`/api/v1/items/${createRes.body.item.id}/photos`)
      .set("Cookie", cookie)
      .attach("photo", jpegBytes(), { filename: "p5.jpg", contentType: "image/jpeg" });

    expect(sixthRes.status).toBe(400);

    const itemRes = await request(app).get(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", cookie);
    expect(itemRes.body.item.photos).toHaveLength(5);
  });

  it("under two concurrent uploads at 4 photos, exactly one succeeds and positions stay unique", async () => {
    const app = createApp({ db: testDb, photoStorage });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    for (let i = 0; i < 4; i++) {
      const res = await request(app)
        .post(`/api/v1/items/${createRes.body.item.id}/photos`)
        .set("Cookie", cookie)
        .attach("photo", jpegBytes(), { filename: `p${i}.jpg`, contentType: "image/jpeg" });
      expect(res.status).toBe(201);
    }

    const [firstRes, secondRes] = await Promise.all([
      request(app)
        .post(`/api/v1/items/${createRes.body.item.id}/photos`)
        .set("Cookie", cookie)
        .attach("photo", jpegBytes("a"), { filename: "race-a.jpg", contentType: "image/jpeg" }),
      request(app)
        .post(`/api/v1/items/${createRes.body.item.id}/photos`)
        .set("Cookie", cookie)
        .attach("photo", jpegBytes("b"), { filename: "race-b.jpg", contentType: "image/jpeg" }),
    ]);

    const statuses = [firstRes.status, secondRes.status].sort();
    expect(statuses).toEqual([201, 400]);

    const itemRes = await request(app).get(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", cookie);
    expect(itemRes.body.item.photos).toHaveLength(5);

    const photoRows = await testDb.select().from(itemPhotos).where(eq(itemPhotos.itemId, createRes.body.item.id));
    const positions = photoRows.map((p) => p.position);
    expect(new Set(positions).size).toBe(positions.length); // no duplicate positions
  });

  it("keeps showing a thumbnail after the cover photo is deleted, if another photo remains", async () => {
    const app = createApp({ db: testDb, photoStorage });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    const firstUpload = await request(app)
      .post(`/api/v1/items/${createRes.body.item.id}/photos`)
      .set("Cookie", cookie)
      .attach("photo", jpegBytes("1"), { filename: "a.jpg", contentType: "image/jpeg" });
    await request(app)
      .post(`/api/v1/items/${createRes.body.item.id}/photos`)
      .set("Cookie", cookie)
      .attach("photo", jpegBytes("2"), { filename: "b.jpg", contentType: "image/jpeg" });

    const coverPhotoId = firstUpload.body.item.photos[0].id;
    await request(app).delete(`/api/v1/items/${createRes.body.item.id}/photos/${coverPhotoId}`).set("Cookie", cookie);

    const searchRes = await request(app).get("/api/v1/items");
    const found = searchRes.body.items.find((i: { id: string }) => i.id === createRes.body.item.id);
    expect(found.photoUrl).not.toBeNull();
  });
});

describe("email verification gate on item writes", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  async function registerUnverifiedLender(app: ReturnType<typeof createApp>): Promise<string[]> {
    const registerRes = await request(app)
      .post("/api/v1/auth/register")
      .send({ email: "unverified-lender@example.com", password: "password123" });
    // supertest/superagent types `headers` as Record<string, string>, but
    // Node's http layer always gives "set-cookie" back as string[] — this
    // cast reflects the actual runtime shape.
    const cookie = registerRes.headers["set-cookie"] as unknown as string[];
    await request(app)
      .post("/api/v1/users/onboarding")
      .set("Cookie", cookie)
      .send({ name: "Unverified Lender", isLender: true, phoneNumber: "+420123456789", tosAccepted: true });
    return cookie;
  }

  it("rejects item creation from an unverified (but lender) account with 403", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerUnverifiedLender(app);

    const res = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "Email verification required", code: "email_not_verified" });
  });

  it("rejects editing an item from an unverified account with 403", async () => {
    const app = createApp({ db: testDb });
    const verifiedCookie = await registerAsLender(app, "verified-owner@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", verifiedCookie).send(validItemBody);

    const unverifiedCookie = await registerUnverifiedLender(app);
    const res = await request(app)
      .patch(`/api/v1/items/${createRes.body.item.id}`)
      .set("Cookie", unverifiedCookie)
      .send({ title: "Hijack attempt" });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "Email verification required", code: "email_not_verified" });
  });

  it("rejects editing your OWN item once your email verification is revoked (isolates the gate from the ownership check)", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app, "revoked-verification@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    expect(createRes.status).toBe(201);

    await testDb.update(users).set({ emailVerified: false }).where(eq(users.email, "revoked-verification@example.com"));

    const res = await request(app)
      .patch(`/api/v1/items/${createRes.body.item.id}`)
      .set("Cookie", cookie)
      .send({ title: "Should be blocked" });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "Email verification required", code: "email_not_verified" });
  });

  it("rejects retiring your OWN item once your email verification is revoked", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app, "revoked-verification-delete@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    expect(createRes.status).toBe(201);

    await testDb
      .update(users)
      .set({ emailVerified: false })
      .where(eq(users.email, "revoked-verification-delete@example.com"));

    const res = await request(app).delete(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", cookie);

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "Email verification required", code: "email_not_verified" });
  });

  it("rejects uploading a photo to your OWN item once your email verification is revoked", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app, "revoked-verification-photo-upload@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    expect(createRes.status).toBe(201);

    await testDb
      .update(users)
      .set({ emailVerified: false })
      .where(eq(users.email, "revoked-verification-photo-upload@example.com"));

    const res = await request(app)
      .post(`/api/v1/items/${createRes.body.item.id}/photos`)
      .set("Cookie", cookie)
      .attach("photo", jpegBytes(), { filename: "drill.jpg", contentType: "image/jpeg" });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "Email verification required", code: "email_not_verified" });
  });

  it("rejects deleting a photo from your OWN item once your email verification is revoked", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app, "revoked-verification-photo-delete@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(validItemBody);
    expect(createRes.status).toBe(201);

    await testDb
      .update(users)
      .set({ emailVerified: false })
      .where(eq(users.email, "revoked-verification-photo-delete@example.com"));

    const res = await request(app)
      .delete(`/api/v1/items/${createRes.body.item.id}/photos/00000000-0000-0000-0000-000000000000`)
      .set("Cookie", cookie);

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "Email verification required", code: "email_not_verified" });
  });
});

describe("POST /items/:id/bookings", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("creates a pending request with a price snapshot, and never calls the payment provider", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);

    const res = await requestBooking(app, createRes.body.item.id, clientCookie, 3);

    expect(res.status).toBe(201);
    expect(res.body.booking).toMatchObject({
      status: "pending",
      rentalFeeCzk: validItemBody.pricePerDayCzk * 3,
      commissionCzk: Math.round(validItemBody.pricePerDayCzk * 3 * 0.1),
    });
    expect(res.body.booking.item.title).toBe("Cordless Drill");
    expect(res.body.checkoutUrl).toBeUndefined();
    expect(paymentProvider.sessions.size).toBe(0);

    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, res.body.booking.id));
    expect(row.rentalDays).toBe(3);
  });

  it("rejects a duration over 14 days with 400", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);

    const res = await requestBooking(app, createRes.body.item.id, clientCookie, 15);

    expect(res.status).toBe(400);
  });

  it("allows exactly 14 days", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);

    const res = await requestBooking(app, createRes.body.item.id, clientCookie, 14);

    expect(res.status).toBe(201);
  });

  it("rejects a rental total below the 100 Kč minimum with 400", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app)
      .post("/api/v1/items")
      .set("Cookie", lenderCookie)
      .send({ ...validItemBody, pricePerDayCzk: 8 });
    const clientCookie = await registerAsClient(app);

    // 8 Kč x 12 days = 96 Kč, under the 100 Kč minimum.
    const res = await requestBooking(app, createRes.body.item.id, clientCookie, 12);

    expect(res.status).toBe(400);
  });

  it("allows 8 Kč/day at 13 days (104 Kč, over the minimum)", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app)
      .post("/api/v1/items")
      .set("Cookie", lenderCookie)
      .send({ ...validItemBody, pricePerDayCzk: 8 });
    const clientCookie = await registerAsClient(app);

    const res = await requestBooking(app, createRes.body.item.id, clientCookie, 13);

    expect(res.status).toBe(201);
    expect(res.body.booking.rentalFeeCzk).toBe(104);
  });

  it("rejects a booking from a customer who hasn't completed onboarding with 403", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);

    const registerRes = await request(app)
      .post("/api/v1/auth/register")
      .send({ email: "not-onboarded-customer@example.com", password: "password123" });
    const unonboardedCookie = registerRes.headers["set-cookie"] as unknown as string[];
    // Verify the email so this test fails on the onboarding check specifically,
    // not on the (unrelated) email-verification gate.
    await testDb
      .update(users)
      .set({ emailVerified: true })
      .where(eq(users.email, "not-onboarded-customer@example.com"));

    const res = await requestBooking(app, createRes.body.item.id, unonboardedCookie, 3);

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Please complete onboarding before booking");
  });

  it("rejects the item's own lender booking their own item with 403", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);

    const res = await requestBooking(app, createRes.body.item.id, lenderCookie, 3);

    expect(res.status).toBe(403);
  });

  it("rejects with 409 lender_not_payout_ready when the lender hasn't enabled payouts", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app, "not-payout-ready-booking-lender@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    await testDb
      .update(users)
      .set({ stripePayoutsEnabled: false })
      .where(eq(users.email, "not-payout-ready-booking-lender@example.com"));
    const clientCookie = await registerAsClient(app);

    const res = await requestBooking(app, createRes.body.item.id, clientCookie, 3);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("lender_not_payout_ready");
  });

  it("rejects requesting an out item with 409 item_unavailable", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app, "out-item-lender@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const firstClientCookie = await registerAsClient(app, "out-item-client-1@example.com");
    const firstBookingRes = await requestBooking(app, createRes.body.item.id, firstClientCookie, 3);
    await markOut(firstBookingRes.body.booking.id);

    const secondClientCookie = await registerAsClient(app, "out-item-client-2@example.com");
    const res = await requestBooking(app, createRes.body.item.id, secondClientCookie, 3);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("item_unavailable");
  });

  // Proves the final guard runs under the same lock as the
  // insert, not just against the handler's earlier (unlocked) read — a
  // sequential stand-in for the retire-then-request race (a true concurrency
  // test isn't required; the FOR SHARE lock plus this ordering is enough).
  it("404s a request made after the item was retired, with nothing inserted", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app, "retire-race-lender@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app, "retire-race-client@example.com");

    const retireRes = await request(app).delete(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", lenderCookie);
    expect(retireRes.status).toBe(200);

    const res = await requestBooking(app, createRes.body.item.id, clientCookie, 3);

    expect(res.status).toBe(404);
    const rows = await testDb.select().from(bookings).where(eq(bookings.itemId, createRes.body.item.id));
    expect(rows).toHaveLength(0);
  });

  it("rejects a 4th awaiting_payment request from the same customer with 409 too_many_unpaid", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app, "too-many-unpaid-lender@example.com");
    const clientCookie = await registerAsClient(app, "too-many-unpaid-client@example.com");

    // Three items, each with an existing awaiting_payment booking from this customer.
    for (let i = 0; i < 3; i++) {
      const itemRes = await request(app)
        .post("/api/v1/items")
        .set("Cookie", lenderCookie)
        .send({ ...validItemBody, title: `Unpaid item ${i}` });
      const bookingRes = await requestBooking(app, itemRes.body.item.id, clientCookie, 3);
      await testDb
        .update(bookings)
        .set({ status: "awaiting_payment" })
        .where(eq(bookings.id, bookingRes.body.booking.id));
    }

    const fourthItemRes = await request(app)
      .post("/api/v1/items")
      .set("Cookie", lenderCookie)
      .send({ ...validItemBody, title: "Fourth item" });
    const res = await requestBooking(app, fourthItemRes.body.item.id, clientCookie, 3);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("too_many_unpaid");
  });

  it("rejects a duplicate pending request on the same item from the same customer with 409", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);

    const firstRes = await requestBooking(app, createRes.body.item.id, clientCookie, 3);
    expect(firstRes.status).toBe(201);

    const secondRes = await requestBooking(app, createRes.body.item.id, clientCookie, 5);

    expect(secondRes.status).toBe(409);
    expect(secondRes.body.error).toBe("You already requested this item");
  });

  it("allows two different customers to each have a pending request on the same item", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientOneCookie = await registerAsClient(app, "dup-client-one@example.com");
    const clientTwoCookie = await registerAsClient(app, "dup-client-two@example.com");

    const firstRes = await requestBooking(app, createRes.body.item.id, clientOneCookie, 3);
    expect(firstRes.status).toBe(201);

    const secondRes = await requestBooking(app, createRes.body.item.id, clientTwoCookie, 3);
    expect(secondRes.status).toBe(201);
  });

  it("emails the lender when a request is created", async () => {
    const mailer = new FakeMailer();
    const app = createApp({ db: testDb, mailer });
    const lenderCookie = await registerAsLender(app, "request-email-lender@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app, "request-email-client@example.com");
    mailer.sent = [];

    const res = await requestBooking(app, createRes.body.item.id, clientCookie, 3);

    expect(res.status).toBe(201);
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({ to: "request-email-lender@example.com" });
  });

  it("rejects a box_fitting booking with no Packeta pickup point with 400", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);

    const res = await requestBooking(app, createRes.body.item.id, clientCookie, 3, {
      packetaCustomerPickupPointId: undefined,
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Choose a Z-BOX for this item");

    const rows = await testDb.select().from(bookings);
    expect(rows).toHaveLength(0);
  });

  it("creates a box_fitting booking with a Packeta pickup point and stores it on the booking row", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);

    const res = await requestBooking(app, createRes.body.item.id, clientCookie, 3);

    expect(res.status).toBe(201);
    expect((await packetRow(res.body.booking.id, "dropoff")).pointId).toBe(TEST_CUSTOMER_PICKUP_POINT_ID);
  });

  it("stores the pickup point name alongside its id when provided", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);

    const res = await requestBooking(app, createRes.body.item.id, clientCookie, 3, {
      packetaCustomerPickupPointName: "Brno, Z-BOX Ceska",
    });

    expect(res.status).toBe(201);
    expect((await packetRow(res.body.booking.id, "dropoff")).pointName).toBe("Brno, Z-BOX Ceska");
  });

  it("rejects a NUL byte in the pickup point name with 400, not 500", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);

    const res = await requestBooking(app, createRes.body.item.id, clientCookie, 3, {
      packetaCustomerPickupPointName: "Brno\u0000Z-BOX",
    });

    expect(res.status).toBe(400);
  });

  it("creates the booking's payment row together with the booking (nothing to upsert at checkout)", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);

    const res = await requestBooking(app, createRes.body.item.id, clientCookie, 3);

    expect(res.status).toBe(201);
    expect(await paymentRow(res.body.booking.id)).toMatchObject({
      stripeCheckoutSessionId: null,
      stripePaymentIntentId: null,
      capturedAt: null,
      releasedAt: null,
      error: null,
    });
  });

  it("rejects a non-numeric packetaCustomerPickupPointId with 400", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);

    const res = await requestBooking(app, createRes.body.item.id, clientCookie, 3, {
      packetaCustomerPickupPointId: "not-a-number",
    });

    expect(res.status).toBe(400);
  });

  it("does not require a Packeta pickup point for an oversized_hazmat item (booking-creation regression check)", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app)
      .post("/api/v1/items")
      .set("Cookie", lenderCookie)
      .send({ ...validItemBody, handoverMethod: "oversized_hazmat" });
    const clientCookie = await registerAsClient(app);

    const res = await requestBooking(app, createRes.body.item.id, clientCookie, 3, {
      packetaCustomerPickupPointId: undefined,
    });

    expect(res.status).toBe(201);
    expect((await packetRow(res.body.booking.id, "dropoff")).pointId).toBeNull();
    expect(await testDb.select().from(bookingPackets)).toHaveLength(0); // no leg row without leg data
  });
});

describe("item pickup address", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  const inPersonBody = { ...validItemBody, handoverMethod: "oversized_hazmat" };

  it("stores a trimmed address on create and shows it to the owner", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);

    const res = await request(app)
      .post("/api/v1/items")
      .set("Cookie", cookie)
      .send({ ...inPersonBody, pickupAddress: "  Kounicova 67a, Brno  " });

    expect(res.status).toBe(201);
    expect(res.body.item.pickupAddress).toBe("Kounicova 67a, Brno");
    const [row] = await testDb.select().from(items).where(eq(items.id, res.body.item.id));
    expect(row.pickupAddress).toBe("Kounicova 67a, Brno");
  });

  it("stores an empty or blank address as null", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);

    const res = await request(app)
      .post("/api/v1/items")
      .set("Cookie", cookie)
      .send({ ...inPersonBody, pickupAddress: "   " });

    expect(res.status).toBe(201);
    expect(res.body.item.pickupAddress).toBeNull();
    const [row] = await testDb.select().from(items).where(eq(items.id, res.body.item.id));
    expect(row.pickupAddress).toBeNull();
  });

  it("rejects an address over 200 characters with 400", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);

    const res = await request(app)
      .post("/api/v1/items")
      .set("Cookie", cookie)
      .send({ ...inPersonBody, pickupAddress: "a".repeat(201) });

    expect(res.status).toBe(400);
  });

  it("PATCH sets and clears the address", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", cookie).send(inPersonBody);
    const id = createRes.body.item.id;
    expect(createRes.body.item.pickupAddress).toBeNull();

    const setRes = await request(app)
      .patch(`/api/v1/items/${id}`)
      .set("Cookie", cookie)
      .send({ pickupAddress: "Kounicova 67a" });
    expect(setRes.status).toBe(200);
    expect(setRes.body.item.pickupAddress).toBe("Kounicova 67a");

    const clearRes = await request(app).patch(`/api/v1/items/${id}`).set("Cookie", cookie).send({ pickupAddress: "" });
    expect(clearRes.status).toBe(200);
    expect(clearRes.body.item.pickupAddress).toBeNull();
    const [row] = await testDb.select().from(items).where(eq(items.id, id));
    expect(row.pickupAddress).toBeNull();
  });

  it("GET /items/:id shows it to the owner only: null for another user, 401 without a session", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app, "address-lender@example.com");
    const createRes = await request(app)
      .post("/api/v1/items")
      .set("Cookie", lenderCookie)
      .send({ ...inPersonBody, pickupAddress: "Kounicova 67a" });
    const id = createRes.body.item.id;
    const clientCookie = await registerAsClient(app, "address-client@example.com");

    const ownerRes = await request(app).get(`/api/v1/items/${id}`).set("Cookie", lenderCookie);
    expect(ownerRes.body.item.pickupAddress).toBe("Kounicova 67a");

    const otherRes = await request(app).get(`/api/v1/items/${id}`).set("Cookie", clientCookie);
    expect(otherRes.status).toBe(200);
    expect(otherRes.body.item.pickupAddress).toBeNull();

    const anonRes = await request(app).get(`/api/v1/items/${id}`);
    expect(anonRes.status).toBe(401);
  });

  it("search results carry no pickupAddress key", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);
    await request(app)
      .post("/api/v1/items")
      .set("Cookie", cookie)
      .send({ ...inPersonBody, pickupAddress: "Kounicova 67a" });

    const res = await request(app).get("/api/v1/items");

    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).not.toHaveProperty("pickupAddress");
  });
});

describe("POST /items/:id/bookings preferred pickup date", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  async function inPersonItem(app: ReturnType<typeof createApp>) {
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app)
      .post("/api/v1/items")
      .set("Cookie", lenderCookie)
      .send({ ...validItemBody, handoverMethod: "oversized_hazmat" });
    return createRes.body.item.id as string;
  }

  it("stores a valid date and returns it on the booking", async () => {
    const app = createApp({ db: testDb });
    const itemId = await inPersonItem(app);
    const clientCookie = await registerAsClient(app);
    const { max } = pickupDateRange(new Date());

    const res = await requestBooking(app, itemId, clientCookie, 3, {
      packetaCustomerPickupPointId: undefined,
      preferredPickupDate: max,
    });

    expect(res.status).toBe(201);
    expect(res.body.booking.preferredPickupDate).toBe(max);
    const [row] = await testDb.select().from(bookings).where(eq(bookings.id, res.body.booking.id));
    expect(row.preferredPickupDate).toBe(max);
  });

  it("stores null when no date is sent", async () => {
    const app = createApp({ db: testDb });
    const itemId = await inPersonItem(app);
    const clientCookie = await registerAsClient(app);

    const res = await requestBooking(app, itemId, clientCookie, 3, { packetaCustomerPickupPointId: undefined });

    expect(res.status).toBe(201);
    expect(res.body.booking.preferredPickupDate).toBeNull();
  });

  it("rejects an out-of-range or malformed date with 400 and inserts nothing", async () => {
    const app = createApp({ db: testDb });
    const itemId = await inPersonItem(app);
    const clientCookie = await registerAsClient(app);
    const { min } = pickupDateRange(new Date());
    const dayBeforeMin = new Date(`${min}T00:00:00Z`);
    dayBeforeMin.setUTCDate(dayBeforeMin.getUTCDate() - 1);

    for (const preferredPickupDate of [dayBeforeMin.toISOString().slice(0, 10), "2026-13-01", "soon"]) {
      const res = await requestBooking(app, itemId, clientCookie, 3, {
        packetaCustomerPickupPointId: undefined,
        preferredPickupDate,
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Choose a pickup day 2–4 days from today, or agree it over text.");
    }
    expect(await testDb.select().from(bookings)).toHaveLength(0);
  });

  it("rejects a date on a box_fitting listing with 400", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app);
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app);

    const res = await requestBooking(app, createRes.body.item.id, clientCookie, 3, {
      preferredPickupDate: pickupDateRange(new Date()).min,
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("A pickup day only applies to in-person handover.");
    expect(await testDb.select().from(bookings)).toHaveLength(0);
  });

  it("puts the preferred day in the lender's request email", async () => {
    const mailer = new FakeMailer();
    const app = createApp({ db: testDb, mailer });
    const itemId = await inPersonItem(app);
    const clientCookie = await registerAsClient(app);
    mailer.sent = [];

    const res = await requestBooking(app, itemId, clientCookie, 3, {
      packetaCustomerPickupPointId: undefined,
      preferredPickupDate: pickupDateRange(new Date()).min,
    });

    expect(res.status).toBe(201);
    expect(mailer.sent[0].html).toContain("Preferred pickup:");
  });
});

// Sanity check on the OUT_STATUSES-driven helpers above: exactly the
// constant's members flip an item to "out", nothing else does.
describe("availability sanity check against OUT_STATUSES", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("does not treat a pending or rejected booking as out", async () => {
    const app = createApp({ db: testDb });
    const lenderCookie = await registerAsLender(app, "sanity-lender@example.com");
    const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
    const clientCookie = await registerAsClient(app, "sanity-client@example.com");
    const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie, 3);

    const pendingRes = await request(app).get(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", clientCookie);
    expect(pendingRes.body.item.availability).toBe("available");

    await testDb
      .update(bookings)
      .set({ status: "rejected", closeReason: "declined" })
      .where(eq(bookings.id, bookingRes.body.booking.id));
    const rejectedRes = await request(app).get(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", clientCookie);
    expect(rejectedRes.body.item.availability).toBe("available");
  });

  it("treats every OUT_STATUSES member as out", async () => {
    const app = createApp({ db: testDb });
    for (const status of OUT_STATUSES) {
      const lenderCookie = await registerAsLender(app, `sanity-out-lender-${status}@example.com`);
      const createRes = await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody);
      const clientCookie = await registerAsClient(app, `sanity-out-client-${status}@example.com`);
      const bookingRes = await requestBooking(app, createRes.body.item.id, clientCookie, 3);
      await markOut(bookingRes.body.booking.id, status);

      const res = await request(app).get(`/api/v1/items/${createRes.body.item.id}`).set("Cookie", clientCookie);
      expect(res.body.item.availability).toBe("out");
    }
  });
});

describe("item ratings and reviews", () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    await truncateAllTables();
    app = createApp({ db: testDb });
  });

  let customerCount = 0;
  // A completed booking by a new customer, with that customer's review.
  async function seedReview(
    item: { id: string; lenderId: string },
    values: { rating: number; comment?: string | null; name?: string | null; createdAt?: Date },
  ) {
    customerCount += 1;
    const [customer] = await testDb
      .insert(users)
      .values({
        email: `reviewer${customerCount}@example.com`,
        name: values.name === undefined ? "Rev Iewer" : values.name,
      })
      .returning();
    const [booking] = await testDb
      .insert(bookings)
      .values({
        itemId: item.id,
        customerId: customer.id,
        lenderId: item.lenderId,
        status: "completed",
        rentalDays: 2,
        completedAt: new Date(),
      })
      .returning();
    await testDb.insert(reviews).values({
      bookingId: booking.id,
      rating: values.rating,
      comment: values.comment ?? null,
      createdAt: values.createdAt ?? new Date(),
    });
  }

  async function createItem(cookie: string[], body: object = validItemBody) {
    const res = await request(app).post("/api/v1/items").set("Cookie", cookie).send(body);
    return res.body.item as { id: string; lenderId: string };
  }

  it("an item with no reviews has rating { average: null, count: 0 } and an empty list", async () => {
    const cookie = await registerAsLender(app);
    const item = await createItem(cookie);

    const res = await request(app).get(`/api/v1/items/${item.id}`).set("Cookie", cookie);

    expect(res.body.item.rating).toEqual({ average: null, count: 0 });
    expect(res.body.item.reviews).toEqual([]);
  });

  it("item detail: average to 1 decimal, count, newest first, first name only", async () => {
    const cookie = await registerAsLender(app);
    const item = await createItem(cookie);
    const now = Date.now();
    await seedReview(item, { rating: 4, comment: "Solid", name: "Anna Nováková", createdAt: new Date(now - 3000) });
    await seedReview(item, { rating: 5, comment: null, name: "  Petr  Svoboda ", createdAt: new Date(now - 1000) });
    await seedReview(item, { rating: 4, comment: "Fine", name: null, createdAt: new Date(now - 2000) });

    const res = await request(app).get(`/api/v1/items/${item.id}`).set("Cookie", cookie);

    expect(res.body.item.rating).toEqual({ average: 4.3, count: 3 });
    expect(res.body.item.reviews).toEqual([
      { rating: 5, comment: null, authorFirstName: "Petr", createdAt: new Date(now - 1000).toISOString() },
      { rating: 4, comment: "Fine", authorFirstName: null, createdAt: new Date(now - 2000).toISOString() },
      { rating: 4, comment: "Solid", authorFirstName: "Anna", createdAt: new Date(now - 3000).toISOString() },
    ]);
  });

  it("item detail: lists only the newest 20 reviews but averages and counts all of them", async () => {
    const cookie = await registerAsLender(app);
    const item = await createItem(cookie);
    const now = Date.now();
    // Review i is i minutes old: the 5 oldest (20-24) are rated 1, the rest 5.
    for (let i = 0; i < 25; i++) {
      await seedReview(item, { rating: i >= 20 ? 1 : 5, comment: `#${i}`, createdAt: new Date(now - i * 60_000) });
    }

    const res = await request(app).get(`/api/v1/items/${item.id}`).set("Cookie", cookie);

    expect(res.body.item.rating).toEqual({ average: 4.2, count: 25 });
    expect(res.body.item.reviews).toHaveLength(20);
    expect(res.body.item.reviews[0].comment).toBe("#0");
    expect(res.body.item.reviews[19].comment).toBe("#19");
  });

  it("item detail: reviews of another item don't count", async () => {
    const cookie = await registerAsLender(app);
    const reviewed = await createItem(cookie);
    const other = await createItem(cookie, { ...validItemBody, title: "Lawn Mower" });
    await seedReview(reviewed, { rating: 2 });

    const res = await request(app).get(`/api/v1/items/${other.id}`).set("Cookie", cookie);

    expect(res.body.item.rating).toEqual({ average: null, count: 0 });
    expect(res.body.item.reviews).toEqual([]);
  });

  it("search results carry ratingAverage and ratingCount per item, null and 0 when unreviewed", async () => {
    const cookie = await registerAsLender(app);
    const drill = await createItem(cookie);
    const mower = await createItem(cookie, { ...validItemBody, title: "Lawn Mower" });
    await seedReview(drill, { rating: 5 });
    await seedReview(drill, { rating: 4 });

    const res = await request(app).get("/api/v1/items");

    const byId = new Map(res.body.items.map((item: { id: string }) => [item.id, item]));
    expect(byId.get(drill.id)).toMatchObject({ ratingAverage: 4.5, ratingCount: 2 });
    expect(byId.get(mower.id)).toMatchObject({ ratingAverage: null, ratingCount: 0 });
  });
});

describe("GET /items input hardening", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("rejects a price filter above the listing price cap with 400, not 500", async () => {
    const app = createApp({ db: testDb });

    const maxRes = await request(app).get("/api/v1/items").query({ maxPrice: 99999999999 });
    const minRes = await request(app).get("/api/v1/items").query({ minPrice: 3000000000 });

    expect(maxRes.status).toBe(400);
    expect(minRes.status).toBe(400);
  });

  it("rejects NUL bytes in the search query and in item fields with 400, not 500", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsLender(app);

    const searchRes = await request(app).get("/api/v1/items?q=%00");
    const createRes = await request(app)
      .post("/api/v1/items")
      .set("Cookie", cookie)
      .send({ ...validItemBody, title: "bad\u0000title" });

    expect(searchRes.status).toBe(400);
    expect(createRes.status).toBe(400);
  });
});

afterAll(async () => {
  await closeTestDb();
});
