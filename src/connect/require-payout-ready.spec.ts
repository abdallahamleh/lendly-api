import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import type { Response, NextFunction } from "express";
import { requirePayoutReady } from "./require-payout-ready.js";
import type { AuthedRequest } from "../auth/require-auth.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { users } from "../db/schema.js";

function fakeResponse(): Response {
  const res = {} as Response;
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
}

describe("requirePayoutReady", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it("calls next() when the user has stripePayoutsEnabled: true", async () => {
    const [user] = await testDb
      .insert(users)
      .values({
        email: "payout-ready@example.com",
        isLender: true,
        isOnboarded: true,
        stripePayoutsEnabled: true,
        stripeAccountId: "acct_test_payout_ready",
      })
      .returning();
    const req = { userId: user.id } as AuthedRequest;
    const res = fakeResponse();
    const next: NextFunction = vi.fn();

    await requirePayoutReady(testDb)(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it("responds 403 with code connect_required when the user has stripePayoutsEnabled: false", async () => {
    const [user] = await testDb
      .insert(users)
      .values({ email: "payout-not-ready@example.com", isLender: true, isOnboarded: true, stripePayoutsEnabled: false })
      .returning();
    const req = { userId: user.id } as AuthedRequest;
    const res = fakeResponse();
    const next: NextFunction = vi.fn();

    await requirePayoutReady(testDb)(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: "Set up payouts before creating a listing",
      code: "connect_required",
    });
  });
});
