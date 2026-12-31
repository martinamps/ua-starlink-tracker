// Alaska's route boards price a mainline flight by the type it flies, from
// Alaska's own chart: a 737-9 MAX leg at the chart's 737-9 MAX share, a
// 737-800 leg at none, not one blended mainline share for every 737. The
// flight answer a row links to prices the number by the same rule.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { formatFactDate } from "../src/airlines/rollout-facts";
import { resolveFlightVerdict, verdictSummary } from "../src/api/check-flight-core";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { oddsBasis } from "../src/components/route-flights-copy";
import { departureLocalDate } from "../src/database/assignment-log";
import { utcDay } from "../src/database/chart-bounds";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { carrierPrediction, isBandShare } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { jsonOf, makeSyntheticDb, mcpTool, readableText, req } from "./helpers";

const AS_HOST = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
// Held from here to the end: the rows are seeded on this day, and a file that
// ran across midnight UTC asked for them on the next one.
const now = unixNow();
const day = (offset: number) => utcDay((now + offset * DAY_SEC) * 1000);
const MONTH_NAMES = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
const newsroom = (iso: string) =>
  `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}, ${iso.slice(0, 4)}`;

// Shaped like Alaska's chart of Dec 1, 2026, at a small scale.
const CHART: Array<[string, string, string]> = [
  ["Embraer 175", "3", "Update complete"],
  ["Boeing 737-800", "-", "2"],
  ["Boeing 737-8 MAX", "2", "2"],
  ["Boeing 737-900 ER", "-", "3"],
  ["Boeing 737-9 MAX", "2", "3"],
];

const chartHtml = () =>
  `<p>This chart was last updated on ${newsroom(day(-2))}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${CHART.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
const at = (offsetDays: number, hourZ = 17) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;

let db: Database;
let noChart: Database;

function seedRoster(d: Database, type: string, n: number, prefix: string, fleet: string): void {
  const q = d.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
     VALUES (?, ?, 'fr24', ?, ?, ?, 'unknown', 'AS')`
  );
  for (let i = 0; i < n; i++) q.run(`N${prefix}${i}AS`, type, now, now, fleet);
}

