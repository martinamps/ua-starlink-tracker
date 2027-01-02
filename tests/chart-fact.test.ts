// The hub's Alaska page and the airline-status tool led with the typed fact of
// Alaska's chart (rollout-facts.ts) while a newer chart was stored. Their
// reading of the entry now follows the stored chart, under the chart's own
// date, and every other reader keeps the typed entry.

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { chartLedEntry } from "../src/airlines/chart-fact";
import { publishedCount } from "../src/airlines/published-count";
import { AIRLINES } from "../src/airlines/registry";
import { type MainlineEvidence, withMainlineEvidence } from "../src/airlines/rollout-evidence";
import { type AirlineFactsEntry, factsForCode, replacingFact } from "../src/airlines/rollout-facts";
import { longSourceDate } from "../src/components/ui/format";
import { storedMainlineEvidence } from "../src/database/airline-count";
import { refreshFleetMeta } from "../src/database/database";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { createApp } from "../src/server/app";
import { clockForChartDated, makeSyntheticDb, mcpTool, storedChartDay } from "./helpers";

const AS_HOST = "alaskastarlinktracker.com";
const HUB_HOST = "airlinestarlinktracker.com";
const MONTH_NAMES = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
const newsroom = (iso: string) =>
  `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}, ${iso.slice(0, 4)}`;

function alaska(): AirlineFactsEntry {
  const entry = factsForCode("AS");
  if (!entry) throw new Error("no Alaska entry");
  return entry;
}

/** The newest typed chart fact: the one the stored chart may replace. */
function typedChartFact(entry: AirlineFactsEntry) {
  const typed = entry.facts
    .filter((f) => !f.superseded && f.asOf && f.officialCounts)
    .sort((a, b) => (b.asOf ?? "").localeCompare(a.asOf ?? ""))[0];
  if (!typed?.asOf) throw new Error("no typed chart fact");
  return typed as typeof typed & { asOf: string };
}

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

