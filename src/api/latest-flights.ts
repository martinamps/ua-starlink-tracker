/**
 * A flight number's latest departures, each with the plane that flew it, or
 * the one it was assigned where we last saw that plane long before it left,
 * and whether that plane has Starlink now: what its odds rest on, set out so a
 * traveller can count it. The same per-leg departures the route board's
 * history card lists (predictLegDraws), merged across the number's legs.
 *
 * Read from the DB only, and only read: nothing here prices or moves an answer.
 */

import { aircraftName } from "../airlines/aircraft-families";
import type { AirlineConfig } from "../airlines/registry";
import { inTravelOrder } from "../client/flight-answer";
import type { ScopedReader } from "../database/reader";
import { DAY_SEC } from "../database/sql/windows";
import {
  flownPairs,
  legStoppedAt,
  legsFlownNow,
  predictLeg,
  predictLegDraws,
  soleLeg,
  unseenSinceMove,
} from "../scripts/starlink-predictor";
import { toIata } from "../utils/airport-code";
import { airportLocalDate } from "../utils/airport-tz";
import { resolveTailVerdict } from "./flight-verdict";
import { legLeftWithMove } from "./moved-plan";

/** Rows a page lists: enough to count at a glance, few enough to read on a phone. */
export const LATEST_FLIGHTS_SHOWN = 8;
/** A number's legs read, most flown first: a through flight has two or three. */
const LEGS_READ = 3;

export interface LatestFlight {
  /** Origin-local date of the departure. */
  date: string;
  origin: string;
  destination: string;
  tail: string;
  /** Display name ("737-800"); null where we hold no type for the plane. */
  type: string | null;
  /** The plane has Starlink now, by the one equipped test. */
  starlink: boolean;
  /** It is counted on a listing our checks haven't verified: "Probably". */
  probably?: true;
  /** We last saw it on the flight too long before departure to say it flew
   * (seenNearDeparture, where the dated page says "was assigned" at most). */
  assigned?: true;
  /** Neither a yes nor a no: it is on the sheet's list and doesn't count, and
   * its own page says "Not confirmed", as among the next departures; or we hold
   * neither its type nor a reading of its Wi-Fi. */
  unconfirmed?: true;
  /** With `unconfirmed`, for a plane that no list names: whether a check of
   * ours has read it, without settling. Its words must not hint at Starlink. */
  reads?: "none" | "unsettled";
}

/** One flight ("leg") of a number that may cover several. */
export interface CoveredFlight {
  origin: string;
  destination: string;
}

/** The log keeps a leg about a week: a route seen since then is as current. */
const ROUTE_CURRENT_SEC = 7 * DAY_SEC;

type Route = { departure_airport: string; arrival_airport: string };

export const samePair = (a: CoveredFlight, b: CoveredFlight) =>
  a.origin === b.origin && a.destination === b.destination;

/**
 * Whether a number has left a flight it was last seen on at `last`: it stopped
 * for good (legStoppedAt), or one of the number's `others` took its place. That
 * one began after it, and doesn't carry on from it or into it.
 */
export function legLeft(
  reader: ScopedReader,
  flightNumber: string,
  leg: CoveredFlight,
  last: number,
  others: readonly CoveredFlight[],
  nowSec: number
): boolean {
  const { origin, destination } = leg;
  if (legStoppedAt(reader, flightNumber, origin, destination, nowSec)?.mayReturn === false)
    return true;
  return others.some(
    (o) =>
      (predictLegDraws(reader, flightNumber, o.origin, o.destination, nowSec)?.[0]?.t ?? 0) >
        last &&
      o.origin !== destination &&
      o.destination !== origin
  );
}

/**
 * The flights a number covers now, in flying order: the legs its page opens
 * on (legsFlownNow), then a route seen this week that the log's week doesn't
 * hold. A count of the number's past flights has to say which of them it is of.
 */
export function flightsCovered(
  reader: ScopedReader,
  flightNumber: string,
  routes: ReadonlyArray<Route & { times: number; last_seen_at: number | null }>,
  nowSec: number
): CoveredFlight[] {
  const covered: CoveredFlight[] = legsFlownNow(reader, flightNumber, nowSec).map((l) => ({
    origin: toIata(l.origin),
    destination: toIata(l.destination),
  }));
  const flown = [...covered];
  const logged = new Set(flownPairs(reader, flightNumber, nowSec));
  for (const r of routes) {
    const leg = { origin: toIata(r.departure_airport), destination: toIata(r.arrival_airport) };
    const seen = r.last_seen_at ?? 0;
    // Seen once, it may be a diversion; a time ahead of now is a corrupt row.
    if (r.times < 2 || seen > nowSec || seen < nowSec - ROUTE_CURRENT_SEC) continue;
    if (legLeftWithMove(reader, flightNumber, leg, nowSec)) continue;
    if (covered.some((c) => samePair(c, leg))) continue;
    // Held, and still not among the legs flown now: the number has left it, or
    // it is a one-off, or a flight of one weekday beside the everyday one.
    if (logged.has(`${leg.origin}-${leg.destination}`)) continue;
    // Known from days before the log's week alone, which says no more than that
    // nobody looked it up since.
    const last = predictLegDraws(reader, flightNumber, leg.origin, leg.destination, nowSec)?.at(-1);
    if (
      last &&
      (unseenSinceMove(reader, leg.origin, last.t, nowSec) ||
        legLeft(reader, flightNumber, leg, last.t, flown, nowSec))
    )
      continue;
    covered.push(leg);
  }
  return inTravelOrder(covered);
}

