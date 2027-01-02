// Every surface that states an Alaska fleet figure states Alaska's own count
// where its stored chart passes its bounds: the chart counts aircraft no
// source names by tail (its 737-9 MAXs in Dec 2026), so the tails we name
// alone understate the rollout several times over. Without a chart, each
// surface reads as it did. Shapes, not live values: the fixture is a small
// fleet shaped like Alaska's chart of Dec 1, 2026.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Summary, buildCardSpecs, buildShareCardSpecs } from "../scripts/generate-og-images";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { rolloutTargets } from "../src/airlines/targets";
import { utcDay } from "../src/database/chart-bounds";
import { refreshFleetMeta } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { unixNow } from "../src/database/sql/windows";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { subfleetBreakdown } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { chartPace } from "../src/utils/install-rate";
import { bodyOf, jsonOf, makeSyntheticDb, mcpInitialize, mcpTool, readableText } from "./helpers";

const HUB = SITES.airline.canonicalHost;
const AS_HOST = SITES.alaska.canonicalHost;
const text = async (d: Database, path: string, host: string) => {
  const { status, text: body } = await bodyOf(createApp(d), path, host);
  expect(status, `${host}${path}`).toBe(200);
  return readableText(body);
};
/** The same page as its reader has it, with no tags between the words. */
const words = async (d: Database, path: string, host: string) =>
  (await text(d, path, host)).replace(/<[^>]+>/g, "").replace(/\s+/g, " ");

const day = (offset: number) => utcDay(Date.now() + offset * 86400_000);
const MONTH_NAMES = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
const newsroom = (iso: string) =>
  `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}, ${iso.slice(0, 4)}`;

// Connected, pending: 7 of 17 on the chart; we name 2 MAX 8s, none else.
const CHART: Array<[string, string, string]> = [
  ["Embraer 175", "3", "Update complete"],
  ["Boeing 737-800", "-", "2"],
  ["Boeing 737-8 MAX", "2", "2"],
  ["Boeing 737-900 ER", "-", "3"],
  ["Boeing 737-9 MAX", "2", "3"],
];
const CHART_DAY = day(-2);
// The chart before it, 38 days earlier: only the E175s and one MAX 8 then,
// 4 of 17. 7 - 4 over 38 days is a rise of about 2.4 a month.
const EARLIER: Array<[string, string, string]> = [
  ["Embraer 175", "3", "Update complete"],
  ["Boeing 737-800", "-", "2"],
  ["Boeing 737-8 MAX", "1", "3"],
  ["Boeing 737-900 ER", "-", "3"],
  ["Boeing 737-9 MAX", "-", "5"],
];
const EARLIER_DAY = day(-40);
const chartHtml = (rows = CHART, asOf = CHART_DAY) =>
  `<p>This chart was last updated on ${newsroom(asOf)}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

const now = unixNow();

function seedRoster(d: Database, type: string, n: number, prefix: string, fleet: string): void {
  const q = d.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
     VALUES (?, ?, 'fr24', ?, ?, ?, 'unknown', 'AS')`
  );
  for (let i = 0; i < n; i++) q.run(`N${prefix}${i}AS`, type, now, now, fleet);
}

