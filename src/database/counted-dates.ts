/**
 * The date of a United plane that counts: the day the sheet or our own check
 * first listed it or, where it joined our count more than JOIN_GAP_DAYS after
 * that, the day it joined. A listing can wait weeks before it counts
 * (listing-rule.ts), and dated by its listing such a plane would enter a month
 * that was already told.
 *
 * `counted_planes` has one row for every plane that has counted:
 *  - `date_found`: the date it counts under, starlink_planes.DateFound.
 *  - `listed_on`: the listing's own date, where the plane joined later.
 *  - `left_at`: when its listing was first seen gone. One that is back within
 *    RETURN_SECS gets its date back; the sheet's read has just given it today's.
 *
 * A plane that stops counting while its listing stands keeps its date for as
 * long as that takes. A date that differs on a listing that never went was set
 * by hand, and stands.
 */
import type { Database } from "bun:sqlite";
import { info } from "../utils/logger";
import { equippedSql } from "./sql/equipped";
import { DAY_SEC, isoDateDaysAgo, unixNow } from "./sql/windows";

const JOIN_GAP_DAYS = 3;
const RETURN_SECS = 3 * DAY_SEC;

export const COUNTED_PLANES_DDL = `
  CREATE TABLE IF NOT EXISTS counted_planes (
    airline TEXT NOT NULL,
    tail TEXT NOT NULL,
    date_found TEXT,
    listed_on TEXT,
    left_at INTEGER,
    PRIMARY KEY (airline, tail)
  );
`;

/** The planes that count as this record begins keep the dates they have. */
export function noteCountedPlanes(db: Database): void {
  db.query(
    `INSERT OR IGNORE INTO counted_planes (airline, tail, date_found)
     SELECT sp.airline, sp.TailNumber, MIN(sp.DateFound) FROM starlink_planes sp
     WHERE sp.airline = 'UA' AND sp.TailNumber IS NOT NULL AND ${equippedSql("sp")}
     GROUP BY sp.airline, sp.TailNumber`
  ).run();
}

interface ListedRow {
  tail: string;
  found: string | null;
  known: number;
  date_found: string | null;
  listed_on: string | null;
  left_at: number | null;
  counts: number;
}

/** The listing is too old to date the joining, or is of a year that is over:
 * that year's planes are settled (year-close.ts). */
function joinedLate(found: string | null, now: number): boolean {
  if (!found || !/^\d{4}-\d{2}-\d{2}$/.test(found)) return false;
  const today = isoDateDaysAgo(0, now);
  return found < isoDateDaysAgo(JOIN_GAP_DAYS, now) || found.slice(0, 4) < today.slice(0, 4);
}

/**
 * Dates the planes that joined the count, or came back, since the last run.
 * Run by the sheet's read, in the transaction that rewrites its rows, and on
 * the five-minute beat before the day's count and the year's copy are stored.
 */
export function settleCountedDates(db: Database, now = unixNow()): void {
  const record = db.query(
    `INSERT INTO counted_planes (airline, tail, date_found, listed_on) VALUES ('UA', ?, ?, ?)
     ON CONFLICT (airline, tail) DO UPDATE
       SET date_found = excluded.date_found, listed_on = excluded.listed_on, left_at = NULL`
  );
  const setDate = db.query(
    "UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = ? AND airline = 'UA'"
  );
  db.transaction(() => {
    db.query(
      `UPDATE counted_planes SET left_at = ?
       WHERE airline = 'UA' AND left_at IS NULL AND NOT EXISTS (
         SELECT 1 FROM starlink_planes sp
         WHERE sp.TailNumber = counted_planes.tail AND sp.airline = counted_planes.airline)`
    ).run(now);
    const rows = db
      .query(
        `SELECT sp.TailNumber AS tail, MIN(sp.DateFound) AS found, c.tail IS NOT NULL AS known,
                c.date_found, c.listed_on, c.left_at, MAX(${equippedSql("sp")}) AS counts
         FROM starlink_planes sp
         LEFT JOIN counted_planes c ON c.tail = sp.TailNumber AND c.airline = sp.airline
         WHERE sp.airline = 'UA' AND sp.TailNumber IS NOT NULL
           AND (c.tail IS NULL OR c.left_at IS NOT NULL OR c.date_found IS NOT sp.DateFound)
         GROUP BY sp.TailNumber`
      )
      .all() as ListedRow[];
    for (const r of rows) {
      if (r.known && r.left_at === null) {
        const joined = r.found && r.listed_on && r.listed_on < r.found;
        record.run(r.tail, r.found, joined ? r.listed_on : null);
      } else if (r.date_found && r.left_at !== null && now - r.left_at <= RETURN_SECS) {
        if (r.found !== r.date_found) {
          setDate.run(r.date_found, r.tail);
          info(`${r.tail} is listed again and keeps its date, ${r.date_found}`, { tail: r.tail });
        }
        record.run(r.tail, r.date_found, r.listed_on);
      } else if (r.counts === 1) {
        const late = joinedLate(r.found, now);
        const day = late ? isoDateDaysAgo(0, now) : r.found;
        if (late) {
          setDate.run(day, r.tail);
          info(`${r.tail}, listed on ${r.found}, joined the count: dated ${day}`, { tail: r.tail });
        }
        record.run(r.tail, day, late ? r.found : null);
      }
    }
  }).immediate();
}
