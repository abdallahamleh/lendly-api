// The customer's preferred in-person pickup day: from today + 2 to today + 4,
// as calendar days in Europe/Prague. Informational only; nothing acts on it.
export const MIN_PICKUP_DAYS_AHEAD = 2,
  MAX_PICKUP_DAYS_AHEAD = 4;

// en-CA formats as YYYY-MM-DD.
const pragueDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague" });

function addDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function pickupDateRange(now: Date): { min: string; max: string } {
  const today = pragueDate.format(now);
  return { min: addDays(today, MIN_PICKUP_DAYS_AHEAD), max: addDays(today, MAX_PICKUP_DAYS_AHEAD) };
}

export function isValidPickupDate(value: string, now: Date): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  // A real date round-trips unchanged (2026-02-30 doesn't; 2026-13-01 is invalid).
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return false;
  const { min, max } = pickupDateRange(now);
  return value >= min && value <= max;
}
