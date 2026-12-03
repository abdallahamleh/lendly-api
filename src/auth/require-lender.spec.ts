import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import type { Response, NextFunction } from "express";
import { requireLender } from "./require-lender.js";
import type { AuthedRequest } from "./require-auth.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { users } from "../db/schema.js";

function fakeResponse(): Response {
  const res = {} as Response;
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
}

describe("requireLender", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it("calls next() when the user has isLender: true", async () => {
    const [user] = await testDb
      .insert(users)
      .values({ email: "lender@example.com", isLender: true, isOnboarded: true })
      .returning();
    const req = { userId: user.id } as AuthedRequest;
    const res = fakeResponse();
    const next: NextFunction = vi.fn();

    await requireLender(testDb)(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it("responds 403 when the user has isLender: false", async () => {
    const [user] = await testDb
      .insert(users)
      .values({ email: "client@example.com", isLender: false, isOnboarded: true })
      .returning();
    const req = { userId: user.id } as AuthedRequest;
    const res = fakeResponse();
    const next: NextFunction = vi.fn();

    await requireLender(testDb)(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: "Lender role required" });
  });
});
