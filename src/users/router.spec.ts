import { describe, it, expect, beforeEach, afterAll } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import { createApp } from "../app.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { users } from "../db/schema.js";

describe("POST /users/onboarding", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  async function registerAndGetCookie(app: ReturnType<typeof createApp>): Promise<string[]> {
    const res = await request(app)
      .post("/api/v1/auth/register")
      .send({ email: "onboard-me@example.com", password: "password123" });
    // supertest/superagent types `headers` as Record<string, string>, but
    // Node's http layer always gives "set-cookie" back as string[] — this
    // cast reflects the actual runtime shape.
    return res.headers["set-cookie"] as unknown as string[];
  }

  it("saves the profile, sets isOnboarded to true, and records ToS consent", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAndGetCookie(app);

    const res = await request(app)
      .post("/api/v1/users/onboarding")
      .set("Cookie", cookie)
      .send({ name: "Anna Nováková", isLender: true, phoneNumber: "+420123456789", tosAccepted: true });

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({
      name: "Anna Nováková",
      isLender: true,
      phoneNumber: "+420123456789",
      isOnboarded: true,
    });

    const [row] = await testDb.select().from(users).where(eq(users.email, "onboard-me@example.com"));
    expect(row.tosAcceptedAt).not.toBeNull();
    expect(row.tosVersion).toBe("1.0");
  });

  it("rejects with 401 when there is no session", async () => {
    const app = createApp({ db: testDb });
    const res = await request(app)
      .post("/api/v1/users/onboarding")
      .send({ name: "Anna Nováková", isLender: true, phoneNumber: "+420123456789", tosAccepted: true });
    expect(res.status).toBe(401);
  });

  it("rejects a non-boolean isLender with 400", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAndGetCookie(app);

    const res = await request(app)
      .post("/api/v1/users/onboarding")
      .set("Cookie", cookie)
      .send({ name: "Anna Nováková", isLender: "yes", phoneNumber: "+420123456789", tosAccepted: true });

    expect(res.status).toBe(400);
  });

  it("rejects a malformed phone number with 400", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAndGetCookie(app);

    const res = await request(app)
      .post("/api/v1/users/onboarding")
      .set("Cookie", cookie)
      .send({ name: "Anna Nováková", isLender: true, phoneNumber: "123", tosAccepted: true });

    expect(res.status).toBe(400);
  });

  it("rejects an empty name with 400", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAndGetCookie(app);

    const res = await request(app)
      .post("/api/v1/users/onboarding")
      .set("Cookie", cookie)
      .send({ name: "", isLender: true, phoneNumber: "+420123456789", tosAccepted: true });

    expect(res.status).toBe(400);
  });

  it("rejects a whitespace-only or over-long name with 400", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAndGetCookie(app);

    for (const name of ["   ", "a".repeat(101)]) {
      const res = await request(app)
        .post("/api/v1/users/onboarding")
        .set("Cookie", cookie)
        .send({ name, isLender: true, phoneNumber: "+420123456789", tosAccepted: true });
      expect(res.status).toBe(400);
    }
  });

  it("rejects onboarding with 400 when ToS is not accepted, and does not onboard the user", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAndGetCookie(app);

    const res = await request(app)
      .post("/api/v1/users/onboarding")
      .set("Cookie", cookie)
      .send({ name: "Anna Nováková", isLender: true, phoneNumber: "+420123456789", tosAccepted: false });

    expect(res.status).toBe(400);

    const [row] = await testDb.select().from(users).where(eq(users.email, "onboard-me@example.com"));
    expect(row.isOnboarded).toBe(false);
    expect(row.tosAcceptedAt).toBeNull();
  });

  it("rejects a second onboarding attempt with 409, and leaves the original profile untouched", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAndGetCookie(app);

    await request(app)
      .post("/api/v1/users/onboarding")
      .set("Cookie", cookie)
      .send({ name: "Anna Nováková", isLender: true, phoneNumber: "+420123456789", tosAccepted: true });

    const res = await request(app)
      .post("/api/v1/users/onboarding")
      .set("Cookie", cookie)
      .send({ name: "Someone Else", isLender: false, phoneNumber: "+420999999999", tosAccepted: true });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("You have already completed onboarding");

    const [row] = await testDb.select().from(users).where(eq(users.email, "onboard-me@example.com"));
    expect(row.name).toBe("Anna Nováková");
    expect(row.isLender).toBe(true);
    expect(row.phoneNumber).toBe("+420123456789");
  });
});