describe("the entry read with a stored chart", () => {
  test("the chart clause is the summary's own words, and says what the typed fact counts", () => {
    const entry = alaska();
    const typed = typedChartFact(entry);
    expect(entry.chartClause).toBeDefined();
    expect(entry.summary).toContain(entry.chartClause as string);
    expect(entry.chartClause).toContain(longSourceDate(typed.asOf));
    expect(typed.source.url).toBe(AIRLINES.AS.officialTracker?.url as string);
    const counts = (entry.chartClause as string).match(/\b\d+(?= Boeing 737-\d MAX)/g) ?? [];
    expect(counts.length).toBeGreaterThan(0);
    for (const n of counts) {
      expect(Object.values(typed.officialCounts ?? {}), n).toContain(Number(n));
    }
  });

  test("without a newer chart that passes, the entry is the typed one itself", () => {
    const entry = alaska();
    const typed = typedChartFact(entry);
    expect(chartLedEntry(entry, null)).toBe(entry);
    expect(chartLedEntry(entry, { chart: "none", named: new Map() })).toBe(entry);
    expect(chartLedEntry(entry, { chart: "refused", named: new Map() })).toBe(entry);
    expect(chartLedEntry(entry, evidence(typed.asOf))).toBe(entry);
    expect(chartLedEntry(entry, evidence("2026-01-01"))).toBe(entry);
    // A type this file can't name, or no mainline type connected: say nothing new.
    expect(
      chartLedEntry(entry, evidence("2099-01-01", [...ROWS, ["B747", "mainline_wb", 1, 2]]))
    ).toBe(entry);
    expect(
      chartLedEntry(
        entry,
        evidence(
          "2099-01-01",
          ROWS.map(([f, s, c, t]) => [f, s, s.startsWith("mainline") ? 0 : c, t])
        )
      )
    ).toBe(entry);
    const united = factsForCode("UA");
    if (united) expect(chartLedEntry(united, evidence("2099-01-01"))).toBe(united);
  });

  test("a newer chart replaces the typed fact and rewords the clause, with its own date", () => {
    const entry = alaska();
    const typed = typedChartFact(entry);
    const asOf = "2099-01-01";
    const led = chartLedEntry(entry, evidence(asOf));
    expect(led).not.toBe(entry);
    expect(led.summary).toBe(
      entry.summary
        .replace(
          entry.chartClause as string,
          `On Alaska's ${longSourceDate(asOf)} tracker, 12 Boeing 737-8 MAX and 24 Boeing 737-9 MAX were connected and no 737-800, 737-900 or 787 yet`
        )
        .replace(
          entry.ownFigure?.clause ?? "no clause",
          `171 of the 379 Alaska and Hawaiian aircraft on Alaska's own chart of ${longSourceDate(asOf)} had Starlink, including every Alaska regional aircraft and Hawaiian's long-haul fleet.`
        )
    );
    expect(led.summary).not.toContain(longSourceDate(typed.asOf));

    const stored = led.facts.find((f) => f.asOf === asOf);
    if (!stored) throw new Error("no fact from the stored chart");
    expect(stored.fact).toBe(
      "Alaska's Starlink installation tracker lists as connected: all 93 Embraer 175, all 18 Airbus A321-200neo, all 24 Airbus A330, 12 Boeing 737-8 MAX (8 pending) and 24 Boeing 737-9 MAX (56 pending). No Boeing 737-800, Boeing 737-900 or Boeing 787 is listed as connected. Its rows add up to 171 of 379 aircraft."
    );
    expect(stored.source).toEqual(typed.source);
    expect(stored.superseded).toBeUndefined();
    // Every figure is a chart row's, a row's pending count, or the rows' sum.
    const figures = new Set(ROWS.flatMap(([, , c, t]) => [c, t, t - c]).concat([171, 379]));
    const printed = stored.fact.replace(
      /737-\d(?: MAX)?|737-\d00|A3\d\d(?:-200neo)?|\b175\b|\b787\b/g,
      ""
    );
    for (const n of printed.match(/\d+/g) ?? []) expect(figures.has(Number(n)), n).toBe(true);

    const old = led.facts.find((f) => f.fact === typed.fact);
    expect(old?.superseded).toBe(true);
    expect(replacingFact(led, old as NonNullable<typeof old>)).toBe(stored);
    // Nothing else of the entry moves, and the typed entry is left as typed.
    expect(led.facts.length).toBe(entry.facts.length + 1);
    for (const f of entry.facts) {
      if (f !== typed) expect(led.facts).toContain(f);
    }
    expect(typed.superseded).toBeUndefined();
    expect(alaska().summary).toContain(entry.chartClause as string);
  });

  test("Alaska's own count gives way to a newer chart, and only to one", () => {
    const entry = alaska();
    const own = entry.ownFigure;
    const clause = own?.clause;
    const said = entry.facts.find((f) => f.source.url === own?.source)?.asOf;
    if (!own || !clause || !said) throw new Error("no count of Alaska's own");
    expect(entry.summary).toContain(clause);
    expect(clause.toLowerCase()).toContain(own.words.toLowerCase());
    expect(clause).toContain(longSourceDate(said));

    const led = chartLedEntry(entry, evidence("2099-01-01"));
    expect(led.summary).toStartWith(
      `171 of the 379 Alaska and Hawaiian aircraft on Alaska's own chart of ${longSourceDate("2099-01-01")} had Starlink, including every Alaska regional aircraft and Hawaiian's long-haul fleet. On Alaska's `
    );
    expect(led.ownFigure).toBeUndefined();
    // The dated fact it came from stays on the page.
    expect(led.facts).toContain(entry.facts.find((f) => f.asOf === said) as never);

    // The same chart typed here as well: the count gives way all the same.
    const typed = typedChartFact(entry);
    const both = {
      ...entry,
      facts: entry.facts.map((f) => (f === typed ? { ...f, asOf: "2099-01-01" } : f)),
    };
    const typedToo = chartLedEntry(both, evidence("2099-01-01"));
    expect(typedToo.summary).toStartWith("171 of the 379 Alaska and Hawaiian aircraft");
    expect(typedToo.facts).toEqual(both.facts);

    // A chart of the count's own day or before it: the typed sentence stands.
    const older = chartLedEntry(entry, evidence(said));
    expect(older.summary).toContain(clause);
    expect(older.ownFigure).toBe(own);
    // A type the sentence calls finished is short on the chart, or gone from it.
    const short = ROWS.map<Row>(([f, s, c, t]) => [f, s, f === "E175" ? c - 1 : c, t]);
    for (const rows of [short, ROWS.filter(([f]) => f !== "A330")]) {
      expect(chartLedEntry(entry, evidence("2099-01-01", rows)).summary).toContain(clause);
    }
  });

  test("one aircraft connected is said in the singular, and a full mainline names no laggard", () => {
    const entry = alaska();
    const one = chartLedEntry(
      entry,
      evidence("2099-01-01", [
        ["E175", "express", 93, 93],
        ["B737-MAX8", "mainline_nb", 1, 20],
      ])
    );
    expect(one.summary).toContain("tracker, 1 Boeing 737-8 MAX was connected. On April 20, 2026");
    expect(one.facts.at(-1)?.fact).toBe(
      "Alaska's Starlink installation tracker lists as connected: all 93 Embraer 175 and 1 Boeing 737-8 MAX (19 pending). Its rows add up to 94 of 113 aircraft."
    );
  });
});

