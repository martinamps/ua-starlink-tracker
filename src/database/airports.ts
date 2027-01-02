/**
 * Readers behind /routes/{airport}: what leaves one airport on a Starlink
 * plane, and what Starlink planes flew from it lately.
 *
 * The schedule tables hold tracked tails only (the updater follows the
 * Starlink roster), so they can count Starlink departures but never an
 * airport's whole schedule. Nothing here reads the DOT census for one either:
 * it is months old, too far from this week's schedule to divide by.
 */

import type { Database } from "bun:sqlite";
import { canonicalPermalinkFor, slotFlightKey } from "../airlines/flight-number";
import { AIRLINES } from "../airlines/registry";
import { airportLocalDate } from "../utils/airport-tz";
import { getDepartureSlots, getObservationAnchor, slotScope } from "./database";
import { getOldScheduleRead, scheduleSilences } from "./schedule-age";
import { tailEquippedSql } from "./sql/equipped";
import {
  ROUTE_AIRPORT_RE,
  airlineIn,
  flightNumberGlob,
  isCleanAirportPair,
  prefixGlob,
} from "./sql/fragments";
import { DAY_SEC, DEPARTURE_WINDOW_SEC, isoDateDaysAgo, unixNow } from "./sql/windows";

/**
 * The span the airport history counts over. Six days, not seven: the
 * assignment log is pruned by departure-local date seven days back, so the
 * seventh day is already partly gone for airports west of UTC, and a count
 * labelled "7 days" would run short.
 */
export const AIRPORT_HISTORY_DAYS = 6;

export interface AirportDepartureRow {
  /** The marketed number, a valid /check-flight permalink on the tenant's site. */
  flight_number: string;
  destination: string;
  departure_time: number;
  tail_number: string;
  aircraft_type: string | null;
  verified: boolean;
  /** The slot's operating airline: a partner's (Hawaiian on an AS number) may differ. */
  airline: string;
  /** When the schedule row that names the plane was read. */
  last_updated: number;
}

/**
 * Equipped departures in the next 48 hours, from one airport or from all: the
 * slots /routes counts, under the numbers the airline sells. A slot with no
 * bookable number (an ATC callsign on a positioning leg) or no clean
 * destination would be a dead link, so it is left off, as on the route pages.
 */
function bookableStarlinkDepartures(
  db: Database,
  airline: string,
  nowSec: number,
  origin?: string
): Array<AirportDepartureRow & { origin: string }> {
  const cfg = AIRLINES[airline];
  if (!cfg) return [];
  const permalink = canonicalPermalinkFor(cfg);
  return getDepartureSlots(db, airline, {
    from: nowSec,
    to: nowSec + DEPARTURE_WINDOW_SEC,
    partners: true,
    origin,
  }).flatMap((r) =>
    r.equipped === 1 &&
    r.slot_flight &&
    permalink.test(r.slot_flight) &&
    isCleanAirportPair(r.departure_airport, r.arrival_airport)
      ? [
          {
            origin: r.departure_airport,
            flight_number: r.slot_flight,
            destination: r.arrival_airport,
            departure_time: r.departure_time,
            tail_number: r.tail_number,
            aircraft_type: r.aircraft_type ?? null,
            verified: r.verified_wifi === "Starlink",
            airline: r.airline,
            last_updated: r.last_updated,
          },
        ]
      : []
  );
}

/** One airport's slice of the window, soonest first. */
export function getAirportStarlinkDepartures(
  db: Database,
  airline: string,
  airport: string,
  nowSec = unixNow()
): AirportDepartureRow[] {
  return bookableStarlinkDepartures(db, airline, nowSec, airport).map(
    ({ origin: _, ...row }) => row
  );
}

/**
 * Tomorrow at the airport, as YYYY-MM-DD: the calendar day after its local
 * today. Null for an airport with no mapped timezone, which has no local day
 * to count.
 */
export function nextLocalDay(airport: string, nowSec = unixNow()): string | null {
  const today = airportLocalDate(airport, nowSec);
  if (!today) return null;
  return new Date(Date.parse(`${today}T00:00:00Z`) + DAY_SEC * 1000).toISOString().slice(0, 10);
}

