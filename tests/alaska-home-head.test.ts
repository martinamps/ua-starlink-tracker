// Alaska's home head gives one count. Its <title> once carried the tails we
// name (147 of 390) while its description led with Alaska's own chart (171 of
// 379), and an answer engine quoted the two as trackers that disagree. Where
// the chart leads, the title, the H1, the description and the WebPage JSON-LD
// all lead with it, the title naming whose count it is; the tails we name
// stay in the description, said as what they are. Without a chart, all of
// them read our own count as before. Shapes, not live values: the fixture is
// a small fleet shaped like Alaska's chart of Dec 1, 2026.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ownCountAsOf } from "../src/airlines/published-count";
import { SITES } from "../src/airlines/registry";
import { programmeHeadlineWithChart } from "../src/database/airline-count";
import { utcDay } from "../src/database/chart-bounds";
import { refreshFleetMeta } from "../src/database/database";
import { programmeHeadline } from "../src/database/roster";
import { unixNow } from "../src/database/sql/windows";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { createApp } from "../src/server/app";
import { bodyOf, makeSyntheticDb, mcpTool } from "./helpers";

const AS_HOST = SITES.alaska.canonicalHost;
const day = (offset: number) => utcDay(Date.now() + offset * 86400_000);
const MONTH_NAMES = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
const newsroom = (iso: string) =>
  `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}, ${iso.slice(0, 4)}`;

// Connected, pending: 7 of 17 on the chart; we name 2 MAX 8s by tail.
const CHART: Array<[string, string, string]> = [
  ["Embraer 175", "3", "Update complete"],
  ["Boeing 737-800", "-", "2"],
  ["Boeing 737-8 MAX", "2", "2"],
  ["Boeing 737-900 ER", "-", "3"],
  ["Boeing 737-9 MAX", "2", "3"],
];
// Alaska's chart counts Hawaiian's Airbus jets in its own rows.
const PARTNER_ROWS: Array<[string, string, string]> = [
  ["Airbus A321-200neo", "18", "Update complete"],
  ["Airbus A330", "24", "Update complete"],
];
const chartHtml = (asOf: string, rows = CHART) =>
  `<p>This chart was last updated on ${newsroom(asOf)}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

const now = unixNow();

function seed(d: Database): void {
  const roster = (type: string, n: number, prefix: string, fleet: string) => {
    const q = d.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
       VALUES (?, ?, 'fr24', ?, ?, ?, 'unknown', 'AS')`
    );
    for (let i = 0; i < n; i++) q.run(`N${prefix}${i}AS`, type, now, now, fleet);
  };
  roster("Embraer E175LR", 3, "60", "horizon");
  roster("Boeing 737-800", 2, "50", "mainline");
  roster("Boeing 737 MAX 8", 4, "80", "mainline");
  roster("Boeing 737-990ER", 3, "40", "mainline");
  roster("Boeing 737 MAX 9", 5, "90", "mainline");
  // A 737-700 the chart leaves out, so the two totals differ as Alaska's do.
  roster("Boeing 737-700", 2, "70", "mainline");
  const named = d.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES (?, 'Starlink', ?, ?, 'Alaska Airlines', 'mainline', NULL, 'AS')`
  );
  named.run("Boeing 737 MAX 8", day(-60), "N800AS");
  named.run("Boeing 737 MAX 8", day(-60), "N801AS");
  refreshFleetMeta(d, "AS");
}

const decode = (s: string) =>
  s
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"');
const strip = (h: string) =>
  decode(h.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .replace(/ (?=[':.,])/g, "")
    .trim();
const attr = (html: string, key: string) =>
  decode(html.match(new RegExp(`(?:name|property)="${key}" content="([^"]*)"`))?.[1] ?? "");

