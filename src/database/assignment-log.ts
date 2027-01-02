/**
 * Per-flight aircraft-assignment history (Starlink Watch) and same-day
 * Starlink alternatives on a route.
 *
 * upcoming_flights is rewritten per tail on every refresh, so it can say which
 * tail flies a flight now but never that the tail changed. This log keeps one
 * row per (flight, local date, leg, tail) the updater has ever seen, which is
 * what a swap is: two tails for one leg. Rows come from tails the updater
 * tracks (starlink_planes) and from the legs a check-flight FR24 lookup
 * resolved, so a swap onto an untracked tail nobody has looked up shows up as
 * the flight vanishing, not as a row — consumers must not read absence as a swap.
 * Polls also read the roster lap's tails (rosterPollLap: Alaska's mainline
 * planes we don't list, once a day since 10 Dec 2026).
 *
 * The two writers sample differently, and `looked_up` keeps which one saw a
 * row. A poll picks the tail. On a plane we list (nearly all Starlink) its
 * rows say which flights those planes flew, never which aircraft a flight
 * usually gets; on the roster lap, which polls every unlisted plane of a band
 * alike, they do. A lookup picks the flight, whatever flies it. The odds price
 * a number's types by a lookup's rows and the lap's (unbiasedSighting in
 * starlink-predictor.ts), never by a listed plane's polls. A check of the
 * airline's site that finds another plane on the flight it looked at
 * (site-swap.ts) writes that plane's row as a poll does: the flight was
 * picked for the plane checked, not for itself.
 */

import type { Database } from "bun:sqlite";
import {
  buildAirlineFlightNumberVariants,
  detectAirline,
  ensureAirlinePrefix,
  isOperatorsOwnFlight,
  normalizeAirlineFlightNumber,
  rowFlightNumber,
  slotFlightKey,
} from "../airlines/flight-number";
import { AIRLINES, type AirlineConfig } from "../airlines/registry";
import type { Flight } from "../types";
import { airportLocalDate, icaoToIata, matchesLocalDate } from "../utils/airport-tz";
import { isRegistration } from "../utils/outside-text";
import type { FlightAssignmentRow } from "./database";
import { type AssignmentWrite, noteAssignmentWrites } from "./flight-notice";
import {
  FIT_LINE_GID,
  equippedSql,
  heldBackListingSql,
  listingHeldSql,
  observedStarlinkSql,
  settledNegativeJoin,
  shopExitColumnsSql,
  shopExitEndSql,
  shopExitSql,
  shopExitTakenBackSql,
  starlinkFlag,
  tailEquippedSql,
  tailEvidence,
} from "./sql/equipped";
import { airlineIn, firstReadStampSql, placeholders, scheduleReadRow } from "./sql/fragments";
import { listedOnSql, listedSinceSql } from "./sql/listed-not-counted";
import { DAY_SEC, LEAVES_AGAIN_SEC, SAME_DEPARTURE_SEC } from "./sql/windows";

export const ASSIGNMENT_LOG_DDL = `
  CREATE TABLE IF NOT EXISTS flight_assignment_log (
    airline TEXT NOT NULL,
    flight_number TEXT NOT NULL,
    dep_date TEXT NOT NULL,
    departure_airport TEXT NOT NULL,
    arrival_airport TEXT,
    tail_number TEXT NOT NULL,
    starlink INTEGER,
    departure_time INTEGER,
    arrival_time INTEGER,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    withdrawn_at INTEGER,
    starlink_read_at INTEGER,
    starlink_shop_exit INTEGER,
    looked_up INTEGER,
    departed_at INTEGER,
    PRIMARY KEY (airline, flight_number, dep_date, departure_airport, tail_number)
  );
  CREATE INDEX IF NOT EXISTS idx_fal_dep_date ON flight_assignment_log(dep_date);
  CREATE INDEX IF NOT EXISTS idx_fal_route
    ON flight_assignment_log(departure_airport, arrival_airport);
  CREATE INDEX IF NOT EXISTS idx_fal_tail
    ON flight_assignment_log(tail_number, departure_time);
  CREATE INDEX IF NOT EXISTS idx_fal_dep_time
    ON flight_assignment_log(departure_airport, departure_time);
  CREATE TABLE IF NOT EXISTS flown_assignments (
    airline TEXT NOT NULL,
    flight_number TEXT NOT NULL,
    dep_date TEXT NOT NULL,
    departure_airport TEXT NOT NULL,
    arrival_airport TEXT,
    tail_number TEXT NOT NULL,
    starlink INTEGER,
    departure_time INTEGER,
    arrival_time INTEGER,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    withdrawn_at INTEGER,
    starlink_read_at INTEGER,
    starlink_shop_exit INTEGER,
    looked_up INTEGER,
    departed_at INTEGER,
    PRIMARY KEY (airline, flight_number, dep_date, departure_airport, tail_number)
  );
  CREATE INDEX IF NOT EXISTS idx_fa_dep_date ON flown_assignments(dep_date);
  CREATE INDEX IF NOT EXISTS idx_fa_route
    ON flown_assignments(departure_airport, arrival_airport);
  CREATE TABLE IF NOT EXISTS unread_aircraft_log (
    airline TEXT NOT NULL,
    flight_number TEXT NOT NULL,
    dep_date TEXT NOT NULL,
    departure_airport TEXT NOT NULL,
    seen_at INTEGER NOT NULL,
    cleared_at INTEGER,
    PRIMARY KEY (airline, flight_number, dep_date, departure_airport)
  );
`;

/** Kept past departure so a feed refreshed the day after still shows the swap. */
export const ASSIGNMENT_LOG_RETENTION_DAYS = 7;

/**
 * How long a past flight's rows are kept in flown_assignments, and so how far
 * back a Watch feed still answers. A feed can be subscribed 330 days ahead and
 * calendar apps poll it long after the flight (two months later in the traced
 * week), so a year lets the event stay true for as long as a calendar shows it
 * in a year view, while the table and the set of answerable URLs stay bounded.
 * The route and airport readers scan flight_assignment_log whole, which is why
 * the long tail lives in its own table instead of a longer retention there.
 */
export const FLOWN_RETENTION_DAYS = 365;

const LOG_COLUMNS =
  "airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number, starlink, departure_time, arrival_time, first_seen, last_seen";

/**
 * When a row's Starlink flag was read from our tables. A row written before
 * the column existed has none, and its flag was rewritten on every sighting,
 * so it was read at last_seen.
 */
const FLAG_READ_AT = "COALESCE(starlink_read_at, last_seen)";

/**
 * Newest log row first: last seen, then first seen, as the rival tests and
 * newestOnDeparture rank a departure's rows. Rows one pass logs share both
 * stamps (every leg of the flight, a swap's two tails), so the key ends in the
 * primary key: without it their order is whichever index SQLite walks, and the
 * lead leg or the plane a tie names could change with the query plan. Reads
 * that name a flight already walked the key; the whole-day reads walked the
 * date index and so returned ties in logging order, which could disagree with
 * the flight check's own read of the same departure.
 */
const newestLogRowFirst = (alias: string) =>
  `${alias}.last_seen DESC, ${alias}.first_seen DESC, ${alias}.airline, ${alias}.flight_number, ${alias}.dep_date, ${alias}.departure_airport, ${alias}.tail_number`;

export interface AssignmentLogRow {
  airline: string;
  flight_number: string;
  dep_date: string;
  departure_airport: string;
  arrival_airport: string | null;
  tail_number: string;
  starlink: number | null;
  departure_time: number | null;
  arrival_time: number | null;
  first_seen: number;
  last_seen: number;
  /** When a lookup last returned the departure without this tail; absent on
   * a database that predates the column. */
  withdrawn_at?: number | null;
  /** When the departure really left, once a read of the feed showed it gone
   * (noteLeftDepartures). */
  departed_at?: number | null;
  /** When `starlink` was read from our tables; read it through flagReadAt. */
  starlink_read_at?: number | null;
  /**
   * The flag was 1 on a shop-exit count (sql/equipped.ts, evidence 7) that
   * has since been taken back: the history readers then hold `starlink` null,
   * since we never knew what the flight had, and say so. Absent otherwise.
   */
  starlink_taken_back?: true;
  /** `starlink` is 1 for a plane no reading of ours has settled on Starlink to
   * this day: it was listed, and a reader is told "probably". */
  starlink_unverified?: true;
  /** `starlink` is 1 for a plane our list alone counts, at an airline whose yes
   * says so (withListedOnly): a reader is told "likely". */
  starlink_listed?: true;
  /** The day that count ended, at the fit line's own calendar (YYYY-MM-DD). */
  starlink_taken_back_on?: string;
}

