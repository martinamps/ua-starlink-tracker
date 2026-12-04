/**
 * equipped_by_day: each airline's headline count as it stood through a UTC
 * day, one row a day, overwritten by each write of that day so the row left
 * at midnight is the day's last. What a passed target's day is stated from
 * (utils/day-counts.ts says which rows stand for a day's end).
 */
import type { Database } from "bun:sqlite";
import { enabledAirlines } from "../airlines/registry";
import type { DayCount } from "../utils/day-counts";
import { countStarlinkPlanes } from "./database";

/**
 * Store every enabled airline's count for the UTC day of `nowMs`. Only that
 * day is ever written: a missed run or a restart leaves an older row or none,
 * and the reader says such a day as not stored. A write stamped earlier than
 * the row it meets (a clock set back) changes nothing.
 */
export function recordDayCounts(db: Database, nowMs = Date.now()): void {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const at = Math.floor(nowMs / 1000);
  const write = db.query(
    `INSERT INTO equipped_by_day (airline, day, equipped, recorded_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (airline, day) DO UPDATE
       SET equipped = excluded.equipped, recorded_at = excluded.recorded_at
       WHERE excluded.recorded_at >= equipped_by_day.recorded_at`
  );
  db.transaction(() => {
    for (const { code } of enabledAirlines()) {
      write.run(code, day, countStarlinkPlanes(db, code), at);
    }
  })();
}

/** One airline's stored days, oldest first. */
export function getDayCounts(db: Database, airline: string): DayCount[] {
  // A read-only copy taken before the table existed has none: no day is stored.
  const table = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'equipped_by_day'")
    .get();
  if (!table) return [];
  return db
    .query(
      `SELECT day, equipped, recorded_at AS recordedAt
       FROM equipped_by_day WHERE airline = ? ORDER BY day`
    )
    .all(airline) as DayCount[];
}
