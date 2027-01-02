// Alaska's /timeline: its own installation chart, reading by reading, from the
// typed chart facts and the charts the tracker job keeps. A count that moved
// between two readings is dated by the two readings, never by a day; the
// chart's counts never stand in for named tails. Shape only where the data
// drifts: the typed facts fix the first two readings, a synthetic database
// the rest.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { chartTimeline } from "../src/airlines/chart-timeline";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { AIRLINE_FACTS, factsForCode } from "../src/airlines/rollout-facts";
import { shortDate } from "../src/components/ui/format";
import { storedChartReadings } from "../src/database/airline-count";
import { utcDay } from "../src/database/chart-bounds";
import { getChartHistory, refreshFleetMeta } from "../src/database/database";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { createApp } from "../src/server/app";
import { bodyOf, makeSyntheticDb, openSnapshot, readableText, sectionOf } from "./helpers";

const AS = SITES.alaska.canonicalHost;
const TRACKER = AIRLINES.AS.officialTracker as { label: string; url: string };
// The clock is read once, here, and held at that reading while the file's
// tests run. Each call used to read it afresh; a UTC midnight between the
// chart a test stored and the date it then looked for gave the two different
// days for "two days ago".
const LOADED_MS = Date.now();
beforeAll(() => setSystemTime(new Date(LOADED_MS)));
afterAll(() => setSystemTime());
const day = (offset: number) => utcDay(LOADED_MS + offset * 86400_000);
const MONTH_NAMES = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
const newsroom = (iso: string) =>
  `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}, ${iso.slice(0, 4)}`;

/** The typed chart facts: those that carry Alaska's per-type counts. */
/** The page's words, tags and React's text-node markers taken out. */
const plain = (html: string) =>
  readableText(html.replace(/<!-- -->/g, ""))
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

const typedCharts = () =>
  (factsForCode("AS")?.facts ?? [])
    .filter((f) => f.asOf && f.officialCounts)
    .sort((a, b) => (a.asOf ?? "").localeCompare(b.asOf ?? ""));

