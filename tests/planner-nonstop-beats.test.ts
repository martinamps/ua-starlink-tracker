/**
 * A connection the nonstop beats on both flying time and Starlink share is
 * not offered. LAX-ORD read "Nonstop baseline ~100%" above a one-stop via SFO
 * whose legs carried less Starlink and took longer: the Starlink-plane
 * schedule had no row for the nonstop, which flies Starlink on the days it
 * has been logged, so the planner's graph had no direct to list first, and
 * the ranking put the connection where the nonstop belonged.
 *
 * Seeded on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { emptyPlanMessage, planRoute, routeBaseline } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, mcpTool, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const now = unixNow();
const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
const at = (day: number, hourUtc: number) => dayStart + day * DAY_SEC + hourUtc * 3600;

let db: Database;
let reader: ReturnType<ReturnType<typeof createReaderFactory>>;
let app: ReturnType<typeof createApp>;

function logged(fn: string, tail: string, dep: number, pair: [string, string], hours: number) {
  db.query(
    `INSERT INTO flight_assignment_log (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number, starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  ).run(
    fn,
    departureLocalDate(pair[0], dep),
    pair[0],
    pair[1],
    tail,
    dep,
    dep + hours * 3600,
    now,
    now
  );
}

function scheduled(fn: string, tail: string, dep: number, pair: [string, string], hours: number) {
  db.query(
    `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'UA')`
  ).run(tail, fn, pair[0], pair[1], dep, dep + hours * 3600, now);
}

function routeHistory(fn: string, pair: [string, string], hours: number) {
  db.query(
    `INSERT OR REPLACE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, ?, ?, ?, 20)`
  ).run(fn, pair[0], pair[1], Math.round(hours * 3600), now - 30 * DAY_SEC, now);
}

const STARLINK = ["N101UA", "N102UA", "N103UA", "N104UA"];
const VIASAT = ["N201UA", "N202UA", "N203UA"];

beforeAll(() => {
  // check_flight asks for the day's aircraft; no outside request is made.
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  for (const t of STARLINK) {
    addPlane(db, t, "Starlink", { aircraft: "Airbus A321-271NX" });
    addFleet(db, t, "confirmed", { aircraftType: "Airbus A321-271NX" });
  }
  for (const t of VIASAT) {
    addFleet(db, t, "negative", {
      aircraftType: "Boeing 757-224",
      verifiedWifi: "Viasat",
      verifiedAt: now - DAY_SEC,
    });
  }
  for (let d = -7; d <= -1; d++) {
    // LAX-ORD: UA600 flies a Starlink plane every logged day.
    logged("UA600", "N103UA", at(d, 18), ["LAX", "ORD"], 4.2);
    // The one-stop via SFO: each leg on a Starlink plane about half the days.
    logged("UA210", d % 2 === 0 ? "N101UA" : "N201UA", at(d, 15), ["LAX", "SFO"], 1.2);
    logged("UA220", d % 2 === 0 ? "N202UA" : "N102UA", at(d, 17.5), ["SFO", "ORD"], 4);
    // SFO-EWR: the nonstop never has Starlink, so the connection is worth listing.
    logged("UA100", "N203UA", at(d, 15), ["SFO", "EWR"], 5.5);
    logged("UA230", "N104UA", at(d, 14), ["SFO", "ORD"], 4.3);
    logged("UA330", "N104UA", at(d, 20), ["ORD", "EWR"], 2);
    // SAN-SFO feeds the same SFO-ORD leg.
    logged("UA240", d % 2 === 0 ? "N103UA" : "N203UA", at(d, 15), ["SAN", "SFO"], 1.3);
  }
  // SAN-ORD: a Starlink nonstop seen once, which may not fly again.
  logged("UA700", "N104UA", at(-2, 18), ["SAN", "ORD"], 4);
  // The Starlink-plane schedule has the connection's legs, never UA600.
  scheduled("UA210", "N101UA", at(1, 15), ["LAX", "SFO"], 1.2);
  scheduled("UA220", "N102UA", at(1, 17.5), ["SFO", "ORD"], 4);
  scheduled("UA230", "N104UA", at(1, 14), ["SFO", "ORD"], 4.3);
  scheduled("UA240", "N103UA", at(1, 15), ["SAN", "SFO"], 1.3);
  scheduled("UA330", "N104UA", at(1, 20), ["ORD", "EWR"], 2);
  routeHistory("UA600", ["LAX", "ORD"], 4.2);
  routeHistory("UA100", ["SFO", "EWR"], 5.5);
  routeHistory("UA700", ["SAN", "ORD"], 4);
  // UA500, another LAX-ORD nonstop, never has Starlink: a traveller on it
  // gets an alternatives table from the flight check.
  for (let d = -7; d <= -1; d++) logged("UA500", "N201UA", at(d, 13), ["LAX", "ORD"], 4.3);
  routeHistory("UA500", ["LAX", "ORD"], 4.3);
  reader = createReaderFactory(db)("UA");
  app = createApp(db);
});

afterAll(() => {
  setAssignmentFetcher(null);
});

describe("a connection the nonstop beats on time and Starlink share", () => {
  test("the seed reproduces it: the nonstop is regular, quicker and surer than the one-stop", () => {
    const base = routeBaseline(reader, "LAX", "ORD");
    expect(base?.flight_number).toBe("UA600");
    expect(base?.established).toBe(true);
    const unfiltered = planRoute(reader, "LAX", "ORD", { enforceTimeBudget: false });
    const viaSfo = unfiltered.itineraries.find((it) => it.via.join() === "SFO");
    expect(viaSfo).toBeDefined();
    expect(unfiltered.itineraries.some((it) => it.via.length === 0)).toBe(false);
    expect(viaSfo!.total_flight_hours!).toBeGreaterThan(base!.duration_hours);
    expect(viaSfo!.coverage_ratio!).toBeLessThan(base!.probability);
  });

  test("planRoute offers none of them, and says the nonstop is the better trip", () => {
    const plan = planRoute(reader, "LAX", "ORD");
    expect(plan.itineraries.filter((it) => it.via.length > 0)).toEqual([]);
    expect(plan.empty).toEqual({
      kind: "nonstop_better",
      flight_number: "UA600",
      nonstop_hours: plan.baseline!.duration_hours,
      others_gated: false,
    });
    expect(emptyPlanMessage(plan.empty!, "ORD")).toContain("UA600");
    // With a connection also cut for taking far longer, the sentence can't
    // claim each one has a smaller Starlink share.
    const gated = emptyPlanMessage(
      { ...(plan.empty as object), others_gated: true } as never,
      "ORD"
    );
    expect(gated).toContain("those near its time for a smaller share");
  });

  test("a connection with more Starlink share than the nonstop stays", () => {
    const plan = planRoute(reader, "SFO", "EWR");
    expect(plan.baseline?.flight_number).toBe("UA100");
    expect(plan.itineraries.some((it) => it.via.join() === "ORD")).toBe(true);
    expect(plan.empty).toBeNull();
  });

  test("a nonstop seen once does not take the connection's place", () => {
    const plan = planRoute(reader, "SAN", "ORD");
    expect(plan.baseline?.flight_number).toBe("UA700");
    expect(plan.baseline?.established).toBe(false);
    expect(plan.itineraries.some((it) => it.via.join() === "SFO")).toBe(true);
  });

  test("/api/plan-route lists no connection and names the nonstop", async () => {
    const r = await app.dispatch(
      req("/api/plan-route?origin=LAX&destination=ORD", UA, {
        headers: { "x-forwarded-for": "127.0.0.1" },
      })
    );
    const body = (await r.json()) as {
      itineraries: unknown[];
      baseline: { flight_number: string };
      message?: string;
    };
    expect(body.itineraries).toEqual([]);
    expect(body.baseline.flight_number).toBe("UA600");
    expect(body.message).toContain("UA600");
  });

  test("the planner page names the nonstop and lists no connection", async () => {
    const r = await app.dispatch(
      req("/route-planner?origin=LAX&destination=ORD", UA, {
        headers: { "x-forwarded-for": "127.0.0.1" },
      })
    );
    const html = await r.text();
    expect(html).toContain("The UA600 nonstop is the better trip");
    expect(html).not.toContain("UA210");
  });

  test("plan_starlink_itinerary offers no connection and points to the nonstop", async () => {
    const { text } = await mcpTool(app, UA, "plan_starlink_itinerary", {
      origin: "LAX",
      destination: "ORD",
    });
    expect(text).not.toContain("via SFO");
    expect(text).toContain("UA600");
    expect(text).not.toContain("No reasonable path");
  });

  // The flight check's alternatives table is built from the same plan: with
  // the connection dropped, it has to offer the nonstop that beat it, not
  // "no Starlink routing within +2.5h of the nonstop".
  const day = (n: number) => new Date((now + n * DAY_SEC) * 1000).toISOString().slice(0, 10);
  const ALTERNATIVES: [string, Record<string, unknown>][] = [
    ["predict_flight_starlink", { flight_number: "UA500" }],
    ["predict_flight_starlink", { flight_number: "UA500", date: day(3) }],
    ["check_flight", { flight_number: "UA500", date: day(1) }],
  ];
  for (const [tool, args] of ALTERNATIVES) {
    test(`${tool} ${JSON.stringify(args)} offers UA600 beside UA500`, async () => {
      const { text } = await mcpTool(app, UA, tool, args);
      expect(text).toContain("| UA500 | direct — your flight |");
      expect(text).toMatch(/\| LAX→ORD \| UA600 \| direct — better nonstop \| 0 \|/);
      expect(text).toContain("The UA600 nonstop is the better trip");
      expect(text).not.toContain("no Starlink routing within");
      expect(text).not.toContain("UA210");
    });
  }
});