/** How many of an airport's departures leave on its `date` (local). */
export function countOnLocalDay(
  airport: string,
  date: string,
  departures: readonly { departure_time: number }[]
): number {
  return departures.filter((d) => airportLocalDate(airport, d.departure_time) === date).length;
}

/**
 * Far enough back to hold all of any airport's local today: 24 hours, one
 * more for the 25-hour day a clock change makes, and one of slack.
 */
const LEFT_LOOKBACK_SEC = 26 * 3600;

/**
 * Departures that left in [from, to) on a tail that is equipped now, one row
 * per spelling the updater logged. Driven from departure_log, which archives
 * every schedule row whose time has passed, and probing the assignment log on
 * its (tail, time) index for the flight and the pair. The CROSS JOIN keeps
 * that order: left to itself the planner walks the airline's whole log.
 *
 * A late swap leaves the old tail's row in the schedule until that tail is
 * refreshed, so both tails can be archived for one flight. `newer` lists the
 * numbers other tails were seen on, for the same leg and time, after this
 * tail last was (the (airport, time) index finds them): the newest sighting
 * is the plane that flew it. A tail taken off the leg (withdrawn_at) flew
 * nothing, and is neither.
 */
const starlinkFlownSql = (
  scope: string
) => `SELECT dl.airport AS origin, dl.tail_number AS tail, dl.departed_at AS departure_time,
       fal.flight_number AS flight_number, fal.arrival_airport AS destination,
       (SELECT group_concat(fal2.flight_number, ' ') FROM flight_assignment_log fal2
         WHERE fal2.departure_airport = fal.departure_airport
           AND fal2.departure_time = fal.departure_time
           AND fal2.arrival_airport = fal.arrival_airport AND fal2.airline = fal.airline
           AND fal2.tail_number <> fal.tail_number AND fal2.last_seen > fal.last_seen
           AND fal2.withdrawn_at IS NULL) AS newer
  FROM departure_log dl
  CROSS JOIN flight_assignment_log fal
    ON fal.tail_number = dl.tail_number AND fal.departure_time = dl.departed_at
   AND fal.departure_airport = dl.airport AND fal.airline = dl.airline
   AND fal.withdrawn_at IS NULL
  WHERE ${scope} AND dl.departed_at >= ? AND dl.departed_at < ?
    AND ${tailEquippedSql("dl.tail_number", "dl.airline")}`;

/** The flown reader for an airline with no operating partner: its own rows. */
export const STARLINK_FLOWN_SQL = starlinkFlownSql("dl.airline = ?");

/**
 * The same rows from the year-long record that the log's own are moved to a
 * week on, for a window that ends in the past. Bound before the scope: the
 * days to read. Driven from the record by its date index, as it has none on
 * (tail, time).
 */
const starlinkRecordSql = (scope: string) => `WITH fal AS MATERIALIZED (
    SELECT * FROM flown_assignments
     WHERE dep_date >= ? AND dep_date <= ? AND withdrawn_at IS NULL)
  SELECT dl.airport AS origin, dl.tail_number AS tail, dl.departed_at AS departure_time,
         fal.flight_number AS flight_number, fal.arrival_airport AS destination,
         group_concat(fal2.flight_number, ' ') AS newer
  FROM fal
  CROSS JOIN departure_log dl
    ON dl.tail_number = fal.tail_number AND dl.departed_at = fal.departure_time
   AND dl.airport = fal.departure_airport AND dl.airline = fal.airline
  LEFT JOIN fal fal2
    ON fal2.departure_airport = fal.departure_airport
   AND fal2.departure_time = fal.departure_time
   AND fal2.arrival_airport = fal.arrival_airport AND fal2.airline = fal.airline
   AND fal2.tail_number <> fal.tail_number AND fal2.last_seen > fal.last_seen
  WHERE ${scope} AND dl.departed_at >= ? AND dl.departed_at < ?
    AND ${tailEquippedSql("dl.tail_number", "dl.airline")}
  GROUP BY fal.airline, fal.flight_number, fal.dep_date, fal.departure_airport, fal.tail_number`;

