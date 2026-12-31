/**
 * The flights ("legs") a page about one number may name as the number's own.
 * The route cache alone can't say: it follows the Starlink planes, so for
 * UA837 it held Tokyo-Kaohsiung and not San Francisco-Tokyo, and a page opened
 * for the second was titled with the first.
 */

import type { FlightRouteFact } from "../components/check-flight/types";
import type { FlightRoutePair } from "../database/database";
import type { ScopedReader } from "../database/reader";
import { DAY_SEC } from "../database/sql/windows";
import { legStoppedAt, predictLegDraws } from "../scripts/starlink-predictor";
import { toIata } from "../utils/airport-code";
import { airportLocalDate } from "../utils/airport-tz";
import type { LegQuery } from "./check-flight-core";
import { type CoveredFlight, flightsCovered, samePair } from "./latest-flights";

/** A leg last seen longer ago than this isn't named on that sighting. */
const LEG_RECENT_SEC = 30 * DAY_SEC;

type CachedRoute = Pick<
  FlightRouteFact,
  "departure_airport" | "arrival_airport" | "times" | "last_seen_at"
>;

export const pairOf = (
  r: Pick<CachedRoute, "departure_airport" | "arrival_airport">
): CoveredFlight => ({
  origin: toIata(r.departure_airport),
  destination: toIata(r.arrival_airport),
});

const onAsked = (c: CoveredFlight, asked: LegQuery) =>
  (!asked.origin || c.origin === asked.origin) &&
  (!asked.destination || c.destination === asked.destination);

const oneLeg = (legs: readonly CoveredFlight[]): CoveredFlight | null =>
  legs.every((l) => samePair(l, legs[0]))
    ? { origin: legs[0].origin, destination: legs[0].destination }
    : null;

/**
 * The leg a page was opened for (?origin=&destination=), as its title may name
 * it: the pair where the records settle on one, the asked end where several of
 * the number's flights share it. Null where the number isn't seen to fly the
 * leg, or has left it: the address can name any two airports.
 */
export function askedLegFlown(
  reader: ScopedReader,
  flightNumber: string,
  asked: LegQuery,
  routes: readonly CachedRoute[],
  scheduled: readonly CoveredFlight[],
  nowSec: number
): LegQuery | null {
  const covered = flightsCovered(reader, flightNumber, routes, nowSec);
  const current = [...covered, ...scheduled].filter((c) => onAsked(c, asked));
  if (current.length > 0) return oneLeg(current) ?? asked;

  const drawsOf = (l: CoveredFlight) =>
    predictLegDraws(reader, flightNumber, l.origin, l.destination, nowSec);
  // The log looks up only some planes without Starlink, so a flight on those
  // may be known from the cache or from the radio sightings alone.
  const seen = [
    ...routes.map((r) => ({ ...pairOf(r), at: r.last_seen_at ?? 0 })),
    ...reader
      .getAdsbFlightDrawsFor(flightNumber, nowSec - LEG_RECENT_SEC)
      .flatMap((d) =>
        d.origin && d.destination
          ? [{ origin: toIata(d.origin), destination: toIata(d.destination), at: d.first_seen }]
          : []
      ),
  ].filter((s) => s.at <= nowSec && s.at >= nowSec - LEG_RECENT_SEC);
  const { origin, destination } = asked;
  const recorded = origin && destination ? [{ origin, destination }] : seen;
  const lately = recorded.filter((leg) => {
    if (!onAsked(leg, asked)) return false;
    const last =
      drawsOf(leg)?.at(-1)?.t ??
      Math.max(0, ...seen.filter((s) => samePair(s, leg)).map((s) => s.at));
    if (last === 0) return false;
    if (
      legStoppedAt(reader, flightNumber, leg.origin, leg.destination, nowSec)?.mayReturn === false
    )
      return false;
    // A flight that began after this one's last departure, and doesn't carry
    // on from it or into it, took its place.
    return !covered.some(
      (c) =>
        (drawsOf(c)?.[0]?.t ?? 0) > last &&
        c.origin !== leg.destination &&
        c.destination !== leg.origin
    );
  });
  return lately.length > 0 ? (oneLeg(lately) ?? asked) : null;
}

/**
 * The routes a number flies, for the page's list of them: `routes`, then the
 * flights it covers now that those lack; on a page opened for one leg that leg
 * leads. `routes` holds the first few of the route cache alone, so a flight
 * can be missing from it and still have its count there: `stored` is the whole
 * cache. The very `routes` where they lack nothing.
 *
 * The cache follows the Starlink planes, so a flight on others falls behind in
 * it: UA820 Los Angeles-Hong Kong read "Seen 1 time, last seen Aug 3" under five
 * departures of that week. The date goes on to the newest departure we hold.
 * The count can't: it is of schedule reads, so departures added to it may be
 * counted twice, and drop out again at its next stamp. Where it is below the
 * departures we hold, the row has none. Those are no count either: they are the
 * last weeks' alone, and would shrink.
 */
export function routesFlown(
  reader: ScopedReader,
  flightNumber: string,
  covers: readonly CoveredFlight[],
  routes: FlightRouteFact[],
  stored: readonly FlightRoutePair[],
  asked: LegQuery | undefined,
  nowSec: number
): FlightRouteFact[] {
  const flownOn = ({ origin, destination }: CoveredFlight) =>
    (predictLegDraws(reader, flightNumber, origin, destination, nowSec) ?? [])
      .map((d) => d.t)
      .filter((t) => t <= nowSec);
  const timesSeen = (cached: number, flown: readonly number[]) =>
    cached < flown.length ? 0 : cached;
  const listed = routes.map((r): FlightRouteFact => {
    const leg = pairOf(r);
    const flown = flownOn(leg);
    const times = timesSeen(r.times, flown);
    const newest = flown.at(-1) ?? 0;
    const behind = newest > (r.last_seen_at ?? 0) + DAY_SEC;
    if (times === r.times && !behind) return r;
    return {
      ...r,
      times,
      ...(behind
        ? { last_seen_at: newest, last_seen_on: airportLocalDate(leg.origin, newest) }
        : {}),
    };
  });
  const lacking = covers.filter((c) => !routes.some((r) => samePair(pairOf(r), c)));
  if (lacking.length === 0) return listed.every((r, i) => r === routes[i]) ? routes : listed;
  const row = (leg: CoveredFlight): FlightRouteFact => {
    const { origin, destination } = leg;
    const held = stored.find((r) => samePair(pairOf(r), leg));
    const flown = flownOn(leg);
    const departed = flown.at(-1) ?? 0;
    // The cache is stamped when a schedule is read and when the plane lands:
    // within a day of the newest departure that is the same flight, and has its date.
    const stamped = held?.last_seen_at ?? 0;
    const lastSeen = stamped > departed + DAY_SEC && stamped <= nowSec ? stamped : departed;
    return {
      departure_airport: origin,
      arrival_airport: destination,
      times: timesSeen(held?.times ?? 0, flown),
      dur_sec: held?.dur_sec ?? null,
      last_seen_at: lastSeen || null,
      // The hour a schedule was read is no departure: the list gives it a day,
      // as on the other rows.
      last_seen_on: lastSeen === departed ? airportLocalDate(origin, departed) : null,
      linkable: reader.routeHasData(origin, destination),
    };
  };
  const leads = (c: CoveredFlight) => !!asked && onAsked(c, asked);
  return [
    ...lacking.filter(leads).map(row),
    ...listed,
    ...lacking.filter((c) => !leads(c)).map(row),
  ];
}
