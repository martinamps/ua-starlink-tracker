/**
 * A route asked about that its flight number hasn't been seen on for a while.
 *
 * United moves a quarter to half of its flight numbers to other routes about
 * once a month, so a saved link, a calendar entry or an old booking can name a
 * route the number has left. Once that route is out of the log's week it has no
 * odds of its own, and the answer fell back on the number's whole history:
 * UA575 LGA-IAH, last seen on 30 November, read "about 56%" for 5 January.
 *
 * Counted against the government's files, asked on 23 days of November 2025 to
 * October 2026: of the routes and dates this is said of, the number flew the
 * route after all on 1 in 1,600 a day ahead, 1 in 130 in the second week and 1
 * in 60 three to six weeks ahead. A route not seen for a week alone came back
 * on up to half of them in one summer week, as those flown on Saturdays do. How
 * often a flight that United does sell is told this, and why it then keeps its
 * odds: oddsIfRight (src/components/check-flight/unseen.ts).
 */

import { SOURCE_ASSIGNMENT_DAYS } from "../airlines/aircraft-timing";
import { buildFlightLookupVariants } from "../airlines/flight-number";
import type { AirlineConfig } from "../airlines/registry";
import type { UnseenRoute } from "../components/check-flight/unseen";
import { departureLocalDate } from "../database/assignment-log";
import type { ScopedReader } from "../database/reader";
import { DAY_SEC, FLIGHT_UNSEEN_DAYS, isoDateDaysAgo, unixNow } from "../database/sql/windows";
import {
  DAY_BEGUN_EVERYWHERE_SEC,
  leftSinceListed,
  legsFlownNow,
  numbersMoved,
  plannedDays,
  predictLeg,
  predictLegDraws,
  renumberedSince,
  seenAtEndOf,
} from "../scripts/starlink-predictor";
import { toIata } from "../utils/airport-code";
import { currentAirportCode } from "../utils/airport-renames";
import { flightDateWindow } from "../utils/airport-tz";
import { type RouteFlightBoard, hasLeft } from "./route-flights";

/** When we last saw the number on the route: 0 for never. */
function lastSeenOn(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  origin: string,
  destination: string,
  now: number
): number {
  const cached = reader
    .getFlightRoutePairs(buildFlightLookupVariants(cfg, flightNumber), Number.POSITIVE_INFINITY)
    .filter(
      (r) =>
        currentAirportCode(toIata(r.departure_airport)) === origin &&
        currentAirportCode(toIata(r.arrival_airport)) === destination
    )
    .map((r) => r.last_seen_at ?? 0);
  const drawn = predictLegDraws(reader, flightNumber, origin, destination, now) ?? [];
  // A time ahead of now is a corrupt row, as the page's own reads of them hold.
  return Math.max(0, ...[...cached, ...drawn.map((d) => d.t)].filter((t) => t <= now));
}

/**
 * Set where we hold the number on other routes this past week and not on the
 * one asked about, for a flight on `date` (null: today) with no plane planned
 * on it. Null for a route with odds of its own, which the note under them
 * speaks for (leftLegNote), and for one we never saw it on. Null too for the
 * next two days from a move of many numbers on that is still to come: it gives
 * 1 flight in 12 an older route of its number back.
 */
export function unseenRoute(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  leg: { origin?: string | null; destination?: string | null } | null | undefined,
  date: string | null,
  now = unixNow()
): UnseenRoute | null {
  const { origin, destination } = leg ?? {};
  if (!cfg.flightHistoryModel || !origin || !destination) return null;
  const today = departureLocalDate(origin, now);
  if (date && date < today) return null;
  if (predictLeg(reader, flightNumber, origin, destination, now)) return null;
  const flies = legsFlownNow(reader, flightNumber, now);
  if (flies.length === 0) return null;
  if (flies.some((l) => l.origin === origin && l.destination === destination)) return null;
  const pair = `${origin}-${destination}`;
  if (plannedDays(reader, flightNumber, pair, now).length > 0) return null;
  const last = lastSeenOn(cfg, reader, flightNumber, origin, destination, now);
  if (last === 0) return null;
  const left = leftSinceListed(reader, flightNumber, pair, date, now);
  const since = left
    ? Date.parse(`${left}T00:00:00Z`) / 1000 + DAY_BEGUN_EVERYWHERE_SEC
    : now - FLIGHT_UNSEEN_DAYS * DAY_SEC;
  // Between schedule reads the cache's stamp moves only on a sighting placed at
  // both ends, and our sightings never name Houston: UA577 left Boston for it
  // daily with its stamp three months old. After a move only the sightings since
  // it count, as the ones before are of the route it left: UA1829 went on from
  // Denver to Houston with the move of January 2026.
  if (seenAtEndOf(reader, flightNumber, pair, flies, since, now)) return null;
  if (!left) {
    if (last > since) return null;
    const move = numbersMoved(reader, date ?? today, now);
    const soon = !date || (flightDateWindow(date, now)?.daysOut ?? 0) <= SOURCE_ASSIGNMENT_DAYS;
    // On the day itself a number with no word since may have been given this
    // route: what it flew last week no longer says where it is.
    const word = soon && move ? renumberedSince(reader, flightNumber, date ?? today, now) : null;
    if (soon && move && (move > today || word?.since === "unknown")) return null;
  }
  return { origin, destination, lastSeen: isoDateDaysAgo(0, last), flies };
}

/**
 * Those of a route page's listed numbers that have left it, each with the day
 * we last saw it there: by the same rule asked for today, or by the page's own
 * board, which for about a week lists the ones that have just left. Those still
 * have odds here, so the rule alone is silent on them.
 */
export function numbersLeft(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumbers: readonly string[],
  board: Pick<RouteFlightBoard, "origin" | "destination" | "flights">,
  now = unixNow()
): Map<string, string> {
  const today = departureLocalDate(board.origin, now);
  const justLeft = new Map(
    board.flights.filter((f) => hasLeft(f, today)).map((f) => [f.flight_number, f.not_seen_since])
  );
  return new Map(
    flightNumbers.flatMap((fn) => {
      const day =
        justLeft.get(fn) ?? unseenRoute(cfg, reader, fn, board, null, now)?.lastSeen ?? null;
      return day ? [[fn, day] as const] : [];
    })
  );
}