describe("chart readings", () => {
  test("every typed share is the chart's own figure, as its fact states it", () => {
    for (const entry of AIRLINE_FACTS) {
      for (const f of entry.facts) {
        if (f.officialShare === undefined) continue;
        expect(f.fact, entry.slug).toContain(`${f.officialShare}%`);
        expect(f.asOf, entry.slug).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
    }
  });

  test("typed chart facts alone make a reading each, superseded ones included", () => {
    const t = chartTimeline("AS", [], TRACKER);
    if (!t) throw new Error("no Alaska chart timeline");
    const typed = typedCharts();
    expect(t.readings.map((r) => r.asOf)).toEqual(typed.map((f) => f.asOf as string));
    for (const [i, r] of t.readings.entries()) {
      expect(r.source.url).toBe(typed[i].source.url);
      if (typed[i].officialShare !== undefined) {
        expect(r.share).toEqual({ kind: "stated", percent: typed[i].officialShare as number });
      }
      // A typed fact states no fleet size; none is made up.
      expect(r.total.size).toBe(0);
    }
    // Every change sits between two consecutive readings, never on a day.
    const dates = t.readings.map((r) => r.asOf);
    for (const c of t.changes) {
      expect(dates.indexOf(c.by) - dates.indexOf(c.after)).toBe(1);
      expect(c.from).not.toBe(c.to);
    }
  });

  test("a kept chart adds its counts, fleet sizes and rows' share; partners only in the share", () => {
    // The newest typed chart whose percentage was printed and typed.
    const [last] = typedCharts()
      .filter((f) => f.officialShare !== undefined)
      .slice(-1);
    const later = "2099-01-01";
    const kept = [
      {
        asOf: later,
        types: [
          { family: "E175", segment: "express", connected: 93, total: 93 },
          { family: "B737-MAX9", segment: "mainline_nb", connected: 30, total: 80 },
          { family: "A330", segment: "partner", connected: 24, total: 24 },
        ],
      },
      // The typed fact's own date: its printed share stays, the kept rows add sizes.
      {
        asOf: last.asOf as string,
        types: [{ family: "B737-MAX9", segment: "mainline_nb", connected: 4, total: 80 }],
      },
    ];
    const t = chartTimeline("AS", kept, TRACKER);
    if (!t) throw new Error("no Alaska chart timeline");
    const newest = t.readings.at(-1);
    expect(newest?.asOf).toBe(later);
    expect(newest?.share).toEqual({ kind: "rows", connected: 147, total: 197 });
    expect(newest?.connected.has("A330")).toBe(false);
    expect(newest?.total.get("B737-MAX9")).toBe(80);
    const same = t.readings.find((r) => r.asOf === last.asOf);
    expect(same?.share).toEqual({ kind: "stated", percent: last.officialShare as number });
    expect(same?.total.get("B737-MAX9")).toBe(80);
    const newestTyped = typedCharts().at(-1);
    expect(t.changes[0]).toEqual({
      family: "B737-MAX9",
      from: newestTyped?.officialCounts?.["737-max-9"] as number,
      to: 30,
      after: newestTyped?.asOf as string,
      by: later,
    });
    // A type one reading doesn't state is no change.
    expect(t.changes.some((c) => c.by === later && c.family === "B737-MAX8")).toBe(false);
  });

  test("an airline with no tracker and no typed chart has no chart timeline", () => {
    expect(chartTimeline("QR", [], null)).toBeNull();
    expect(chartTimeline("UA", [], null, null)).toBeNull();
  });
});

describe("the tracker job keeps each dated chart", () => {
  const TYPES: Array<[type: string, chartName: string, n: number, prefix: string, k: number]> = [
    ["Boeing 737 MAX 8", "Boeing 737-8 MAX", 20, "8", 12],
    ["Boeing 737 MAX 9", "Boeing 737-9 MAX", 30, "9", 24],
    ["Boeing 737-900ER", "Boeing 737-900 ER", 30, "4", 0],
    ["Boeing 737-800", "Boeing 737-800", 20, "5", 0],
    ["Boeing 787-9 Dreamliner", "Boeing 787 Dreamliner", 6, "7", 0],
  ];

  function roster(): Database {
    const db = makeSyntheticDb();
    const now = Math.floor(Date.now() / 1000);
    const q = db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
       VALUES (?, ?, 'fr24', ?, ?, ?, 'unknown', 'AS')`
    );
    for (let i = 0; i < 3; i++) q.run(`N6${i}0AS`, "Embraer E175LR", now, now, "horizon");
    for (const [type, , n, prefix] of TYPES) {
      for (let i = 0; i < n; i++)
        q.run(`N${prefix}${String(i).padStart(2, "0")}AS`, type, now, now, "mainline");
    }
    // A plane named one by one, and the day it was first listed.
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
       VALUES ('Boeing 737 MAX 8', 'Starlink', 'discovery', 'AS-mainline', '2026-05-18', 'N800AS', 'Alaska Airlines', 'mainline', NULL, 'AS')`
    ).run();
    return db;
  }

  const chartHtml = (asOf: string, max9: number) => {
    const rows = [
      ["Embraer 175", "3", "Update complete"],
      ...TYPES.map(([, chartName, n, , k]) => {
        const c = chartName.includes("9 MAX") ? max9 : k;
        return [chartName, c ? String(c) : "-", String(n - c)];
      }),
    ];
    return `<p>This chart was last updated on ${newsroom(asOf)}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  };

  test("a refresh keeps the chart before it, once per chart date", async () => {
    const db = roster();
    await runAlaskaTrackerSync(db, async () => chartHtml(day(-40), 4));
    await runAlaskaTrackerSync(db, async () => chartHtml(day(-40), 4));
    await runAlaskaTrackerSync(db, async () => chartHtml(day(-2), 24));
    const dates = [...new Set(getChartHistory(db, "AS").map((r) => r.chart_date))];
    expect(dates).toEqual([day(-40), day(-2)]);
    expect(getChartHistory(db, "AS").filter((r) => r.chart_date === day(-40))).toHaveLength(6);
    // fleet_progress holds only the newest; the readings keep both.
    const readings = storedChartReadings(db, "AS");
    expect(readings.map((r) => r.asOf)).toEqual([day(-40), day(-2)]);
    expect(readings[0].types.find((t) => t.family === "B737-MAX9")?.connected).toBe(4);
    expect(readings[1].types.find((t) => t.family === "B737-MAX9")?.connected).toBe(24);
  });

  test("a re-read of a kept date replaces its rows; its first-stored time stays", async () => {
    const db = roster();
    await runAlaskaTrackerSync(db, async () => chartHtml(day(-2), 20));
    db.query("UPDATE fleet_progress_history SET first_stored_at = 1 WHERE airline = 'AS'").run();
    // Alaska corrects the chart without moving its "last updated" date.
    await runAlaskaTrackerSync(db, async () => chartHtml(day(-2), 24));
    const kept = getChartHistory(db, "AS");
    expect([...new Set(kept.map((r) => r.chart_date))]).toEqual([day(-2)]);
    expect(kept.find((r) => r.type_code === "39M")?.starlink_complete).toBe(24);
    expect(kept).toHaveLength(6);
    const stamps = db
      .query("SELECT DISTINCT first_stored_at AS t FROM fleet_progress_history")
      .all() as Array<{ t: number }>;
    expect(stamps).toEqual([{ t: 1 }]);
    const [reading] = storedChartReadings(db, "AS").filter((r) => r.asOf === day(-2));
    expect(reading.types.find((t) => t.family === "B737-MAX9")?.connected).toBe(24);
    // A refused re-read of the same date leaves the kept rows as they were.
    await runAlaskaTrackerSync(db, async () =>
      chartHtml(day(-2), 24).replace(">24<", ">900<").replace(">6<", ">0<")
    );
    expect(getChartHistory(db, "AS").find((r) => r.type_code === "39M")?.starlink_complete).toBe(
      24
    );
  });

  test("today's passing chart wins over its date's kept rows", async () => {
    const db = roster();
    await runAlaskaTrackerSync(db, async () => chartHtml(day(-2), 24));
    db.query(
      "UPDATE fleet_progress_history SET starlink_complete = 3 WHERE airline = 'AS' AND type_code = '39M'"
    ).run();
    const [reading] = storedChartReadings(db, "AS").filter((r) => r.asOf === day(-2));
    expect(reading.types.find((t) => t.family === "B737-MAX9")?.connected).toBe(24);
  });

  test("a chart that fails its bounds is not kept", async () => {
    const db = roster();
    // 900 MAX 9s against a fleet list of 30: refused by the roster bounds.
    await runAlaskaTrackerSync(db, async () =>
      chartHtml(day(-2), 24).replace(">24<", ">900<").replace(">6<", ">0<")
    );
    expect(getChartHistory(db, "AS")).toHaveLength(0);
  });

  // Both charts postdate every typed one, so they are the two newest readings.
  test("the page dates each change by the readings around it and keeps named tails apart", async () => {
    const db = roster();
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
       VALUES ('Boeing 737 MAX 9', 'Starlink', 'discovery', 'AS-mainline', '2026-06-01', 'N999ZZ', 'Alaska Airlines', 'mainline', NULL, 'AS')`
    ).run();
    await runAlaskaTrackerSync(db, async () => chartHtml(day(-5), 4));
    await runAlaskaTrackerSync(db, async () => chartHtml(day(-2), 24));
    refreshFleetMeta(db, "AS");
    const app = createApp(db);
    const { status, text: html } = await bodyOf(app, "/timeline", AS);
    expect(status).toBe(200);
    const text = plain(html);
    const changes = plain(sectionOf(html, "What changed between readings"));
    expect(changes).toContain(`After ${shortDate(day(-5))}, by ${shortDate(day(-2))}`);
    expect(changes).toMatch(/737 MAX 9\s*:\s*4 to 24 connected \(\+20\)\./);
    expect(changes).toContain("We hold no earlier reading");
    const named = plain(sectionOf(html, "Planes we name by tail"));
    // Our list alone names it: likely, and not one that "had Starlink by then".
    expect(named).toMatch(/1 plane, 737 MAX 8, likely\s?: N800AS/);
    expect(named).toContain("which can be before or after the day it was fitted");
    expect(named).toContain(
      '"Likely" marks a plane that is on our list and that we can\'t confirm.'
    );
    expect(named).not.toContain("had Starlink by");
    // The chart's 36 mainline jets beside the one tail we name.
    // The sentence counts the planes the list shows, a tail off the roster included.
    expect(named).toMatch(/counts 36 mainline jets connected; we name 2 by tail/);
    expect(named).toContain("N999ZZ");
    expect(html).toContain(`href="${TRACKER.url}"`);
    expect(text).toContain("Alaska Starlink Rollout Timeline");
    expect(html).toContain('"@type":"ItemList"');
  });
});