async function head(d: Database) {
  const { status, text: html } = await bodyOf(createApp(d), "/", AS_HOST);
  expect(status).toBe(200);
  const lds = [...html.matchAll(/<script type="application\/ld\+json">([^<]*)<\/script>/g)].map(
    (m) => JSON.parse(m[1])
  );
  const webPage = lds
    .flatMap((ld) => (Array.isArray(ld["@graph"]) ? ld["@graph"] : [ld]))
    .find((n) => n["@type"] === "WebPage");
  return {
    title: decode(html.match(/<title>([^<]*)<\/title>/)?.[1] ?? ""),
    h1: strip(html.match(/<h1[\s\S]*?<\/h1>/)?.[0] ?? ""),
    description: attr(html, "description"),
    og: [
      attr(html, "og:title"),
      attr(html, "og:description"),
      attr(html, "twitter:title"),
      attr(html, "twitter:description"),
    ],
    ldName: String(webPage?.name ?? ""),
    ldDescription: String(webPage?.description ?? ""),
  };
}

/** Every "N of M" a line states, in order. */
const ratios = (text: string) =>
  [...text.matchAll(/\b(\d[\d,]*) of (\d[\d,]*)\b/g)].map((m) => m[0]);

/** Hawaiian's A321neos and A330s, which Alaska's programme counts with its
 * own: the description then names Alaska-operated aircraft and runs at its
 * real length. Sized to Alaska's Dec 1 chart (18 and 24). */
function seedPartner(d: Database): void {
  const fleet = d.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, verified_wifi, airline)
     VALUES (?, ?, 'fr24', ?, ?, 'mainline', 'confirmed', 'Starlink', 'HA')`
  );
  const plane = d.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES (?, 'Starlink', ?, ?, 'Hawaiian Airlines', 'mainline', 'Starlink', 'HA')`
  );
  const add = (type: string, n: number, prefix: string) => {
    for (let i = 0; i < n; i++) {
      const tail = `N${prefix}${String(i).padStart(2, "0")}HA`;
      fleet.run(tail, type, now, now);
      plane.run(type, day(-90), tail);
    }
  };
  add("Airbus A321-271N", 18, "2");
  add("Airbus A330-243", 24, "3");
  refreshFleetMeta(d, "HA");
}

