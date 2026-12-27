/**
 * The undated page's answer for a flight priced from the aircraft seen on it,
 * in two short sentences: the odds, then what they rest on. usualAnswer's
 * sentence is the whole account ("We name 12 of them by tail. That leaves none
 * connected among the 8 we don't name."), which a reader with a day to choose
 * could not follow. The page keeps it, folded, in the flight's history
 * (fact-blocks.tsx); share pictures, search descriptions and the APIs keep
 * their own words.
 */
import { type AircraftTiming, chooseDayLine } from "../../airlines/aircraft-timing";
import type { FlightFacts } from "./types";
import { aircraftChance, midLine } from "./usual";

/** Null where the page's usual sentence is short already. */
export function briefAnswer(flight: FlightFacts): string | null {
  const rule = flight.typeRule;
  if (!rule?.brief || flight.prediction?.n_observations) return null;
  if (rule.probability === null) return rule.brief;
  const fn = flight.flightNumber;
  const odds =
    rule.probability <= 0
      ? `${fn} usually flies planes without Starlink`
      : aircraftChance(rule.probability, fn);
  return `${odds}. ${rule.brief}`;
}

/** The page's opening with no departure to lead with. */
export function briefOpening(
  flight: FlightFacts,
  timing: AircraftTiming,
  airlineName: string
): string | null {
  const brief = briefAnswer(flight);
  return brief && `${brief} ${chooseDayLine(timing, airlineName)}`;
}

/** otherDatesLine, beside the answer for one departure. `names`: the airline's. */
export function briefOtherDates(flight: FlightFacts, names: readonly string[]): string | null {
  const brief = briefAnswer(flight);
  return brief && `On other dates: ${midLine(brief, names)}`;
}
