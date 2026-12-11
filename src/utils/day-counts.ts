/**
 * The count this site showed at the end of a day, read from stored rows
 * (equipped_by_day, written through each day by a running job). A past day's
 * count was once read back from today's list by listing date; that figure
 * holds every aircraft listed by the day and counted only later (in for its
 * fit that day, or first read as another provider), so it ran above what the
 * pages showed on the day and moved afterwards. A stored row does neither.
 * Pure: no clock and no database is read here.
 */
import { deadlineEndMs } from "./deadline";

export interface DayCount {
  /** YYYY-MM-DD, UTC. */
  day: string;
  equipped: number;
  /** Unix seconds of the last write on that day. */
  recordedAt: number;
}

/**
 * A row stands for its day's end only when its last write fell this close to
 * the end of that day. The job writes every five minutes; a server down from
 * the afternoon on leaves an afternoon count, which is not the day's, and
 * that day is then said as not stored.
 */
export const DAY_CLOSE_WINDOW_SEC = 30 * 60;

/** The stored count at the end of `day`; null where no row closes that day.
 * Never filled from another day's row. */
export function closingCount(rows: readonly DayCount[], day: string): number | null {
  const endSec = deadlineEndMs(day) / 1000;
  const row = rows.find((r) => r.day === day);
  if (!row || !Number.isInteger(row.equipped) || row.equipped < 0) return null;
  return row.recordedAt >= endSec - DAY_CLOSE_WINDOW_SEC && row.recordedAt < endSec
    ? row.equipped
    : null;
}

const nextDay = (day: string) => new Date(deadlineEndMs(day)).toISOString().slice(0, 10);

/**
 * The first day after `from` whose stored closing count holds `count` or
 * more. Null where no stored day shows it, and null where a day before it has
 * no closing row: the count may have got there on the day we did not store.
 */
export function firstStoredDayAt(
  rows: readonly DayCount[],
  from: string,
  count: number
): string | null {
  const last = rows.reduce((max, r) => (r.day > max ? r.day : max), "");
  for (let day = nextDay(from); day <= last; day = nextDay(day)) {
    const held = closingCount(rows, day);
    if (held === null) return null;
    if (held >= count) return day;
  }
  return null;
}
