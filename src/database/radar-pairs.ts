/**
 * Nonstops only the radar sweep has seen. The schedule and the route cache
 * hold what our Starlink planes fly and what someone looked up, so a route
 * flown daily on other planes (Houston-Jackson) can be on no record at all,
 * while the sweep follows every United plane in the air.
 *
 * Radar decides whether a pair is flown now. The government's route census
 * (bts_monthly_routes) runs two months behind and never decides it: it only
 * settles which airport a plane was at where no receiver hears the ramp, as
 * at Houston and most small fields.
 */

import type { Database } from "bun:sqlite";
import { airportCoords, milesBetween, nearestAirport } from "../utils/airport-geo";
import { type AdsbFlightDraw, getAdsbFlightDrawsFor, hasDrawsTable } from "./adsb-flight-draws";
import { departureLocalDate } from "./assignment-log";
import { modStations } from "./shop-exit";
import { CENSUS_MONTHS_SQL, DAY_SEC } from "./sql/windows";

/** Three weeks give a Saturday-only flight three chances to be seen twice,
 * and let go of a route that ended with the last season. */
export const RADAR_PAIR_DAYS = 21;
/** Local dates one number must fly the pair on: a diversion, a charter or a
 * ferry flight is one day. */
const RADAR_PAIR_MIN_DATES = 2;
/** And where it flew on afterwards, since a diversion does that too. The
 * island hopper stops at the same islands every time. */
const THROUGH_STOP_MIN_DATES = 3;
/** 7000 and up is charter and positioning territory. */
const CHARTER_RANGE_MIN = 7000;
/** How far from the field a plane may be when first or last heard: five
 * minutes, one sweep, of climb or descent, and some to spare. */
const NEAR_AIRPORT_MI = 40;
/** On the ground this long under the same number, it was a stop on the way. */
const STOP_MIN_SEC = 20 * 60;

/** One departure the radar saw fly a pair. */
export interface RadarPairFlight {
  flight_number: string;
  tail_number: string;
  aircraft_type: string | null;
  departed_at: number;
}

type Draw = AdsbFlightDraw & {
  origin: string | null;
  destination: string | null;
  landed_at: number | null;
};
type End = "origin" | "destination";

/**
 * Departures the sweep saw fly a pair in the last RADAR_PAIR_DAYS, either way
 * round, by numbers that make it a route: seen on it on two local dates one
 * way, and on more dates than the same number ended anywhere else. The second
 * test is what keeps out an airport one flight diverts to again and again.
 */
export function getRadarPairFlights(
  db: Database,
  airline: string,
  origin: string,
  destination: string,
  nowSec: number
): RadarPairFlight[] {
  if (!hasDrawsTable(db)) return [];
  return [
    ...oneWay(db, airline, origin, destination, nowSec),
    ...oneWay(db, airline, destination, origin, nowSec),
  ];
}

function oneWay(
  db: Database,
  airline: string,
  origin: string,
  destination: string,
  nowSec: number
): RadarPairFlight[] {
  const since = nowSec - RADAR_PAIR_DAYS * DAY_SEC;
  const position = db.query(
    `SELECT lat, lon FROM adsb_observations
     WHERE tail_number = ? AND observed_at = ? AND lat IS NOT NULL AND lon IS NOT NULL LIMIT 1`
  );
  // The census names the airports a plane heard near this one could be at.
  const fromHere = censusAirports(db, origin);
  const known = fromHere.has(destination);
  if (!known && modStations(db, airline).some((s) => s === origin || s === destination)) return [];
  const isNear = {
    origin: nearestOf(origin, censusAirports(db, destination)),
    destination: nearestOf(destination, fromHere),
  };
  const heardAt = (d: Draw, end: End) =>
    position.get(d.tail_number, end === "origin" ? d.first_seen : d.last_seen) as {
      lat: number;
      lon: number;
    } | null;
  const isHere = (d: Draw, end: End): boolean => {
    if (d[end] !== null) return d[end] === (end === "origin" ? origin : destination);
    const at = known ? heardAt(d, end) : null;
    return at !== null && isNear[end](at.lat, at.lon);
  };
  const isElsewhere = (d: Draw, end: End): boolean => {
    if (d[end] !== null) return !isHere(d, end);
    const at = heardAt(d, end);
    if (!at || isNear[end](at.lat, at.lon)) return false;
    return nearestAirport(at.lat, at.lon, NEAR_AIRPORT_MI) !== null;
  };
  const airborne = airborneBounds(origin, destination);
  const fliesPair = (d: Draw): boolean => {
    if (d.landed_at === null && airborne && d.last_seen - d.first_seen > airborne.max) return false;
    return isHere(d, "destination") && isHere(d, "origin");
  };

  // Off the record, a flight still in the air long after this pair's would
  // have landed went elsewhere, though nobody saw where: a Tokyo flight that
  // came down at Fairbanks twice.
  const wentElsewhere = (d: Draw): boolean => {
    if (isElsewhere(d, "destination")) return true;
    if (known || d.destination !== null || airborne === null) return false;
    return d.last_seen - d.first_seen > airborne.max;
  };

  const flewOn = (d: Draw) => d.landed_at !== null && d.last_seen - d.landed_at >= STOP_MIN_SEC;

  const localDate = (d: Draw) => departureLocalDate(origin, d.first_seen);
  const tailOf = db.query(
    "SELECT aircraft_type, fleet FROM united_fleet WHERE tail_number = ? AND airline = ?"
  );
  const byNumber = new Map<string, (Draw & { aircraft_type: string | null })[]>();
  for (const d of candidates(db, origin, destination, since, nowSec, known ? airborne : null)) {
    const n = Number(d.flight_number.slice(2));
    if (n >= CHARTER_RANGE_MIN || !fliesPair(d)) continue;
    const tail = tailOf.get(d.tail_number, airline) as {
      aircraft_type: string | null;
      fleet: string | null;
    } | null;
    if (tail?.fleet === "mainline" && isMainlineFerryNumber(n)) continue;
    const row = { ...d, aircraft_type: tail?.aircraft_type ?? null };
    const held = byNumber.get(d.flight_number);
    if (held) held.push(row);
    else byNumber.set(d.flight_number, [row]);
  }

  const flights: RadarPairFlight[] = [];
  for (const [flight_number, draws] of byNumber) {
    const dates = new Set(draws.map(localDate));
    const needed = !known && draws.some(flewOn) ? THROUGH_STOP_MIN_DATES : RADAR_PAIR_MIN_DATES;
    if (dates.size < needed) continue;
    const away = new Set<string>();
    for (const d of getAdsbFlightDrawsFor(db, flight_number, since) as Draw[]) {
      if (d.first_seen > nowSec || isElsewhere(d, "origin")) continue;
      if (wentElsewhere(d)) away.add(localDate(d));
    }
    if (away.size >= dates.size) continue;
    for (const d of draws) {
      flights.push({
        flight_number,
        tail_number: d.tail_number,
        aircraft_type: d.aircraft_type,
        departed_at: d.first_seen,
      });
    }
  }
  return flights;
}

