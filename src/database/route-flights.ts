import type { Database } from "bun:sqlite";
import {
  buildAirlineFlightNumberVariants,
  canonicalPermalinkFor,
  slotFlightKey,
} from "../airlines/flight-number";
import { AIRLINES } from "../airlines/registry";
import { icaoToIata } from "../utils/airport-tz";
import { departureLocalDate } from "./assignment-log";
import { getCancelledBetween } from "./cancelled-departures";
import {
  getDepartureSlots,
  historyCorroborated,
  slotScope,
  withoutOneOffFlights,
} from "./database";
import { listedVerifiedSql, settledNegativeJoin, tailEquippedSql } from "./sql/equipped";
import {
  SUPERSEDED_FUTURE_LEG,
  airlineIn,
  placeholders,
  tailAircraftTypeSql,
} from "./sql/fragments";
import { DEPARTURE_WINDOW_SEC } from "./sql/windows";

/**
 * One observed departure of a marketed flight, from the assignment log (the
 * only table that keeps a departure time, a tail and a pair together for
 * every leg the updater or a lookup saw: a week back, about two days ahead)
 * and the live schedule. Operating spellings (UAL368, SKW5212) are already
 * collapsed to the marketed number, the key /api/routes counts as slot_flight.
 */
export interface RouteFlightLeg {
  flight_number: string;
  departure_airport: string;
  arrival_airport: string;
  /** Departure-airport local date the leg flies on. */
  dep_date: string;
  departure_time: number;
  /** Logged or scheduled arrival, when known: the leg's block time with departure_time. */
  arrival_time: number | null;
  tail_number: string;
  aircraft_type: string | null;
  /** equippedSql over the tail's listing. */
  equipped: boolean;
  /** Equipped and observed on Starlink (the "verified" tier). */
  verified: boolean;
  /** Our checks settled the tail on another provider or none (settledNegativeJoin). */
  settled_negative: boolean;
  /** When this tail was last seen on the leg; the newest tail per day wins a swap. */
  last_seen: number;
  /** The tail was taken off the leg (withdrawn_at): the leg stands and its plane doesn't. */
  withdrawn: boolean;
}

/** A logged leg without what we hold of its plane. */
export type PastLeg = Omit<
  RouteFlightLeg,
  "aircraft_type" | "equipped" | "verified" | "settled_negative"
>;

/** Which of two rows speaks for one departure: the plane seen on it last, even
 * one since taken off. That sighting already showed the flight leave the other
 * plane, and nobody has seen it go back. */
export const outranks = (a: PastLeg, b: PastLeg): boolean => a.last_seen > b.last_seen;

/** One pair, and of it only the stored spellings in `numbers` where given. */
type LegFilter = { origin: string; destination: string; numbers?: readonly string[] } | null;

/** A logged leg, and when the log first held it. */
export interface KeptFlightLeg extends RouteFlightLeg {
  first_seen: number;
}

/** The assignment log's own week, the rows past it that moved to flown_assignments, or both. */
type LegSource = "log" | "past" | "kept";

const KEPT_COLUMNS = `airline, flight_number, dep_date, departure_airport, arrival_airport,
  departure_time, arrival_time, tail_number, first_seen, last_seen, withdrawn_at`;

const LEG_TABLES: Record<LegSource, string> = {
  log: "flight_assignment_log",
  past: "flown_assignments",
  kept: `(SELECT ${KEPT_COLUMNS} FROM flight_assignment_log
          UNION ALL SELECT ${KEPT_COLUMNS} FROM flown_assignments)`,
};

/**
 * Whose plane a log row's tail is, as SQL. The updater's poll of a Hawaiian
 * A330 logs its legs under HA, and a look-up of AS810 logs the same plane under
 * AS, where it has no listing and no checks: read there, the list said "No
 * Starlink" of it. The roster holds a tail once, so an own plane stays its own.
 */
function planeOwner(airline: string): { sql: string; join: string; params: string[] } {
  const partners = AIRLINES[airline]?.operatingPartners ?? [];
  if (partners.length === 0) return { sql: "uf.airline", join: "", params: [] };
  const partner = airlineIn(partners, "_own.airline");
  return {
    sql: "COALESCE(_own.airline, uf.airline)",
    join: `LEFT JOIN united_fleet _own ON _own.tail_number = uf.tail_number AND ${partner.sql}`,
    params: partner.params,
  };
}

