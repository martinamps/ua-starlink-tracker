// /airlines on the hub draws each airline's own dated count of aircraft with
// Starlink as a line, with the same counts in a table under it. These hold
// what the chart may say: only a count one dated fact states, with that
// fact's source; one vertex per count and nothing past the last; a name on
// every line; and nothing at all while too few airlines have a line.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type CountPoint,
  type CountSeries,
  EARLIER_COUNTS,
  type EarlierCount,
  earlierCountFact,
  statedCountSeries,
  statesFloor,
} from "../src/airlines/count-history";
import { statedLead, statesCount } from "../src/airlines/published-count";
import {
  AIRLINE_FACTS,
  type AirlineFactsEntry,
  type RolloutFact,
  formatFactDate,
} from "../src/airlines/rollout-facts";
import { StatedCountsSection } from "../src/components/charts/count-lines";
import {
  MIN_LINES,
  TICK_GAP,
  VARIANTS,
  type VariantKey,
  chartDescription,
  chartLayout,
  countLabel,
  countScale,
  hasLine,
  setApart,
  worthDrawing,
} from "../src/components/charts/count-lines-math";
import { fmt } from "../src/components/ui/format";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot, readableText } from "./helpers";

const HUB = "airlinestarlinktracker.com";
const UNITED = "unitedstarlinktracker.com";
const HEADING = "Stated counts over time";
const series = statedCountSeries();
const points = series.flatMap((s) => s.points.map((point) => ({ s, point })));
const variants = Object.keys(VARIANTS) as VariantKey[];
const entryOf = (slug: string) => AIRLINE_FACTS.find((e) => e.slug === slug) as AirlineFactsEntry;

const source = { label: "Example Air newsroom", url: "https://example.com/release" };
const fact = (asOf: string, text: string, extra: Partial<RolloutFact> = {}): RolloutFact =>
  ({ fact: text, asOf, source, ...extra }) as RolloutFact;
const entry = (over: Partial<AirlineFactsEntry>): AirlineFactsEntry => ({
  slug: "example-air",
  name: "Example Air",
  shortName: "Example",
  iata: "XA",
  status: "installing",
  statusLabel: "Installing",
  summary: "",
  facts: [],
  ...over,
});
/** A stand-in airline with a count on each given day. */
const standIn = (slug: string, counts: Array<[string, number]>): CountSeries => ({
  slug,
  name: slug,
  points: counts.map(([on, count]) => ({ count, atLeast: false, on, by: "airline", source })),
});

