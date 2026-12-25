/**
 * How far ahead the Starlink planes' schedule is read, so that a flight missing
 * from it is told from a read not made yet. Pure: callers bring the departures
 * and the clock.
 */

const HOUR = 3600;
const DAY = 24 * HOUR;

/**
 * Past this the schedule is still filling. On the reads of 22 Dec 2026, of the
 * flights missing from a day that looked full, a later read put 16% on a
 * Starlink plane with 24 to 36 hours to go, 30% with 36 to 42, and 64% past
 * that. Of 140 routes planned two days ahead, this limit kept more trips that
 * flew with Starlink on every leg than 40 hours did, and as many nearer in.
 */
export const HELD_SEC = 36 * HOUR;

/** Departures this close to a flight's time are its hour of the day. */
const AROUND_SEC = 3 * HOUR;
/** The hour is held at this share of what earlier days had at it. */
const HELD_SHARE = 0.75;
/** Fewer earlier days, or departures at the hour, than this say nothing. */
const HELD_MIN_DAYS = 3;
const HELD_MIN_DEPARTURES = 20;

/** Index of the first of `sorted` at or past `t`. */
function lowerBound(sorted: readonly number[], t: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Do we hold the Starlink planes' schedule for the hours around `departs`, so
 * that a flight missing from it has no such plane, and not merely a read we
 * haven't made? `departures` are the logged departures of Starlink planes, in
 * order, a week back and as far ahead as they were read; `readAt` when.
 *
 * Asked of the hours, not the day: a day fills from its morning on, so one
 * three-quarters full by its count can have an empty evening. The hours are
 * weighed against the same ones on the week's days already flown, so a feed
 * that stopped, a new database and a quiet hour all answer no.
 */
export function scheduleHeld(
  departures: readonly number[],
  readAt: number,
  departs: number
): boolean {
  if (departs - readAt >= HELD_SEC) return false;
  const around = (t: number) =>
    lowerBound(departures, t + AROUND_SEC) - lowerBound(departures, t - AROUND_SEC);
  const flown: number[] = [];
  for (let d = 1; d <= 7; d++) {
    const t = departs - d * DAY;
    const n = t + AROUND_SEC <= readAt ? around(t) : 0;
    if (n > 0) flown.push(n);
  }
  if (flown.length < HELD_MIN_DAYS) return false;
  const usual = flown.sort((a, b) => a - b)[flown.length >> 1];
  return usual >= HELD_MIN_DEPARTURES && around(departs) >= HELD_SHARE * usual;
}
