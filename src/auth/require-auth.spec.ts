import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import type { Request, Response, NextFunction } from "express";
import { eq } from "drizzle-orm";
import { requireAuth, type AuthedRequest } from "./require-auth.js";
import { SESSION_COOKIE_NAME, createSessionToken } from "./session.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { users } from "../db/schema.js";

function fakeRequest(cookieHeader: string | undefined): Request {
  return { headers: { cookie: cookieHeader } } as Request;
}

function fakeResponse(): Response {
  const res = {} as Response;
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
}

describe("requireAuth", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it("calls next() and attaches userId when the session is valid", async () => {
    const [user] = await testDb.insert(users).values({ email: "require-auth-valid@example.com" }).returning();
    const token = await createSessionToken(user.id, user.passwordChangedAt);
    const req = fakeRequest(`${SESSION_COOKIE_NAME}=${token}`);
    const res = fakeResponse();
    const next: NextFunction = vi.fn();

    await requireAuth(testDb)(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect((req as AuthedRequest).userId).toBe(user.id);
    expect(res.status).not.toHaveBeenCalled();
  });

  it("responds 401 and does not call next() when there is no session", async () => {
    const req = fakeRequest(undefined);
    const res = fakeResponse();
    const next: NextFunction = vi.fn();

    await requireAuth(testDb)(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ error: "Not authenticated" });
  });

  it("responds 401 when the underlying user no longer exists", async () => {
    const [user] = await testDb.insert(users).values({ email: "require-auth-deleted@example.com" }).returning();
    const token = await createSessionToken(user.id, user.passwordChangedAt);
    await testDb.delete(users).where(eq(users.id, user.id));

    const req = fakeRequest(`${SESSION_COOKIE_NAME}=${token}`);
    const res = fakeResponse();
    const next: NextFunction = vi.fn();

    await requireAuth(testDb)(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it("responds 401 with a session-expired message when the token was issued before a password change", async () => {
    const [user] = await testDb.insert(users).values({ email: "require-auth-stale-pwc@example.com" }).returning();
    const token = await createSessionToken(user.id, user.passwordChangedAt); // issued while passwordChangedAt is null
    await testDb.update(users).set({ passwordChangedAt: new Date() }).where(eq(users.id, user.id));

    const req = fakeRequest(`${SESSION_COOKIE_NAME}=${token}`);
    const res = fakeResponse();
    const next: NextFunction = vi.fn();

    await requireAuth(testDb)(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ error: "Session expired, please log in again" });
  });
});
