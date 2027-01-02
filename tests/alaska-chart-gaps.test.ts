// Where Alaska's chart counts more of a mainline type than this site names by
// tail, the Alaska pages say both figures and why, from stored data, and stop
// saying it by themselves once the figures meet.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { mainlineChartNote, typeGapSentences } from "../src/airlines/published-count";
import { AIRLINES } from "../src/airlines/registry";
import {
  alaskaPhaseNote,
  mainlineEvidence,
  withMainlineEvidence,
} from "../src/airlines/rollout-evidence";
import {
  airlineChartGaps,
  programmeHeadlineWithChart,
  storedMainlineEvidence,
} from "../src/database/airline-count";
import { logFlightAssignments } from "../src/database/assignment-log";
import { CHART_MAX_HEADLINE_AGE_DAYS, utcDay } from "../src/database/chart-bounds";
import { refreshFleetMeta } from "../src/database/database";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { createApp } from "../src/server/app";
import { makeSyntheticDb, mcpTool } from "./helpers";

const AS_HOST = "alaskastarlinktracker.com";
const HUB_HOST = "airlinestarlinktracker.com";
// The clock is read once, here, and held at that reading while the file's
// tests run. Each call used to read it afresh; a UTC midnight between the
// chart a test stored and the date it then looked for gave the two different
// days for "30 days ago".
const LOADED_MS = Date.now();
beforeAll(() => setSystemTime(new Date(LOADED_MS)));
afterAll(() => setSystemTime());
const day = (offset: number) => utcDay(LOADED_MS + offset * 86400_000);
const MONTH_NAMES = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
const newsroom = (iso: string) =>
  `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}, ${iso.slice(0, 4)}`;

const CHART: Array<[string, string, string]> = [
  ["Embraer 175", "3", "Update complete"],
  ["Boeing 737-8 MAX", "2", "2"],
  ["Boeing 737-9 MAX", "2", "3"],
  ["Boeing 737-800", "-", "2"],
];

const chartHtml = () =>
  `<p>This chart was last updated on ${newsroom(day(-20))}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${CHART.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

function seedRoster(db: Database, type: string, n: number, prefix: string, fleet: string): void {
  const now = Math.floor(Date.now() / 1000);
  const q = db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
     VALUES (?, ?, 'fr24', ?, ?, ?, 'unknown', 'AS')`
  );
  for (let i = 0; i < n; i++)
    q.run(`N${prefix}${String(i).padStart(2, "0")}AS`, type, now, now, fleet);
}

function name(db: Database, tail: string, type: string): void {
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES (?, 'Starlink', ?, ?, 'Alaska Airlines', 'mainline', NULL, 'AS')`
  ).run(type, day(-60), tail);
}

/** Two MAX 8s named of the two the chart counts; no MAX 9 named of its two. */
async function seeded(): Promise<Database> {
  const db = makeSyntheticDb();
  seedRoster(db, "Embraer E175LR", 3, "6", "horizon");
  seedRoster(db, "Boeing 737 MAX 8", 4, "8", "mainline");
  seedRoster(db, "Boeing 737 MAX 9", 5, "9", "mainline");
  seedRoster(db, "Boeing 737-800", 2, "5", "mainline");
  await runAlaskaTrackerSync(db, async () => chartHtml());
  name(db, "N800AS", "Boeing 737 MAX 8");
  name(db, "N801AS", "Boeing 737 MAX 8");
  // The regional and mainline totals the fleet page's split line reads.
  refreshFleetMeta(db, "AS");
  return db;
}

const strip = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

async function page(db: Database, host: string, path: string): Promise<string> {
  const r = await createApp(db).dispatch(
    new Request(`http://x${path}`, { headers: { Host: host } })
  );
  expect(r.status).toBe(200);
  return strip(await r.text());
}

const count = (text: string, needle: string) => text.split(needle).length - 1;
const NO_TAIL = "It doesn't say which aircraft";