describe("the counts the chart reads", () => {
  test("every earlier count names a dated fact that still states it", () => {
    const held = Object.entries(EARLIER_COUNTS).flatMap(([slug, list]) =>
      list.map((h) => ({ slug, h }))
    );
    expect(held.length).toBeGreaterThan(0);
    for (const { slug, h } of held) {
      const e = entryOf(slug);
      expect(e, slug).toBeDefined();
      const named = earlierCountFact(e, h);
      expect(named, `${slug} ${h.fact.asOf} "${h.fact.opens}"`).not.toBeNull();
      expect(named?.asOf, slug).toBe(h.fact.asOf);
      // One fact, not the first of several that open alike.
      expect(
        e.facts.filter((f) => f.asOf === h.fact.asOf && f.fact.startsWith(h.fact.opens)),
        slug
      ).toHaveLength(1);
    }
  });

  test("every point is a number its source's fact states, on a whole day", () => {
    expect(points.length).toBeGreaterThan(0);
    for (const { s, point } of points) {
      const where = `${s.slug} ${point.on}`;
      expect(point.on, where).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isInteger(point.count) && point.count > 0, where).toBe(true);
      expect(point.source.url, where).toMatch(/^https:\/\//);
      expect(point.source.label.length, where).toBeGreaterThan(0);
      const states = point.atLeast ? statesFloor : statesCount;
      const stated = entryOf(s.slug).facts.some(
        (f) => f.asOf && f.source.url === point.source.url && states(f.fact, point.count)
      );
      expect(stated, where).toBe(true);
    }
  });

  test("an airline's points run oldest first, one a day", () => {
    for (const s of series) {
      expect(s.points.length, s.slug).toBeGreaterThan(0);
      const days = s.points.map((p) => p.on);
      expect(days, s.slug).toEqual([...new Set(days)].sort());
    }
  });

  test("an entry named for several airlines credits one of them, or all where its count is theirs", () => {
    for (const s of series) {
      const e = entryOf(s.slug);
      if (!e.brandCodes && !e.sharedCodeBrands?.length) continue;
      if (statedLead(e)?.of === "group") {
        for (const b of [e.shortName, ...Object.values(e.brandCodes ?? {}).map((x) => x.name)]) {
          expect(s.name, s.slug).toContain(b.replace(/ Airlines$/, ""));
        }
        continue;
      }
      expect(s.name, s.slug).not.toBe(e.name);
      expect(s.name, s.slug).not.toContain("&");
    }
  });

  test("an entry's newest count is a point without being listed twice", () => {
    const current = fact("2026-10-01", "Example Air said 30 aircraft now have Starlink.");
    const e = entry({
      facts: [current],
      statedCount: {
        count: 30,
        counts: "aircraft",
        by: "airline",
        fact: { asOf: "2026-10-01", opens: "Example Air said 30 aircraft" },
      },
    });
    const [only] = statedCountSeries([e], {});
    expect(only.points).toEqual([
      { count: 30, atLeast: false, on: "2026-10-01", by: "airline", source },
    ]);
  });

  test("a count kept after a newer one replaced it stays a point", () => {
    const older = fact("2026-08-01", "Example Air said 12 aircraft now have Starlink.", {
      superseded: true,
    });
    const newer = fact("2026-10-01", "Example Air said 30 aircraft now have Starlink.");
    const e = entry({
      facts: [newer, older],
      statedCount: {
        count: 30,
        counts: "aircraft",
        by: "report",
        fact: { asOf: "2026-10-01", opens: "Example Air said 30 aircraft" },
      },
    });
    const earlier: EarlierCount = {
      count: 12,
      by: "airline",
      fact: { asOf: "2026-08-01", opens: "Example Air said 12 aircraft" },
    };
    const [both] = statedCountSeries([e], { "example-air": [earlier] });
    expect(both.points.map((p) => [p.on, p.count, p.by])).toEqual([
      ["2026-08-01", 12, "airline"],
      ["2026-10-01", 30, "report"],
    ]);
    // Without the kept line the older count is gone: nothing reads it back
    // out of the superseded fact's words.
    expect(statedCountSeries([e], {})[0].points).toHaveLength(1);
  });

  test("a fleet-wide count typed on a fact stays a point once superseded", () => {
    const e = entry({
      facts: [
        fact("2026-08-01", "Example Air reached 12 aircraft.", {
          officialFleetCount: 12,
          superseded: true,
        }),
        fact("2026-10-01", "Example Air reached 30 aircraft.", {
          officialFleetCount: 30,
          source: { ...source, secondHand: true },
        }),
        fact("2026-11", "Example Air reached 40 aircraft.", { officialFleetCount: 40 }),
      ],
    });
    const [s] = statedCountSeries([e], {});
    // The month-only fact has no day to stand on, so it is not drawn.
    expect(s.points.map((p) => [p.on, p.count, p.by])).toEqual([
      ["2026-08-01", 12, "airline"],
      ["2026-10-01", 30, "report"],
    ]);
  });

  // Korean Air's 15 of October 26, 2026 on the line it shares with Asiana.
  test("what a source leaves open about a count is said beside its point", () => {
    const noted = points.filter(({ point }) => point.note);
    expect(noted.length).toBeGreaterThan(0);
    const html = readableText(renderToStaticMarkup(createElement(StatedCountsSection, { series })));
    for (const { point } of noted) {
      expect(html.split(`. ${point.note}`).length, point.note).toBeGreaterThan(1);
    }
  });

  test("an earlier count whose fact no longer says so is dropped, not drawn", () => {
    const e = entry({
      facts: [
        fact("2026-08-01", "Example Air said more than 12 aircraft now have Starlink."),
        fact("2026-11-05", "Example Air's fleet stood at 20 aircraft as of September 30, 2026."),
      ],
    });
    const named = { asOf: "2026-08-01", opens: "Example Air said more than 12" };
    const results = { asOf: "2026-11-05", opens: "Example Air's fleet stood at 20" };
    const drawn = (held: EarlierCount) => statedCountSeries([e], { "example-air": [held] });

    expect(drawn({ count: 12, atLeast: true, by: "airline", fact: named })[0].points).toEqual([
      { count: 12, atLeast: true, on: "2026-08-01", by: "airline", source },
    ]);
    // Another number, other opening words, or a date the fact doesn't have.
    expect(drawn({ count: 13, by: "airline", fact: named })).toEqual([]);
    expect(drawn({ count: 12, by: "airline", fact: { ...named, opens: "United said" } })).toEqual(
      []
    );
    expect(drawn({ count: 12, by: "airline", fact: { ...named, asOf: "2026-08-02" } })).toEqual([]);
    // A floor has to be worded as one, and an exact count is not a floor.
    expect(drawn({ count: 20, atLeast: true, by: "airline", fact: results })).toEqual([]);
    // The count's own day, where it is not the fact's, has to be in its words.
    expect(
      drawn({ count: 20, on: "2026-09-30", by: "airline", fact: results })[0].points[0].on
    ).toBe("2026-09-30");
    expect(drawn({ count: 20, on: "2026-09-29", by: "airline", fact: results })).toEqual([]);
  });
});