function loggedLegs(
  db: Database,
  airline: string,
  filter: LegFilter,
  nowSec: number | null = null,
  source: LegSource = "log",
  fromDate: string | null = null
): Array<RouteFlightLeg & { first_seen?: number }> {
  const cfg = AIRLINES[airline];
  if (!cfg) return [];
  // Partners count, as departure slots count them: AS832 on a Hawaiian A330
  // is an Alaska departure on the pair.
  const scope = slotScope(airline, true);
  const where = filter
    ? {
        // The unary plus keeps SQLite off the route's index: a number's own rows
        // are a few hundred a year, a busy route's many thousands.
        sql: filter.numbers
          ? `+uf.departure_airport = ? AND +uf.arrival_airport = ? AND uf.flight_number IN (${placeholders(filter.numbers)})`
          : "uf.departure_airport = ? AND uf.arrival_airport = ?",
        params: [filter.origin, filter.destination, ...(filter.numbers ?? [])],
      }
    : { sql: "1=1", params: [] as string[] };
  const live =
    nowSec === null
      ? { sql: "", params: [] as number[] }
      : { sql: ` AND NOT (${SUPERSEDED_FUTURE_LEG})`, params: [nowSec] };
  const from =
    fromDate === null
      ? { sql: "", params: [] as string[] }
      : { sql: " AND uf.dep_date >= ?", params: [fromDate] };
  const owner = planeOwner(airline);
  const rows = db
    .query(
      `SELECT uf.airline, uf.flight_number, uf.departure_airport, uf.arrival_airport, uf.dep_date,
              uf.departure_time, uf.arrival_time, uf.tail_number, uf.last_seen, uf.first_seen,
              uf.withdrawn_at,
              ${tailAircraftTypeSql("uf.tail_number", owner.sql)} AS aircraft_type,
              CASE WHEN ${tailEquippedSql("uf.tail_number", owner.sql)} THEN 1 ELSE 0 END
                AS equipped,
              CASE WHEN ${listedVerifiedSql("uf.tail_number", owner.sql)} THEN 1 ELSE 0 END
                AS listed_verified,
              CASE WHEN _neg.tail_number IS NOT NULL THEN 1 ELSE 0 END AS settled_negative
       FROM ${LEG_TABLES[source]} uf ${owner.join}
       ${settledNegativeJoin("_neg", "uf.tail_number", owner.sql)}
       WHERE ${where.sql} AND uf.departure_time IS NOT NULL AND uf.arrival_airport IS NOT NULL
         AND ${scope.sql}${live.sql}${from.sql}`
    )
    .all(
      ...owner.params,
      ...where.params,
      ...scope.params,
      ...live.params,
      ...from.params
    ) as Array<{
    airline: string;
    flight_number: string;
    departure_airport: string;
    arrival_airport: string;
    dep_date: string;
    departure_time: number;
    arrival_time: number | null;
    tail_number: string;
    last_seen: number;
    first_seen: number;
    withdrawn_at: number | null;
    aircraft_type: string | null;
    equipped: number;
    listed_verified: number;
    settled_negative: number;
  }>;
  const ran = notCancelled(db, rows);
  return rows.filter(ran).map((r) => ({
    flight_number: slotFlightKey(r.flight_number, r.airline) ?? r.flight_number,
    departure_airport: r.departure_airport,
    arrival_airport: r.arrival_airport,
    dep_date: r.dep_date,
    departure_time: r.departure_time,
    arrival_time: r.arrival_time,
    tail_number: r.tail_number,
    aircraft_type: r.aircraft_type,
    equipped: r.equipped === 1,
    verified: r.equipped === 1 && r.listed_verified === 1,
    settled_negative: r.settled_negative === 1,
    last_seen: r.last_seen,
    withdrawn: r.withdrawn_at !== null,
    ...(source === "kept" ? { first_seen: r.first_seen } : {}),
  }));
}

/** A cancelled departure is none: not one of the days a number flew a pair, nor
 * of the planes it drew there. */
function notCancelled(
  db: Database,
  rows: ReadonlyArray<{ airline: string; dep_date: string }>
): (r: {
  airline: string;
  flight_number: string;
  departure_airport: string;
  dep_date: string;
}) => boolean {
  if (rows.length === 0) return () => true;
  let [from, to] = [rows[0].dep_date, rows[0].dep_date];
  const airlines = new Set<string>();
  for (const r of rows) {
    airlines.add(r.airline);
    if (r.dep_date < from) from = r.dep_date;
    if (r.dep_date > to) to = r.dep_date;
  }
  const key = (r: { airline: string; flight_number: string; dep_date: string }, origin: string) =>
    `${slotFlightKey(r.flight_number, r.airline) ?? r.flight_number}|${origin}|${r.dep_date}`;
  const cancelled = new Set(
    getCancelledBetween(db, [...airlines], from, to).map((c) => key(c, c.departure_airport))
  );
  if (cancelled.size === 0) return () => true;
  return (r) => !cancelled.has(key(r, icaoToIata(r.departure_airport)));
}

