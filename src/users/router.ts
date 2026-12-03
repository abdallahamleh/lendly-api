import { Router } from "express";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { db as dbType } from "../db/client.js";
import { users } from "../db/schema.js";
import { validateBody, noNul, NO_NUL_MESSAGE } from "../http.js";
import { requireAuth, type AuthedRequest } from "../auth/require-auth.js";
import { toPublicUser } from "./public-user.js";

const CURRENT_TOS_VERSION = "1.0";

const nameSchema = z.string().trim().min(1).max(100).refine(noNul, NO_NUL_MESSAGE);
const phoneNumberSchema = z.string().regex(/^\+\d{9,15}$/, "Enter a valid phone number, e.g. +420123456789");

const onboardingSchema = z.object({
  name: nameSchema,
  isLender: z.boolean(),
  phoneNumber: phoneNumberSchema,
  tosAccepted: z.literal(true, { message: "You must accept the Terms of Service and Privacy Policy" }),
});

const updateProfileSchema = z.object({
  name: nameSchema,
  phoneNumber: phoneNumberSchema,
});

const packetaPickupPointSchema = z.object({
  // Packeta pickup-point ids are numeric.
  pickupPointId: z.string().regex(/^\d{1,12}$/),
  pickupPointName: z.string().min(1).max(200).refine(noNul, NO_NUL_MESSAGE).optional(),
});

export function createUsersRouter(db: typeof dbType): Router {
  const router = Router();

  router.post("/onboarding", requireAuth(db), validateBody(onboardingSchema), async (req, res) => {
    const { name, isLender, phoneNumber } = req.body as z.infer<typeof onboardingSchema>;
    const { userId } = req as AuthedRequest;

    const [existing] = await db.select().from(users).where(eq(users.id, userId));
    if (existing?.isOnboarded) {
      res.status(409).json({ error: "You have already completed onboarding" });
      return;
    }

    const [user] = await db
      .update(users)
      .set({
        name,
        isLender,
        phoneNumber,
        isOnboarded: true,
        tosAcceptedAt: new Date(),
        tosVersion: CURRENT_TOS_VERSION,
      })
      .where(eq(users.id, userId))
      .returning();

    res.status(200).json({ user: toPublicUser(user) });
  });

  router.patch("/me", requireAuth(db), validateBody(updateProfileSchema), async (req, res) => {
    const { name, phoneNumber } = req.body as z.infer<typeof updateProfileSchema>;
    const { userId } = req as AuthedRequest;

    const [user] = await db.update(users).set({ name, phoneNumber }).where(eq(users.id, userId)).returning();

    res.status(200).json({ user: toPublicUser(user) });
  });

  router.post("/me/become-lender", requireAuth(db), async (req, res) => {
    const { userId } = req as AuthedRequest;

    const [existing] = await db.select().from(users).where(eq(users.id, userId));
    if (!existing?.isOnboarded) {
      res.status(409).json({ error: "Complete onboarding first" });
      return;
    }

    const [user] = await db.update(users).set({ isLender: true }).where(eq(users.id, userId)).returning();

    res.status(200).json({ user: toPublicUser(user) });
  });

  router.post("/me/packeta-pickup-point", requireAuth(db), validateBody(packetaPickupPointSchema), async (req, res) => {
    const { pickupPointId, pickupPointName } = req.body as z.infer<typeof packetaPickupPointSchema>;
    const { userId } = req as AuthedRequest;
    const [user] = await db
      .update(users)
      .set({ packetaDefaultPickupPointId: pickupPointId, packetaDefaultPickupPointName: pickupPointName ?? null })
      .where(eq(users.id, userId))
      .returning();
    res.status(200).json({ user: toPublicUser(user) });
  });

  return router;
}
