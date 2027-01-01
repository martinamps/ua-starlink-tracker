/**
 * The flight numbers that only an operator outside the Starlink programme
 * flies: CommutAir's, whose planes are all ERJ-145s. A number of its with no
 * history here had the odds of a new Express number, 15%, and it has none.
 *
 * The operator comes from the government's monthly file (scripts/bts-sync.ts),
 * never from the number's block: in October 2026 others flew numbers inside
 * CommutAir's. The file runs two to three months late, and that is soon enough:
 * of the flights that numbers flown by CommutAir alone in one month made two or
 * three months later, 99.9% or more were still CommutAir's, in each of eleven
 * pairs of months from October 2025 to October 2026. It covers flights inside
 * the US only.
 */

import type { Database } from "bun:sqlite";
import { AIRLINES, type AirlineCode } from "../airlines/registry";
import { btsNamedSince } from "./bts-tails";
import { equippedSql } from "./sql/equipped";
import { unixNow } from "./sql/windows";

export interface OutsideOperator {
  name: string;
  /** The type all its planes are. */
  family: string;
  /** The newest month (YYYY-MM) on file that has it on the number. */
  month: string;
}

/** Each number whose every flight in the months that are still news
 * (btsNamedSince) was such an operator's. None of an operator's while one of
 * its own planes counts as equipped: it is then no longer outside. */
export function getOutsideOperators(
  db: Database,
  airline: AirlineCode,
  now = unixNow()
): Map<string, OutsideOperator> {
  const out = new Map<string, OutsideOperator>();
  const outside = AIRLINES[airline].programExclusions;
  const since = btsNamedSince(now);
  for (const { iata, name } of outside?.operators ?? []) {
    const rows = db
      .query(
        `SELECT flight_number, MAX(month) AS month FROM bts_monthly_flights
         WHERE month >= ?1 AND NOT EXISTS (
           SELECT 1 FROM bts_monthly_tails t
           JOIN starlink_planes sp ON sp.TailNumber = t.tail_number AND sp.airline = ?3
           WHERE t.month >= ?1 AND t.op_carrier = ?2 AND ${equippedSql("sp")})
         GROUP BY flight_number HAVING MIN(op_carrier = ?2) = 1`
      )
      .all(since, iata, airline) as { flight_number: string; month: string }[];
    for (const r of rows) {
      out.set(r.flight_number, { name, family: outside?.families[0] ?? "", month: r.month });
    }
  }
  return out;
}
