/**
 * Every stored record that can show a flight number is real, in one list, so
 * that no page doubts a number another of our records holds. The odds read two
 * of them (starlink_verification_log, adsb_flight_draws), the undated page and
 * the dated page others, and most are pruned: a number one of them drops after
 * 90 days may still stand in another.
 *
 * A table that gains a flight number belongs here, or in the list of
 * tests/flight-number-records.test.ts that says why not: the test reads the
 * schema, and fails for one in neither.
 */

import type { Database } from "bun:sqlite";
import { withOperatingPartners } from "../airlines/registry";
import type { AirlineCode } from "../airlines/registry";
import { corroboratedRouteFilter } from "./database";
import { airlineIn, placeholders } from "./sql/fragments";

interface FlightNumberRecord {
  table: string;
  /** The column holding the number, where it isn't flight_number. */
  column?: string;
  /** When the row shows the flight, unix seconds. */
  at: string;
  /**
   * Whose number it is. By default the row's own airline, an operating
   * partner's too. "number": the number's prefix alone says whose, since no
   * regional operator's code is stored there. "corroborated": SkyWest's OO3371
   * is Alaska's or United's, and the table doesn't say (corroboratedRouteFilter).
   */
  scope?: "number" | "corroborated";
  /** Its airline index would be read in place of the number's: the airline's
   * every check, 30 ms of them. */
  numberFirst?: true;
}

export const FLIGHT_NUMBER_RECORDS: readonly FlightNumberRecord[] = [
  { table: "flight_routes", at: "last_seen_at", scope: "corroborated" },
  { table: "upcoming_flights", at: "departure_time" },
  { table: "flight_assignment_log", at: "departure_time" },
  { table: "flown_assignments", at: "departure_time" },
  // Every departure a look-up returned, its plane named or not.
  { table: "unread_aircraft_log", at: "MAX(seen_at, COALESCE(cleared_at, 0))" },
  { table: "cancelled_departures", at: "departure_time" },
  { table: "first_flights", at: "departed_at" },
  // Discovery's check of a plane without Starlink stores no flight, only this.
  { table: "starlink_verification_log", at: "checked_at", numberFirst: true },
  // The sweep sees United's planes without Starlink, and writes no route.
  { table: "adsb_flight_draws", at: "last_seen", scope: "number" },
  { table: "united_fleet", column: "shop_exit_flight", at: "shop_exit_at" },
  // The government's file, months late: it names a month and no day.
  { table: "bts_monthly_flights", at: "0", scope: "number" },
  // Kept for good: a row for each flight page the sitemap has listed.
  { table: "flight_page_answers", at: "seen_at" },
  { table: "qatar_schedule", at: "departure_time", scope: "number" },
  { table: "qatar_equipment_history", at: "departure_time", scope: "number" },
];

/**
 * When any of our records last showed the number (unix seconds, a departure to
 * come as `now`), or null when none ever did. 0: one did, but holds no time.
 */
export function lastFlightNumberRecord(
  db: Database,
  airlines: readonly AirlineCode[],
  variants: readonly string[],
  now: number
): number | null {
  if (variants.length === 0) return null;
  const flown = withOperatingPartners(airlines);
  const routes = corroboratedRouteFilter([...variants], airlines, "r");
  let last: number | null = null;
  for (const { table, column = "flight_number", at, scope, numberFirst } of FLIGHT_NUMBER_RECORDS) {
    const whose =
      scope === "number"
        ? { sql: "1=1", params: [] }
        : scope === "corroborated"
          ? { sql: routes.clause, params: routes.params }
          : // SQLite uses no index for a column behind a unary plus.
            airlineIn(flown, numberFirst ? "+r.airline" : "r.airline");
    const row = db
      .query(
        `SELECT COUNT(*) AS n, MAX(${at}) AS at FROM ${table} r
         WHERE r.${column} IN (${placeholders(variants)}) AND ${whose.sql}`
      )
      .get(...variants, ...whose.params) as { n: number; at: number | null };
    if (row.n > 0) last = Math.max(last ?? 0, Math.min(row.at ?? 0, now));
  }
  return last;
}
