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
 */

import type { Database } from "bun:sqlite";
import { lastUpdatedOwner } from "../airlines/registry";
import { requestMemo } from "../utils/ttl-cache";
import { getMeta } from "./database";
import { capToQuietSources, newestCountRead, readSourceState } from "./source-health";
import { equippedSql } from "./sql/equipped";

const DAY_START = "T00:00:00.000Z";
const dayOf = (iso: string) => iso.slice(0, 10);

/**
 * ISO time, or null where the airline was never stamped. The held stamp itself
 * unless something later falls on a later UTC day: pages print the day, and a
 * sitemap date that moved with every check would tell a crawler nothing.
 */
export function getCountedAt(db: Database, airline: string): string | null {
  return requestMemo(db, `countedAt:${airline}`, () => {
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
