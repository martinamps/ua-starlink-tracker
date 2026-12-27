// On /install-rate "880 by Dec 2026" and "803 now" lay on top of each other,
// and on Alaska's page four names lay on the axis and ran off a phone's
// screen. These hold the rules that keep a chart's labels apart whatever the
// figures are; chart-labels-in-browser.test.ts sees them drawn.

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MonthlyInstallsBars } from "../src/components/charts/cumulative-installs";
import {
  type ChartModel,
  type PlotLabel,
  chartModel,
  labelsNeed,
  monthCountsNeed,
  placePlotLabels,
  plotLabels,
  yearsNeed,
} from "../src/components/charts/rollout-math";
import { InstallPaceSection } from "../src/components/fleet/pace";
import { type NamedDot, placeNames } from "../src/components/routes-map/names";
import type { InstallPace } from "../src/types";
import { airportCoords } from "../src/utils/airport-geo";
import { MAP_HEIGHT, MAP_WIDTH, projectToMap } from "../src/utils/map-projection";
import { CLOCK_DAYS, COUNTS, alaskaStats, unitedStats } from "./chart-label-fixture";

const modelOf = (stats: Parameters<typeof chartModel>[0]): ChartModel => {
  const model = chartModel(stats);
  if (!model) throw new Error("no chart drawn");
  return model;
};

/** Label pairs that touch, and labels on a marker, on a plot this many rem high. */
function faults(labels: readonly PlotLabel[], yPct: ChartModel["yPct"], plotRem: number) {
  const { placed, headroom } = placePlotLabels(labels, yPct);
  const bottom = (l: (typeof placed)[number]) => (l.bottomPct / 100) * plotRem;
  const marker = (l: PlotLabel) => ((100 - yPct(l.value)) / 100) * plotRem;
  const found: string[] = [];
  for (const [i, a] of placed.entries()) {
    if (bottom(a) + 1 > plotRem + headroom + 1e-9) found.push(`${a.value} over the headroom`);
    const own = a.under
      ? bottom(a) + 1 <= marker(a) - 0.375 && bottom(a) >= 0.625
      : bottom(a) >= marker(a) + 0.375;
    if (!own) found.push(`${a.value} on its own marker`);
    for (const [j, b] of placed.entries()) {
      if (i < j && Math.abs(bottom(a) - bottom(b)) < 1) found.push(`${a.value} x ${b.value}`);
      // A label ends left of its own marker, so only markers up to it are in its way.
      const clear = bottom(a) >= marker(b) + 0.375 || bottom(a) + 1 <= marker(b) - 0.375;
      if (i !== j && b.ms <= a.ms && !clear) found.push(`${a.value} on ${b.value}'s marker`);
    }
  }
  return found;
}

