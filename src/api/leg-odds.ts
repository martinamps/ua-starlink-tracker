/**
 * The odds of each leg of a number that flies several in a day, as each leg's
 * own page gives them (client/leg-odds.ts). The number's page and its calendar
 * entry both read them here, so the two can't tell its legs apart differently.
 */

import type { AirlineConfig } from "../airlines/registry";
import { type DayLeg, inTravelOrder, legOddsRows, oddsBasis } from "../client/flight-answer";
import { type LegOdds, coversFlights } from "../client/leg-odds";
import { flightLabel, lowerFirst } from "../components/ui/format";
import type { ScopedReader } from "../database/reader";
import { unassignedNote } from "../outlook/unassigned-odds";
import { legsFlownNow, offLegOn } from "../scripts/starlink-predictor";
import type { LegsForecast } from "../utils/ics";
import { error as logError } from "../utils/logger";
import {
  type CancelledLeg,
  type FlightVerdict,
  legPairKey,
  normalizeAirportCode,
  ownPageOdds,
} from "./check-flight-core";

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
  if (offLegOn(reader, flightNumber, pair, date, now)) return undefined;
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

/**
 * The odds leg by leg, on a number whose page gives them so: the same rows, in
 * place of a figure that is true of none of its legs. Undefined where the page
 * gives the one figure.
 */
export async function legsForecast(
  cfg: AirlineConfig,
  reader: ScopedReader,
  {
    normalized: fn,
    pred,
    unassigned,
  }: Pick<Extract<FlightVerdict, { kind: "prediction" }>, "normalized" | "pred" | "unassigned">,
  date: string,
  cancelled: readonly CancelledLeg[],
  now: number,
  rest: string | null
): Promise<LegsForecast | undefined> {
  if (!cfg.flightHistoryModel || pred.n_observations === 0) return undefined;
  const legs = await pricedLegs(reader, fn, now, (l) => legOddsOn(cfg, reader, date, fn, l, now));
  const rows = legOddsRows(pred.probability, legs, cancelled);
  if (!rows) return undefined;
  return {
    rows: rows.map((row, i) => {
      const { probability, n_observations } = legs[i];
      const odds = row.note === "chance" && probability !== null;
      return {
        ...row,
        brief: odds ? flightLabel(probability, n_observations) : lowerFirst(row.word),
      };
    }),
    basis: unassigned
      ? unassignedNote(unassigned, cfg.shortName)
      : (rest ?? oddsBasis(pred.n_observations, pred.n_planned ?? 0, fn, true)),
  };
}

/** The same rows in one sentence, for an answer that has room for no list. */
export const legsSentence = (fn: string, { rows }: LegsForecast): string =>
  `${coversFlights(fn, rows)} Each has its own odds: ${rows.map((l) => `${l.origin} → ${l.destination} ${l.brief}`).join(", ")}.`;