describe("the chart's gap, type by type", () => {
  test("only a type the chart counts more of is a gap, with the chart's own figures", async () => {
    const db = await seeded();
    const gaps = airlineChartGaps(db, "AS");
    if (!gaps) throw new Error("gaps missing");
    expect(gaps.asOf).toBe(day(-20));
    expect(gaps.types.map((t) => t.family)).toEqual(["B737-MAX9"]);
    const [max9] = gaps.types;
    expect(max9.connected).toBeGreaterThan(max9.named);
    expect(max9.total).toBe(5);
    expect(gaps.mainline?.connected).toBe(
      (gaps.mainline?.named ?? 0) + max9.connected - max9.named
    );
  });

  test("the sentence carries Alaska's name and the chart's date, and both of our cases", async () => {
    const db = await seeded();
    const none = airlineChartGaps(db, "AS");
    if (!none) throw new Error("gaps missing");
    expect(typeGapSentences(AIRLINES.AS, none)).toMatch(
      /^Alaska counts \d+ of its \d+ Boeing 737 MAX 9s with Starlink \(its chart of [A-Z][a-z]{2} \d{1,2}, \d{4}\)\. It doesn't say which aircraft, so we list none by tail yet\.$/
    );
    expect(mainlineChartNote(AIRLINES.AS, none)).toMatch(
      /^named by tail; Alaska counts \d+ as of [A-Z][a-z]{2} \d{1,2}, \d{4}$/
    );

    name(db, "N900AS", "Boeing 737 MAX 9");
    const some = airlineChartGaps(db, "AS");
    if (!some) throw new Error("gaps missing");
    expect(typeGapSentences(AIRLINES.AS, some)).toMatch(
      /It doesn't say which aircraft, and we list \d+ by tail\.$/
    );

    // Two types behind, one of them with nothing named.
    db.run("DELETE FROM starlink_planes WHERE TailNumber = 'N801AS'");
    db.run("DELETE FROM starlink_planes WHERE TailNumber = 'N900AS'");
    const two = airlineChartGaps(db, "AS");
    if (!two) throw new Error("gaps missing");
    expect(typeGapSentences(AIRLINES.AS, two)).toMatch(
      /^Alaska counts \d+ of its \d+ Boeing 737 MAX 8s and \d+ of its \d+ Boeing 737 MAX 9s with Starlink \(its chart of [^)]+\)\. It doesn't say which aircraft, and by tail we list \d+ of the 737 MAX 8s and none of the 737 MAX 9s\.$/
    );
  });

  test("the gap goes by itself once the named tails meet the chart", async () => {
    const db = await seeded();
    name(db, "N900AS", "Boeing 737 MAX 9");
    name(db, "N901AS", "Boeing 737 MAX 9");
    expect(airlineChartGaps(db, "AS")).toBeNull();
    expect(await page(db, AS_HOST, "/fleet")).not.toContain(NO_TAIL);
  });

  test("a type's gap shows even while the fleet totals don't favour the chart", async () => {
    const db = await seeded();
    name(db, "N802AS", "Boeing 737 MAX 8");
    name(db, "N803AS", "Boeing 737 MAX 8");
    const h = programmeHeadlineWithChart(db, "AS");
    expect(h?.airlineCount).toBeNull();
    expect(h?.chartGaps?.types.map((t) => t.family)).toEqual(["B737-MAX9"]);
    // Mainline as a whole is level, so only the type is said.
    expect(h?.chartGaps?.mainline).toBeNull();
  });

  test("an airline with no chart has no gap", () => {
    expect(airlineChartGaps(makeSyntheticDb(), "UA")).toBeNull();
    expect(airlineChartGaps(makeSyntheticDb(), "AS")).toBeNull();
  });
});

