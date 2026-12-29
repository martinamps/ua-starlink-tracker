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
import { DAY_SEC } from "./sql/windows";

/** Planes are re-read one at a time, so once the source answers again the
 * schedule is still the old one until all but this share have had their turn. */
const UNREAD_SHARE = 0.1;

interface ScheduleSilence {
  /** The last good read before it, and the first after it (epoch seconds). */
  from: number;
  to: number;
}

/** The last silence of the schedule source that has ended. */
function lastScheduleSilence(db: Database): ScheduleSilence | null {
  const quiet = readSourceState(db, "flight_schedule", "ALL")?.lastQuiet;
  return quiet ? { from: Math.floor(quiet.from / 1000), to: Math.floor(quiet.to / 1000) } : null;
}

/** One that ended after `since`, if it was long enough to make the schedule old. */
export function scheduleSilenceSince(db: Database, since: number): ScheduleSilence | null {
  const silence = lastScheduleSilence(db);
  return silence && silence.to > since && oldScheduleRead(silence.from, silence.to)
    ? silence
    : null;
}

function mostlyReadSince(db: Database, airline: string, at: number): boolean {
  const { tails, unread } = db
    .query(
      `SELECT COUNT(*) AS tails, COALESCE(SUM(last_flight_check < ?), 0) AS unread
       FROM starlink_planes WHERE airline = ? AND last_flight_check > 0`
    )
    .get(at, airline) as { tails: number; unread: number };
  return unread <= tails * UNREAD_SHARE;
}

/** The newest write among the planes whose latest read failed: beside it, a
 * stray good read says nothing of the rest. */
function newestUnrefreshedWrite(db: Database, airline: string): number | null {
  const { ts } = db
    .query(
      `SELECT MAX(uf.last_updated) AS ts FROM upcoming_flights uf
       WHERE uf.airline = ? AND ${scheduleReadRow("uf")} AND uf.tail_number IN (
         SELECT TailNumber FROM starlink_planes WHERE airline = ? AND last_check_successful = 0)`
    )
    .get(airline, airline) as { ts: number | null };
  return ts;
}

/** When the airline's schedule was last read as a whole; null where nothing says. */
function scheduleReadAt(db: Database, airline: string, nowSec: number): number | null {
  const answered = readSourceState(db, "flight_schedule", "ALL")?.lastSuccessAt;
  const silence = lastScheduleSilence(db);
  // A source back for a day has asked for every plane: one still unread then
  // has left the updater's round, and dates nobody else's flights.
  const back = silence && answered ? answered / 1000 - silence.to : DAY_SEC;
  if (silence && back < DAY_SEC && !mostlyReadSince(db, airline, silence.to)) return silence.from;
  const newest = getNewestScheduleWrite(db, airline);
  // Silent now. The stored rows alone would date it ever earlier: each is
  // dropped two days after its flight leaves, until none is left.
  if (answered && oldScheduleRead(answered / 1000, nowSec)) {
    return Math.max(Math.floor(answered / 1000), newest ?? 0);
  }
  return airlineScheduleBlank(db, airline)
    ? (newestUnrefreshedWrite(db, airline) ?? newest)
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