/** The live schedule's next two days on a pair, which the log may not hold yet. */
function scheduledLegs(
  db: Database,
  airline: string,
  origin: string,
  destination: string,
  nowSec: number
): RouteFlightLeg[] {
  // A slot names the listing's type; an unlisted tail's comes from the roster,
  // as a logged leg's does.
  const typeOf = db.query(`SELECT ${tailAircraftTypeSql("?1", "?2")} AS t`);
  const rosterType = (tail: string, of: string) =>
    (typeOf.get(tail, of) as { t: string | null } | null)?.t ?? null;
  return getDepartureSlots(db, airline, {
    from: nowSec,
    to: nowSec + DEPARTURE_WINDOW_SEC,
    partners: true,
    origin,
    destination,
  }).flatMap((s) =>
    s.slot_flight
      ? [
          {
            flight_number: s.slot_flight,
            departure_airport: s.departure_airport,
            arrival_airport: s.arrival_airport,
            dep_date: departureLocalDate(s.departure_airport, s.departure_time),
            departure_time: s.departure_time,
            arrival_time: s.arrival_time ?? null,
            tail_number: s.tail_number,
            aircraft_type: s.aircraft_type ?? rosterType(s.tail_number, s.airline),
            equipped: s.equipped === 1,
            verified: s.equipped === 1 && s.verified_wifi === "Starlink",
            settled_negative: s.settled_negative === 1,
            last_seen: s.last_updated,
            withdrawn: false,
          },
        ]
      : []
  );
}

/** Marketed departures on a pair: logged, plus the live schedule. A key that is
 * no permalink of the airline (an ATC callsign such as SKW312R) is dropped. */
export function getRouteFlightLegs(
  db: Database,
  airline: string,
  origin: string,
  destination: string,
  nowSec: number
): RouteFlightLeg[] {
  const cfg = AIRLINES[airline];
  if (!cfg) return [];
  const marketed = canonicalPermalinkFor(cfg);
  return [
    ...loggedLegs(db, airline, { origin, destination }, nowSec),
    ...scheduledLegs(db, airline, origin, destination, nowSec),
  ].filter((l) => marketed.test(l.flight_number));
}

/**
 * Marketed numbers the assignment log's week and the flown record's year hold
 * on a pair, one way round, under the route cache's own history rule with each
 * local date as one sighting: a mainline number stands on one, since a daily
 * long-haul is often looked up once; a regional or charter one needs two. A
 * nonstop seen only by lookups (UA935 LHR-LAX) is on no route-cache row, so
 * past the log's week the flown record is all that holds it. Without the
 * flights nobody could book, as the route cache is read (withoutOneOffFlights).
 */
export function getFlownRouteNumbers(
  db: Database,
  airline: string,
  origin: string,
  destination: string
): string[] {
  const cfg = AIRLINES[airline];
  if (!cfg) return [];
  const scope = slotScope(airline, true);
  const arm = (table: string) =>
    `SELECT uf.airline, uf.flight_number, uf.dep_date,
            CASE WHEN uf.arrival_time > uf.departure_time
              THEN uf.arrival_time - uf.departure_time END AS block FROM ${table} uf
     WHERE uf.departure_airport = ? AND uf.arrival_airport = ?
       AND uf.departure_time IS NOT NULL AND ${scope.sql}`;
  const params = [origin, destination, ...scope.params];
  const rows = db
    .query(`${arm("flight_assignment_log")} UNION ${arm("flown_assignments")}`)
    .all(...params, ...params) as {
    airline: string;
    flight_number: string;
    dep_date: string;
    block: number | null;
  }[];
  const marketed = canonicalPermalinkFor(cfg);
  const held = new Map<string, { days: Set<string>; block: number | null }>();
  for (const r of rows) {
    const fn = slotFlightKey(r.flight_number, r.airline) ?? r.flight_number;
    if (!marketed.test(fn)) continue;
    const seen = held.get(fn) ?? { days: new Set<string>(), block: null };
    seen.days.add(r.dep_date);
    seen.block ??= r.block;
    held.set(fn, seen);
  }
  const numbers = [...held].map(([fn, h]) => {
    const days = [...h.days].map((d) => Date.parse(`${d}T00:00:00Z`) / 1000);
    return {
      flight_number: fn,
      ...h,
      first_seen_at: Math.min(...days),
      last_seen_at: Math.max(...days),
    };
  });
  return withoutOneOffFlights(db, airline, origin, destination, numbers)
    .filter((h) =>
      historyCorroborated(cfg, h.flight_number, { times: h.days.size, durationSec: h.block })
    )
    .map((h) => h.flight_number);
}

/**
 * Local dates from `fromDate` on, oldest first, on which the airline's own
 * Starlink planes flew a pair or are due to, either way round: the log's week
 * and the flown record past it. Read by the plane, not the flight number,
 * since Hawaiian's Airbuses fly under Alaska's numbers (AS810) and a reader
 * that keeps only HA numbers finds no Hawaiian flight anywhere. The updater
 * polls every listed Starlink plane and logs each schedule it reads, so a
 * route those planes fly is here; an unlisted plane's route (a 717's) need
 * not be, and its absence says nothing. Assignments taken back don't count.
 */
