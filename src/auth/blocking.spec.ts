import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";

vi.mock("google-auth-library", () => ({
  OAuth2Client: vi.fn().mockImplementation(function () {
    return {
      verifyIdToken: vi.fn().mockResolvedValue({
        getPayload: () => ({ email: "lender@example.com", email_verified: true }),
      }),
      getFederatedSignonCertsAsync: vi.fn().mockResolvedValue({ certs: {} }),
    };
  }),
}));

import { createApp } from "../app.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { registerAsLender, registerAsClient, validItemBody } from "../test-helpers/items.js";
import { requestBooking } from "../test-helpers/bookings.js";
import { users } from "../db/schema.js";

const BLOCKED_BODY = { code: "account_blocked", error: "This account is blocked. Contact Lendly support." };

function makeApp() {
  return createApp({ db: testDb });
}

async function setBlocked(email: string, blocked: boolean) {
  await testDb
    .update(users)
    .set({ blockedAt: blocked ? new Date() : null })
    .where(eq(users.email, email));
}

describe("blocked users", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("refuses an email log-in with the right password", async () => {
    const app = makeApp();
    await registerAsClient(app);
    await setBlocked("client@example.com", true);

    const res = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "client@example.com", password: "password123" });

    expect(res.status).toBe(403);
    expect(res.body).toEqual(BLOCKED_BODY);
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("answers a wrong password with the normal 401", async () => {
    const app = makeApp();
    await registerAsClient(app);
    await setBlocked("client@example.com", true);

    const res = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "client@example.com", password: "wrong-password" });

    expect(res.status).toBe(401);
    expect(res.body.code).toBeUndefined();
  });

  it("refuses a Google sign-in", async () => {
    const app = makeApp();
    await registerAsLender(app);
    await setBlocked("lender@example.com", true);

    const res = await request(app).post("/api/v1/auth/google").send({ idToken: "fake-google-id-token" });

    expect(res.status).toBe(403);
    expect(res.body).toEqual(BLOCKED_BODY);
  });

  it("ends an existing session", async () => {
    const app = makeApp();
    const cookie = await registerAsClient(app);
    await setBlocked("client@example.com", true);

    expect((await request(app).get("/api/v1/bookings/mine").set("Cookie", cookie)).status).toBe(401);
    // /auth/me treats it like any other dead session: signed out.
    const me = await request(app).get("/api/v1/auth/me").set("Cookie", cookie);
    expect(me.status).toBe(200);
    expect(me.body).toBeNull();
  });

  it("hides a blocked lender's listing, and shows it again once unblocked", async () => {
    const app = makeApp();
    const lenderCookie = await registerAsLender(app);
    const clientCookie = await registerAsClient(app);
    const itemId = (await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody)).body.item
      .id as string;

    await setBlocked("lender@example.com", true);
    expect((await request(app).get("/api/v1/items")).body.items).toHaveLength(0);
    expect((await request(app).get(`/api/v1/items/${itemId}`).set("Cookie", clientCookie)).status).toBe(404);
    const blockedReq = await requestBooking(app, itemId, clientCookie);
    expect(blockedReq.status).toBe(404);
    expect(blockedReq.body).toEqual({ error: "Item not found" });

    await setBlocked("lender@example.com", false);
    expect((await request(app).get("/api/v1/items")).body.items).toHaveLength(1);
    expect((await request(app).get(`/api/v1/items/${itemId}`).set("Cookie", clientCookie)).status).toBe(200);
    expect((await requestBooking(app, itemId, clientCookie)).status).toBe(201);
  });
});

afterAll(async () => {
  await closeTestDb();
});