// Hawaiian's summary cites the same chart by date for its two whole types.
// The stored chart was refreshed on December 1, 2026 with the same two counts,
// and the hub's summary kept "October 26, 2026".
describe("an entry of whole types read with a stored chart", () => {
  const hawaiian = (): AirlineFactsEntry => {
    const entry = factsForCode("HA");
    if (!entry) throw new Error("no Hawaiian entry");
    return entry;
  };
  /** The newest typed fact of whole types: the one the stored chart may replace. */
  const typedWhole = (entry: AirlineFactsEntry) => {
    const typed = entry.facts
      .filter((f) => !f.superseded && f.asOf && f.wholeTypes)
      .sort((a, b) => (b.asOf ?? "").localeCompare(a.asOf ?? ""))[0];
    if (!typed?.asOf || !typed.wholeTypes) throw new Error("no typed fact of whole types");
    return typed as typeof typed & {
      asOf: string;
      wholeTypes: NonNullable<typeof typed.wholeTypes>;
    };
  };
  const withAirbus = (a321: [number, number], a330: [number, number]): Row[] => [
    ...ROWS.filter(([family]) => family !== "A321" && family !== "A330"),
    ["A321", "partner", ...a321],
    ["A330", "partner", ...a330],
  ];

  test("the chart clause is the summary's own words, and carries the typed fact's date", () => {
    const entry = hawaiian();
    const typed = typedWhole(entry);
    expect(entry.chartClause).toBeDefined();
    expect(entry.summary).toContain(entry.chartClause as string);
    expect(entry.chartClause).toContain(longSourceDate(typed.asOf));
    expect(typed.source.url).toBe(AIRLINES.AS.officialTracker?.url as string);
    // It has no per-type chart fact of its own: that reading is Alaska's.
    expect(entry.facts.some((f) => f.officialCounts)).toBe(false);
  });

  test("a newer chart with each type still whole gives the summary and the fact its date", () => {
    const entry = hawaiian();
    const typed = typedWhole(entry);
    const asOf = "2099-01-01";
    const led = chartLedEntry(entry, evidence(asOf));
    expect(led).not.toBe(entry);
    // The date in the clause, and nothing else of the summary.
    expect(led.summary).toBe(
      entry.summary.replace(longSourceDate(typed.asOf), longSourceDate(asOf))
    );
    expect(led.summary).not.toContain(longSourceDate(typed.asOf));
    expect(led.summary.length - longSourceDate(asOf).length).toBe(
      entry.summary.length - longSourceDate(typed.asOf).length
    );

    const stored = led.facts.find((f) => f.asOf === asOf);
    if (!stored) throw new Error("no fact from the stored chart");
    expect(stored.fact).toBe(
      "Alaska's Starlink installation tracker lists all 18 Airbus A321-200neo and all 24 Airbus A330 aircraft as connected."
    );
    expect(stored.source).toEqual(typed.source);
    expect(stored.superseded).toBeUndefined();
    // The same types, by the same counter, with the stored rows' counts.
    expect(stored.wholeTypes?.by).toBe(typed.wholeTypes.by);
    expect(stored.wholeTypes?.types.map((t) => t.name)).toEqual(
      typed.wholeTypes.types.map((t) => t.name)
    );
    expect(stored.wholeTypes?.types.map((t) => t.count)).toEqual([18, 24]);

    const old = led.facts.find((f) => f.fact === typed.fact);
    expect(old?.superseded).toBe(true);
    expect(replacingFact(led, old as NonNullable<typeof old>)).toBe(stored);
    // Nothing else of the entry moves, and the typed entry is left as typed.
    expect(led.facts.length).toBe(entry.facts.length + 1);
    for (const f of entry.facts) {
      if (f !== typed) expect(led.facts).toContain(f);
    }
    expect(typed.superseded).toBeUndefined();
    expect(hawaiian().summary).toContain(entry.chartClause as string);
  });

  test("the fact's counts are the stored rows', when a type has grown and is still whole", () => {
    const led = chartLedEntry(hawaiian(), evidence("2099-01-01", withAirbus([19, 19], [25, 25])));
    expect(led.facts.at(-1)?.fact).toBe(
      "Alaska's Starlink installation tracker lists all 19 Airbus A321-200neo and all 25 Airbus A330 aircraft as connected."
    );
    expect(led.facts.at(-1)?.wholeTypes?.types.map((t) => t.count)).toEqual([19, 25]);
  });

  test("without a newer chart on which each type is whole, the entry is the typed one itself", () => {
    const entry = hawaiian();
    const typed = typedWhole(entry);
    expect(chartLedEntry(entry, null)).toBe(entry);
    expect(chartLedEntry(entry, { chart: "none", named: new Map() })).toBe(entry);
    expect(chartLedEntry(entry, { chart: "refused", named: new Map() })).toBe(entry);
    expect(chartLedEntry(entry, evidence(typed.asOf))).toBe(entry);
    expect(chartLedEntry(entry, evidence("2026-01-01"))).toBe(entry);
    // A type the chart no longer calls whole, has dropped, or lists empty is
    // a change for a person to read: the typed date stays with the typed fact.
    const later = "2099-01-01";
    expect(chartLedEntry(entry, evidence(later, withAirbus([18, 18], [23, 24])))).toBe(entry);
    expect(chartLedEntry(entry, evidence(later, withAirbus([17, 18], [24, 24])))).toBe(entry);
    expect(chartLedEntry(entry, evidence(later, withAirbus([0, 0], [24, 24])))).toBe(entry);
    expect(
      chartLedEntry(
        entry,
        evidence(
          later,
          ROWS.filter(([family]) => family !== "A330")
        )
      )
    ).toBe(entry);
  });
});