export function getStarlinkPairDates(
  db: Database,
  airline: string,
  origin: string,
  destination: string,
  fromDate: string,
  nowSec: number
): string[] {
  const arm = (table: string) =>
    `SELECT uf.dep_date FROM ${table} uf
     WHERE ((uf.departure_airport = ? AND uf.arrival_airport = ?)
         OR (uf.departure_airport = ? AND uf.arrival_airport = ?))
       AND uf.airline = ? AND uf.dep_date >= ? AND uf.withdrawn_at IS NULL
       AND NOT (${SUPERSEDED_FUTURE_LEG})
       AND ${tailEquippedSql("uf.tail_number", "uf.airline")}`;
  const params = [origin, destination, destination, origin, airline, fromDate, nowSec];
  const rows = db
    .query(`${arm("flight_assignment_log")} UNION ${arm("flown_assignments")} ORDER BY 1`)
    .all(...params, ...params) as { dep_date: string }[];
  return rows.map((r) => r.dep_date);
}

/** Every logged leg of the airline, on every pair: the per-leg model's input. */
export function getAllFlightLegs(db: Database, airline: string): RouteFlightLeg[] {
  return loggedLegs(db, airline, null);
}

/** The airline's legs from local date `fromDate` on that have left the log's
 * week, without what we hold of their planes: looking that up for each of some
 * 50,000 rows takes ten times as long as reading them. */
export function getPastFlightLegs(db: Database, airline: string, fromDate: string): PastLeg[] {
  if (!AIRLINES[airline]) return [];
  const scope = slotScope(airline, true);
  const rows = db
    .query(
      `SELECT uf.airline, uf.flight_number, uf.departure_airport, uf.arrival_airport, uf.dep_date,
              uf.departure_time, uf.arrival_time, uf.tail_number, uf.last_seen, uf.withdrawn_at
       FROM flown_assignments uf
       WHERE uf.departure_time IS NOT NULL AND uf.arrival_airport IS NOT NULL
         AND ${scope.sql} AND uf.dep_date >= ?`
    )
    .all(...scope.params, fromDate) as Array<
    Omit<PastLeg, "withdrawn"> & { airline: string; withdrawn_at: number | null }
  >;
  return rows.filter(notCancelled(db, rows)).map(({ airline: listed, withdrawn_at, ...leg }) => ({
    ...leg,
    flight_number: slotFlightKey(leg.flight_number, listed) ?? leg.flight_number,
    withdrawn: withdrawn_at !== null,
  }));
}

/** The coming legs the log holds with a plane since swapped off them (SUPERSEDED_FUTURE_LEG). */
export function getSupersededFutureLegs(
  db: Database,
  airline: string,
  nowSec: number
): Array<Pick<RouteFlightLeg, "tail_number" | "departure_airport" | "departure_time">> {
  return db
    .query(
      `SELECT uf.tail_number, uf.departure_airport, uf.departure_time FROM flight_assignment_log uf
       WHERE uf.airline = ? AND ${SUPERSEDED_FUTURE_LEG}`
    )
    .all(airline, nowSec) as ReturnType<typeof getSupersededFutureLegs>;
}

/**
 * A number's departures on a pair from local date `fromDate` on, newest first,
 * of one day the plane seen on it last, as outranks has it: the rows that left
 * the log's week ("past"), or those and the week's, each with when the log
 * first held it ("kept").
 */
export function getFlightLegsOn(
  db: Database,
  airline: string,
  flightNumber: string,
  origin: string,
  destination: string,
  fromDate: string,
  source: "past" | "kept"
): Array<RouteFlightLeg & { first_seen?: number }> {
  const cfg = AIRLINES[airline];
  if (!cfg) return [];
  const numbers = buildAirlineFlightNumberVariants(cfg, flightNumber);
  return loggedLegs(db, airline, { origin, destination, numbers }, null, source, fromDate)
    .filter((l) => l.flight_number === flightNumber)
    .sort((a, b) => b.dep_date.localeCompare(a.dep_date) || b.last_seen - a.last_seen);
}

/**
 * Every leg the log still keeps from local date `fromDate` on, its own week
 * and the rows past it in flown_assignments, each with when the log first
 * held it: the odds replay rebuilds from these the week the log held at a
 * past ask.
 */
export function getKeptFlightLegs(
  db: Database,
  airline: string,
  fromDate: string
): KeptFlightLeg[] {
  return loggedLegs(db, airline, null, null, "kept", fromDate) as KeptFlightLeg[];
}