/**
 * Whose departures count as the airline's: the scope the schedule's slots use
 * (slotScope with partners). Its own rows, and an operating partner's rows
 * logged under a number the airline sells: a Hawaiian A330 flying AS810 is
 * stored under HA, and Alaska's board lists it, so Alaska's flown counts take
 * it too. Bound before the window's two times.
 */
export function starlinkFlownQuery(
  airline: string,
  sqlFor = starlinkFlownSql
): { sql: string; params: string[] } {
  const cfg = AIRLINES[airline];
  const partners = cfg?.operatingPartners ?? [];
  if (!cfg || partners.length === 0) return { sql: sqlFor("dl.airline = ?"), params: [airline] };
  const partner = airlineIn(partners, "dl.airline");
  const marketed = flightNumberGlob(
    [...new Set([cfg.iata, cfg.icao, ...cfg.carrierPrefixes])],
    "fal.flight_number"
  );
  return {
    sql: sqlFor(`(dl.airline = ? OR (${partner.sql} AND (${marketed.clause})))`),
    params: [airline, ...partner.params, ...marketed.params],
  };
}

interface FlownRow {
  origin: string;
  tail: string;
  departure_time: number;
  flight_number: string;
  destination: string | null;
  newer: string | null;
}

export interface StarlinkDepartureFlown {
  origin: string;
  destination: string;
  departure_time: number;
}

/**
 * Starlink departures that left in [from, to), from one airport or from all,
 * under the rule the scheduled count keeps: one flight leaves one airport at
 * one time once, whichever tail flew it and however it is spelled, and counts
 * only under a number the airline sells with a clean destination (a
 * positioning leg is left out here as it is there). A flight seen later on
 * another tail belongs to that tail: counted there if it has Starlink, not at
 * all if not. "Already left today" and the six-day figure both read this.
 * `pastLog`: the window reaches back past the week the log keeps.
 */
function getStarlinkDeparturesFlown(
  db: Database,
  airline: string,
  from: number,
  to: number,
  { origin, pastLog = false }: { origin?: string; pastLog?: boolean } = {}
): StarlinkDepartureFlown[] {
  const cfg = AIRLINES[airline];
  if (!cfg) return [];
  const permalink = canonicalPermalinkFor(cfg);
  const scope = starlinkFlownQuery(airline);
  const rows = db
    .query(origin ? `${scope.sql} AND dl.airport = ?` : scope.sql)
    .all(...scope.params, from, to, ...(origin ? [origin] : [])) as FlownRow[];
  if (pastLog) {
    const record = starlinkFlownQuery(airline, starlinkRecordSql);
    // A day's slack each side: the record's dates are the airports' own.
    const days = [isoDateDaysAgo(1, from), isoDateDaysAgo(-1, to)];
    rows.push(...(db.query(record.sql).all(...days, ...record.params, from, to) as FlownRow[]));
  }
  const tails = new Set<string>();
  const flown = new Map<string, StarlinkDepartureFlown>();
  for (const r of rows) {
    const flight = slotFlightKey(r.flight_number, airline);
    if (!flight || !permalink.test(flight)) continue;
    if (!r.destination || !isCleanAirportPair(r.origin, r.destination)) continue;
    if (r.newer?.split(" ").some((n) => slotFlightKey(n, airline) === flight)) continue;
    const tailKey = `${r.origin}|${r.tail}|${r.departure_time}`;
    const flightKey = `${r.origin}|${flight}|${r.departure_time}`;
    if (tails.has(tailKey) || flown.has(flightKey)) continue;
    tails.add(tailKey);
    flown.set(flightKey, {
      origin: r.origin,
      destination: r.destination,
      departure_time: r.departure_time,
    });
  }
  return [...flown.values()];
}

/** Starlink departures that have already left, over the last day. */
export function getStarlinkDeparturesLeft(
  db: Database,
  airline: string,
  nowSec = unixNow(),
  origin?: string
): StarlinkDepartureFlown[] {
  return getStarlinkDeparturesFlown(db, airline, nowSec - LEFT_LOOKBACK_SEC, nowSec, { origin });
}

