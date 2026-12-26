/**
 * Whether a flight number is one we have reason to think flies. A type rule
 * answers for every number in its block (Alaska's AS2000-8999, all E175s), so
 * it says yes to one that somebody made up as readily as to a daily flight.
 * It counts most there: our polls follow every plane of the type, so a number
 * that none of them has shown is news. Elsewhere it says little (we see
 * United's planes without Starlink only when someone looks a flight up), so a
 * page asks for no more than a look at the number, and only for one never seen.
 */

import {
  buildAirlineFlightNumberVariants,
  buildFlightLookupVariants,
} from "../airlines/flight-number";
import type { AirlineConfig } from "../airlines/registry";
import type { UnseenFlight } from "../components/check-flight/unseen";
import type { ScopedReader } from "../database/reader";
import { DAY_SEC, FLIGHT_UNSEEN_DAYS, isoDateDaysAgo, unixNow } from "../database/sql/windows";

/** The flown record keeps a year; the route cache holds anything older. */
const FLOWN_RECORD_DAYS = 366;

/** Null for a number seen within FLIGHT_UNSEEN_DAYS of the airline's newest
 * observation (so a stalled feed ages nothing), or with a departure to come. */
export function unseenFlight(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  now = unixNow()
): UnseenFlight | null {
  const anchor = Math.min(reader.getObservationAnchor(), now);
  // Nothing seen of the airline at all says nothing of one number.
  if (anchor <= 0) return null;
  const seen = [
    ...reader
      .getFlightRoutePairs(buildFlightLookupVariants(cfg, flightNumber))
      .map((r) => (r.scheduled === 1 ? now : (r.last_seen_at ?? 0)))
      // A time ahead of now is a corrupt row (getFlightRoutePairs).
      .filter((t) => t <= now),
    // An operating partner's planes too, and a flight only a lookup has seen.
    ...reader
      .getSightedAircraft(
        buildAirlineFlightNumberVariants(cfg, flightNumber),
        isoDateDaysAgo(FLOWN_RECORD_DAYS, now)
      )
      .map((r) => Math.min(r.departure_time ?? 0, now)),
  ];
  const lastSeen = Math.max(0, ...seen);
  if (lastSeen >= anchor - FLIGHT_UNSEEN_DAYS * DAY_SEC) return null;
  return { lastSeen: lastSeen || null };
}

/**
 * Nothing of ours has ever shown the number, so a page may ask for a second
 * look at it. Wider than unseenFlight, which reads schedules and logged planes:
 * United's flights on planes without Starlink are seen by the ADS-B sweep
 * alone, which writes no route, and a lookup can return a flight before its
 * aircraft is named.
 */
export function neverSeen(cfg: AirlineConfig, reader: ScopedReader, flightNumber: string): boolean {
  return (
    unseenFlight(cfg, reader, flightNumber)?.lastSeen === null &&
    reader.getAdsbFlightDrawsFor(flightNumber, 0).length === 0 &&
    !reader.wasDepartureReturned(buildAirlineFlightNumberVariants(cfg, flightNumber), null)
  );
}
