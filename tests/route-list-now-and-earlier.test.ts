/**
 * A flight page's list of routes: those flown now first, then, under "Seen
 * earlier", the others by the day they were last seen. UA4761's read Lincoln
 * (that day), Albuquerque (August), Milwaukee (September), Kansas City
 * (October), in one list. UA5129's gave its one date twice. And a route with its
 * first flight still to come read "Last seen" today.
 *
 * Made-up numbers on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { departureLocalDate, logFlightAssignments } from "../src/database/assignment-log";
import { getFlightRoutePairs, updateFlights } from "../src/database/database";
import { DAY_SEC } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addPlane,
  addQatarRow,
  bodyOf,
  makeFreshDb,
  readableText,
  sectionOf,
  utc,
} from "./helpers";

type Pair = [from: string, to: string];

const HOUR = 3600;
const now = utc("2027-01-02T15:00:00Z");
const ON_SCHEDULE = "On the current schedule";
const PLANES = { UA: "N111UA", AS: "N178SY" } as const;

let db: Database;

beforeEach(() => {
  setSystemTime(new Date(now * 1000));
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  for (const [airline, tail] of Object.entries(PLANES)) {
    addPlane(db, tail, "Starlink", { airline, aircraft: "E175" });
    addFleet(db, tail, "confirmed", { airline, aircraftType: "E175" });
  }
});
afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

/** On the route cache: last seen at `seen`, read `times` times. */
function cached(fn: string, [from, to]: Pair, seen: number, times = 20) {
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 5400, ?, ?, ?)`
  ).run(fn, from, to, seen - 90 * DAY_SEC, seen, times);
}

/** Departed on each of the days `ago`, by our log. */
function flown(fn: string, [from, to]: Pair, ago: number[]) {
  for (const d of ago) {
    const dep = now - d * DAY_SEC;
    db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
    ).run(
      fn,
      departureLocalDate(from, dep),
      from,
      to,
      PLANES.UA,
      dep,
      dep + 2 * HOUR,
      dep - DAY_SEC,
      dep
    );
  }
}

/** On the schedule of the airline's plane: departures `hours` from now. */
const scheduled = (airline: keyof typeof PLANES, legs: Array<[string, Pair, number]>) =>
  updateFlights(
    db,
    PLANES[airline],
    legs.map(([flight_number, [from, to], hours]) => ({
      flight_number,
      departure_airport: from,
      arrival_airport: to,
      departure_time: now + hours * HOUR,
      arrival_time: now + (hours + 2) * HOUR,
    }))
  );

/** The list as [route, what its row says], those flown now and the earlier ones. */
async function listOf(path: string, site: "united" | "alaska" | "qatar" = "united") {
  const { status, text } = await bodyOf(
    createApp(db),
    `/check-flight/${path}`,
    SITES[site].canonicalHost
  );
  expect(status).toBe(200);
  const fn = path.match(/^[A-Z0-9]+/)?.[0];
  const html = sectionOf(readableText(text.replace(/<!-- -->/g, "")), `${fn} routes`);
  const parts = html.split(/<h3[^>]*>Seen earlier<\/h3>/);
  const rows = (part = "") =>
    part
      .split("<li")
      .slice(1)
      .map((li) => [
        li.match(/[A-Z]{3} → [A-Z]{3}/)?.[0],
        li.match(/Last seen \w+ \d+, \d{4}|On the current schedule/)?.[0],
      ]);
  return { html, now: rows(parts[0]), earlier: parts.length > 1 ? rows(parts[1]) : null };
}

describe("the routes flown now, then the earlier ones", () => {
  test("newest first, whatever order the cache has them in", async () => {
    cached("UA4761", ["DEN", "LNK"], now - HOUR, 30);
    cached("UA4761", ["DEN", "ABQ"], utc("2026-08-09T18:00:00Z"), 900);
    cached("UA4761", ["DEN", "MKE"], utc("2026-09-23T18:00:00Z"), 600);
    cached("UA4761", ["MCI", "DEN"], utc("2026-10-23T18:00:00Z"), 300);
    scheduled("UA", [["UA4761", ["DEN", "LNK"], 20]]);
    expect(
      getFlightRoutePairs(db, ["UA4761"], "UA", now).map((r) => r.arrival_airport),
      "the order every other reader has"
    ).toEqual(["LNK", "ABQ", "MKE", "DEN"]);
    const list = await listOf("UA4761");
    expect(list.now).toEqual([["DEN → LNK", ON_SCHEDULE]]);
    expect(list.earlier).toEqual([
      ["MCI → DEN", "Last seen Oct 23, 2026"],
      ["DEN → MKE", "Last seen Sep 23, 2026"],
      ["DEN → ABQ", "Last seen Aug 9, 2026"],
    ]);
  });

  test("on Alaska's site too", async () => {
    cached("AS3293", ["AUS", "SAN"], now - HOUR, 30);
    cached("AS3293", ["PDX", "BOI"], utc("2026-04-12T18:00:00Z"), 900);
    cached("AS3293", ["SEA", "IDA"], utc("2026-06-08T18:00:00Z"), 263);
    scheduled("AS", [["AS3293", ["AUS", "SAN"], 20]]);
    const list = await listOf("AS3293", "alaska");
    expect(list.now).toEqual([["AUS → SAN", ON_SCHEDULE]]);
    expect(list.earlier).toEqual([
      ["SEA → IDA", "Last seen Jun 8, 2026"],
      ["PDX → BOI", "Last seen Apr 12, 2026"],
    ]);
  });

  test("one flown this week with none to come is among those flown now, with its day", async () => {
    flown("UA575", ["CLT", "IAH"], [1, 2, 3]);
    flown("UA575", ["IAH", "LAS"], [2, 3]);
    cached("UA575", ["CLT", "IAH"], now - HOUR);
    cached("UA575", ["LGA", "IAH"], utc("2026-11-30T18:00:00Z"), 400);
    cached("UA575", ["IAH", "LAS"], now - 2 * DAY_SEC);
    scheduled("UA", [["UA575", ["CLT", "IAH"], 22]]);
    const list = await listOf("UA575");
    expect(list.now).toEqual([
      ["CLT → IAH", ON_SCHEDULE],
      ["IAH → LAS", "Last seen Dec 31, 2026"],
    ]);
    expect(list.earlier).toEqual([["LGA → IAH", "Last seen Nov 30, 2026"]]);
  });

  test("a page opened for an earlier route keeps it below", async () => {
    cached("UA4761", ["DEN", "LNK"], now - HOUR);
    cached("UA4761", ["DEN", "ABQ"], utc("2026-08-09T18:00:00Z"));
    scheduled("UA", [["UA4761", ["DEN", "LNK"], 20]]);
    const list = await listOf("UA4761?origin=DEN&destination=ABQ");
    expect(list.now).toEqual([["DEN → LNK", ON_SCHEDULE]]);
    expect(list.earlier).toEqual([["DEN → ABQ", "Last seen Aug 9, 2026"]]);
  });
});

describe("a route not seen lately", () => {
  test.each([
    ["UA5129", "united", ["CHA", "IAH"]],
    ["AS2559", "alaska", ["SEA", "JNU"]],
  ] as const)("%s has its date once", async (fn, site, [from, to]) => {
    cached(fn, [from, to], utc("2026-11-02T18:00:00Z"));
    // The airline's newest record, which the silence is measured against.
    cached(`${fn.slice(0, 2)}2001`, ["SEA", "DEN"], now - HOUR);
    const list = await listOf(fn, site);
    expect(list.html, "what we lack is no word on what it flies").not.toMatch(/no current/i);
    expect(list.html.match(/Nov 2, 2026/g)).toHaveLength(1);
    expect(list.now).toEqual([]);
    expect(list.earlier).toEqual([[`${from} → ${to}`, "Last seen Nov 2, 2026"]]);
  });
});

describe("a route whose first flight is still to come", () => {
  test.each([20, 47, 70])("in %d hours: on the schedule, never last seen", async (hours) => {
    scheduled("UA", [["UA5201", ["ORD", "BOI"], hours]]);
    const list = await listOf("UA5201");
    expect(list.now).toEqual([["ORD → BOI", ON_SCHEDULE]]);
    expect(list.earlier).toBeNull();
    expect(list.html).not.toContain("ast seen");
  });

  test("on a number that has just moved, it stands above the route it left", async () => {
    cached("UA5202", ["ORD", "BOI"], now - 20 * DAY_SEC);
    // Looked up for a reader: on a plane we don't follow, so the cache lacks it.
    addFleet(db, "N777NO", "negative", { aircraftType: "Boeing 737-800", verifiedWifi: "Viasat" });
    const looked = (hours: number) => ({
      flight_number: "UA5202",
      departure_airport: "ORD",
      arrival_airport: "FSD",
      departure_time: now + hours * HOUR,
      arrival_time: now + (hours + 2) * HOUR,
    });
    logFlightAssignments(
      db,
      "UA",
      "N777NO",
      [looked(10), looked(34)],
      now - HOUR,
      now - HOUR,
      "lookup"
    );
    const list = await listOf("UA5202");
    expect(list.now, "once for its two departures").toEqual([["ORD → FSD", ON_SCHEDULE]]);
    expect(list.earlier).toEqual([["ORD → BOI", "Last seen Dec 13, 2026"]]);
  });

  test("a through flight's five legs are all there", async () => {
    const stops = ["EWR", "ORD", "DEN", "GEG", "SEA", "PDX"];
    const legs = stops.slice(1).map((to, i): Pair => [stops[i] ?? "", to]);
    for (const leg of legs) cached("UA5203", leg, now - HOUR);
    scheduled(
      "UA",
      legs.map((leg, i): [string, Pair, number] => ["UA5203", leg, 9 + 4 * i])
    );
    const list = await listOf("UA5203");
    expect(list.now.map(([route]) => route).sort()).toEqual(
      legs.map(([from, to]) => `${from} → ${to}`).sort()
    );
    expect(new Set(list.now.map(([, says]) => says))).toEqual(new Set([ON_SCHEDULE]));
    expect(list.earlier).toBeNull();
  });

  test("a new route on Qatar's own schedule is listed from there", async () => {
    cached("QR702", ["DOH", "JFK"], now - 20 * DAY_SEC);
    addQatarRow(db, "QR702", now + 4 * DAY_SEC, "Starlink", { arrivalAirport: "ORD" });
    // A corrupt row: no route runs from an airport to itself.
    addQatarRow(db, "QR702", now + 5 * DAY_SEC, "Starlink", { arrivalAirport: "DOH" });
    const list = await listOf("QR702", "qatar");
    expect(list.now).toEqual([["DOH → ORD", ON_SCHEDULE]]);
    expect(list.earlier).toEqual([["DOH → JFK", "Last seen Dec 13, 2026"]]);
  });

  test("a flight on Qatar's own schedule is on it here", async () => {
    cached("QR701", ["DOH", "JFK"], now - 20 * DAY_SEC);
    addQatarRow(db, "QR701", now + 4 * DAY_SEC, "Starlink", { arrivalAirport: "JFK" });
    const list = await listOf("QR701", "qatar");
    expect(list.now).toEqual([["DOH → JFK", ON_SCHEDULE]]);
    expect(list.earlier).toBeNull();
  });

  test("once it has left and no other is listed, it has its day", async () => {
    flown("UA5201", ["ORD", "BOI"], [1]);
    scheduled("UA", [["UA5201", ["ORD", "BOI"], -5]]);
    expect((await listOf("UA5201")).now).toEqual([["ORD → BOI", "Last seen Jan 2, 2027"]]);
  });
});