export interface AirportDayCount {
  airport: string;
  /** The airport's local today, YYYY-MM-DD, and its Starlink departures:
   * those already gone and those still scheduled. */
  today: { date: string; left: number; toGo: number; departures: number };
  /** The airport's local tomorrow: scheduled departures only. */
  tomorrow: { date: string; departures: number };
}

/**
 * Starlink departures on each airport's local today and tomorrow, for every
 * airport with any, most today first. Today is whole: what left is read from
 * the departure archive, what is still to come from the schedule, and the
 * rest of a local day is always inside the 48 hours the schedule holds.
 * One pass over the same slots the airport pages list, so a page's own count
 * and its row here are the same rows.
 */
export function getAirportDayCounts(
  db: Database,
  airline: string,
  nowSec = unixNow()
): AirportDayCount[] {
  const byAirport = new Map<string, AirportDayCount | null>();
  const entryFor = (airport: string) => {
    let entry = byAirport.get(airport);
    if (entry === undefined) {
      const today = airportLocalDate(airport, nowSec);
      const tomorrow = nextLocalDay(airport, nowSec);
      entry =
        today && tomorrow
          ? {
              airport,
              today: { date: today, left: 0, toGo: 0, departures: 0 },
              tomorrow: { date: tomorrow, departures: 0 },
            }
          : null;
      byAirport.set(airport, entry);
    }
    return entry;
  };
  for (const d of getStarlinkDeparturesLeft(db, airline, nowSec)) {
    const entry = entryFor(d.origin);
    if (entry && airportLocalDate(d.origin, d.departure_time) === entry.today.date) {
      entry.today.left++;
    }
  }
  for (const d of bookableStarlinkDepartures(db, airline, nowSec)) {
    const entry = entryFor(d.origin);
    if (!entry) continue;
    const date = airportLocalDate(d.origin, d.departure_time);
    if (date === entry.today.date) entry.today.toGo++;
    else if (date === entry.tomorrow.date) entry.tomorrow.departures++;
  }
  const counts: AirportDayCount[] = [];
  for (const entry of byAirport.values()) {
    if (!entry) continue;
    entry.today.departures = entry.today.left + entry.today.toGo;
    if (entry.today.departures > 0 || entry.tomorrow.departures > 0) counts.push(entry);
  }
  return counts.sort(
    (a, b) =>
      b.today.departures - a.today.departures ||
      b.tomorrow.departures - a.tomorrow.departures ||
      a.airport.localeCompare(b.airport)
  );
}

/**
 * Existence gate for /routes/{airport}: the airline has a departure from it in
 * the schedule or the route cache. Mirrors routeHasData, so every route page's
 * origin has an airport page.
 */
export function airportHasData(db: Database, airport: string, airline: string): boolean {
  if (!ROUTE_AIRPORT_RE.test(airport)) return false;
  const scope = slotScope(airline, true);
  const live = db
    .query(
      `SELECT 1 FROM upcoming_flights uf WHERE ${scope.sql} AND uf.departure_airport = ? LIMIT 1`
    )
    .get(...scope.params, airport);
  if (live) return true;
  const cfg = AIRLINES[airline];
  if (!cfg) return false;
  const cached = db
    .query("SELECT 1 FROM flight_routes WHERE origin = ? AND flight_number GLOB ? LIMIT 1")
    .get(airport, prefixGlob(cfg.iata));
  return Boolean(cached) || leftBeforeSilence(db, airport, airline);
}

/** The last read before each silence that a history span ending at `anchor`
 * reaches, back from one to the one before it for as long as a span holds one. */
function readsBeforeSilences(db: Database, anchor: number): number[] {
  const reads: number[] = [];
  for (const { from, to } of scheduleSilences(db)) {
    // Pages still go by the read before it: it is after their span, not in it.
    if (from >= anchor) continue;
    if (to <= (reads.at(-1) ?? anchor) - AIRPORT_HISTORY_DAYS * DAY_SEC) break;
    reads.push(from);
  }
  return reads;
}

