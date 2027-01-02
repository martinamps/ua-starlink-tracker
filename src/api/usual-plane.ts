/**
 * The plane a flight nearly always gets, where none of its type has Starlink:
 * the pages say "Unlikely" and why in place of its odds (client/usual-plane.ts).
 * The odds themselves, the check endpoints, the assistants' tools and the
 * calendar entries are left as they are.
 */
import { aircraftName } from "../airlines/aircraft-families";
import type { AirlineConfig } from "../airlines/registry";
import type { LegOdds } from "../client/leg-odds";
import type { UsualPlane } from "../client/usual-plane";
import type { DatedAnswer } from "../components/check-flight/types";
import { monthDay } from "../components/ui/format";
import type { ScopedReader } from "../database/reader";
import { unixNow } from "../database/sql/windows";
import {
  MIN_LEG_PROBABILITY,
  USUAL_PLANE_DAYS,
  type UsualFamilies,
  askedLegs,
  oddsSubfleet,
  usualPlaneWithout,
} from "../scripts/starlink-predictor";
import { orList } from "../utils/airport-aliases";
import { article } from "../utils/grammar";
import { error as logError } from "../utils/logger";

type Pair = { origin: string; destination: string };
type Ends = { origin?: string | null; destination?: string | null };

const worded = (legs: ReadonlyArray<UsualFamilies & Pair>, nowSec: number): UsualPlane => {
  const sum = (count: (l: UsualFamilies) => number) => legs.reduce((n, l) => n + count(l), 0);
  const [{ since, origin, destination }] = legs;
  const types = [...new Set(legs.flatMap((l) => l.families.map(aircraftName)))];
  const when = since ? `since ${monthDay(since, nowSec)}` : `in the last ${USUAL_PLANE_DAYS} days`;
  return {
    plane: `${article(types[0])} ${orList(types)}`,
    seen: sum((l) => l.seen),
    without: sum((l) => l.without),
    span: legs.length === 1 ? `from ${origin} to ${destination} ${when}` : when,
    ...(legs.some((l) => l.mayChange) ? { may_change: true } : {}),
  };
};

/** Best-effort: without it a page shows the odds. Null too where the airline
 * has said that planes with Starlink start flying the route (oddsSubfleet):
 * the odds then stand with the note that says so. */
function familiesOn(
  reader: ScopedReader,
  flightNumber: string,
  { origin, destination }: Pair,
  date: string | null,
  nowSec: number
): (UsualFamilies & Pair) | null {
  try {
    const usual = usualPlaneWithout(reader, flightNumber, origin, destination, date, nowSec);
    return usual && !oddsSubfleet(reader, flightNumber, origin, destination, date, nowSec)
      ? { ...usual, origin, destination }
      : null;
  } catch (err) {
    logError(`Usual plane failed for ${flightNumber} ${origin}-${destination}`, err);
    return null;
  }
}

/** For one route of a number, on `date` or with none asked. */
export function usualPlaneOn(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  leg: Pair,
  date: string | null,
  nowSec: number = unixNow()
): UsualPlane | null {
  if (!cfg.flightHistoryModel) return null;
  const usual = familiesOn(reader, flightNumber, leg, date, nowSec);
  return usual && worded([usual], nowSec);
}

/** For a number as its page is asked about it: the one leg, or all it flies,
 * where it is true of each. */
export function usualPlaneFor(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  leg: Ends | undefined,
  date: string | null,
  nowSec: number = unixNow()
): UsualPlane | null {
  if (!cfg.flightHistoryModel) return null;
  const legs = askedLegs(reader, flightNumber, leg?.origin, leg?.destination, nowSec, date);
  const each = legs.map((l) => familiesOn(reader, flightNumber, l, date, nowSec));
  const known = each.filter((l) => l !== null);
  return known.length > 0 && known.length === each.length ? worded(known, nowSec) : null;
}

/** The legs' own odds, each with its usual plane where that answers for it. */
export const withUsualPlanes = (
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  legs: readonly LegOdds[],
  date: string | null,
  nowSec: number = unixNow()
): LegOdds[] =>
  legs.map((l) => {
    const usualPlane =
      l.probability === null ? null : usualPlaneOn(cfg, reader, flightNumber, l, date, nowSec);
    return usualPlane ? { ...l, usualPlane } : l;
  });

/** As much of a planner's trip as its words go by. */
interface Trip {
  coverage: "full" | "partial";
  legs: Array<{
    flight_number: string;
    route: string;
    probability: number;
    confirmed?: boolean;
    date?: string;
    seen_on_date?: boolean;
  }>;
}

/**
 * The planner's trips with the usual plane of each leg whose own page says
 * "Unlikely", and those that rest on such a leg after the rest: a trip with
 * Starlink "on every flight" promises what one of its flights hardly ever has.
 */
export function withUsualPlaneLegs<T extends Trip>(
  cfg: AirlineConfig,
  reader: ScopedReader,
  trips: readonly T[],
  day: string | null,
  nowSec: number = unixNow()
): T[] {
  return trips
    .map((trip) => {
      const legs = trip.legs.map((leg) => {
        const [origin, destination] = leg.route.split("-");
        const assigned = leg.confirmed || leg.seen_on_date === true;
        const usual =
          assigned || !origin || !destination
            ? null
            : usualPlaneOn(
                cfg,
                reader,
                leg.flight_number,
                { origin, destination },
                leg.date ?? day,
                nowSec
              );
        return usual ? { ...leg, usual_plane: usual } : leg;
      });
      const rests = legs.some((l, i) => l !== trip.legs[i] && l.probability >= MIN_LEG_PROBABILITY);
      return { trip: { ...trip, legs }, rests };
    })
    .sort((a, b) => Number(a.rests) - Number(b.rests))
    .map(({ trip }) => trip);
}

/** A dated answer with the words for what its page would else give odds of:
 * the whole ask, and each leg of the day whose plane we don't know. */
export function withUsualPlane(
  cfg: AirlineConfig,
  reader: ScopedReader,
  dated: DatedAnswer,
  nowSec: number = unixNow()
): DatedAnswer {
  const { flightNumber, date, leg, body, dayLegs = [] } = dated;
  const whole =
    body.prediction && typeof body.hasStarlink !== "boolean"
      ? usualPlaneFor(cfg, reader, flightNumber, leg, date, nowSec)
      : null;
  const open = [
    ...dayLegs.filter((l) => l.starlink === null),
    ...(body.legs ?? []).filter((l) => l.hasStarlink === null),
  ];
  const byLeg = Object.fromEntries(
    open.flatMap((l) => {
      const usual = usualPlaneOn(cfg, reader, flightNumber, l, date, nowSec);
      return usual ? [[`${l.origin}-${l.destination}`, usual]] : [];
    })
  );
  return {
    ...dated,
    ...(whole ? { usualPlane: whole } : {}),
    ...(Object.keys(byLeg).length > 0 ? { usualPlanes: byLeg } : {}),
  };
}
