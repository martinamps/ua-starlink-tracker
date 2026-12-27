// Alaska's home opens with which planes have Starlink: under the two counts
// alone, three fresh readers of three took a 737-900 for nearly even odds.
// "Every" is said only of a type whole on Alaska's chart and on our fleet
// list, "most 737s don't yet" only from the chart's own 737 rows, and "none
// yet, by Alaska's count" only of a type with a line at 0. Where any of that
// fails the counts open the page as before. The fixture is the shape of
// Alaska's chart of Dec 1, 2026, at its real totals.

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import { TypeShareList } from "../src/components/fleet/type-bars";
import { longSourceDate } from "../src/components/ui/format";
import { programmeHeadlineWithChart } from "../src/database/airline-count";
import { CHART_MAX_HEADLINE_AGE_DAYS, utcDay } from "../src/database/chart-bounds";
import { refreshFleetMeta } from "../src/database/database";
import { unixNow } from "../src/database/sql/windows";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { createApp } from "../src/server/app";
import type { FleetFamily } from "../src/types";
import { bodyOf, makeSyntheticDb } from "./helpers";

const HOST = SITES.alaska.canonicalHost;
const day = (offset: number) => utcDay(Date.now() + offset * 86400_000);
const CHART_DAY = day(-26);

type Row = { row: string; connected: number; total: number };
const CHART: Record<string, Row> = {
  E175: { row: "Embraer 175", connected: 93, total: 93 },
  A330: { row: "Airbus A330", connected: 24, total: 24 },
  A321: { row: "Airbus A321-200neo", connected: 18, total: 18 },
  "B737-MAX8": { row: "Boeing 737-8 MAX", connected: 12, total: 20 },
  "B737-MAX9": { row: "Boeing 737-9 MAX", connected: 24, total: 80 },
  "B737-800": { row: "Boeing 737-800", connected: 0, total: 59 },
  "B737-900": { row: "Boeing 737-900 ER", connected: 0, total: 79 },
  B787: { row: "Boeing 787-9", connected: 0, total: 6 },
};
const MONTH_NAMES = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
const chartHtml = (chart: Record<string, Row>) => {
  const [y, m, d] = CHART_DAY.split("-").map(Number);
  const rows = Object.values(chart).map((r) => [
    r.row,
    r.connected > 0 ? String(r.connected) : "-",
    r.connected === r.total ? "Update complete" : String(r.total - r.connected),
  ]);
  return `<p>This chart was last updated on ${MONTH_NAMES[m - 1]} ${d}, ${y}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
};
const NAMES: Record<string, string> = {
  "B737-800": "737-800",
  "B737-900": "737-900",
  B787: "787",
};
const NAMED_MAX8 = 12;

const opened: Database[] = [];
afterEach(() => {
  for (const d of opened.splice(0)) d.close();
});

function addPlanes(
  d: Database,
  airline: "AS" | "HA",
  type: string,
  n: number,
  prefix: string,
  opts: { fleet?: string; starlink?: boolean; seenDaysAgo?: number } = {}
): void {
  const seen = unixNow() - (opts.seenDaysAgo ?? 200) * 86400;
  const on = opts.starlink ?? false;
  for (let i = 0; i < n; i++) {
    const tail = `N${prefix}${String(i).padStart(2, "0")}${airline}`;
    d.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, verified_wifi, airline)
       VALUES (?, ?, 'fr24', ?, ?, ?, ?, ?, ?)`
    ).run(
      tail,
      type,
      seen,
      unixNow(),
      opts.fleet ?? "mainline",
      on ? "confirmed" : "unknown",
      on ? "Starlink" : null,
      airline
    );
    if (on) {
      d.query(
        `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
         VALUES (?, 'Starlink', ?, ?, ?, 'mainline', 'Starlink', ?)`
      ).run(
        type,
        day(-90),
        tail,
        airline === "AS" ? "Alaska Airlines" : "Hawaiian Airlines",
        airline
      );
    }
  }
}

/** The fleet as it is, the chart as given: null stores none. */
async function build(
  chart: Record<string, Row> | null,
  opts: { asOf?: string; e175s?: number; darkA330s?: number } = {}
): Promise<Database> {
  const d = makeSyntheticDb();
  opened.push(d);
  addPlanes(d, "AS", "Embraer E175LR", opts.e175s ?? 93, "6", { fleet: "horizon" });
  addPlanes(d, "AS", "Boeing 737 MAX 8", NAMED_MAX8, "8", { starlink: true });
  addPlanes(d, "AS", "Boeing 737 MAX 8", 8, "81");
  addPlanes(d, "AS", "Boeing 737 MAX 9", 80, "9");
  addPlanes(d, "AS", "Boeing 737-800", 59, "5");
  addPlanes(d, "AS", "Boeing 737-990ER", 79, "4");
  addPlanes(d, "AS", "Boeing 737-700", 11, "7");
  addPlanes(d, "AS", "Boeing 787-9", 6, "1");
  addPlanes(d, "HA", "Airbus A321-271N", 18, "2", { starlink: true });
  addPlanes(d, "HA", "Airbus A330-243", 24 - (opts.darkA330s ?? 0), "3", { starlink: true });
  addPlanes(d, "HA", "Airbus A330-243", opts.darkA330s ?? 0, "38");
  // Read, and without it: an unread one is counted by its type.
  d.run(
    "UPDATE united_fleet SET starlink_status = 'negative', verified_wifi = 'None' WHERE tail_number LIKE 'N38%HA'"
  );
  if (chart) await runAlaskaTrackerSync(d, async () => chartHtml(chart));
  if (opts.asOf) {
    d.query("UPDATE fleet_progress SET sheet_updated = ? WHERE airline = 'AS'").run(opts.asOf);
  }
  refreshFleetMeta(d, "AS");
  refreshFleetMeta(d, "HA");
  return d;
}

