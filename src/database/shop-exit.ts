/**
 * A United jet leaving a Starlink fit line, as our own flight data shows it.
 *
 * When a fit is done the jet repositions out of the line on a ferry number
 * (UA3850-UA3899: MLB-IAH, IAB-ORD), and the flight lookup our checks already
 * make lists that ferry before united.com shows the new Wi-Fi: on the slow
 * fits of November 2026, one to four days before. The sheet usually lists the
 * jet in the same hours. sql/equipped.ts (evidence 7) counts a listed tail on
 * the two together, for the lines and types whose exits we have measured;
 * this module only keeps the exit, and words it for readers.
 *
 * Every exit out of a station the install pipeline names is kept, whether its
 * line counts or not, so a line can be measured from our own tables before it
 * is trusted. Nothing here asks united.com anything: the flights come from the
 * lookups the flight updater and discovery already make.
 */

import type { Database } from "bun:sqlite";
import { aircraftName, normalizeAircraftType } from "../airlines/aircraft-families";
import { airportCountry } from "../utils/airport-geo";
import { icaoToIata } from "../utils/airport-tz";
import { info } from "../utils/logger";
import { STATION_NAMES, stationPhrase } from "../utils/mod-stations";
import { SHOP_EXIT_LINES, SHOP_EXIT_STANDS_SECS } from "./sql/equipped";
import { unixNow } from "./sql/windows";

/** United's ferry block: every exit out of a fit line in Nov 2026 flew one of these. */
const FERRY_NUMBERS = { min: 3850, max: 3899 } as const;

/**
 * A later sighting of the same ferry, rescheduled, keeps the exit's first
 * sighting; one further apart is another visit.
 */
const SAME_EXIT_SECS = 72 * 3600;

export interface ExitFlightInput {
  flight_number: string | null;
  departure_airport: string;
  arrival_airport: string;
  departure_time: number;
}

export interface ShopExitFlight {
  station: string;
  to: string;
  /** UA3875 */
  flight: string;
  departsAt: number;
}

/**
 * UA3850-UA3899 as United itself flies it (UA3875, UAL3875). A regional
 * partner's callsign (SKW3875) is a United Express number, never a ferry out
 * of a mainline fit line.
 */
export function isFerryNumber(flightNumber: string | null): boolean {
  const n = ferryDigits(flightNumber);
  return n !== null && n >= FERRY_NUMBERS.min && n <= FERRY_NUMBERS.max;
}

function ferryDigits(flightNumber: string | null): number | null {
  const m = (flightNumber ?? "")
    .trim()
    .toUpperCase()
    .match(/^UAL?(\d+)$/);
  return m ? Number(m[1]) : null;
}

/** The earliest ferry departure out of one of `stations` among `flights`. */
export function shopExitOf(
  flights: readonly ExitFlightInput[],
  stations: ReadonlySet<string>
): ShopExitFlight | null {
  let best: ShopExitFlight | null = null;
  for (const f of flights) {
    if (!isFerryNumber(f.flight_number) || !(f.departure_time > 0)) continue;
    const station = icaoToIata(f.departure_airport.trim().toUpperCase());
    if (!stations.has(station)) continue;
    if (best && best.departsAt <= f.departure_time) continue;
    best = {
      station,
      to: icaoToIata(f.arrival_airport.trim().toUpperCase()),
      flight: `UA${ferryDigits(f.flight_number)}`,
      departsAt: f.departure_time,
    };
  }
  return best;
}

/** Domestic stations the install pipeline currently names as mod lines. */
export function modStations(db: Database, airline: string): string[] {
  const table = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fleet_progress_tails'")
    .get();
  if (!table) return [];
  return (
    db
      .query(
        "SELECT DISTINCT mod_location FROM fleet_progress_tails WHERE airline = ? AND mod_location IS NOT NULL"
      )
      .values(airline) as [string][]
  )
    .map(([s]) => s)
    .filter((s) => airportCountry(s) === "US");
}

/**
 * Where an exit is looked for: every line that counts, and every line the
 * install pipeline names, so an unmeasured line's exits are on record when
 * it is measured. The pipeline only widens the search: an exit is the
 * ferry's own departure airport, whatever station the pipeline names for the
 * tail (it named Wilmington, OH for both jets that left Wichita on 7 Dec).
 */
function exitStations(db: Database): Set<string> {
  return new Set([...modStations(db, "UA"), ...SHOP_EXIT_LINES.map((l) => l.station)]);
}

/**
 * Keep the tail's exit when `flights` (a lookup of the tail's coming legs)
 * holds one. United only, and only for a tail on United's roster. Returns the
 * exit when it is one not seen before.
 */
