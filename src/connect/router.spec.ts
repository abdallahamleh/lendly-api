import { describe, it, expect, beforeEach, afterAll } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import { createApp } from "../app.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { users } from "../db/schema.js";
import { registerAsLender, registerAsClient } from "../test-helpers/items.js";
import { FakePaymentProvider } from "../payments/fake-payment-provider.js";

// registerAsLender pre-enables payouts (Step 6 of task 3) so most other spec
// files don't have to think about Connect. These tests are specifically about
// the not-yet-connected state, so reset the flags it sets before each case.
async function resetPayouts(email: string): Promise<void> {
  await testDb.update(users).set({ stripePayoutsEnabled: false, stripeAccountId: null }).where(eq(users.email, email));
}

describe("POST /connect/onboarding", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("rejects with 401 when there is no session", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });

    const res = await request(app).post("/api/v1/connect/onboarding");

    expect(res.status).toBe(401);
  });

  it("rejects with 403 for a non-lender", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const cookie = await registerAsClient(app);

    const res = await request(app).post("/api/v1/connect/onboarding").set("Cookie", cookie);

    expect(res.status).toBe(403);
  });

  it("rejects with 403 for an unverified lender", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const registerRes = await request(app)
      .post("/api/v1/auth/register")
      .send({ email: "unverified-connect@example.com", password: "password123" });
    const cookie = registerRes.headers["set-cookie"];
    await request(app)
      .post("/api/v1/users/onboarding")
      .set("Cookie", cookie)
      .send({ name: "Unverified Lender", isLender: true, phoneNumber: "+420123456789", tosAccepted: true });

    const res = await request(app).post("/api/v1/connect/onboarding").set("Cookie", cookie);

    expect(res.status).toBe(403);
  });

  it("creates a Connect account when none exists", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const email = "new-connect@example.com";
    const cookie = await registerAsLender(app, email);
    await resetPayouts(email);

    const res = await request(app).post("/api/v1/connect/onboarding").set("Cookie", cookie);

    expect(res.status).toBe(200);
    expect(res.body.url).toBeTypeOf("string");
    const [user] = await testDb.select().from(users).where(eq(users.email, email));
    expect(user.stripeAccountId).not.toBeNull();
    expect(paymentProvider.accounts.size).toBe(1);
  });

  it("reuses the existing account on a second call", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const email = "repeat-connect@example.com";
    const cookie = await registerAsLender(app, email);
    await resetPayouts(email);

    const firstRes = await request(app).post("/api/v1/connect/onboarding").set("Cookie", cookie);
    const secondRes = await request(app).post("/api/v1/connect/onboarding").set("Cookie", cookie);

    expect(firstRes.status).toBe(200);
    expect(secondRes.status).toBe(200);
    expect(firstRes.body.url).toBeTypeOf("string");
    expect(secondRes.body.url).toBeTypeOf("string");
    expect(paymentProvider.accounts.size).toBe(1);
  });
});

describe("GET /connect/status", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("reports no account when none exists", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const email = "status-no-account@example.com";
    const cookie = await registerAsLender(app, email);
    await resetPayouts(email);

    const res = await request(app).get("/api/v1/connect/status").set("Cookie", cookie);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ hasAccount: false, payoutsEnabled: false });
  });

  it("reflects the provider's payoutsEnabled state and syncs the DB flag both ways", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const email = "status-toggle@example.com";
    const cookie = await registerAsLender(app, email);
    await resetPayouts(email);

    const onboardRes = await request(app).post("/api/v1/connect/onboarding").set("Cookie", cookie);
    expect(onboardRes.status).toBe(200);
    const [{ stripeAccountId }] = await testDb.select().from(users).where(eq(users.email, email));
    const accountId = stripeAccountId!;

    paymentProvider.setPayoutsEnabled(accountId, true);
    const enabledRes = await request(app).get("/api/v1/connect/status").set("Cookie", cookie);
    expect(enabledRes.status).toBe(200);
    expect(enabledRes.body).toEqual({ hasAccount: true, payoutsEnabled: true });
    const [enabledUser] = await testDb.select().from(users).where(eq(users.email, email));
    expect(enabledUser.stripePayoutsEnabled).toBe(true);

    paymentProvider.setPayoutsEnabled(accountId, false);
    const disabledRes = await request(app).get("/api/v1/connect/status").set("Cookie", cookie);
    expect(disabledRes.status).toBe(200);
    expect(disabledRes.body).toEqual({ hasAccount: true, payoutsEnabled: false });
    const [disabledUser] = await testDb.select().from(users).where(eq(users.email, email));
    expect(disabledUser.stripePayoutsEnabled).toBe(false);
  });
});

describe("payment provider outage", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("returns 503 payment_provider_unavailable from onboarding and status", async () => {
    const paymentProvider = new FakePaymentProvider();
    const app = createApp({ db: testDb, paymentProvider });
    const email = "outage-connect@example.com";
    const cookie = await registerAsLender(app, email);
    await resetPayouts(email);

    paymentProvider.failNext("createConnectAccount");
    const onboardRes = await request(app).post("/api/v1/connect/onboarding").set("Cookie", cookie);
    expect(onboardRes.status).toBe(503);
    expect(onboardRes.body.code).toBe("payment_provider_unavailable");

    expect((await request(app).post("/api/v1/connect/onboarding").set("Cookie", cookie)).status).toBe(200);
    paymentProvider.failNext("retrieveConnectAccount");
    const statusRes = await request(app).get("/api/v1/connect/status").set("Cookie", cookie);
    expect(statusRes.status).toBe(503);
    expect(statusRes.body.code).toBe("payment_provider_unavailable");
  });
});

afterAll(async () => {
  await closeTestDb();
});
