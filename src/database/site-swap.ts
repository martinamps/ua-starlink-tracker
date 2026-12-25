/**
 * A check of the airline's own site that finds another aircraft on a flight
 * than the one our schedule holds there: the site's aircraft goes on that
 * departure, and every other tail's row for it comes off.
 *
 * upcoming_flights is otherwise each tail's last Flightradar24 read, which
 * updateFlights rewrites whole. United often swaps a flight onto another plane
 * in the hours before departure, after our last read of the old one (each
 * listed plane is read about every 6 hours), and the old row answered for the
 * flight until that plane's next read: 19 wrong Starlink yeses and 1 wrong no
 * in the week to 21 Dec 2026, when our check of united.com had already seen
 * the plane that flew.
 *
 * The placement holds until a newer Flightradar24 read of either plane says
 * otherwise, with no rule of its own: a read of the site's plane rewrites its
 * rows, the placed one with them, and a read of the old plane that still holds
 * the flight puts its row back, newer than the placed one (newestPerDeparture).
 * Nothing here asks either site for anything.
 *
 * The placed row is dated by the check, as every reader of one departure goes
 * by, and is marked with the checking source in placed_by: it is no read of
 * its plane's schedule, so what dates a tail's last read skips it
 * (scheduleReadRow).
 *
 * With putOn false the other tails still come off but the site's aircraft
 * isn't put on: the caller's choice where the page's reading of that aircraft
 * contradicts our own, so the departure answers as one whose aircraft we
 * don't know rather than from evidence the page has just gainsaid.
 */

import type { Database } from "bun:sqlite";
import { buildAirlineFlightNumberVariants, ensureAirlinePrefix } from "../airlines/flight-number";
import { AIRLINES } from "../airlines/registry";
import { icaoToIata } from "../utils/airport-tz";
import { isAirportCode, isRegistration } from "../utils/outside-text";
import {
  departureLocalDate,
  logFlightAssignments,
  withdrawUnreturnedSightings,
} from "./assignment-log";
import { getCancelledDepartures, noteRunning } from "./cancelled-departures";
import { placeholders } from "./sql/fragments";
import { DAY_SEC, unixNow } from "./sql/windows";

/** The leg a check asked the site about, as our schedule or the lookup held it. */
export interface CheckedLeg {
  flight_number: string;
  departure_airport: string;
  arrival_airport: string;
  departure_time: number;
  arrival_time: number;
}

export interface SitePlacement {
  /** Tails whose rows for the departure came off. */
  takenOff: string[];
  /** False where the site's aircraft already held the departure, or putOn was false. */
  placed: boolean;
}

/**
 * Put `tail` on the leg's departure: the flight's number under any spelling,
 * from the leg's airport on its local date. Null when the leg or the tail
 * isn't one we could store.
 */
export function placeSiteAircraft(
  db: Database,
  airline: string,
  leg: CheckedLeg,
  tail: string,
  source: string,
  opts: { putOn?: boolean; now?: number } = {}
): SitePlacement | null {
  const { now = unixNow() } = opts;
  const cfg = AIRLINES[airline];
  if (
    !cfg ||
    !isRegistration(tail) ||
    !isAirportCode(leg.departure_airport) ||
    !isAirportCode(leg.arrival_airport)
  ) {
    return null;
  }
  const flightNumber = ensureAirlinePrefix(cfg, leg.flight_number);
  const variants = buildAirlineFlightNumberVariants(cfg, flightNumber);
  const origin = icaoToIata(leg.departure_airport);
  const depDate = departureLocalDate(leg.departure_airport, leg.departure_time);
  // The airline's site can still name a plane for a flight that was cancelled
  // while the check ran.
  const cancelled = getCancelledDepartures(db, [airline], variants, depDate).some(
    (c) => c.departure_airport === origin
  );
  const putOn = opts.putOn !== false && !cancelled;
  // One local date at one airport lies inside two days either side of the leg.
  const onDeparture = (
    db
      .query(
        `SELECT id, tail_number, departure_airport, departure_time FROM upcoming_flights
         WHERE airline = ? AND flight_number IN (${placeholders(variants)})
           AND departure_time BETWEEN ? AND ?`
      )
      .all(
        airline,
        ...variants,
        leg.departure_time - 2 * DAY_SEC,
        leg.departure_time + 2 * DAY_SEC
      ) as Array<{
      id: number;
      tail_number: string;
      departure_airport: string;
      departure_time: number;
    }>
  ).filter(
    (r) =>
      icaoToIata(r.departure_airport) === origin &&
      departureLocalDate(r.departure_airport, r.departure_time) === depDate
  );
  const stale = onDeparture.filter((r) => r.tail_number !== tail);
  const placed = putOn && !onDeparture.some((r) => r.tail_number === tail);

  db.transaction(() => {
    if (stale.length > 0) {
      db.query(`DELETE FROM upcoming_flights WHERE id IN (${placeholders(stale)})`).run(
        ...stale.map((r) => r.id)
      );
    }
    if (placed) {
      db.query(
        `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport,
           departure_time, arrival_time, last_updated, airline, placed_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        tail,
        leg.flight_number,
        leg.departure_airport,
        leg.arrival_airport,
        leg.departure_time,
        leg.arrival_time,
        now,
        airline,
        source
      );
    }
    // The aircraft log as a lookup of the flight would leave it: every other
    // tail there withdrawn, and the site's tail, where it goes on, seen there.
    withdrawUnreturnedSightings(
      db,
      [airline],
      flightNumber,
      [{ origin: leg.departure_airport, departure_time: leg.departure_time, tail_number: tail }],
      now
    );
    if (putOn) logFlightAssignments(db, airline, tail, [leg], now, now, "check");
    // Not logged there, the site's tail can't show that the flight still runs.
    else if (!cancelled) noteRunning(db, [airline], leg, now);
  })();

  return { takenOff: [...new Set(stale.map((r) => r.tail_number))], placed };
}