describe("the pages say it once, and keep our own count in the heading", () => {
  test("/fleet says both figures under the heading, once", async () => {
    const db = await seeded();
    const gaps = airlineChartGaps(db, "AS");
    if (!gaps) throw new Error("gaps missing");
    const fleet = await page(db, AS_HOST, "/fleet");
    expect(count(fleet, typeGapSentences(AIRLINES.AS, gaps) ?? "missing")).toBe(1);
    expect(count(fleet, mainlineChartNote(AIRLINES.AS, gaps) ?? "missing")).toBe(1);
  });

  test("the home page gives the chart's mainline figure with its date, once", async () => {
    const db = await seeded();
    const home = await page(db, AS_HOST, "/");
    expect(home).toMatch(
      /Alaska's own chart counts \d+ mainline jets as of [A-Z][a-z]{2} \d{1,2}, \d{4} and doesn't say which\./
    );
    expect(count(home, "Alaska's own chart counts")).toBe(1);
    // The hero panel names the type; the answer below no longer repeats it.
    expect(count(home, "that we don't name by tail yet")).toBe(1);
  });

  test("a type page says why fewer squares are lit than Alaska counts", async () => {
    const db = await seeded();
    const max9 = await page(db, AS_HOST, "/fleet/737-max-9");
    expect(max9).toContain(
      "Alaska doesn't say which aircraft it counts, so we list none by tail yet."
    );
    // The tail list further down is the whole fleet list: it must not read
    // as the tails that sentence says we cannot name.
    expect(max9).toMatch(/All \d+ on our fleet list, with or without Starlink, in the order/);
    // A fresh database: the app keeps a rendered page for a while.
    const some = await seeded();
    name(some, "N900AS", "Boeing 737 MAX 9");
    expect(await page(some, AS_HOST, "/fleet/737-max-9")).toMatch(
      /Alaska doesn't say which aircraft it counts, so we list only \d+ by tail\./
    );
    // Level with the chart: the older note stands.
    expect(await page(db, AS_HOST, "/fleet/737-max-8")).not.toContain("which aircraft it counts");
  });

  test("the hub no longer says Alaska's own jets are checked against alaskaair.com", async () => {
    const hub = await page(await seeded(), HUB_HOST, "/airlines/alaska");
    expect(hub).not.toContain("checked one aircraft at a time against alaskaair.com");
    expect(hub).not.toContain("Checked plane by plane against alaskaair.com");
    expect(hub).toContain("alaskaair.com shows which aircraft flies a flight, not its Wi-Fi");
  });
});