const text = (html: string) =>
  html
    .replace(/<!-- -->/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

async function home(d: Database) {
  const app = createApp(d);
  const { status, text: html } = await bodyOf(app, "/", HOST);
  expect(status).toBe(200);
  const shares = html.slice(html.indexOf('id="home-type-shares"'));
  return {
    all: text(html.replace(/<script[\s\S]*?<\/script>/g, " ")),
    opening: text(html.match(/<\/h1>\s*<p[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? ""),
    dark: text(shares.match(/<\/ul>\s*<p[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? ""),
    llms: (await bodyOf(app, "/llms.txt", HOST)).text,
  };
}

const chartWith = (change: Record<string, Partial<Row> | null>) => {
  const out: Record<string, Row> = {};
  for (const [f, r] of Object.entries(CHART)) {
    const c = change[f];
    if (c !== null) out[f] = { ...r, ...c };
  }
  return out;
};

const BY_TYPE = `As of ${longSourceDate(CHART_DAY)}, every regional E175 and every Hawaiian A330 and A321neo has Starlink, by Alaska's count. Most 737s don't yet.`;
const COUNTS = /^As of .+, (Alaska's own count is|we count) \d+ of (the )?\d+ /;
const REPLACING = "Alaska Airlines is replacing its paid Intelsat Wi-Fi with Starlink.";

describe("Alaska's opening, by aircraft type", () => {
  test("says which planes have it where the chart and our list both bear it out", async () => {
    const h = await home(await build(CHART));
    expect(h.opening).toBe(BY_TYPE);
    // Said once: the header's other line keeps only its first sentence.
    expect(h.all).toContain(REPLACING);
    expect(h.all.split("very regional E175").length).toBe(2);
    expect(h.all).not.toContain("most mainline jets don't");
  });

  test("llms.txt repeats it, and keeps the counts on a line of their own", async () => {
    const { llms } = await home(await build(CHART));
    expect(llms).toContain(`- [Homepage](https://${HOST}/): ${BY_TYPE}\n`);
    const counts = llms.match(/^- \[Homepage counts\]\([^)]*\): (.*)$/m)?.[1] ?? "";
    expect(counts).toMatch(/Alaska's own count is 171 of 379 /);
    expect(counts).toMatch(/we count \d+ of the \d+ on our fleet list/);
  });

  // Each of these made a drawn sentence false. The counts then open the page,
  // and llms.txt has no second line to give them on.
  const FALLS_BACK: Array<[string, () => Promise<Database>]> = [
    ["no chart is on file", () => build(null)],
    [
      "the chart is too old to stand on",
      () => build(CHART, { asOf: day(-(CHART_MAX_HEADLINE_AGE_DAYS + 1)) }),
    ],
    [
      "a new E175 is on our list and nobody has read it",
      async () => {
        const d = await build(CHART);
        addPlanes(d, "AS", "Embraer E175LR", 1, "69", { fleet: "horizon", seenDaysAgo: 1 });
        refreshFleetMeta(d, "AS");
        return d;
      },
    ],
    [
      "the chart lists an E175 as pending that our list lacks",
      () => build(chartWith({ E175: { connected: 93, total: 94 } })),
    ],
    [
      "the chart lists a Hawaiian A330 as pending",
      () => build(chartWith({ A330: { connected: 23, total: 24 } })),
    ],
    ["a Hawaiian A330 on our list has no Starlink", () => build(CHART, { darkA330s: 1 })],
    ["the chart has no line for the regional jets", () => build(chartWith({ E175: null }))],
    [
      "two in five of the chart's 737s have it",
      () => build(chartWith({ "B737-900": { connected: 60 } })),
    ],
  ];
  for (const [when, make] of FALLS_BACK) {
    test(`opens with the counts where ${when}`, async () => {
      const h = await home(await make());
      expect(h.opening).toMatch(COUNTS);
      expect(h.opening).not.toContain("every ");
      expect(h.opening).not.toContain("Most 737s");
      expect(h.llms).toContain(`- [Homepage](https://${HOST}/): ${h.opening}\n`);
      expect(h.llms).not.toContain("[Homepage counts]");
      // The header's second sentence is back, in its own words.
      expect(h.all).toMatch(/with Starlink\. [A-Z][^.]*mainline jets/);
    });
  }

  test("the header calls no E175 done while either list has one left", async () => {
    // Our list settled all 93 from the chart before; the next chart adds one.
    const later = await build(CHART);
    later.run("UPDATE fleet_progress SET total = 94 WHERE type_code = 'E175'");
    const pending = await home(later);
    expect(pending.opening).toMatch(COUNTS);
    const unread = await build(CHART);
    addPlanes(unread, "AS", "Embraer E175LR", 1, "69", { fleet: "horizon", seenDaysAgo: 1 });
    refreshFleetMeta(unread, "AS");
    for (const h of [pending, await home(unread)]) {
      expect(h.all).not.toMatch(/\bevery regional E175\b/i);
      expect(h.all).toMatch(/Every Hawaiian A321neo and A330 has it/);
    }
    // The answers further down count the same jets.
    expect(pending.all).toContain("No. 93 of 94 regional E175s have it");
    expect(pending.all).toContain("All 93 regional E175s on our list");
    expect((await home(await build(CHART))).all).toContain("No. All regional E175s have it");
  });

  test("a tail we name counts too, where the chart is behind it", async () => {
    // The chart's 737s alone are under two in five; with ours they are not.
    const almost = chartWith({ "B737-900": { connected: 58 } });
    expect((await home(await build(almost))).opening).toBe(BY_TYPE);
    const d = await build(almost);
    addPlanes(d, "AS", "Boeing 737 MAX 8", 3, "82", { starlink: true });
    refreshFleetMeta(d, "AS");
    const max8 = programmeHeadlineWithChart(d, "AS")?.chartTypes?.types.find(
      (t) => t.family === "B737-MAX8"
    );
    expect(max8?.ours.equipped).toBeGreaterThan(max8?.connected ?? 0);
    expect((await home(d)).opening).toMatch(COUNTS);
  });
});

describe("the types with no Starlink, on Alaska's home", () => {
  /** "A, B" after a label, or none where the line lacks it. */
  const namesAfter = (line: string, label: string) => {
    const at = line.indexOf(label);
    if (at < 0) return [];
    return line
      .slice(at + label.length)
      .split(/\.(?: |$)/)[0]
      .trim()
      .split(", ")
      .sort();
  };

  test("'none yet, by Alaska's count' names exactly the chart's lines at 0", async () => {
    const { dark } = await home(await build(CHART));
    const zero = Object.keys(CHART).filter((f) => CHART[f].connected === 0);
    expect(namesAfter(dark, "None yet, by Alaska's count:")).toEqual(
      zero.map((f) => NAMES[f]).sort()
    );
    expect(namesAfter(dark, "Alaska's count leaves out the")).toEqual(["737-700"]);
    expect(dark).toEndWith(".");
  });

  test("a type the chart drops moves from one part to the other", async () => {
    const { dark } = await home(await build(chartWith({ B787: null })));
    expect(namesAfter(dark, "None yet, by Alaska's count:")).toEqual(["737-800", "737-900"]);
    expect(namesAfter(dark, "Alaska's count leaves out the")).toEqual(["737-700", "787"]);
  });

  test("a type the chart counts one of is never 'none yet'", async () => {
    const { dark, all } = await home(await build(chartWith({ "B737-800": { connected: 1 } })));
    expect(namesAfter(dark, "None yet, by Alaska's count:")).toEqual(["737-900", "787"]);
    expect(all).toContain("737-800");
  });

  test("without a chart, or with one refused, it claims only what we can name", async () => {
    for (const d of [
      await build(null),
      await build(CHART, { asOf: day(-(CHART_MAX_HEADLINE_AGE_DAYS + 1)) }),
    ]) {
      const { dark } = await home(d);
      expect(namesAfter(dark, "None named by tail yet:")).toContain("737-900");
      expect(dark).not.toContain("Alaska's count");
      expect(dark).not.toContain("None yet");
    }
  });

  test("a type the chart counts some of keeps the by-tail label where no row shows its count", () => {
    const type = (family: string, starlink: number) =>
      ({ family, total: 5, starlink, tails: [] }) as unknown as FleetFamily;
    const html = renderToString(
      createElement(TypeShareList, {
        families: [type("E175", 5), type("B737-900", 0), type("B737-MAX9", 0)],
        typeLinks: new Map(),
        notYetLabel: "None named by tail yet",
        chart: {
          owner: "Alaska",
          connected: new Map([
            ["B737-900", 0],
            ["B737-MAX9", 2],
          ]),
        },
      })
    );
    expect(text(html)).toContain(
      "None yet, by Alaska's count: 737-900. None named by tail yet: 737 MAX 9."
    );
  });
});
