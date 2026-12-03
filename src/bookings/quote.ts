import { MIN_RENTAL_DAYS, MAX_RENTAL_DAYS, MIN_BOOKING_TOTAL_CZK, MAX_BOOKING_TOTAL_CZK } from "./statuses.js";

export interface Quote {
  days: number;
  rentalFeeCzk: number;
  commissionCzk: number;
  lenderPayoutCzk: number;
}

// The platform's cut of each rental fee (also returned with each item).
export const COMMISSION_RATE = 0.1;

export function computeQuote(pricePerDayCzk: number, days: number, commissionRate: number): Quote {
  const rentalFeeCzk = pricePerDayCzk * days;
  const commissionCzk = Math.round(rentalFeeCzk * commissionRate);
  return { days, rentalFeeCzk, commissionCzk, lenderPayoutCzk: rentalFeeCzk - commissionCzk };
}

export class QuoteError extends Error {}

export function buildQuote(input: { pricePerDayCzk: number; days: number }): Quote {
  const { days } = input;
  if (!Number.isInteger(days) || days < MIN_RENTAL_DAYS || days > MAX_RENTAL_DAYS) {
    throw new QuoteError(`Rentals must be between ${MIN_RENTAL_DAYS} and ${MAX_RENTAL_DAYS} days`);
  }
  const quote = computeQuote(input.pricePerDayCzk, days, COMMISSION_RATE);
  if (quote.rentalFeeCzk < MIN_BOOKING_TOTAL_CZK) {
    throw new QuoteError(`The rental total must be at least ${MIN_BOOKING_TOTAL_CZK} Kč`);
  }
  if (quote.rentalFeeCzk > MAX_BOOKING_TOTAL_CZK) {
    throw new QuoteError(`The rental total can be at most ${MAX_BOOKING_TOTAL_CZK} Kč`);
  }
  return quote;
}