/** When the row's Starlink flag was read (FLAG_READ_AT's twin). */
export function flagReadAt(row: Pick<AssignmentLogRow, "starlink_read_at" | "last_seen">): number {
  return row.starlink_read_at ?? row.last_seen;
}

function utcDate(unixSec: number): string {
  return new Date(unixSec * 1000).toISOString().slice(0, 10);
}

/** The traveler's printed date: departure-airport local, UTC when unmapped. */
export function departureLocalDate(departureAirport: string, departureTime: number): string {
  return airportLocalDate(icaoToIata(departureAirport), departureTime) ?? utcDate(departureTime);
}

/**
 * 1/0/null from the one evidence ranking (sql/equipped.ts). A registration can
 * be listed under two airlines; the logging airline's listing wins, and a
 * partner leg (AS832 on a Hawaiian tail) falls back to the tail's own.
 */
export function tailStarlinkFlag(db: Database, tailNumber: string, airline: string): number | null {
  return tailStarlinkReading(db, tailNumber, airline).flag;
}

/**
 * tailStarlinkFlag, and whether a 1 rests on a shop-exit count alone: a
 * count that ends by itself in five days, which the assignment log stores
 * beside the flag so a flight flown under it can be told so if it is taken
 * back.
 */
export function tailStarlinkReading(
  db: Database,
  tailNumber: string,
  airline: string
): { flag: number | null; shopExit: boolean } {
  const listed = db
    .query(
      `SELECT verified_wifi, ${listingHeldSql("starlink_planes")} AS in_mod,
              ${shopExitSql("starlink_planes")} AS shop_exit,
              sheet_gid IS '${FIT_LINE_GID}' AS fit_line
       FROM starlink_planes WHERE TailNumber = ?
       ORDER BY airline = ? DESC, id LIMIT 1`
    )
    .get(tailNumber, airline) as {
    verified_wifi: string | null;
    in_mod: number;
    shop_exit: number;
    fit_line: number;
  } | null;
  const fleet = db
    .query("SELECT starlink_status FROM united_fleet WHERE tail_number = ?")
    .get(tailNumber) as { starlink_status: string | null } | null;
  const evidence = tailEvidence({
    listed: listed && { verified_wifi: listed.verified_wifi, fitLine: listed.fit_line === 1 },
    fleet,
    inMod: listed?.in_mod === 1,
    shopExit: listed?.shop_exit === 1,
  });
  return { flag: starlinkFlag(evidence), shopExit: evidence === "shop_exit" };
}

// A cached lookup is replayed for an hour, so a sighting can arrive after a
// newer one: it then moves nothing the newer one set.
const NEWER = "excluded.last_seen >= last_seen";

// The flag is what our tables say when the row is written, and a lookup still
// answers for a day after the date. Read after the departure it reports, the
// flag describes the plane then, not on the flight: a plane listed the day
// after would turn the flight into one that "had Starlink". So the flag a row
// took before departure is kept, and a row first written after it says when.
const READ_BEFORE_DEPARTURE = "excluded.starlink_read_at <= excluded.departure_time";

/** Who wrote a sighting: the flight updater reading a tail it follows, a
 * lookup of the flight number, or a check of the airline's site that found
 * another aircraft on the flight it looked at (site-swap.ts). */
export type AssignmentSource = "poll" | "lookup" | "check";

/**
 * Upsert one row per scheduled leg; first_seen survives, last_seen moves
 * forward only. `now` is when the sighting was made: for a lookup, when it
 * was fetched. A sighting older than the row's withdrawal leaves it withdrawn.
 * `flagReadAt` is when this call runs, where that is later than `now` (a
 * cached lookup replayed): the Starlink flag is read from the tables as they
 * are at the call, whenever the sighting was made. `source` is the writer:
 * once a lookup has returned a row it stays looked up, whoever sees it next;
 * a row written before the column has none (read through LOOKED_UP_SQL).
 */
export function logFlightAssignments(
  db: Database,
  airline: string,
  tailNumber: string,
  flights: Pick<
    Flight,
    "flight_number" | "departure_airport" | "arrival_airport" | "departure_time" | "arrival_time"
  >[],
  now: number,
  flagReadAt = now,
  source: AssignmentSource = "poll"
): void {
  if (flights.length === 0 || !isRegistration(tailNumber)) return;
  const cfg = AIRLINES[airline];
  const reading = tailStarlinkReading(db, tailNumber, airline);
  const starlink = reading.flag;
  const shopExit = reading.shopExit ? 1 : null;
  const upsert = db.query(`
    INSERT INTO flight_assignment_log
      (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
       starlink, departure_time, arrival_time, first_seen, last_seen, starlink_read_at,
       starlink_shop_exit, looked_up)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (airline, flight_number, dep_date, departure_airport, tail_number) DO UPDATE SET
      looked_up = CASE WHEN excluded.looked_up = 1 THEN 1 ELSE looked_up END,
      arrival_airport = CASE WHEN ${NEWER} THEN excluded.arrival_airport ELSE arrival_airport END,
      starlink = CASE WHEN ${READ_BEFORE_DEPARTURE} THEN excluded.starlink ELSE starlink END,
      starlink_shop_exit = CASE WHEN ${READ_BEFORE_DEPARTURE}
        THEN excluded.starlink_shop_exit ELSE starlink_shop_exit END,
      starlink_read_at = CASE WHEN ${READ_BEFORE_DEPARTURE}
        THEN excluded.starlink_read_at ELSE ${FLAG_READ_AT} END,
      departure_time = CASE WHEN ${NEWER} THEN excluded.departure_time ELSE departure_time END,
      arrival_time = CASE WHEN ${NEWER} THEN excluded.arrival_time ELSE arrival_time END,
      last_seen = MAX(last_seen, excluded.last_seen),
      withdrawn_at = CASE WHEN withdrawn_at > excluded.last_seen THEN withdrawn_at END
  `);
  const written: AssignmentWrite[] = [];
  for (const f of flights) {
    if (!f.flight_number || !f.departure_airport) continue;
    const flightNumber = cfg
      ? rowFlightNumber(cfg, f.flight_number)
      : f.flight_number.trim().toUpperCase();
    const depDate = departureLocalDate(f.departure_airport, f.departure_time);
    written.push({ flight_number: flightNumber, dep_date: depDate });
    upsert.run(
      airline,
      flightNumber,
      depDate,
      f.departure_airport,
      f.arrival_airport || null,
      tailNumber,
      starlink,
      f.departure_time,
      f.arrival_time,
      now,
      now,
      Math.max(now, flagReadAt),
      shopExit,
      source === "lookup" ? 1 : 0
    );
  }
  // Swaps and first assignments are decided here, where they are stored.
  noteAssignmentWrites(db, written);
}

export interface ResolvedLeg {
  tail_number: string;
  origin: string;
  destination: string;
  departure_time: number;
  arrival_time: number;
}

/**
 * The legs a request-path FR24 lookup answered with, so DB-only readers (the
 * Watch feed) can serve the same tail without their own FR24 call.
 * Best-effort: readonly DBs (tests, MCP snapshot) just skip.
 */
export function logResolvedAssignments(
  db: Database,
  airlines: readonly string[],
  flightNumber: string,
  legs: readonly ResolvedLeg[],
  now: number,
  flagReadAt = now
): void {
  const cfg = detectAirline(
    flightNumber,
    airlines.map((a) => AIRLINES[a]).filter((c): c is AirlineConfig => !!c)
  );
  if (!cfg) return;
  const byTail = new Map<string, ResolvedLeg[]>();
  for (const l of legs) byTail.set(l.tail_number, [...(byTail.get(l.tail_number) ?? []), l]);
  try {
    for (const [tail, tailLegs] of byTail) {
      logFlightAssignments(
        db,
        cfg.code,
        tail,
        tailLegs.map((l) => ({
          flight_number: flightNumber,
          departure_airport: l.origin,
          arrival_airport: l.destination,
          departure_time: l.departure_time,
          arrival_time: l.arrival_time,
        })),
        now,
        flagReadAt,
        "lookup"
      );
    }
  } catch {}
}

/**
 * The tail's own schedule no longer holds its legs still ahead that the log
 * last saw at or before `seenBy` (dropUnconfirmedSchedule): stamped as a
 * lookup's withdrawal is, so no route board or stored answer reads them, and
 * the tail seen there again clears the stamp.
 */
export function withdrawTailLegsAhead(
  db: Database,
  tail: string,
  seenBy: number,
  now: number
): void {
  db.query(
    `UPDATE flight_assignment_log SET withdrawn_at = ?
     WHERE tail_number = ? AND departure_time > ? AND last_seen <= ? AND withdrawn_at IS NULL`
  ).run(now, tail, now, seenBy);
}