/** Tails we name today, after the chart's date, off the fixture's fleet list. */
function nameTailsToday(d: Database, tails: Array<[string, string]>): void {
  const q = d.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES (?, 'Starlink', ?, ?, 'Alaska Airlines', 'mainline', NULL, 'AS')`
  );
  for (const [type, tail] of tails) q.run(type, day(0), tail);
  refreshFleetMeta(d, "AS");
}
const ONE_MORE: Array<[string, string]> = [["Boeing 737 MAX 8", "N802AS"]];
/** Enough more that our count passes the chart's 7. */
const PAST_THE_CHART: Array<[string, string]> = [
  ...ONE_MORE,
  ["Boeing 737 MAX 8", "N803AS"],
  ["Boeing 737 MAX 9", "N900AS"],
];

let charted: Database;
let noChart: Database;
let partnered: Database;
let overtaken: Database;
let overtakenPartnered: Database;
let passed: Database;

beforeAll(async () => {
  charted = makeSyntheticDb();
  seed(charted);
  await runAlaskaTrackerSync(charted, async () => chartHtml(day(-2)));
  noChart = makeSyntheticDb();
  seed(noChart);
  partnered = makeSyntheticDb();
  seed(partnered);
  seedPartner(partnered);
  await runAlaskaTrackerSync(partnered, async () =>
    chartHtml(day(-2), [...CHART, ...PARTNER_ROWS])
  );
  overtaken = makeSyntheticDb();
  seed(overtaken);
  await runAlaskaTrackerSync(overtaken, async () => chartHtml(day(-2)));
  nameTailsToday(overtaken, ONE_MORE);
  overtakenPartnered = makeSyntheticDb();
  seed(overtakenPartnered);
  seedPartner(overtakenPartnered);
  await runAlaskaTrackerSync(overtakenPartnered, async () =>
    chartHtml(day(-2), [...CHART, ...PARTNER_ROWS])
  );
  nameTailsToday(overtakenPartnered, ONE_MORE);
  passed = makeSyntheticDb();
  seed(passed);
  await runAlaskaTrackerSync(passed, async () => chartHtml(day(-2)));
  nameTailsToday(passed, PAST_THE_CHART);
});

afterAll(() => {
  charted.close();
  noChart.close();
  partnered.close();
  overtaken.close();
  overtakenPartnered.close();
  passed.close();
});

describe("Alaska's home head where its chart leads", () => {
  const counts = () => {
    const chart = programmeHeadlineWithChart(charted, "AS")?.airlineCount;
    const ours = programmeHeadline(charted, "AS");
    if (!chart || !ours) throw new Error("the fixture's chart should lead");
    return {
      chart,
      theirs: `${chart.connected} of ${chart.total}`,
      ours: `${ours.equipped} of ${ours.total}`,
    };
  };

  test("the fixture's two counts differ in both figures, as Alaska's do", () => {
    const { chart, theirs, ours } = counts();
    expect(theirs).not.toBe(ours);
    expect(chart.total).not.toBe(programmeHeadline(charted, "AS")?.total);
  });

  test("title and description lead with the same count, Alaska's", async () => {
    const { theirs } = counts();
    const h = await head(charted);
    expect(ratios(h.title)[0]).toBe(theirs);
    expect(ratios(h.description)[0]).toBe(theirs);
    expect(h.title.length).toBeLessThanOrEqual(60);
    expect(h.description.length).toBeLessThanOrEqual(158);
    expect(h.description).not.toContain("…");
  });

  test("the title says whose count it is; the description says whose and when", async () => {
    const { chart } = counts();
    const h = await head(charted);
    expect(h.title).toContain("per Alaska");
    expect(h.description).toContain("Alaska's own count");
    expect(h.description).toContain(ownCountAsOf(chart));
  });

  test("no line of the head states our named count as a bare ratio", async () => {
    const { ours, theirs } = counts();
    const h = await head(charted);
    for (const line of [h.title, h.h1, h.description, h.ldName, h.ldDescription, ...h.og]) {
      for (const r of ratios(line)) expect(r, line).toBe(theirs);
      expect(line).not.toContain(ours);
    }
  });

  test("where the tails we name stay in the description, it says that is what they are", async () => {
    const h = await head(charted);
    const after = h.description.slice(h.description.indexOf(".") + 1);
    expect(after).toMatch(/\d+ .*by tail/);
  });

  test("the H1 and WebPage.name state the title's count", async () => {
    const { theirs } = counts();
    const h = await head(charted);
    expect(ratios(h.h1)[0]).toBe(theirs);
    expect(h.h1).toContain("per Alaska");
    expect(h.ldName).toBe(h.title);
    expect(h.ldDescription).toContain(theirs);
  });
});

describe("Alaska's home head with Hawaiian's jets in the programme", () => {
  test("the description gives the chart's count whole and names Alaska-operated aircraft by tail", async () => {
    const chart = programmeHeadlineWithChart(partnered, "AS")?.airlineCount;
    if (!chart) throw new Error("the fixture's chart should lead");
    const theirs = `${chart.connected} of ${chart.total}`;
    const h = await head(partnered);
    expect(ratios(h.title)[0]).toBe(theirs);
    expect(ratios(h.description)[0]).toBe(theirs);
    expect(h.description).toContain("Alaska planes and Hawaiian Airbus jets");
    expect(h.description).toMatch(/We name \d+ Alaska-operated aircraft by tail\.$/);
    expect(h.description).not.toContain("…");
    expect(h.description.length).toBeLessThanOrEqual(158);
  });
});

describe("Alaska's home head without a chart", () => {
  test("title, H1 and description all lead with the tails we name, as before", async () => {
    const ours = programmeHeadline(noChart, "AS");
    if (!ours) throw new Error("no programme headline");
    const count = `${ours.equipped} of ${ours.total}`;
    const h = await head(noChart);
    expect(ratios(h.title)[0]).toBe(count);
    expect(ratios(h.h1)[0]).toBe(count);
    expect(h.title).not.toContain("per Alaska");
    expect(h.description).not.toContain("own count");
  });
});

// The Alaska verifier names a tail any day, and the chart refreshes monthly,
// so most days a tail is named after the chart's date. The head once switched
// to our count then, which was lower: live-sized, 171 of 376 "per Alaska" fell
// to 147 of 387 the day one more tail was named. The larger figure leads, so
// naming a tail never lowers the head's number; every line still gives one
// count, said as whose it is.
const leading = (line: string) =>
  Number((ratios(line)[0] ?? "").split(" of ")[0].replace(/,/g, ""));

describe("Alaska's home head once a tail is named after the chart", () => {
  for (const [label, priorDb, laterDb] of [
    ["Alaska's own fleet", () => charted, () => overtaken],
    ["with Hawaiian's jets in the programme", () => partnered, () => overtakenPartnered],
  ] as const) {
    const counts = () => {
      const chart = programmeHeadlineWithChart(laterDb(), "AS")?.airlineCount;
      const ours = programmeHeadline(laterDb(), "AS");
      const was = programmeHeadline(priorDb(), "AS");
      if (!chart || !ours || !was || ours.equipped !== was.equipped + 1) {
        throw new Error("the fixture should name one more tail and still count fewer");
      }
      return {
        theirs: `${chart.connected} of ${chart.total}`,
        ours: `${ours.equipped} of ${ours.total}`,
        chart,
      };
    };

    test(`${label}: no number in the title, H1, WebPage or description goes down`, async () => {
      counts();
      const [was, now] = [await head(priorDb()), await head(laterDb())];
      for (const key of ["title", "h1", "description", "ldName", "ldDescription"] as const) {
        expect(leading(was[key]), key).toBeGreaterThan(0);
        expect(leading(now[key]), key).toBeGreaterThanOrEqual(leading(was[key]));
      }
    });

    test(`${label}: title, H1, WebPage and description still state one count, Alaska's`, async () => {
      const { theirs, ours } = counts();
      const h = await head(laterDb());
      for (const line of [h.title, h.h1, h.description, h.ldName, h.ldDescription, ...h.og]) {
        for (const r of ratios(line)) expect(r, line).toBe(theirs);
        expect(line).not.toContain(ours);
      }
      expect(ratios(h.title)[0]).toBe(theirs);
      expect(ratios(h.h1)[0]).toBe(theirs);
      expect(ratios(h.description)[0]).toBe(theirs);
      expect(h.ldName).toBe(h.title);
    });

    test(`${label}: the title names whose count it is and the description whose and when`, async () => {
      const { chart } = counts();
      const h = await head(laterDb());
      expect(h.title).toContain("per Alaska");
      expect(h.h1).toContain("per Alaska");
      expect(h.description).toContain("Alaska's own count");
      expect(h.description).toContain(ownCountAsOf(chart));
      expect(h.description).toMatch(/We name \d+ .*by tail\.$/);
      expect(h.description).not.toContain("…");
      expect(h.description.length).toBeLessThanOrEqual(158);
      expect(h.title.length).toBeLessThanOrEqual(60);
    });

    // The opening says which planes; the H1 above it and the panel below give
    // the counts, and llms.txt states both on a line of their own.
    test(`${label}: the opening line gives no second count, and llms.txt leads with the H1's, then ours`, async () => {
      const { ours, theirs } = counts();
      const app = createApp(laterDb());
      const { text: html } = await bodyOf(app, "/", AS_HOST);
      const opening = strip(html.match(/<\/h1>\s*<p[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? "");
      expect(opening).toMatch(/^As of .+, every regional E175.* has Starlink, by Alaska's count\./);
      expect(ratios(opening.replace(/ of the /g, " of "))).toEqual([]);
      const llms = (await bodyOf(app, "/llms.txt", AS_HOST)).text;
      expect(llms).toContain(`- [Homepage](https://${AS_HOST}/): ${opening}\n`);
      const line = llms.match(/^- \[Homepage counts\]\([^)]*\): (.*)$/m)?.[1] ?? "";
      expect(line).toMatch(/^As of /);
      expect(line).toContain(`Alaska's own count is ${theirs}`);
      // "we count 48 of the 61": the opening's own wording of a ratio.
      expect(ratios(line.replace(/ of the /g, " of "))).toEqual([theirs, ours]);
    });
  }
});

