import { describe, it, expect, beforeEach, afterAll } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";

import { createApp } from "../app.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { registerAsLender, registerAsClient, validItemBody } from "../test-helpers/items.js";
import { requestBooking } from "../test-helpers/bookings.js";
import { bookings, users } from "../db/schema.js";

const ADMIN_EMAIL = "admin@example.com";

async function registerAsAdmin(app: ReturnType<typeof createApp>): Promise<string[]> {
  const cookie = await registerAsClient(app, ADMIN_EMAIL);
  await testDb.update(users).set({ isAdmin: true }).where(eq(users.email, ADMIN_EMAIL));
  return cookie;
}

async function userId(email: string): Promise<string> {
  const [row] = await testDb.select({ id: users.id }).from(users).where(eq(users.email, email));
  return row!.id;
}

// Inserts bare users straight into the table, oldest first.
async function insertUsers(rows: { email: string; name?: string }[]) {
  const base = Date.now() - 60_000;
  await testDb
    .insert(users)
    .values(rows.map((row, i) => ({ email: row.email, name: row.name ?? null, createdAt: new Date(base + i * 1000) })));
}

describe("GET /api/v1/admin/users", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("returns 404 for a non-admin", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsClient(app);

    const res = await request(app).get("/api/v1/admin/users").set("Cookie", cookie);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Not found" });
  });

  it("lists everyone newest first, with the row shape", async () => {
    const app = createApp({ db: testDb });
    await insertUsers([{ email: "old@example.com", name: "Old" }]);
    const adminCookie = await registerAsAdmin(app);

    const res = await request(app).get("/api/v1/admin/users").query({ q: " " }).set("Cookie", adminCookie);

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.users.map((u: { email: string }) => u.email)).toEqual([ADMIN_EMAIL, "old@example.com"]);
    expect(res.body.users[1]).toEqual({
      id: expect.any(String),
      email: "old@example.com",
      name: "Old",
      emailVerified: false,
      isLender: false,
      isAdmin: false,
      blockedAt: null,
      createdAt: expect.any(String),
    });
  });

  it("matches part of an email or a name, case-insensitively", async () => {
    const app = createApp({ db: testDb });
    const adminCookie = await registerAsAdmin(app);
    await insertUsers([
      { email: "jana.novak@example.com", name: "Jana" },
      { email: "petr@example.com", name: "Petr Novák" },
      { email: "other@example.com", name: "Someone" },
    ]);

    const byEmail = await request(app).get("/api/v1/admin/users").query({ q: "NOVAK" }).set("Cookie", adminCookie);
    expect(byEmail.body.users.map((u: { email: string }) => u.email)).toEqual(["jana.novak@example.com"]);

    const byName = await request(app).get("/api/v1/admin/users").query({ q: "novák" }).set("Cookie", adminCookie);
    expect(byName.body.users.map((u: { email: string }) => u.email)).toEqual(["petr@example.com"]);
  });

  it("escapes % and _ in the query", async () => {
    const app = createApp({ db: testDb });
    const adminCookie = await registerAsAdmin(app);
    await insertUsers([{ email: "a_b@example.com" }, { email: "axb@example.com" }, { email: "100%@example.com" }]);

    const underscore = await request(app).get("/api/v1/admin/users").query({ q: "a_b" }).set("Cookie", adminCookie);
    expect(underscore.body.users.map((u: { email: string }) => u.email)).toEqual(["a_b@example.com"]);

    const percent = await request(app).get("/api/v1/admin/users").query({ q: "%" }).set("Cookie", adminCookie);
    expect(percent.body.users.map((u: { email: string }) => u.email)).toEqual(["100%@example.com"]);
  });

  it("pages with limit and offset, 20 by default", async () => {
    const app = createApp({ db: testDb });
    await insertUsers(Array.from({ length: 24 }, (_, i) => ({ email: `user${i}@example.com` })));
    const adminCookie = await registerAsAdmin(app);

    const first = await request(app).get("/api/v1/admin/users").set("Cookie", adminCookie);
    expect(first.body.users).toHaveLength(20);
    expect(first.body.total).toBe(25);

    const second = await request(app).get("/api/v1/admin/users").query({ offset: 20 }).set("Cookie", adminCookie);
    expect(second.body.users).toHaveLength(5);
    expect(second.body.users.at(-1).email).toBe("user0@example.com");
  });

  it("rejects bad query parameters with 400", async () => {
    const app = createApp({ db: testDb });
    const adminCookie = await registerAsAdmin(app);

    const res = await request(app).get("/api/v1/admin/users").query({ limit: "0" }).set("Cookie", adminCookie);

    expect(res.status).toBe(400);
  });
});