type ScheduledLeg = Pick<
  Flight,
  "departure_airport" | "arrival_airport" | "departure_time" | "arrival_time"
>;

type NumberedLeg = ScheduledLeg & Pick<Flight, "flight_number">;

/** No scheduled leg is longer: how far back one still in the air can have left. */
const LONGEST_LEG_SEC = 20 * 3600;

/**
 * A read of the tail's schedule that puts it somewhere else than on a leg the
 * log holds: the plane was taken off it, and the row is stamped as a lookup's
 * withdrawal is. When the flight goes to a plane we don't follow no newer row
 * replaces this one, so once the departure time passed the old plane was told
 * as having flown it (UA793, 22 Dec 2026: N37532 was read on other flights 22
 * minutes after the departure time).
 *
 * A leg merely missing from the read is left alone, since the source also
 * gives short answers. `listed` is every leg the read has ahead; `standing`
 * the legs stored from it. A leg goes only where the plane can't have flown both: it
 * overlaps a standing leg, or, with the missing legs put back in the day, the
 * standing leg next to it leaves from, or lands at, another airport.
 *
 * A leg due to have landed is judged only by a read that also names the legs
 * the plane flew (`landed`), which may be this one. It goes only where it
 * overlaps a leg of that read and the two don't run on from each other, which
 * would make the overlap a delay: UA5771 and UA5333 left Denver 21 minutes
 * apart, and N632SY's page listed both.
 * Seen on the leg again, the tail's stamp clears. Returns the flights changed.
 */
export function withdrawReplacedLegs(
  db: Database,
  tail: string,
  listed: readonly NumberedLeg[],
  standing: readonly ScheduledLeg[],
  now: number,
  landed?: readonly NumberedLeg[]
): AssignmentWrite[] {
  const departure = (l: ScheduledLeg) => `${icaoToIata(l.departure_airport)}|${l.departure_time}`;
  // Two flights often leave an airport at the same minute, and a plane moved
  // from one to the other flies only the second, so the minute alone is not the
  // leg. Its number is, wherever it came down, and so is its arrival, since one
  // leg can be read under two numbers.
  const named = (l: NumberedLeg) => `${departure(l)}|${slotFlightKey(l.flight_number)}`;
  const bound = (l: ScheduledLeg) => `${departure(l)}|${icaoToIata(l.arrival_airport)}`;
  const read = new Set(listed.flatMap((l) => [named(l), bound(l)]));
  const flew = new Set(landed?.map(named));
  const missing = (
    db
      .query(
        `SELECT rowid AS id, flight_number, dep_date, departure_airport, arrival_airport,
                departure_time, arrival_time
         FROM flight_assignment_log
         WHERE tail_number = ? AND departure_time > ? AND arrival_time > departure_time
           AND arrival_airport IS NOT NULL AND last_seen < ? AND withdrawn_at IS NULL`
      )
      .all(tail, now - LONGEST_LEG_SEC, now) as Array<
      ScheduledLeg & AssignmentWrite & { id: number }
    >
  ).filter((l) => !read.has(named(l)) && !read.has(bound(l)) && !flew.has(named(l)));
  if (missing.length === 0) return [];
  const isStanding = new Set(standing);
  const overlaps = (a: ScheduledLeg, b: ScheduledLeg) =>
    a.departure_time < b.arrival_time && b.departure_time < a.arrival_time;
  const connects = (from: ScheduledLeg | undefined, to: ScheduledLeg | undefined) =>
    !from || !to || icaoToIata(from.arrival_airport) === icaoToIata(to.departure_airport);
  const isOver = (l: ScheduledLeg) => l.arrival_time <= now;
  const runsOn = (a: ScheduledLeg, b: ScheduledLeg) =>
    a.departure_time <= b.departure_time ? connects(a, b) : connects(b, a);
  // By route, since a retimed flight has another departure time.
  const flown = (l: ScheduledLeg) =>
    landed?.some(
      (f) =>
        icaoToIata(f.departure_airport) === icaoToIata(l.departure_airport) &&
        icaoToIata(f.arrival_airport) === icaoToIata(l.arrival_airport) &&
        Math.abs(f.departure_time - l.departure_time) < SAME_DEPARTURE_SEC
    );
  const replacedAfter = missing.filter(
    (l) =>
      isOver(l) &&
      landed &&
      !flown(l) &&
      [...standing, ...landed].some((s) => overlaps(l, s) && !runsOn(l, s))
  );
  const ahead = missing.filter((l) => !isOver(l));
  let kept = ahead.filter((l) => !standing.some((s) => overlaps(l, s)));
  // One leg gone can leave the one before it with nowhere to land.
  for (let before = -1; before !== kept.length; ) {
    before = kept.length;
    const day = [...standing, ...kept].sort((a, b) => a.departure_time - b.departure_time);
    const next = (i: number) => (isStanding.has(day[i]) ? day[i] : undefined);
    kept = kept.filter((l) => {
      const i = day.indexOf(l);
      return connects(next(i - 1), l) && connects(l, next(i + 1));
    });
  }
  const replaced = [...replacedAfter, ...ahead.filter((l) => !kept.includes(l))];
  const stamp = db.query("UPDATE flight_assignment_log SET withdrawn_at = ? WHERE rowid = ?");
  for (const l of replaced) stamp.run(now, l.id);
  return replaced;
}

/** A departure a lookup returned, with the aircraft it named there, if any. */
export interface ReturnedDeparture {
  /** "" when the lookup's origin was not shaped like an airport. */
  origin: string;
  departure_time: number;
  tail_number: string | null;
}

/**
 * A lookup that returns a departure without a tail we logged on it is newer
 * knowledge than the logged sighting: the aircraft was swapped away, or the
 * lookup no longer vouches for it. The row is stamped, not deleted, since the
 * Watch feed's swap history reads it; getListedSightings skips a stamped row,
 * and seeing the tail on the departure again clears the stamp. A departure the
 * lookup did not return at all withdraws nothing: absence is not a swap. One
 * retimed past midnight is returned, under its next date: there too, another
 * tail on it takes this one off.
 * `now` is when the lookup was fetched, so a cached one replayed later
 * withdraws no sighting made after it.
 */
export function withdrawUnreturnedSightings(
  db: Database,
  airlines: readonly string[],
  flightNumber: string,
  returned: readonly ReturnedDeparture[],
  now: number
): void {
  const cfg = detectAirline(
    flightNumber,
    airlines.map((a) => AIRLINES[a]).filter((c): c is AirlineConfig => !!c)
  );
  if (!cfg || returned.length === 0) return;
  const variants = buildAirlineFlightNumberVariants(cfg, flightNumber);
  // The lookup and the log may spell an airport two ways (KSEA, SEA).
  const departureKey = (origin: string, depDate: string) => `${icaoToIata(origin)}|${depDate}`;
  // A returned departure, by airport and local date, or by its time alone
  // where the lookup's origin could not be read, with the tails named on it.
  const placed = new Map<string, Set<string>>();
  const unplaced = new Map<number, Set<string>>();
  const tailsAt = <K>(map: Map<K, Set<string>>, key: K) => {
    const tails = map.get(key) ?? new Set<string>();
    map.set(key, tails);
    return tails;
  };
  for (const r of returned) {
    const tails = r.origin
      ? tailsAt(placed, departureKey(r.origin, departureLocalDate(r.origin, r.departure_time)))
      : tailsAt(unplaced, r.departure_time);
    if (r.tail_number) tails.add(r.tail_number);
  }
  type Logged = {
    id: number;
    departure_airport: string;
    dep_date: string;
    departure_time: number | null;
    tail_number: string;
    departed_at: number | null;
  };
  const wentPastMidnight = (row: Logged): boolean => {
    const { departure_time: was, departed_at } = row;
    const origin = icaoToIata(row.departure_airport);
    if (was === null || departed_at || placed.has(departureKey(origin, row.dep_date))) return false;
    const later = returned.filter(
      (r) =>
        icaoToIata(r.origin) === origin &&
        r.departure_time > was &&
        r.departure_time - was < SAME_DEPARTURE_SEC
    );
    return (
      later.length > 0 && later.every((r) => r.tail_number && r.tail_number !== row.tail_number)
    );
  };
  const a = airlineIn(airlines);
  try {
    const rows = db
      .query(
        `SELECT rowid AS id, departure_airport, dep_date, departure_time, tail_number, departed_at
         FROM flight_assignment_log
         WHERE ${a.sql} AND flight_number IN (${placeholders(variants)})
           AND last_seen <= ? AND withdrawn_at IS NULL`
      )
      .all(...a.params, ...variants, now) as Logged[];
    const stamp = db.query("UPDATE flight_assignment_log SET withdrawn_at = ? WHERE rowid = ?");
    for (const row of rows) {
      const returnedAt = [
        placed.get(departureKey(row.departure_airport, row.dep_date)),
        row.departure_time === null ? undefined : unplaced.get(row.departure_time),
      ];
      if (
        returnedAt.some((tails) => tails && !tails.has(row.tail_number)) ||
        wentPastMidnight(row)
      ) {
        stamp.run(now, row.id);
      }
    }
  } catch {}
}

