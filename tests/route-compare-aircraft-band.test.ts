/**
 * A nonstop pair's band comes from the aircraft that flew it, not the number.
 *
 * Seen live on 21 Dec: the hub compare priced United SFO-HNL at 36%-77%. The
 * 77% was United Express's share, credited because UA3907, a 3000-range
 * number, was on the pair, but UA3907 flew it on a 737 MAX 8 and no regional
 * jet flies the route. A number reads as most of its placed departures on the
 * pair flew; one no logged aircraft places keeps its band.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { compareRouteForAirline, observedSubfleets } from "../src/scripts/starlink-predictor";
import { addPlane, makeFreshDb } from "./helpers";

describe("route compare: the band of the aircraft seen on the pair", () => {
  const now = unixNow();
  let db: Database;
  const ua = () => createReaderFactory(db)("UA");

  function rostered(tail: string, type: string, fleet: string, starlink: boolean) {
    db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, fleet, first_seen_source,
         first_seen_at, last_seen_at, starlink_status, airline)
       VALUES (?, ?, ?, 'test', 1, 1, ?, 'UA')`
    ).run(tail, type, fleet, starlink ? "confirmed" : "negative");
    if (starlink) addPlane(db, tail, "Starlink", { aircraft: type });
  }

  function route(fn: string, o: string, d: string) {
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, 18000, ?, ?)`
    ).run(fn, o, d, now - 3 * DAY_SEC, now - DAY_SEC);
  }

  function logged(fn: string, tail: string, o: string, d: string, daysAgo: number) {
    const dep = now - daysAgo * DAY_SEC;
    db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
    ).run(fn, departureLocalDate(o, dep), o, d, tail, dep, dep + 5 * 3600, dep, dep);
  }

  beforeAll(() => {
    db = makeFreshDb();
    // Express 2 of 2 equipped, mainline 1 of 4: the bands read 100% and 25%.
    rostered("N101EX", "Embraer E175LR", "express", true);
    rostered("N102EX", "Embraer E175LR", "express", true);
    rostered("N201UA", "Boeing 737 MAX 9", "mainline", true);
    rostered("N202UA", "Boeing 737 MAX 8", "mainline", false);
    rostered("N203UA", "Boeing 777-222", "mainline", false);
    rostered("N204UA", "Boeing 757-224", "mainline", false);

    // SFO-HNL: two mainline numbers and a 3000-range one, all on mainline jets.
    route("UA638", "SFO", "HNL");
    route("UA300", "HNL", "SFO");
    route("UA3907", "SFO", "HNL");
    logged("UA638", "N201UA", "SFO", "HNL", 2);
    logged("UA300", "N203UA", "HNL", "SFO", 3);
    logged("UA3907", "N202UA", "SFO", "HNL", 20);
    // The same number elsewhere on a regional jet says nothing about this pair.
    logged("UA3907", "N101EX", "SFO", "RNO", 1);

    // SFO-RNO: a 3000-range number on its own band's aircraft.
    route("UA3907", "SFO", "RNO");
    // SFO-SBP: a mainline-range number flown by a regional jet.
    route("UA1200", "SFO", "SBP");
    logged("UA1200", "N102EX", "SFO", "SBP", 4);
    // SFO-PDX: a mainline number on mainline jets but for one swap.
    route("UA1300", "SFO", "PDX");
    for (const daysAgo of [2, 3, 5, 6]) logged("UA1300", "N201UA", "SFO", "PDX", daysAgo);
    logged("UA1300", "N101EX", "SFO", "PDX", 4);
    // SFO-SMF: a 5000-range number whose only aircraft we can't place.
    route("UA5100", "SFO", "SMF");
    logged("UA5100", "N999ZZ", "SFO", "SMF", 2);
    // SFO-MRY: a 5000-range number no logged aircraft places keeps its band.
    route("UA5500", "SFO", "MRY");
    route("UA1000", "SFO", "MRY");
  });
  afterAll(() => db.close());

  test("a 3000-range number flown by a 737 is mainline on that pair", () => {
    expect([...observedSubfleets(AIRLINES.UA, ua(), "SFO", "HNL")]).toEqual(["mainline"]);
    // Either way round.
    expect([...observedSubfleets(AIRLINES.UA, ua(), "HNL", "SFO")]).toEqual(["mainline"]);
  });

  test("a pair flown only by mainline jets gets no Express share", () => {
    const r = compareRouteForAirline(AIRLINES.UA, ua(), "SFO", "HNL");
    expect(r?.kind).toBe("observed_single");
    expect(r?.breakdown.map((b) => b.key)).toEqual(["mainline"]);
    expect(r?.probability).toBeCloseTo(0.25, 6);
    expect(r?.hi).toBeUndefined();
  });

  test("a number on its own band's aircraft keeps that band", () => {
    expect([...observedSubfleets(AIRLINES.UA, ua(), "SFO", "RNO")]).toEqual(["express"]);
  });

  test("a mainline-range number flown by a regional jet is Express on that pair", () => {
    expect([...observedSubfleets(AIRLINES.UA, ua(), "SFO", "SBP")]).toEqual(["express"]);
  });

  test("one swap doesn't add a band: the number reads as most of its departures flew", () => {
    expect([...observedSubfleets(AIRLINES.UA, ua(), "SFO", "PDX")]).toEqual(["mainline"]);
  });

  test("an aircraft we can't place leaves the number to its band", () => {
    expect([...observedSubfleets(AIRLINES.UA, ua(), "SFO", "SMF")]).toEqual(["express"]);
  });

  test("a number no logged aircraft places is read by its band", () => {
    expect([...observedSubfleets(AIRLINES.UA, ua(), "SFO", "MRY")].sort()).toEqual([
      "express",
      "mainline",
    ]);
    const r = compareRouteForAirline(AIRLINES.UA, ua(), "SFO", "MRY");
    expect(r?.kind).toBe("observed_mixed");
    expect(r?.lo).toBeCloseTo(0.25, 6);
    expect(r?.hi).toBeCloseTo(1, 6);
  });
});
