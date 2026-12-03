import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import type { Response, NextFunction } from "express";
import { requireVerifiedEmail } from "./require-verified-email.js";
import type { AuthedRequest } from "./require-auth.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { users } from "../db/schema.js";

function fakeResponse(): Response {
  const res = {} as Response;
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
}

describe("requireVerifiedEmail", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it("calls next() when the user's email is verified", async () => {
    const [user] = await testDb
      .insert(users)
      .values({ email: "verified@example.com", emailVerified: true })
      .returning();
    const req = { userId: user.id } as AuthedRequest;
    const res = fakeResponse();
    const next: NextFunction = vi.fn();

    await requireVerifiedEmail(testDb)(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it("responds 403 when the user's email is not verified", async () => {
    const [user] = await testDb
      .insert(users)
      .values({ email: "unverified@example.com", emailVerified: false })
      .returning();
    const req = { userId: user.id } as AuthedRequest;
    const res = fakeResponse();
    const next: NextFunction = vi.fn();

    await requireVerifiedEmail(testDb)(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: "Email verification required", code: "email_not_verified" });
  });
});