describe("PATCH /users/me", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  async function registerOnboardedLender(app: ReturnType<typeof createApp>): Promise<string[]> {
    const registerRes = await request(app)
      .post("/api/v1/auth/register")
      .send({ email: "settings-check@example.com", password: "password123" });
    // supertest/superagent types `headers` as Record<string, string>, but
    // Node's http layer always gives "set-cookie" back as string[] — this
    // cast reflects the actual runtime shape.
    const cookie = registerRes.headers["set-cookie"] as unknown as string[];
    await request(app)
      .post("/api/v1/users/onboarding")
      .set("Cookie", cookie)
      .send({ name: "Original Name", isLender: true, phoneNumber: "+420111111111", tosAccepted: true });
    return cookie;
  }

  it("updates name and phoneNumber, leaving isLender and isOnboarded unchanged", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerOnboardedLender(app);

    const res = await request(app)
      .patch("/api/v1/users/me")
      .set("Cookie", cookie)
      .send({ name: "Updated Name", phoneNumber: "+420222222222" });

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({
      name: "Updated Name",
      phoneNumber: "+420222222222",
      isLender: true,
      isOnboarded: true,
    });

    const [row] = await testDb.select().from(users).where(eq(users.email, "settings-check@example.com"));
    expect(row.name).toBe("Updated Name");
    expect(row.phoneNumber).toBe("+420222222222");
    expect(row.isLender).toBe(true);
    expect(row.isOnboarded).toBe(true);
  });

  it("rejects with 401 when there is no session", async () => {
    const app = createApp({ db: testDb });
    const res = await request(app)
      .patch("/api/v1/users/me")
      .send({ name: "Updated Name", phoneNumber: "+420222222222" });
    expect(res.status).toBe(401);
  });

  it("rejects an empty name with 400", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerOnboardedLender(app);

    const res = await request(app)
      .patch("/api/v1/users/me")
      .set("Cookie", cookie)
      .send({ name: "", phoneNumber: "+420222222222" });

    expect(res.status).toBe(400);
  });

  it("rejects a whitespace-only name with 400", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerOnboardedLender(app);

    const res = await request(app)
      .patch("/api/v1/users/me")
      .set("Cookie", cookie)
      .send({ name: "   ", phoneNumber: "+420222222222" });

    expect(res.status).toBe(400);
  });

  it("rejects a malformed phone number with 400", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerOnboardedLender(app);

    const res = await request(app)
      .patch("/api/v1/users/me")
      .set("Cookie", cookie)
      .send({ name: "Updated Name", phoneNumber: "123" });

    expect(res.status).toBe(400);
  });

  it("ignores extra fields and never changes isLender, isOnboarded, emailVerified, or passwordHash", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerOnboardedLender(app);

    const [beforeRow] = await testDb.select().from(users).where(eq(users.email, "settings-check@example.com"));

    const res = await request(app).patch("/api/v1/users/me").set("Cookie", cookie).send({
      name: "Updated Name",
      phoneNumber: "+420222222222",
      isLender: false,
      isOnboarded: false,
      emailVerified: true,
      passwordHash: "not-a-real-hash",
    });

    expect(res.status).toBe(200);
    const [afterRow] = await testDb.select().from(users).where(eq(users.email, "settings-check@example.com"));
    expect(afterRow.isLender).toBe(true);
    expect(afterRow.isOnboarded).toBe(true);
    expect(afterRow.emailVerified).toBe(false);
    expect(afterRow.passwordHash).toBe(beforeRow.passwordHash);
  });
});

