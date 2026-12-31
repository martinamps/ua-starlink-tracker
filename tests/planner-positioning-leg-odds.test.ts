/**
 * A partial itinerary's other leg is a flight that connects, at its own odds.
 * With none on record it stays "(any)", priced from the pair's logged
 * nonstops, not the fleet share.
 *
 * Seen live on 21 Dec: predict_flight_starlink UA929 (ORD→LHR, ~9%) offered
 * "UA3375 + any flight via EWR" at 50% of the trip on Starlink, pricing
 * EWR→LHR at the mainline share (~36%) while the route board listed its five
 * nonstops at 3-10%. The same leg priced UA47's, UA135's, UA219's and UA881's
 * alternatives. Pinned here on a seeded database.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { departureLocalDate } from "../src/database/assignment-log";
import { setMeta } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { loadFleetPriors, planRoute } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, makeFreshDb, mcpTool, req } from "./helpers";

const UA = SITES.united.canonicalHost;

describe("a connection's any-flight leg on a pair whose nonstops are logged", () => {
  const now = unixNow();
  const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
  const at = (offsetDays: number, hourZ = 14) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;
  let db: Database;
  let app: ReturnType<typeof createApp>;

  function log(fn: string, tail: string, dep: number, pair: [string, string], hours: number) {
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
  const positioningLegs = (origin: string, destination: string) =>
    planRoute(reader(), origin, destination, { maxStops: 2, maxItineraries: 5 })
      .itineraries.filter((it) => it.coverage === "partial")
      .flatMap((it) => it.legs.filter((l) => l.flight_number === "(any)"));
  /** The ORD-LHR flights leave this many hours after DEN-ORD lands, not the usual four. */
  const waitAtOrd = (hours: number) =>
    db
      .query(
        `UPDATE flight_assignment_log SET departure_time = departure_time + ?1,
           arrival_time = arrival_time + ?1
         WHERE departure_airport = 'ORD' AND arrival_airport = 'LHR'`
      )
      .run(hours * 3600);

  beforeAll(() => {
    db = makeFreshDb();
    addPlane(db, "N111UA", "Starlink", { aircraft: "Airbus A321-271NX" });
    addFleet(db, "N111UA", "confirmed", { aircraftType: "Airbus A321-271NX" });
    for (const tail of ["N222UA", "N223UA"]) {
      addFleet(db, tail, "negative", {
        aircraftType: "Boeing 767-322ER",
        verifiedWifi: "Viasat",
        verifiedAt: now - DAY_SEC,
      });
    }
    for (let d = -14; d <= -1; d++) {
      // DEN-ORD on a Starlink plane: the connection's Starlink leg.
      log("UA200", "N111UA", at(d, 14), ["DEN", "ORD"], 2.5);
      // ORD-LHR: two nonstops, never a Starlink plane.
      log("UA958", "N222UA", at(d, 22), ["ORD", "LHR"], 8);
      log("UA938", "N223UA", at(d, 23), ["ORD", "LHR"], 8);
    }
    addFlight(db, "N111UA", "UA200", "DEN", at(1, 14), { arrivalAirport: "ORD", lastUpdated: now });
    // One of three mainline planes: a fleet share near the live ~36%, far
    // above what ORD-LHR's nonstops fly at.
    setMeta(db, "mainlineTotal", 3, "UA");
    app = createApp(db);
  });

  test("the leg is the first flight that connects, at its own odds", () => {
    const [trip] = planRoute(reader(), "DEN", "LHR").itineraries;
    expect(trip.legs.map((l) => l.flight_number)).toEqual(["UA200", "UA958"]);
    expect(trip.coverage).toBe("partial");
    expect(trip.schedule).toBe("same_day");
    expect(trip.connection_minutes?.[0]).toBeGreaterThanOrEqual(60);
    expect(trip.legs[1].typical_departure).toBeDefined();
    expect(trip.legs[1].probability).toBeLessThan(0.1);
  });

  test("with none that connects, the leg reads the pair's nonstops, not the mainline share", () => {
    waitAtOrd(6);
    expect(loadFleetPriors(reader()).mainline).toBeGreaterThan(0.3);
    const legs = positioningLegs("DEN", "LHR").filter((l) => l.route === "ORD-LHR");
    expect(legs.length).toBeGreaterThan(0);
    for (const leg of legs) {
      expect(leg.method).toBe("route_nonstops");
      expect(leg.n_observations).toBeGreaterThan(0);
      expect(leg.probability).toBeLessThan(0.1);
    }
  });

  test("a pair with nothing logged keeps the fleet share", () => {
    // DEN-LHR via ORD flown the other way round: LHR-ORD has no logged nonstop.
    for (let d = -14; d <= -1; d++) log("UA201", "N111UA", at(d, 18), ["ORD", "DEN"], 2.5);
    addFlight(db, "N111UA", "UA201", "ORD", at(1, 18), { arrivalAirport: "DEN", lastUpdated: now });
    const legs = positioningLegs("LHR", "DEN").filter((l) => l.route === "LHR-ORD");
    expect(legs.length).toBeGreaterThan(0);
    for (const leg of legs) {
      expect(leg.method).toBe("fleet_prior_mainline");
      expect(leg.n_observations).toBe(0);
      expect(leg.probability).toBeCloseTo(loadFleetPriors(reader()).mainline, 6);
    }
  });

  test("plan_starlink_itinerary prices the ORD→LHR leg from its nonstops", async () => {
    const { text, isError } = await mcpTool(app, UA, "plan_starlink_itinerary", {
      origin: "DEN",
      destination: "LHR",
    });
    expect(isError).toBe(false);
    expect(text, text).toContain("position ORD→LHR (no connecting flight on record");
    expect(text, text).toContain("its nonstops average");
    expect(text).not.toMatch(/position ORD→LHR \(mainline, ~3\d%/);

    const res = await app.dispatch(
      req("/api/plan-route?origin=DEN&destination=LHR", UA, {
        headers: { "x-forwarded-for": "127.0.0.1" },
      })
    );
    const body = (await res.json()) as {
      itineraries: { legs: { flight_number: string; route: string; probability: number }[] }[];
    };
    const any = body.itineraries
      .flatMap((it) => it.legs)
      .filter((l) => l.flight_number === "(any)" && l.route === "ORD-LHR");
    expect(any.length).toBeGreaterThan(0);
    for (const l of any) expect(l.probability).toBeLessThan(0.1);
  });
});