/** A departure a lookup returned, and whether it named an aircraft there we could not read. */
export interface DepartureReading {
  /** "" when the lookup's origin was not shaped like an airport. */
  origin: string;
  departure_time: number;
  unread: boolean;
}

/**
 * A lookup that names an aircraft we can't read logs no tail, so an answer
 * made from stored data alone would not know the flight has an aircraft we
 * know nothing about. Each such departure is marked here instead. A later
 * lookup that returns the departure with nothing unread on it clears the
 * mark; one that does not return it leaves it, as absence is not news. A mark
 * with no airport can't be matched to a departure, so any later lookup that
 * returns a departure clears it and sets it again if it still stands.
 *
 * `now` is when the lookup was fetched, and a row keeps both times: seen_at,
 * the newest lookup that named an unread aircraft there (0 for none), and
 * cleared_at, the newest that returned the departure without one. The mark
 * stands while seen_at is not older than cleared_at, so an older lookup
 * replayed from the cache after a newer one cleared it changes nothing. A
 * tie keeps the mark: it can only take an answer away.
 */
export function noteUnreadAircraft(
  db: Database,
  airlines: readonly string[],
  flightNumber: string,
  returned: readonly DepartureReading[],
  now: number
): void {
  const cfg = detectAirline(
    flightNumber,
    airlines.map((a) => AIRLINES[a]).filter((c): c is AirlineConfig => !!c)
  );
  if (!cfg || returned.length === 0) return;
  const variants = buildAirlineFlightNumberVariants(cfg, flightNumber);
  const departures = new Map<string, { origin: string; date: string; unread: boolean }>();
  for (const r of returned) {
    const origin = icaoToIata(r.origin);
    const date = departureLocalDate(origin, r.departure_time);
    const key = `${origin}|${date}`;
    const unread = r.unread || (departures.get(key)?.unread ?? false);
    departures.set(key, { origin, date, unread });
  }
  const a = airlineIn(airlines);
  const flight = `${a.sql} AND flight_number IN (${placeholders(variants)})`;
  const stored = ensureAirlinePrefix(cfg, flightNumber);
  try {
    db.transaction(() => {
      db.query(
        `UPDATE unread_aircraft_log SET cleared_at = MAX(COALESCE(cleared_at, 0), ?)
         WHERE ${flight} AND departure_airport = ''`
      ).run(now, ...a.params, ...variants);
      for (const d of departures.values()) {
        if (d.unread) {
          db.query(
            `INSERT INTO unread_aircraft_log (airline, flight_number, dep_date, departure_airport, seen_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (airline, flight_number, dep_date, departure_airport) DO UPDATE SET
               seen_at = MAX(seen_at, excluded.seen_at)`
          ).run(cfg.code, stored, d.date, d.origin, now);
        } else {
          const cleared = db
            .query(
              `UPDATE unread_aircraft_log SET cleared_at = MAX(COALESCE(cleared_at, 0), ?)
               WHERE ${flight} AND dep_date = ? AND departure_airport = ?`
            )
            .run(now, ...a.params, ...variants, d.date, d.origin);
          // No row yet: one is kept all the same, so a lookup fetched before
          // this one that lands after it finds the departure already cleared.
          if (cleared.changes === 0) {
            db.query(
              `INSERT OR IGNORE INTO unread_aircraft_log
                 (airline, flight_number, dep_date, departure_airport, seen_at, cleared_at)
               VALUES (?, ?, ?, ?, 0, ?)`
            ).run(cfg.code, stored, d.date, d.origin, now);
          }
        }
      }
    })();
  } catch {}
}

/**
 * Did the newest lookup to return one of the flight's departures on that
 * local date name an aircraft there we could not read. False on a database
 * this version never booted on (a read-only copy), which lacks the table or
 * its cleared_at column. `orLater` asks about that date and every later one,
 * for an answer about the number with no date.
 */
export function hasUnreadAircraft(
  db: Database,
  airlines: readonly string[],
  variants: readonly string[],
  depDate: string,
  orLater = false
): boolean {
  if (variants.length === 0) return false;
  const a = airlineIn(airlines);
  try {
    return !!db
      .query(
        `SELECT 1 FROM unread_aircraft_log
         WHERE ${a.sql} AND flight_number IN (${placeholders(variants)})
           AND dep_date ${orLater ? ">=" : "="} ?
           AND seen_at > 0 AND seen_at >= COALESCE(cleared_at, 0) LIMIT 1`
      )
      .get(...a.params, ...variants, depDate);
  } catch {
    return false;
  }
}

/**
 * Did any lookup, of whichever date, return one of the flight's departures on
 * that local date. Every departure returned has its row here, marked or
 * cleared (noteUnreadAircraft), with or without an aircraft.
 */
export function wasDepartureReturned(
  db: Database,
  airlines: readonly string[],
  variants: readonly string[],
  depDate: string
): boolean {
  if (variants.length === 0) return false;
  const a = airlineIn(airlines);
  try {
    return !!db
      .query(
        `SELECT 1 FROM unread_aircraft_log
         WHERE ${a.sql} AND flight_number IN (${placeholders(variants)}) AND dep_date = ? LIMIT 1`
      )
      .get(...a.params, ...variants, depDate);
  } catch {
    return false;
  }
}

/** Rows leaving the log move to flown_assignments, which trims at a year. */
export function pruneAssignmentLog(db: Database, now: number): void {
  const cutoff = utcDate(now - ASSIGNMENT_LOG_RETENTION_DAYS * DAY_SEC);
  db.transaction(() => {
    // The withdrawal goes with the row: a past flight's answer must still
    // know that a later lookup no longer showed this aircraft on it.
    db.query(
      `INSERT OR REPLACE INTO flown_assignments
         (${LOG_COLUMNS}, withdrawn_at, starlink_read_at, starlink_shop_exit, looked_up, departed_at)
       SELECT ${LOG_COLUMNS}, withdrawn_at, ${FLAG_READ_AT}, starlink_shop_exit, looked_up, departed_at
       FROM flight_assignment_log
       WHERE dep_date < ? AND dep_date >= ?`
    ).run(cutoff, utcDate(now - FLOWN_RETENTION_DAYS * DAY_SEC));
    db.query("DELETE FROM flight_assignment_log WHERE dep_date < ?").run(cutoff);
    db.query("DELETE FROM unread_aircraft_log WHERE dep_date < ?").run(cutoff);
    // A cancelled flight's calendar is polled as long as a flown one's, and
    // only this row keeps it from reading as flown.
    for (const table of ["flown_assignments", "cancelled_departures"]) {
      db.query(`DELETE FROM ${table} WHERE dep_date < ?`).run(
        utcDate(now - FLOWN_RETENTION_DAYS * DAY_SEC)
      );
    }
  })();
}

// Rows logged before the write refused them can hold a lookup's raw text,
// and every reader of these rows prints the tail.
const printable = (r: { tail_number: string }) => isRegistration(r.tail_number);

/** Every tail seen assigned to the flight on its local date, oldest first. */
export function getAssignmentHistory(
  db: Database,
  airlines: readonly string[],
  variants: readonly string[],
  depDate: string
): AssignmentLogRow[] {
  if (variants.length === 0) return [];
  const a = airlineIn(airlines);
  return historyRows(
    db
      .query(
        `SELECT *, ${TAKEN_BACK_COLUMN}, ${UNVERIFIED_COLUMN} FROM flight_assignment_log l
       WHERE ${a.sql} AND flight_number IN (${placeholders(variants)}) AND dep_date = ?
       ORDER BY first_seen ASC, tail_number ASC`
      )
      .all(...a.params, ...variants, depDate) as StoredHistoryRow[]
  );
}

/**
 * A row whose flag rested on a shop-exit count reads as taken back when that
 * count was (shopExitTakenBackSql, the uncounted list's own test) and the
 * flag was read while it stood. A count our reads met before its end is not
 * taken back, whatever the plane reads later; one taken back stays so, since
 * it is the flight's day the flag spoke for. The stored flag is untouched.
 * The column carries the end and the station, to date it at the station.
 */
