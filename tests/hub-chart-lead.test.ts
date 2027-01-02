// The comparison site leads Alaska's rows with Alaska's own chart while it
// counts more of the aircraft Alaska operates than we name, says whose the
// figure is and of which day, and keeps our count beneath it. It once led
// with ours alone: "105 of 348 · 30%" above a table that gave 36 mainline
// jets, on a day the chart's figure for the same aircraft was 129 of 337.
// Shapes, not live values: the fixture is a small fleet of the same make-up.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type Summary,
  buildCardSpecs,
  buildShareCardSpecs,
  hubGridCards,
  hubGridNote,
} from "../scripts/generate-og-images";
import { figureDatesNote, publishedCount, rowLead } from "../src/airlines/published-count";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { formatFactDate } from "../src/airlines/rollout-facts";
import { AirlineProgressList, shareIsPublishable, trackedStage } from "../src/components/atoms";
import { airlineOperatedChartCount } from "../src/database/airline-count";
import { CHART_MAX_HEADLINE_AGE_DAYS, utcDay } from "../src/database/chart-bounds";
import { refreshFleetMeta, setMeta } from "../src/database/database";
import type { AirlineChartCount } from "../src/database/roster";
import { unixNow } from "../src/database/sql/windows";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { createApp } from "../src/server/app";
import type { PerAirlineStat } from "../src/types";
import {
  bodyOf,
  jsonOf,
  makeSyntheticDb,
  mcpReq,
  mcpTool,
  readableText,
  toolText,
} from "./helpers";

const HUB = SITES.airline.canonicalHost;
const day = (offset: number) => utcDay(Date.now() + offset * 86400_000);
const MONTHS = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
const newsroom = (iso: string) =>
  `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}, ${iso.slice(0, 4)}`;

// Alaska's own lines: 7 of 17 connected. With Hawaiian's Airbus jets, 11 of 21.
// Our list has 18 of Alaska's own: the chart has no line for the 737-700.
const chartHtml = (asOf: string, more: string[][] = []) =>
  `<p>This chart was last updated on ${newsroom(asOf)}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead><tbody>${[
    ["Embraer 175", "3", "Update complete"],
    ["Airbus A321-200neo", "2", "Update complete"],
    ["Airbus A330", "2", "Update complete"],
    ["Boeing 737-800", "-", "2"],
    ["Boeing 737-8 MAX", "2", "2"],
    ["Boeing 737-900 ER", "-", "3"],
    ["Boeing 737-9 MAX", "2", "3"],
    ...more,
  ]
    .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
    .join("")}</tbody></table>`;

const now = unixNow();
const list = (
  d: Database,
  airline: string,
  type: string,
  n: number,
  prefix: string,
  fleet: string
) => {
  const q = d.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
     VALUES (?, ?, 'fr24', ?, ?, ?, 'unknown', ?)`
  );
  for (let i = 0; i < n; i++) q.run(`N${prefix}${i}`, type, now, now, fleet, airline);
};
const equip = (d: Database, airline: string, type: string, tails: string[]) => {
  const q = d.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES (?, 'Starlink', ?, ?, ?, 'mainline', NULL, ?)`
  );
  for (const t of tails) q.run(type, day(-60), t, AIRLINES[airline].name, airline);
};

/** Alaska with `named` 737-9 MAXs beside its E175s and two 737-8 MAXs, United
 * between our count of Alaska and Alaska's own, and Hawaiian's Airbus jets. */