// The home's sentence on the mainline jets goes by the larger of the tails
// named here and Alaska's chart, which names no aircraft and so runs ahead.
describe("the home's mainline sentence follows the chart as the rollout goes on", () => {
  const MAINLINE: Array<[type: string, chartName: string, n: number, prefix: string]> = [
    ["Boeing 737 MAX 8", "Boeing 737-8 MAX", 40, "8"],
    ["Boeing 737 MAX 9", "Boeing 737-9 MAX", 60, "9"],
    ["Boeing 737-800", "Boeing 737-800", 100, "5"],
  ];
  const NAMED = 12;

  /** 200 mainline jets, twelve MAX 8s named, and a chart counting `connected`
   * per type. No type is complete: a complete type's tails settle by name. */
  async function rollout(connected: [max8: number, max9: number, ng: number]): Promise<Database> {
    const db = makeSyntheticDb();
    seedRoster(db, "Embraer E175LR", 3, "6", "horizon");
    for (const [type, , n, prefix] of MAINLINE) seedRoster(db, type, n, prefix, "mainline");
    const rows = [
      ["Embraer 175", "3", "Update complete"],
      ...MAINLINE.map(([, chartName, n], i) => [
        chartName,
        connected[i] ? String(connected[i]) : "-",
        String(n - connected[i]),
      ]),
    ];
    const html = `<p>This chart was last updated on ${newsroom(day(-20))}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
    await runAlaskaTrackerSync(db, async () => html);
    for (let i = 0; i < NAMED; i++)
      name(db, `N8${String(i).padStart(2, "0")}AS`, "Boeing 737 MAX 8");
    refreshFleetMeta(db, "AS");
    return db;
  }

  // React splits a sentence into text nodes, which strip() parts with spaces.
  const homeOf = async (db: Database) => (await page(db, AS_HOST, "/")).replace(/ ([;.,])/g, "$1");

  const FEW_INTRO = "Every regional E175 has it; most mainline jets don't yet.";
  const FEW_ANSWER =
    "No. All regional E175s have it, but we can name only 12 of 200 mainline aircraft with it, so most 737 flights don't yet.";
  const DATED = "as of [A-Z][a-z]{2} \\d{1,2}, \\d{4}";
  // With a chart to date it by, the line under the H1 says it, and the header's
  // second sentence doesn't say it again.
  const FEW_OPENING =
    /As of [A-Z][a-z]+ \d{1,2}, \d{4}, every regional E175 has Starlink, by Alaska's count\. Most 737s don't yet\./;

  test("at today's share, a chart a few jets ahead leaves both sentences as they were", async () => {
    const db = await rollout([12, 4, 0]);
    expect(airlineChartGaps(db, "AS")?.mainline).toEqual({ connected: 16, named: NAMED });
    const home = await homeOf(db);
    expect(home).toMatch(FEW_OPENING);
    expect(home).not.toContain(FEW_INTRO);
    expect(home).toContain(FEW_ANSWER);
    expect(home).not.toContain("by Alaska's own count");
  });

  test("with no chart ahead of the named tails, the sentences are the same", async () => {
    const home = await homeOf(await rollout([12, 0, 0]));
    expect(home).toMatch(FEW_OPENING);
    expect(home).not.toContain(FEW_INTRO);
    expect(home).toContain(FEW_ANSWER);
  });

  test("a chart past half ends 'most don't', and credits the figure to Alaska, dated", async () => {
    const db = await rollout([30, 50, 50]);
    expect(airlineChartGaps(db, "AS")?.mainline).toEqual({ connected: 130, named: NAMED });
    const home = await homeOf(db);
    expect(home).not.toContain("most mainline jets don't");
    expect(home).not.toContain("most 737 flights don't");
    expect(home).toContain(
      "Every regional E175 has it; so do most mainline jets, by Alaska's own count."
    );
    expect(home).toMatch(
      new RegExp(
        `No\\. All regional E175s have it, and Alaska's own chart counts 130 mainline jets with it ${DATED}, most of them\\. It doesn't say which, and we can name only 12 of 200 by tail, so check your flight: some 737 flights still don't\\.`
      )
    );
  });

  test("a chart near half says about half, either side of it", async () => {
    for (const ng of [10, 30]) {
      const home = await homeOf(await rollout([30, 50, ng]));
      expect(home).not.toContain("most mainline jets");
      expect(home).toContain(
        "Every regional E175 has it; about half the mainline jets do too, by Alaska's own count."
      );
      expect(home).toMatch(
        new RegExp(
          `Alaska's own chart counts ${80 + ng} mainline jets with it ${DATED}, about half of them\\. It doesn't say which, and we can name only 12 of 200 by tail, so check your flight: a 737 may or may not have it yet\\.`
        )
      );
    }
  });

  test("our own count stays by tail in the panel while the sentence follows the chart", async () => {
    const few = await homeOf(await rollout([12, 4, 0]));
    const most = await homeOf(await rollout([30, 50, 50]));
    // Up to the dated opening line. Where Alaska's chart leads, the title and
    // the heading give its figure as Alaska's; apart from that figure, the
    // two pages above the sentence are the same.
    const title = (t: string) => t.slice(0, t.search(/As of [A-Z][a-z]+ \d/));
    const figureless = (t: string) => title(t).replace(/\d[\d,]* of \d[\d,]*/g, "N of M");
    expect(most).toContain("12 of 200 mainline jets");
    expect(few).toContain("12 of 200 mainline jets");
    expect(title(most).length).toBeGreaterThan(0);
    expect(title(most)).toContain("per Alaska");
    expect(figureless(most)).toBe(figureless(few));
  });

  test("named tails alone past half need no credit to the chart", async () => {
    const db = await rollout([12, 0, 0]);
    for (let i = NAMED; i < 40; i++)
      name(db, `N8${String(i).padStart(2, "0")}AS`, "Boeing 737 MAX 8");
    for (let i = 0; i < 60; i++) name(db, `N9${String(i).padStart(2, "0")}AS`, "Boeing 737 MAX 9");
    for (let i = 0; i < 30; i++) name(db, `N5${String(i).padStart(2, "0")}AS`, "Boeing 737-800");
    const home = await homeOf(db);
    expect(home).toContain("Every regional E175 has it; so do most mainline jets.");
    expect(home).toContain(
      "and we can name 130 of 200 mainline aircraft with it, most of them, so check your flight: some 737 flights still don't."
    );
  });

  test("a chart ahead inside the same band as the named tails gets no credit", async () => {
    // 90 named and 104 on the chart are both "about half" of 200.
    const db = await rollout([39, 55, 10]);
    for (let i = NAMED; i < 40; i++)
      name(db, `N8${String(i).padStart(2, "0")}AS`, "Boeing 737 MAX 8");
    for (let i = 0; i < 50; i++) name(db, `N9${String(i).padStart(2, "0")}AS`, "Boeing 737 MAX 9");
    expect(airlineChartGaps(db, "AS")?.mainline).toEqual({ connected: 104, named: 90 });
    const home = await homeOf(db);
    expect(home).toContain("Every regional E175 has it; about half the mainline jets do too.");
    expect(home).not.toContain("by Alaska's own count.");
    expect(home).toContain(
      "and we can name 90 of 200 mainline aircraft with it, about half of them, so check your flight"
    );
  });

  test("a chart that ages out after counting most never brings back 'most don't'", async () => {
    const db = await rollout([30, 50, 50]);
    db.run(
      `UPDATE fleet_progress SET sheet_updated = '${day(-(CHART_MAX_HEADLINE_AGE_DAYS + 1))}' WHERE airline = 'AS'`
    );
    expect(airlineChartGaps(db, "AS")).toBeNull();
    expect(programmeHeadlineWithChart(db, "AS")?.chartRefused).toBe(true);
    const home = await homeOf(db);
    expect(home).not.toContain("most mainline jets don't");
    expect(home).not.toContain("most 737 flights don't");
    expect(home).not.toContain("by Alaska's own count.");
    expect(home).toContain("Every regional E175 has it; mainline jets are still being fitted.");
    expect(home).toContain(
      "No. All regional E175s have it, and we can name 12 of 200 mainline aircraft with it. Alaska's chart on file is too old or unreadable to say how many more have it, so check your flight: a 737 may or may not have it yet."
    );
  });

  test("with no chart ever stored, twelve named of 200 still reads 'most don't'", async () => {
    const db = await rollout([12, 0, 0]);
    db.run("DELETE FROM fleet_progress WHERE airline = 'AS'");
    expect(programmeHeadlineWithChart(db, "AS")?.chartRefused).toBe(false);
    expect(await homeOf(db)).toContain(FEW_INTRO);
  });

  test("with no mainline jet on the fleet list the page names no share of them", async () => {
    const db = makeSyntheticDb();
    seedRoster(db, "Embraer E175LR", 3, "6", "horizon");
    const html = `<p>This chart was last updated on ${newsroom(day(-20))}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody><tr><td>Embraer 175</td><td>3</td><td>Update complete</td></tr></tbody></table>`;
    await runAlaskaTrackerSync(db, async () => html);
    refreshFleetMeta(db, "AS");
    const home = await homeOf(db);
    expect(home).not.toContain("about half");
    expect(home).not.toContain("name 0 of 0");
    expect(home).not.toContain("most mainline jets");
    expect(home).toContain("Every regional E175 has it; mainline jets are still being fitted.");
    expect(home).toContain(
      "No. All regional E175s have it, but mainline jets are still being fitted, so check your flight."
    );
  });
});

