/**
 * equipped_by_day: each airline's headline count as it stood through a UTC
 * day, one row a day, overwritten by each write of that day so the row left
 * at midnight is the day's last. What a passed target's day is stated from
 * (utils/day-counts.ts says which rows stand for a day's end).
 *
 * The row holds countStarlinkPlanes for the airline: the aircraft on its own
 * list. Where a site's headline is a programme figure instead (Alaska's adds
 * Hawaiian's, known by type), the row is not that figure, and no page of that
 * site is handed the rows (server/app.ts).
 */
import type { Database } from "bun:sqlite";
import { enabledAirlines } from "../airlines/registry";
import { type DayCount, closingCount } from "../utils/day-counts";
import { countStarlinkPlanes } from "./database";

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A read-only copy taken before the table existed has none: no day is stored. */
function hasDayTable(db: Database): boolean {
  return !!db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'equipped_by_day'")
    .get();
}

/**
 * Store every enabled airline's count for the UTC day the clock reads. Only
 * that day is ever written: a missed run or a restart leaves an older row or
 * none, and the reader says such a day as not stored. A write stamped earlier
 * than the row it meets (a clock set back) changes nothing.
 *
 * The count's hangar-hold rule reads SQLite's own clock while it runs, after
 * the day is taken from ours. The clock is read again once the counts are in:
 * where midnight fell between the two readings, nothing is written, since the
 * counts may hold the next day's holds under this day. The row of the run
 * before (in the day's last minutes) stands. A number is a clock that stands
 * still. Returns whether the rows were written.
 *
 * The counts are read under the write lock: read before it, a write by the
 * previous deploy's process in between would fail this one at once (runOnce).
 */
export function recordDayCounts(db: Database, clock: number | (() => number) = Date.now): boolean {
  const read = typeof clock === "number" ? () => clock : clock;
  const startMs = read();
  const day = utcDay(startMs);
  const at = Math.floor(startMs / 1000);
  const write = db.query(
    `INSERT INTO equipped_by_day (airline, day, equipped, recorded_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (airline, day) DO UPDATE
       SET equipped = excluded.equipped, recorded_at = excluded.recorded_at
       WHERE excluded.recorded_at >= equipped_by_day.recorded_at`
  );
  const store = db.transaction(() => {
    const counts = enabledAirlines().map(
      ({ code }) => [code, countStarlinkPlanes(db, code)] as const
    );
    if (utcDay(read()) !== day) return false;
    for (const [code, equipped] of counts) write.run(code, day, equipped, at);
    return true;
  });
  return store.immediate();
}

/** One airline's stored days, oldest first. */
export function getDayCounts(db: Database, airline: string): DayCount[] {
  if (!hasDayTable(db)) return [];
  return db
    .query(
      `SELECT day, equipped, recorded_at AS recordedAt
       FROM equipped_by_day WHERE airline = ? ORDER BY day`
    )
    .all(airline) as DayCount[];
}

/** What the five-minute run reports of one airline's stored days. */
export interface DayCountState {
  airline: string;
  /** The newest day with a row, YYYY-MM-DD; null where none is stored. */
  lastDay: string | null;
  /** The count on that row. */
  equipped: number | null;
  /** Seconds since that row's last write. */
  ageSec: number | null;
  /** Whole UTC days from that day to today's: 0 while today's row is kept up. */
  daysBehind: number | null;
  /** The UTC day before today's. */
  yesterday: string;
  /** Yesterday's row closes its day (closingCount): a page can state it. */
  yesterdayClosed: boolean;
  /** Unix seconds of yesterday's last write; null with no row for it. */
  yesterdayWrittenAt: number | null;
}

/** Per enabled airline, as the clock reads: the newest stored row and whether
 * yesterday's stands for that day's end. Reads the rows, never writes. */
export function dayCountStates(db: Database, nowMs = Date.now()): DayCountState[] {
  const today = utcDay(nowMs);
  const yesterday = utcDay(Date.parse(`${today}T00:00:00Z`) - 86_400_000);
  const table = hasDayTable(db);
  const newest = table
    ? db.query(
        `SELECT day, equipped, recorded_at AS recordedAt FROM equipped_by_day
         WHERE airline = ? ORDER BY day DESC LIMIT 1`
      )
    : null;
  const onDay = table
    ? db.query(
        `SELECT day, equipped, recorded_at AS recordedAt FROM equipped_by_day
         WHERE airline = ? AND day = ?`
      )
    : null;
  return enabledAirlines().map(({ code }) => {
    const last = (newest?.get(code) as DayCount | null) ?? null;
    const prior = (onDay?.get(code, yesterday) as DayCount | null) ?? null;
    return {
      airline: code,
      lastDay: last?.day ?? null,
      equipped: last?.equipped ?? null,
      ageSec: last ? Math.max(0, Math.floor(nowMs / 1000) - last.recordedAt) : null,
      daysBehind: last
        ? Math.round(
            (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${last.day}T00:00:00Z`)) / 86_400_000
          )
        : null,
      yesterday,
      yesterdayClosed: prior !== null && closingCount([prior], yesterday) !== null,
      yesterdayWrittenAt: prior?.recordedAt ?? null,
    };
  });
}
