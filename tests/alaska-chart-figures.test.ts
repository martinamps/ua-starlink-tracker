// Every surface that states an Alaska fleet figure states Alaska's own count
// where its stored chart passes its bounds: the chart counts aircraft no
// source names by tail (its 737-9 MAXs in Dec 2026), so the tails we name
// alone understate the rollout several times over. Without a chart, each
// surface reads as it did. Shapes, not live values: the fixture is a small
// fleet shaped like Alaska's chart of Dec 1, 2026.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { utcDay } from "../src/database/chart-bounds";
import { createReaderFactory } from "../src/database/reader";
import { unixNow } from "../src/database/sql/windows";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { subfleetBreakdown } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { bodyOf, makeSyntheticDb, readableText } from "./helpers";

const HUB = SITES.airline.canonicalHost;
const text = async (d: Database, path: string, host: string) => {
  const { status, text: body } = await bodyOf(createApp(d), path, host);
  expect(status, `${host}${path}`).toBe(200);
  return readableText(body);
};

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
const chartHtml = () =>
  `<p>This chart was last updated on ${newsroom(CHART_DAY)}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${CHART.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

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
}

let db: Database;
let noChart: Database;

beforeAll(async () => {
  db = makeSyntheticDb();
  seed(db);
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
  const OWN = "Alaska's own chart counts 7 of 17";

  test("names Alaska's own count beside the aircraft it operates, dated", async () => {
    const page = await text(db, "/", HUB);
    expect(page).toContain(`${OWN} as of`);
    expect(page).toContain("Hawaiian A321neo & A330 included");
  });

  test("without a chart, only our count", async () => {
    expect(await text(noChart, "/", HUB)).not.toContain("own chart counts");
  });
});