/** The plane's own page says "Not confirmed", or it is being fitted and no
 * reading of ours speaks against it. */
const listingWaits = (reader: ScopedReader, tail: string, nowSec: number) =>
  reader.getUnconfirmedListing(tail, nowSec) !== null ||
  (reader.assignedTails.getStarlinkPlaneByTail(tail)?.held === 1 &&
    resolveTailVerdict(reader, tail, nowSec, false).hasStarlink === null);

export function latestFlights(
  reader: ScopedReader,
  cfg: AirlineConfig,
  flightNumber: string,
  legs: ReadonlyArray<Route>,
  nowSec: number,
  /** Those of the number's flights now that were asked about. The route cache
   * behind `legs` can lack one: it held UA837's NRT-KHH and not its SFO-NRT. */
  covered: readonly CoveredFlight[] = []
): LatestFlight[] {
  // Only an airline whose odds come from the number's own departures: for the
  // rest, a list of planes would sit beside a figure it didn't make.
  if (!cfg.flightHistoryModel) return [];
  const seen = new Set<string>();
  const unverified = reader.getUnverifiedTails();
  const unread = reader.getUnreadUntypedTails();
  const rows: Array<LatestFlight & { t: number }> = [];
  const pairs = [
    ...legs.slice(0, LEGS_READ).map((l) => ({
      origin: toIata(l.departure_airport),
      destination: toIata(l.arrival_airport),
    })),
    ...covered,
  ];
  for (const { origin, destination } of pairs) {
    const pair = `${origin}-${destination}`;
    if (seen.has(pair)) continue;
    seen.add(pair);
    for (const d of predictLegDraws(reader, flightNumber, origin, destination, nowSec) ?? []) {
      if (d.t > nowSec) continue;
      rows.push({
        t: d.t,
        date: airportLocalDate(origin, d.t) ?? new Date(d.t * 1000).toISOString().slice(0, 10),
        origin,
        destination,
        tail: d.tail,
        type: d.type ? aircraftName(d.type) : null,
        starlink: d.equipped,
        ...(d.assigned ? { assigned: true as const } : {}),
        ...(d.equipped && unverified.has(d.tail) ? { probably: true as const } : {}),
      });
    }
  }
  rows.sort((a, b) => b.t - a.t);
  // Each flight's newest departure first of all: eight of one flown twice a
  // day would leave no row for another flown on some days.
  const newest = new Set(covered.map((c) => rows.find((r) => samePair(r, c))));
  const shown = [...rows.filter((r) => newest.has(r)), ...rows.filter((r) => !newest.has(r))]
    .slice(0, LATEST_FLIGHTS_SHOWN)
    .sort((a, b) => b.t - a.t);
  const checked = reader.getLastCheckTimes(
    shown.filter((r) => unread.has(r.tail)).map((r) => r.tail)
  );
  return shown.map(({ t: _, ...row }) => {
    if (row.starlink) return row;
    if (listingWaits(reader, row.tail, nowSec)) return { ...row, unconfirmed: true };
    if (!unread.has(row.tail)) return row;
    return { ...row, unconfirmed: true, reads: checked.has(row.tail) ? "unsettled" : "none" };
  });
}

/**
 * Whether the number's odds are priced from one leg's own departures, the
 * ones the list shows: the one leg the ask is priced on (soleLeg, the same
 * choice predictLegOrFlight makes). Otherwise (a through flight, priced from
 * all its legs together; an end on none of its legs, or on several; a leg
 * with too few departures) the list, read from the number's most-seen
 * routes, may not be what the odds weigh. Nor where it reaches back past the
 * move that gave the number its route: those odds start there.
 */
export function oddsFromLatestFlights(
  reader: ScopedReader,
  cfg: AirlineConfig,
  flightNumber: string,
  leg: { origin?: string; destination?: string } | undefined,
  nowSec: number,
  listed: readonly LatestFlight[] = []
): boolean {
  if (!cfg.flightHistoryModel) return false;
  const pair = soleLeg(reader, flightNumber, leg?.origin, leg?.destination, nowSec);
  if (!pair) return false;
  const odds = predictLeg(reader, flightNumber, pair.origin, pair.destination, nowSec);
  const since = odds?.new_route_since;
  return odds?.basis === "leg_history" && (!since || listed.every((f) => f.date >= since));
}
