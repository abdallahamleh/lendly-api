import { describe, it, expect, afterAll } from "vitest";
import { sql } from "drizzle-orm";
import { testDb, closeTestDb } from "../test-helpers/db.js";
import {
  BOOKING_STATUSES,
  OUT_STATUSES,
  CANCELLABLE_STATUSES,
  BLOCKING_STATUSES,
  CLOSE_REASONS,
  BOOKING_ROLES,
} from "./statuses.js";

describe("statuses constants", () => {
  it("BLOCKING_STATUSES is pending plus every OUT_STATUS", () => {
    expect(BLOCKING_STATUSES).toEqual(["pending", ...OUT_STATUSES]);
  });

  it("BOOKING_ROLES has exactly lender and customer, no duplicates", () => {
    expect(new Set(BOOKING_ROLES)).toEqual(new Set(["lender", "customer"]));
    expect(new Set(BOOKING_ROLES).size).toBe(BOOKING_ROLES.length);
  });

  it("every status referenced by the derived lists is a real BOOKING_STATUS", () => {
    for (const status of [...OUT_STATUSES, ...CANCELLABLE_STATUSES, ...BLOCKING_STATUSES]) {
      expect(BOOKING_STATUSES).toContain(status);
    }
  });

  it("has no duplicate statuses or close reasons", () => {
    expect(new Set(BOOKING_STATUSES).size).toBe(BOOKING_STATUSES.length);
    expect(new Set(CLOSE_REASONS).size).toBe(CLOSE_REASONS.length);
  });
});

describe("bookings_one_out_per_item index", () => {
  afterAll(async () => {
    await closeTestDb();
  });

  it("guards exactly OUT_STATUSES in the DB", async () => {
    const result = await testDb.execute<{ indexdef: string }>(
      sql`SELECT indexdef FROM pg_indexes WHERE tablename = 'bookings' AND indexname = 'bookings_one_out_per_item'`,
    );
    expect(result.length).toBe(1);
    const indexdef = result[0]!.indexdef;

    // Pull every 'status_value'::booking_status literal out of the index
    // predicate and compare the set against OUT_STATUSES — this is what
    // keeps the DB guard and the exported constant from drifting apart.
    const statusesInIndex = [...indexdef.matchAll(/'([a-z_]+)'::booking_status/g)].map((m) => m[1]);

    expect(new Set(statusesInIndex)).toEqual(new Set(OUT_STATUSES));
  });

  it("has a companion one-pending-per-customer-item index", async () => {
    const result = await testDb.execute<{ indexdef: string }>(
      sql`SELECT indexdef FROM pg_indexes WHERE tablename = 'bookings' AND indexname = 'bookings_one_pending_per_customer_item'`,
    );
    expect(result.length).toBe(1);
    expect(result[0]!.indexdef).toContain("'pending'::booking_status");
  });
});
