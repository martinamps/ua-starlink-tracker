/**
 * Departures the flight feed lists as cancelled.
 *
 * A cancelled leg leaves the stored schedule, and a schedule can't say why a
 * flight is missing from it: without a record, the flight's page would fall
 * back on its usual odds for a flight that isn't running. So each cancelled
 * departure keeps one row, with the time of the newest feed answer that listed
 * it as cancelled (cancelled_at) and of the newest that listed it as flying
 * since (flying_at). The newer one stands, whatever order the answers land in,
 * and a tie is a flight that flies. A departure the feed merely leaves out
 * changes neither: absence is not news.
 *
 * Two reads of the feed write here, and they don't weigh the same. A lookup of
 * the flight number (lookupFlightTailVerdict) lists the departure for every
 * plane, so where it has it only as cancelled, the flight is cancelled
 * (confirmed_at). A plane's own list (updateFlights) speaks of that plane: the
 * flight may have gone to one we don't follow. So the plane comes off, and the
 * flight is only said to be possibly cancelled until a lookup settles it. And
 * the list keeps an old cancelled entry for weeks, so one is news only where
 * nothing we hold has the flight running since that plane was last on it. A
 * lookup that has the flight without a plane we logged there leaves a row for
 * that, with no cancellation on it (cancelled_at 0).
 */

import type { Database } from "bun:sqlite";
import {
  buildAirlineFlightNumberVariants,
  detectAirline,
  isOperatorsOwnFlight,
  rowFlightNumber,
} from "../airlines/flight-number";
import { AIRLINES, type AirlineConfig, withOperatingPartners } from "../airlines/registry";
import type { Flight } from "../types";
import { icaoToIata } from "../utils/airport-tz";
import { departureLocalDate } from "./assignment-log";
import { noteAssignmentWrites } from "./flight-notice";
import { airlineIn, placeholders } from "./sql/fragments";
import { DAY_SEC, SAME_DEPARTURE_SEC } from "./sql/windows";

export const CANCELLED_DEPARTURES_DDL = `
  CREATE TABLE IF NOT EXISTS cancelled_departures (
    airline TEXT NOT NULL,
    flight_number TEXT NOT NULL,
    dep_date TEXT NOT NULL,
    departure_airport TEXT NOT NULL,
    arrival_airport TEXT NOT NULL,
    departure_time INTEGER NOT NULL,
    arrival_time INTEGER,
    cancelled_at INTEGER NOT NULL,
    confirmed_at INTEGER,
    flying_at INTEGER,
    -- How often what we say of it changed, and when last: a calendar app takes
    -- an event's new version only by a higher number (src/utils/ics.ts).
    changes INTEGER NOT NULL DEFAULT 0,
    changed_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (flight_number, dep_date, departure_airport, airline)
  );
  CREATE INDEX IF NOT EXISTS idx_cd_dep_date ON cancelled_departures(dep_date);
`;

const STANDS = "cancelled_at > COALESCE(flying_at, 0)";
const CONFIRMED = "COALESCE(confirmed_at, 0) > COALESCE(flying_at, 0)";

/** A feed answer reaches back days, and a flight this long past was read while
 * it was ahead. The log that knows of its other planes keeps a week. */
const NOTED_WITHIN_SEC = 3 * DAY_SEC;

export type ScheduledLeg = Pick<
  Flight,
  "flight_number" | "departure_airport" | "arrival_airport" | "departure_time"
> & { arrival_time: number | null };

export type CancelledDeparture = ScheduledLeg & {
  airline: string;
  dep_date: string;
  /** 1 where a lookup of the flight has it as cancelled, 0 where one plane's list alone does. */
  confirmed: number;
};

/** One departure: a flight number in all its spellings, an airport and a local date. */
interface Departure {
  airline: string;
  /** The airlines its rows can be stored under. */
  airlines: readonly string[];
  number: string;
  spellings: string[];
  origin: string;
  date: string;
  leg: ScheduledLeg;
}

