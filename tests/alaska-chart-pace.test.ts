// Alaska's install pace page, measured on Alaska's own chart, as the site
// stood on Dec 9, 2026: the daily job had kept only the chart of Dec 1, and
// Alaska's charts of Sep 25 and Oct 26 were on file only as typed facts. Read
// from the kept charts alone, the page showed no pace and called no target.
// The clock is held at that day so the typed facts' dates fall where they
// did; the counts are shapes of the page, not live values.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { typedChartCounts } from "../src/airlines/chart-timeline";
import { SITES } from "../src/airlines/registry";
import { rolloutTargets } from "../src/airlines/targets";
import { chartModel, monthKey } from "../src/components/charts/rollout-math";
import InstallRatePage from "../src/components/install-rate-page";
import { refreshFleetMeta } from "../src/database/database";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { createApp } from "../src/server/app";
import { MONTH_MS } from "../src/utils/deadline";
import { type ChartPace, computeInstallRate, ownChartPace } from "../src/utils/install-rate";
import { bodyOf, makeSyntheticDb, readableText } from "./helpers";
import { plain } from "./target-fixture";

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
  // The same, with a MAX 9 named after the chart's date: the chart still
  // counts more, so it still leads.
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
    // The dashed line crosses each target within the months its row gives.
    for (const p of s.projections) {
      const crossed = monthKey(fromMs + ((p.targetCount - fromValue) / 10.9) * MONTH_MS);
      const { from, to } = p.projectedMonths ?? { from: "", to: "" };
      expect(from <= crossed && crossed <= (to as string), `${from}, ${crossed}, ${to}`).toBe(true);
    }
    // 208 to go by the end of 2027: short even at 35% over Alaska's pace.
    expect(s.projections.at(-1)?.verdict).toBe("behind");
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
  const LINE = "Per Alaska's own chart, as of Dec 1, 2026.";
  const home = async (d: Database) =>
    (await text(d, "/", HUB)).replace(/<[^>]+>/g, "").replace(/\s+/g, " ");

  test("while the chart leads, the line gives it", async () => {
    expect(await home(db)).toContain(LINE);
  });

  test("a tail named after the chart's date leaves the line in place", async () => {
    expect(await home(later)).toContain(LINE);
  });
});

describe("a target not called on Alaska's chart says why", () => {
  // Alaska's section as drawn from its chart of Dec 1, 2026, with the pace
  // given, from the chart's count up to its targets: a target reads "Too
  // early to call" only with the reason above it.
  const section = (pace: ChartPace | null) => {
    const stats = computeInstallRate({
      daily: [
        { day: "2026-05-18", installs: 7 },
        { day: "2026-09-20", installs: 5 },
      ],
      equipped: 147,
      total: 390,
      targets: rolloutTargets("AS"),
      ownChart: { per: "Alaska", connected: 171, total: 379, asOf: "2026-12-01", pace },
      nowMs: NOW,
    });
    const page = plain(
      renderToStaticMarkup(
        React.createElement(InstallRatePage, {
          site: SITES.alaska,
          airlines: [
            {
              code: "AS",
              name: "Alaska Airlines",
              shortName: "Alaska",
              accentColor: "#01426a",
              statusLabel: "Installing",
              phaseNote: "",
              asOfDate: "Dec 9, 2026",
              noun: "Alaska-operated aircraft",
              stats,
            },
          ],
        })
      )
    );
    const from = page.slice(page.indexOf("Alaska's own chart of Dec 1, 2026 counts"));
    return { stats, lead: from.slice(0, from.indexOf("Stated targets")) };
  };
  const NO_CHART = "We hold no earlier chart of Alaska's from one to four months before it";
  const SLOW =
    /Alaska's count changed by under half an aircraft a month between Alaska's own charts of [A-Z][a-z]{2} \d+, 2026 and Dec 1, 2026, too little to carry forward, so no target is called yet\./;

  test("with no earlier chart, the sentence says none is held", () => {
    const { stats, lead } = section(null);
    expect(stats.projections.every((p) => p.verdict === "no_data")).toBe(true);
    expect(lead).toContain(`${NO_CHART}, so no pace is measured and no target is called yet.`);
    expect(lead).not.toMatch(SLOW);
  });

  for (const monthly of [0, 0.3, 0.49]) {
    test(`a chart pace of ${monthly} a month says it is too little to carry forward`, () => {
      const { stats, lead } = section({ monthly, from: "2026-09-25", to: "2026-12-01" });
      expect(stats.projections.every((p) => p.verdict === "no_data")).toBe(true);
      expect(lead).toMatch(SLOW);
      expect(lead).not.toContain(NO_CHART);
    });
  }

  test("a pace that calls the targets gives neither reason", () => {
    const { stats, lead } = section({ monthly: 0.5, from: "2026-09-25", to: "2026-12-01" });
    expect(stats.projections.some((p) => p.verdict !== "no_data")).toBe(true);
    expect(lead).not.toMatch(SLOW);
    expect(lead).not.toContain(NO_CHART);
  });
});

// With no newer chart from Alaska, the one of Dec 1, 2026 leaves the page on
// its 93rd day, March 4, 2027. What is left is the tails we name, none of them
// since September: no pace of Alaska's, yet the page read "Alaska is
// installing about 0 aircraft a month."
describe("once Alaska's chart is too old to lead", () => {
  const at = async (now: string, path: string, host: string) => {
    setSystemTime(new Date(now));
    try {
      return await text(db, path, host);
    } finally {
      setSystemTime(new Date(NOW));
    }
  };

  test("the day before, the pace is still the one between its charts", async () => {
    const page = await at("2027-03-03T12:00:00Z", "/install-rate", AS_HOST);
    expect(page).toMatch(/By Alaska's own charts, it is installing about \d+ aircraft a month\./);
    expect(page).not.toContain("no pace is measured");
  });

  for (const [where, host] of [
    ["Alaska's own page", AS_HOST],
    ["the hub's page", HUB],
  ] as const) {
    test(`${where} gives no pace from the tails we name`, async () => {
      const page = await at("2027-03-04T12:00:00Z", "/install-rate", host);
      expect(page).not.toMatch(/about 0 (aircraft )?a month/);
      expect(page).toContain(
        "We date only the installs we can name by tail, so no pace is measured"
      );
      expect(page).toContain("Too early to call");
    });
  }

  test("a count that holds undated aircraft has no pace, and a fully dated one keeps its own", () => {
    const stats = (datedRoster: boolean) =>
      computeInstallRate({
        daily: [
          { day: "2026-10-18", installs: 7 },
          { day: "2026-11-20", installs: 5 },
        ],
        equipped: 147,
        total: 390,
        targets: [],
        datedRoster,
        nowMs: NOW,
      }).paceMonthly;
    expect(stats(false)).toBeNull();
    expect(stats(true)).toBe(6);
  });
});