/** While our schedule is silent, and until its gap has passed, an airport that
 * runs out of stored flights is one we read before it: its page stays. */
function leftBeforeSilence(db: Database, airport: string, airline: string): boolean {
  const nowSec = unixNow();
  const oldRead = getOldScheduleRead(db, [airline], nowSec);
  const read = readsBeforeSilences(db, oldRead ?? nowSec).at(-1) ?? oldRead;
  if (read === undefined) return false;
  const scope = slotScope(airline, true);
  return ["flight_assignment_log", "flown_assignments"].some((table) =>
    db
      .query(
        `SELECT 1 FROM ${table} uf
         WHERE uf.departure_airport = ? AND uf.departure_time > ? AND ${scope.sql} LIMIT 1`
      )
      .get(airport, read - AIRPORT_HISTORY_DAYS * DAY_SEC, ...scope.params)
  );
}

export interface AirportHistoryEntry {
  /** Departures flown by planes that have Starlink, all destinations. */
  starlink: number;
  /** Per destination, most departures first. */
  destinations: Array<{ destination: string; starlink: number }>;
}

export interface AirportHistory {
  days: number;
  /** (from, to] in unix seconds. */
  from: number;
  to: number;
  airports: Map<string, AirportHistoryEntry>;
  /** While that span holds days our schedule was silent, each airport's most
   * departures over as long a span up to a silence: the index rule takes the
   * better of the two, so a gap of ours drops no page from search. */
  beforeSilence?: Map<string, number>;
}

/**
 * Starlink departures per airport and destination over the last
 * AIRPORT_HISTORY_DAYS, for every airport at once: the page, its index rule
 * and the sitemap all read this one pass. Measured back from the airline's
 * newest observation, so a stalled ingest ages nothing out, and from the last
 * read of the schedule once that is old: what was planned then has not been
 * seen to fly.
 */
export function getAirportHistory(
  db: Database,
  airline: string,
  nowSec = unixNow()
): AirportHistory {
  const oldRead = getOldScheduleRead(db, [airline], nowSec);
  const anchor = oldRead ?? Math.min(nowSec, getObservationAnchor(db, airline, nowSec) || nowSec);
  const from = anchor - AIRPORT_HISTORY_DAYS * DAY_SEC;
  // The window is (from, anchor]; the fold reads [from, to).
  const airports = new Map<string, AirportHistoryEntry>();
  const byPair = new Map<string, Map<string, number>>();
  for (const d of getStarlinkDeparturesFlown(db, airline, from + 1, anchor + 1, {
    pastLog: oldRead !== undefined,
  })) {
    const pairs = byPair.get(d.origin) ?? new Map<string, number>();
    pairs.set(d.destination, (pairs.get(d.destination) ?? 0) + 1);
    byPair.set(d.origin, pairs);
  }
  for (const [origin, pairs] of byPair) {
    const destinations = [...pairs].map(([destination, starlink]) => ({ destination, starlink }));
    airports.set(origin, {
      starlink: destinations.reduce((sum, d) => sum + d.starlink, 0),
      destinations,
    });
  }
  for (const entry of airports.values()) {
    entry.destinations.sort(
      (a, b) => b.starlink - a.starlink || a.destination.localeCompare(b.destination)
    );
  }
  let beforeSilence: Map<string, number> | undefined;
  for (const read of readsBeforeSilences(db, anchor)) {
    const start = read - AIRPORT_HISTORY_DAYS * DAY_SEC;
    const flown = new Map<string, number>();
    for (const d of getStarlinkDeparturesFlown(db, airline, start + 1, read + 1, {
      pastLog: true,
    })) {
      flown.set(d.origin, (flown.get(d.origin) ?? 0) + 1);
    }
    beforeSilence ??= new Map();
    for (const [origin, n] of flown) {
      beforeSilence.set(origin, Math.max(n, beforeSilence.get(origin) ?? 0));
    }
  }
  return {
    days: AIRPORT_HISTORY_DAYS,
    from,
    to: anchor,
    airports,
    ...(beforeSilence ? { beforeSilence } : {}),
  };
}