async function seeded(o: {
  chart?: string;
  named?: number;
  dreamliners?: { listed: number; charted: number };
}): Promise<Database> {
  const d = makeSyntheticDb();
  list(d, "AS", "Embraer E175LR", 3, "60", "horizon");
  list(d, "AS", "Boeing 737-790", 1, "70", "mainline");
  list(d, "AS", "Boeing 737-890", 2, "50", "mainline");
  list(d, "AS", "Boeing 737 MAX 8", 4, "80", "mainline");
  list(d, "AS", "Boeing 737-990ER", 3, "40", "mainline");
  list(d, "AS", "Boeing 737 MAX 9", 5, "90", "mainline");
  list(d, "AS", "Boeing 787-9 Dreamliner", o.dreamliners?.listed ?? 0, "78", "mainline");
  list(d, "HA", "Airbus A321-271N", 2, "21", "mainline");
  list(d, "HA", "Airbus A330-243", 2, "33", "mainline");
  list(d, "UA", "Boeing 737-824", 12, "10", "mainline");
  equip(d, "AS", "Embraer E175LR", ["N600", "N601", "N602"]);
  equip(d, "AS", "Boeing 737 MAX 8", ["N800", "N801"]);
  equip(
    d,
    "AS",
    "Boeing 737 MAX 9",
    Array.from({ length: o.named ?? 0 }, (_, i) => `N90${i}`)
  );
  equip(d, "HA", "Airbus A321-271N", ["N210", "N211"]);
  equip(d, "HA", "Airbus A330-243", ["N330", "N331"]);
  equip(d, "UA", "Boeing 737-824", ["N100", "N101", "N102", "N103", "N104", "N105"]);
  for (const a of ["AS", "HA", "UA"]) {
    refreshFleetMeta(d, a);
    setMeta(d, "lastUpdated", new Date().toISOString(), a);
  }
  const { chart } = o;
  const more = o.dreamliners ? [["Boeing 787", "-", `${o.dreamliners.charted}`]] : [];
  if (chart) await runAlaskaTrackerSync(d, async () => chartHtml(chart, more));
  return d;
}

