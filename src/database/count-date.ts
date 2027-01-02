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
 * was read, and never before the day of the newest plane in it or, on a list
 * that grows by the day, the day the count last rose. If all of those sources
 * fall silent, the date stands still with the count.
 *
 * A read that finds nothing new for longer than United's list has ordinarily
 * gone without a plane (LIST_QUIET_DAYS) is no news of the count either: from
 * then on it is dated by the last day the list or the count grew
 * (getListQuietSince), and so is every sentence quoting it. The same goes, and
 * after one day, where nothing that could bring us a plane has been read: no
 * week after that read may pass for an empty one.
 */

import type { Database } from "bun:sqlite";
import { lastUpdatedOwner } from "../airlines/registry";
import { requestMemo } from "../utils/ttl-cache";
import { getMeta } from "./database";
import { getDayCounts } from "./day-counts";
import { capToQuietSources, newestCountRead } from "./source-health";
import { equippedSql } from "./sql/equipped";

const DAY_START = "T00:00:00.000Z";
const dayOf = (iso: string) => iso.slice(0, 10);
const today = () => dayOf(new Date().toISOString());

/** Airlines whose list gains planes every few days, so that a gap in it means
 * something. The others' lists stand still for months in the ordinary way. */
export const GROWS_BY_THE_DAY: ReadonlySet<string> = new Set(["UA"]);

/** No two listing days in a row on United's list were further apart from May
 * to December 2026, but for one gap of eight days that ended on 4 Nov. */
export const LIST_QUIET_DAYS = 7;

/** A day without one good read of any source that decides the count is no slow
 * hour: a plane fitted since then would be missing here. */
const UNREAD_MS = 86_400_000;

/**
 * The last day (YYYY-MM-DD) on which the list or the count grew, once that is
 * more than LIST_QUIET_DAYS ago. Sooner, where no source that decides the count
 * has been read for a day: then the day of the last read, or of a plane our
 * flight data added after it. Null while planes keep joining. Pages say so
 * wherever empty weeks would read as a rollout that stopped.
 */
export function getListQuietSince(db: Database, airline: string): string | null {
  if (!GROWS_BY_THE_DAY.has(airline)) return null;
  return requestMemo(db, `listQuietSince:${airline}`, () => {
    const grew = lastGrowthDay(db, airline, today());
    if (!grew) return null;
    if (isLongQuiet(grew)) return grew;
    const read = newestCountRead(db, airline);
    if (read === null || Date.now() - read <= UNREAD_MS) return null;
    const readDay = getCountReadAt(db, airline)?.slice(0, 10) ?? grew;
    const seen = readDay > grew ? readDay : grew;
    return seen < today() ? seen : null;
  });
}

/** Whether a list that last grew on `since` has stood still for longer than is
 * ordinary, whoever could read it. */
export const isLongQuiet = (since: string) =>
  Date.parse(today()) - Date.parse(since) > LIST_QUIET_DAYS * 86_400_000;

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
  const counted = lastRise(db, airline, today);
  return counted && (!listed || counted > listed) ? counted : listed;
}

/** The last day up to `today` on which the stored count passed every earlier day
 * from `from` on, or from the first one stored; null where none did. */
function lastRise(db: Database, airline: string, today: string, from = ""): string | null {
  let high: number | null = null;
  let rose: string | null = null;
  for (const { day, equipped } of getDayCounts(db, airline)) {
    if (day > today) break;
    if (high === null || day <= from) high = equipped;
    else if (equipped > high) [high, rose] = [equipped, day];
  }
  return rose;
}

/**
 * ISO time, or null where the airline was never stamped. The held stamp itself
 * unless something later falls on a later UTC day: pages print the day, and a
 * sitemap date that moved with every check would tell a crawler nothing.
 */
export function getCountedAt(db: Database, airline: string): string | null {
  const read = getCountReadAt(db, airline);
  const quiet = read && getListQuietSince(db, airline);
  return quiet && isLongQuiet(quiet) ? `${quiet}${DAY_START}` : read;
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
    const grew = grownSince(db, airline, dayOf(at));
    return grew ? `${grew}${DAY_START}` : at;
  });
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
    .get(airline, after, today()) as { day: string | null };
  return row.day;
}

/**
 * The last day after `after` on which the count grew; null where it didn't. The
 * day of its newest plane or, if later, the day it rose above what it was on
 * `after`: a plane listed by then can be counted days later under that listing's
 * date, as when it flies out of the workshop. Only for a list that grows by the
 * day: another airline's stored count need not be the one its pages show.
 */
function grownSince(db: Database, airline: string, after: string): string | null {
  const planeDay = newestCountedDay(db, airline, after);
  const rose = GROWS_BY_THE_DAY.has(airline) ? lastRise(db, airline, today(), after) : null;
  return rose && (!planeDay || rose > planeDay) ? rose : planeDay;
}
