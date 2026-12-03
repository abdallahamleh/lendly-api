import { Router, type Request } from "express";
import { asc, desc, eq, ilike, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { db as dbType } from "../db/client.js";
import { users, type UserRow } from "../db/schema.js";
import type { AuthedRequest } from "../auth/require-auth.js";
import { escapeLikePattern, noNul, NO_NUL_MESSAGE } from "../http.js";

export interface AdminUser {
  id: string;
  email: string;
  name: string | null;
  emailVerified: boolean;
  isLender: boolean;
  isAdmin: boolean;
  blockedAt: string | null;
  createdAt: string;
}

function toAdminUser(user: UserRow): AdminUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    emailVerified: user.emailVerified,
    isLender: user.isLender,
    isAdmin: user.isAdmin,
    blockedAt: user.blockedAt?.toISOString() ?? null,
    createdAt: user.createdAt.toISOString(),
  };
}

// Same paging as item search; an empty q lists everyone.
const listQuerySchema = z.object({
  q: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().refine(noNul, NO_NUL_MESSAGE).trim().optional(),
  ),
  limit: z.coerce.number().int().positive().max(100).default(20),
  offset: z.coerce.number().int().nonnegative().default(0),
});

const idParamSchema = z.uuid();
const actionSchema = z.enum(["block", "unblock", "promote", "demote"]);
type Action = z.infer<typeof actionSchema>;

// The columns an action sets, or null when there is nothing to change.
function changesFor(action: Action, target: UserRow): Partial<UserRow> | null {
  switch (action) {
    case "block":
      // Blocking again keeps the first blockedAt.
      return target.blockedAt ? null : { blockedAt: new Date() };
    case "unblock":
      return { blockedAt: null };
    case "promote":
      return { isAdmin: true };
    case "demote":
      return { isAdmin: false };
  }
}

// Mounted inside the admin router, so only admins get here.
export function createAdminUsersRouter(db: typeof dbType): Router {
  const router = Router();

  router.get("/", async (req, res) => {
    const parsed = listQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid query parameters" });
      return;
    }
    const { q, limit, offset } = parsed.data;
    let where: SQL | undefined;
    if (q) {
      const pattern = `%${escapeLikePattern(q)}%`;
      where = or(ilike(users.email, pattern), ilike(users.name, pattern));
    }

    const rows = await db
      .select()
      .from(users)
      .where(where)
      .orderBy(desc(users.createdAt), asc(users.id))
      .limit(limit)
      .offset(offset);
    const [{ count }] = await db
      .select({ count: sql`count(*)`.mapWith(Number) })
      .from(users)
      .where(where);

    res.status(200).json({ users: rows.map(toAdminUser), total: count });
  });

  router.post("/:id/:action", async (req: Request, res) => {
    const parsedAction = actionSchema.safeParse(req.params.action);
    if (!parsedAction.success) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const action = parsedAction.data;
    const parsedId = idParamSchema.safeParse(req.params.id);
    const [target] = parsedId.success ? await db.select().from(users).where(eq(users.id, parsedId.data)) : [];
    if (!target) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    // Nobody can block or demote themselves, so there is always an admin left.
    if ((action === "block" || action === "demote") && target.id === (req as AuthedRequest).userId) {
      res.status(409).json({ error: "You can't do this to your own account", code: "cannot_change_self" });
      return;
    }

    const changes = changesFor(action, target);
    const [updated] = changes
      ? await db.update(users).set(changes).where(eq(users.id, target.id)).returning()
      : [target];
    res.status(200).json({ user: toAdminUser(updated ?? target) });
  });

  return router;
}
