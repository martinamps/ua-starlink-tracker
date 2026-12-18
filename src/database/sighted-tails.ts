/**
 * Discovery and the verifier read only tails that have a united_fleet row, and
 * those rows come from FR24's United list and the sheet. A frame newly flying
 * United numbers (a converted CRJ, a regional jet moved over from another
 * partner) can fly for days before either names it: N758EV had no row until
 * the sheet listed it on 4 Dec 2026, after a rival had counted it. Our flight
 * lookups can see such a tail on a United number first, so that sighting
 * makes the row, and the row joins discovery's queue behind the listed tails
 * of its standing. Its readings come out of the same daily ceiling, through
 * the re-confirmation gate (united-check-budget.ts), so they wait while a
 * listed tail is refused a slot and never take the reserve.
 *
 * The roster leaves such a row out of every count until FR24's list or the
 * sheet names the tail, or it is equipped (roster.ts), so a sighting alone
 * moves no headline.
 *
 * A row that the sightings alone still hold up goes once they would no longer
 * make it (retireStaleSightedTails): a frame that flew United numbers for a
 * spell and moved on would otherwise stay in discovery's queue for good.
 */

import type { Database } from "bun:sqlite";
import { AIRLINES } from "../airlines/registry";
import { COUNTERS, metrics, normalizeAirlineTag } from "../observability/metrics";
import { info } from "../utils/logger";
import { upsertFleetAircraft } from "./database";
import { futureTabMetaKey, onFutureTabSql } from "./future-tails";
import { DAY_SEC, TRAILING_WINDOW_DAYS, unixNow } from "./sql/windows";

/**
 * A sighting older than this is no sign the tail still flies for United. The
 * span recent-install surfaces count over: one window both makes a row and
 * ends it, so no tail is dropped that a run would make again.
 */
export const SIGHTING_WINDOW_DAYS = TRAILING_WINDOW_DAYS;

/**
 * The flight numbers an airline flies on its own and its Express partners'
 * aircraft. United: mainline below 3000, United Express 3000–6999 (the
 * registry's subfleets). Higher numbers include codeshares on partners'
 * aircraft, so they are no evidence the tail is United's. The log's writer
 * has already turned an operator prefix (SKW5209) into United's number. An
 * airline missing here makes no rows from sightings.
 */
const OWN_NUMBERS: Record<string, { expressFirst: number; last: number }> = {
  UA: { expressFirst: 3000, last: 6999 },
};

export interface SightedTail {
  tail_number: string;
  flight_number: string;
  dep_date: string;
  /** The number's digits, inside OWN_NUMBERS' range. */
  number: number;
}

/** Tails seen on one of the airline's own numbers in the window that have no
 * fleet row of any airline, newest sighting each. */
export function getSightedTailsWithoutRow(
  db: Database,
  airline: string,
  now = unixNow()
): SightedTail[] {
  const own = OWN_NUMBERS[airline];
  const iata = AIRLINES[airline]?.iata;
  if (!own || !iata) return [];
  const since = now - SIGHTING_WINDOW_DAYS * DAY_SEC;
  const sinceDate = new Date((since - DAY_SEC) * 1000).toISOString().slice(0, 10);
  const rows = db
    .query(
      `SELECT tail_number, flight_number, dep_date FROM (
         SELECT tail_number, flight_number, dep_date, departure_time, withdrawn_at
         FROM flight_assignment_log WHERE airline = ?1 AND dep_date >= ?2
         UNION ALL
         SELECT tail_number, flight_number, dep_date, departure_time, withdrawn_at
         FROM flown_assignments WHERE airline = ?1 AND dep_date >= ?2
       ) s
       WHERE s.withdrawn_at IS NULL AND s.departure_time >= ?3
         AND NOT EXISTS (SELECT 1 FROM united_fleet uf WHERE uf.tail_number = s.tail_number)
       ORDER BY s.departure_time DESC`
    )
    .all(airline, sinceDate, since) as Omit<SightedTail, "number">[];
  const ownNumber = new RegExp(`^${iata}(\\d{1,4})$`);
  const byTail = new Map<string, SightedTail>();
  for (const r of rows) {
    if (byTail.has(r.tail_number)) continue;
    const number = Number(r.flight_number.match(ownNumber)?.[1] ?? 0);
    if (number >= 1 && number <= own.last) byTail.set(r.tail_number, { ...r, number });
  }
  return [...byTail.values()];
}

