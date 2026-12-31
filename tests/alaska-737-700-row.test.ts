// Alaska's charts to Dec 1, 2026 had no row for its 737-700s. The reader
// skipped a row it didn't know with a log line alone, so a chart that gained
// one would have left every total short while the pages went on saying that
// Alaska's chart leaves the type out. The row is now read, and a row for a
// type we can't place keeps the last good chart instead.

import type { Database } from "bun:sqlite";
import { afterAll, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { programmeHeadlineWithChart } from "../src/database/airline-count";
import { logResolvedAssignments } from "../src/database/assignment-log";
import { CHART_MAX_MONTHLY_GAIN } from "../src/database/chart-bounds";
import { getChartHistory, getFleetProgress, refreshFleetMeta } from "../src/database/database";
import { COUNTERS, metrics } from "../src/observability";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { createApp } from "../src/server/app";
import { makeSyntheticDb, mcpTool, readableText, req } from "./helpers";

const AS_HOST = SITES.alaska.canonicalHost;
const HUB_HOST = SITES.airline.canonicalHost;
afterAll(() => setSystemTime());

type Rows = Array<[type: string, connected: string, pending: string]>;
// Alaska's chart of Dec 1, 2026, beside the fleet list of that month.
const DEC: Rows = [
  ["Embraer 175", "93", "Update complete"],
  ["Boeing 737-800", "-", "59"],
  ["Boeing 737-8 MAX", "12", "8"],
  ["Boeing 737-900 ER", "-", "79"],
  ["Boeing 737-9 MAX", "24", "56"],
  ["Airbus A321-200neo", "18", "Update complete"],
  ["Airbus A330", "24", "Update complete"],
  ["Boeing 787 Dreamliner", "-", "6"],
];
const max9 = (connected: number): Rows =>
  DEC.map((r) => (r[0].includes("9 MAX") ? [r[0], `${connected}`, `${80 - connected}`] : r));
const JAN = max9(36);
const ROSTER: Array<[string, number, string, "AS" | "HA" | "UA", string]> = [
  ["Embraer E175LR", 93, "6", "AS", "horizon"],
  ["Boeing 737-800", 59, "5", "AS", "mainline"],
  ["Boeing 737 MAX 8", 20, "8", "AS", "mainline"],
  ["Boeing 737-990ER", 79, "4", "AS", "mainline"],
  ["Boeing 737 MAX 9", 80, "9", "AS", "mainline"],
  ["Boeing 737-790", 11, "7", "AS", "mainline"],
  ["Boeing 787-9 Dreamliner", 6, "1", "AS", "mainline"],
  ["Airbus A321-271N", 18, "2", "HA", "mainline"],
  ["Airbus A330-243", 24, "3", "HA", "mainline"],
  // For the page that sets Alaska beside United.
  ["Boeing 737-824", 12, "10", "UA", "mainline"],
];

const chartHtml = (rows: Rows, asOf: string) =>
  `<p>This chart was last updated on ${asOf}.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

const at = (iso: string) => setSystemTime(new Date(iso));
const nowSec = () => Math.floor(Date.now() / 1000);

/** The database on the day December's chart was read. */
async function december(): Promise<Database> {
  at("2026-12-02T12:00:00Z");
  const db = makeSyntheticDb();
  const seen = Date.parse("2026-06-01T12:00:00Z") / 1000;
  const q = db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
     VALUES (?, ?, 'fr24', ?, ?, ?, 'unknown', ?)`
  );
  for (const [type, n, prefix, airline, fleet] of ROSTER)
    for (let i = 0; i < n; i++)
      q.run(
        `N${prefix}${String(i).padStart(2, "0")}${airline}`,
        type,
        seen,
        nowSec(),
        fleet,
        airline
      );
  expect(await readChart(db, DEC, "December 1, 2026")).toMatchObject({ outcome: "success" });
  return db;
}

const readChart = (db: Database, rows: Rows, asOf: string) =>
  runAlaskaTrackerSync(db, async () => chartHtml(rows, asOf));