const FLAG_READ = "COALESCE(l.starlink_read_at, l.last_seen)";
const TAKEN_BACK_COLUMN = `CASE WHEN l.starlink_shop_exit = 1 AND l.starlink = 1 THEN (
         SELECT ${shopExitEndSql("_tb")} || ' ' || _tb.shop_exit_station
         FROM united_fleet _tb
         WHERE _tb.tail_number = l.tail_number AND _tb.airline = 'UA'
           AND ${shopExitTakenBackSql("_tb")}
           AND ${FLAG_READ} >= _tb.shop_exit_seen_at AND ${FLAG_READ} < ${shopExitEndSql("_tb")}
         LIMIT 1) END AS taken_back`;
/** Read as the planes stand now: a check since then turns the "probably" into a yes. */
const UNVERIFIED_COLUMN = `(l.starlink = 1 AND l.airline = 'UA'
         AND NOT ${observedStarlinkSql("l.tail_number", "l.airline")}) AS unverified`;

type StoredHistoryRow = AssignmentLogRow & {
  starlink_shop_exit?: number | null;
  taken_back: string | null;
  unverified: number | null;
};

function historyRows(rows: StoredHistoryRow[]): AssignmentLogRow[] {
  return rows.filter(printable).map(({ starlink_shop_exit: _, taken_back, unverified, ...r }) => {
    if (!taken_back) return unverified ? { ...r, starlink_unverified: true as const } : r;
    const [end, station] = taken_back.split(" ");
    const at = Number(end);
    return {
      ...r,
      starlink: null,
      starlink_taken_back: true,
      starlink_taken_back_on: airportLocalDate(station ?? "", at) ?? utcDate(at),
    };
  });
}

/** The aircraft last logged on one departure of a flight. */
export interface LoggedAircraft {
  dep_date: string;
  departure_airport: string;
  arrival_airport: string | null;
  tail_number: string;
  /** From the fleet list, then the tail's listing; null for a tail in neither. */
  aircraft_type: string | null;
  equipped: boolean;
}

/**
 * The newest tail logged for each departure of the flight (one local date, or
 * every date the log still holds), with its type from our own fleet list. A
 * swap leaves two tails on a departure; only the later sighting is current.
 */
