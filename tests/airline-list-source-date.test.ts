// The hub's airline-status tool, asked with no airline, dated Alaska and
// Hawaiian "newest dated source October 26, 2026" from the typed entries,
// while the same tool asked for either airline, and their hub pages, led with
// the stored chart of December 1. The list now reads every entry as those do,
// and the hub's opening sentence takes its date the same way on the home, in
// llms.txt and in the tool as on /timeline. Shapes only: whichever dates the
// facts file and the chart hold, the surfaces agree.

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { chartLedEntry } from "../src/airlines/chart-fact";
import { SITES } from "../src/airlines/registry";
import { type MainlineEvidence, withMainlineEvidence } from "../src/airlines/rollout-evidence";
import {
  AIRLINE_FACTS,
  type AirlineFactsEntry,
  factsForCode,
  factsStamp,
  latestSourceDate,
} from "../src/airlines/rollout-facts";
import { airlineListText, airlineStatusText } from "../src/api/airline-status";
import { longSourceDate } from "../src/components/ui/format";
import { storedMainlineEvidence } from "../src/database/airline-count";
import { refreshFleetMeta } from "../src/database/database";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { createApp } from "../src/server/app";
import {
  bodyOf,
  clockForChartDated,
  makeSyntheticDb,
  mcpTool,
  readableText,
  storedChartDay,
} from "./helpers";

const HUB_HOST = SITES.airline.canonicalHost;
const HUB_URL = `https://${HUB_HOST}`;
const LATER = "2099-01-01";

type Row = [family: string, segment: string, connected: number, total: number];
const ROWS: Row[] = [
  ["E175", "express", 93, 93],
  ["B737-800", "mainline_nb", 0, 59],
  ["B737-MAX8", "mainline_nb", 12, 20],
  ["B737-900", "mainline_nb", 0, 79],
  ["B737-MAX9", "mainline_nb", 24, 80],
  ["A321", "partner", 18, 18],
  ["A330", "partner", 24, 24],
  ["B787", "mainline_wb", 0, 6],
];
const evidence = (asOf: string, rows: Row[] = ROWS): MainlineEvidence => ({
  chart: new Map(rows.map(([family, , connected]) => [family, connected])),
  named: new Map(),
  charted: {
    asOf,
    types: rows.map(([family, segment, connected, total]) => ({
      family,
      segment,
      connected,
      total,
    })),
  },
});

const noStat = () => undefined;
const listWith = (e: MainlineEvidence) =>
  withMainlineEvidence(
    () => e,
    () => airlineListText(noStat)
  );
const lineOf = (text: string, entry: AirlineFactsEntry) => {
  const lines = text.split("\n").filter((l) => l.endsWith(`${HUB_URL}/airlines/${entry.slug}`));
  expect(lines.length, entry.slug).toBe(1);
  return lines[0];
};
/** The words the list gives an entry's stamp. */
const stampWords = (entry: AirlineFactsEntry) => {
  const stamp = factsStamp(entry);
  if (!stamp.date) return "no dated source";
  return stamp.label === "updated"
    ? `newest dated source ${longSourceDate(stamp.date)}`
    : `undated source, checked ${longSourceDate(stamp.date)}`;
};
/** The entries a stored chart can re-date: the ones that name a chart clause. */
const chartTyped = AIRLINE_FACTS.filter((e) => e.chartClause);
const typedDate = (entry: AirlineFactsEntry) => factsStamp(entry).date;
/** The date of the typed fact a stored chart would replace. */
const chartFactDate = (entry: AirlineFactsEntry) =>
  entry.facts
    .filter((f) => !f.superseded && f.asOf && (f.officialCounts || f.wholeTypes))
    .map((f) => f.asOf as string)
    .sort()
    .at(-1) as string;