// The hub's home and its description printed Hawaiian's sum under the typed
// date (October 26) while its /airlines list printed the stored chart's.
describe("Hawaiian's published sum", () => {
  test("carries a newer stored chart's date for every reader", () => {
    const typed = publishedCount(AIRLINES.HA, 0);
    if (typed.basis !== "type-sum") throw new Error("Hawaiian has no type sum");
    const led = withMainlineEvidence(
      () => evidence("2099-01-01"),
      () => publishedCount(AIRLINES.HA, 0)
    );
    expect(led).toMatchObject({ basis: "type-sum", asOf: "2099-01-01", count: 42 });
    expect(
      withMainlineEvidence(
        () => evidence(typed.asOf),
        () => publishedCount(AIRLINES.HA, 0)
      )
    ).toEqual(typed);
  });
});

describe("the day a test's stored chart is given", () => {
  const noon = (day: string) => Date.parse(`${day}T12:00:00Z`);

  test("is yesterday while every typed fact is older", () => {
    expect(storedChartDay(["2026-10-26", undefined, "2026-09-30"], noon("2026-12-04"))).toEqual({
      day: "2026-12-03",
      clock: null,
    });
    expect(storedChartDay([], noon("2027-01-01"))).toEqual({ day: "2026-12-31", clock: null });
    expect(storedChartDay(["2026-12-02"], noon("2026-12-04")).day).toBe("2026-12-03");
  });

  test("is the day after a fact typed yesterday or today, with the clock held there if need be", () => {
    // Typed yesterday: the chart takes today, which the real clock has reached.
    expect(storedChartDay(["2026-10-26", "2026-12-03"], noon("2026-12-04"))).toEqual({
      day: "2026-12-04",
      clock: null,
    });
    // Typed today, or post-dated: the chart's day is ahead of the clock.
    for (const [typed, day] of [
      ["2026-12-04", "2026-12-05"],
      ["2026-12-31", "2027-01-01"],
    ]) {
      const chart = storedChartDay([typed, "2026-10-26"], noon("2026-12-04"));
      expect(chart.day).toBe(day);
      expect(chart.clock?.toISOString()).toBe(`${day}T12:00:00.000Z`);
    }
  });

  test("leads a fact dated only to its month from any day of that month", () => {
    expect(storedChartDay(["2026-12"], noon("2026-12-04")).day).toBe("2026-12-03");
    expect("2026-12-03" > "2026-12").toBe(true);
    expect(storedChartDay(["2027-01"], noon("2026-12-04"))).toEqual({
      day: "2027-01-01",
      clock: new Date("2027-01-01T12:00:00Z"),
    });
  });

  test("is one day either side of 00:00 UTC, whichever side the clock was read on", () => {
    const before = storedChartDay(["2026-10-26"], Date.parse("2026-11-30T23:59:59.999Z"));
    const after = storedChartDay(["2026-10-26"], Date.parse("2026-12-01T00:00:00Z"));
    expect(before).toEqual({ day: "2026-11-29", clock: null });
    expect(after).toEqual({ day: "2026-11-30", clock: null });
  });
});

