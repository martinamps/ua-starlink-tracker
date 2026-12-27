/**
 * Each airline's stated count of aircraft with Starlink, date by date: the
 * points /airlines draws as lines.
 *
 * A point is a count one dated fact of the airline's entry states, with that
 * fact's source. Nothing here is worked out: no sum over aircraft types, no
 * share turned into a number, no count of this site's. Three places feed it:
 *
 *  - the entry's `statedCount`, its newest count, read through `statedLead`;
 *  - a fact's `officialFleetCount`, kept on a fact after it is superseded;
 *  - EARLIER_COUNTS below, for a count that neither of those still carries.
 *
 * To keep a count once a newer one replaces it: when an entry's `statedCount`
 * moves on to a later fact, add the count it held to EARLIER_COUNTS, naming
 * its fact as `statedCount` did. The fact itself stays in the entry, marked
 * superseded, so the count keeps its words, its date and its source.
 *
 * Left out on purpose: a count of one aircraft type on a day another type
 * also had Starlink (Emirates' "25 Boeing 777-300ER", its "33 Boeing 777 and
 * three A380s"), Alaska's and Hawaiian's per-type charts, a count with no
 * date of its own (Korean Air and Asiana's 42), one airline's count under a
 * line for two (the four Korean Air began with, while Asiana had ten), and a
 * count from months before the first line begins where the airline has stated
 * none since (WestJet's 100th aircraft in October 2025, JSX's 40 in 2023).
 */

import { fmt, longDate } from "../components/ui/format";
import { statedLead, statesCount } from "./published-count";
import { AIRLINE_FACTS, type AirlineFactsEntry, type RolloutFact } from "./rollout-facts";

export interface EarlierCount {
  count: number;
  /** The fact gives the count as a floor ("more than 560"). */
  atLeast?: true;
  /** The day the count held, where the fact's own words name one that is not
   * the fact's date (half-year results published in November giving the
   * count "as of September 30"). Absent, the fact's date. */
  on?: string;
  /** Whose page the fact cites, set by what that page is. */
  by: "airline" | "report";
  /** What the fact leaves open about the count under this line's name, in
   * this site's words, shown with the point. */
  note?: string;
  fact: { asOf: string; opens: string };
}

export const EARLIER_COUNTS: Readonly<Record<string, readonly EarlierCount[]>> = {
  united: [
    {
      count: 450,
      by: "airline",
      fact: { asOf: "2026-07-15", opens: "Starlink is on 450 United mainline" },
    },
    {
      count: 560,
      atLeast: true,
      by: "airline",
      fact: { asOf: "2026-09-17", opens: "Starlink is now active on more than 560" },
    },
    {
      count: 640,
      atLeast: true,
      by: "airline",
      fact: { asOf: "2026-10-20", opens: "United says Starlink is installed on more than 640" },
    },
  ],
  emirates: [
    {
      count: 53,
      by: "report",
      fact: { asOf: "2026-09-16", opens: "Emirates is rolling out Starlink across its fleet" },
    },
    {
      count: 57,
      on: "2026-09-30",
      by: "airline",
      fact: { asOf: "2026-11-05", opens: "Emirates' Starlink-installed fleet stood at 57" },
    },
    {
      count: 65,
      by: "report",
      fact: {
        asOf: "2026-10-26",
        opens: "In October 2026, Emirates had Starlink on 65 aircraft",
      },
    },
    {
      count: 74,
      by: "airline",
      fact: { asOf: "2026-11-19", opens: "Starlink Wi-Fi is now on 74 Emirates aircraft" },
    },
  ],
  "korean-air": [
    {
      count: 15,
      by: "airline",
      note: "Korean Air did not say whether Asiana's aircraft are among them",
      fact: { asOf: "2026-10-26", opens: "Korean Air said equipment had been fitted on 15" },
    },
  ],
  southwest: [
    {
      count: 47,
      by: "report",
      fact: {
        asOf: "2026-10-15",
        opens: "Southwest Airlines expects to install Starlink on every aircraft",
      },
    },
  ],
  zipair: [
    {
      count: 8,
      by: "report",
      fact: { asOf: "2026-05-08", opens: "ZIPAIR announced that it had finished fitting" },
    },
  ],
};

export interface CountPoint {
  count: number;
  atLeast: boolean;
  /** The day the count held, YYYY-MM-DD. */
  on: string;
  by: "airline" | "report";
  /** EarlierCount.note. */
  note?: string;
  source: RolloutFact["source"];
}

