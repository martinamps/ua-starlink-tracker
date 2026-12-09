// Alaska's install pace page, measured on Alaska's own chart, as the site
// stood on Dec 9, 2026: the daily job had kept only the chart of Dec 1, and
// Alaska's charts of Sep 25 and Oct 26 were on file only as typed facts. Read
// from the kept charts alone, the page showed no pace and called no target.
// The clock is held at that day so the typed facts' dates fall where they
// did; the counts are shapes of the page, not live values.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { typedChartCounts } from "../src/airlines/chart-timeline";
import { SITES } from "../src/airlines/registry";
import { chartModel } from "../src/components/charts/rollout-math";
import { refreshFleetMeta } from "../src/database/database";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { createApp } from "../src/server/app";
import { MONTH_MS } from "../src/utils/deadline";
import { computeInstallRate, ownChartPace } from "../src/utils/install-rate";
import { bodyOf, makeSyntheticDb, readableText } from "./helpers";

const HUB = SITES.airline.canonicalHost;
const AS_HOST = SITES.alaska.canonicalHost;
const NOW = Date.parse("2026-12-09T12:00:00Z");
beforeAll(() => setSystemTime(new Date(NOW)));
afterAll(() => setSystemTime());

// Alaska's own types on its chart of Dec 1, 2026: connected, pending.
const DEC_1: Array<[string, string, string]> = [
  ["Embraer 175", "93", "-"],
  ["Boeing 737-800", "-", "59"],
  ["Boeing 737-8 MAX", "12", "8"],
  ["Boeing 737-900 ER", "-", "79"],
  ["Boeing 737-9 MAX", "24", "56"],
  ["Boeing 787", "-", "6"],
];
const chartHtml = () =>
  `<p>This chart was last updated on Dec. 1, 2026, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${DEC_1.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

function seedRoster(d: Database, type: string, n: number, prefix: string, fleet: string): void {
  const now = Math.floor(NOW / 1000);
  const q = d.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
     VALUES (?, ?, 'fr24', ?, ?, ?, 'unknown', 'AS')`
  );
  for (let i = 0; i < n; i++)
    q.run(`N${prefix}${String(i).padStart(2, "0")}`, type, now, now, fleet);
}

function name(d: Database, tail: string, type: string, found: string): void {
  d.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES (?, 'Starlink', ?, ?, 'Alaska Airlines', 'mainline', NULL, 'AS')`
  ).run(type, found, tail);
}

/** Alaska's own fleet by the chart's sizes, its 12 MAX 8s named before the
 * chart's date, and the one chart the job had kept. */
async function seeded(): Promise<Database> {
  const d = makeSyntheticDb();
  seedRoster(d, "Embraer E175LR", 93, "6", "horizon");
  seedRoster(d, "Boeing 737-800", 59, "5", "mainline");
  seedRoster(d, "Boeing 737 MAX 8", 20, "8", "mainline");
  seedRoster(d, "Boeing 737-990ER", 79, "4", "mainline");
  seedRoster(d, "Boeing 737 MAX 9", 80, "9", "mainline");
  seedRoster(d, "Boeing 787-9", 6, "7", "mainline");
  for (let i = 0; i < 12; i++)
    name(d, `N8${String(i).padStart(2, "0")}`, "Boeing 737 MAX 8", "2026-09-20");
  refreshFleetMeta(d, "AS");
  await runAlaskaTrackerSync(d, async () => chartHtml());
  return d;
}

const text = async (d: Database, path: string, host: string) => {
  const { status, text: body } = await bodyOf(createApp(d), path, host);
  expect(status, `${host}${path}`).toBe(200);
  return readableText(body);
};

let db: Database;
let later: Database;
beforeAll(async () => {
  db = await seeded();
  // The same, with a MAX 9 named after the chart's date: our count leads.
  later = await seeded();
  name(later, "N900", "Boeing 737 MAX 9", "2026-12-05");
});
afterAll(() => {
  db.close();
  later.close();
});

const counts = (asOf: string, rows: Array<[string, number]>) => ({
  asOf,
  types: rows.map(([family, connected]) => ({ family, connected })),
});

describe("the pace from Alaska's own charts", () => {
  const dec1 = counts("2026-12-01", [
    ["E175", 93],
    ["B737-MAX8", 12],
    ["B737-MAX9", 24],
    ["A330", 24],
  ]);
  const sep25 = counts("2026-09-25", [
    ["E175", 93],
    ["B737-MAX8", 12],
    ["B737-MAX9", 0],
  ]);
  const oct26 = counts("2026-10-26", [
    ["E175", 93],
    ["B737-MAX8", 12],
    ["B737-MAX9", 4],
  ]);

  test("with one kept chart, the typed charts before it give the pace", () => {
    // 24 more over the 67 days from Sep 25: about 10.9 a month.
    expect(ownChartPace([dec1], [sep25, oct26])).toEqual({
      monthly: 10.9,
      from: "2026-09-25",
      to: "2026-12-01",
    });
  });

  test("a kept chart far enough back is read first, and a typed chart on or after the newest never", () => {
    const keptOct = counts("2026-10-30", [["B737-MAX9", 6]]);
    expect(ownChartPace([keptOct, dec1], [sep25])?.from).toBe("2026-10-30");
    expect(ownChartPace([dec1], [counts("2026-12-01", [["B737-MAX9", 0]])])).toBeNull();
    expect(ownChartPace([], [sep25, oct26])).toBeNull();
  });

  test("Alaska's typed charts carry its own types' counts, oldest first", () => {
    const typed = typedChartCounts("AS");
    expect(typed.length).toBeGreaterThan(1);
    expect(typed.map((t) => t.asOf)).toEqual([...typed.map((t) => t.asOf)].sort());
    for (const t of typed) {
      expect(t.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      for (const c of t.types) expect(Number.isInteger(c.connected)).toBe(true);
    }
  });

  for (const [where, host] of [
    ["Alaska's own page", AS_HOST],
    ["the hub's page", HUB],
  ] as const) {
    test(`${where} gives a pace from Alaska's charts and calls the targets`, async () => {
      const page = await text(db, "/install-rate", host);
      expect(page).toContain("Alaska's own chart of Dec 1, 2026 counts");
      expect(page).toMatch(
        /about \d+ a month between Alaska's own charts of [A-Z][a-z]{2} \d+, 2026 and Dec 1, 2026/
      );
      // Alaska's own section: from its count sentence to the targets' sources.
      const alaska = page.slice(page.indexOf("Alaska's own chart of Dec 1, 2026 counts"));
      const section = alaska.slice(0, alaska.indexOf("Stated Aug 20, 2025"));
      expect(section).toContain("Stated targets");
      expect(section).not.toContain("Too early to call");
    });
  }
});