export function departureOf(scope: readonly string[], leg: ScheduledLeg): Departure {
  // Alaska's and Hawaiian's planes fly under either's numbers, so a plane's
  // list and a lookup must find one departure whichever airline each reads for.
  const partners = Object.values(AIRLINES).filter((c) =>
    c.operatingPartners?.some((p) => scope.includes(p))
  );
  const airlines = withOperatingPartners([...scope, ...partners.map((c) => c.code)]);
  const configs = airlines.map((a) => AIRLINES[a]).filter((c): c is AirlineConfig => !!c);
  // A plane's own list names the operator's callsign (SKW5591).
  const cfg = detectAirline(leg.flight_number, configs) ?? configs[0];
  const airline = cfg?.code ?? scope[0];
  const number = cfg
    ? rowFlightNumber(cfg, leg.flight_number)
    : leg.flight_number.trim().toUpperCase();
  // By the digits, as a shared operator's flight is stored under its own code
  // (SKW3442) by one read of the feed and under the airline's by the other.
  const digits = number.match(/^[A-Z0-9]{2}[A-Z]?(\d{1,4})$/)?.[1];
  const sold =
    cfg && digits && !isOperatorsOwnFlight(cfg, number) ? `${cfg.iata}${digits}` : number;
  return {
    airline,
    airlines,
    number,
    spellings: [...new Set([number, ...(cfg ? buildAirlineFlightNumberVariants(cfg, sold) : [])])],
    origin: icaoToIata(leg.departure_airport),
    date: departureLocalDate(leg.departure_airport, leg.departure_time),
    leg,
  };
}

/** The span that a departure retimed across midnight still falls in. */
const aroundOf = (d: Departure): [number, number] => [
  d.leg.departure_time - SAME_DEPARTURE_SEC,
  d.leg.departure_time + SAME_DEPARTURE_SEC,
];

/** One departure under either's spelling: on one local date, or retimed across midnight. */
function sameDeparture(a: Departure, b: Departure): boolean {
  if (a.origin !== b.origin || !a.spellings.includes(b.number)) return false;
  const apart = Math.abs(a.leg.departure_time - b.leg.departure_time);
  return a.date === b.date || apart < SAME_DEPARTURE_SEC;
}

export interface LoggedPlane {
  id: number;
  tail_number: string;
  dep_date: string;
  departure_airport: string;
  departure_time: number | null;
  last_seen: number;
  withdrawn_at: number | null;
  /** When the departure really left, once a read showed it (left-departures.ts). */
  departed_at: number | null;
}

/** The planes logged on the departure, one retimed past midnight included (marksOf). */
export function loggedPlanes(db: Database, d: Departure): LoggedPlane[] {
  const a = airlineIn(d.airlines);
  return (
    db
      .query(
        `SELECT rowid AS id, tail_number, dep_date, departure_airport, departure_time, last_seen,
           withdrawn_at, departed_at
         FROM flight_assignment_log
         WHERE ${a.sql} AND flight_number IN (${placeholders(d.spellings)})
           AND (dep_date = ? OR (departure_time > ? AND departure_time < ?))`
      )
      .all(...a.params, ...d.spellings, d.date, ...aroundOf(d)) as LoggedPlane[]
  ).filter((r) => icaoToIata(r.departure_airport) === d.origin);
}

const hasGone = (planes: readonly LoggedPlane[]) => planes.some((p) => p.departed_at !== null);

/** Take planes off a departure: out of the schedule and the departures that
 * were counted as flown, and stamped in the log as a swap away is. */
export function takeOff(
  db: Database,
  d: Departure,
  planes: readonly LoggedPlane[],
  asOf: number
): void {
  const stamp = db.query(
    "UPDATE flight_assignment_log SET withdrawn_at = ? WHERE rowid = ? AND withdrawn_at IS NULL"
  );
  const uncount = db.query(
    "DELETE FROM departure_log WHERE tail_number = ? AND airport = ? AND departed_at = ?"
  );
  for (const p of planes) {
    stamp.run(asOf, p.id);
    if (p.departure_time !== null) {
      uncount.run(p.tail_number, p.departure_airport, p.departure_time);
    }
  }
  const dates = new Set([d.date, ...planes.map((p) => p.dep_date)]);
  noteAssignmentWrites(
    db,
    [...dates].map((dep_date) => ({ flight_number: d.number, dep_date }))
  );
}