export function getLoggedAircraft(
  db: Database,
  airlines: readonly string[],
  variants: readonly string[],
  depDate?: string
): LoggedAircraft[] {
  if (variants.length === 0) return [];
  const a = airlineIn(airlines, "l.airline");
  const scope = airlineIn(airlines, "_t.airline");
  const listed = airlineIn(airlines, "_l.airline");
  const rows = db
    .query(
      `SELECT l.dep_date, l.departure_airport, l.arrival_airport, l.tail_number,
              COALESCE(
                (SELECT _t.aircraft_type FROM united_fleet _t
                 WHERE _t.tail_number = l.tail_number AND ${scope.sql} LIMIT 1),
                (SELECT _l.Aircraft FROM starlink_planes _l
                 WHERE _l.TailNumber = l.tail_number AND ${listed.sql} ORDER BY _l.id LIMIT 1)
              ) AS aircraft_type,
              CASE WHEN ${tailEquippedSql("l.tail_number")} THEN 1 ELSE 0 END AS equipped
       FROM flight_assignment_log l
       WHERE ${a.sql} AND l.flight_number IN (${placeholders(variants)})
         ${depDate ? "AND l.dep_date = ?" : ""}
       ORDER BY l.dep_date ASC, ${newestLogRowFirst("l")}`
    )
    .all(
      ...scope.params,
      ...listed.params,
      ...a.params,
      ...variants,
      ...(depDate ? [depDate] : [])
    ) as Array<Omit<LoggedAircraft, "equipped"> & { equipped: number }>;
  const seen = new Set<string>();
  return rows.flatMap((r) => {
    if (!printable(r)) return [];
    const key = `${r.dep_date}|${r.departure_airport}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ ...r, equipped: r.equipped === 1 }];
  });
}

/** A departure's newest aircraft, and whether a lookup of the flight saw it. */
export interface SightedAircraft extends LoggedAircraft {
  /**
   * A lookup of the flight returned the departure, whichever tail it named:
   * the flight was picked, not the plane. False where only our polls put an
   * aircraft on it, of a plane we list or one the roster lap polls.
   */
  looked_up: boolean;
  departure_time: number | null;
  /** The newest row's Starlink flag, as read when it was logged. */
  starlink: number | null;
  /** Whose plane: an operating partner's flies the airline's numbers too. */
  airline: string;
}

/**
 * Whether a lookup returned the row. A row written before the column has
 * none: one on any tail we don't list can only be a lookup's, since polls then
 * read only listed tails (the roster lap's polls of unlisted ones came later,
 * and write the column). One on a listed tail may be either, and reads as a
 * poll; the odds count a Starlink plane's departure whoever saw it, so the
 * guess moves nothing there.
 */
const LOOKED_UP_SQL = (alias: string) => `CASE WHEN ${alias}.looked_up IS NOT NULL
         THEN ${alias}.looked_up
         WHEN EXISTS (SELECT 1 FROM starlink_planes _p WHERE _p.TailNumber = ${alias}.tail_number)
         THEN 0 ELSE 1 END`;

/**
 * The newest aircraft on each departure of the flight on local dates from
 * `fromDate` on, from the log and the flown record together, newest date
 * first: getLoggedAircraft's ranking over a longer span. A departure counts
 * as looked up when any row on it came from a lookup, since the lookup chose
 * the departure; its aircraft is still the newest tail seen on it. A tail
 * taken off the departure (withdrawn_at) flew none of it and is left out.
 */
export function getSightedAircraft(
  db: Database,
  airlines: readonly string[],
  variants: readonly string[],
  fromDate: string
): SightedAircraft[] {
  if (variants.length === 0) return [];
  const a = airlineIn(airlines, "l.airline");
  const scope = airlineIn(airlines, "_t.airline");
  const listed = airlineIn(airlines, "_l.airline");
  const from = (table: string) =>
    `SELECT l.dep_date, l.departure_airport, l.arrival_airport, l.tail_number,
            l.departure_time, l.starlink, l.last_seen, l.first_seen, l.airline, l.flight_number,
            ${LOOKED_UP_SQL("l")} AS looked_up
     FROM ${table} l
     WHERE ${a.sql} AND l.flight_number IN (${placeholders(variants)}) AND l.dep_date >= ?
       AND l.withdrawn_at IS NULL`;
  const part = [...a.params, ...variants, fromDate];
  const rows = db
    .query(
      `SELECT l.dep_date, l.departure_airport, l.arrival_airport, l.tail_number, l.looked_up,
              l.departure_time, l.starlink, l.airline,
              COALESCE(
                (SELECT _t.aircraft_type FROM united_fleet _t
                 WHERE _t.tail_number = l.tail_number AND ${scope.sql} LIMIT 1),
                (SELECT _l.Aircraft FROM starlink_planes _l
                 WHERE _l.TailNumber = l.tail_number AND ${listed.sql} ORDER BY _l.id LIMIT 1)
              ) AS aircraft_type,
              CASE WHEN ${tailEquippedSql("l.tail_number")} THEN 1 ELSE 0 END AS equipped
       FROM (${from("flight_assignment_log")} UNION ALL ${from("flown_assignments")}) l
       ORDER BY l.dep_date DESC, l.departure_airport ASC, ${newestLogRowFirst("l")}`
    )
    .all(...scope.params, ...listed.params, ...part, ...part) as Array<
    Omit<SightedAircraft, "equipped" | "looked_up"> & { equipped: number; looked_up: number }
  >;
  const byDeparture = new Map<string, SightedAircraft>();
  for (const r of rows) {
    if (!printable(r)) continue;
    const key = `${r.dep_date}|${r.departure_airport}`;
    const first = byDeparture.get(key);
    if (first) {
      if (r.looked_up === 1) first.looked_up = true;
      continue;
    }
    byDeparture.set(key, { ...r, equipped: r.equipped === 1, looked_up: r.looked_up === 1 });
  }
  return [...byDeparture.values()];
}

/** One logged tail on a departure, as getLoggedAircraft ranks them. */
export interface LoggedDepartureRow {
  flight_number: string;
  departure_airport: string;
  tail_number: string;
  last_seen: number;
  first_seen: number;
}

/**
 * Every printable tail logged on any flight on one local date, newest first
 * (getLoggedAircraft's order). The planner's confirmed tier checks each of a
 * day's sightings for a newer rival, and one read of the day serves them all
 * where one getLoggedAircraft per sighting was most of a dated plan.
 */
export function getLoggedDepartures(
  db: Database,
  airlines: readonly string[],
  depDate: string
): LoggedDepartureRow[] {
  const a = airlineIn(airlines, "l.airline");
  const rows = db
    .query(
      `SELECT l.flight_number, l.departure_airport, l.tail_number, l.last_seen, l.first_seen
       FROM flight_assignment_log l
       WHERE ${a.sql} AND l.dep_date = ?
       ORDER BY ${newestLogRowFirst("l")}`
    )
    .all(...a.params, depDate) as LoggedDepartureRow[];
  return rows.filter(printable);
}

/** Flight numbers, any airline's and as stored, by the rows we hold of them for a date. */
export interface HeldFlightNumbers {
  /** With a schedule row in the day's window. */
  scheduled: ReadonlySet<string>;
  /** With a sighting in the window that may stand in for a schedule row
   * (getListedSightings). */
  sighted: ReadonlySet<string>;
  /** With one of either that departs on the date itself. Legs of other days
   * join a date only as the later legs of one that does (legsOnFlightDate). */
  onDate: ReadonlySet<string>;
  /** Logged for the date (getAssignmentHistory). */
  logged: ReadonlySet<string>;
}

/**
 * The numbers whose rows a dated flight check with no lookup reads: those
 * departing in [start, end) and those logged for local date `depDate`. A
 * planner asking about some thousands of numbers reads this once rather than
 * each number's rows.
 */
export function getHeldFlightNumbers(
  db: Database,
  depDate: string,
  start: number,
  end: number
): HeldFlightNumbers {
  const scheduled = db
    .query(
      `SELECT flight_number, departure_airport, departure_time FROM upcoming_flights
       WHERE departure_time >= ? AND departure_time < ?`
    )
    .all(start, end) as LoggedLeaving[];
  // CROSS JOIN keeps the listed tails outermost, a look each in the log's tail index.
  const sighted = db
    .query(
      `SELECT l.flight_number, l.departure_airport, l.departure_time
       FROM starlink_planes sp
       CROSS JOIN flight_assignment_log l ON l.tail_number = sp.TailNumber
       WHERE ${SIGHTING_SQL}`
    )
    .all(start, end) as LoggedLeaving[];
  const logged = db
    .query("SELECT flight_number FROM flight_assignment_log WHERE dep_date = ?")
    .all(depDate) as { flight_number: string }[];
  const day = Date.parse(`${depDate}T00:00:00Z`) / 1000;
  const onDate = new Set<string>();
  for (const r of [...scheduled, ...sighted]) {
    if (onDate.has(r.flight_number)) continue;
    if (matchesLocalDate(depDate, r.departure_airport, r.departure_time, day, day + DAY_SEC)) {
      onDate.add(r.flight_number);
    }
  }
  const numbers = (rows: { flight_number: string }[]) => new Set(rows.map((r) => r.flight_number));
  return {
    scheduled: numbers(scheduled),
    sighted: numbers(sighted),
    onDate,
    logged: numbers(logged),
  };
}

/**
 * Listed tails seen on the flight since the flight updater last read that
 * tail's schedule, shaped as the schedule rows they stand in for. A listed
 * tail in the log and not in upcoming_flights is usually left over from a
 * swap, but not when the sighting is newer than our last schedule read: then
 * the schedule hasn't had the chance to hold it. Only the newest tail logged
 * on a departure counts, so a later sighting of another aircraft outranks it,
 * and so does a later lookup that returned the departure without this tail.
 * One leaving the same airport for elsewhere hours before or after
 * (LEAVES_AGAIN_SEC) is on a departure of its own.
 * The departure is the flight's, not one spelling's: a lookup logs the number
 * asked (AS3448), while a tail read logs FR24's callsign, which stays SKW3448
 * for SkyWest-for-Alaska, so a newer tail under any of `variants` outranks it.
 * Nor does a tail count that was seen since on another flight it can't fly as
 * well, being in the air at the same time or too far off to be back: a lookup
 * that moves a plane reads neither the plane's schedule nor the flight it left.
 */
export function getListedSightings(
  db: Database,
  airlines: readonly string[],
  variants: readonly string[],
  start: number,
  end: number
): FlightAssignmentRow[] {
  if (variants.length === 0) return [];
  return listedSightings(db, airlines, variants, start, end);
}

/** Where and when a logged flight leaves. */
export type LoggedLeaving = Pick<
  FlightAssignmentRow,
  "flight_number" | "departure_airport" | "departure_time"
>;

/** The same sightings for every flight number departing in [start, end), for
 * the planner's confirmed tier, which reads a whole day at once. With `wanted`,
 * only of the departures it lets through: it is asked first, so the rest cost
 * no look at their rivals and their planes. */
export function getListedSightingsBetween(
  db: Database,
  airlines: readonly string[],
  start: number,
  end: number,
  wanted?: (r: LoggedLeaving) => boolean
): FlightAssignmentRow[] {
  if (!wanted) return listedSightings(db, airlines, null, start, end);
  const a = airlineIn(airlines, "l.airline");
  const listed = airlineIn(airlines, "sp.airline");
  const logged = db
    .query(
      `SELECT l.rowid AS id, l.flight_number, l.departure_airport, l.departure_time
       FROM flight_assignment_log l
       INNER JOIN starlink_planes sp ON sp.TailNumber = l.tail_number AND ${listed.sql}
       WHERE ${a.sql} AND ${SIGHTING_SQL}`
    )
    .all(...listed.params, ...a.params, start, end) as (LoggedLeaving & { id: number })[];
  const ids = logged.filter(wanted).map((r) => r.id);
  return ids.length > 0 ? listedSightings(db, airlines, null, start, end, ids) : [];
}

/** SQL: the log row `l` holds a whole leg leaving in [?, ?), seen since the
 * schedule of its listed tail `sp` was last read, and not taken back. */
const SIGHTING_SQL = `l.departure_time >= ? AND l.departure_time < ? AND l.arrival_time IS NOT NULL
         AND l.arrival_airport IS NOT NULL
         AND l.last_seen > COALESCE(sp.last_flight_check, 0)
         AND l.withdrawn_at IS NULL`;

/** A log row joined to its tail's listing, shaped as the schedule row it stands
 * in for. `join` CROSS JOIN keeps the log as the outer table (SQLite's fixed
 * order), for a read that names its flights: the log's key finds their rows,
 * where an inner join may walk every listed tail first. */
function listedLogRowSql(
  listedSql: string,
  extraColumns = "",
  join: "INNER JOIN" | "CROSS JOIN" = "INNER JOIN"
): string {
  return `SELECT 0 AS id, ${extraColumns} l.tail_number, l.flight_number, l.departure_airport, l.arrival_airport,
              l.departure_time, l.arrival_time, l.last_seen AS last_updated, sp.airline,
              sp.Aircraft AS aircraft_type, sp.OperatedBy, sp.fleet, sp.verified_wifi,
              CASE WHEN _neg.tail_number IS NOT NULL THEN 1 ELSE 0 END AS settled_negative,
              _neg.verified_wifi AS settled_wifi,
              ${firstReadStampSql("sp")} AS first_read_counted_at,
              ${listedSinceSql("sp")} AS listed_since,
              ${shopExitColumnsSql("sp")}
       FROM flight_assignment_log l
       ${join} starlink_planes sp ON sp.TailNumber = l.tail_number AND ${listedSql}
       ${settledNegativeJoin("_neg", "sp.TailNumber", "sp.airline")}`;
}

/** A plane needs at least this long between landing at one airport and leaving
 * another: two turns and the shortest hop between them. */
const ELSEWHERE_WITHIN_SEC = 2 * 3600;

/**
 * SQL: one plane can't fly both the leg aliased `a` and the leg aliased `b`:
 * they overlap, or one leaves less than ELSEWHERE_WITHIN_SEC after the other
 * lands somewhere else. The aliases are rows of the log or of the schedule.
 */
export function cantFlyBothSql(a: string, b: string): string {
  // A row can hold no arrival, or 0 for one the feed didn't give.
  const arrival = (row: string) =>
    `MAX(COALESCE(${row}.arrival_time, 0), ${row}.departure_time + 1)`;
  return `(${a}.departure_time > ${b}.departure_time - ${LONGEST_LEG_SEC + ELSEWHERE_WITHIN_SEC}
             AND ${a}.departure_time < ${arrival(b)}
               + CASE WHEN ${a}.departure_airport = ${b}.arrival_airport
                   THEN 0 ELSE ${ELSEWHERE_WITHIN_SEC} END
             AND ${arrival(a)}
               + CASE WHEN ${a}.arrival_airport = ${b}.departure_airport
                   THEN 0 ELSE ${ELSEWHERE_WITHIN_SEC} END > ${b}.departure_time)`;
}

function listedSightings(
  db: Database,
  airlines: readonly string[],
  variants: readonly string[] | null,
  start: number,
  end: number,
  /** The log rows to read, by rowid; all of them without. */
  ids?: readonly number[]
): FlightAssignmentRow[] {
  const a = airlineIn(airlines, "l.airline");
  const listed = airlineIn(airlines, "sp.airline");
  const among = ids ? "AND l.rowid IN (SELECT value FROM json_each(?))" : "";
  const flights = variants ? `AND l.flight_number IN (${placeholders(variants)})` : "";
  // Without variants (the planner's whole day) a rival must share the
  // spelling; the planner then checks each sighting it would confirm against
  // the newest tail on the departure under every spelling itself.
  const rivalFlight = variants
    ? `n.flight_number IN (${placeholders(variants)})`
    : "n.flight_number = l.flight_number";
  const sameFlight = variants
    ? `o.flight_number IN (${placeholders(variants)})`
    : "o.flight_number = l.flight_number";
  const rows = db
    .query(
      `${listedLogRowSql(listed.sql, "", variants || ids ? "CROSS JOIN" : "INNER JOIN")}
       WHERE ${a.sql} ${flights} ${among}
         AND ${SIGHTING_SQL}
         AND NOT EXISTS (
           SELECT 1 FROM flight_assignment_log n
           WHERE n.airline = l.airline AND ${rivalFlight}
             AND n.dep_date = l.dep_date AND n.departure_airport = l.departure_airport
             AND n.tail_number <> l.tail_number
             AND NOT (n.arrival_airport IS NOT NULL AND n.departure_time IS NOT NULL
               AND n.arrival_airport <> l.arrival_airport
               AND ABS(n.departure_time - l.departure_time) >= ${LEAVES_AGAIN_SEC})
             AND (n.last_seen > l.last_seen
               OR (n.last_seen = l.last_seen AND n.first_seen > l.first_seen)))
         AND NOT EXISTS (
           SELECT 1 FROM flight_assignment_log o
           WHERE o.tail_number = l.tail_number AND o.last_seen > l.last_seen
             AND NOT (${sameFlight})
             AND NOT (o.departure_airport = l.departure_airport
               AND o.departure_time = l.departure_time)
             AND ${cantFlyBothSql("o", "l")})
         AND NOT ${heldBackListingSql("sp", "_neg")}
       ORDER BY ${newestLogRowFirst("l")}`
    )
    .all(
      ...listed.params,
      ...a.params,
      ...(variants ?? []),
      ...(ids ? [JSON.stringify(ids)] : []),
      start,
      end,
      ...(variants ?? []),
      ...(variants ?? [])
    ) as FlightAssignmentRow[];
  return rows.filter(printable);
}

/**
 * The log's rows for one local date whose Starlink flag read yes when they
 * were logged, on tails still listed, shaped as schedule rows. No test of
 * freshness, rivals or withdrawal is made here: which of them speaks for a
 * departure is flownDepartureRecords' to say, and `logAirline` keeps each
 * row's own airline so the caller can match it to that record.
 *
 * Only a departure the archive holds is returned (TAIL_RECENT_SQL's test):
 * archivePastDepartures writes it when the departure time passes with the leg
 * still in the plane's schedule, and a schedule read that no longer returns
 * the leg deletes it first. So a plane our own read saw leave the flight
 * before departure has no row here, however late it was last seen, and
 * neither has one that only a lookup placed on the flight before it left. One
 * seen on it since needs no archive (logFlownDepartures). The archive keeps no
 * flight number, so a plane seen since on another number leaving at the same
 * minute is left out too: that departure may be the other flight's.
 */
export function getFlaggedLogRows(
  db: Database,
  airlines: readonly string[],
  variants: readonly string[],
  depDate: string
): Array<FlightAssignmentRow & { logAirline: string }> {
  if (variants.length === 0) return [];
  const a = airlineIn(airlines, "l.airline");
  const listed = airlineIn(airlines, "sp.airline");
  const rows = db
    .query(
      `${listedLogRowSql(listed.sql, "l.airline AS logAirline,")}
       WHERE ${a.sql} AND l.flight_number IN (${placeholders(variants)}) AND l.dep_date = ?
         AND l.starlink = 1 AND l.arrival_time IS NOT NULL AND l.arrival_airport IS NOT NULL
         AND (l.last_seen >= l.departed_at OR EXISTS (
           SELECT 1 FROM departure_log dl
           WHERE dl.tail_number = l.tail_number AND dl.departed_at = l.departure_time
             AND dl.airport = l.departure_airport
         ))
         AND NOT EXISTS (
           SELECT 1 FROM flight_assignment_log o
           WHERE o.tail_number = l.tail_number AND o.departure_time = l.departure_time
             AND o.last_seen > l.last_seen
             AND o.flight_number NOT IN (${placeholders(variants)})
         )
       ORDER BY ${newestLogRowFirst("l")}`
    )
    .all(...listed.params, ...a.params, ...variants, depDate, ...variants) as Array<
    FlightAssignmentRow & { logAirline: string }
  >;
  return rows.filter(printable);
}

/**
 * The same rows for a date already flown: still in the log for its first week,
 * in flown_assignments after. A row lives in exactly one of the two.
 */
export function getFlownAssignmentHistory(
  db: Database,
  airlines: readonly string[],
  variants: readonly string[],
  depDate: string
): AssignmentLogRow[] {
  const recent = getAssignmentHistory(db, airlines, variants, depDate);
  if (recent.length > 0 || variants.length === 0) return recent;
  const a = airlineIn(airlines);
  return historyRows(
    db
      .query(
        `SELECT *, ${TAKEN_BACK_COLUMN}, ${UNVERIFIED_COLUMN} FROM flown_assignments l
       WHERE ${a.sql} AND flight_number IN (${placeholders(variants)}) AND dep_date = ?
       ORDER BY first_seen ASC, tail_number ASC`
      )
      .all(...a.params, ...variants, depDate) as StoredHistoryRow[]
  );
}

/**
 * The day we found the tail on a Starlink list, from its listing as it stands
 * now, whenever it joined the count (listedOnSql). Null for a tail not
 * listed, or a listing whose date names no real day. It is when we found it,
 * not when the antenna went on, and nothing dates a plane leaving the list.
 */
export function getListedSince(
  db: Database,
  airlines: readonly string[],
  tailNumber: string
): string | null {
  const a = airlineIn(airlines);
  const row = db
    .query(
      `SELECT substr(${listedOnSql("starlink_planes")}, 1, 10) AS day FROM starlink_planes
       WHERE TailNumber = ? AND ${a.sql} AND day = date(day)
       ORDER BY day ASC LIMIT 1`
    )
    .get(tailNumber, ...a.params) as { day: string } | null;
  return row?.day ?? null;
}

/**
 * The earliest local date either table still holds a row for: how far back a
 * past flight can be looked up at all. Null on an empty store. Ordered and
 * cut at one row so each table answers from its dep_date index: MIN() under
 * an airline filter would read a year of rows on every past-date page.
 */
export function getOldestAssignmentDate(db: Database, airlines: readonly string[]): string | null {
  const a = airlineIn(airlines);
  const oldest = (table: string) =>
    (
      db
        .query(`SELECT dep_date AS d FROM ${table} WHERE ${a.sql} ORDER BY dep_date ASC LIMIT 1`)
        .get(...a.params) as { d: string } | null
    )?.d ?? null;
  const dates = [oldest("flight_assignment_log"), oldest("flown_assignments")].filter(
    (d): d is string => !!d
  );
  return dates.length > 0 ? dates.sort()[0] : null;
}

export interface HeldLegDay {
  dep_date: string;
  departure_airport: string;
  arrival_airport: string;
}

/**
 * Every leg held under the flight, once per local date it was held on, for
 * dates in [fromDate, toDate]: the log for the last week and what is still to
 * fly, the flown record before that. Which legs share a date is the only
 * evidence we keep that a number is sold on two city pairs on one day; the
 * route cache counts sightings and has no dates.
 */
export function getHeldLegDays(
  db: Database,
  airlines: readonly string[],
  variants: readonly string[],
  fromDate: string,
  toDate: string
): HeldLegDay[] {
  if (variants.length === 0) return [];
  const a = airlineIn(airlines);
  const from = (table: string) =>
    `SELECT dep_date, departure_airport, arrival_airport FROM ${table}
     WHERE ${a.sql} AND flight_number IN (${placeholders(variants)})
       AND dep_date >= ? AND dep_date <= ? AND arrival_airport IS NOT NULL`;
  const params = [...a.params, ...variants, fromDate, toDate];
  return db
    .query(`${from("flight_assignment_log")} UNION ${from("flown_assignments")}`)
    .all(...params, ...params) as HeldLegDay[];
}

/** One departure the log holds a scheduled time for. */
export interface LoggedDepartureTime {
  dep_date: string;
  departure_airport: string;
  arrival_airport: string;
  departure_time: number;
  /** The newest tail logged on the departure was returned by a later lookup no more. */
  withdrawn: boolean;
  /** That tail was read as a Starlink plane: one whose schedule we follow. */
  starlink: boolean;
  /** That tail's schedule as we hold it was read before the departure and
   * after this row was last seen: the read no longer held the flight, so the
   * plane was taken off it. (A schedule read stamps its rows and the log's
   * with one clock, so a flight still on the plane has the two equal.) */
  droppedBeforeDeparture: boolean;
}

/**
 * The scheduled time of every departure logged under the flight for local
 * dates in [fromDate, toDate], once per departure, from the newest tail
 * logged on it. The clock times a number keeps from day to day are the only
 * trace we hold of a departure flown by a plane we do not follow.
 */
export function getLoggedDepartureTimes(
  db: Database,
  airlines: readonly string[],
  variants: readonly string[],
  fromDate: string,
  toDate: string
): LoggedDepartureTime[] {
  if (variants.length === 0) return [];
  const a = airlineIn(airlines, "l.airline");
  const rows = db
    .query(
      `SELECT l.dep_date, l.departure_airport, l.arrival_airport, l.departure_time,
              l.withdrawn_at, l.starlink, l.last_seen,
              (SELECT MAX(uf.last_updated) FROM upcoming_flights uf
                WHERE uf.tail_number = l.tail_number AND ${scheduleReadRow("uf")}) AS schedule_read_at
       FROM flight_assignment_log l
       WHERE ${a.sql} AND l.flight_number IN (${placeholders(variants)})
         AND l.dep_date >= ? AND l.dep_date <= ?
         AND l.departure_time IS NOT NULL AND l.arrival_airport IS NOT NULL
       ORDER BY l.dep_date ASC, ${newestLogRowFirst("l")}`
    )
    .all(...a.params, ...variants, fromDate, toDate) as Array<{
    dep_date: string;
    departure_airport: string;
    arrival_airport: string;
    departure_time: number;
    withdrawn_at: number | null;
    starlink: number | null;
    last_seen: number;
    schedule_read_at: number | null;
  }>;
  const seen = new Set<string>();
  return rows.flatMap(({ withdrawn_at, starlink, last_seen, schedule_read_at, ...r }) => {
    const key = `${r.dep_date}|${r.departure_airport}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const reread = schedule_read_at ?? 0;
    return [
      {
        ...r,
        withdrawn: withdrawn_at != null,
        starlink: starlink === 1,
        droppedBeforeDeparture: reread > last_seen && reread < r.departure_time,
      },
    ];
  });
}