describe("the pace graph on Alaska's chart", () => {
  const stats = () =>
    computeInstallRate({
      daily: [
        { day: "2026-05-18", installs: 7 },
        { day: "2026-09-20", installs: 5 },
      ],
      equipped: 147,
      total: 390,
      targets: [
        {
          label: "About half",
          deadline: "2026-12-31",
          fractionOfTracked: 0.5,
        } as never,
        { label: "Whole fleet", deadline: "2027-12-31", fractionOfTracked: 1 } as never,
      ],
      ownChart: {
        per: "Alaska",
        connected: 171,
        total: 379,
        asOf: "2026-12-01",
        pace: { monthly: 10.9, from: "2026-09-25", to: "2026-12-01" },
      },
      nowMs: NOW,
    });

  test("the pace is drawn from the chart's count and stops at the chart's fleet size", () => {
    const s = stats();
    const model = chartModel(s);
    if (!model?.projection) throw new Error("no projection drawn");
    const [[fromMs, fromValue], [, endValue]] = model.projection;
    expect(fromValue).toBe(171);
    expect(endValue).toBeLessThanOrEqual(379);
    expect(model.chartNow?.point).toEqual([fromMs, 171]);
    // The dashed line crosses each target in the month the bullets give, to
    // within the month's rounding.
    for (const p of s.projections) {
      if (!p.projectedMonth) continue;
      const crossMs = fromMs + ((p.targetCount - fromValue) / 10.9) * MONTH_MS;
      const crossMonth = new Date(crossMs).toISOString().slice(0, 7);
      const gap =
        (Number(p.projectedMonth.slice(0, 4)) - Number(crossMonth.slice(0, 4))) * 12 +
        Number(p.projectedMonth.slice(5)) -
        Number(crossMonth.slice(5));
      expect(Math.abs(gap), p.target.deadline).toBeLessThanOrEqual(1);
    }
  });

  test("the page says what the graph starts from", async () => {
    const { text: html } = await bodyOf(createApp(db), "/install-rate", AS_HOST);
    const label = readableText(html).match(/aria-label="([^"]*with Starlink since[^"]*)"/)?.[1];
    expect(label).toMatch(
      /Alaska's own chart of Dec 1, 2026 counts \d+ of \d+; the targets and the pace start from it\./
    );
    expect(readableText(html)).toMatch(/on Alaska's chart/);
  });
});

describe("the hub home's Alaska line follows the same lead rule", () => {
  test("while the chart leads, the line gives it", async () => {
    expect(await text(db, "/", HUB)).toContain("Alaska's own chart counts");
  });

  test("once a tail is named after the chart's date, the line is gone", async () => {
    expect(await text(later, "/", HUB)).not.toContain("Alaska's own chart counts");
  });
});
