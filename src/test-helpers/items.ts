import request from "supertest";
import { eq } from "drizzle-orm";
import { createApp } from "../app.js";
import { testDb } from "./db.js";
import { users } from "../db/schema.js";

// Parcel is validItemBody's default, so the lender gets a default pickup point here;
// tests about a missing pickup point unset it.
export const TEST_CUSTOMER_PICKUP_POINT_ID = "130001";

function assertOk(res: { status: number; body: unknown }, step: string): void {
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Test fixture ${step} failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
}

export async function registerAsLender(
  app: ReturnType<typeof createApp>,
  email = "lender@example.com",
): Promise<string[]> {
  const registerRes = await request(app).post("/api/v1/auth/register").send({ email, password: "password123" });
  // superagent types set-cookie as string, but at runtime it is string[].
  assertOk(registerRes, "register");
  const cookie = registerRes.headers["set-cookie"] as unknown as string[];
  await testDb
    .update(users)
    .set({
      emailVerified: true,
      stripePayoutsEnabled: true,
      stripeAccountId: `acct_test_${email}`,
      // Packeta pickup-point ids are numeric; a fixed value is fine here.
      packetaDefaultPickupPointId: "140001",
    })
    .where(eq(users.email, email));
  const onboardRes = await request(app)
    .post("/api/v1/users/onboarding")
    .set("Cookie", cookie)
    .send({ name: "Test Lender", isLender: true, phoneNumber: "+420123456789", tosAccepted: true });
  assertOk(onboardRes, "lender onboarding");
  return cookie;
}

export async function registerAsClient(
  app: ReturnType<typeof createApp>,
  email = "client@example.com",
): Promise<string[]> {
  const registerRes = await request(app).post("/api/v1/auth/register").send({ email, password: "password123" });
  assertOk(registerRes, "register");
  const cookie = registerRes.headers["set-cookie"] as unknown as string[];
  await testDb.update(users).set({ emailVerified: true }).where(eq(users.email, email));
  const onboardRes = await request(app)
    .post("/api/v1/users/onboarding")
    .set("Cookie", cookie)
    .send({ name: "Test Client", isLender: false, phoneNumber: "+420123456789", tosAccepted: true });
  assertOk(onboardRes, "client onboarding");
  return cookie;
}

export const validItemBody = {
  title: "Cordless Drill",
  description: "18V cordless drill with two batteries.",
  category: "power_tools",
  pricePerDayCzk: 150,
  handoverMethod: "box_fitting",
  location: "Brno-střed",
};