/** Take the departure out of the stored schedule, for one plane or for all. A
 * row read before the flight was retimed past midnight is the same departure
 * under the date before, as it is to loggedPlanes: left standing, it answered
 * "yes" for a cancelled flight on every page. A row after the cancelled time on
 * the next date stays: it is the flight listed again, and it may still fly. */
export function clearSchedule(db: Database, d: Departure, asOf: number, tail?: string): void {
  const a = airlineIn(d.airlines);
  const rows = (
    db
      .query(
        `SELECT id, departure_airport, departure_time FROM upcoming_flights
         WHERE ${a.sql} AND flight_number IN (${placeholders(d.spellings)})
           AND departure_time BETWEEN ? AND ? AND last_updated <= ?
           ${tail ? "AND tail_number = ?" : ""}`
      )
      .all(
        ...a.params,
        ...d.spellings,
        // One local date at one airport lies inside two days either side of the leg.
        d.leg.departure_time - 2 * DAY_SEC,
        d.leg.departure_time + 2 * DAY_SEC,
        asOf,
        ...(tail ? [tail] : [])
      ) as Array<{ id: number; departure_airport: string; departure_time: number }>
  ).filter(
    (r) =>
      icaoToIata(r.departure_airport) === d.origin &&
      (departureLocalDate(r.departure_airport, r.departure_time) === d.date ||
        (r.departure_time < d.leg.departure_time &&
          d.leg.departure_time - r.departure_time < SAME_DEPARTURE_SEC))
  );
  const drop = db.query("DELETE FROM upcoming_flights WHERE id = ?");
  for (const r of rows) drop.run(r.id);
}

interface Mark {
  id: number;
  cancelled_at: number;
  confirmed_at: number | null;
  flying_at: number | null;
  changes: number;
  changed_at: number;
}

/** The marks on the departure, and on one of the number within hours of it
 * from the same airport: retimed past midnight, a flight keeps its number and
 * takes a new date. */
function marksOf(db: Database, d: Departure): Array<Mark & { dep_date: string }> {
  const a = airlineIn(d.airlines);
  return db
    .query(
      `SELECT rowid AS id, dep_date, cancelled_at, confirmed_at, flying_at, changes, changed_at
       FROM cancelled_departures
       WHERE ${a.sql} AND flight_number IN (${placeholders(d.spellings)}) AND departure_airport = ?
         AND (dep_date = ? OR (departure_time > ? AND departure_time < ?))`
    )
    .all(...a.params, ...d.spellings, d.origin, d.date, ...aroundOf(d)) as Array<
    Mark & { dep_date: string }
  >;
}

function said(m: Mark): "flying" | "possibly" | "cancelled" {
  const flying = m.flying_at ?? 0;
  if (m.cancelled_at <= flying) return "flying";
  return (m.confirmed_at ?? 0) > flying ? "cancelled" : "possibly";
}

function save(db: Database, was: Mark, read: Partial<Mark>, asOf: number): void {
  const now = { ...was, ...read };
  const changed = said(now) !== said(was);
  db.query(
    `UPDATE cancelled_departures
     SET cancelled_at = ?, confirmed_at = ?, flying_at = ?, changes = ?, changed_at = ?
     WHERE rowid = ?`
  ).run(
    now.cancelled_at,
    now.confirmed_at,
    now.flying_at,
    was.changes + (changed ? 1 : 0),
    changed ? Math.max(asOf, was.changed_at) : was.changed_at,
    was.id
  );
}

/** The departure's own mark, made where it has none: cancelled_at 0 is not cancelled. */
function markOf(db: Database, d: Departure): Mark | undefined {
  const own = () => marksOf(db, d).find((m) => m.dep_date === d.date);
  if (!own()) {
    db.query(
      `INSERT INTO cancelled_departures
         (airline, flight_number, dep_date, departure_airport, arrival_airport, departure_time,
          arrival_time, cancelled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0)`
    ).run(
      d.airline,
      d.number,
      d.date,
      d.origin,
      icaoToIata(d.leg.arrival_airport),
      d.leg.departure_time,
      d.leg.arrival_time
    );
  }
  return own();
}