describe("the layout", () => {
  type Layout = ReturnType<typeof chartLayout>;
  type Rect = { x0: number; y0: number; x1: number; y1: number };
  const rectsOverlap = (a: Rect, b: Rect) =>
    a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
  /** Whether the straight line from p to q passes inside the box, walked a pixel at a time. */
  const passesInside = (p: { x: number; y: number }, q: { x: number; y: number }, box: Rect) => {
    const steps = Math.ceil(Math.hypot(q.x - p.x, q.y - p.y)) + 1;
    for (let i = 0; i <= steps; i++) {
      const x = p.x + ((q.x - p.x) * i) / steps;
      const y = p.y + ((q.y - p.y) * i) / steps;
      if (x > box.x0 && x < box.x1 && y > box.y0 && y < box.y1) return true;
    }
    return false;
  };

  /**
   * Everything wrong with where the names sit, as sentences; none is the
   * pass. A name must be its line's own, inside the chart and its panel, and
   * on no other name, no marked count, no line and no other name's stem. A
   * stem is a plumb line up from its own line's last count, so it can never
   * read as that line going on in time.
   */
  function nameFaults(layout: Layout): string[] {
    const faults: string[] = [];
    const all = layout.panels.flatMap((panel) => panel.series.map((s) => ({ panel, s })));
    const edge = 0.02;
    for (const { panel, s } of all) {
      const { label } = s;
      const end = s.marks[s.marks.length - 1];
      if (label.name !== s.series.name || label.value !== countLabel(end.point)) {
        faults.push(`${s.series.slug} is named "${label.name} ${label.value}"`);
      }
      if (label.box.x0 < layout.left - edge || label.box.x1 > layout.width + edge) {
        faults.push(`${label.name} runs off the side`);
      }
      if (label.box.y0 < panel.namesTop - edge || label.box.y1 > panel.bottom + edge) {
        faults.push(`${label.name} is outside its panel`);
      }
      if (label.leader) {
        const [x0, y0, x1, y1] = label.leader;
        if (x0 !== end.x || x1 !== end.x || y0 > end.y || y1 > y0) {
          faults.push(`${label.name}'s stem is not straight up from its last count`);
        }
      }
      for (const { s: o } of all) {
        if (o !== s && rectsOverlap(label.box, o.label.box)) {
          faults.push(`${label.name} on ${o.label.name}`);
        }
        if (o !== s && o.label.leader) {
          const [x, y0, , y1] = o.label.leader;
          const stem = { x0: x - 0.5, y0: Math.min(y0, y1), x1: x + 0.5, y1: Math.max(y0, y1) };
          if (rectsOverlap(label.box, stem))
            faults.push(`${o.label.name}'s stem through ${label.name}`);
        }
        for (const [i, m] of o.marks.entries()) {
          const mark = { x0: m.x - 4, y0: m.y - 4, x1: m.x + 4, y1: m.y + 4 };
          if (rectsOverlap(label.box, mark))
            faults.push(`${label.name} on a ${o.label.name} count`);
          if (i > 0 && passesInside(o.marks[i - 1], m, label.box)) {
            faults.push(`${label.name} on ${o.label.name}'s line`);
          }
        }
      }
    }
    return faults;
  }
  const usesRows = (layout: Layout) => layout.panels.some((p) => p.namesTop < p.top - 4);

  for (const key of variants) {
    const layout = chartLayout(series, VARIANTS[key]);
    const placed = layout.panels.flatMap((p) => p.series.map((s) => ({ panel: p, s })));

    test(`${key}: one mark per count, in date order, inside its panel`, () => {
      expect(placed.map(({ s }) => s.series.slug).sort()).toEqual(series.map((s) => s.slug).sort());
      for (const { panel, s } of placed) {
        expect(
          s.marks.map((m) => m.point),
          s.series.slug
        ).toEqual(s.series.points);
        for (const [i, m] of s.marks.entries()) {
          const where = `${s.series.slug} ${m.point.on}`;
          expect(m.x, where).toBeGreaterThanOrEqual(layout.left);
          expect(m.x, where).toBeLessThanOrEqual(layout.right);
          expect(m.y, where).toBeGreaterThanOrEqual(panel.top);
          expect(m.y, where).toBeLessThanOrEqual(panel.bottom);
          if (i > 0) expect(m.x, where).toBeGreaterThan(s.marks[i - 1].x);
        }
      }
    });

    test(`${key}: one time axis for every panel, and every scale starts at zero`, () => {
      const xOfDay = new Map<string, number>();
      for (const { s } of placed) {
        for (const m of s.marks) {
          expect(xOfDay.get(m.point.on) ?? m.x, m.point.on).toBe(m.x);
          xOfDay.set(m.point.on, m.x);
        }
      }
      for (const panel of layout.panels) {
        expect(panel.ticks[0]).toEqual({ value: 0, y: panel.bottom });
        expect(panel.ticks.at(-1)?.y).toBe(panel.top);
        // Linear: more aircraft is higher, by the same amount everywhere.
        const all = panel.series.flatMap((s) => s.marks);
        const perAircraft = (panel.bottom - panel.top) / (panel.ticks.at(-1)?.value ?? 1);
        for (const m of all) {
          expect(panel.bottom - m.y, m.point.on).toBeCloseTo(m.point.count * perAircraft, 6);
        }
      }
      expect(layout.right).toBeLessThanOrEqual(layout.gridRight);
      expect(layout.gridRight).toBeLessThan(layout.width);
    });

    test(`${key}: every line is named, in the plot, clear of the others`, () => {
      expect(nameFaults(layout)).toEqual([]);
    });

    test(`${key}: an airline far ahead of the rest gets the first panel to itself`, () => {
      const apart = setApart(series);
      expect(layout.panels).toHaveLength(apart ? 2 : 1);
      if (apart) {
        expect(layout.panels[0].series.map((s) => s.series)).toEqual([apart]);
        expect(layout.panels[0].caption).toContain(apart.name);
        expect(layout.panels[1].caption).not.toBeNull();
      } else {
        expect(layout.panels[0].caption).toBeNull();
      }
    });
  }

  test("set apart only when the leader is twice the next airline or more", () => {
    const leader = standIn("leader", [
      ["2026-06-01", 60],
      ["2026-09-01", 100],
    ]);
    const near = standIn("near", [["2026-08-01", 51]]);
    const far = standIn("far", [["2026-08-01", 50]]);
    expect(setApart([near, leader])).toBeNull();
    expect(setApart([far, leader])).toBe(leader);
    expect(setApart([leader])).toBeNull();
    const split = chartLayout([far, leader], VARIANTS.phone);
    expect(split.panels.map((p) => p.series.map((s) => s.series.slug))).toEqual([
      ["leader"],
      ["far"],
    ]);
    // Each airline keeps its colour whichever panel it is in.
    const whole = chartLayout([near, leader], VARIANTS.phone);
    const colour = (l: typeof whole, slug: string) =>
      l.panels.flatMap((p) => p.series).find((s) => s.series.slug === slug)?.color;
    expect(colour(split, "leader")).toBe(colour(whole, "leader"));
    expect(colour(split, "leader")).not.toBe(colour(split, "far"));
  });

  test("a scale tops out on a round number above the highest count", () => {
    for (const height of Object.values(VARIANTS).flatMap((v) => [v.apartHeight, v.height])) {
      for (let max = 1; max <= 1500; max += 7) {
        const { top, step } = countScale(max, height);
        const where = `${max} in ${height}px`;
        expect(top, where).toBeGreaterThanOrEqual(max);
        expect(Number.isInteger(step) && step > 0, where).toBe(true);
        expect(top % step, where).toBe(0);
        expect(top / step, where).toBeGreaterThanOrEqual(1);
        expect(top / step, where).toBeLessThanOrEqual(5);
      }
    }
  });

  // United's next statement is expected to pass 695, which tops its scale at
  // 1,000: the four-figure number must still fit left of the plot. A browser
  // measures the drawn text in tests/stated-counts-in-browser.test.ts; this
  // holds the room against a width per character wider than any figure.
  // It asserts the rule, never today's room: the facts change most days, and
  // the commit that adds United's next count must not have to edit this test.
  test("the room left of the plot fits every scale number, and stays 32 while they are short", () => {
    const united = (count: number) =>
      series.map((s) =>
        s.slug === "united"
          ? {
              ...s,
              points: [
                ...s.points,
                { ...(s.points.at(-1) as CountPoint), on: "2026-12-10", count },
              ],
            }
          : s
      );
    for (const key of variants) {
      const { font } = VARIANTS[key];
      for (const [label, drawn] of [
        ["today", series],
        ...[100, 400, 700, 1200, 12_000].map((n) => [`United at ${n}`, united(n)] as const),
      ] as const) {
        const layout = chartLayout(drawn, VARIANTS[key]);
        const ticks = layout.panels.flatMap((p) => p.ticks);
        const where = `${key}, ${label}`;
        expect(layout.left, where).toBeGreaterThanOrEqual(32);
        // Three characters ("750") always fitted in 32: the room grows only
        // for a longer number, so a chart under 1,000 is drawn as it was.
        if (ticks.every((t) => fmt(t.value).length <= 3)) expect(layout.left, where).toBe(32);
        else expect(layout.left, where).toBeGreaterThan(32);
      }
      for (const count of [700, 1200, 12_000]) {
        const layout = chartLayout(united(count), VARIANTS[key]);
        for (const tick of layout.panels.flatMap((p) => p.ticks)) {
          const wide = fmt(tick.value).length * 0.6 * (font - 1);
          expect(
            layout.left - TICK_GAP,
            `${key}, United at ${count}: ${fmt(tick.value)}`
          ).toBeGreaterThan(wide);
        }
        for (const s of layout.panels.flatMap((p) => p.series)) {
          expect(
            s.marks.every((m) => m.x > layout.left),
            `${key}: ${s.series.name}`
          ).toBe(true);
        }
      }
    }
  });

  // A fact changes most days. Whatever the counts become, no name may land on
  // another: these feed the layout what today's entries do not hold.
  const DAYS = ["2026-05-08", "2026-07-29", "2026-09-03", "2026-09-11", "2026-10-26", "2026-12-01"];
  const laterDay = (day: string, by: number) =>
    new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);
  const lastDay = series
    .flatMap((s) => s.points.map((p) => p.on))
    .sort()
    .at(-1) as string;

  test("one more airline's first count, wherever it falls, leaves every name clear", () => {
    for (const on of [...DAYS, lastDay, laterDay(lastDay, 1), laterDay(lastDay, 30)]) {
      for (const count of [1, 4, 7, 15, 47, 84, 150, 400]) {
        const more = [...series, standIn("Newcomer", [[on, count]])];
        for (const key of variants) {
          expect(nameFaults(chartLayout(more, VARIANTS[key])), `${key}: ${count} on ${on}`).toEqual(
            []
          );
        }
      }
    }
  });

  test("a newer count on any one line leaves every name clear", () => {
    for (const s of series) {
      const last = s.points[s.points.length - 1];
      for (const [days, rise] of [
        [1, 0],
        [1, 3],
        [20, 25],
        [45, 120],
      ]) {
        const newer = { ...last, on: laterDay(lastDay, days), count: last.count + rise };
        const moved = series.map((o) => (o === s ? { ...o, points: [...o.points, newer] } : o));
        for (const key of variants) {
          expect(
            nameFaults(chartLayout(moved, VARIANTS[key])),
            `${key}: ${s.slug} ${newer.count} on ${newer.on}`
          ).toEqual([]);
        }
      }
    }
  });

  test("a crowd of lines ending on one day: every name clear, on rows above the plot where there is no room among the lines", () => {
    let rows = 0;
    for (const n of [6, 10, 16, 24]) {
      const crowds = {
        "lines ending together": Array.from({ length: n }, (_, i) =>
          standIn(`Airline ${i + 1}`, [
            ["2026-06-01", 10 + i * 3],
            ["2026-11-01", 40 + i * 4],
          ])
        ),
        "single counts a few aircraft apart": Array.from({ length: n }, (_, i) =>
          standIn(`Airline ${i + 1}`, [["2026-11-01", 3 + (i % 7)]])
        ),
        "the same count on the same day": Array.from({ length: n }, (_, i) =>
          standIn(`Airline ${i + 1}`, [["2026-11-01", 8]])
        ),
        "lines ending days apart at one count": Array.from({ length: n }, (_, i) =>
          standIn(`Airline ${i + 1}`, [
            ["2026-06-01", 2 + i],
            [laterDay("2026-11-01", i), 30],
          ])
        ),
      };
      for (const [what, crowd] of Object.entries(crowds)) {
        for (const key of variants) {
          const layout = chartLayout(crowd, VARIANTS[key]);
          expect(
            layout.panels.flatMap((p) => p.series),
            `${key}: ${n} ${what}`
          ).toHaveLength(n);
          expect(nameFaults(layout), `${key}: ${n} ${what}`).toEqual([]);
          if (usesRows(layout)) rows++;
        }
      }
    }
    // The crowds above are past what fits among the lines, so the rows are used.
    expect(rows).toBeGreaterThan(0);
  });

  test("rows above the plot make the chart taller, and move no count", () => {
    const crowd = Array.from({ length: 16 }, (_, i) =>
      standIn(`Airline ${i + 1}`, [["2026-11-01", 3 + (i % 7)]])
    );
    const roomy = chartLayout(crowd.slice(0, 2), VARIANTS.phone);
    const packed = chartLayout(crowd, VARIANTS.phone);
    expect(usesRows(roomy)).toBe(false);
    expect(usesRows(packed)).toBe(true);
    expect(packed.height).toBeGreaterThan(roomy.height);
    for (const panel of packed.panels) {
      expect(panel.bottom - panel.top).toBe(VARIANTS.phone.height);
      expect(panel.ticks[0]).toEqual({ value: 0, y: panel.bottom });
      for (const s of panel.series) {
        for (const m of s.marks) {
          expect(m.y).toBeGreaterThanOrEqual(panel.top);
          expect(m.y).toBeLessThanOrEqual(panel.bottom);
        }
      }
    }
  });

  test("any counts at all: two hundred made-up fleets, every name clear at every width", () => {
    // A fixed seed, so a failure names a case that fails again.
    let seed = 20261202;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const whole = (below: number) => Math.floor(random() * below);
    for (let round = 0; round < 200; round++) {
      const span = 20 + whole(400);
      const ceiling = [12, 60, 200, 900][whole(4)];
      const fleets = Array.from({ length: 2 + whole(13) }, (_, i) => {
        const days = [...new Set(Array.from({ length: 1 + whole(5) }, () => whole(span)))].sort(
          (a, b) => a - b
        );
        let count = 1 + whole(ceiling);
        return standIn(
          `${"Air".padEnd(3 + whole(12), "line")} ${i + 1}`,
          days.map((day) => {
            count += whole(1 + Math.floor(ceiling / 4));
            return [laterDay("2026-01-01", day), count] as [string, number];
          })
        );
      });
      for (const key of variants) {
        expect(nameFaults(chartLayout(fleets, VARIANTS[key])), `${key}: round ${round}`).toEqual(
          []
        );
      }
    }
  });

  test("a name too long for a phone still stays inside the chart", () => {
    const long = "Jin Air, Air Busan & Air Seoul";
    const crowd = [
      standIn(long, [["2026-11-01", 1234]]),
      ...Array.from({ length: 12 }, (_, i) =>
        standIn(`Airline ${i + 1}`, [["2026-11-01", 1200 + i]])
      ),
    ];
    for (const key of variants) {
      const layout = chartLayout(crowd, VARIANTS[key]);
      for (const panel of layout.panels) {
        for (const s of panel.series) {
          expect(s.label.box.x1, `${key}: ${s.label.name}`).toBeLessThanOrEqual(layout.width);
          expect(s.label.box.y0, `${key}: ${s.label.name}`).toBeGreaterThanOrEqual(panel.namesTop);
        }
        expect(panel.series.every((s) => s.marks.every((m) => m.x >= layout.left))).toBe(true);
      }
    }
  });
});

