/**
 * Dates an airline published for one aircraft family, beside the fleet-wide
 * targets in src/airlines/targets.ts. Same sourcing rule: a statement read in
 * full, with the day it was made. A family with no entry here falls back to
 * the airline's fleet-wide target only.
 */

import { aircraftPageForFamily } from "../airlines/aircraft-pages";
import { rolloutTargets } from "../airlines/targets";
import { conversionFrom } from "../airlines/type-conversions";
import { FLEET, type PublishedTarget } from "./pace";

const UA_WIDEBODY_2026_06_22 = {
  title: "United press release, first Starlink widebody (PR Newswire)",
  url: "https://www.prnewswire.com/news-releases/united-accelerates-starlink-wi-fi-rollout-with-first-widebody-transatlantic-flight-302806746.html",
};

const FAMILY_TARGETS: Record<
  string,
  ReadonlyArray<{ families: readonly string[]; target: PublishedTarget }>
> = {
  UA: [
    {
      // "The entire widebody fleet is expected to have it by the following
      // summer" (release of 2026-06-22). Summer is read to its last day.
      families: ["B767", "B777", "B787"],
      target: {
        label: "Entire widebody fleet equipped by summer 2027",
        deadline: "2027-09-22",
        statedOn: "2026-06-22",
        says: "its entire widebody fleet by summer 2027",
        source: UA_WIDEBODY_2026_06_22,
      },
    },
  ],
};

/**
 * The airline's published dates that apply to `family` (FLEET for the whole
 * airline). "Every aircraft" applies to each type and the fleet; a count
 * ("more than 880") only to the fleet. A share of a fleet that isn't our
 * roster (Alaska's half of the merged fleet) is left out, not resolved here.
 */
export function publishedTargets(airline: string, family: string): PublishedTarget[] {
  const out: PublishedTarget[] = (FAMILY_TARGETS[airline] ?? [])
    .filter((e) => e.families.includes(family))
    .map((e) => e.target);
  // A type being rebuilt as another gets no Starlink under its own name, so no
  // pace of its own is owed to the fleet-wide date.
  if (conversionFrom(airline, family)) return out;
  // Nor for one it plans to retire: an aircraft that leaves needs no install,
  // and the airline hasn't said how many of these will be left to fit.
  if (aircraftPageForFamily(airline, family)?.retiring) return out;
  for (const t of rolloutTargets(airline)) {
    const base = { label: t.label, deadline: t.deadline, statedOn: t.statedOn, source: t.source };
    // Only a year-end deadline, or one stored in the airline's own words
    // ("mid-2028"), has a plain reading to put in the airline's mouth, and none
    // at all where the whole statement's words are stored: those are quoted
    // instead.
    const yearEnd = t.deadline.match(/^(\d{4})-12-31$/)?.[1];
    const by = t.deadlineSaid ?? (yearEnd && `the end of ${yearEnd}`);
    if (t.fractionOfTracked === 1 && !t.fractionSpans && !t.statedFleet)
      out.push(
        t.statedWords
          ? { ...base, statedWords: t.statedWords }
          : by
            ? { ...base, says: `every aircraft by ${by}` }
            : base
      );
    else if (family === FLEET && t.count !== undefined) out.push({ ...base, count: t.count });
  }
  return out;
}