describe("the names of a chart's markers", () => {
  test("no two touch, for any count from 700 to 1,650 on either side of the target's day", () => {
    let charts = 0;
    for (const day of CLOCK_DAYS) {
      for (let count = 700; count <= 1650; count += 3) {
        const model = modelOf(unitedStats(count, day));
        const labels = plotLabels(model);
        expect(labels.length).toBeGreaterThan(1);
        for (const rem of [14, 18]) {
          expect(faults(labels, model.yPct, rem).map((f) => `${day} ${count}: ${f}`)).toEqual([]);
        }
        charts++;
      }
    }
    expect(charts).toBeGreaterThan(1000);
  }, 60_000);

  test("nor for any five markers, however close they stand", () => {
    // A fixed sequence, so a failure repeats.
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    const yPct = (v: number) => 100 - (v / 200) * 100;
    for (let round = 0; round < 3000; round++) {
      const base = next(150);
      const labels = Array.from({ length: 2 + next(4) }, (): PlotLabel => {
        const value = base + next(50);
        return { kind: "target", ms: next(6), value, words: "now" };
      });
      // Our own count may go under its dot, so half of the rounds have one.
      if (round % 2) labels[0].kind = "now";
      for (const rem of [14, 18]) expect(faults(labels, yPct, rem)).toEqual([]);
    }
  });

  test("a label with room stays where it was: just above its own marker", () => {
    const yPct = (v: number) => 100 - v;
    const { placed, headroom, strays } = placePlotLabels(
      [
        { kind: "now", ms: 1, value: 20, words: "now" },
        { kind: "target", ms: 2, value: 70, words: "by Dec 2026" },
      ],
      yPct
    );
    const lift = placed.map((l) => l.bottomPct - l.value);
    expect(lift[0]).toBeCloseTo(lift[1], 9);
    expect(lift[0]).toBeCloseTo((0.5 / 14) * 100, 9);
    expect({ headroom, strays }).toEqual({ headroom: 0, strays: false });
  });

  test("United's names fit beside their markers on a 320px phone, Alaska's four do not", () => {
    // The chart is 15.4rem wide there at the usual text size.
    for (const day of CLOCK_DAYS) {
      for (const count of COUNTS) {
        const model = modelOf(unitedStats(count, day));
        expect(labelsNeed(plotLabels(model), model)).toBeLessThanOrEqual(15.4);
        expect(placePlotLabels(plotLabels(model), model.yPct).strays).toBe(false);
      }
    }
    const alaska = modelOf(alaskaStats("2027-01-15"));
    expect(plotLabels(alaska).map((l) => l.kind)).toEqual(["now", "chart", "target", "target"]);
    const { placed } = placePlotLabels(plotLabels(alaska), alaska.yPct);
    expect(labelsNeed(placed, alaska)).toBeGreaterThan(19.8);
  });

  test("Alaska's four stand beside their markers on a wide screen, our count under its dot", () => {
    for (const day of CLOCK_DAYS) {
      const model = modelOf(alaskaStats(day));
      const { placed, strays } = placePlotLabels(plotLabels(model), model.yPct);
      expect(strays).toBe(false);
      expect(placed.filter((l) => l.under).map((l) => l.kind)).toEqual(["now"]);
      // The chart is 45.4rem wide there, and the widest width it is asked for 44.
      if (day >= "2027") expect(labelsNeed(placed, model)).toBeLessThanOrEqual(44);
      for (const rem of [14, 18]) expect(faults(plotLabels(model), model.yPct, rem)).toEqual([]);
    }
  });

  test("a count under its dot waits for a chart wide enough to clear the line", () => {
    const need = (daily: Array<{ day: string; installs: number }>) => {
      const model = modelOf(alaskaStats("2027-01-15", daily));
      return labelsNeed(placePlotLabels(plotLabels(model), model.yPct).placed, model);
    };
    const flat = need([
      { day: "2026-05-18", installs: 7 },
      { day: "2026-05-20", installs: 5 },
    ]);
    // The line rises through the words' own height, ever nearer to its end.
    const jumps = ["2026-10-10", "2026-12-01", "2027-01-10"].map((day) =>
      need([
        { day: "2026-05-18", installs: 7 },
        { day, installs: 60 },
      ])
    );
    const all = [flat, ...jumps];
    expect(all).toEqual([...all].sort((a, b) => a - b));
    expect(jumps[2]).toBeGreaterThan(44);
  });
});

test("years that would touch are left out by halves, the last one never", () => {
  const xPct = (ms: number) => ms;
  expect(yearsNeed({ years: [50], xPct })).toEqual([0]);
  const need = yearsNeed({ years: [10, 30, 50, 70, 90], xPct });
  // 2.4rem a year over a fifth of the plot, two fifths, four fifths; 3rem of axis.
  [6, 15, 9, 15, 0].forEach((rem, i) => expect(need[i]).toBeCloseTo(rem, 9));
});

describe("installs per month", () => {
  test("the tallest month always keeps its count, the others only where all fit", () => {
    const stats = unitedStats(803, "2026-12-26");
    const html = renderToStaticMarkup(createElement(MonthlyInstallsBars, { stats, accent: "red" }));
    const counts = [
      ...html.matchAll(
        /<div class="mb-0\.5 text-xs text-muted tabular-nums ([^"]*)"><span[^>]*>([^<]*)</g
      ),
    ];
    expect(counts).toHaveLength(stats.months.length);
    const always = counts.filter(([, shown]) => shown === "");
    expect(always.map(([, , n]) => Number(n))).toEqual([
      Math.max(...stats.months.map((m) => m.installs)),
    ]);
  });

  test("the room they need grows with the months and with the figures", () => {
    const need = (months: number, n: number) => monthCountsNeed(Array(months).fill(n));
    expect(need(22, 99)).toBeLessThan(need(22, 100));
    expect(need(22, 100)).toBeLessThan(need(30, 100));
    // 22 months of three figures fit the page's wide column (45rem), not a phone.
    expect(need(22, 100)).toBeLessThan(45);
    expect(need(12, 9)).toBeGreaterThan(5.4);
  });
});

