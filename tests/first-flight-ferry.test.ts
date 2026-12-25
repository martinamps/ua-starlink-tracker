import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { logFlightAssignments } from "../src/database/assignment-log";
import {
  archivePastDepartures,
  getFirstFlights,
  recordFirstFlights,
} from "../src/database/database";
import { DAY_SEC } from "../src/database/sql/windows";
import { addFlight, makeFreshDb } from "./helpers";

const HOUR = 3600;
const NOW = Math.floor(Date.now() / 1000);

describe("a mainline ferry is no first flight, whatever its airports", () => {
  // As recorded in December 2026, each the plane's "first Starlink flight".
  const FERRIES: [string, string, string, string][] = [
    ["N54323", "UAL4214", "XFW", "EDI"],
    ["N78003", "UAL3872", "XMN", "SFO"],
    ["N14577", "UAL4213", "BFM", "TPA"],
    ["N78013", "UAL3908", "SAT", "SFO"],
  ];
  // The other thirteen of that fortnight. N690SK's is put under a United number
  // here, as a partner's flight with a letter in its callsign can be.
  const FLOWN: [string, string, string, string][] = [
    ["N973SW", "SKW5201", "MKE", "ORD"],
    ["N963SW", "OO5496", "ORD", "SBN"],
    ["N37257", "UAL1307", "EWR", "ATL"],
    ["N47340", "UAL2403", "IAD", "PSP"],
    ["N759EV", "SKW5726", "ORD", "TYS"],
    ["N37510", "UAL1548", "ORD", "IAH"],
    ["N37324", "UAL325", "MCO", "LAX"],
    ["N17300", "UAL783", "DEN", "MEX"],
    ["N690SK", "UA4601", "STL", "ORD"],
    ["N37325", "UAL693", "JAX", "IAH"],
    ["N47412", "UAL1987", "EWR", "CUN"],
    ["N37449", "UAL1661", "IAD", "PUJ"],
    ["N17422", "UAL476", "AUS", "DEN"],
  ];
  const EXPRESS = new Set(["N973SW", "N963SW", "N759EV", "N690SK"]);
  const FOUND_AT = Math.floor(NOW / DAY_SEC) * DAY_SEC - 2 * DAY_SEC;

  /** The plane found equipped two days ago, and its pair on the public schedule. */
  function found(db: Database, tail: string, origin = "SAT", dest = "SFO") {
    const fleet = EXPRESS.has(tail) ? "express" : "mainline";
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
       VALUES ('B777','Starlink','discovery',?,?,?,'United',?,'Starlink','UA')`
    ).run(fleet, new Date(FOUND_AT * 1000).toISOString().slice(0, 10), tail, fleet);
    db.query(
      "INSERT INTO bts_monthly_routes (month, origin, dest, performed) VALUES ('2026-08', ?, ?, 90)"
    ).run(origin, dest);
  }

  /** The schedule read `at` lists the plane on `flight`, as the flight updater stores it. */
  function listed(
    db: Database,
    tail: string,
    flight: string,
    from: string,
    to: string,
    at: number
  ) {
    addFlight(db, tail, flight, from, at, { arrivalAirport: to, lastUpdated: at });
    logFlightAssignments(
      db,
      "UA",
      tail,
      [
        {
          flight_number: flight,
          departure_airport: from,
          arrival_airport: to,
          departure_time: at,
          arrival_time: at + 3 * HOUR,
        },
      ],
      at
    );
  }

  test("the four of December are not claimed; the thirteen others are", () => {
    const db = makeFreshDb();
    for (const [tail, flight, from, to] of [...FERRIES, ...FLOWN]) {
      found(db, tail, from, to);
      listed(db, tail, flight, from, to, FOUND_AT + 5 * HOUR);
    }
    expect(
      recordFirstFlights(db, NOW)
        .map((f) => f.tail_number)
        .sort()
    ).toEqual(FLOWN.map(([tail]) => tail).sort());
    db.close();
  });

  test("those already stored are hidden, and stay stored", () => {
    const db = makeFreshDb();
    for (const [tail, flight, from, to] of [...FERRIES, ...FLOWN]) {
      found(db, tail, from, to);
      db.query(
        `INSERT INTO first_flights (tail_number, airline, flight_number, origin, destination, departed_at, recorded_at)
         VALUES (?, 'UA', ?, ?, ?, ?, ?)`
      ).run(tail, flight, from, to, FOUND_AT + 5 * HOUR, FOUND_AT + 5 * HOUR);
    }
    const tails = [...FERRIES, ...FLOWN].map(([tail]) => tail);
    expect(
      getFirstFlights(db, tails, "UA")
        .map((f) => f.tail_number)
        .sort()
    ).toEqual(FLOWN.map(([tail]) => tail).sort());
    expect(db.query("SELECT COUNT(*) AS n FROM first_flights").get()).toEqual({ n: 17 });
    db.close();
  });

  test("the plane's first flight with passengers is claimed after its ferries, also once those are gone from the schedule", () => {
    for (const cleared of [false, true]) {
      const db = makeFreshDb();
      found(db, "N54323", "EWR", "SFO");
      listed(db, "N54323", "UAL4214", "XFW", "EDI", FOUND_AT + 2 * HOUR);
      listed(db, "N54323", "UAL4214", "EDI", "BGR", FOUND_AT + 6 * HOUR);
      archivePastDepartures(db, NOW);
      expect(recordFirstFlights(db, NOW)).toEqual([]);
      if (cleared) db.query("DELETE FROM upcoming_flights").run();
      listed(db, "N54323", "UAL1234", "EWR", "SFO", FOUND_AT + 20 * HOUR);
      listed(db, "N54323", "UAL555", "SFO", "ORD", FOUND_AT + 26 * HOUR);
      expect(recordFirstFlights(db, NOW).map((f) => f.flight_number)).toEqual(["UAL1234"]);
      db.close();
    }
  });

  test("an earlier departure on an ordinary number still vetoes, and so does one we can't name", () => {
    for (const named of [true, false]) {
      const db = makeFreshDb();
      found(db, "N78013");
      listed(db, "N78013", "UAL3908", "SAT", "SFO", FOUND_AT + 2 * HOUR);
      listed(db, "N78013", "UAL200", "SFO", "SAT", FOUND_AT + 8 * HOUR);
      archivePastDepartures(db, NOW);
      db.query("DELETE FROM upcoming_flights").run();
      if (!named) db.query("DELETE FROM flight_assignment_log WHERE flight_number = 'UA200'").run();
      listed(db, "N78013", "UAL1234", "SAT", "SFO", FOUND_AT + 20 * HOUR);
      expect(recordFirstFlights(db, NOW)).toEqual([]);
      db.close();
    }
  });

  // UA3010 is real: it took UA875's passengers on from Fairbanks on 9 December 2026.
  for (const flight of ["UA3000", "UAL3010", "UAL3099"]) {
    test(`a replacement flight, ${flight}, carries passengers: it is the first, and the next one isn't`, () => {
      const db = makeFreshDb();
      found(db, "N37599", "FAI", "SFO");
      listed(db, "N37599", flight, "FAI", "SFO", FOUND_AT + 2 * HOUR);
      listed(db, "N37599", "UAL1234", "SFO", "ORD", FOUND_AT + 20 * HOUR);
      archivePastDepartures(db, NOW);
      expect(recordFirstFlights(db, NOW).map((f) => f.flight_number)).toEqual([flight]);
      expect(getFirstFlights(db, ["N37599"], "UA").map((f) => f.flight_number)).toEqual([flight]);
      db.close();
    });
  }

  test("one that left before we could claim it vetoes the next flight, as any other does", () => {
    const db = makeFreshDb();
    found(db, "N37599", "SFO", "ORD");
    listed(db, "N37599", "UAL3010", "FAI", "SFO", FOUND_AT + 2 * HOUR);
    archivePastDepartures(db, NOW);
    db.query("DELETE FROM upcoming_flights").run();
    listed(db, "N37599", "UAL1234", "SFO", "ORD", FOUND_AT + 20 * HOUR);
    expect(recordFirstFlights(db, NOW)).toEqual([]);
    db.close();
  });

  test("the ferry numbers run from 3100 to 6999", () => {
    for (const flight of ["UA3100", "UAL3100", "UAL4300", "UAL6999"]) {
      const db = makeFreshDb();
      found(db, "N37599");
      listed(db, "N37599", flight, "SAT", "SFO", FOUND_AT + 2 * HOUR);
      expect(recordFirstFlights(db, NOW)).toEqual([]);
      db.close();
    }
  });
});
