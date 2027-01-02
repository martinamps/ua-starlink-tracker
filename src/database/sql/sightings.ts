/**
 * What counts as our own sighting of a tail flying for an airline, shared by
 * the job that makes a fleet row from one (sighted-tails.ts), the queue that
 * keeps a row we never sighted from united.com until one exists
 * (heldUnsightedSql), and the odds' roster (getOddsRoster).
 */

import { AIRLINES } from "../../airlines/registry";
import { DAY_SEC, TRAILING_WINDOW_DAYS } from "./windows";

/**
 * A sighting older than this is no sign the tail still flies for United. The
 * span recent-install surfaces count over: one window both makes a row and
 * ends it, so no tail is dropped that a run would make again.
 */
export const SIGHTING_WINDOW_DAYS = TRAILING_WINDOW_DAYS;

/**
 * The flight numbers an airline flies on its own and its Express partners'
 * aircraft. United: mainline below 3000, United Express 3000–6379 (the
 * registry's subfleets). Higher numbers are mostly codeshares on partners'
 * aircraft (partner-numbers.ts), so they are no evidence the tail is United's. The log's writer
 * has already turned an operator prefix (SKW5209) into United's number. An
 * airline missing here makes no rows from sightings.
 */
export const OWN_NUMBERS: Record<string, { expressFirst: number; last: number }> = {
  UA: { expressFirst: 3000, last: 6379 },
};

/** The window's bounds at `now`: departures from `since`, on local dates from `sinceDate`. */
export function sightingWindow(now: number): { since: number; sinceDate: string } {
  const since = now - SIGHTING_WINDOW_DAYS * DAY_SEC;
  const sinceDate = new Date((since - DAY_SEC) * 1000).toISOString().slice(0, 10);
  return { since, sinceDate };
}

/** SQL: true when `alias`'s flight_number is one of `airline`'s own numbers
 * (OWN_NUMBERS), "0" for an airline that has none here. */
export function ownNumberSql(alias: string, airline: string): string {
  const own = OWN_NUMBERS[airline];
  const iata = AIRLINES[airline]?.iata;
  if (!own || !iata || !/^[A-Z0-9]{2}$/.test(iata)) return "0";
  const digits = `substr(${alias}.flight_number, ${iata.length + 1})`;
  return `(${alias}.flight_number GLOB '${iata}[0-9]*' AND length(${alias}.flight_number) <= ${iata.length + 4}
        AND ${digits} NOT GLOB '*[^0-9]*'
        AND CAST(${digits} AS INTEGER) BETWEEN 1 AND ${own.last})`;
}

/**
 * SQL: true when our lookups saw `tailExpr` on one of `airline`'s own numbers
 * inside the window, withdrawn assignments aside: getSightedTailsWithoutRow's
 * rule without its no-row clause. `nowParam` is the caller's placeholder for
 * the clock (e.g. "?1"), and the window's bounds are worked out from it in SQL
 * as sightingWindow does, so the text never changes with the time: bun keeps
 * only the last 20 statements db.query() made, and a new text on every
 * discovery tick would push the hot ones out to be compiled again.
 */
export function sightedSql(tailExpr: string, airline: string, nowParam: string): string {
  const ownNumber = ownNumberSql("s", airline);
  if (ownNumber === "0") return "0";
  const since = `(${nowParam} - ${SIGHTING_WINDOW_DAYS * DAY_SEC})`;
  const sinceDate = `date(${since} - ${DAY_SEC}, 'unixepoch')`;
  const seen = (table: string) => `EXISTS (
      SELECT 1 FROM ${table} s
      WHERE s.tail_number = ${tailExpr} AND s.airline = '${airline}'
        AND s.dep_date >= ${sinceDate} AND s.departure_time >= ${since}
        AND s.withdrawn_at IS NULL AND ${ownNumber})`;
  return `(${seen("flight_assignment_log")} OR ${seen("flown_assignments")})`;
}

/** Sources that give a tail a fleet row before any listing or sighting of
 * ours names it: the sheet's Future tab (future-tails.ts), and the
 * government's monthly flight file (bts-tails.ts). */
export type UnsightedSource = "sheet_future" | "bts";

/**
 * SQL: true while `alias`'s row stands on one of `sources` alone: no listing
 * has named the tail (sighting_only still set), and no sighting has been seen
 * that would have made a row without that source. Such a row is never a reason
 * to read united.com: whether those reads may grow is the owner's decision,
 * and the row's own check would be one more. Once a listing or a sighting
 * stands, the row is read as a listed or a sighted one would be.
 */
export function heldUnsightedSql(
  alias: string,
  airline: string,
  nowParam: string,
  sources: readonly UnsightedSource[]
): string {
  const from = sources.map((s) => `'${s}'`).join(", ");
  return `(${alias}.sighting_only IS 1 AND ${alias}.first_seen_source IN (${from})
    AND NOT ${sightedSql(`${alias}.tail_number`, airline, nowParam)})`;
}
