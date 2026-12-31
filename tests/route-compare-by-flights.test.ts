/**
 * The hub's comparison ranks a route's airlines by the odds of the flights each
 * really flies there, not by its best kind of plane anywhere.
 *
 * On Los Angeles-Seattle one Alaska E175 among 537 flights made Alaska's best
 * kind "~100%" and put it above United, whose flights there had better odds.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { renderResult } from "../src/client/route-compare";
import { KINDS_LEAD, aboutEven } from "../src/components/route-compare-copy";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { type RouteCompareResult, compareRoute } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addPlane, jsonOf, makeFreshDb, mcpTool, readableText } from "./helpers";

const HUB = SITES.airline.canonicalHost;
const now = unixNow();
let db: Database;
let app: ReturnType<typeof createApp>;

function seen(airline: string, tail: string, fn: string, o: string, d: string, daysAgo: number) {
  const dep = now - daysAgo * DAY_SEC;
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  ).run(airline, fn, departureLocalDate(o, dep), o, d, tail, dep, dep + 5 * 3600, dep, dep);
}

function roster(tail: string, type: string, airline: string, starlink: boolean) {
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, fleet, first_seen_source,
       first_seen_at, last_seen_at, starlink_status, airline)
     VALUES (?, ?, 'mainline', 'test', 1, 1, ?, ?)`
  ).run(tail, type, starlink ? "confirmed" : "negative", airline);
  if (starlink) addPlane(db, tail, "Starlink", { aircraft: type, airline });
}

beforeAll(() => {
  db = makeFreshDb();
  roster("N380HA", "Airbus A330-243", "HA", true);
  // Alaska: 2 of 7 mainline planes.
  for (let i = 0; i < 7; i++) roster(`N40${i}AS`, "Boeing 737-900", "AS", i < 2);
  // United: half of its 737s.
  for (let i = 0; i < 10; i++) roster(`N7${i}0UA`, "Boeing 737-900", "UA", i < 5);
  for (let day = 1; day <= 10; day++) {
    for (const n of [1301, 1303, 1305]) seen("AS", "N406AS", `AS${n}`, "LAX", "SEA", day);
    seen("UA", `N7${day % 10}0UA`, "UA1500", "LAX", "SEA", day);
    // San Francisco-Portland: United's number drew a Starlink 737 once.
    seen("AS", "N406AS", "AS1311", "SFO", "PDX", day);
    seen("UA", day === 9 ? "N700UA" : "N790UA", "UA1700", "SFO", "PDX", day);
    // Los Angeles-Honolulu: Hawaiian's Airbus under Alaska's number, and Alaska's own 737.
    seen("HA", "N380HA", "AS801", "LAX", "HNL", day);
    seen("AS", "N406AS", "AS1321", "LAX", "HNL", day);
  }
  // The odd one: a single E175 on Los Angeles-Seattle.
  seen("AS", "N620QX", "AS2201", "LAX", "SEA", 4);
  // Seattle-Yakima: numbers on record, none of them flown lately.
  const cached = db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, 'SEA', 'YKM', 3600, ?, ?, 5)`
  );
  for (const fn of ["AS2302", "AS1399"]) cached.run(fn, now - 90 * DAY_SEC, now - 40 * DAY_SEC);
  app = createApp(db);
});
afterAll(() => db.close());

const compared = async (o: string, d: string) =>
  (await jsonOf(app, `/api/compare-route?origin=${o}&destination=${d}`, HUB))
    .results as RouteCompareResult[];
const assistants = async (o: string, d: string) =>
  (await mcpTool(app, HUB, "predict_route_starlink", { origin: o, destination: d })).text;
const by = (results: RouteCompareResult[], code: string) =>
  results.find((r) => r.airline === code) as RouteCompareResult;
const box = (r: RouteCompareResult, o: string, d: string) =>
  readableText(renderResult(r, o, d)).replace(/\s+/g, " ");

describe("one odd flight no longer decides", () => {
  test("the airline whose flights have the better odds comes first", async () => {
    const results = await compared("LAX", "SEA");
    const [ua, as] = [by(results, "UA"), by(results, "AS")];
    // By the best kind alone Alaska would lead: the E175's 100%.
    expect(as.hi).toBe(1);
    expect(as.hi).toBeGreaterThan(ua.hi as number);
    expect(ua.flightsAverage).toBeGreaterThan((as.flightsAverage as number) + 0.1);
    expect(results.map((r) => r.airline).slice(0, 2)).toEqual(["UA", "AS"]);
  });

  test("the average is of the regular flights: the one-off E175 is not in it", async () => {
    const as = by(await compared("LAX", "SEA"), "AS");
    expect(as.flightsAverage).toBeCloseTo(2 / 7, 5);
    expect(as.flightsSummary).toBe("Expect Starlink on about 29% of Alaska's flights here");
  });

  test("a visitor reads the average first, then the kinds as shares of a whole fleet", async () => {
    const text = box(by(await compared("LAX", "SEA"), "AS"), "LAX", "SEA");
    const order = [
      "Expect Starlink on about 29% of Alaska's flights here.",
      "Depends on flight number",
      `${KINDS_LEAD}:`,
      "Regional E175",
    ].map((s) => text.indexOf(s));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(text).not.toMatch(/best bet/i);
  });

  test("the assistants say the same, in the same order", async () => {
    for (const [o, d] of [
      ["LAX", "SEA"],
      ["SFO", "PDX"],
      ["LAX", "HNL"],
      ["SEA", "YKM"],
    ]) {
      const text = await assistants(o, d);
      const results = await compared(o, d);
      expect([...text.matchAll(/^- \*\*(.+?)\*\*/gm)].map((m) => m[1])).toEqual(
        results.map((r) => r.name)
      );
      for (const r of results) if (r.flightsSummary) expect(text).toContain(r.flightsSummary);
      const planner = await mcpTool(app, HUB, "plan_starlink_itinerary", {
        origin: o,
        destination: d,
      });
      expect(planner.text).toContain(text.split("\n\nFor itinerary planning")[0]);
    }
  });

  test("keys are added and none changes: the rest is what the kinds alone gave", async () => {
    const reader = createReaderFactory(db);
    const plain = compareRoute((code) => reader(code), "LAX", "SEA");
    for (const r of await compared("LAX", "SEA")) {
      const { flightsAverage: _a, flightsSummary: _s, ...rest } = r;
      const { oneKindSeen: _o, ...before } = by(plain, r.airline);
      expect(rest).toMatchObject(JSON.parse(JSON.stringify(before)));
    }
  });
});

