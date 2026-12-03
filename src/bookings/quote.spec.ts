import { describe, it, expect } from "vitest";
import { buildQuote, computeQuote, QuoteError } from "./quote.js";

describe("buildQuote", () => {
  it("returns the quote for a valid 3-day booking", () => {
    const result = buildQuote({ pricePerDayCzk: 100, days: 3 });

    expect(result).toEqual({ days: 3, rentalFeeCzk: 300, commissionCzk: 30, lenderPayoutCzk: 270 });
  });

  it("rejects 0 days", () => {
    expect(() => buildQuote({ pricePerDayCzk: 100, days: 0 })).toThrow(QuoteError);
    expect(() => buildQuote({ pricePerDayCzk: 100, days: 0 })).toThrow("Rentals must be between 1 and 14 days");
  });

  it("rejects 15 days", () => {
    expect(() => buildQuote({ pricePerDayCzk: 100, days: 15 })).toThrow(QuoteError);
  });

  it("allows exactly 1 day and exactly 14 days", () => {
    expect(buildQuote({ pricePerDayCzk: 100, days: 1 }).days).toBe(1);
    expect(buildQuote({ pricePerDayCzk: 100, days: 14 }).days).toBe(14);
  });

  it("accepts 8 Kč/day at 13 days — 104 Kč, over the 100 Kč minimum", () => {
    const result = buildQuote({ pricePerDayCzk: 8, days: 13 });

    expect(result.rentalFeeCzk).toBe(104);
  });

  it("rejects 8 Kč/day at 12 days — 96 Kč, under the 100 Kč minimum", () => {
    expect(() => buildQuote({ pricePerDayCzk: 8, days: 12 })).toThrow(QuoteError);
    expect(() => buildQuote({ pricePerDayCzk: 8, days: 12 })).toThrow("The rental total must be at least 100 Kč");
  });

  it("checks the day-count bound before the total-minimum check", () => {
    // 15 days at 8 Kč/day would also be under some hypothetical bound, but the
    // day-count error must win — asserted via the message, not just the throw.
    expect(() => buildQuote({ pricePerDayCzk: 8, days: 15 })).toThrow("Rentals must be between 1 and 14 days");
  });

  it("rejects a total above 999,999 Kč (Stripe's unit_amount cap) and allows exactly that boundary side", () => {
    expect(() => buildQuote({ pricePerDayCzk: 80000, days: 14 })).toThrow(QuoteError);
    expect(buildQuote({ pricePerDayCzk: 71428, days: 14 }).rentalFeeCzk).toBe(999_992);
  });
});

describe("computeQuote", () => {
  it("multiplies price by days and takes the commission", () => {
    expect(computeQuote(100, 3, 0.1)).toEqual({ days: 3, rentalFeeCzk: 300, commissionCzk: 30, lenderPayoutCzk: 270 });
  });
  it("rounds the commission to a whole crown and never loses a crown", () => {
    const q = computeQuote(105, 1, 0.1); // 10.5 -> 11
    expect(q.commissionCzk).toBe(11);
    expect(q.commissionCzk + q.lenderPayoutCzk).toBe(q.rentalFeeCzk);
  });
});