function name(d: Database, tail: string, type: string, found: string): void {
  d.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES (?, 'Starlink', ?, ?, 'Alaska Airlines', 'mainline', NULL, 'AS')`
  ).run(type, found, tail);
}

function seed(d: Database): void {
  seedRoster(d, "Embraer E175LR", 3, "60", "horizon");
  seedRoster(d, "Boeing 737-800", 2, "50", "mainline");
  seedRoster(d, "Boeing 737 MAX 8", 4, "80", "mainline");
  seedRoster(d, "Boeing 737-990ER", 3, "40", "mainline");
  seedRoster(d, "Boeing 737 MAX 9", 5, "90", "mainline");
  name(d, "N800AS", "Boeing 737 MAX 8", day(-60));
  name(d, "N801AS", "Boeing 737 MAX 8", day(-60));
  refreshFleetMeta(d, "AS");
}

let db: Database;
let noChart: Database;

beforeAll(async () => {
  db = makeSyntheticDb();
  seed(db);
  await runAlaskaTrackerSync(db, async () => chartHtml(EARLIER, EARLIER_DAY));
  await runAlaskaTrackerSync(db, async () => chartHtml());
  noChart = makeSyntheticDb();
  seed(noChart);
});

afterAll(() => {
  db.close();
  noChart.close();
});

const reader = (d: Database) => createReaderFactory(d)("AS");

describe("fleet groups: the compare pages and the route comparer", () => {
  const mainline = (d: Database) => {
    const row = subfleetBreakdown(AIRLINES.AS, reader(d)).find((b) => b.key === "mainline");
    if (!row || row.synthetic) throw new Error("no counted mainline group");
    return row;
  };

  test("Alaska's mainline group reads the chart's count, and says so", () => {
    const row = mainline(db);
    // MAX 8 2 of 4, MAX 9 2 of 5, none of the 737-800s or -900s: 4 of 14.
    expect(row.equipped).toBe(4);
    expect(row.total).toBe(14);
    expect(row.pct).toBeCloseTo(4 / 14, 6);
    expect(row.chart?.asOf).toBe(CHART_DAY);
  });

  test("without a chart, the tails we name, with no source", () => {
    const row = mainline(noChart);
    expect(row.equipped).toBe(2);
    expect(row.total).toBe(14);
    expect(row.chart).toBeUndefined();
  });

  test("a group the programme fixes keeps its rule", () => {
    const horizon = subfleetBreakdown(AIRLINES.AS, reader(db)).find((b) => b.key === "horizon");
    expect(horizon?.synthetic).toBe(true);
    expect(horizon?.pct).toBe(1);
  });
});

describe("the hub home's Alaska row", () => {
  test("leads with Alaska's own count, dated, with ours beneath", async () => {
    const page = await words(db, "/", HUB);
    expect(page).toContain("7 of 17 · 41%");
    expect(page).toContain("Per Alaska's own chart, as of ");
    expect(page).toMatch(/On our list: \d+ of 17\b/);
  });

  test("without a chart, only our count", async () => {
    const page = await words(noChart, "/", HUB);
    expect(page).toContain("2 of 17 · 11%");
    expect(page).not.toContain("Alaska's own chart");
  });
});

describe("the install pace page", () => {
  // Alaska's targets: its whole fleet, 17 here, and half of the 402 its own
  // statement implies, 201. The half's row gives Alaska's own later word in
  // place of a count to go, once one is typed (targets.ts).
  const halfCounts = rolloutTargets("AS").some((t) => t.fractionOfTracked === 0.5 && !t.saidSince);
  const toGo = (equipped: number) =>
    [17, ...(halfCounts ? [201] : [])].map((target) => `· ${target - equipped} to go`);
  const TO_GO_CHART = toGo(7);
  const TO_GO_NAMED = toGo(2);

  test("the pace is the chart's own rise, between two of its dates", () => {
    const chart = (asOf: string, rows: Array<[string, number]>) => ({
      asOf,
      types: rows.map(([family, connected]) => ({ family, connected })),
    });
    const before = chart(EARLIER_DAY, [
      ["E175", 3],
      ["B737-MAX8", 1],
      ["B737-MAX9", 0],
    ]);
    const after = chart(CHART_DAY, [
      ["E175", 3],
      ["B737-MAX8", 2],
      ["B737-MAX9", 2],
    ]);
    expect(chartPace([before, after])).toEqual({ monthly: 2.4, from: EARLIER_DAY, to: CHART_DAY });
    // A type the earlier chart has no line for is no install between them.
    const withPartner = chart(CHART_DAY, [
      ["E175", 3],
      ["B737-MAX8", 2],
      ["B737-MAX9", 2],
      ["A330", 24],
    ]);
    expect(chartPace([before, withPartner])?.monthly).toBe(2.4);
    // One chart, or two too close together, measure no pace.
    expect(chartPace([after])).toBeNull();
    expect(chartPace([chart(day(-10), [["E175", 3]]), after])).toBeNull();
  });

  for (const [where, host] of [
    ["Alaska's own page", AS_HOST],
    ["the hub's page", HUB],
  ] as const) {
    test(`${where} measures Alaska's targets on Alaska's own chart`, async () => {
      const page = await text(db, "/install-rate", host);
      for (const n of TO_GO_CHART) expect(page).toContain(n);
      for (const n of TO_GO_NAMED) expect(page).not.toContain(n);
      expect(page).toContain("Alaska's own chart of");
      expect(page).toContain("about 2 a month between Alaska's own charts of");
    });

    test(`${where} without a chart keeps our count and our pace`, async () => {
      const page = await text(noChart, "/install-rate", host);
      for (const n of TO_GO_NAMED) expect(page).toContain(n);
      expect(page).not.toContain("own chart");
    });
  }
});

describe("the assistant connection on Alaska's host", () => {
  const stats = async (d: Database) =>
    (await mcpTool(createApp(d), AS_HOST, "get_fleet_stats")).text;
  const reality = async (d: Database) => {
    const init = (await mcpInitialize(createApp(d), AS_HOST)) as {
      result: { instructions: string };
    };
    return init.result.instructions.match(/Fleet reality[\s\S]*?\n\n/)?.[0] ?? "";
  };

  test("the fleet stats lead with Alaska's own count and give its mainline and type figures", async () => {
    const text = await stats(db);
    expect(text).toContain(
      "**Alaska's own count (the site's headline)**: 7 of 17 aircraft (41%) have Starlink WiFi"
    );
    expect(text).toContain("aircraft no source names by tail included");
    // The tails we name stay, each said as ours.
    expect(text).toMatch(
      /\*\*Mainline Fleet\*\*: 2 of 14 aircraft \(14%\) named by tail; Alaska's own chart counts 4 of 14 aircraft \(28%\)/
    );
    // The group's name mid-sentence, in prose case: not "of its Mainline (737/787) group".
    expect(text).toContain("of its mainline 737/787 group");
    expect(text).not.toContain("of its Mainline (");
    expect(text).toMatch(
      /B737-MAX9: 0 of 5 \(0%\) named by tail; Alaska counts 2 of its 5 \(40%\)/
    );
  });

  test("the setup text gives the chart's mainline share beside ours", async () => {
    const line = (await reality(db)).split("\n").find((l) => l.includes("Mainline"));
    expect(line).toContain("Mainline: 28% Starlink by Alaska's own chart (");
    expect(line).toContain("; 14% of the aircraft we name by tail");
  });

  test("without a chart, our count alone", async () => {
    const text = await stats(noChart);
    expect(text).not.toContain("own count");
    expect(text).not.toContain("own chart");
    expect(await reality(noChart)).toContain("• Mainline: 14% Starlink\n");
  });
});

describe("/api/fleet-summary", () => {
  type Count = { installed: number; total: number; percentage: number | null; asOf: string };
  type Row = {
    code: string;
    installed: number;
    total: number;
    airlineCount?: Count & { source: string; url: string };
    families: Array<{ family: string; installed: number; total: number; airlineCount?: Count }>;
  };
  const alaska = async (d: Database) => {
    const { airlines } = (await jsonOf(createApp(d), "/api/fleet-summary", HUB)) as {
      airlines: Row[];
    };
    const row = airlines.find((a) => a.code === "AS");
    if (!row) throw new Error("no Alaska row");
    return { row, airlines };
  };

  test("adds Alaska's own count beside the aircraft we name, at the airline and by type", async () => {
    const { row } = await alaska(db);
    // `installed` stays the aircraft we name: fewer than the chart counts.
    expect(row.installed).toBeLessThan(row.airlineCount?.installed ?? 0);
    expect(row.airlineCount).toMatchObject({ installed: 7, total: 17, percentage: 41 });
    expect(row.airlineCount?.asOf).toBe(CHART_DAY);
    expect(typeof row.airlineCount?.url).toBe("string");
    const max9 = row.families.find((f) => f.family === "B737-MAX9");
    expect(max9?.installed).toBe(0);
    expect(max9?.airlineCount).toEqual({ installed: 2, total: 5, percentage: 40, asOf: CHART_DAY });
  });

  test("without a chart, and for every other airline, no key is added", async () => {
    const { row } = await alaska(noChart);
    expect(row.airlineCount).toBeUndefined();
    for (const f of row.families) expect(f.airlineCount, f.family).toBeUndefined();
    for (const a of (await alaska(db)).airlines.filter((x) => x.code !== "AS")) {
      expect(a.airlineCount, a.code).toBeUndefined();
      for (const f of a.families) expect(f.airlineCount, `${a.code} ${f.family}`).toBeUndefined();
    }
  });
});

// The picture on a shared link said 105 planes while the page it opened led
// with Alaska's 171 of 379. Here both are drawn from one database: the cards
// from the summary the server answers, the page from the server itself.
describe("Alaska's shared pictures and the page they open", () => {
  const cards = async (d: Database) => {
    const summary = (await jsonOf(createApp(d), "/api/fleet-summary", HUB)) as Summary;
    const alaska = { airlines: summary.airlines.filter((a) => a.code === "AS") };
    const [og] = await buildCardSpecs(alaska, async () => null);
    const [share] = buildShareCardSpecs(alaska);
    return [og, share].map((c) => c.params);
  };
  const heading = async (d: Database) => {
    const { text: body } = await bodyOf(createApp(d), "/", AS_HOST);
    return readableText(body.match(/<h1[^>]*>[\s\S]*?<\/h1>/)?.[0] ?? "")
      .replace(/\s+/g, " ")
      .toUpperCase();
  };

  test("lead with the same count, in the same words, by the same owner", async () => {
    const h1 = await heading(db);
    for (const card of await cards(db)) {
      expect(h1).toContain(`${card.get("count")} ${card.get("sub")}`);
      expect(card.get("date")).toBe(CHART_DAY);
    }
  });

  test("without a chart, neither credits Alaska with a count", async () => {
    expect(await heading(noChart)).not.toContain("PER ALASKA");
    for (const card of await cards(noChart)) {
      expect(card.get("sub")).not.toContain("PER ALASKA");
      expect(card.get("note")).toBe("ALASKA-OPERATED ONLY");
    }
  });
});