function markCancelled(
  db: Database,
  d: Departure,
  planes: LoggedPlane[],
  asOf: number,
  confirmed: boolean
): void {
  const was = markOf(db, d);
  if (!was) return;
  save(
    db,
    was,
    {
      cancelled_at: Math.max(was.cancelled_at, asOf),
      ...(confirmed ? { confirmed_at: Math.max(was.confirmed_at ?? 0, asOf) } : {}),
    },
    asOf
  );
  takeOff(db, d, planes, asOf);
  clearSchedule(db, d, asOf);
}

/** A read had the departure running, or gone. */
export function markFlying(db: Database, d: Departure, asOf: number): void {
  for (const m of marksOf(db, d)) {
    save(db, m, { flying_at: Math.max(m.flying_at ?? 0, asOf) }, asOf);
  }
}

/** Something had the leg running without a plane that we had on it. That
 * plane's list may yet turn to an old cancelled entry, which this outweighs. */
export function noteRunning(
  db: Database,
  scope: readonly string[],
  leg: ScheduledLeg,
  asOf: number
): void {
  const d = departureOf(scope, leg);
  markOf(db, d);
  markFlying(db, d, asOf);
}

/**
 * A plane's own list, read now: `cancelled` are the legs it lists as cancelled,
 * `flying` those it is down to fly. The plane comes off every cancelled leg.
 * The departure is marked with it as possibly cancelled, unless something we
 * hold has it running since this plane was last on it: another plane was seen
 * there, or a read listed it as flying. The flight then went on without this
 * plane, and the old entry says nothing. Nor does one of a flight past that we
 * no longer had this plane on. Listed both ways, a departure flies.
 */
export function notePlaneCancellations(
  db: Database,
  airline: string,
  tail: string,
  cancelled: readonly ScheduledLeg[],
  flying: readonly ScheduledLeg[],
  now: number
): void {
  const of = (leg: ScheduledLeg) => departureOf([airline], leg);
  const flies = flying.filter((l) => l.flight_number).map(of);
  for (const d of flies) markFlying(db, d, now);
  for (const leg of cancelled) {
    if (!leg.flight_number || leg.departure_time < now - NOTED_WITHIN_SEC) continue;
    const d = of(leg);
    if (flies.some((f) => sameDeparture(f, d))) continue;
    const planes = loggedPlanes(db, d);
    const own = planes.filter((p) => p.tail_number === tail && p.dep_date === d.date);
    const ownSeen = Math.max(0, ...own.map((p) => p.last_seen));
    const elsewhere = planes.some(
      (p) => !own.includes(p) && p.withdrawn_at === null && p.last_seen >= ownSeen
    );
    // It left, and on no plane but this one that we know of.
    if (!elsewhere && hasGone(planes)) continue;
    const wentOn =
      elsewhere ||
      marksOf(db, d).some((m) => said(m) === "flying" && (m.flying_at ?? 0) > ownSeen) ||
      (d.leg.departure_time < now && own.every((p) => p.withdrawn_at !== null));
    if (wentOn) {
      takeOff(db, d, own, now);
      clearSchedule(db, d, now, tail);
    } else {
      markCancelled(db, d, planes, now, false);
    }
  }
}

export interface LookedUpDeparture {
  origin: string;
  destination: string;
  departure_time: number;
  arrival_time: number;
  tail_number?: string | null;
  cancelled?: true;
  /** When the leg really left; absent before. */
  departed_at?: number;
}

/**
 * A lookup of the flight number, fetched at `asOf`: a departure is cancelled
 * when every leg it returned there is, and flies when any other is. One a
 * plane was seen on after the fetch is left as it is, as is one long past or
 * one that a read showed gone.
 */