const CHART_DAY = day(-20);
const PAGES = [
  "/",
  "/airlines",
  "/airlines/alaska",
  "/install-rate",
  "/compare/alaska-vs-hawaiian",
  "/compare/alaska-vs-united",
];
const read = async (d: Database, path: string) => {
  const { status, text } = await bodyOf(createApp(d), path, HUB);
  expect(status, path).toBe(200);
  // Tags out, so a figure split between elements reads as it does on the page.
  return readableText(text.replace(/<(script|style|title)[\s\S]*?<\/\1>|<!--.*?-->|<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .replace(/ ([.,])/g, "$1");
};

let led: Database;
let bare: Database;
let old: Database;
let passed: Database;
beforeAll(async () => {
  led = await seeded({ chart: CHART_DAY });
  bare = await seeded({});
  old = await seeded({ chart: day(-CHART_MAX_HEADLINE_AGE_DAYS - 2) });
  // The two 737-9 MAXs the chart counts, named: seven, as many as it.
  passed = await seeded({ chart: CHART_DAY, named: 2 });
});
afterAll(() => {
  for (const d of [led, bare, old, passed]) d.close();
});

describe("while Alaska's chart counts more than we name", () => {
  for (const path of PAGES) {
    test(`${path} leads with the chart's figure, its date, and ours beneath`, async () => {
      const page = await read(led, path);
      const lead = page.indexOf("7 of 17");
      const ours = page.search(/On our list: 5 of 18,? as of [A-Z][a-z]{2} \d+, \d{4}/);
      expect(lead).toBeGreaterThan(-1);
      expect(ours).toBeGreaterThan(lead);
      expect(page.toLowerCase()).toContain(`as of ${formatFactDate(CHART_DAY).toLowerCase()}`);
      expect(page).toContain("41%");
      // Our own share of the same row is stated nowhere: 5 of 18 is 27%.
      expect(page).not.toContain("27%");
    });
  }

  test("the chart over Hawaiian's jets too is said once, as that", async () => {
    for (const path of ["/", "/airlines", "/airlines/alaska", "/compare/alaska-vs-united"]) {
      const page = await read(led, path);
      expect(page, path).toContain("With Hawaiian A321neo & A330, Alaska's chart counts 11 of 21.");
    }
  });

  test("the pages that compare say why the two counts differ", async () => {
    for (const path of ["/airlines", "/airlines/alaska", "/compare/alaska-vs-united"]) {
      const page = await read(led, path);
      expect(page, path).toContain("that we don't name by tail yet.");
      expect(page, path).toContain("leaves out the 1 Boeing 737-700 on our fleet list");
    }
  });

  test("two figures of two days each carry their own", async () => {
    for (const path of ["/", "/airlines"]) {
      expect(await read(led, path), path).toContain(
        `Alaska's figure is our sum of its chart's counts of Alaska-operated aircraft, as of ${formatFactDate(CHART_DAY)}. United's is our count, as of `
      );
    }
    const pair = await read(led, "/compare/alaska-vs-united");
    expect(pair).toContain(
      `of the Alaska-operated aircraft on its own chart, as of ${formatFactDate(CHART_DAY)}.`
    );
    expect(pair).toContain("United's share is our count of its whole fleet, as of ");
    expect(pair).not.toContain("Shares are of each airline's whole fleet");
  });

  // Its bars stopped in September beside "about 11 a month" on the chart.
  test("the monthly bars say that the chart's other aircraft aren't among them", async () => {
    const aside = "a month with none here can still have had installs.";
    expect(await read(led, "/install-rate")).toContain(aside);
    expect(await read(bare, "/install-rate")).not.toContain(aside);
  });

  test("the detail page stops calling the figure our count", async () => {
    expect(await read(led, "/airlines/alaska")).not.toContain("This is our count today");
    expect(await read(bare, "/airlines/alaska")).toContain("This is our count today");
  });

  // United's six stand between our count of Alaska (five) and Alaska's (seven).
  test("every list and the ranking answer order by the same figure", async () => {
    const list = (alaska: string) => ({ alaska, united: "6 of 12" });
    const answer = (alaska: string) => ({
      alaska: `${alaska} Alaska-operated`,
      united: ", with 6",
    });
    const alaskaFirst = async (d: Database, path: string, from: string, own: string) => {
      const page = await read(d, path);
      const part = page.slice(page.indexOf(from));
      const said = from.endsWith("?") ? answer(own.split(" ")[0]) : list(own);
      const at = [part.indexOf(said.alaska), part.search(new RegExp(`${said.united}|\\(6\\)`))];
      for (const i of at) expect(i, `${path}: ${from}`).toBeGreaterThan(-1);
      return at[0] < at[1];
    };
    for (const [path, from] of [
      ["/", "Where each tracked rollout stands"],
      ["/", "Which airline has the most Starlink planes?"],
      ["/airlines", "Tracked here"],
    ]) {
      expect(await alaskaFirst(led, path, from, "7 of 17"), `${path}: ${from}`).toBe(true);
      expect(await alaskaFirst(bare, path, from, "5 of 18"), `${path}: ${from}`).toBe(false);
    }
  });

  test("the fleet summary keeps its figures and adds the chart's", async () => {
    type Row = Summary["airlines"][number] & { airlineOperatedCount?: { percentage: number } };
    const rows = async (d: Database) =>
      ((await jsonOf(createApp(d), "/api/fleet-summary", HUB)) as { airlines: Row[] }).airlines;
    const without = await rows(bare);
    for (const a of await rows(led)) {
      const b = without.find((x) => x.code === a.code);
      expect([a.installed, a.total, a.percentage]).toEqual([b?.installed, b?.total, b?.percentage]);
      expect(b?.airlineOperatedCount, a.code).toBeUndefined();
      if (a.code !== "AS") expect(a.airlineOperatedCount, a.code).toBeUndefined();
      else
        expect(a.airlineOperatedCount).toMatchObject({
          installed: 7,
          total: 17,
          percentage: 41,
          asOf: CHART_DAY,
        });
    }
  });

  test("the shared picture gives the share the pages give, and credits it", async () => {
    const summary = (await jsonOf(createApp(led), "/api/fleet-summary", HUB)) as Summary;
    const card = hubGridCards(summary).find((c) => c.name === "ALASKA");
    expect(card).toMatchObject({ pct: 41 });
    const note = `ALASKA'S SHARE: ITS OWN COUNT, ${formatFactDate(CHART_DAY).toUpperCase()}`;
    const og = (await buildCardSpecs(summary, async () => null)).at(-1);
    const share = buildShareCardSpecs(summary).at(-1);
    for (const spec of [og, share]) expect(spec?.params.get("note")).toBe(note);
    const ours = (await jsonOf(createApp(bare), "/api/fleet-summary", HUB)) as Summary;
    expect(hubGridCards(ours).find((c) => c.name === "ALASKA")).toMatchObject({ pct: 27 });
    expect(hubGridNote(ours)).toBe("");
  });
});

describe("where the chart does not lead, the pages read as with no chart of it", () => {
  const states: Array<[string, () => Database, number]> = [
    ["no chart", () => bare, 5],
    ["a chart too old to lead", () => old, 5],
    ["our list as long as the chart's count", () => passed, 7],
  ];
  for (const [state, db, n] of states) {
    test(state, async () => {
      for (const path of PAGES) {
        const page = await read(db(), path);
        expect(page, path).toContain(`${n} of 18`);
        expect(page, path).not.toContain("On our list:");
        expect(page, path).not.toContain("Alaska's figure is our sum");
      }
      expect(await read(db(), "/compare/alaska-vs-united")).toContain(
        "Shares are of each airline's whole fleet."
      );
    });
  }
});

describe("the assistants' answers beside the row", () => {
  const stats = async (d: Database) => (await mcpTool(createApp(d), HUB, "get_fleet_stats")).text;
  const stages = async (d: Database) =>
    (await mcpTool(createApp(d), HUB, "get_airline_starlink_status")).text;
  const undated = (text: string) => text.replace(/\(as of [^)]*\)/, "");
  const CHART_LINE = /\n\*\*Alaska Airlines, by Alaska's own chart[^\n]*/;
  const BY_CHART = " (for Alaska, its own chart's count, while that is higher than ours)";

  test("the chart's line stands right below ours, with whose, when and why", async () => {
    const text = await stats(led);
    const lines = text.split("\n");
    const ours = lines.findIndex((l) =>
      l.startsWith("**Alaska Airlines**: 5 of 18 aircraft (27%)")
    );
    expect(ours).toBeGreaterThan(-1);
    expect(lines[ours + 1]).toBe(
      `**Alaska Airlines, by Alaska's own chart**: 7 of 17 aircraft (41%) as of ${formatFactDate(CHART_DAY)}, the figure our comparison site, ${HUB}, leads with. Both numbers are our sums of the chart's counts, leaving out Hawaiian A321neo & A330. This and the 5 of 18 above are two counts of one airline's aircraft, so never add them: the 5, used in the total at the top, are the aircraft we can identify by tail number. The chart shows Starlink on 2 more of type 737 MAX 9 than we can identify. The fleet sizes, 17 and 18, count every aircraft, with Starlink or not: the chart leaves out our 1 of type 737-700.`
    );
    expect(text.match(/by Alaska's own chart/g)).toHaveLength(1);
  });

  // "Counts 2 of type 787 where we list 3" once stood beside the Starlink
  // counts, right below "no 787 is connected yet", and read as two with it.
  test("a type's fleet size is said as one, apart from the Starlink counts", async () => {
    const d = await seeded({ chart: CHART_DAY, dreamliners: { listed: 3, charted: 2 } });
    const lines = (await stats(d)).split("\n");
    d.close();
    const at = lines.findIndex((l) => l.startsWith("**Alaska Airlines, by Alaska's own chart**"));
    expect(lines[at - 1]).toMatch(/no [^.]*787 is connected yet\./);
    expect(lines[at]).toEndWith(
      "The chart shows Starlink on 2 more of type 737 MAX 9 than we can identify. The fleet sizes, 19 and 21, count every aircraft, with Starlink or not: the chart leaves out our 1 of type 737-700 and lists 2 of type 787 where we list 3."
    );
  });

  // Seeded alike but for the chart, so what is left must be the same bytes.
  // Hawaiian's line and the rollout notes read the same chart, so they are not
  // compared.
  test("every other line is the one said without the chart", async () => {
    const rest = (text: string) =>
      undated(text)
        .split("\n")
        .filter((l) => !l.startsWith("**Hawaiian Airlines**"))
        .map((l) => l.split(" — ")[0]);
    expect(rest((await stats(led)).replace(CHART_LINE, ""))).toEqual(rest(await stats(bare)));
  });

  test("an answer for every airline on another host names the site that leads with it", async () => {
    const res = await createApp(led).dispatch(
      mcpReq(
        SITES.united.canonicalHost,
        "tools/call",
        { name: "get_fleet_stats", arguments: {} },
        { query: "?scope=ALL" }
      )
    );
    const { text } = toolText(await res.json());
    expect(text).toMatch(
      /7 of 17 aircraft \(41%\) as of [^.]*, the figure our comparison site, airlinestarlinktracker\.com, leads with\./
    );
  });

  for (const [state, db, n] of [
    ["no chart", () => bare, 5],
    ["a chart too old to lead", () => old, 5],
    ["our list as long as the chart's count", () => passed, 7],
  ] as Array<[string, () => Database, number]>) {
    test(`${state}: our count alone, and stages by our counts`, async () => {
      const text = await stats(db());
      expect(text).toContain(`**Alaska Airlines**: ${n} of 18 aircraft`);
      expect(text).not.toContain("by Alaska's own chart");
      const list = await stages(db());
      expect(list).toContain("their stage follows our own counts and programme notes, as on ");
      expect(list).not.toContain(BY_CHART);
    });
  }

  test("the list of stages says whose count Alaska's follows while the chart leads", async () => {
    const list = await stages(led);
    expect(list).toContain(
      `their stage follows our own counts and programme notes${BY_CHART}, as on `
    );
    expect(list.replace(BY_CHART, "")).toContain(
      "their stage follows our own counts and programme notes, as on "
    );
  });

  test("a single airline's server keeps its answer", async () => {
    for (const site of [SITES.alaska, SITES.united]) {
      const { text } = await mcpTool(createApp(led), site.canonicalHost, "get_fleet_stats");
      expect(text, site.canonicalHost).not.toContain("by Alaska's own chart");
    }
  });
});

describe("what the row's lead leaves alone", () => {
  test("Alaska's own site leads with its whole programme, as it did", async () => {
    const { text } = await bodyOf(createApp(led), "/", SITES.alaska.canonicalHost);
    expect(text).toContain("11 of 21");
    expect(text).not.toContain("7 of 17");
  });
});

describe("one rule for the row's figure", () => {
  const cfg = AIRLINES.AS;
  const chart = (connected: number, total: number): AirlineChartCount => ({
    connected,
    total,
    asOf: "2026-12-01",
    sourceLabel: "s",
    url: "https://example.com/",
    unnamed: [],
    rosterDiff: [],
  });
  const stat = (starlink: number, total: number, own?: AirlineChartCount): PerAirlineStat => ({
    code: "AS",
    name: cfg.name,
    starlink,
    total,
    operatedCount: own ?? null,
  });

  test("the partner's lines are left out, and the named count sets the bar", () => {
    expect(airlineOperatedChartCount(led, "AS", 5)).toMatchObject({ connected: 7, total: 17 });
    expect(airlineOperatedChartCount(led, "AS", 7)).toBeNull();
    expect(airlineOperatedChartCount(led, "UA", 0)).toBeNull();
  });

  test("a chart that leads one scope and not the other says only what leads", () => {
    const row = (own: AirlineChartCount | null, whole: AirlineChartCount | null) =>
      readableText(
        renderToStaticMarkup(
          React.createElement(AirlineProgressList, {
            stats: [{ ...stat(105, 348), operatedCount: own, airlineCount: whole }],
          })
        ).replace(/<[^>]+>/g, "")
      );
    const both = row(chart(129, 337), chart(171, 379));
    expect(both).toContain("129 of 337 · 38%");
    expect(both).toContain("Alaska's chart counts 171 of 379.");
    const ownOnly = row(chart(129, 337), null);
    expect(ownOnly).toContain("129 of 337 · 38%");
    expect(ownOnly).not.toContain("With Hawaiian");
    const wholeOnly = row(null, chart(171, 379));
    expect(wholeOnly).toContain("105 of 348 · 30%");
    expect(wholeOnly).toContain("Alaska's own chart counts 171 of 379 as of Dec 1, 2026");
    expect(wholeOnly).not.toContain("On our list");
  });

  test("the stage moves with the figure shown", () => {
    expect(trackedStage(cfg, stat(105, 348)).stage).toBe("Installing");
    expect(trackedStage(cfg, stat(105, 348, chart(129, 337))).stage).toBe("Installing");
    expect(trackedStage(cfg, stat(105, 348, chart(203, 337))).stage).toBe("Mostly done");
  });

  test("a chart that leaves types out never calls the whole fleet complete", () => {
    expect(trackedStage(cfg, stat(105, 348, chart(337, 337))).stage).toBe("Mostly done");
    expect(trackedStage(cfg, stat(105, 337, chart(337, 337))).stage).toBe("Complete");
    expect(trackedStage(cfg, stat(348, 348)).stage).toBe("Complete");
  });

  test("a count above its own total still gives no share", () => {
    expect(shareIsPublishable(cfg, stat(105, 348, chart(340, 337)))).toBe(false);
  });

  test("a row with no chart is our count, and needs no note of dates", () => {
    expect(rowLead(stat(105, 348))).toEqual({ n: 105, total: 348, own: null });
    expect(publishedCount(cfg, 105, null)).toEqual({ basis: "tracked", count: 105 });
    expect(figureDatesNote([{ cfg, stat: stat(105, 348) }])).toBeNull();
  });
});