describe("POST /users/me/packeta-pickup-point", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  async function registerAndGetCookie(app: ReturnType<typeof createApp>): Promise<string[]> {
    const res = await request(app)
      .post("/api/v1/auth/register")
      .send({ email: "pickup-point-user@example.com", password: "password123" });
    // supertest/superagent types `headers` as Record<string, string>, but
    // Node's http layer always gives "set-cookie" back as string[] — this
    // cast reflects the actual runtime shape.
    return res.headers["set-cookie"] as unknown as string[];
  }

  it("sets the user's default Packeta pickup point and returns it in the response", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAndGetCookie(app);

    const res = await request(app)
      .post("/api/v1/users/me/packeta-pickup-point")
      .set("Cookie", cookie)
      .send({ pickupPointId: "123456" });

    expect(res.status).toBe(200);
    expect(res.body.user.packetaDefaultPickupPointId).toBe("123456");

    const [row] = await testDb.select().from(users).where(eq(users.email, "pickup-point-user@example.com"));
    expect(row.packetaDefaultPickupPointId).toBe("123456");
  });

  it("also sets and returns the pickup point name when provided", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAndGetCookie(app);

    const res = await request(app)
      .post("/api/v1/users/me/packeta-pickup-point")
      .set("Cookie", cookie)
      .send({ pickupPointId: "123456", pickupPointName: "Brno, Z-BOX Hlavni nadrazi" });

    expect(res.status).toBe(200);
    expect(res.body.user.packetaDefaultPickupPointName).toBe("Brno, Z-BOX Hlavni nadrazi");

    const [row] = await testDb.select().from(users).where(eq(users.email, "pickup-point-user@example.com"));
    expect(row.packetaDefaultPickupPointName).toBe("Brno, Z-BOX Hlavni nadrazi");
  });

  it("rejects with 401 when there is no session", async () => {
    const app = createApp({ db: testDb });
    const res = await request(app).post("/api/v1/users/me/packeta-pickup-point").send({ pickupPointId: "123456" });
    expect(res.status).toBe(401);
  });

  it("rejects an empty pickupPointId with 400", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAndGetCookie(app);

    const res = await request(app)
      .post("/api/v1/users/me/packeta-pickup-point")
      .set("Cookie", cookie)
      .send({ pickupPointId: "" });

    expect(res.status).toBe(400);
  });

  it("rejects a non-numeric pickupPointId with 400", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerAndGetCookie(app);

    const res = await request(app)
      .post("/api/v1/users/me/packeta-pickup-point")
      .set("Cookie", cookie)
      .send({ pickupPointId: "packeta-point-123" });

    expect(res.status).toBe(400);
  });
});

describe("POST /users/me/become-lender", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  async function registerOnboardedCustomer(app: ReturnType<typeof createApp>): Promise<string[]> {
    const registerRes = await request(app)
      .post("/api/v1/auth/register")
      .send({ email: "future-lender@example.com", password: "password123" });
    // supertest/superagent types `headers` as Record<string, string>, but
    // Node's http layer always gives "set-cookie" back as string[] — this
    // cast reflects the actual runtime shape.
    const cookie = registerRes.headers["set-cookie"] as unknown as string[];
    await request(app)
      .post("/api/v1/users/onboarding")
      .set("Cookie", cookie)
      .send({ name: "Future Lender", isLender: false, phoneNumber: "+420123456789", tosAccepted: true });
    return cookie;
  }

  it("turns a customer who completed onboarding into a lender", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerOnboardedCustomer(app);

    const res = await request(app).post("/api/v1/users/me/become-lender").set("Cookie", cookie);

    expect(res.status).toBe(200);
    expect(res.body.user.isLender).toBe(true);

    const [row] = await testDb.select().from(users).where(eq(users.email, "future-lender@example.com"));
    expect(row.isLender).toBe(true);
  });

  it("is idempotent for a user who is already a lender", async () => {
    const app = createApp({ db: testDb });
    const cookie = await registerOnboardedCustomer(app);
    await request(app).post("/api/v1/users/me/become-lender").set("Cookie", cookie);

    const res = await request(app).post("/api/v1/users/me/become-lender").set("Cookie", cookie);

    expect(res.status).toBe(200);
    expect(res.body.user.isLender).toBe(true);
  });

  it("rejects with 409 when the user hasn't completed onboarding", async () => {
    const app = createApp({ db: testDb });
    const registerRes = await request(app)
      .post("/api/v1/auth/register")
      .send({ email: "not-onboarded@example.com", password: "password123" });
    const cookie = registerRes.headers["set-cookie"];

    const res = await request(app).post("/api/v1/users/me/become-lender").set("Cookie", cookie);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Complete onboarding first");
  });

  it("rejects with 401 when there is no session", async () => {
    const app = createApp({ db: testDb });
    const res = await request(app).post("/api/v1/users/me/become-lender");
    expect(res.status).toBe(401);
  });
});

afterAll(async () => {
  await closeTestDb();
});
