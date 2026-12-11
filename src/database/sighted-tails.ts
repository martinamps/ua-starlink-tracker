/**
 * Discovery and the verifier read only tails that have a united_fleet row, and
 * those rows come from FR24's United list and the sheet. A frame newly flying
 * United numbers (a converted CRJ, a regional jet moved over from another
 * partner) can fly for days before either names it: N758EV had no row until
 * the sheet listed it on 4 Dec 2026, after a rival had counted it. Our flight
 * lookups can see such a tail on a United number first, so that sighting
 * makes the row, and the row joins discovery's queue like any tail never
 * read. No check is added: discovery's daily budget is unchanged.
 *
 * The roster leaves such a row out of every count until FR24's list or the
 * sheet names the tail, or it is equipped (roster.ts), so a sighting alone
 * moves no headline.
 */

import type { Database } from "bun:sqlite";
import { AIRLINES } from "../airlines/registry";
import { COUNTERS, metrics, normalizeAirlineTag } from "../observability/metrics";
import { info } from "../utils/logger";
import { upsertFleetAircraft } from "./database";
import { DAY_SEC, unixNow } from "./sql/windows";

/** A sighting older than this is no sign the tail still flies for United. */
const SIGHTING_WINDOW_DAYS = 30;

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