describe("the chart as drawn", () => {
  const html = renderToStaticMarkup(createElement(StatedCountsSection, { series }));
  const svgs = html.match(/<svg[\s\S]*?<\/svg>/g) ?? [];
  const lineOf = (svg: string, slug: string) =>
    svg.match(new RegExp(`<g data-count-line="${slug}">[\\s\\S]*?</text></g>`))?.[0] ?? "";

  test("is worth drawing today", () => {
    expect(worthDrawing(series)).toBe(true);
    expect(series.filter(hasLine).length).toBeGreaterThanOrEqual(MIN_LINES);
  });

  test("one inline SVG per width, each with a title and a description, and no script", () => {
    expect(svgs).toHaveLength(variants.length);
    for (const svg of svgs) {
      const labelled = svg.match(/aria-labelledby="([^"]+)"/)?.[1].split(" ") ?? [];
      expect(labelled).toHaveLength(2);
      for (const id of labelled) expect(svg).toContain(`id="${id}"`);
      expect(svg).toMatch(/<title id="[^"]+">[^<]+<\/title>/);
      expect(svg).toMatch(/<desc id="[^"]+">[^<]+<\/desc>/);
      expect(svg).toContain('role="img"');
    }
    expect(new Set(svgs.map((s) => s.match(/aria-labelledby="([^"]+)"/)?.[1])).size).toBe(
      svgs.length
    );
    expect(html).not.toMatch(/<script|\son[a-z]+=|javascript:/i);
  });

  test("a line has one straight vertex per count and nothing past the last", () => {
    for (const svg of svgs) {
      for (const s of series) {
        const line = lineOf(svg, s.slug);
        expect(line, s.slug).not.toBe("");
        const paths = line.match(/<path d="([^"]+)"/g) ?? [];
        expect(paths, s.slug).toHaveLength(hasLine(s) ? 1 : 0);
        for (const path of paths) {
          const d = path.slice(9, -1);
          // Move-to and line-to only: no curve, no step.
          expect(d, s.slug).toMatch(/^M[\d.]+ [\d.]+( L[\d.]+ [\d.]+)+$/);
          expect(d.match(/[ML]/g), s.slug).toHaveLength(s.points.length);
          const xs = [...d.matchAll(/[ML]([\d.]+) /g)].map((m) => Number(m[1]));
          expect(xs, s.slug).toEqual([...xs].sort((a, b) => a - b));
        }
        // A marked count each, the visible one last in its group.
        expect(line.match(/<title>/g), s.slug).toHaveLength(s.points.length);
      }
    }
  });

  test("every line carries its airline's name and last count as text", () => {
    for (const svg of svgs) {
      for (const s of series) {
        const text = readableText(lineOf(svg, s.slug).match(/<text[\s\S]*<\/text>/)?.[0] ?? "")
          .replace(/<[^>]+>/g, "")
          .trim();
        const name = svg.includes('data-count-chart="phone"') ? (s.short ?? s.name) : s.name;
        expect(text).toBe(`${name} ${countLabel(s.points[s.points.length - 1])}`);
      }
    }
  });

  test("the description gives every count with its date", () => {
    const description = chartDescription(series);
    for (const { s, point } of points) {
      expect(description, s.slug).toContain(s.name);
      expect(description, `${s.slug} ${point.on}`).toContain(formatFactDate(point.on));
    }
    for (const svg of svgs) expect(readableText(svg)).toContain(description);
  });

  test("the table under it has a row for each count: date, count, whose, source", () => {
    const table = html.match(/<details[\s\S]*<\/details>/)?.[0] ?? "";
    const rows = (table.match(/<tr>[\s\S]*?<\/tr>/g) ?? []).filter((r) => r.includes("<td"));
    expect(rows).toHaveLength(points.length);
    for (const s of series) {
      const group = table.match(
        new RegExp(`<tbody data-count-rows="${s.slug}">[\\s\\S]*?</tbody>`)
      )?.[0];
      expect(group, s.slug).toBeDefined();
      expect(readableText(group ?? ""), s.slug).toContain(s.name);
      const groupRows = (group?.match(/<tr>[\s\S]*?<\/tr>/g) ?? []).filter((r) =>
        r.includes("<td")
      );
      expect(groupRows, s.slug).toHaveLength(s.points.length);
      for (const [i, point] of s.points.entries()) {
        const row = readableText(groupRows[i]);
        const where = `${s.slug} ${point.on}`;
        expect(row, where).toContain(formatFactDate(point.on));
        expect(row, where).toContain(`href="${point.source.url.replace(/&/g, "&amp;")}"`);
        expect(row, where).toContain(point.source.label);
        expect(row, where).toContain(
          point.by === "airline" ? "The airline's own" : "A publisher's report"
        );
        expect(row.includes("more than"), where).toBe(point.atLeast);
      }
    }
  });

  test("links only to sources: none to an airline's page", () => {
    const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs.length).toBeGreaterThanOrEqual(points.length);
    for (const href of hrefs) expect(href).toMatch(/^https:\/\//);
  });

  test("nothing is drawn while fewer than four airlines have a line", () => {
    const lines = series.filter(hasLine);
    const dots = series.filter((s) => !hasLine(s));
    const few = [...lines.slice(0, MIN_LINES - 1), ...dots];
    expect(worthDrawing(few)).toBe(false);
    expect(renderToStaticMarkup(createElement(StatedCountsSection, { series: few }))).toBe("");
    expect(renderToStaticMarkup(createElement(StatedCountsSection, { series: [] }))).toBe("");
    const enough = lines.slice(0, MIN_LINES);
    expect(renderToStaticMarkup(createElement(StatedCountsSection, { series: enough }))).toContain(
      "<svg"
    );
  });
});