// Once the tails we name pass the chart, ours is the larger figure and
// leads: the number goes up, and the head says the count is ours alone.
describe("Alaska's home head once our count passes the chart", () => {
  test("the chart steps aside and no number in the head goes down", async () => {
    const ours = programmeHeadline(passed, "AS");
    const chart = programmeHeadlineWithChart(charted, "AS")?.airlineCount;
    if (!ours || !chart || ours.equipped <= chart.connected) {
      throw new Error("the fixture's count should pass the chart's");
    }
    expect(programmeHeadlineWithChart(passed, "AS")?.airlineCount).toBeNull();
    const count = `${ours.equipped} of ${ours.total}`;
    const [was, now] = [await head(charted), await head(passed)];
    for (const key of ["title", "h1", "description", "ldName", "ldDescription"] as const) {
      expect(leading(now[key]), key).toBeGreaterThanOrEqual(leading(was[key]));
      expect(ratios(now[key])[0], key).toBe(count);
    }
    expect(now.title).not.toContain("per Alaska");
    expect(now.description).not.toContain("own count");
    expect(now.ldName).toBe(now.title);
  });
});

// The assistant connection's fleet stats once called our named count "the
// site's headline" while Alaska's chart led the home title (49 of 59 there,
// 48 of 61 in the tool), so an agent could quote the lower count as the
// site's. "The site's headline" goes on the figure the home head leads with,
// and only there.
describe("get_fleet_stats names the home head's count as the site's headline", () => {
  const HEADLINE = "(the site's headline)";
  const stats = async (d: Database) =>
    (await mcpTool(createApp(d), AS_HOST, "get_fleet_stats")).text.split("\n");
  const programmeLine = (lines: string[], d: Database) => {
    const noun = programmeHeadline(d, "AS")?.noun ?? "";
    return lines.find((l) => l.startsWith(`**${noun} `)) ?? "";
  };

  for (const [label, db, byType] of [
    ["Alaska's own fleet", () => charted, false],
    ["with Hawaiian's jets in the programme", () => partnered, true],
    ["Alaska's own fleet, a tail named since", () => overtaken, false],
    ["Hawaiian's jets too, a tail named since", () => overtakenPartnered, true],
  ] as const) {
    test(`${label}, chart leading: the chart's figure is the headline, with its date; ours is said as ours`, async () => {
      const chart = programmeHeadlineWithChart(db(), "AS")?.airlineCount;
      if (!chart) throw new Error("the fixture's chart should lead");
      const lines = await stats(db());
      const headlines = lines.filter((l) => l.includes(HEADLINE));
      expect(headlines).toHaveLength(1);
      expect(headlines[0]).toStartWith(`**Alaska's own count ${HEADLINE}**: `);
      expect(ratios(headlines[0])[0]).toBe(`${chart.connected} of ${chart.total}`);
      expect(headlines[0]).toContain(ownCountAsOf(chart));
      const ours = programmeLine(lines, db());
      expect(ours).toContain(
        byType ? "(by our count, by tail and by type)**" : "(by our count, by tail)**"
      );
      expect(ours).not.toContain(HEADLINE);
    });
  }

  test("ours leading: our count is the headline and no own-count line claims it", async () => {
    const ours = programmeHeadline(passed, "AS");
    if (!ours || programmeHeadlineWithChart(passed, "AS")?.airlineCount) {
      throw new Error("the fixture's count should pass the chart's");
    }
    const lines = await stats(passed);
    const headlines = lines.filter((l) => l.includes(HEADLINE));
    expect(headlines).toHaveLength(1);
    expect(headlines[0]).toBe(programmeLine(lines, passed));
    expect(headlines[0]).toContain(`${ours.equipped} of ${ours.total}`);
    expect(lines.some((l) => l.startsWith("**Alaska's own count"))).toBe(false);
  });

  test("without a chart, our count is the headline", async () => {
    const lines = await stats(noChart);
    expect(programmeLine(lines, noChart)).toContain(HEADLINE);
    expect(lines.filter((l) => l.includes(HEADLINE))).toHaveLength(1);
  });
});
