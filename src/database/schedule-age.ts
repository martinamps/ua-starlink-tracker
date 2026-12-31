/**
 * When the flights we hold for an airline were last read, for a page that
 * lists or counts them. While our schedule source is silent the stored flights
 * only run out, so a count from them falls to zero while nothing flies less.
 */

import type { Database } from "bun:sqlite";
import { oldScheduleRead } from "../airlines/ahead-shares";
import { requestMemo } from "../utils/ttl-cache";
import { airlineScheduleBlank, getNewestScheduleWrite } from "./database";
import { readSourceState } from "./source-health";
import { scheduleReadRow } from "./sql/fragments";
import { DAY_SEC, isoDateDaysAgo } from "./sql/windows";

/** Planes are re-read one at a time, so once the source answers again the
 * schedule is still the old one until all but this share have been read. Not
 * all of them ever are: some have no flights to read. */
const UNREAD_SHARE = 0.15;
/** About as long as reading every plane once takes. */
const REREAD_SEC = 9 * 3600;

interface ScheduleSilence {
  /** The last good read before it, and the first after it (epoch seconds). */
  from: number;
  to: number;
}

/** The schedule source's silences of 12 hours or more that have ended, newest first. */
export const scheduleSilences = (db: Database): ScheduleSilence[] =>
  (readSourceState(db, "flight_schedule", "ALL")?.quietSpells ?? [])
    .map(({ from, to }) => ({ from: Math.floor(from / 1000), to: Math.floor(to / 1000) }))
    .reverse();

function mostlyReadSince(db: Database, airline: string, at: number): boolean {
  // A failed read since says nothing, unless a good one since left its rows.
  const { tails, unread } = db
    .query(
      `SELECT COUNT(*) AS tails,
              COALESCE(SUM(sp.last_flight_check < ?1 OR (sp.last_check_successful = 0
                AND NOT EXISTS (SELECT 1 FROM upcoming_flights uf
                                WHERE uf.tail_number = sp.TailNumber AND uf.last_updated >= ?1
                                  AND ${scheduleReadRow("uf")}))), 0) AS unread
       FROM starlink_planes sp WHERE sp.airline = ?2 AND sp.last_flight_check > 0`
    )
    .get(at, airline) as { tails: number; unread: number };
  return unread <= tails * UNREAD_SHARE;
}

/** The last good read among the planes whose latest one failed: beside it, a
 * stray good read says nothing of the rest. By their stored flights, or by the
 * year's record of them once those are gone, two days after the last left. The
 * record also holds single flights looked up since, which are no such read. */
function lastReadOfFailedPlanes(db: Database, airline: string, nowSec: number): number | null {
  const failed =
    "SELECT TailNumber FROM starlink_planes WHERE airline = ? AND last_check_successful = 0";
  const newest = (sql: string, ...params: (string | number)[]) =>
    (
      db.query(`SELECT ${sql} AND tail_number IN (${failed})`).get(...params, airline) as {
        ts: number | null;
      }
    ).ts;
  const gone = nowSec - 2 * DAY_SEC;
  return (
    newest(
      `MAX(last_updated) AS ts FROM upcoming_flights WHERE airline = ? AND ${scheduleReadRow()}`,
      airline
    ) ??
    newest(
      "MAX(last_seen) AS ts FROM flight_assignment_log WHERE airline = ? AND last_seen <= ?",
      airline,
      gone
    ) ??
    newest(
      "MAX(last_seen) AS ts FROM flown_assignments WHERE airline = ? AND last_seen <= ? AND dep_date >= ?",
      airline,
      gone,
      isoDateDaysAgo(30, nowSec)
    )
  );
}

/** Whether today's flights were partly missed, at an airport anywhere: its day
 * began before the planes were read again after a silence. */
export function todayHasGap(db: Database, nowSec: number): boolean {
  const [silence] = scheduleSilences(db);
  return silence !== undefined && nowSec < silence.to + DAY_SEC + REREAD_SEC;
}

/** When the airline's schedule was last read as a whole; null where nothing says. */
function scheduleReadAt(db: Database, airline: string, nowSec: number): number | null {
  const answered = readSourceState(db, "flight_schedule", "ALL")?.lastSuccessAt;
  const [silence] = scheduleSilences(db);
  // A source back for a day has asked for every plane: one still unread then
  // has left the updater's round, and dates nobody else's flights.
  const back = silence && answered ? answered / 1000 - silence.to : DAY_SEC;
  if (silence && back < DAY_SEC && !mostlyReadSince(db, airline, silence.to)) return silence.from;
  // Silent now. The stored rows alone would date it ever earlier: each is
  // dropped two days after its flight leaves, until none is left.
  if (answered && oldScheduleRead(answered / 1000, nowSec)) return Math.floor(answered / 1000);
  const newest = getNewestScheduleWrite(db, airline);
  return airlineScheduleBlank(db, airline)
    ? (lastReadOfFailedPlanes(db, airline, nowSec) ?? newest)
    : newest;
}

/** When the schedule of these airlines was last read, where that is too long
 * ago to list or count flights as of now; undefined with a fresh one. */
export function getOldScheduleRead(
  db: Database,
  airlines: readonly string[],
  nowSec: number
): number | undefined {
  return requestMemo(db, `oldScheduleRead:${airlines.join()}:${nowSec}`, () => {
    const reads = airlines.flatMap((a) => scheduleReadAt(db, a, nowSec) ?? []);
    return reads.length > 0 ? oldScheduleRead(Math.max(...reads), nowSec) : undefined;
  });
}