// The registry's one-line rollout note names the mainline types with nothing
// connected. It is read with no database handle by the hub's Alaska page,
// both llms.txt files, MCP and the flight answers; the server hands each
// request the stored chart and the named tails (rollout-evidence.ts).
describe("the rollout note's 'none connected yet' follows the stored chart", () => {
  const TYPED = "no 737-800, 737-900 or 787 is connected yet";
  const TYPES: Array<[type: string, chartName: string | null, n: number, prefix: string]> = [
    ["Boeing 737 MAX 8", "Boeing 737-8 MAX", 20, "8"],
    ["Boeing 737 MAX 9", "Boeing 737-9 MAX", 30, "9"],
    ["Boeing 737-900ER", "Boeing 737-900 ER", 30, "4"],
    ["Boeing 737-800", "Boeing 737-800", 20, "5"],
    ["Boeing 787-9 Dreamliner", "Boeing 787 Dreamliner", 6, "7"],
  ];

  /** `connected` per type in TYPES order; null leaves the type off the chart. */
  async function fleet(connected: Array<number | null>): Promise<Database> {
    const db = makeSyntheticDb();
    seedRoster(db, "Embraer E175LR", 3, "6", "horizon");
    for (const [type, , n, prefix] of TYPES) seedRoster(db, type, n, prefix, "mainline");
    const rows = [
      ["Embraer 175", "3", "Update complete"],
      ...TYPES.flatMap(([, chartName, n], i) => {
        const k = connected[i];
        return k === null ? [] : [[chartName, k ? String(k) : "-", String(n - k)]];
      }),
    ];
    const html = `<p>This chart was last updated on ${newsroom(day(-20))}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
    await runAlaskaTrackerSync(db, async () => html);
    refreshFleetMeta(db, "AS");
    return db;
  }

  /** Every surface that prints the note, as text. */
  async function surfaces(db: Database): Promise<Record<string, string>> {
    const app = createApp(db);
    const flight = await app.dispatch(
      new Request(`http://x/api/check-any-flight?flight_number=AS200&date=${day(20)}`, {
        headers: { Host: HUB_HOST },
      })
    );
    return {
      "hub Alaska page": await page(db, HUB_HOST, "/airlines/alaska"),
      "hub llms.txt": await page(db, HUB_HOST, "/llms.txt"),
      "Alaska llms.txt": await page(db, AS_HOST, "/llms.txt"),
      "MCP fleet answer": (await mcpTool(app, AS_HOST, "get_fleet_stats")).text,
      "flight answer": JSON.stringify(await flight.json()),
    };
  }

  const NONE_YET = /no [^.]*is connected yet/;

  test("a chart with a row of none for each type keeps the typed line, on every surface", async () => {
    const all = await surfaces(await fleet([12, 4, 0, 0, 0]));
    for (const [where, text] of Object.entries(all)) expect(text, where).toContain(TYPED);
  });

  test("a chart that counts 737-900s stops every surface saying none is connected", async () => {
    const db = await fleet([12, 4, 7, 0, 0]);
    expect(storedMainlineEvidence(db, "AS").chart).toBeInstanceOf(Map);
    const all = await surfaces(db);
    for (const [where, text] of Object.entries(all)) {
      // The hub page's dated fact ("On Alaska's October 26, 2026 tracker ...")
      // stays: it says what that chart counted, not what is connected now.
      expect(text, where).not.toMatch(/no [^.]*737-900[^.]* is connected yet/);
      expect(text, where).not.toContain(TYPED);
      expect(text, where).toContain("no 737-800 or 787 is connected yet");
    }
  });

  test("once the chart counts all three types the clause is gone", async () => {
    const all = await surfaces(await fleet([12, 4, 7, 2, 1]));
    for (const [where, text] of Object.entries(all)) {
      expect(text, where).not.toMatch(NONE_YET);
      expect(text, where).toContain("Mainline has started with the 737-8 MAX and 737-9 MAX.");
    }
  });

  test("a tail named by us counts as connected with the chart still at none", async () => {
    const db = await fleet([12, 4, 0, 0, 0]);
    name(db, "N700AS", "Boeing 787-9 Dreamliner");
    const all = await surfaces(db);
    for (const [where, text] of Object.entries(all)) {
      expect(text, where).toContain("no 737-800 or 737-900 is connected yet");
    }
  });

  test("a type the chart has no row for is not called unconnected", async () => {
    const all = await surfaces(await fleet([12, 4, 0, 0, null]));
    for (const [where, text] of Object.entries(all)) {
      expect(text, where).toContain("no 737-800 or 737-900 is connected yet");
    }
  });

  // Alaska's chart has no row for its 737-700s, so "none is connected yet" isn't
  // its word on them: the line gives ours, that we know of none, and the reason.
  const LEFT_OUT =
    /We know of no Alaska 737-700 with Starlink; Alaska's chart leaves that type out\./;

  test("the 737-700, which the chart leaves out, is said to be unknown to us, on every surface", async () => {
    const db = await fleet([12, 4, 0, 0, 0]);
    seedRoster(db, "Boeing 737-700", 3, "3", "mainline");
    for (const [where, text] of Object.entries(await surfaces(db))) {
      expect(text, where).toMatch(LEFT_OUT);
      expect(text, where).not.toMatch(/no [^.]*737-700[^.]* is connected yet/);
    }
    name(db, "N300AS", "Boeing 737-700");
    for (const [where, text] of Object.entries(await surfaces(db)))
      expect(text, where).not.toMatch(/We know of no Alaska 737-700/);
  });

  test("a chart past its headline age says nothing of any type", async () => {
    const db = await fleet([12, 4, 0, 0, 0]);
    db.run(
      `UPDATE fleet_progress SET sheet_updated = '${day(-(CHART_MAX_HEADLINE_AGE_DAYS + 1))}' WHERE airline = 'AS'`
    );
    expect(storedMainlineEvidence(db, "AS").chart).toBe("refused");
    const all = await surfaces(db);
    for (const [where, text] of Object.entries(all)) {
      expect(text, where).not.toMatch(NONE_YET);
      expect(text, where).not.toMatch(LEFT_OUT);
    }
  });

  test("outside a request nothing is checked, so no type is named", () => {
    expect(mainlineEvidence()).toBeNull();
    expect(AIRLINES.AS.rollout.phaseNote).not.toMatch(NONE_YET);
    const none = { chart: "none" as const, named: new Map<string, number>() };
    // A database with no chart stored: the line the contract goldens hold.
    expect(alaskaPhaseNote(none)).toBe(
      `Every regional E175 has Starlink. Mainline has started with the 737-8 MAX and 737-9 MAX; ${TYPED}.`
    );
    expect(
      withMainlineEvidence(
        () => none,
        () => AIRLINES.AS.rollout.phaseNote
      )
    ).toContain(TYPED);
  });
});

