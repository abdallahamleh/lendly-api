import type { Request, Response, NextFunction } from "express";
import { eq } from "drizzle-orm";
import type { db as dbType } from "../db/client.js";
import { users } from "../db/schema.js";
import type { AuthedRequest } from "../auth/require-auth.js";

export function requirePayoutReady(db: typeof dbType) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const { userId } = req as AuthedRequest;
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    if (!user?.stripePayoutsEnabled) {
      res.status(403).json({ error: "Set up payouts before creating a listing", code: "connect_required" });
      return;
    }
    next();
  };
}
