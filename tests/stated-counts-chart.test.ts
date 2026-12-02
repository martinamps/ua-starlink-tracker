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
  type CountSeries,
  EARLIER_COUNTS,
  type EarlierCount,
  earlierCountFact,
  statedCountSeries,
  statesFloor,
} from "../src/airlines/count-history";
import { statesCount } from "../src/airlines/published-count";
import {
  AIRLINE_FACTS,
  type AirlineFactsEntry,
  type RolloutFact,
  formatFactDate,
} from "../src/airlines/rollout-facts";
import { StatedCountsSection } from "../src/components/charts/count-lines";
import {
  MIN_LINES,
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

  test("an entry named for several airlines credits one of them", () => {
    for (const s of series) {
      const e = entryOf(s.slug);
      if (!e.brandCodes && !e.sharedCodeBrands?.length) continue;
      if (e.statedCount?.of === "group") continue;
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
  const boxesOverlap = (
    a: { x0: number; y0: number; x1: number; y1: number },
    b: { x0: number; y0: number; x1: number; y1: number }
  ) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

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
      for (const { panel, s } of placed) {
        const { label } = s;
        expect(label.name).toBe(s.series.name);
        expect(label.value).toBe(countLabel(s.series.points[s.series.points.length - 1]));
        expect(label.box.x0, label.name).toBeGreaterThanOrEqual(layout.left);
        expect(label.box.x1, label.name).toBeLessThanOrEqual(layout.width);
        expect(label.box.y0, label.name).toBeGreaterThanOrEqual(panel.top - 4);
        expect(label.box.y1, label.name).toBeLessThanOrEqual(panel.bottom);
        const others = panel.series.filter((o) => o !== s);
        for (const o of others) {
          expect(boxesOverlap(label.box, o.label.box), `${label.name} on ${o.label.name}`).toBe(
            false
          );
          for (const m of o.marks) {
            const mark = { x0: m.x - 4, y0: m.y - 4, x1: m.x + 4, y1: m.y + 4 };
            expect(boxesOverlap(label.box, mark), `${label.name} on a ${o.label.name} count`).toBe(
              false
            );
          }
        }
      }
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

  test("many airlines ending on one day still get a name each", () => {
    const crowd = Array.from({ length: 10 }, (_, i) =>
      standIn(`airline-${i}`, [
        ["2026-06-01", 10 + i * 3],
        ["2026-11-01", 40 + i * 4],
      ])
    );
    for (const key of variants) {
      const layout = chartLayout(crowd, VARIANTS[key]);
      const labels = layout.panels.flatMap((p) => p.series.map((s) => s.label));
      expect(labels).toHaveLength(crowd.length);
      for (const l of labels) expect(Number.isFinite(l.x) && Number.isFinite(l.y)).toBe(true);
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
        expect(text).toBe(`${s.name} ${countLabel(s.points[s.points.length - 1])}`);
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
