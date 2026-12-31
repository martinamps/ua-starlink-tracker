/**
 * A route's odds outlive the assignment log's week.
 *
 * Seen live on 31 Dec 2026: the board gave SFO-EWR UA1149 20% from 35 flights
 * at 23:43 UTC, and "Not enough history" 46 minutes later, while the flight's
 * own page still read 21%. The log had held one departure of it, on 23 Dec,
 * and the UTC day that began dropped that day from the log's week; its 34
 * sightings stayed, with nothing to say which route they flew. Pinned here on
 * a seeded database, either side of that midnight.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { departureLocalDate, pruneAssignmentLog } from "../src/database/assignment-log";
import { cacheFlightRoute } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC } from "../src/database/sql/windows";
import { flownPairs, predictLeg, predictLegOrFlight } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, jsonOf, makeFreshDb } from "./helpers";

const UA = SITES.united.canonicalHost;
const EVE = Date.parse("2026-12-30T23:43:00Z") / 1000;
const NIGHT = Date.parse("2026-12-31T00:29:00Z") / 1000;
const STARLINK = ["N701UA", "N702UA"];
const OTHER = ["N703UA", "N704UA", "N705UA", "N706UA", "N707UA", "N708UA"];
const PLANES = [...STARLINK, ...OTHER];

/** 16:30 UTC, `n` days before 30 December: 8:30 AM in San Francisco. */
const dep = (n: number, hourZ = 16.5) =>
  Date.parse("2026-12-30T00:00:00Z") / 1000 - n * DAY_SEC + hourZ * 3600;

type Pair = [string, string];
const SFO_EWR: Pair = ["SFO", "EWR"];

let db: Database;

function log(fn: string, t: number, pair: Pair = SFO_EWR, tail = OTHER[0]) {
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  ).run(fn, departureLocalDate(pair[0], t), ...pair, tail, t, t + 5.3 * 3600, t, t);
}

