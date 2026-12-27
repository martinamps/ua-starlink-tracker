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

/** Null where the page's usual sentence is short already. `names`: the airline's. */
export function briefAnswer(flight: FlightFacts, names: readonly string[]): string | null {
  const rule = flight.typeRule;
  if (!rule?.brief || flight.prediction?.n_observations) return null;
  if (rule.probability === null) return rule.brief;
  const fn = flight.flightNumber;
  // The words of every day's own page. Not "usually flies planes without
  // Starlink": that can rest on two sightings.
  if (rule.probability <= 0) return `Not yet for ${fn}: ${midLine(rule.brief, names)}`;
  return `${aircraftChance(rule.probability, fn)}. ${rule.brief}`;
}

/** The page's opening with no departure to lead with. */
export function briefOpening(
  flight: FlightFacts,
  timing: AircraftTiming,
  airlineName: string,
  names: readonly string[]
): string | null {
  const brief = briefAnswer(flight, names);
  return brief && `${brief} ${chooseDayLine(timing, airlineName)}`;
}

/** otherDatesLine, beside the answer for one departure. */
export function briefOtherDates(flight: FlightFacts, names: readonly string[]): string | null {
  const brief = briefAnswer(flight, names);
  if (!brief) return null;
  const { probability, brief: rest } = flight.typeRule ?? {};
  return `On other dates: ${probability === 0 ? `not yet. ${rest}` : midLine(brief, names)}`;
}