export function noteShopExit(
  db: Database,
  tail: string,
  airline: string,
  flights: readonly ExitFlightInput[],
  now = unixNow()
): ShopExitFlight | null {
  if (airline !== "UA" || flights.length === 0) return null;
  if (!flights.some((f) => isFerryNumber(f.flight_number))) return null;
  const exit = shopExitOf(flights, exitStations(db));
  if (!exit) return null;
  const roster = db
    .query(
      `SELECT uf.aircraft_type,
              (SELECT sp.aircraft FROM starlink_planes sp
               WHERE sp.TailNumber = uf.tail_number AND sp.airline = uf.airline LIMIT 1) AS listed_type
       FROM united_fleet uf WHERE uf.tail_number = ? AND uf.airline = 'UA'`
    )
    .get(tail) as { aircraft_type: string | null; listed_type: string | null } | null;
  if (!roster) return null;
  const family = normalizeAircraftType(roster.aircraft_type ?? roster.listed_type);
  // The first sighting of an exit keeps its time; a rescheduled ferry moves
  // only the departure.
  const res = db
    .query(
      `UPDATE united_fleet SET
         shop_exit_seen_at = CASE WHEN ${SAME_EXIT} THEN shop_exit_seen_at ELSE ?4 END,
         shop_exit_at = ?1, shop_exit_station = ?2, shop_exit_to = ?5, shop_exit_flight = ?6,
         shop_exit_family = ?7
       WHERE tail_number = ?8 AND airline = 'UA'
       RETURNING shop_exit_seen_at AS seen`
    )
    .get(exit.departsAt, exit.station, SAME_EXIT_SECS, now, exit.to, exit.flight, family, tail) as {
    seen: number;
  } | null;
  if (res?.seen !== now) return null;
  info(
    `Shop exit seen: ${tail} (${family}) ${exit.flight} ${exit.station}-${exit.to} departing ${new Date(exit.departsAt * 1000).toISOString()}`,
    { tail, station: exit.station, family }
  );
  return exit;
}

// ?1 the departure, ?2 the station, ?3 the span one exit's sightings fall in.
const SAME_EXIT = `shop_exit_at IS NOT NULL AND shop_exit_station IS ?2
           AND ABS(shop_exit_at - ?1) <= ?3`;

/** The exit as a reader is told it, from the stamp's own columns. */
export interface ShopExitFacts {
  station: string;
  to: string | null;
  flight: string | null;
  departsAt: number;
}

/** shopExitColumnsSql's columns (sql/equipped.ts). */
export interface ShopExitColumns {
  /** 1 while the count stands on the listing's shop exit alone. */
  shop_exit: number;
  shop_exit_at: number | null;
  shop_exit_station: string | null;
  shop_exit_to: string | null;
  shop_exit_flight: string | null;
}

function exitFacts(r: Partial<ShopExitColumns>): ShopExitFacts | null {
  if (r.shop_exit_at == null || !r.shop_exit_station) return null;
  return {
    station: r.shop_exit_station,
    to: r.shop_exit_to ?? null,
    flight: r.shop_exit_flight ?? null,
    departsAt: r.shop_exit_at,
  };
}

/** The facts of a row's exit while the count stands on it alone; null otherwise. */
export function shopExitFactsOf(
  r: Partial<ShopExitColumns> | null | undefined
): ShopExitFacts | null {
  return r?.shop_exit === 1 ? exitFacts(r) : null;
}

/** The facts of an uncounted listing's exit whose count ran out (shopExitEndedSql). */
export function shopExitTakenBackOf(
  r: Partial<ShopExitColumns> & { shop_exit_ended?: number }
): ShopExitFacts | null {
  return r.shop_exit_ended === 1 ? exitFacts(r) : null;
}

const day = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);

/** "ferry flight UA3875 from MLB (Melbourne, FL) to IAH on 2026-12-06" */
function exitPhrase(e: ShopExitFacts): string {
  const flight = e.flight ? `ferry flight ${e.flight}` : "a ferry flight";
  return `${flight} from ${stationPhrase(e.station)}${e.to ? ` to ${e.to}` : ""} on ${day(e.departsAt)}`;
}

/**
 * How a shop-exit count is told to a reader while it stands. It names both
 * sources and the day the count ends unless our checks catch up, and
 * promises only what the code does.
 */
export function shopExitNote(e: ShopExitFacts, site = "united.com"): string {
  return `Counted on two sources: the community fleet sheet lists this aircraft with Starlink, and our flight data shows it leaving the Starlink installation line on ${exitPhrase(e)}. ${site} does not show Starlink on it yet, which often lags an installation by a few days. If ${site} still shows another provider on ${day(e.departsAt + SHOP_EXIT_STANDS_SECS)}, five days after that flight, the count is taken back.`;
}

/** When a shop-exit count ended: five days after the ferry's departure. */
export function shopExitEndsAt(e: Pick<ShopExitFacts, "departsAt">): number {
  return e.departsAt + SHOP_EXIT_STANDS_SECS;
}

/** What the install log and the feed say of a tail whose shop-exit count was taken back. */
export function shopExitTakenBackNote(e: ShopExitFacts, site = "united.com"): string {
  return `Correction (${day(shopExitEndsAt(e))}): we counted this aircraft on the community sheet's listing and our flight data showing it leave the Starlink installation line on ${exitPhrase(e)}. ${site} did not show Starlink on it five days after that flight, so the count was taken back.`;
}

/** "Melbourne, FL for the 737 MAX 9, and Wichita, KS for the 737-800 and 737 MAX 8":
 * the lines that count, from SHOP_EXIT_LINES, for the methodology page. */
export function shopExitLinesPhrase(): string {
  const byStation = new Map<string, string[]>();
  for (const l of SHOP_EXIT_LINES) {
    byStation.set(l.station, [...(byStation.get(l.station) ?? []), aircraftName(l.family)]);
  }
  return [...byStation]
    .map(
      ([station, types]) => `${STATION_NAMES[station] ?? station} for the ${types.join(" and ")}`
    )
    .join(", and ");
}
