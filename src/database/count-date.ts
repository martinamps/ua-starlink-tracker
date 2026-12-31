/**
 * The date that stands beside an airline's count of Starlink planes.
 *
 * lastUpdated can't be that date. It is held at the last good read of any
 * source that has gone quiet (capToQuietSources), so that nothing passes for a
 * fresh read of that source. The count isn't held: whatever else we read goes
 * on adding planes. From 25 Dec 2026, when united.com stopped answering our
 * checks, the pages said "as of December 25" over a plane listed on the 26th.
 *
 * So the count is dated by the newest day on which a source that decides it
 * was read, and never before the day of the newest plane in it. If all of
 * those sources fall silent, the date stands still with the count.
 *
 * A read that finds nothing new for longer than United's list has ordinarily
 * gone without a plane (LIST_QUIET_DAYS) is no news of the count either: from
 * then on it is dated by the last day the list or the count grew
 * (getListQuietSince), and so is every sentence quoting it.
 */

import type { Database } from "bun:sqlite";
import { lastUpdatedOwner } from "../airlines/registry";
import { requestMemo } from "../utils/ttl-cache";
import { getMeta } from "./database";
import { getDayCounts } from "./day-counts";
import { capToQuietSources, newestCountRead, readSourceState } from "./source-health";
import { equippedSql } from "./sql/equipped";

const DAY_START = "T00:00:00.000Z";
const dayOf = (iso: string) => iso.slice(0, 10);

/** Airlines whose list gains planes every few days, so that a gap in it means
 * something. The others' lists stand still for months in the ordinary way. */
export const GROWS_BY_THE_DAY: ReadonlySet<string> = new Set(["UA"]);

/** No two listing days in a row on United's list were further apart from May
 * to December 2026, but for one gap of eight days that ended on 4 Nov. */
export const LIST_QUIET_DAYS = 7;

/**
 * The last day (YYYY-MM-DD) on which the list or the count grew, once that is
 * more than LIST_QUIET_DAYS ago; null while planes keep joining. Pages then say
 * so wherever empty weeks would read as a rollout that stopped.
 */
export function getListQuietSince(db: Database, airline: string): string | null {
  if (!GROWS_BY_THE_DAY.has(airline)) return null;
  return requestMemo(db, `listQuietSince:${airline}`, () => {
    const today = dayOf(new Date().toISOString());
    const grew = lastGrowthDay(db, airline, today);
    if (!grew) return null;
    return Date.parse(today) - Date.parse(grew) > LIST_QUIET_DAYS * 86_400_000 ? grew : null;
  });
}

/**
 * The newest listing day of any plane, one held out of the count included: the
 * pages show it by that day, so "none has joined since" may not leave it out.
 * Or, if later, the last day the count reached a new high: a plane can be
 * counted long after it was listed, and the count may not carry a date before
 * that. A count that dips and comes back is no growth, and a plane taken back
 * moves no date: the empty weeks still began on the day it last grew.
 */
function lastGrowthDay(db: Database, airline: string, today: string): string | null {
  const { day: listed } = db
    .query(
      `SELECT MAX(substr(DateFound, 1, 10)) AS day FROM starlink_planes
       WHERE airline = ? AND substr(DateFound, 1, 10) <= ?
         AND substr(DateFound, 1, 10) = date(substr(DateFound, 1, 10))`
    )
    .get(airline, today) as { day: string | null };
  const days = getDayCounts(db, airline).filter((d) => d.day <= today);
  let high = days[0]?.equipped ?? 0;
  let counted: string | null = null;
  for (const { day, equipped } of days) {
    if (equipped > high) [high, counted] = [equipped, day];
  }
  return counted && (!listed || counted > listed) ? counted : listed;
}

/**
 * ISO time, or null where the airline was never stamped. The held stamp itself
 * unless something later falls on a later UTC day: pages print the day, and a
 * sitemap date that moved with every check would tell a crawler nothing.
 */
export function getCountedAt(db: Database, airline: string): string | null {
  const read = getCountReadAt(db, airline);
  const quiet = read && getListQuietSince(db, airline);
  return quiet ? `${quiet}${DAY_START}` : read;
}

/** The same date before a quiet list holds it back: the day of what we read,
 * for an answer about one plane, flight or airport that quotes no count. */
export function getCountReadAt(db: Database, airline: string): string | null {
  return requestMemo(db, `countReadAt:${airline}`, () => {
    const stamp = capToQuietSources(db, airline, getMeta(db, "lastUpdated", airline));
    if (!stamp || Number.isNaN(Date.parse(stamp))) return stamp;
    // A community list is as fresh as its curator's last edit, whenever we
    // read it and listed its planes.
    if (lastUpdatedOwner(airline) === "community-sync") return stamp;
    const readMs = newestCountRead(db, airline);
    const read = readMs === null ? stamp : new Date(readMs).toISOString();
    const at = dayOf(read) > dayOf(stamp) ? read : stamp;
    const planeDay = newestCountedDay(db, airline, dayOf(at));
    return planeDay ? `${planeDay}${DAY_START}` : at;
  });
}

/**
 * The date beside a count that is the airline's own tracker's: when we last
 * read that tracker. A tracker that refuses us (reader-hold.ts) leaves its
 * count standing, and the fleet list, which dates ours, goes on being read.
 */
export function getTrackerReadAt(db: Database, airline: string): string | null {
  const counted = getCountedAt(db, airline);
  const readMs = readSourceState(db, "alaska_tracker", airline)?.lastSuccessAt;
  if (!counted || !readMs) return counted;
  const read = new Date(readMs).toISOString();
  return read < counted ? read : counted;
}

/** The newest listing day after `after` among the planes counted; null where
 * there is none. A day that is no date, or still ahead, dates nothing. */
function newestCountedDay(db: Database, airline: string, after: string): string | null {
  const row = db
    .query(
      `SELECT MAX(substr(sp.DateFound, 1, 10)) AS day FROM starlink_planes sp
       WHERE sp.airline = ?
         AND substr(sp.DateFound, 1, 10) > ? AND substr(sp.DateFound, 1, 10) <= ?
         AND substr(sp.DateFound, 1, 10) = date(substr(sp.DateFound, 1, 10))
         AND ${equippedSql("sp")}`
    )
    .get(airline, after, dayOf(new Date().toISOString())) as { day: string | null };
  return row.day;
}
