import type { Request, Response, NextFunction } from "express";
import { eq } from "drizzle-orm";
import type { db as dbType } from "../db/client.js";
import { users } from "../db/schema.js";
import type { AuthedRequest } from "./require-auth.js";

export function requireVerifiedEmail(db: typeof dbType) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const { userId } = req as AuthedRequest;
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    if (!user || !user.emailVerified) {
      res.status(403).json({ error: "Email verification required", code: "email_not_verified" });
      return;
    }
    next();
  };
}
