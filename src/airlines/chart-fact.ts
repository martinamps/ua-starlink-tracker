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
 * reworded to match, as is its sentence with Alaska's own count where the chart
 * is the newer of the two. Nothing else of the entry changes, and nothing changes
 * without a stored chart that passes its bounds and is newer than the typed
 * fact. The typed entry stays what every other reader gets.
 *
 * Hawaiian's entry rests on the same chart for two whole types, and its
 * summary cites the chart by date. While both types stay whole on a newer
 * stored chart, that date and the fact follow the chart the same way: the
 * summary kept "October 26, 2026" after the chart was refreshed on December 1
 * with the same two counts.
 */

import { longSourceDate } from "../components/ui/format";
import { afterCount, aircraftName } from "./aircraft-families";
import { type MainlineEvidence, mainlineEvidence } from "./rollout-evidence";
import type { AirlineFactsEntry, AirlineOwnTypeSum, RolloutFact } from "./rollout-facts";

type ChartType = NonNullable<MainlineEvidence["charted"]>["types"][number];

/** A type as the typed chart facts name it, and as the summary does. */
export const CHART_NAMES: Readonly<Record<string, { long: string; short: string }>> = {
  E175: { long: "Embraer 175", short: "E175" },
  A321: { long: "Airbus A321-200neo", short: "A321neo" },
  A330: { long: "Airbus A330", short: "A330" },
  "B737-MAX8": { long: "Boeing 737-8 MAX", short: "737-8 MAX" },
  "B737-MAX9": { long: "Boeing 737-9 MAX", short: "737-9 MAX" },
  "B737-700": { long: "Boeing 737-700", short: "737-700" },
  "B737-800": { long: "Boeing 737-800", short: "737-800" },
  "B737-900": { long: "Boeing 737-900", short: "737-900" },
  B787: { long: "Boeing 787", short: "787" },
};

/** "E175", "A321neo": a charted type as our sentences name it. */
export const chartTypeName = (family: string) => CHART_NAMES[family]?.short ?? aircraftName(family);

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
    started.map((t) => `${t.connected} ${afterCount(short(t))}`),
    "and"
  )} ${one ? "was" : "were"} connected${none.length > 0 ? ` and no ${list(none, "or")} yet` : ""}`;
}

type Charted = NonNullable<MainlineEvidence["charted"]>;

/**
 * The entry's typed sentence with Alaska's own count ("Over 170 aircraft …"),
 * worded from a stored chart newer than the fact it rests on, and without the
 * note that joins that count to the page's. Alaska's year-end count led the
 * hub's page in the same paragraph as a newer chart's rows. The total is said
 * to be the chart's: it leaves out aircraft that get no Wi-Fi. Unchanged for an
 * older chart, for one without Hawaiian's rows (the count spans both), and
 * where a type the sentence calls finished is no longer whole on it: that is
 * a change for a person to read.
 */
function countLed(entry: AirlineFactsEntry, charted: Charted): AirlineFactsEntry {
  const own = entry.ownFigure;
  const said = own && entry.facts.find((f) => f.source.url === own.source)?.asOf;
  if (!own?.clause || !said || charted.asOf <= said) return entry;
  const finished = ["E175", "A321", "A330"].map((f) => charted.types.find((t) => t.family === f));
  if (finished.some((t) => !t || t.connected === 0 || t.connected !== t.total)) return entry;
  const sum = (pick: (t: ChartType) => number) => charted.types.reduce((n, t) => n + pick(t), 0);
  const { ownFigure: _, ...rest } = entry;
  return {
    ...rest,
    summary: entry.summary.replace(
      own.clause,
      `${sum((t) => t.connected)} of the ${sum((t) => t.total)} Alaska and Hawaiian aircraft on Alaska's own chart of ${longSourceDate(charted.asOf)} had Starlink, including every Alaska regional aircraft and Hawaiian's long-haul fleet.`
    ),
  };
}

/** The stored chart's row for each of `parts`, a type named as the typed
 * facts name it ("A321neo"). Null unless the chart still shows every one of
 * them wholly connected: a type it no longer calls complete is a change for
 * a person to read, not one to word from rows. */
function wholeRows(parts: ReadonlyArray<{ name: string }>, charted: Charted): ChartType[] | null {
  const rows: ChartType[] = [];
  for (const part of parts) {
    const row = charted.types.find((t) => CHART_NAMES[t.family]?.short === part.name);
    if (!row || row.connected <= 0 || row.connected !== row.total) return null;
    rows.push(row);
  }
  return rows;
}

/** How the fact worded from stored rows opens for an entry of whole types. */
const WHOLE_OPENS = "Alaska's Starlink installation tracker lists all";

/**
 * An entry whose chart fact is a list of whole types (Hawaiian), read with a
 * newer stored chart on which each of them is still whole: the fact is worded
 * from the stored rows under the chart's date, and the date in the summary's
 * chart clause becomes the chart's. The typed fact says the chart's pending
 * column reads "update complete"; that column is not stored, so the stored
 * fact does not say it.
 */
function wholeTypesLed(
  entry: AirlineFactsEntry,
  clause: string,
  charted: Charted
): AirlineFactsEntry {
  const typed = entry.facts
    .filter((f) => !f.superseded && f.asOf && f.wholeTypes)
    .sort((a, b) => (b.asOf ?? "").localeCompare(a.asOf ?? ""))[0];
  if (!typed?.asOf || !typed.wholeTypes || charted.asOf <= typed.asOf) return entry;
  const typedDate = longSourceDate(typed.asOf);
  const rows = wholeRows(typed.wholeTypes.types, charted);
  if (!rows || rows.length === 0 || !clause.includes(typedDate)) return entry;
  const stored: RolloutFact = {
    fact: `${WHOLE_OPENS.replace(/ all$/, "")} ${list(
      rows.map((t) => `all ${t.connected} ${CHART_NAMES[t.family].long}`),
      "and"
    )} aircraft as connected.`,
    asOf: charted.asOf,
    source: typed.source,
    wholeTypes: {
      by: typed.wholeTypes.by,
      types: rows.map((t) => ({ name: CHART_NAMES[t.family].short, count: t.connected })),
    },
  };
  return {
    ...entry,
    summary: entry.summary.replace(clause, clause.replace(typedDate, longSourceDate(charted.asOf))),
    facts: [
      ...entry.facts.map((f) =>
        f === typed
          ? {
              ...f,
              superseded: true as const,
              replacedBy: { asOf: charted.asOf, opens: WHOLE_OPENS },
            }
          : f
      ),
      stored,
    ],
  };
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
  if (!typed) return wholeTypesLed(entry, clause, charted);
  if (!typed?.asOf) return entry;
  // The chart may be typed here already and still be newer than that count.
  const led = countLed(entry, charted);
  if (charted.asOf <= typed.asOf) return led;
  if (charted.types.some((t) => !CHART_NAMES[t.family])) return entry;
  const reworded = chartClause(charted.asOf, charted.types);
  if (!reworded) return entry;
  const stored: RolloutFact = {
    fact: chartFactWords(charted.types),
    asOf: charted.asOf,
    source: typed.source,
  };
  return {
    ...led,
    summary: led.summary.replace(clause, reworded),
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
  const rows = wholeRows(sum.parts, charted);
  if (!rows) return sum;
  const parts = rows.map((row, i) => ({ name: sum.parts[i].name, count: row.connected }));
  return {
    ...sum,
    asOf: charted.asOf,
    parts,
    count: parts.reduce((total, p) => total + p.count, 0),
  };
}
