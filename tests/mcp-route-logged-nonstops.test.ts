/**
 * Route answers read a pair's nonstops from the log of every aircraft (the
 * route board's), not only from Starlink planes' next two days.
 *
 * Seen live on 12 Dec: predict_route_starlink SFO→EWR said "No DIRECT Starlink
 * flight" and set the nonstop baseline at the mainline fleet share (~35%) while
 * the route board listed eleven nonstops at 0-6%; plan-route's baseline named no
 * flight; LAX-ORD's baseline was a 51% flight beside a 94% one. Pinned here on
 * a seeded database.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { predictRoute, routeBaseline } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, makeFreshDb, mcpTool, req } from "./helpers";

const UA = SITES.united.canonicalHost;

describe("route answers on a pair no Starlink plane flies this week", () => {
  const now = unixNow();
  const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
  const at = (offsetDays: number, hourZ = 14) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;
  let db: Database;
  let app: ReturnType<typeof createApp>;

  function log(fn: string, tail: string, dep: number, pair: [string, string], hours = 5) {
    db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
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

  const reader = () => createReaderFactory(db)("UA");

  beforeAll(() => {
    db = makeFreshDb();
    for (const tail of ["N111UA", "N112UA"]) {
      addPlane(db, tail, "Starlink", { aircraft: "Airbus A321-271NX" });
      addFleet(db, tail, "confirmed", { aircraftType: "Airbus A321-271NX" });
    }
    addFleet(db, "N222UA", "negative", {
      aircraftType: "Boeing 757-224",
      verifiedWifi: "Viasat",
      verifiedAt: now - DAY_SEC,
    });
    for (let d = -14; d <= -1; d++) {
      // SFO-EWR: two nonstops, never a Starlink plane.
      log("UA100", "N222UA", at(d, 14), ["SFO", "EWR"], 5.5);
      log("UA101", "N222UA", at(d, 22), ["SFO", "EWR"], 5.5);
      // The connection through ORD, on Starlink planes.
      log("UA200", "N111UA", at(d, 15), ["SFO", "ORD"], 4);
      log("UA300", "N111UA", at(d, 21), ["ORD", "EWR"], 2);
      // LAX-ORD: UA500 mostly on the 757, UA600 always on Starlink.
      log("UA500", "N222UA", at(d, 16), ["LAX", "ORD"], 4);
      log("UA600", "N112UA", at(d, 18), ["LAX", "ORD"], 4);
    }
    // The live schedule holds Starlink planes only: the connection, and one
    // UA500 departure that drew a Starlink plane, but nothing on SFO-EWR.
    addFlight(db, "N111UA", "UA200", "SFO", at(1, 15), { arrivalAirport: "ORD", lastUpdated: now });
    addFlight(db, "N111UA", "UA300", "ORD", at(1, 21), { arrivalAirport: "EWR", lastUpdated: now });
    addFlight(db, "N112UA", "UA500", "LAX", at(1, 16), { arrivalAirport: "ORD", lastUpdated: now });
    // The route cache, as lookups fill it in production: SFO-EWR's block time.
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES ('UA100', 'SFO', 'EWR', 19800, ?, ?, 20)`
    ).run(now - 30 * DAY_SEC, now);
    app = createApp(db);
  });

  test("the baseline is the pair's logged nonstop at its own odds, not the fleet share", () => {
    const base = routeBaseline(reader(), "SFO", "EWR");
    expect(base?.flight_number).toMatch(/^UA10[01]$/);
    expect(base?.n_observations).toBeGreaterThan(0);
    expect(base?.probability).toBeLessThan(0.1);
    // Timed from the pair's own logged departures, every aircraft's.
    expect(base?.duration_source).toBe("schedule");
  });

  test("the baseline is the best nonstop, not the one a Starlink plane happens to fly next", () => {
    const base = routeBaseline(reader(), "LAX", "ORD");
    expect(base?.flight_number).toBe("UA600");
    expect(base?.probability).toBeGreaterThan(0.7);
  });

  test("predictRoute lists every logged nonstop with both ends given", () => {
    const flights = predictRoute(reader(), "SFO", "EWR").flights.map((f) => f.flight_number);
    expect(flights.sort()).toEqual(["UA100", "UA101"]);
    const lax = predictRoute(reader(), "LAX", "ORD").flights.map((f) => f.flight_number);
    expect(lax.sort()).toEqual(["UA500", "UA600"]);
    expect(predictRoute(reader(), "LAX", "ORD").flights[0].flight_number).toBe("UA600");
  });

  test("predict_route_starlink lists the nonstops, then the connections at the nonstop's odds", async () => {
    const { text, isError } = await mcpTool(app, UA, "predict_route_starlink", {
      origin: "SFO",
      destination: "EWR",
    });
    expect(isError).toBe(false);
    expect(text).not.toContain("No DIRECT Starlink flight");
    expect(text).toMatch(/^ {2}UA100\s/m);
    expect(text).toMatch(/^ {2}UA101\s/m);
    expect(text).toContain("past week's departures on any aircraft");
    const baseline = /^\| SFO→EWR \| (\S+) \| direct — baseline \| 0 \| (\S+) \|/m.exec(text);
    expect(baseline?.[1], text).toMatch(/^UA10[01]$/);
    expect(baseline?.[2]).not.toMatch(/3\d%/);
    expect(text).toMatch(/\| SFO→EWR \| UA200 \+ UA300 \| ORD \|/);
  });

  test("a likely nonstop gets no connections table", async () => {
    const { text } = await mcpTool(app, UA, "predict_route_starlink", {
      origin: "LAX",
      destination: "ORD",
    });
    expect(text.indexOf("UA600")).toBeLessThan(text.indexOf("UA500"));
    expect(text).not.toContain("direct — baseline");
  });

  test("plan_starlink_itinerary and /api/plan-route name the logged nonstop", async () => {
    const { text } = await mcpTool(app, UA, "plan_starlink_itinerary", {
      origin: "SFO",
      destination: "EWR",
    });
    expect(text).toMatch(/Nonstop baseline\*\* \(UA10[01]\)/);
    expect(text).not.toContain("typical nonstop");

    const res = await app.dispatch(
      req("/api/plan-route?origin=SFO&destination=EWR", UA, {
        headers: { "x-forwarded-for": "127.0.0.1" },
      })
    );
    const body = (await res.json()) as { baseline: { flight_number: string | null } };
    expect(body.baseline.flight_number).toMatch(/^UA10[01]$/);
  });

  test("one end alone still reads the Starlink schedule only", async () => {
    const { text, isError } = await mcpTool(app, UA, "predict_route_starlink", { origin: "SFO" });
    expect(isError).toBe(false);
    expect(text).toContain("UA200");
    expect(text).not.toContain("UA100");
  });
});