describe("a route page with no likely nonstop", () => {
  const typeLine = async (types: string[]) => {
    const db = await seeded();
    const now = Math.floor(LOADED_MS / 1000);
    types.forEach((tail, i) => {
      for (let d = 1; d <= 6; d++) {
        logFlightAssignments(
          db,
          "AS",
          tail,
          [
            {
              flight_number: `AS${340 + i}`,
              departure_airport: "ATL",
              arrival_airport: "SEA",
              departure_time: now - d * 86400 + i * 3600,
              arrival_time: now - d * 86400 + (i + 5) * 3600,
            },
          ],
          now
        );
      }
    });
    const res = await createApp(db).dispatch(
      new Request(`https://${AS_HOST}/route-planner/ATL/SEA`, {
        headers: { Host: AS_HOST, Accept: "text/html" },
      })
    );
    const html = (await res.text()).replace(/<!-- -->/g, "").replace(/<[^>]+>/g, "");
    expect(html.includes("seen in the past week")).toBe(true);
    return html.match(/(This nonstop flies|These nonstops fly) the [^.]*\./)?.[0];
  };

  test("counts the types behind it where we count each one", async () => {
    expect(await typeLine(["N500AS"])).toBe(
      "This nonstop flies the 737-800 (0 of 2 have Starlink)."
    );
  });

  test("names no type where the chart alone counts another's", async () => {
    expect(await typeLine(["N500AS", "N900AS"])).toBeUndefined();
  });
});