/** Give each sighted tail a fleet row; returns the tails that got one. */
export function admitSightedTails(db: Database, airline: string, now = unixNow()): string[] {
  const own = OWN_NUMBERS[airline];
  if (!own) return [];
  const admitted: string[] = [];
  for (const s of getSightedTailsWithoutRow(db, airline, now)) {
    const fleet = s.number >= own.expressFirst ? "express" : "mainline";
    if (!upsertFleetAircraft(db, s.tail_number, null, "sighting", fleet, null, airline)) continue;
    admitted.push(s.tail_number);
    metrics.increment(COUNTERS.PLANES_DISCOVERED, {
      source: "sighting",
      airline: normalizeAirlineTag(airline),
    });
    info(
      `fleet: ${s.tail_number} joined from a sighting on ${s.flight_number} (${s.dep_date}); no list names it yet`
    );
  }
  return admitted;
}

/**
 * Remove the rows our sightings (or the sheet's Future tab, future-tails.ts)
 * alone still hold up, once none is left inside the window: no lookup has
 * seen the tail on any of the airline's flights for SIGHTING_WINDOW_DAYS (a
 * withdrawn one is no sighting), and the row is at least that old. Kept
 * whatever its age: a row FR24's list or the sheet has named (sighting_only
 * cleared), one any list holds (the sheet, its Future tab at the last full
 * read, the progress sheets, a fleet guide), one with any reading of united.com that was not an
 * error, or any verdict; so nothing removed is in a count or holds a reading.
 * The tail's logs stay; a later sighting makes the row again. Returns the
 * tails removed.
 */
export function retireStaleSightedTails(db: Database, airline: string, now = unixNow()): string[] {
  const since = now - SIGHTING_WINDOW_DAYS * DAY_SEC;
  const sinceDate = new Date((since - DAY_SEC) * 1000).toISOString().slice(0, 10);
  const seen = (table: string) => `EXISTS (
      SELECT 1 FROM ${table} s
      WHERE s.tail_number = uf.tail_number AND s.airline = ?1 AND s.dep_date >= ?3
        AND s.departure_time >= ?2 AND s.withdrawn_at IS NULL
    )`;
  const stale = db
    .query(
      `SELECT uf.tail_number FROM united_fleet uf
       WHERE uf.airline = ?1 AND uf.sighting_only = 1 AND uf.first_seen_at <= ?2
         AND uf.starlink_status = 'unknown' AND uf.verified_wifi IS NULL AND uf.verified_at IS NULL
         AND NOT ${seen("flight_assignment_log")}
         AND NOT ${seen("flown_assignments")}
         AND NOT ${onFutureTabSql("uf.tail_number", "?4")}
         AND NOT EXISTS (SELECT 1 FROM starlink_planes sp WHERE sp.TailNumber = uf.tail_number)
         AND NOT EXISTS (SELECT 1 FROM fleet_progress_tails fp WHERE fp.tail = uf.tail_number)
         AND NOT EXISTS (SELECT 1 FROM fleet_guide_tails fg WHERE fg.tail_number = uf.tail_number)
         AND NOT EXISTS (
           SELECT 1 FROM starlink_verification_log v
           WHERE v.tail_number = uf.tail_number
             AND (v.error IS NULL OR v.has_starlink IS NOT NULL OR v.wifi_provider IS NOT NULL)
         )`
    )
    .all(airline, since, sinceDate, futureTabMetaKey(airline)) as { tail_number: string }[];
  if (stale.length === 0) return [];
  const remove = db.query(
    "DELETE FROM united_fleet WHERE tail_number = ? AND airline = ? AND sighting_only = 1"
  );
  db.transaction(() => {
    for (const { tail_number } of stale) remove.run(tail_number, airline);
  })();
  for (const { tail_number } of stale) {
    info(
      `fleet: ${tail_number} left, unseen on ${airline}'s flights for ${SIGHTING_WINDOW_DAYS} days and named by no list`
    );
  }
  return stale.map((r) => r.tail_number);
}