describe("alaskastarlinktracker.com/timeline on the snapshot", () => {
  let app: ReturnType<typeof createApp>;
  beforeAll(() => {
    app = createApp(openSnapshot());
  });

  test("serves the chart readings, each dated and sourced", async () => {
    const { status, text: html } = await bodyOf(app, "/timeline", AS);
    expect(status).toBe(200);
    expect(html).toContain("<title>Alaska Starlink Rollout Timeline");
    expect(html).not.toMatch(/<meta name="description" content="[^"]*…"/);
    for (const f of typedCharts()) {
      expect(html).toContain(`dateTime="${f.asOf}"`);
      expect(html).toContain(`href="${f.source.url}"`);
    }
    for (const heading of [
      "Share connected, reading by reading",
      "Connected by type",
      "What changed between readings",
      "Planes we name by tail",
      "Every dated fact",
    ]) {
      expect(() => sectionOf(html, heading), heading).not.toThrow();
    }
    // Alaska's counts are by type; the page says they name no plane.
    expect(plain(sectionOf(html, "Connected by type"))).toContain("they name no plane");
  });

  test("the sitemap lists it, and Alaska's nav links it", async () => {
    const { text: sitemap } = await bodyOf(app, "/sitemap.xml", AS);
    expect(sitemap).toContain(`https://${AS}/timeline`);
    const { text: home } = await bodyOf(app, "/", AS);
    expect(home).toContain('href="/timeline"');
  });

  test("United keeps its own timeline page", async () => {
    const { status, text } = await bodyOf(app, "/timeline", SITES.united.canonicalHost);
    expect(status).toBe(200);
    expect(text).toContain("Milestones");
    expect(text).not.toContain("Share connected, reading by reading");
  });
});