describe("where the chart lives", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;
  beforeAll(() => {
    db = openSnapshot();
    app = createApp(db);
  });
  afterAll(() => db.close());

  test("on the hub's /airlines, after the tracked airlines and before the rest", async () => {
    const { status, text } = await bodyOf(app, "/airlines", HUB);
    expect(status).toBe(200);
    const at = (needle: string) => text.indexOf(needle);
    expect(at('id="stated-counts"')).toBeGreaterThan(at("Tracked here"));
    expect(at('id="stated-counts"')).toBeLessThan(at("Other Starlink airlines"));
    expect(text.match(new RegExp(HEADING, "g"))).toHaveLength(1);
    expect(text.match(/data-count-chart=/g)).toHaveLength(variants.length);
    const section = text.slice(at('id="stated-counts"'), at("Other Starlink airlines"));
    expect(
      (section.match(/<tr>[\s\S]*?<\/tr>/g) ?? []).filter((r) => r.includes("<td"))
    ).toHaveLength(points.length);
  });

  test("and nowhere else", async () => {
    const elsewhere: Array<[string, string]> = [
      ["/", HUB],
      ["/airlines/emirates", HUB],
      ["/airlines/qatar", HUB],
      ["/airlines/united", HUB],
      ["/sitemap.xml", HUB],
      ["/llms.txt", HUB],
      ["/", UNITED],
    ];
    for (const [path, host] of elsewhere) {
      const { status, text } = await bodyOf(app, path, host);
      expect(status, `${host}${path}`).toBe(200);
      expect(text, `${host}${path}`).not.toContain(HEADING);
      expect(text, `${host}${path}`).not.toContain("stated-counts");
      expect(text, `${host}${path}`).not.toContain("data-count-chart");
    }
  });
});