describe("POST /api/v1/admin/users/:id/(block|unblock|promote|demote)", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("returns 404 for a non-admin", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAsClient(app);
    const targetId = await userId("client@example.com");

    const res = await request(app).post(`/api/v1/admin/users/${targetId}/promote`).set("Cookie", cookie);

    expect(res.status).toBe(404);
    expect((await testDb.select().from(users).where(eq(users.id, targetId)))[0]!.isAdmin).toBe(false);
  });

  it("blocks and unblocks, and repeating either is a no-op", async () => {
    const app = createApp({ db: testDb });
    const adminCookie = await registerAsAdmin(app);
    const clientCookie = await registerAsClient(app);
    const targetId = await userId("client@example.com");

    const blocked = await request(app).post(`/api/v1/admin/users/${targetId}/block`).set("Cookie", adminCookie);
    expect(blocked.status).toBe(200);
    expect(blocked.body.user).toMatchObject({
      id: targetId,
      email: "client@example.com",
      blockedAt: expect.any(String),
    });
    expect((await request(app).get("/api/v1/bookings/mine").set("Cookie", clientCookie)).status).toBe(401);

    const again = await request(app).post(`/api/v1/admin/users/${targetId}/block`).set("Cookie", adminCookie);
    expect(again.status).toBe(200);
    expect(again.body.user.blockedAt).toBe(blocked.body.user.blockedAt);

    const unblocked = await request(app).post(`/api/v1/admin/users/${targetId}/unblock`).set("Cookie", adminCookie);
    expect(unblocked.status).toBe(200);
    expect(unblocked.body.user.blockedAt).toBeNull();
    expect((await request(app).post(`/api/v1/admin/users/${targetId}/unblock`).set("Cookie", adminCookie)).status).toBe(
      200,
    );
  });

  it("promotes and demotes, and repeating either is a no-op", async () => {
    const app = createApp({ db: testDb });
    const adminCookie = await registerAsAdmin(app);
    const clientCookie = await registerAsClient(app);
    const targetId = await userId("client@example.com");

    const promoted = await request(app).post(`/api/v1/admin/users/${targetId}/promote`).set("Cookie", adminCookie);
    expect(promoted.status).toBe(200);
    expect(promoted.body.user.isAdmin).toBe(true);
    expect((await request(app).post(`/api/v1/admin/users/${targetId}/promote`).set("Cookie", adminCookie)).status).toBe(
      200,
    );
    expect((await request(app).get("/api/v1/admin/users").set("Cookie", clientCookie)).status).toBe(200);

    const demoted = await request(app).post(`/api/v1/admin/users/${targetId}/demote`).set("Cookie", adminCookie);
    expect(demoted.status).toBe(200);
    expect(demoted.body.user.isAdmin).toBe(false);
    expect((await request(app).post(`/api/v1/admin/users/${targetId}/demote`).set("Cookie", adminCookie)).status).toBe(
      200,
    );
    expect((await request(app).get("/api/v1/admin/users").set("Cookie", clientCookie)).status).toBe(404);
  });

  it("refuses to block or demote yourself with 409 cannot_change_self, and changes nothing", async () => {
    const app = createApp({ db: testDb });
    const adminCookie = await registerAsAdmin(app);
    const selfId = await userId(ADMIN_EMAIL);

    for (const action of ["block", "demote"]) {
      const res = await request(app).post(`/api/v1/admin/users/${selfId}/${action}`).set("Cookie", adminCookie);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("cannot_change_self");
    }
    const [self] = await testDb.select().from(users).where(eq(users.id, selfId));
    expect(self!.isAdmin).toBe(true);
    expect(self!.blockedAt).toBeNull();
  });

  it("returns 404 for an unknown or malformed id", async () => {
    const app = createApp({ db: testDb });
    const adminCookie = await registerAsAdmin(app);

    const unknown = await request(app)
      .post("/api/v1/admin/users/00000000-0000-0000-0000-000000000000/block")
      .set("Cookie", adminCookie);
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({ error: "User not found" });

    expect((await request(app).post("/api/v1/admin/users/not-a-uuid/block").set("Cookie", adminCookie)).status).toBe(
      404,
    );
  });

  it("a blocked admin loses admin access at once", async () => {
    const app = createApp({ db: testDb });
    const adminCookie = await registerAsAdmin(app);
    const otherAdminCookie = await registerAsClient(app, "second@example.com");
    const secondId = await userId("second@example.com");
    await request(app).post(`/api/v1/admin/users/${secondId}/promote`).set("Cookie", adminCookie);

    await request(app).post(`/api/v1/admin/users/${secondId}/block`).set("Cookie", adminCookie);

    expect((await request(app).get("/api/v1/admin/users").set("Cookie", otherAdminCookie)).status).toBe(401);
  });

  it("leaves the blocked user's existing bookings unchanged", async () => {
    const app = createApp({ db: testDb });
    const adminCookie = await registerAsAdmin(app);
    const lenderCookie = await registerAsLender(app);
    const clientCookie = await registerAsClient(app);
    const itemId = (await request(app).post("/api/v1/items").set("Cookie", lenderCookie).send(validItemBody)).body.item
      .id as string;
    const bookingId = (await requestBooking(app, itemId, clientCookie)).body.booking.id as string;
    const [before] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));

    await request(app)
      .post(`/api/v1/admin/users/${await userId("lender@example.com")}/block`)
      .set("Cookie", adminCookie);

    const [after] = await testDb.select().from(bookings).where(eq(bookings.id, bookingId));
    expect(after).toEqual(before);
  });
});

afterAll(async () => {
  await closeTestDb();
});
