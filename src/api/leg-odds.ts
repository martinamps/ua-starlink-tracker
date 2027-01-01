/**
 * The odds of each leg of a number that flies several in a day, as each leg's
 * own page gives them (client/leg-odds.ts). The number's page and its calendar
 * entry both read them here, so the two can't tell its legs apart differently.
 */

import type { AirlineConfig } from "../airlines/registry";
import { type DayLeg, inTravelOrder } from "../client/flight-answer";
import type { LegOdds } from "../client/leg-odds";
import type { ScopedReader } from "../database/reader";
import { fliesInstead, leftSinceListed, legsFlownNow } from "../scripts/starlink-predictor";
import { error as logError } from "../utils/logger";
import { legPairKey, normalizeAirportCode, ownPageOdds } from "./check-flight-core";

type Pair = { origin: string; destination: string };
type OwnOdds = Pick<LegOdds, "n_observations" | "usual" | "fewNote"> & { probability: number };

/** A leg by the codes its own page reads, and by those of our records: a
 * renamed airport has two. */
type FlownLeg = Pair & { logged: Pair };

/** A leg's odds for a date, as its own page gives them. Undefined where the
 * number has left the leg by then with the airline's move of many of them, or
 * flies another route in its place on that weekday. */
export function legOddsOn(
  cfg: AirlineConfig,
  reader: ScopedReader,
  date: string,
  flightNumber: string,
  { logged, ...leg }: FlownLeg,
  now: number
): ReturnType<typeof ownPageOdds> | undefined {
  const pair = `${logged.origin}-${logged.destination}`;
  if (leftSinceListed(reader, flightNumber, pair, date, now)) return undefined;
  if (fliesInstead(reader, flightNumber, pair, date, now)) return undefined;
  return ownPageOdds(cfg, reader, date, flightNumber, leg, now);
}

/** The legs the number flies now, in travel order, each priced by `price`,
 * without those it gives undefined for. None for a number with one leg, or
 * where they can't be read: the number's own figure stands without its legs'. */
export async function pricedLegs(
  reader: ScopedReader,
  flightNumber: string,
  now: number,
  price: (leg: FlownLeg) => OwnOdds | null | undefined | Promise<OwnOdds | null>
): Promise<LegOdds[]> {
  try {
    // By the codes its own page reads: a renamed airport's two are one.
    const legs = legsFlownNow(reader, flightNumber, now)
      .map((l) => ({
        origin: normalizeAirportCode(l.origin) ?? l.origin,
        destination: normalizeAirportCode(l.destination) ?? l.destination,
        logged: l,
      }))
      .filter((l, i, all) => all.findIndex((o) => legPairKey(o) === legPairKey(l)) === i);
    if (legs.length < 2) return [];
    const priced: LegOdds[] = [];
    for (const leg of legs) {
      const own = await price(leg);
      if (own === undefined) continue;
      priced.push({
        origin: leg.origin,
        destination: leg.destination,
        probability: own?.probability ?? null,
        n_observations: own?.n_observations ?? 0,
        ...(own && "usual" in own ? { usual: own.usual } : {}),
        ...(own && "fewNote" in own ? { fewNote: own.fewNote } : {}),
      });
    }
    return priced.length < 2 ? [] : inTravelOrder(priced);
  } catch (err) {
    logError(`Leg odds failed for ${flightNumber}`, err);
    return [];
  }
}

/**
 * The legs beside a yes with the odds the page's row gives each whose plane we
 * don't know: the answer's own (`day`), or, where that leaves them out, those
 * of a leg at 0% or 100%.
 */
export async function withRowOdds(
  cfg: AirlineConfig,
  reader: ScopedReader,
  date: string,
  flightNumber: string,
  beside: readonly DayLeg[],
  day: readonly DayLeg[],
  now: number
): Promise<DayLeg[]> {
  const told: DayLeg[] = [];
  for (const l of beside) {
    const open = !l.tail && !l.cancelled && !l.left && !l.over;
    const held = open ? day.find((d) => legPairKey(d) === legPairKey(l))?.odds : undefined;
    const own =
      open && !held && cfg.flightHistoryModel
        ? await ownPageOdds(cfg, reader, date, flightNumber, l, now)
        : null;
    const odds =
      held ?? (own && { probability: own.probability, n_observations: own.n_observations });
    told.push(odds ? { ...l, odds } : l);
  }
  return told;
}