export interface CountSeries {
  slug: string;
  /** The airline the counts are credited to, as its line is named. */
  name: string;
  /** A shorter name for a phone's plot, where the whole one leaves the lines
   * too little room. */
  short?: string;
  /** Oldest first, one per day. Never empty. */
  points: CountPoint[];
}

const WHOLE_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Whether `text` gives `n` as a floor: "more than 560", "over 100". */
export function statesFloor(text: string, n: number): boolean {
  return new RegExp(`\\b(?:more than|over|at least) ${fmt(n)}(?![\\d,%]|\\.\\d)`).test(text);
}

/**
 * The fact an earlier count names, or null where it no longer stands as
 * named: a dated fact of the entry that opens with those words, states that
 * number (as a floor where the count is one), and names the count's own day
 * in its words where that day is not the fact's date.
 */
export function earlierCountFact(
  entry: Pick<AirlineFactsEntry, "facts">,
  held: EarlierCount
): RolloutFact | null {
  const fact = entry.facts.find(
    (f) => f.asOf === held.fact.asOf && f.fact.startsWith(held.fact.opens)
  );
  if (!fact || !WHOLE_DAY.test(held.on ?? held.fact.asOf)) return null;
  if (!(held.atLeast ? statesFloor : statesCount)(fact.fact, held.count)) return null;
  if (held.on && held.on !== fact.asOf && !fact.fact.includes(longDate(held.on) ?? "\0")) {
    return null;
  }
  return fact;
}

/** The airline a count is credited to. An entry named for a group credits
 * its own airline, as its page does ("per Korean Air"), unless its newest
 * count says it is the group's or another brand's. A group's line leaves off
 * a last "Airlines" ("Korean Air & Asiana"), since names share the plot with
 * every line's marks. */
function creditedName(entry: AirlineFactsEntry): string {
  const of = statedLead(entry)?.of;
  if (of === "group") return entry.name.replace(/ Airlines$/, "");
  if (of && of !== entry.iata) return entry.brandCodes?.[of]?.name ?? entry.shortName;
  return entry.titleName ?? entry.shortName;
}

/** Each airline's name without "Air" or "Airlines", for a line several share:
 * "Korean & Asiana". */
function shortGroupName(entry: AirlineFactsEntry): string | undefined {
  if (statedLead(entry)?.of !== "group") return undefined;
  return entry.name.replace(/ Air(?:lines)?\b/g, "");
}

function pointsOf(entry: AirlineFactsEntry, earlier: readonly EarlierCount[]): CountPoint[] {
  const byDay = new Map<string, CountPoint>();
  for (const held of earlier) {
    const fact = earlierCountFact(entry, held);
    if (!fact) continue;
    byDay.set(held.on ?? held.fact.asOf, {
      count: held.count,
      atLeast: held.atLeast === true,
      on: held.on ?? held.fact.asOf,
      by: held.by,
      ...(held.note ? { note: held.note } : {}),
      source: fact.source,
    });
  }
  for (const fact of entry.facts) {
    if (fact.officialFleetCount === undefined || !fact.asOf || !WHOLE_DAY.test(fact.asOf)) continue;
    byDay.set(fact.asOf, {
      count: fact.officialFleetCount,
      atLeast: false,
      on: fact.asOf,
      by: fact.source.secondHand ? "report" : "airline",
      source: fact.source,
    });
  }
  const lead = statedLead(entry);
  if (lead && WHOLE_DAY.test(lead.asOf)) {
    byDay.set(lead.asOf, {
      count: lead.count,
      atLeast: false,
      on: lead.asOf,
      by: lead.reportedBy ? "report" : "airline",
      source: lead.source,
    });
  }
  return [...byDay.values()].sort((a, b) => a.on.localeCompare(b.on));
}

/** Every airline with a stated count on file, in the entries' own order, so
 * an airline keeps its place (and its colour) as counts are added. */
export function statedCountSeries(
  entries: readonly AirlineFactsEntry[] = AIRLINE_FACTS,
  earlier: Readonly<Record<string, readonly EarlierCount[]>> = EARLIER_COUNTS
): CountSeries[] {
  return entries.flatMap((entry) => {
    const points = pointsOf(entry, earlier[entry.slug] ?? []);
    if (points.length === 0) return [];
    const short = shortGroupName(entry);
    return [{ slug: entry.slug, name: creditedName(entry), ...(short ? { short } : {}), points }];
  });
}