describe("the list of airlines, read with a stored chart", () => {
  test("Alaska and Hawaiian are the entries a chart can re-date", () => {
    expect(chartTyped.map((e) => e.trackedCode).sort()).toEqual(["AS", "HA"]);
  });

  test("every airline's line carries the date of the entry its own answer reads", () => {
    for (const e of [null, evidence(LATER)]) {
      const run = <T>(fn: () => T) => (e ? withMainlineEvidence(() => e, fn) : fn());
      const text = run(() => airlineListText(noStat));
      for (const typed of AIRLINE_FACTS) {
        const led = run(() => chartLedEntry(typed));
        expect(lineOf(text, typed), typed.slug).toContain(`; ${stampWords(led)}; `);
      }
    }
  });

  test("a newer chart dates the chart-typed airlines by the chart, as their own answers lead", () => {
    const text = listWith(evidence(LATER));
    for (const typed of chartTyped) {
      const line = lineOf(text, typed);
      expect(line, typed.slug).toContain(`newest dated source ${longSourceDate(LATER)}`);
      expect(line, typed.slug).not.toContain(longSourceDate(typedDate(typed)));
      const own = withMainlineEvidence(
        () => evidence(LATER),
        () => airlineStatusText({ entry: typed }, { stat: noStat, fleetStatsCountsIt: () => false })
      );
      expect(own, typed.slug).toContain(`\n1. As of ${longSourceDate(LATER)}: `);
    }
    expect(text.split("\n")[0]).toStartWith(
      `As of ${longSourceDate(LATER)}, the date of our newest airline source, `
    );
  });

  test("it moves those lines and the opening sentence, and nothing else", () => {
    const typed = airlineListText(noStat).split("\n");
    const led = listWith(evidence(LATER)).split("\n");
    expect(led.length).toBe(typed.length);
    const moved = led.flatMap((line, i) => (line === typed[i] ? [] : [line]));
    expect(moved.length).toBe(chartTyped.length + 1);
    expect(moved[0]).toBe(led[0]);
    for (const entry of chartTyped) expect(moved).toContain(lineOf(led.join("\n"), entry));
  });

  test("without a newer chart that passes, the list is the typed one", () => {
    const typed = airlineListText(noStat);
    expect(listWith({ chart: "none", named: new Map() })).toBe(typed);
    expect(listWith({ chart: "refused", named: new Map() })).toBe(typed);
    expect(listWith(evidence("2026-01-01"))).toBe(typed);
  });

  test("a type the chart no longer calls whole keeps Hawaiian's typed date, and Alaska's still moves", () => {
    const hawaiian = factsForCode("HA") as AirlineFactsEntry;
    const alaska = factsForCode("AS") as AirlineFactsEntry;
    const partial = ROWS.map(
      ([family, segment, connected, total]): Row =>
        family === "A330"
          ? [family, segment, total - 1, total]
          : [family, segment, connected, total]
    );
    const text = listWith(evidence(LATER, partial));
    expect(lineOf(text, hawaiian)).toBe(lineOf(airlineListText(noStat), hawaiian));
    expect(lineOf(text, alaska)).toContain(`newest dated source ${longSourceDate(LATER)}`);
  });
});

