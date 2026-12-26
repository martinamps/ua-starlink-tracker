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
import type { ScopedReader } from "../database/reader";
import { predictLeg, predictLegDraws, soleLeg } from "../scripts/starlink-predictor";
import { toIata } from "../utils/airport-code";
import { airportLocalDate } from "../utils/airport-tz";
import { resolveTailVerdict } from "./flight-verdict";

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
   * (flownConfirmed, where the dated page "can't confirm which plane flew"). */
  assigned?: true;
  /** It is on the sheet's list and doesn't count, and its own page says "Not
   * confirmed": neither a yes nor a no, as among the next departures. */
  unconfirmed?: true;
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
  legs: ReadonlyArray<{ departure_airport: string; arrival_airport: string }>,
  nowSec: number
): LatestFlight[] {
  // Only an airline whose odds come from the number's own departures: for the
  // rest, a list of planes would sit beside a figure it didn't make.
  if (!cfg.flightHistoryModel) return [];
  const seen = new Set<string>();
  const unverified = reader.getUnverifiedTails();
  const rows: Array<LatestFlight & { t: number }> = [];
  for (const leg of legs.slice(0, LEGS_READ)) {
    const origin = toIata(leg.departure_airport);
    const destination = toIata(leg.arrival_airport);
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
  return rows
    .sort((a, b) => b.t - a.t)
    .slice(0, LATEST_FLIGHTS_SHOWN)
    .map(({ t: _, ...row }) =>
      !row.starlink && listingWaits(reader, row.tail, nowSec) ? { ...row, unconfirmed: true } : row
    );
}

/**
 * Whether the number's odds are priced from one leg's own departures, the
 * ones the list shows: the one leg the ask is priced on (soleLeg, the same
 * choice predictLegOrFlight makes). Otherwise (a through flight, priced from
 * all its legs together; an end on none of its legs, or on several; a leg
 * with too few departures) the list, read from the number's most-seen
 * routes, may not be what the odds weigh.
 */
export function oddsFromLatestFlights(
  reader: ScopedReader,
  cfg: AirlineConfig,
  flightNumber: string,
  leg: { origin?: string; destination?: string } | undefined,
  nowSec: number
): boolean {
  if (!cfg.flightHistoryModel) return false;
  const pair = soleLeg(reader, flightNumber, leg?.origin, leg?.destination, nowSec);
  if (!pair) return false;
  return (
    predictLeg(reader, flightNumber, pair.origin, pair.destination, nowSec)?.basis === "leg_history"
  );
}