function seen(fn: string, t: number, pair: Pair | null = SFO_EWR, tail = OTHER[0], hours = 5) {
  db.query(
    `INSERT INTO adsb_flight_draws
       (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(fn, tail, t, t + hours * 3600, ...(pair ?? [null, null]), pair && t + hours * 3600);
}

/** Logged on the 23rd alone, and seen flying on the days from 28 to 2 before the 30th. */
function loggedOnce(fn: string, pair: Pair = SFO_EWR, stored = fn) {
  log(stored, dep(7), pair);
  for (let n = 28; n >= 2; n--)
    if (n !== 7) seen(fn, dep(n) + 300, pair, PLANES[n % PLANES.length]);
  cacheFlightRoute(db, fn, ...pair, 5 * 3600, dep(2) + 5 * 3600);
}

const reader = () => createReaderFactory(db)("UA");
const row = (fn: string, nowSec: number, [o, d]: Pair = SFO_EWR) =>
  buildRouteFlightBoard(AIRLINES.UA, reader(), o, d, { nowSec }).flights.find(
    (f) => f.flight_number === fn
  );

/** The hourly job's clear-out, in the first hour of the 31st. */
function midnight() {
  setSystemTime(new Date(NIGHT * 1000));
  pruneAssignmentLog(db, NIGHT);
}
const held = (fn: string) =>
  db.query("SELECT 1 FROM flight_assignment_log WHERE flight_number = ?").all(fn).length;

afterAll(() => setSystemTime());
beforeEach(() => {
  setSystemTime(new Date(EVE * 1000));
  db = makeFreshDb();
  for (const t of STARLINK) addPlane(db, t, "Starlink", { aircraft: "Boeing 737-900" });
  for (const t of PLANES)
    addFleet(db, t, STARLINK.includes(t) ? "confirmed" : "negative", {
      aircraftType: "Boeing 737-924ER",
    });
});

describe("a flight whose only logged day leaves the log's week", () => {
  test("keeps its odds on the route's board overnight", () => {
    loggedOnce("UA1149");
    const before = row("UA1149", EVE);
    expect(before?.enough_history).toBe(true);
    expect(before?.n_observations).toBe(27);

    midnight();
    expect(held("UA1149")).toBe(0);
    const after = row("UA1149", NIGHT);
    expect(after?.odds_label).toBe(before?.odds_label as string);
    expect(after?.n_observations).toBe(27);
    expect(after?.basis).toBe("flight_history");
    expect(after?.established).toBe(true);
  });

  test("reads the same on the board, on its own page and on that page for the leg", async () => {
    loggedOnce("UA1149");
    // The number's other route: its hour isn't the leg's, and its planes all
    // have Starlink, so the number's own rate is far from the leg's.
    for (let n = 28; n >= 20; n--) seen("UA1149", dep(n, 3), ["DEN", "LAS"], STARLINK[0], 1.7);
    midnight();
    const odds = row("UA1149", NIGHT)?.probability as number;
    expect(odds).toBeGreaterThan(0);
    expect(predictLeg(reader(), "UA1149", "SFO", "EWR", NIGHT)?.probability).toBeCloseTo(odds, 3);
    expect(predictLegOrFlight(reader(), "UA1149", "SFO", "EWR", NIGHT).probability).toBeCloseTo(
      odds,
      3
    );
    expect(flownPairs(reader(), "UA1149", NIGHT)).toEqual(["SFO-EWR"]);
    expect(predictLegOrFlight(reader(), "UA1149", null, null, NIGHT).probability).toBeCloseTo(
      odds,
      3
    );
    const api = await jsonOf(
      createApp(db),
      "/api/predict-flight?flight_number=UA1149&origin=SFO&destination=EWR",
      UA
    );
    expect(api.probability).toBeCloseTo(odds, 2);
  });

  test("is found under the operating airline's spelling", () => {
    loggedOnce("UA5212", ["ORD", "GRR"], "SKW5212");
    midnight();
    expect(reader().getPastFlightLeg("UA5212", "ORD", "GRR", "2026-12-01")?.dep_date).toBe(
      "2026-12-23"
    );
  });

  test("the newest past departure gives the hour, and none before the window", () => {
    loggedOnce("UA1149");
    for (const [n, h] of [
      [9, 20],
      [40, 2],
    ])
      log("UA1149", dep(n, h));
    midnight();
    const past = (from: string) => reader().getPastFlightLeg("UA1149", "SFO", "EWR", from);
    expect(past("2026-10-01")?.departure_time).toBe(dep(7));
    expect(past("2026-12-24")).toBeNull();
    expect(reader().getPastFlightLeg("UA1149", "EWR", "SFO", "2026-10-01")).toBeNull();
  });
});

describe("what a past day can't answer for", () => {
  test("a flight with too few sightings still has no odds", () => {
    log("UA1150", dep(7));
    seen("UA1150", dep(2) + 300);
    cacheFlightRoute(db, "UA1150", ...SFO_EWR, 5 * 3600, dep(2) + 5 * 3600);
    midnight();
    expect(predictLeg(reader(), "UA1150", "SFO", "EWR", NIGHT)).toBeNull();
    expect(row("UA1150", NIGHT)?.odds_label).toBe("Not enough history");
    expect(row("UA1150", NIGHT)?.probability).toBeNull();
    expect(flownPairs(reader(), "UA1150", NIGHT)).toEqual([]);
  });

  test("a route nobody saw it fly this week isn't read from the past", () => {
    loggedOnce("UA1149");
    db.query("UPDATE flight_routes SET last_seen_at = ?").run(EVE - 9 * DAY_SEC);
    // Keeps the week's anchor at tonight: another flight was seen on time.
    cacheFlightRoute(db, "UA2000", "DEN", "ORD", 2 * 3600, EVE);
    midnight();
    expect(predictLeg(reader(), "UA1149", "SFO", "EWR", NIGHT)).toBeNull();
    expect(flownPairs(reader(), "UA1149", NIGHT)).toEqual([]);
  });

  test("a leg the week still holds never reads past it", () => {
    loggedOnce("UA1149");
    log("UA1149", dep(3, 17), SFO_EWR, OTHER[3]);
    const before = row("UA1149", EVE);
    midnight();
    const after = predictLeg(reader(), "UA1149", "SFO", "EWR", NIGHT);
    // The 23rd left with the week, as ever, and the 27th's hour is the leg's.
    expect(after?.n_observations).toBe((before?.n_observations ?? 0) - 1);
  });

  test("a flight that stopped says since when, with no day in the week", () => {
    log("UA1151", dep(12));
    for (let n = 28; n >= 9; n--) if (n !== 12) seen("UA1151", dep(n) + 300);
    // The rest of the day's flying, which says the sweep was up.
    for (let t = dep(28); t < NIGHT; t += 3600)
      seen(`UA${1000 + (Math.floor(t / 3600) % 24)}`, t, null, OTHER[1], 1);
    cacheFlightRoute(db, "UA1151", ...SFO_EWR, 5 * 3600, dep(6));
    midnight();
    const gone = row("UA1151", NIGHT);
    expect(gone?.not_seen_since).toBe("2026-12-21");
    expect(gone?.departure_label).toMatch(/^(last seen|not seen since) Dec 21$/);
  });
});