function name(d: Database, tail: string, type: string): void {
  d.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES (?, 'Starlink', ?, ?, 'Alaska Airlines', 'mainline', NULL, 'AS')`
  ).run(type, day(-60), tail);
}

function log(d: Database, fn: string, tail: string, dep: number, pair: [string, string]) {
  d.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('AS', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  ).run(
    fn,
    departureLocalDate(pair[0], dep),
    pair[0],
    pair[1],
    tail,
    dep,
    dep + 3 * 3600,
    now,
    now
  );
}

function seed(d: Database): void {
  seedRoster(d, "Embraer E175LR", 3, "60", "horizon");
  seedRoster(d, "Boeing 737-800", 2, "50", "mainline");
  seedRoster(d, "Boeing 737 MAX 8", 4, "80", "mainline");
  seedRoster(d, "Boeing 737-990ER", 3, "40", "mainline");
  seedRoster(d, "Boeing 737 MAX 9", 5, "90", "mainline");
  // The chart's two MAX 8s, named by tail; no MAX 9 named.
  name(d, "N800AS", "Boeing 737 MAX 8");
  name(d, "N801AS", "Boeing 737 MAX 8");
  const sea: [string, string] = ["SEA", "LAX"];
  for (const off of [-3, -2, -1]) {
    log(d, "AS100", `N90${-off}AS`, at(off), sea); // 737-9 MAX
    log(d, "AS200", `N50${-off % 2}AS`, at(off, 18), sea); // 737-800
    log(d, "AS300", `N80${-off}AS`, at(off, 19), sea); // 737-8 MAX, N801AS named
    log(d, "AS2100", `N60${-off}AS`, at(off, 15), sea); // E175
  }
  // AS100 flies its other leg on a 737-800: across the number's departures
  // the types mix, so the flight's own answer falls back to the mainline blend.
  for (const off of [-3, -2]) log(d, "AS100", `N50${-off % 2}AS`, at(off, 23), ["LAX", "SEA"]);
  // Two days on a MAX 9, one on a -900ER.
  log(d, "AS400", "N901AS", at(-3, 20), sea);
  log(d, "AS400", "N902AS", at(-2, 20), sea);
  log(d, "AS400", "N401AS", at(-1, 20), sea);
  // A single day, still ahead: nothing held to date, so the band's own share.
  log(d, "AS500", "N903AS", at(4, 21), sea);
  // A single day flown, on none of ours: the band among the aircraft we
  // don't name, as the rest of a number ours have flown reads.
  log(d, "AS510", "N904AS", at(-1, 21), sea);
  // Two MAX 9 days on the pair, and tomorrow logged on another pair on a -800.
  log(d, "AS600", "N904AS", at(-3, 22), sea);
  log(d, "AS600", "N903AS", at(-2, 22), sea);
  log(d, "AS600", "N500AS", at(1, 22), ["SEA", "SFO"]);
  // One day on this pair and one on the way back, both on unnamed MAX 8s: two
  // typed departures for the number, one for the leg.
  log(d, "AS700", "N802AS", at(-2, 16), sea);
  log(d, "AS700", "N803AS", at(-1, 16), ["LAX", "SEA"]);
  // The route page serves only pairs the route cache knows.
  d.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES ('AS100', 'SEA', 'LAX', 10800, ?, ?, 3)`
  ).run(at(-3), at(-1));
  for (const [fn, o, dst] of [
    ["AS500", "SEA", "LAX"],
    ["AS510", "SEA", "LAX"],
    ["AS700", "SEA", "LAX"],
    ["AS700", "LAX", "SEA"],
  ]) {
    d.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, 10800, ?, ?, 1)`
    ).run(fn, o, dst, at(-2), at(-1));
  }
}

beforeAll(async () => {
  setSystemTime(new Date(now * 1000));
  db = makeSyntheticDb();
  seed(db);
  await runAlaskaTrackerSync(db, async () => chartHtml());
  noChart = makeSyntheticDb();
  seed(noChart);
});

afterAll(() => {
  db.close();
  noChart.close();
  setSystemTime();
});

const board = (d: Database) =>
  buildRouteFlightBoard(AIRLINES.AS, createReaderFactory(d)("AS"), "SEA", "LAX", { nowSec: now });
const row = (b: ReturnType<typeof board>, fn: string) => {
  const r = b.flights.find((f) => f.flight_number === fn);
  if (!r) throw new Error(`${fn} missing from the board`);
  return r;
};

describe("Alaska route board: odds by aircraft type from Alaska's chart", () => {
  test("without the chart, every mainline type reads one blended share", () => {
    const b = board(noChart);
    const ps = ["AS100", "AS200", "AS300"].map((fn) => row(b, fn).probability);
    expect(new Set(ps).size).toBe(1);
  });

  test("a 737-9 MAX leg reads the chart's 737-9 MAX share", () => {
    const r = row(board(db), "AS100");
    expect(r.probability).toBeCloseTo(2 / 5, 6);
    expect(r.basis).toBe("aircraft_type");
    expect(r.enough_history).toBe(true);
    expect(r.odds_label).toBe("~40%");
    expect(r.aircraft_types).toEqual(["737 MAX 9"]);
    expect(r.summary).toBe("~40% Starlink odds from its flights and Alaska's chart.");
  });

  test("a 737-800 leg reads none, as the chart counts none connected", () => {
    const r = row(board(db), "AS200");
    expect(r.probability).toBe(0);
    expect(r.odds_label).toBe("None");
    // Not "None Starlink odds by aircraft type.", which read as a typo.
    expect(r.summary).toBe("No Starlink from its flights and Alaska's chart.");
  });

  test("a 737-8 MAX leg reads a named tail's departure, and none for the MAX 8s we don't name", () => {
    // N801AS, which we name, flew one of its departures: a floor. The other
    // two MAX 8s are ones we don't name, and Alaska's 2 connected are ours.
    const p = row(board(db), "AS300").probability ?? 0;
    expect(p).toBeGreaterThan(0);
    expect(p).toBeLessThan(2 / 4);
  });

  test("a leg of two types weighs each day's type", () => {
    expect(row(board(db), "AS400").probability).toBeCloseTo((2 / 5 + 2 / 5 + 0) / 3, 6);
  });

  test("one typed day, a fixed band and the order of the rows", () => {
    const withChart = board(db);
    const without = board(noChart);
    // One day leaves the mainline share: by Alaska's chart where there is one
    // (4 connected of the 14 aircraft it counts), else the tails we name.
    expect(row(withChart, "AS500").probability).toBeCloseTo(4 / 14, 6);
    expect(row(without, "AS500").probability).toBeCloseTo(2 / 14, 6);
    // Alaska's 4 connected less our 2 MAX 8s, of the 12 aircraft we don't name.
    expect(row(withChart, "AS510").probability).toBeCloseTo(2 / 12, 6);
    // Every E175 has Starlink: the band's own answer stands.
    expect(row(withChart, "AS2100").probability).toBe(1);
    expect(row(withChart, "AS2100").odds_label).toBe(row(without, "AS2100").odds_label);
    const order = withChart.flights.map((f) => f.flight_number);
    expect(order.indexOf("AS100")).toBeLessThan(order.indexOf("AS300"));
    expect(order.indexOf("AS300")).toBeLessThan(order.indexOf("AS200"));
  });

  test("the note names the chart, its date and the departures seen; without a chart, the type alone", () => {
    expect(board(db).note).toMatch(
      /^Odds come from aircraft type and the flights' own recent departures; by type, from Alaska's own chart \([A-Z][a-z]+ \d{1,2}, \d{4}\)\. Planes can be swapped before departure\.$/
    );
    expect(board(noChart).note).toBe(
      "Odds come from aircraft type. Planes can be swapped before departure."
    );
  });

  test("the route page shows the per-type odds and the chart's note", async () => {
    const res = await createApp(db).dispatch(
      req("/route-planner/SEA/LAX", AS_HOST, { headers: { Accept: "text/html" } })
    );
    expect(res.status).toBe(200);
    const text = readableText(await res.text());
    expect(text).toContain("~40%");
    expect(text).toContain("~20%");
    expect(text).toContain("None");
    expect(text).toContain("from Alaska's own chart (");
  });

  test("GET /api/route-flights on Alaska's site serves the same odds", async () => {
    const body = await jsonOf(
      createApp(db),
      "/api/route-flights?origin=SEA&destination=LAX",
      AS_HOST
    );
    const odds = (fn: string) =>
      body.flights.find((f: { flight_number: string }) => f.flight_number === fn)?.probability;
    expect(odds("AS100")).toBeCloseTo(0.4, 6);
    expect(odds("AS200")).toBe(0);
  });
});

// A board row links to its flight's page; the two print one figure.
describe("Alaska flight answers match the route board's odds", () => {
  const DATE = day(1);
  const legOf = (page: string) => {
    const q = new URL(page, "https://x").searchParams;
    const origin = q.get("origin");
    const destination = q.get("destination");
    return origin && destination ? { origin, destination } : undefined;
  };
  const flightOdds = async (fn: string, page: string) => {
    const v = await resolveFlightVerdict(AIRLINES.AS, createReaderFactory(db)("AS"), fn, DATE, {
      lookupTail: null,
      leg: legOf(page),
    });
    return verdictSummary(v).probability;
  };

  test("every chart-priced row's flight answer gives the row's odds", async () => {
    const b = board(db);
    for (const fn of ["AS100", "AS200", "AS300", "AS400", "AS600"]) {
      const r = row(b, fn);
      expect(await flightOdds(fn, r.page)).toBeCloseTo(r.probability ?? -1, 6);
    }
  });

  test("a number that flies another pair links to its leg, priced from that leg's days", async () => {
    const r = row(board(db), "AS100");
    expect(legOf(r.page)).toEqual({ origin: "SEA", destination: "LAX" });
    expect(await flightOdds("AS100", r.page)).toBeCloseTo(2 / 5, 6);
    // Across both legs the number mixes its MAX 9 and -800 days.
    expect(await flightOdds("AS100", "/check-flight/AS100")).toBeCloseTo((3 * (2 / 5)) / 5, 6);
    expect(legOf(row(board(db), "AS200").page)).toBeUndefined();
  });

  test("a pair logged only ahead still scopes the link", async () => {
    const r = row(board(db), "AS600");
    expect(r.probability).toBeCloseTo(2 / 5, 6);
    expect(legOf(r.page)).toEqual({ origin: "SEA", destination: "LAX" });
    expect(await flightOdds("AS600", r.page)).toBeCloseTo(2 / 5, 6);
  });

  test("a number on two types keeps its capitals mid-sentence in every answer", async () => {
    // No live lookup: the answer comes from the log alone.
    setAssignmentFetcher(async () => []);
    try {
      const app = createApp(db);
      const lead = "AS100 is on more than one aircraft type across the 5 departures";
      const any = await jsonOf(app, `/api/check-any-flight?flight_number=AS100&date=${DATE}`, HUB);
      const own = await jsonOf(app, `/api/check-flight?flight_number=AS100&date=${DATE}`, AS_HOST);
      const tool = await mcpTool(app, AS_HOST, "check_flight", {
        flight_number: "AS100",
        date: DATE,
      });
      expect(any.reason).toContain(`: ${lead}`);
      for (const text of [any.reason, JSON.stringify(own), tool.text]) {
        expect(text).toContain(lead);
        expect(text).not.toMatch(/\baS100\b/);
      }
    } finally {
      setAssignmentFetcher(null);
    }
  });

  test("one typed day and fixed bands answer as the board does", async () => {
    const b = board(db);
    for (const fn of ["AS500", "AS2100"]) {
      expect(await flightOdds(fn, row(b, fn).page)).toBe(row(b, fn).probability);
    }
  });

  test("without the chart, the flight answer keeps the mainline blend", async () => {
    const reader = createReaderFactory(noChart)("AS");
    const v = await resolveFlightVerdict(AIRLINES.AS, reader, "AS300", DATE, { lookupTail: null });
    expect(verdictSummary(v).probability).toBe(row(board(noChart), "AS300").probability);
  });

  test("the undated flight page a row links to prints the row's odds", async () => {
    const r = row(board(db), "AS100");
    const res = await createApp(db).dispatch(
      req(r.page, AS_HOST, { headers: { Accept: "text/html" } })
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("The chance of Starlink on AS100 is about 40%.");
    expect(html).not.toMatch(/of the aircraft that fly it/i);
    const text = readableText(html);
    expect(text).toContain(
      `The 737 MAX 9 is on all 3 departures since ${formatFactDate(day(-3))} whose aircraft type we know.`
    );
    expect(text).toContain("counts 2 of its 5 Boeing 737 MAX 9s as connected");
  });
});

// The mainline share a number with too few typed departures falls back to is
// Alaska's own count, said as Alaska's, not the tails we happen to name: in
// Dec 2026 we named 12 MAX 8s while Alaska counted 36 737s connected.
describe("Alaska's mainline share comes from Alaska's own chart", () => {
  const DATE = day(1);
  const page = async (d: Database, path: string) => {
    const res = await createApp(d).dispatch(
      req(path, AS_HOST, { headers: { Accept: "text/html" } })
    );
    expect(res.status).toBe(200);
    return readableText(await res.text());
  };

  test("the band share counts the chart's connected aircraft over its total", () => {
    const reader = createReaderFactory(db)("AS");
    const answer = carrierPrediction(AIRLINES.AS, reader, "AS500");
    expect(answer.kind).toBe("penetration");
    if (answer.kind !== "penetration" || answer.pen.synthetic) throw new Error("no share");
    expect(answer.pen.equipped).toBe(4);
    expect(answer.pen.total).toBe(14);
    expect(answer.pen.chart?.asOf).toBe(day(-2));
    expect(isBandShare(answer)).toBe(true);
  });

  test("without a chart the band share is the tails we name, with no source", () => {
    const answer = carrierPrediction(AIRLINES.AS, createReaderFactory(noChart)("AS"), "AS500");
    if (answer.kind !== "penetration" || answer.pen.synthetic) throw new Error("no share");
    expect(answer.pen.pct).toBeCloseTo(2 / 14, 6);
    expect(answer.pen.chart).toBeUndefined();
    expect(isBandShare(answer)).toBe(true);
  });

  test("an answer from the aircraft is no band share", () => {
    const answer = carrierPrediction(AIRLINES.AS, createReaderFactory(db)("AS"), "AS300");
    expect(answer.kind).toBe("penetration");
    expect(isBandShare(answer)).toBe(false);
  });

  test("the flight page says whose count its share is, with the chart's date", async () => {
    const text = await page(db, "/check-flight/AS500");
    expect(text).toMatch(
      /About 28% of the mainline 737\/787 aircraft that fly AS500 have Starlink, per Alaska's own chart \([A-Z][a-z]+\.? \d{1,2}, \d{4}\)\./
    );
    const plain = await page(noChart, "/check-flight/AS500");
    expect(plain).toContain(
      "About 14% of the mainline 737/787 aircraft that fly AS500 have Starlink."
    );
    expect(plain).not.toContain("per Alaska's own chart");
  });

  test("the APIs give the page's share; the MCP answer names the chart", async () => {
    setAssignmentFetcher(async () => []);
    try {
      const app = createApp(db);
      const any = await jsonOf(app, `/api/check-any-flight?flight_number=AS500&date=${DATE}`, HUB);
      expect(any.probability).toBeCloseTo(4 / 14, 6);
      const tool = await mcpTool(app, AS_HOST, "predict_flight_starlink", {
        flight_number: "AS500",
      });
      expect(tool.text).toContain("Alaska's own chart (");
      expect(tool.text).toContain("counts 4 of the 14 mainline 737/787 aircraft");
    } finally {
      setAssignmentFetcher(null);
    }
  });

  test("a route row on the band share says so, and whose count it is", () => {
    const r = row(board(db), "AS500");
    expect(r.fleet_share).toEqual({ band: "mainline 737/787", per: "Alaska", as_of: day(-2) });
    expect(oddsBasis(r)).toBe("mainline 737/787 fleet, per Alaska");
    expect(r.summary).toBe("~28% Starlink odds across the mainline 737/787 fleet, per Alaska.");
    const typed = row(board(db), "AS100");
    expect(typed.fleet_share).toBeNull();
    expect(oddsBasis(typed)).toBe("its flights and Alaska's chart");
    expect(row(board(noChart), "AS500").fleet_share).toEqual({
      band: "mainline 737/787",
      per: null,
      as_of: null,
    });
  });

  test('a row priced from its own departures says so, not "by type"', () => {
    // Its figure counts the Starlink planes seen flying it and prices the
    // rest at Alaska's chart: no one type's share, which "by type" claimed.
    const b = board(db);
    expect(row(b, "AS500").flown_share).toBeNull();
    for (const fn of ["AS100", "AS300", "AS400", "AS700"]) {
      const r = row(b, fn);
      expect(r.flown_share?.per, fn).toBe("Alaska");
      expect(oddsBasis(r), fn).toBe("its flights and Alaska's chart");
      expect(r.summary, fn).toContain("Starlink odds from its flights and Alaska's chart.");
    }
    for (const r of board(noChart).flights) expect(r.flown_share, r.flight_number).toBeNull();
  });

  test("a leg seen once on a type reads the number's typed departures, as its page does", async () => {
    // MAX 8s we don't name, which Alaska's count leaves none for.
    const r = row(board(db), "AS700");
    expect(r.probability).toBe(0);
    expect(r.fleet_share).toBeNull();
    expect(legOfPage(r.page)).toEqual({ origin: "SEA", destination: "LAX" });
    const scoped = await page(db, r.page);
    const whole = await page(db, "/check-flight/AS700");
    for (const text of [scoped, whole]) {
      expect(text).toContain("counts 2 of its 4 Boeing 737 MAX 8s as connected");
      // Both connected MAX 8s are ones we name, and none of them flew it.
      expect(text).toContain("That leaves none connected among the 2 we don't name.");
    }
    expect(scoped).toContain("on any of its routes");
  });

  test("the answer says whether it is the band's fleet-wide share", async () => {
    const reader = createReaderFactory(db)("AS");
    const typeRule = (fn: string) => {
      const a = carrierPrediction(AIRLINES.AS, reader, fn);
      return a.kind === "penetration" ? a : null;
    };
    expect(isBandShare(typeRule("AS500"))).toBe(true);
    expect(isBandShare(typeRule("AS700"))).toBe(false);
    expect(isBandShare(typeRule("AS100"))).toBe(false);
  });
});

function legOfPage(page: string) {
  const q = new URL(page, "https://x").searchParams;
  const origin = q.get("origin");
  const destination = q.get("destination");
  return origin && destination ? { origin, destination } : undefined;
}