export function noteLookupCancellations(
  db: Database,
  airlines: readonly string[],
  flightNumber: string,
  returned: readonly LookedUpDeparture[],
  asOf: number
): void {
  const configs = airlines.map((a) => AIRLINES[a]).filter((c): c is AirlineConfig => !!c);
  if (!detectAirline(flightNumber, configs)) return;
  const departures = new Map<string, { d: Departure; cancelled: boolean; tails: string[] }>();
  for (const r of returned) {
    const d = departureOf(airlines, {
      flight_number: flightNumber,
      departure_airport: r.origin,
      arrival_airport: r.destination,
      departure_time: r.departure_time,
      arrival_time: r.arrival_time,
    });
    const key = `${d.origin}|${d.date}`;
    const { cancelled = true, tails = [] } = departures.get(key) ?? {};
    departures.set(key, {
      d,
      cancelled: cancelled && r.cancelled === true,
      tails: r.tail_number && !r.cancelled ? [...tails, r.tail_number] : tails,
    });
  }
  // Best effort, as every write of a lookup: a read-only database just skips.
  try {
    db.transaction(() => {
      for (const { d, cancelled, tails } of departures.values()) {
        const recent = d.leg.departure_time >= asOf - NOTED_WITHIN_SEC;
        const planes = recent ? loggedPlanes(db, d) : [];
        if (!cancelled) {
          if (planes.some((p) => !tails.includes(p.tail_number))) {
            noteRunning(db, airlines, d.leg, asOf);
          } else markFlying(db, d, asOf);
          continue;
        }
        if (!recent) continue;
        if (hasGone(planes)) continue;
        if (planes.some((p) => p.withdrawn_at === null && p.last_seen > asOf)) continue;
        markCancelled(db, d, planes, asOf, true);
      }
    })();
  } catch {}
}

const COLUMNS = `airline, flight_number, dep_date, departure_airport, arrival_airport,
  departure_time, arrival_time, (${CONFIRMED}) AS confirmed`;

/**
 * The flight's cancelled departures on a local date, in the order they would
 * have left. Empty on a database this version never booted on.
 */
export function getCancelledDepartures(
  db: Database,
  airlines: readonly string[],
  variants: readonly string[],
  depDate: string
): CancelledDeparture[] {
  if (variants.length === 0) return [];
  const a = airlineIn(airlines);
  try {
    return db
      .query(
        `SELECT ${COLUMNS} FROM cancelled_departures
         WHERE ${a.sql} AND flight_number IN (${placeholders(variants)}) AND dep_date = ? AND ${STANDS}
         ORDER BY departure_time, departure_airport`
      )
      .all(...a.params, ...variants, depDate) as CancelledDeparture[];
  } catch {
    return [];
  }
}

/**
 * How often our word on the flight's cancellation changed for that local date,
 * and when last; zeros for a flight that was never marked. Neither ever falls.
 */
export function getCancellationChanges(
  db: Database,
  airlines: readonly string[],
  variants: readonly string[],
  depDate: string
): { changes: number; changedAt: number } {
  const none = { changes: 0, changedAt: 0 };
  if (variants.length === 0) return none;
  const a = airlineIn(airlines);
  try {
    return db
      .query(
        `SELECT COALESCE(SUM(changes), 0) AS changes, COALESCE(MAX(changed_at), 0) AS changedAt
         FROM cancelled_departures
         WHERE ${a.sql} AND flight_number IN (${placeholders(variants)}) AND dep_date = ?`
      )
      .get(...a.params, ...variants, depDate) as { changes: number; changedAt: number };
  } catch {
    return none;
  }
}

/** Every cancelled departure of the airlines on the local dates `from` to `to`. */
export function getCancelledBetween(
  db: Database,
  airlines: readonly string[],
  from: string,
  to: string
): CancelledDeparture[] {
  const a = airlineIn(airlines);
  try {
    return db
      .query(
        `SELECT ${COLUMNS} FROM cancelled_departures
         WHERE dep_date BETWEEN ? AND ? AND ${a.sql} AND ${STANDS}`
      )
      .all(from, to, ...a.params) as CancelledDeparture[];
  } catch {
    return [];
  }
}
