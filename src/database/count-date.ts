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
 * A read that finds nothing new for longer than such a list has ever gone
 * without a plane is no news of the count either: from then on it is dated by
 * its newest plane (getListQuietSince), and so is every sentence quoting it.
 */

import type { Database } from "bun:sqlite";
import { lastUpdatedOwner } from "../airlines/registry";
import { requestMemo } from "../utils/ttl-cache";
import { getMeta } from "./database";
import { capToQuietSources, newestCountRead } from "./source-health";
import { equippedSql } from "./sql/equipped";

const DAY_START = "T00:00:00.000Z";
const dayOf = (iso: string) => iso.slice(0, 10);

/** Airlines whose list gains planes every few days, so that a gap in it means
 * something. The others' lists stand still for months in the ordinary way. */
const GROWS_BY_THE_DAY: ReadonlySet<string> = new Set(["UA"]);

/** No two listing days in a row on United's list were further apart from May
 * to December 2026, but for one gap of eight days that ended on 4 Nov. */
export const LIST_QUIET_DAYS = 7;

/**
 * The day (YYYY-MM-DD) of the newest plane in the count, once no plane has
 * joined it for more than LIST_QUIET_DAYS; null while planes keep joining.
 * Pages then say so wherever empty weeks would read as a rollout that stopped.
 */
export function getListQuietSince(db: Database, airline: string): string | null {
  if (!GROWS_BY_THE_DAY.has(airline)) return null;
  return requestMemo(db, `listQuietSince:${airline}`, () => {
    const newest = newestCountedDay(db, airline, "");
    if (!newest) return null;
    const today = dayOf(new Date().toISOString());
    return Date.parse(today) - Date.parse(newest) > LIST_QUIET_DAYS * 86_400_000 ? newest : null;
  });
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
