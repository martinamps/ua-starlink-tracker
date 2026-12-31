/**
 * Wording for "which airline on this route", shared by the hub's comparison
 * box and the assistants' answer so the two never phrase it differently. No
 * JSX: a browser bundle imports it.
 */
import type { RouteCompareResult, SubfleetBreakdown } from "../scripts/starlink-predictor";
import { approxFleetPct, probPct, probPhrase } from "./ui/format";

/** Two airlines this many points apart, as printed, are "about even". */
const EVEN_POINTS = 5;

/** "Expect Starlink on about 55% of United's flights here". `ownPlanes`: the
 * flights a partner's planes fly under its numbers were left out. */
export function expectedShare(shortName: string, average: number, ownPlanes: boolean): string {
  const flights = ownPlanes
    ? `flights on ${shortName}'s own planes here`
    : `${shortName}'s flights here`;
  if (average <= 0) return `Expect no Starlink on ${flights}`;
  const share = average < 1 ? `${probPhrase(average)} of` : "all of";
  return `Expect Starlink on ${share} ${ownPlanes ? "the " : ""}${flights}`;
}

/** Leads the kinds of plane under an airline: their shares are of every plane
 * of the kind, wherever it flies, and never of this route's flights. */
export const KINDS_LEAD = "Fleet-wide, by kind of plane";

/** "Mainline (737/787, AS1-799 and AS1300-1999)": the kind and its numbers in one bracket. */
function kindWithNumbers({ label, hint }: SubfleetBreakdown): string {
  if (!hint) return label;
  const numbers = hint.replace(/, (?=[^,]*$)/, " and ");
  return label.endsWith(")") ? `${label.slice(0, -1)}, ${numbers})` : `${label} (${numbers})`;
}

/** Each kind and its share: "Regional E175 (AS2000-2599): ~100%; Mainline (737/787): ~16%". */
export function kindShares(breakdown: readonly SubfleetBreakdown[]): string {
  return breakdown.map((b) => `${kindWithNumbers(b)}: ${approxFleetPct(b.pct)}`).join("; ");
}

type Compared = Pick<RouteCompareResult, "kind" | "probability" | "flightsAverage"> & {
  shortName?: string;
};

/**
 * A sentence per run of airlines too close to call, each within EVEN_POINTS
 * of the first in its run. Read from a ranked list. An airline whose place
 * rests on the middle of a range takes no part: it is not known that well.
 */
export function aboutEven(ranked: readonly Compared[]): string[] {
  const known = ranked.flatMap((r) => {
    const share = r.kind === "type_rule" ? r.probability : r.flightsAverage;
    return share === undefined || !r.shortName ? [] : [{ name: r.shortName, pct: probPct(share) }];
  });
  const runs: (typeof known)[] = [];
  for (const a of known) {
    const run = runs.at(-1);
    if (run && run[0].pct - a.pct <= EVEN_POINTS) run.push(a);
    else runs.push([a]);
  }
  return runs
    .filter((run) => run.length > 1)
    .map((run) => {
      const names = run.map((a) => a.name);
      const all = `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
      return `${all} are about even here, within ${EVEN_POINTS} points of each other.`;
    });
}
