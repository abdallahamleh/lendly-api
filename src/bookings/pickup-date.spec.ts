import { describe, it, expect } from "vitest";
import { pickupDateRange, isValidPickupDate } from "./pickup-date.js";

describe("pickupDateRange", () => {
  it("uses the Prague calendar day: 23:30 Prague on 3 Nov gives 5-7 Nov", () => {
    expect(pickupDateRange(new Date("2026-11-03T22:30:00Z"))).toEqual({ min: "2026-11-05", max: "2026-11-07" });
  });

  it("past Prague midnight (00:30 on 4 Nov, still 3 Nov in UTC) gives 6-8 Nov", () => {
    expect(pickupDateRange(new Date("2026-11-03T23:30:00Z"))).toEqual({ min: "2026-11-06", max: "2026-11-08" });
  });

  it("crosses a month end", () => {
    expect(pickupDateRange(new Date("2026-11-29T10:00:00Z"))).toEqual({ min: "2026-12-01", max: "2026-12-03" });
  });
});

describe("isValidPickupDate", () => {
  const now = new Date("2026-11-03T22:30:00Z"); // 23:30 Prague, 3 Nov

  it("accepts today + 2 to today + 4", () => {
    for (const day of ["2026-11-05", "2026-11-06", "2026-11-07"]) expect(isValidPickupDate(day, now)).toBe(true);
  });

  it("refuses today + 1 and today + 5", () => {
    expect(isValidPickupDate("2026-11-04", now)).toBe(false);
    expect(isValidPickupDate("2026-11-08", now)).toBe(false);
  });

  it("refuses malformed and impossible dates", () => {
    for (const value of ["2026-13-01", "2026-02-30", "2026-11-5", "5. 11. 2026", ""]) {
      expect(isValidPickupDate(value, now)).toBe(false);
    }
  });
});