/** United's own jets under an Express number fly ferries and deliveries
 * (mainlineFerrySql); 3000-3099 are its replacement flights, with passengers. */
const isMainlineFerryNumber = (n: number) => n >= 3100 && n < CHARTER_RANGE_MIN;

/** The draws that could be this pair's: both ends seen on the ground there,
 * and, on a pair the census lists, those with an end nobody saw. */
function candidates(
  db: Database,
  origin: string,
  destination: string,
  since: number,
  nowSec: number,
  unplaced: { min: number; max: number } | null
): Draw[] {
  const columns =
    "flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at";
  const placed = db
    .query(
      `SELECT ${columns} FROM adsb_flight_draws
       WHERE origin = ? AND destination = ? AND first_seen BETWEEN ? AND ?`
    )
    .all(origin, destination, since, nowSec) as Draw[];
  if (!unplaced) return placed;
  // One seek of the pair index an arm (IS NULL is one too), and the rough box
  // in SQL: a day has some thousand departures with neither end seen.
  const arm = (o: string | null, d: string | null): Draw[] => {
    const box = [...(o ? [] : boxAround(origin)), ...(d ? [] : boxAround(destination))];
    return db
      .query(
        `SELECT ${columns} FROM adsb_flight_draws d
         WHERE origin ${o ? "= ?" : "IS NULL"} AND destination ${d ? "= ?" : "IS NULL"}
           AND first_seen BETWEEN ? AND ?
           AND COALESCE(landed_at, last_seen) - first_seen BETWEEN ? AND ?
           ${o ? "" : HEARD_IN_BOX("first_seen")} ${d ? "" : HEARD_IN_BOX("last_seen")}`
      )
      .all(
        ...[o, d].filter((a) => a !== null),
        since,
        nowSec,
        unplaced.min,
        unplaced.max,
        ...box
      ) as Draw[];
  };
  return [...placed, ...arm(origin, null), ...arm(null, destination), ...arm(null, null)];
}

const HEARD_IN_BOX = (when: "first_seen" | "last_seen") =>
  `AND EXISTS (SELECT 1 FROM adsb_observations o
     WHERE o.tail_number = d.tail_number AND o.observed_at = d.${when}
       AND o.lat BETWEEN ? AND ? AND o.lon BETWEEN ? AND ?)`;

/** South, north, west and east of NEAR_AIRPORT_MI around an airport. */
function boxAround(airport: string): [number, number, number, number] {
  const [lat, lon] = airportCoords(airport) ?? [0, 0];
  const dLat = NEAR_AIRPORT_MI / 69;
  const dLon = dLat / Math.cos((lat * Math.PI) / 180);
  return [lat - dLat, lat + dLat, lon - dLon, lon + dLon];
}

/** Airports the census has flights to from this one. */
function censusAirports(db: Database, airport: string): Set<string> {
  const rows = db
    .query(
      `SELECT DISTINCT dest FROM bts_monthly_routes
       WHERE origin = ? AND month IN (${CENSUS_MONTHS_SQL})`
    )
    .all(airport) as { dest: string }[];
  return new Set(rows.map((r) => r.dest));
}

/** Is a position near `airport`, and no nearer to another of `rivals`?
 * Decatur, Springfield and Bloomington all have flights to Chicago. */
function nearestOf(airport: string, rivals: Set<string>) {
  const milesTo = (code: string, lat: number, lon: number) => {
    const at = airportCoords(code);
    return at ? milesBetween(lat, lon, at[0], at[1]) : Number.POSITIVE_INFINITY;
  };
  return (lat: number, lon: number): boolean => {
    const miles = milesTo(airport, lat, lon);
    if (miles > NEAR_AIRPORT_MI) return false;
    for (const r of rivals) if (r !== airport && milesTo(r, lat, lon) < miles) return false;
    return true;
  };
}

/** Seconds a flight of the pair can be heard in the air. Generous both ways:
 * it only has to drop a flight that stopped unseen on the way, or a short hop. */
function airborneBounds(origin: string, destination: string): { min: number; max: number } | null {
  const a = airportCoords(origin);
  const b = airportCoords(destination);
  if (!a || !b) return null;
  const miles = milesBetween(a[0], a[1], b[0], b[1]);
  return { min: (miles / 650) * 3600 - 20 * 60, max: (miles / 300) * 3600 + 45 * 60 };
}