describe("the hub, with Alaska's chart stored", () => {
  // The stored chart is dated a day past the newest fact typed for the
  // entries it can re-date, so it leads on the very day such a fact is typed.
  // A fact read from an undated page counts by the day it was entered.
  const CHART = storedChartDay(
    chartTyped.flatMap((e) => [...e.facts.map((f) => f.asOf), factsStamp(e).date])
  );
  const CHART_DAY = CHART.day;
  let clockMoved = false;
  beforeAll(() => {
    if (CHART.clock) setSystemTime(CHART.clock);
  });
  afterEach(() => {
    if (clockMoved) CHART.clock ? setSystemTime(CHART.clock) : setSystemTime();
    clockMoved = false;
  });
  // Only a clock this block set is put back: one a harness set stays.
  afterAll(() => {
    if (CHART.clock) setSystemTime();
  });

  const MONTH_NAMES = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
  const newsroom = (iso: string) =>
    `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}, ${iso.slice(0, 4)}`;
  const TYPES: Array<[type: string, chartName: string, n: number, prefix: string, k: number]> = [
    ["Boeing 737 MAX 8", "Boeing 737-8 MAX", 20, "8", 12],
    ["Boeing 737 MAX 9", "Boeing 737-9 MAX", 30, "9", 24],
    ["Boeing 737-900ER", "Boeing 737-900 ER", 30, "4", 0],
    ["Boeing 737-800", "Boeing 737-800", 20, "5", 0],
    ["Boeing 787-9 Dreamliner", "Boeing 787 Dreamliner", 6, "7", 0],
    ["Airbus A321neo", "Airbus A321-200neo", 18, "2", 18],
    ["Airbus A330-200", "Airbus A330", 24, "3", 24],
  ];
  const HAWAIIAN = new Set(["Airbus A321neo", "Airbus A330-200"]);

  /** A fleet list, and a chart dated `chartDay` read through the tracker job:
   * the Embraers and both Hawaiian types whole, two 737 types part done. */
  async function withChart(chartDay = CHART_DAY): Promise<Database> {
    const db = makeSyntheticDb();
    const now = Math.floor(Date.now() / 1000);
    const add = db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
       VALUES (?, ?, 'fr24', ?, ?, ?, 'unknown', ?)`
    );
    const roster = (type: string, n: number, prefix: string, fleet: string, code: string) => {
      for (let i = 0; i < n; i++)
        add.run(`N${prefix}${String(i).padStart(2, "0")}${code}`, type, now, now, fleet, code);
    };
    roster("Embraer E175LR", 3, "6", "horizon", "AS");
    for (const [type, , n, prefix] of TYPES)
      roster(type, n, prefix, "mainline", HAWAIIAN.has(type) ? "HA" : "AS");
    const rows = [
      ["Embraer 175", "3", "Update complete"],
      ...TYPES.map(([, chartName, n, , k]) => [
        chartName,
        k ? String(k) : "-",
        k === n ? "Update complete" : String(n - k),
      ]),
    ];
    const html = `<p>This chart was last updated on ${newsroom(chartDay)}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
    await runAlaskaTrackerSync(db, async () => html);
    refreshFleetMeta(db, "AS");
    return db;
  }

  const TOOL = "get_airline_starlink_status";
  const listOf = async (app: ReturnType<typeof createApp>) =>
    (await mcpTool(app, HUB_HOST, TOOL)).text;

  test("the list names the stored chart's date for Alaska and Hawaiian, as the tool does for each", async () => {
    const db = await withChart();
    const charted = storedMainlineEvidence(db, "AS").charted;
    expect(charted?.asOf).toBe(CHART_DAY);
    expect(charted?.types.filter((t) => t.segment === "partner").length).toBe(2);
    const app = createApp(db);
    const list = await listOf(app);
    const chartDate = longSourceDate(CHART_DAY);
    for (const entry of chartTyped) {
      expect(lineOf(list, entry), entry.slug).toContain(`; newest dated source ${chartDate}; `);
      const own = (await mcpTool(app, HUB_HOST, TOOL, { airline: entry.iata })).text;
      expect(own, entry.slug).toContain(
        `. As of ${chartDate}: Alaska's Starlink installation tracker lists`
      );
    }
    // Every other airline's line is the typed entry's.
    for (const entry of AIRLINE_FACTS.filter((e) => !e.chartClause)) {
      expect(lineOf(list, entry), entry.slug).toContain(`; ${stampWords(entry)}; `);
    }
  });

  test("the opening sentence takes one date on the home, in llms.txt, on /timeline and in the tool", async () => {
    const app = createApp(await withChart());
    // The chart's, unless a fact typed since is dated later still.
    const newest = [CHART_DAY, ...AIRLINE_FACTS.map(latestSourceDate)].sort().at(-1) as string;
    const opens = `As of ${longSourceDate(newest)}, the date of our newest airline source, `;
    const list = await listOf(app);
    expect(list).toStartWith(opens);
    const timeline = readableText((await bodyOf(app, "/timeline", HUB_HOST)).text);
    expect(timeline.replace(/\s+/g, " ")).toContain(list.split("\n")[0]);
    for (const path of ["/", "/llms.txt"]) {
      const { text } = await bodyOf(app, path, HUB_HOST);
      const sentences = text.match(/As of [^<]*?, the date of our newest airline source, /g) ?? [];
      expect(sentences.length, path).toBeGreaterThan(0);
      for (const s of sentences) expect(s, path).toBe(opens);
    }
  });

  test("a stored chart no newer than the typed facts leaves every line the typed entry's", async () => {
    const oldest = chartTyped.map(chartFactDate).sort()[0];
    // Read a day past that chart's date. On the real clock it leaves the
    // headline for its age 92 days on, and this would then be a test of no
    // chart at all. It is first shown to be a chart that could lead.
    clockMoved = true;
    setSystemTime(clockForChartDated(oldest));
    const db = await withChart(oldest);
    expect(storedMainlineEvidence(db, "AS").charted?.asOf).toBe(oldest);
    const list = await listOf(createApp(db));
    for (const entry of AIRLINE_FACTS) {
      expect(lineOf(list, entry), entry.slug).toContain(`; ${stampWords(entry)}; `);
    }
  });
});
