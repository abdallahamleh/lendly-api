import type { Request, Response, NextFunction } from "express";
import { eq } from "drizzle-orm";
import type { db as dbType } from "../db/client.js";
import { users } from "../db/schema.js";
import type { AuthedRequest } from "./require-auth.js";

// Use after requireAuth. Non-admins get 404, not 403, so admin routes stay hidden.
export function requireAdmin(db: typeof dbType) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const { userId } = req as AuthedRequest;
    const [user] = await db.select({ isAdmin: users.isAdmin }).from(users).where(eq(users.id, userId));
    if (!user?.isAdmin) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    next();
  };
}