describe("a fleet page's weekly pace", () => {
  const pace = (installs: number[]): InstallPace => ({
    weeks: installs.map((n, i) => ({ weekStart: `2026-1${i % 3}-05`, installs: n })),
    express: { starlink: 90, total: 90 },
    mainline: { starlink: 57, total: 300 },
    mainlinePaceWk: 0,
    remainingMainline: 243,
    projectedFinishMonth: null,
  });
  const drawn = (p: InstallPace) =>
    renderToStaticMarkup(createElement(InstallPaceSection, { pace: p }));

  test("ten empty weeks draw no chart: they say nothing of a fleet that grew in bulk", () => {
    expect(drawn(pace(Array(10).fill(0)))).toBe("");
    expect(drawn(pace([...Array(9).fill(0), 1]))).toContain("1 in the last 10 weeks");
  });
});

describe("names on the routes map", () => {
  const map = { width: MAP_WIDTH, height: MAP_HEIGHT };
  const dot = (code: string, r = 10): NamedDot => {
    const c = airportCoords(code);
    if (!c) throw new Error(`no coordinates for ${code}`);
    const [x, y] = projectToMap(c[0], c[1]);
    return { code, x, y, r };
  };
  const touching = (dots: NamedDot[], font: number, offDots = true) => {
    const names = placeNames(dots, font, map);
    // What is drawn: three characters of a monospace face, and its capitals.
    const box = (n: { x: number; y: number }) => ({ ...n, w: 0.9 * font, h: 0.37 * font });
    const found: string[] = [];
    for (const [i, a] of names.entries()) {
      const p = box(a);
      if (p.x < p.w || p.x + p.w > map.width || p.y < p.h || p.y + p.h > map.height) {
        found.push(`${a.code} off the map`);
      }
      for (const b of names.slice(i + 1)) {
        const q = box(b);
        if (Math.abs(p.x - q.x) < p.w + q.w && Math.abs(p.y - q.y) < p.h + q.h) {
          found.push(`${a.code} x ${b.code}`);
        }
      }
      for (const d of offDots ? dots : []) {
        if (Math.abs(p.x - d.x) < p.w + d.r && Math.abs(p.y - d.y) < p.h + d.r) {
          found.push(`${a.code} on ${d.code}'s dot`);
        }
      }
    }
    return { names, found };
  };

  test("Alaska's west coast is named on a phone with every name clear", () => {
    const { names, found } = touching(
      ["SEA", "SAN", "PDX", "LAX", "SFO"].map((c, i) => dot(c, 13 - i)),
      34
    );
    expect(found).toEqual([]);
    expect(names).toHaveLength(5);
  });

  test("a name with room stays right of its dot", () => {
    const [ord] = placeNames([dot("ORD")], 34, map);
    expect(ord.x).toBeGreaterThan(dot("ORD").x + 10);
    expect(ord.y).toBe(dot("ORD").y);
  });

  test("no crowd of airports puts one name on another or over the map's edge", () => {
    const crowds = [
      ["SFO", "OAK", "SJC", "SMF", "STS"],
      ["EWR", "LGA", "JFK", "PHL", "BOS"],
      ["DCA", "IAD", "BWI", "PHL", "EWR"],
      ["LAX", "SNA", "ONT", "BUR", "SAN"],
      ["SEA", "PAE", "YVR", "PDX", "YYJ"],
    ];
    for (const crowd of crowds) {
      for (const font of [34, 17]) {
        const { names, found } = touching(
          crowd.map((c) => dot(c)),
          font,
          false
        );
        expect({ crowd, font, found }).toEqual({ crowd, font, found: [] });
        // The busiest is always named.
        expect(names[0]?.code).toBe(crowd[0]);
      }
    }
  });
});
