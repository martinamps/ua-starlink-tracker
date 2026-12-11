/**
 * One reading of a stated deadline for everything that counts toward it. A
 * target "by the end of 2026" runs to the end of its day in UTC, the clock
 * listing dates are written on. The pace page once read the same day as noon
 * UTC, the type pages as 23:59:59 and the month accounts as a whole month, so
 * a target left one page twelve hours before another. Pure: no clock is read.
 */

const DAY_MS = 86_400_000;
/** A mean month, as the pace charts count one. */
export const MONTH_MS = 30.4375 * DAY_MS;

/** The first instant after a YYYY-MM-DD deadline day, UTC. */
export function deadlineEndMs(deadline: string): number {
  return Date.parse(`${deadline.slice(0, 10)}T00:00:00Z`) + DAY_MS;
}

/** The deadline's day is over. */
export function deadlinePassed(deadline: string, nowMs: number): boolean {
  return nowMs >= deadlineEndMs(deadline);
}

/**
 * Months from `nowMs` to the end of the deadline's day, for a rate "a month".
 * Null once the day is over, and null with under one month to run: what is
 * left divided by a fraction of a month is no monthly rate. With 75 aircraft
 * to go on the last morning of 2026 that division printed "9,132 a month
 * needed". In its last month a target is said as a count to go by its date.
 */
export function monthsToDeadline(
  deadline: string,
  nowMs: number,
  monthMs = MONTH_MS
): number | null {
  const months = (deadlineEndMs(deadline) - nowMs) / monthMs;
  return months >= 1 ? months : null;
}

/** The deadline is still ahead with under a month to run. */
export function inLastMonth(deadline: string, nowMs: number): boolean {
  return !deadlinePassed(deadline, nowMs) && monthsToDeadline(deadline, nowMs) === null;
}