describe("the hub's Alaska page and the airline-status tool", () => {
  // The stored chart is dated a day past the newest fact typed for Alaska or
  // Hawaiian, so it leads on the very day such a fact is typed.
  const CHART = storedChartDay(
    ["AS", "HA"].flatMap((code) => factsForCode(code)?.facts.map((f) => f.asOf) ?? [])
  );
  const CHART_DAY = CHART.day;
  const blockClock = () => (CHART.clock ? setSystemTime(CHART.clock) : setSystemTime());
  let clockMoved = false;
  beforeAll(() => {
    if (CHART.clock) setSystemTime(CHART.clock);
  });
  afterEach(() => {
    if (clockMoved) blockClock();
    clockMoved = false;
  });
  // Only a clock this block set is put back: one a harness set stays.
  afterAll(() => {
    if (CHART.clock) setSystemTime();
  });

  const TYPES: Array<[type: string, chartName: string, n: number, prefix: string, k: number]> = [
    ["Boeing 737 MAX 8", "Boeing 737-8 MAX", 20, "8", 12],
    ["Boeing 737 MAX 9", "Boeing 737-9 MAX", 30, "9", 24],
    ["Boeing 737-900ER", "Boeing 737-900 ER", 30, "4", 0],
    ["Boeing 737-800", "Boeing 737-800", 20, "5", 0],
    ["Boeing 787-9 Dreamliner", "Boeing 787 Dreamliner", 6, "7", 0],
  ];

  /** `hawaiian`: its two Airbus types as [connected, total], on the chart and
   * in the fleet list the chart's bounds read. `chartDay`: the chart's date. */
  async function fleet(
    hawaiian?: {
      a321: [number, number];
      a330: [number, number];
    },
    chartDay = CHART_DAY
  ): Promise<Database> {
    const db = makeSyntheticDb();
    const now = Math.floor(Date.now() / 1000);
    const q = db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
       VALUES (?, ?, 'fr24', ?, ?, ?, 'unknown', 'AS')`
    );
    const roster = (type: string, n: number, prefix: string, fleetName: string) => {
      for (let i = 0; i < n; i++)
        q.run(`N${prefix}${String(i).padStart(2, "0")}AS`, type, now, now, fleetName);
    };
    roster("Embraer E175LR", 3, "6", "horizon");
    for (const [type, , n, prefix] of TYPES) roster(type, n, prefix, "mainline");
    const partner = hawaiian
      ? ([
          ["Airbus A321neo", "Airbus A321-200neo", "2", ...hawaiian.a321],
          ["Airbus A330-200", "Airbus A330", "3", ...hawaiian.a330],
        ] as Array<[string, string, string, number, number]>)
      : [];
    const ha = db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
       VALUES (?, ?, 'fr24', ?, ?, 'mainline', 'unknown', 'HA')`
    );
    for (const [type, , prefix, , total] of partner) {
      for (let i = 0; i < total; i++)
        ha.run(`N${prefix}${String(i).padStart(2, "0")}HA`, type, now, now);
    }
    const rows = [
      ["Embraer 175", "3", "Update complete"],
      ...TYPES.map(([, chartName, n, , k]) => [chartName, k ? String(k) : "-", String(n - k)]),
      ...partner.map(([, chartName, , k, total]) => [
        chartName,
        String(k),
        k === total ? "Update complete" : String(total - k),
      ]),
    ];
    const html = `<p>This chart was last updated on ${newsroom(chartDay)}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
    await runAlaskaTrackerSync(db, async () => html);
    refreshFleetMeta(db, "AS");
    return db;
  }

  /**
   * The same chart dated the typed fact's own day, read with the clock a day
   * past it. On the real clock that chart is out of the headline for its age
   * from 92 days after the typed fact (26 Jan 2027 for the fact of 26 Oct
   * 2026), and "the typed entry stands" would then hold whatever the rule
   * did. The chart is first shown to be one that could lead, so only "no
   * newer than the typed fact" keeps it from leading.
   */
  async function fleetChartedOn(typedDay: string): Promise<Database> {
    clockMoved = true;
    setSystemTime(clockForChartDated(typedDay));
    const db = await fleet(undefined, typedDay);
    expect(storedMainlineEvidence(db, "AS").charted?.asOf).toBe(typedDay);
    return db;
  }

  const strip = (html: string) =>
    html
      .replace(/<script[\s\S]*?<\/script>/g, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&#x27;/g, "'")
      .replace(/&amp;/g, "&")
      .replace(/\s+/g, " ");
  const get = async (app: ReturnType<typeof createApp>, host: string, path: string) => {
    const r = await app.dispatch(new Request(`http://x${path}`, { headers: { Host: host } }));
    expect(r.status, `${host}${path}`).toBe(200);
    return strip(await r.text());
  };

  const NEW_CLAUSE = `On Alaska's ${longSourceDate(CHART_DAY)} tracker, 12 Boeing 737-8 MAX and 24 Boeing 737-9 MAX were connected and no 737-800, 737-900 or 787 yet`;
  const NEW_FACT =
    "Alaska's Starlink installation tracker lists as connected: all 3 Embraer 175, 12 Boeing 737-8 MAX (8 pending) and 24 Boeing 737-9 MAX (6 pending). No Boeing 737-800, Boeing 737-900 or Boeing 787 is listed as connected. Its rows add up to 39 of 109 aircraft.";

  test("both lead with the stored chart, dated, and keep the typed fact as the record", async () => {
    const db = await fleet();
    expect(storedMainlineEvidence(db, "AS").charted?.asOf).toBe(CHART_DAY);
    const app = createApp(db);
    const entry = alaska();
    const typed = typedChartFact(entry);
    const hubPage = await get(app, HUB_HOST, "/airlines/alaska");
    const tool = (
      await mcpTool(app, HUB_HOST, "get_airline_starlink_status", { airline: "Alaska" })
    ).text;
    const ownTool = (await mcpTool(app, AS_HOST, "get_airline_starlink_status", {})).text;
    for (const [where, text] of Object.entries({ hubPage, tool, ownTool })) {
      expect(text, where).toContain(NEW_CLAUSE);
      expect(text, where).not.toContain(entry.chartClause as string);
      expect(text.replace(/\s+/g, " "), where).toContain(NEW_FACT);
    }
    // The page drops a replaced fact; the tool keeps it apart, marked.
    expect(hubPage).not.toContain(typed.fact);
    for (const text of [tool, ownTool]) {
      const [current, replaced] = text.split("Earlier statements that a later one replaced");
      expect(current).toContain(`As of ${longSourceDate(CHART_DAY)}: ${NEW_FACT}`);
      expect(current).not.toContain(typed.fact);
      expect(replaced).toContain(typed.fact);
      expect(replaced).toContain(
        `Replaced by the statement dated ${longSourceDate(CHART_DAY)} that opens "Alaska's Starlink installation tracker lists as connected".`
      );
    }
    // The hub lists a tracked airline's summary only once its page is indexable.
    const llms = await get(app, HUB_HOST, "/llms.txt");
    expect(llms).not.toContain(entry.chartClause as string);
    if (llms.includes("/airlines/alaska):")) expect(llms).toContain(NEW_CLAUSE);
  });

  test("the hub's timeline holds the stored chart's entry, dated, and marks the typed one replaced", async () => {
    const app = createApp(await fleet());
    const typed = typedChartFact(alaska());
    const tool = (
      await mcpTool(app, HUB_HOST, "get_airline_starlink_status", { airline: "Alaska" })
    ).text;
    expect(tool).toContain("/timeline?airline=alaska");
    for (const path of ["/timeline?airline=alaska", "/timeline"]) {
      const r = await app.dispatch(new Request(`http://x${path}`, { headers: { Host: HUB_HOST } }));
      expect(r.status, path).toBe(200);
      const html = await r.text();
      const row = (id: string) =>
        html.match(new RegExp(`<li id="${id}"[^>]*>[\\s\\S]*?</li>`))?.[0] ?? "";
      const stored = row(`alaska-${CHART_DAY}`);
      expect(strip(stored), path).toContain(NEW_FACT);
      expect(stored, path).toContain(`dateTime="${CHART_DAY}"`);
      expect(stored, path).not.toContain('data-superseded="true"');
      const old = html
        .match(/<li id="alaska-[^"]*"[^>]*>[\s\S]*?<\/li>/g)
        ?.find((li) => strip(li).includes(typed.fact));
      expect(old, path).toContain('data-superseded="true"');
      expect(old, path).toContain(`data-replaced-by="alaska-${CHART_DAY}"`);
    }
  });

  test("with no chart newer than the typed fact, the hub's timeline is the typed record", async () => {
    const typed = typedChartFact(alaska());
    const db = await fleetChartedOn(typed.asOf);
    const text = await get(createApp(db), HUB_HOST, "/timeline?airline=alaska");
    expect(text).toContain(typed.fact);
    expect(text).not.toContain("lists as connected");
  });

  test("Hawaiian's hub page and the tool date its summary by the stored chart", async () => {
    const entry = factsForCode("HA");
    if (!entry?.chartClause) throw new Error("no Hawaiian chart clause");
    const typedDate = entry.chartClause.match(/[A-Z][a-z]+ \d{1,2}, \d{4}/)?.[0] as string;
    expect(typedDate).toBeDefined();
    const clause = (date: string) => (entry.chartClause as string).replace(typedDate, date);
    const NEW_WHOLE =
      "Alaska's Starlink installation tracker lists all 18 Airbus A321-200neo and all 24 Airbus A330 aircraft as connected.";
    const read = async (db: Database) => {
      const app = createApp(db);
      return {
        hubPage: await get(app, HUB_HOST, "/airlines/hawaiian"),
        tool: (await mcpTool(app, HUB_HOST, "get_airline_starlink_status", { airline: "Hawaiian" }))
          .text,
      };
    };

    const whole = await fleet({ a321: [18, 18], a330: [24, 24] });
    const charted = storedMainlineEvidence(whole, "AS").charted;
    expect(charted?.asOf).toBe(CHART_DAY);
    expect(charted?.types.filter((t) => t.segment === "partner").length).toBe(2);
    for (const [where, text] of Object.entries(await read(whole))) {
      expect(text, where).toContain(clause(longSourceDate(CHART_DAY)));
      expect(text, where).not.toContain(entry.chartClause);
      expect(text.replace(/\s+/g, " "), where).toContain(NEW_WHOLE);
    }

    // A chart that no longer calls a type whole, or holds no Hawaiian row:
    // the typed date stays, with the typed fact.
    const partial = await fleet({ a321: [18, 18], a330: [23, 24] });
    expect(storedMainlineEvidence(partial, "AS").charted?.asOf).toBe(CHART_DAY);
    for (const db of [partial, await fleet()]) {
      for (const [where, text] of Object.entries(await read(db))) {
        expect(text, where).toContain(entry.chartClause);
        expect(text, where).not.toContain(NEW_WHOLE);
      }
    }
  });

  test("Alaska's own pages keep the typed entry", async () => {
    const app = createApp(await fleet());
    for (const path of ["/", "/fleet", "/fleet/737-max-9", "/llms.txt", "/methodology"]) {
      const text = await get(app, AS_HOST, path);
      expect(text, path).not.toContain("lists as connected");
      expect(text, path).not.toContain(NEW_CLAUSE);
    }
  });

  test("a stored chart no newer than the typed fact changes neither", async () => {
    const entry = alaska();
    const typed = typedChartFact(entry);
    const db = await fleetChartedOn(typed.asOf);
    const app = createApp(db);
    const hubPage = await get(app, HUB_HOST, "/airlines/alaska");
    const tool = (await mcpTool(app, HUB_HOST, "get_airline_starlink_status", { airline: "AS" }))
      .text;
    for (const text of [hubPage, tool]) {
      expect(text).toContain(entry.chartClause as string);
      expect(text).toContain(typed.fact);
      expect(text).not.toContain("lists as connected");
    }
  });
});
