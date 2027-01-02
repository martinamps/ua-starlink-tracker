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
import { predictLegDraws } from "../scripts/starlink-predictor";
import { toIata } from "../utils/airport-code";
import { airportLocalDate } from "../utils/airport-tz";
import type { LegQuery } from "./check-flight-core";
import { type CoveredFlight, flightsCovered, legLeft, samePair } from "./latest-flights";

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
    return !legLeft(reader, flightNumber, leg, last, covered, nowSec);
  });
  return lately.length > 0 ? (oneLeg(lately) ?? asked) : null;
}

/**
 * The routes a number flies, for the page's list of them: `routes`, then the
 * flights it covers now and the legs of its departures to come (`ahead`) that
 * those lack; on a page opened for one leg that leg leads. `routes` holds the
 * first few of the route cache alone, so a flight can be missing from it and
 * still have its duration there: `stored` is the whole cache.
 *
 * The cache follows the Starlink planes, so a flight on others falls behind in
 * it: UA820 Los Angeles-Hong Kong read "last seen Aug 3" under five departures
 * of that week. The date goes on to the newest departure we hold.
 */
export function routesFlown(
  reader: ScopedReader,
  flightNumber: string,
  covers: readonly CoveredFlight[],
  routes: FlightRouteFact[],
  stored: readonly FlightRoutePair[],
  ahead: readonly CoveredFlight[],
  asked: LegQuery | undefined,
  nowSec: number
): FlightRouteFact[] {
  const newestOn = ({ origin, destination }: CoveredFlight) =>
    (predictLegDraws(reader, flightNumber, origin, destination, nowSec) ?? [])
      .map((d) => d.t)
      .filter((t) => t <= nowSec)
      .at(-1) ?? 0;
  const listed = routes.map((r): FlightRouteFact => {
    const leg = pairOf(r);
    const newest = newestOn(leg);
    if (newest <= (r.last_seen_at ?? 0) + DAY_SEC) return r;
    return { ...r, last_seen_at: newest, last_seen_on: airportLocalDate(leg.origin, newest) };
  });
  const lacking = [...covers, ...ahead].filter(
    (c, i, legs) =>
      !routes.some((r) => samePair(pairOf(r), c)) && legs.findIndex((l) => samePair(l, c)) === i
  );
  const row = (leg: CoveredFlight): FlightRouteFact => {
    const { origin, destination } = leg;
    const held = stored.find((r) => samePair(pairOf(r), leg));
    const departed = newestOn(leg);
    // The cache is stamped when a schedule is read and when the plane lands:
    // within a day of the newest departure that is the same flight, and has its date.
    const stamped = held?.last_seen_at ?? 0;
    const lastSeen = stamped > departed + DAY_SEC && stamped <= nowSec ? stamped : departed;
    return {
      departure_airport: origin,
      arrival_airport: destination,
      times: held?.times ?? 0,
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
  ].map((r): FlightRouteFact => {
    const on = (legs: readonly CoveredFlight[]) => legs.some((l) => samePair(l, pairOf(r)));
    if (on(ahead)) return { ...r, current: "scheduled" };
    return on(covers) ? { ...r, current: "seen" } : r;
  });
}

/**
 * The route whose other flights a page offers: its own, `first`, unless the
 * number flies another on the page's date. That is a route the page's answer
 * names (`answered`), else one it is listed as flying now (`flown`, routesFlown's
 * rows) and isn't off on that date. The route cache behind `first` can lack a
 * new route for weeks: UA366 had flown San Francisco-Newark since December, on
 * planes without Starlink, and its page offered flights from Pensacola to
 * Houston. Null where the page's own stands.
 */
export function routeFlownFor(
  first: CoveredFlight,
  answered: readonly CoveredFlight[],
  flown: readonly FlightRouteFact[],
  offOnDate: (leg: CoveredFlight) => boolean
): CoveredFlight | null {
  const flies =
    answered.length > 0
      ? answered
      : flown
          .filter((r) => r.current)
          .map(pairOf)
          .filter((leg) => !offOnDate(leg));
  return flies.some((leg) => samePair(leg, first)) ? null : (flies[0] ?? null);
}
