/**
 * An airline's typed chart fact, brought to the chart this site has stored.
 *
 * Alaska's tracker is refreshed monthly and the daily job stores each refresh
 * (fleet_progress), while the fact typed from it in rollout-facts.ts waits for
 * an edit. In between, the hub's Alaska page and the airline-status tool led
 * with last month's counts beside a headline that already read this month's.
 * Here the entry they print is read with the stored chart: its typed chart
 * fact is marked replaced, a fact worded from the stored rows takes its place
 * under the chart's own date, and the summary's clause about the chart is
 * reworded to match. Nothing else of the entry changes, and nothing changes
 * without a stored chart that passes its bounds and is newer than the typed
 * fact. The typed entry stays what every other reader gets.
 */

import { longSourceDate } from "../components/ui/format";
import { type MainlineEvidence, mainlineEvidence } from "./rollout-evidence";
import type { AirlineFactsEntry, AirlineOwnTypeSum, RolloutFact } from "./rollout-facts";

type ChartType = NonNullable<MainlineEvidence["charted"]>["types"][number];

/** A type as the typed chart facts name it, and as the summary does. */
const CHART_NAMES: Readonly<Record<string, { long: string; short: string }>> = {
  E175: { long: "Embraer 175", short: "E175" },
  A321: { long: "Airbus A321-200neo", short: "A321neo" },
  A330: { long: "Airbus A330", short: "A330" },
  "B737-MAX8": { long: "Boeing 737-8 MAX", short: "737-8 MAX" },
  "B737-MAX9": { long: "Boeing 737-9 MAX", short: "737-9 MAX" },
  "B737-800": { long: "Boeing 737-800", short: "737-800" },
  "B737-900": { long: "Boeing 737-900", short: "737-900" },
  B787: { long: "Boeing 787", short: "787" },
};

const list = (words: readonly string[], joiner: "and" | "or") =>
  words.length > 1 ? `${words.slice(0, -1).join(", ")} ${joiner} ${words.at(-1)}` : words.join("");

/** How the fact worded from stored rows opens; `replacedBy` names it by this. */
const OPENS = "Alaska's Starlink installation tracker lists as connected";

/** The stored chart as one fact. The sum is said to be of its rows: the
 * chart prints a percentage, which is not stored. */
function chartFactWords(types: readonly ChartType[]): string {
  const name = (t: ChartType) => CHART_NAMES[t.family].long;
  const complete = types.filter((t) => t.connected > 0 && t.connected === t.total);
  const partial = types.filter((t) => t.connected > 0 && t.connected < t.total);
  const none = types.filter((t) => t.connected === 0);
  const connected = [
    ...complete.map((t) => `all ${t.connected} ${name(t)}`),
    ...partial.map((t) => `${t.connected} ${name(t)} (${t.total - t.connected} pending)`),
  ];
  const sum = (pick: (t: ChartType) => number) => types.reduce((s, t) => s + pick(t), 0);
  return [
    `${OPENS}: ${list(connected, "and")}.`,
    none.length > 0 ? `No ${list(none.map(name), "or")} is listed as connected.` : null,
    `Its rows add up to ${sum((t) => t.connected)} of ${sum((t) => t.total)} aircraft.`,
  ]
    .filter((s): s is string => s !== null)
    .join(" ");
}

/** The summary's clause about the chart: the airline's own mainline types. */
function chartClause(asOf: string, types: readonly ChartType[]): string | null {
  const mainline = types.filter((t) => t.segment.startsWith("mainline"));
  const started = mainline.filter((t) => t.connected > 0);
  if (started.length === 0) return null;
  const short = (t: ChartType) => CHART_NAMES[t.family].short;
  const one = started.reduce((s, t) => s + t.connected, 0) === 1;
  const none = mainline.filter((t) => t.connected === 0).map(short);
  return `On Alaska's ${longSourceDate(asOf)} tracker, ${list(
    started.map((t) => `${t.connected} ${short(t)}`),
    "and"
  )} ${one ? "was" : "were"} connected${none.length > 0 ? ` and no ${list(none, "or")} yet` : ""}`;
}

/**
 * `entry` as the hub's airline page and the airline-status tool print it.
 * Unchanged unless the entry names its chart clause, the request holds a
 * stored chart inside its bounds whose every type this file can name, and
 * that chart is newer than the typed fact it would replace.
 */
export function chartLedEntry(
  entry: AirlineFactsEntry,
  e: MainlineEvidence | null = mainlineEvidence()
): AirlineFactsEntry {
  const charted = e?.charted;
  const clause = entry.chartClause;
  if (!charted || !clause || !entry.summary.includes(clause)) return entry;
  // The typed chart facts are the ones that carry the chart's per-type counts.
  const typed = entry.facts
    .filter((f) => !f.superseded && f.asOf && f.officialCounts)
    .sort((a, b) => (b.asOf ?? "").localeCompare(a.asOf ?? ""))[0];
  if (!typed?.asOf || charted.asOf <= typed.asOf) return entry;
  if (charted.types.some((t) => !CHART_NAMES[t.family])) return entry;
  const reworded = chartClause(charted.asOf, charted.types);
  if (!reworded) return entry;
  const stored: RolloutFact = {
    fact: chartFactWords(charted.types),
    asOf: charted.asOf,
    source: typed.source,
  };
  return {
    ...entry,
    summary: entry.summary.replace(clause, reworded),
    facts: [
      ...entry.facts.map((f) =>
        f === typed
          ? { ...f, superseded: true as const, replacedBy: { asOf: charted.asOf, opens: OPENS } }
          : f
      ),
      stored,
    ],
  };
}

/**
 * A sum of whole types typed from the chart (Hawaiian's A321neos and A330s),
 * brought to the stored chart for the hub's /airlines list: its counts and its
 * date, where that chart is newer and still shows every one of those types
 * wholly connected. Otherwise the typed sum stands, with its own date: a type
 * the newer chart no longer calls complete is a change for a person to read,
 * not one to word from rows.
 */
export function chartLedTypeSum(
  sum: AirlineOwnTypeSum,
  e: MainlineEvidence | null = mainlineEvidence()
): AirlineOwnTypeSum {
  const charted = e?.charted;
  if (!charted || charted.asOf <= sum.asOf) return sum;
  const parts: Array<{ name: string; count: number }> = [];
  for (const part of sum.parts) {
    const row = charted.types.find((t) => CHART_NAMES[t.family]?.short === part.name);
    if (!row || row.connected <= 0 || row.connected !== row.total) return sum;
    parts.push({ name: part.name, count: row.connected });
  }
  return {
    ...sum,
    asOf: charted.asOf,
    parts,
    count: parts.reduce((total, p) => total + p.count, 0),
  };
}