/**
 * Has this airline's flight number ever reached our store: a cached route, a
 * scheduled leg, or a logged assignment on any date. Gates the answers we give
 * with no record of the date itself, so an invented number mints no page.
 */
export function isKnownFlightNumber(
  db: Database,
  airlines: readonly string[],
  variants: readonly string[]
): boolean {
  if (variants.length === 0) return false;
  const a = airlineIn(airlines);
  const inVariants = `flight_number IN (${placeholders(variants)})`;
  // flight_routes is airline-agnostic; the variants carry the carrier prefix.
  if (db.query(`SELECT 1 FROM flight_routes WHERE ${inVariants} LIMIT 1`).get(...variants)) {
    return true;
  }
  for (const table of ["upcoming_flights", "flight_assignment_log", "flown_assignments"]) {
    const hit = db
      .query(`SELECT 1 FROM ${table} WHERE ${a.sql} AND ${inVariants} LIMIT 1`)
      .get(...a.params, ...variants);
    if (hit) return true;
  }
  return false;
}

export interface SameDayAlternative {
  flight_number: string;
  departure_time: number;
  tail_number: string;
  aircraft_type: string | null;
}

/** With when its schedule row was read, which the wire row leaves out. */
export type SameDayAlternativeRow = SameDayAlternative & { last_updated: number };

