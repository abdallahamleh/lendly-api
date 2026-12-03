import type { Request, Response, NextFunction } from "express";
import { eq } from "drizzle-orm";
import type { db as dbType } from "../db/client.js";
import { users } from "../db/schema.js";
import { getSessionPayload, isSessionStale } from "./session.js";

export interface AuthedRequest extends Request {
  userId: string;
}

export function requireAuth(db: typeof dbType) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const session = await getSessionPayload(req);
    if (!session) {
      res.status(401).json({ error: "Not authenticated" });
      return;
    }

    const [user] = await db.select().from(users).where(eq(users.id, session.userId));
    // A block ends every session the user already has.
    if (!user || user.blockedAt) {
      res.status(401).json({ error: "Not authenticated" });
      return;
    }

    if (isSessionStale(session, user.passwordChangedAt)) {
      res.status(401).json({ error: "Session expired, please log in again" });
      return;
    }

    (req as AuthedRequest).userId = session.userId;
    next();
  };
}