describe("two airlines close together", () => {
  const EVEN = /^(United and Alaska|Alaska and United) are about even here, within 5 points/m;

  test("they are called about even, in the box and to assistants", async () => {
    const results = await compared("SFO", "PDX");
    const [a, b] = results.map((r) => r.flightsAverage as number);
    expect(a).not.toBe(b);
    expect(a - b).toBeLessThan(0.05);
    expect(aboutEven(results)).toHaveLength(1);
    expect(aboutEven(results)[0]).toMatch(EVEN);
    expect(await assistants("SFO", "PDX")).toMatch(EVEN);
  });

  test("airlines further apart are not", async () => {
    expect(aboutEven(await compared("LAX", "SEA"))).toEqual([]);
    expect(await assistants("LAX", "SEA")).not.toContain("about even");
  });

  test("5 points as printed is even, 6 is not, and a range takes no part", () => {
    const row = (shortName: string, flightsAverage?: number, probability = 0.5) =>
      ({ kind: "observed_single", shortName, flightsAverage, probability }) as const;
    expect(aboutEven([row("A", 0.55), row("B", 0.5)])).toEqual([
      "A and B are about even here, within 5 points of each other.",
    ]);
    expect(aboutEven([row("A", 0.56), row("B", 0.5)])).toEqual([]);
    expect(aboutEven([row("A", 0.55), row("B"), row("C", 0.51)])).toEqual([
      "A and C are about even here, within 5 points of each other.",
    ]);
    // A run is measured from its first: no chain joins 60% to 50%.
    expect(aboutEven([row("A", 0.6), row("B", 0.55), row("C", 0.5)])).toEqual([
      "A and B are about even here, within 5 points of each other.",
    ]);
  });
});

describe("an airline whose flights there we don't know", () => {
  test("keeps the range, claims no average, and is placed by the range's middle", async () => {
    const as = by(await compared("SEA", "YKM"), "AS");
    expect(as).toMatchObject({ kind: "observed_mixed", hi: 1 });
    expect(as).not.toHaveProperty("flightsAverage");
    expect(as).not.toHaveProperty("flightsSummary");
    expect(as.probability).toBeCloseTo(((as.lo as number) + 1) / 2, 9);
    expect(box(as, "SEA", "YKM")).not.toContain("Expect");
    expect(await assistants("SEA", "YKM")).toContain(
      "- **Alaska Airlines**: 28%–100% Starlink — Depends on flight number"
    );
  });

  test("only the asked direction counts", async () => {
    for (const r of await compared("SEA", "LAX")) expect(r).not.toHaveProperty("flightsAverage");
  });
});

describe("Hawaiian's rule", () => {
  test("answers for Hawaiian, and its Airbuses don't lift Alaska's average", async () => {
    const results = await compared("LAX", "HNL");
    expect(results.map((r) => r.airline).slice(0, 2)).toEqual(["HA", "AS"]);
    const [ha, as] = results;
    expect(ha).toMatchObject({ kind: "type_rule", probability: 1 });
    expect(ha).not.toHaveProperty("flightsAverage");
    expect(as.flightsAverage).toBeCloseTo(2 / 7, 5);
    expect(as.flightsSummary).toBe(
      "Expect Starlink on about 29% of the flights on Alaska's own planes here"
    );
    expect(await assistants("LAX", "HNL")).toContain(
      "- **Hawaiian Airlines**: ~100% Starlink — All Hawaiian A330/A321neo have Starlink"
    );
  });
});