export interface SameDayAlternativesQuery {
  origin: string;
  destination: string;
  /** Departure-airport local date the traveler is flying. */
  dateLocal: string;
  /** The original flight's departure: the window's center, and what "nearest" is measured from. */
  aroundUnix: number;
  windowH?: number;
  /** Marketing numbers to leave out (the flight being asked about). */
  exclude?: readonly string[];
  now?: number;
  /** How many to keep, the nearest first; listed in order of departure. */
  limit?: number;
}

// ATC callsigns (SKW485Y) aren't bookable flight numbers and alias a real
// marketed departure in the same slot.
const CALLSIGN_SHAPED = /^[A-Z]{2,3}\d{1,4}[A-Z]$/;

/**
 * Other departures on the exact origin→destination pair that day on tails not
 * known to be non-Starlink. Scoped by upcoming_flights.airline, so SkyWest rows
 * flown for another tenant (OO/SKW numbers under AS) never leak across.
 * Same-slot duplicates (a stale row left on the pre-swap tail) collapse to the
 * most recently refreshed row.
 *
 * Someone who can change a ticket wants the smallest change, so where the day
 * has more than fit, those nearest to their own departure stay, by time alone:
 * a doubted plane carries its word (src/api/listed-doubt.ts) and keeps its place.
 */
export function getSameDayStarlinkAlternatives(
  db: Database,
  airlines: readonly string[],
  q: SameDayAlternativesQuery
): SameDayAlternativeRow[] {
  const now = q.now ?? Math.floor(Date.now() / 1000);
  const windowSec = (q.windowH ?? 10) * 3600;
  const a = airlineIn(airlines, "uf.airline");
  const rows = db
    .query(
      `SELECT uf.flight_number, uf.departure_time, uf.tail_number, uf.airline,
              uf.last_updated, sp.Aircraft AS aircraft_type,
              CASE WHEN ${equippedSql("sp")} THEN 0 ELSE 1 END AS non_starlink
       FROM upcoming_flights uf
       INNER JOIN starlink_planes sp ON sp.TailNumber = uf.tail_number
       WHERE ${a.sql}
         AND uf.departure_airport = ? AND uf.arrival_airport = ?
         AND uf.departure_time > ? AND uf.departure_time BETWEEN ? AND ?
       ORDER BY uf.departure_time ASC, uf.last_updated DESC`
    )
    .all(
      ...a.params,
      q.origin,
      q.destination,
      now,
      q.aroundUnix - windowSec,
      q.aroundUnix + windowSec
    ) as (SameDayAlternativeRow & { airline: string; non_starlink: number })[];

  const exclude = new Set(q.exclude ?? []);
  const seenSlots = new Set<number>();
  const out: SameDayAlternativeRow[] = [];
  for (const r of rows) {
    if (!r.flight_number || CALLSIGN_SHAPED.test(r.flight_number)) continue;
    if (seenSlots.has(r.departure_time)) continue;
    seenSlots.add(r.departure_time);
    // After the slot claim: a stale Starlink row must not outlive the swap
    // that moved its departure onto a non-Starlink tail.
    if (r.non_starlink) continue;
    if (departureLocalDate(q.origin, r.departure_time) !== q.dateLocal) continue;
    const cfg = AIRLINES[r.airline];
    if (cfg && isOperatorsOwnFlight(cfg, r.flight_number)) continue;
    const flightNumber = cfg ? normalizeAirlineFlightNumber(cfg, r.flight_number) : r.flight_number;
    if (exclude.has(flightNumber) || exclude.has(r.flight_number)) continue;
    out.push({
      flight_number: flightNumber,
      departure_time: r.departure_time,
      tail_number: r.tail_number,
      aircraft_type: r.aircraft_type ?? null,
      last_updated: r.last_updated,
    });
  }
  const gap = (x: SameDayAlternative) => Math.abs(x.departure_time - q.aroundUnix);
  return (
    out
      // Of two equally near, the later: it is still there when the earlier has left.
      .sort((x, y) => gap(x) - gap(y) || y.departure_time - x.departure_time)
      .slice(0, q.limit ?? 3)
      .sort((x, y) => x.departure_time - y.departure_time)
  );
}