/** December's database after January's chart was read on Jan 6, 2027. */
async function january(rows: Rows) {
  const db = await december();
  at("2027-01-06T12:00:00Z");
  const result = await readChart(db, rows, "January 5, 2027");
  refreshFleetMeta(db, "AS");
  // AS710: three lookups, a 737-700 each time.
  for (const [i, days] of [9, 5, 2].entries()) {
    const dep = nowSec() - days * 86400;
    const leg = { origin: "SEA", destination: "LAX", departure_time: dep };
    logResolvedAssignments(
      db,
      ["AS"],
      "AS710",
      [{ tail_number: `N70${i}AS`, arrival_time: dep + 3 * 3600, ...leg }],
      nowSec()
    );
  }
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES ('AS710', 'SEA', 'LAX', 10800, ?, ?, 3)`
  ).run(nowSec() - 9 * 86400, nowSec() - 2 * 86400);
  return { db, result };
}

const lead = (db: Database) => {
  const c = programmeHeadlineWithChart(db, "AS")?.airlineCount;
  return c ? `${c.connected} of ${c.total}, ${c.asOf}` : null;
};

/** What each surface says, by name: Alaska's site, the hub, and assistants. */
async function surfaces(db: Database): Promise<Record<string, string>> {
  const app = createApp(db);
  const out: Record<string, string> = {};
  const pages: Array<[string, string]> = [
    [AS_HOST, "/"],
    [AS_HOST, "/fleet"],
    [AS_HOST, "/timeline"],
    [AS_HOST, "/llms.txt"],
    [AS_HOST, "/check-flight/AS710"],
    [HUB_HOST, "/"],
    [HUB_HOST, "/airlines"],
    [HUB_HOST, "/airlines/alaska"],
    [HUB_HOST, "/compare/alaska-vs-united"],
    [HUB_HOST, "/llms.txt"],
  ];
  const site = (host: string) => (host === AS_HOST ? "alaska" : "hub");
  for (const [host, path] of pages) {
    const r = await app.dispatch(req(path, host, { headers: { Accept: "text/html" } }));
    expect(r.status, path).toBe(200);
    out[`${site(host)} ${path}`] = readableText(
      (await r.text()).replace(/<style[\s\S]*?<\/style>/g, " ")
    )
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .replace(/ (?=['.,:])/g, "");
  }
  for (const host of [AS_HOST, HUB_HOST]) {
    for (const [tool, args] of [
      ["get_fleet_stats", {}],
      ["get_airline_starlink_status", { airline: "Alaska" }],
      ["check_flight", { flight_number: "AS710", date: "2027-01-26" }],
      ["predict_flight_starlink", { flight_number: "AS710" }],
    ] as Array<[string, Record<string, unknown>]>) {
      out[`${site(host)} ${tool}`] = (await mcpTool(app, host, tool, args)).text;
    }
  }
  return out;
}

const LEFT_OUT =
  /leaves that type out|leaves out (?:the|our)(?: \d+)?(?: of type)?(?: Boeing)? 737-700|no line for the 737-700/;
const WHERE_LEFT_OUT = [
  "alaska /",
  "alaska /llms.txt",
  "alaska /check-flight/AS710",
  "hub /airlines",
  "hub /airlines/alaska",
  "hub /compare/alaska-vs-united",
  "hub /llms.txt",
  "alaska get_fleet_stats",
  "hub get_fleet_stats",
  "alaska check_flight",
  "hub check_flight",
];

describe("a chart with a row for the 737-700", () => {
  test("without the row, the pages go on saying that the chart leaves the type out", async () => {
    const { db, result } = await january(JAN);
    expect(result).toMatchObject({ outcome: "success", rejected: null });
    expect(lead(db)).toBe("183 of 379, 2027-01-05");
    const said = await surfaces(db);
    for (const where of WHERE_LEFT_OUT) expect(said[where], where).toMatch(LEFT_OUT);
    // The answer on why the two counts differ, typed once for good before.
    expect(said["alaska /"]).toContain(
      "Alaska's list leaves out the 737-700s, which stay on our fleet list as not having Starlink. Our list can also differ"
    );
    expect(said["alaska /llms.txt"]).toContain(
      "no 737-800, 737-900 or 787 is connected yet. We know of no Alaska 737-700 with Starlink; Alaska's chart leaves that type out."
    );
    expect(said["alaska /timeline"]).not.toContain("737-700");
    db.close();
  });

  // [the row, the whole count, Alaska's own aircraft alone, tails settled]
  test.each<[string, string, number, number, number]>([
    ["-", "11", 0, 11, 0],
    ["2", "9", 2, 11, 0],
    ["11", "Update complete", 11, 11, 11],
  ])(
    "%s connected, %s pending: counted, and nothing says it is left out",
    async (connected, pending, n, total, settled) => {
      const { db, result } = await january([...JAN, ["Boeing 737-700", connected, pending]]);
      expect(result).toMatchObject({ outcome: "success", rejected: null, settled });
      expect(lead(db)).toBe(`${183 + n} of 390, 2027-01-05`);
      expect(getFleetProgress(db, "AS").find((r) => r.type_code === "73G")).toMatchObject({
        segment: "mainline_nb",
        total,
        starlink_complete: n,
      });

      const said = await surfaces(db);
      for (const [where, text] of Object.entries(said)) {
        expect(text, where).not.toMatch(LEFT_OUT);
        expect(text, where).not.toContain("We know of no Alaska 737-700");
        // December's total stands only where it is dated as December's.
        if (where !== "alaska /timeline")
          expect(text, where).not.toMatch(/\b379\b(?! aircraft equipped when)/);
      }
      for (const where of ["alaska /", "alaska /fleet", "alaska /timeline", "alaska /llms.txt"])
        expect(said[where], where).toMatch(new RegExp(`${183 + n} of (the )?390`));
      for (const where of ["hub /airlines", "hub /airlines/alaska", "hub get_fleet_stats"])
        expect(said[where], where).toContain(`${141 + n} of 348`);

      // The line on Alaska's rollout calls the type unconnected only at 0.
      for (const where of ["alaska /llms.txt", "hub /llms.txt", "hub get_fleet_stats"])
        expect(said[where], where).toContain(
          n === 0
            ? "no 737-700, 737-800, 737-900 or 787 is connected yet."
            : "no 737-800, 737-900 or 787 is connected yet."
        );
      // Alaska's own facts are led by this chart, not by December's typed one.
      for (const where of ["hub /airlines/alaska", "hub get_airline_starlink_status"]) {
        expect(said[where], where).toContain("On Alaska's January 5, 2027 tracker, ");
        expect(said[where], where).toContain(`Its rows add up to ${183 + n} of 390 aircraft.`);
      }
      // By type: the fleet page's row, and the timeline's.
      expect(said["alaska /fleet"]).toContain(`737-700 ${n} / ${total}`);
      expect(said["alaska /timeline"]).toContain(
        `737-700 not stated not stated not stated ${n} of ${total}`
      );
      if (n < total) {
        for (const where of ["alaska check_flight", "hub predict_flight_starlink"])
          expect(said[where], where).toContain(
            `counts ${n || "none"} of its 11 Boeing 737-700s as connected`
          );
      }
      db.close();
    }
  );

  test.each([
    "Boeing 737\u2011700",
    "Boeing 737\u2013700",
    "Boeing 737\u2212700",
    "Boeing 737&#8209;700",
    "Boeing 737&#x2011;700",
    "Boeing&nbsp;737&ndash;700",
  ])("%s is the same type, whatever its dash", async (label) => {
    const { db } = await january([...JAN, [label, "2", "9"]]);
    expect(lead(db)).toBe("185 of 390, 2027-01-05");
    db.close();
  });

  test("where Alaska counts more than we name, the type's row is Alaska's count, on home too", async () => {
    const { db } = await january([...JAN, ["Boeing 737-700", "2", "9"]]);
    const said = await surfaces(db);
    for (const where of ["alaska /", "alaska /fleet"])
      expect(said[where], where).toContain("737-700 2 / 11 · 18% per Alaska");
    expect(said["alaska /"]).not.toContain("None named by tail yet: 737-700");
    // It has no page of its own to agree with.
    expect(said["alaska /fleet"]).toContain(
      "The 737 MAX 9, 737 MAX 8 and 737-700 rows give Alaska's own counts (Jan 5, 2027). Alaska doesn't say"
    );
    db.close();
  });

  test("the whole type done at once, in a month of twice the fastest pace, is no jump", async () => {
    const db = await december();
    at("2027-01-06T12:00:00Z");
    const limit = Math.floor((CHART_MAX_MONTHLY_GAIN * 35) / 31);
    const rest = limit - 11;
    // 20 connected in the 36 days to Dec 1 is the fastest Alaska has gone.
    expect(rest).toBeGreaterThan((1.7 * 20 * 35) / 36);
    const rows: Rows = [...max9(24 + rest), ["Boeing 737-700", "11", "Update complete"]];
    expect((await readChart(db, rows, "January 5, 2027")).rejected).toBeNull();
    expect(lead(db)).toBe(`${171 + limit} of 390, 2027-01-05`);
    db.close();
  });
});

describe("a chart with a row for a type we can't place", () => {
  const MAX10: Rows[number] = ["Boeing 737-10 MAX", "1", "4"];

  test("keeps the last good chart, dated, and every page as it was", async () => {
    const db = await december();
    at("2027-01-06T12:00:00Z");
    refreshFleetMeta(db, "AS");
    const before = { rows: getFleetProgress(db, "AS"), said: await surfaces(db) };
    const result = await readChart(db, [...JAN, MAX10], "January 5, 2027");
    expect(result).toMatchObject({ outcome: "error", rejected: "type_unknown", settled: 0 });
    expect(getFleetProgress(db, "AS")).toEqual(before.rows);
    expect(lead(db)).toBe("171 of 379, 2026-12-01");
    expect(await surfaces(db)).toEqual(before.said);
    db.close();
  });

  test("is never stored half read, not even where no good chart is left to keep", async () => {
    const db = await december();
    db.run("DELETE FROM fleet_progress WHERE airline = 'AS'");
    at("2027-01-06T12:00:00Z");
    expect((await readChart(db, [...JAN, MAX10], "January 5, 2027")).rejected).toBe("type_unknown");
    expect(getFleetProgress(db, "AS")).toEqual([]);
    expect(getChartHistory(db, "AS").map((r) => r.chart_date)).not.toContain("2027-01-05");
    for (const [where, text] of Object.entries(await surfaces(db)))
      expect(text, where).not.toMatch(LEFT_OUT);
    db.close();
  });

  test.each<[string, Rows[number]]>([
    ["the word total in its name", ["Boeing 717 total", "-", "19"]],
    ["a total in brackets", ["Boeing 737-10 (5 total)", "1", "4"]],
  ])("the chart is refused too where the row has %s", async (_what, row) => {
    const { db, result } = await january([...JAN, row]);
    expect(result).toMatchObject({ outcome: "error", rejected: "type_unknown" });
    db.close();
  });
});

describe("a row without a count of its own", () => {
  test.each(["Boeing 717", "Boeing 737-700", "Boeing 787 Dreamliner"])(
    "%s, called complete with no number, is no such row: the last good chart stays",
    async (label) => {
      const rows: Rows = [...JAN.filter((r) => r[0] !== label), [label, "-", "Update complete"]];
      const { db, result } = await january(rows);
      expect(result.outcome).toBe("error");
      expect(lead(db)).toBe("171 of 379, 2026-12-01");
      db.close();
    }
  );

  test.each<[string, Rows[number]]>([
    ["a sum of the others", ["Total", "183", "196"]],
    ["a sum by another name", ["Grand total", "183", "196"]],
    ["a sum of a part", ["Subtotal", "141", "196"]],
    ["a sum that names a type", ["Total (excluding 737-700s)", "183", "196"]],
    ["a heading", ["Hawaiian Airlines", "", ""]],
    ["a heading that names a type with a row", ["Boeing 737-800", "", ""]],
    ["a footnote", ["* Includes aircraft awaiting certification.", "", ""]],
    ["a note that names a type without a row", ["Note: 737-700s aren't included.", "", ""]],
    ["the 737-700 without numbers", ["Boeing 737-700", "-", "-"]],
    ["a type that counts no aircraft", ["Boeing 717", "&mdash;", "&mdash;"]],
    ["a type at zero of zero", ["Boeing 717", "0", "0"]],
    ["an empty row", ["", "&nbsp;", ""]],
  ])("%s stops nothing and adds nothing", async (_what, row) => {
    for (const rows of [
      [...JAN, row],
      [row, ...JAN],
    ]) {
      const { db, result } = await january(rows);
      expect(result).toMatchObject({ outcome: "success", rejected: null });
      expect(lead(db)).toBe("183 of 379, 2027-01-05");
      db.close();
    }
  });

  test("a note across the table may name a type without a row", async () => {
    const db = await december();
    at("2027-01-06T12:00:00Z");
    const note = '<tr><td colspan="3">Boeing 737-700s are not included.</td></tr></tbody>';
    const html = chartHtml(JAN, "January 5, 2027").replace("</tbody>", note);
    expect(await runAlaskaTrackerSync(db, async () => html)).toMatchObject({ rejected: null });
    expect(lead(db)).toBe("183 of 379, 2027-01-05");
    db.close();
  });

  test.each(["", "-"])(
    "is no reason to lose a type that a chart has counted: with its cells at '%s' the last good chart stays",
    async (cell) => {
      for (const label of ["Boeing 787 Dreamliner", "* Boeing 787 Dreamliner"]) {
        const { db, result } = await january([...JAN.slice(0, -1), [label, cell, cell]]);
        expect(result).toMatchObject({ outcome: "error", rejected: "type_size" });
        expect(lead(db)).toBe("171 of 379, 2026-12-01");
        db.close();
      }
    }
  );

  test("the 737-700, once charted, is held to that too", async () => {
    const { db } = await january([...JAN, ["Boeing 737-700", "2", "9"]]);
    at("2027-02-06T12:00:00Z");
    const next = await readChart(db, [...JAN, ["Boeing 737-700", "-", "-"]], "February 5, 2027");
    expect(next).toMatchObject({ outcome: "error", rejected: "type_size" });
    expect(lead(db)).toBe("185 of 390, 2027-01-05");
    db.close();
  });
});

describe("a type with connected aircraft whose row is gone", () => {
  const G: Rows[number] = ["Boeing 737-700", "2", "9"];
  const without = (part: string) => [...JAN.filter((r) => !r[0].includes(part)), G];

  test.each([
    ["A321", "A321 (stored chart 18 of 18, fleet list 18)"],
    ["8 MAX", "B737-MAX8 (stored chart 12 of 20, fleet list 20)"],
  ])(
    "%s: the last good chart stays beside a 737-700 row, the type is named and the failed read counted",
    async (part, named) => {
      const db = await december();
      at("2027-01-06T12:00:00Z");
      const before = getFleetProgress(db, "AS");
      const counted: string[] = [];
      const said: string[] = [];
      const count = spyOn(metrics, "increment").mockImplementation((name, tags) => {
        counted.push(`${name} ${tags?.stage ?? tags?.status} ${tags?.reason ?? ""}`.trim());
      });
      const log = spyOn(console, "error").mockImplementation((...a) => {
        said.push(a.join(" "));
      });
      const result = await readChart(db, without(part), "January 5, 2027");
      count.mockRestore();
      log.mockRestore();
      expect(result).toMatchObject({ outcome: "error", rejected: "types_left_out", settled: 0 });
      expect(counted).toContain(`${COUNTERS.CHART_REJECTED} store types_left_out`);
      expect(counted).toContain(`${COUNTERS.SCRAPER_SYNC} error`);
      expect(said.join("\n")).toContain(`no row for ${named}; keeping the chart of 2026-12-01`);
      expect(getFleetProgress(db, "AS")).toEqual(before);
      expect(lead(db)).toBe("171 of 379, 2026-12-01");
      db.close();
    }
  );

  test("the 737-700, once connected, is held to that too", async () => {
    const { db } = await january([...JAN, G]);
    at("2027-02-06T12:00:00Z");
    const next = await readChart(db, JAN, "February 5, 2027");
    expect(next).toMatchObject({ outcome: "error", rejected: "types_left_out" });
    expect(lead(db)).toBe("185 of 390, 2027-01-05");
    db.close();
  });

  test("a type with none connected may still leave the chart", async () => {
    const { db, result } = await january(without("787"));
    expect(result).toMatchObject({ outcome: "success", rejected: null });
    expect(lead(db)).toBe("185 of 384, 2027-01-05");
    db.close();
  });

  // Three aircraft are what a row's size may be off by.
  test.each<[number, string | null, string]>([
    [4, "types_left_out", "185 of 385, 2027-01-05"],
    [3, null, "183 of 379, 2027-02-05"],
  ])(
    "a type leaving our fleet list, down to %i aircraft there: rejected %p",
    async (left, rejected, leads) => {
      const { db } = await january([...JAN, G]);
      // A kept chart of six, near enough to what is left of the eleven.
      db.run("UPDATE fleet_progress SET total = 6 WHERE airline = 'AS' AND type_code = '73G'");
      db.query(
        "DELETE FROM united_fleet WHERE airline = 'AS' AND tail_number LIKE 'N7%' AND tail_number >= ?"
      ).run(`N70${left}`);
      at("2027-02-06T12:00:00Z");
      const next = await readChart(db, JAN, "February 5, 2027");
      expect(next).toMatchObject({ rejected });
      expect(lead(db)).toBe(leads);
      db.close();
    }
  );

  test("once the kept chart is too old to show, a chart without the row is taken", async () => {
    const db = await december();
    at("2027-03-03T12:00:00Z");
    const refused = await readChart(db, without("A321"), "March 2, 2027");
    expect(refused.rejected).toBe("types_left_out");
    at("2027-03-04T12:00:00Z");
    const taken = await readChart(db, without("A321"), "March 2, 2027");
    expect(taken).toMatchObject({ outcome: "success", rejected: null });
    expect(lead(db)).toBe("167 of 372, 2027-03-02");
    db.close();
  });
});

describe("two rows that count one type", () => {
  test.each<[string, Rows]>([
    [
      "the E175 by operator",
      [
        ["Embraer 175 (Horizon Air)", "48", "Update complete"],
        ["Embraer 175 (SkyWest)", "45", "Update complete"],
        ...JAN.slice(1),
      ],
    ],
    ["a second 787", [...JAN, ["Boeing 787-10", "-", "1"]]],
    ["a row given twice", [...JAN, JAN[2]]],
  ])("%s: the last good chart stays, and the failed read is counted", async (_what, rows) => {
    const db = await december();
    at("2027-01-06T12:00:00Z");
    const before = getFleetProgress(db, "AS");
    const counted: string[] = [];
    const spy = spyOn(metrics, "increment").mockImplementation((name, tags) => {
      counted.push(`${name} ${tags?.stage ?? tags?.status} ${tags?.reason ?? ""}`.trim());
    });
    const result = await readChart(db, rows, "January 5, 2027");
    spy.mockRestore();
    expect(result).toMatchObject({ outcome: "error", rejected: "type_twice", settled: 0 });
    expect(counted).toContain(`${COUNTERS.CHART_REJECTED} parse type_twice`);
    expect(counted).toContain(`${COUNTERS.SCRAPER_SYNC} error`);
    expect(getFleetProgress(db, "AS")).toEqual(before);
    expect(lead(db)).toBe("171 of 379, 2026-12-01");
    db.close();
  });
});
