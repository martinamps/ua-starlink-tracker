import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  ADSB_FLIGHT_DRAW_RETENTION_DAYS,
  pruneAdsbFlightDraws,
} from "../src/database/adsb-flight-draws";
import {
  archivePastDepartures,
  getFirstFlights,
  recordFirstFlights,
  setupTables,
} from "../src/database/database";
import { DAY_SEC } from "../src/database/sql/windows";
import { addFlight, makeFreshDb } from "./helpers";

const HOUR = 3600;
const NOW = Math.floor(Date.now() / 1000);
const TAIL = "N37601";
/** The flight's departure time; addFlight has it land three hours later. */
const LEFT = NOW - 2 * HOUR;

/** A plane found equipped yesterday, its next flight read `readAgo` seconds before departure. */
function setUp(
  flight = "UA1234",
  { airline = "UA", left = LEFT, readBefore = 4 * HOUR } = {}
): Database {
  const db = makeFreshDb();
  const found = new Date((left - DAY_SEC) * 1000).toISOString().slice(0, 10);
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES ('B737','Starlink','discovery','mainline',?,?,'United','mainline','Starlink',?)`
  ).run(found, TAIL, airline);
  // The pair is on the public schedule, so no ferry rule can abstain here.
  db.query(
    "INSERT INTO bts_monthly_routes (month, origin, dest, performed) VALUES ('2026-08', 'ORD', 'EWR', 90)"
  ).run();
  addFlight(db, TAIL, flight, "ORD", left, { airline, lastUpdated: left - readBefore });
  return db;
}

/** The plane was heard in the air under `flight`, over these hours after LEFT. */
const heard = (db: Database, flight: string, from: number, to: number, left = LEFT, tail = TAIL) =>
  db
    .query(
      "INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen) VALUES (?, ?, ?, ?)"
    )
    .run(flight, tail, left + from * HOUR, left + to * HOUR);

const recorded = (db: Database, now = NOW) =>
  recordFirstFlights(db, now).map((f) => `${f.tail_number} ${f.flight_number}`);

describe("a first flight is claimed once the plane is known to have made it", () => {
  test("not from the schedule alone; then from the first sighting under its number", () => {
    const db = setUp();
    expect(recorded(db)).toEqual([]);
    heard(db, "UA1234", 0.3, 0.5);
    expect(recorded(db)).toEqual([`${TAIL} UA1234`]);
    expect(recorded(db)).toEqual([]);
    db.close();
  });

  test("not by a plane swapped off it, nor its next flight in its place", () => {
    const db = setUp();
    archivePastDepartures(db, NOW);
    heard(db, "UA555", 0.2, 1.5);
    expect(recorded(db)).toEqual([]);
    // The next read has the plane's real flights.
    db.query("DELETE FROM upcoming_flights WHERE tail_number = ?").run(TAIL);
    addFlight(db, TAIL, "UA777", "ORD", LEFT + HOUR, { lastUpdated: NOW });
    expect(recorded(db)).toEqual([]);
    db.close();
  });

  test("not from the number's later leg, on a plane that joined it there", () => {
    const db = setUp();
    heard(db, "UA1234", 3.5, 5);
    expect(recorded(db, LEFT + 6 * HOUR)).toEqual([]);
    db.close();
  });

  test("an Express flight, stored as its operator spells it, is matched to the sighting", () => {
    const db = setUp("SKW5201");
    heard(db, "UA5201", 0.3, 0.5);
    expect(recorded(db)).toEqual([`${TAIL} SKW5201`]);
    db.close();
  });

  test.each(["UA", "HA"])("%s: from a schedule read after departure that lists it still", (a) => {
    const before = setUp(`${a}1234`, { airline: a, readBefore: 1 });
    expect(recorded(before)).toEqual([]);
    before.close();
    const after = setUp(`${a}1234`, { airline: a, readBefore: 0 });
    expect(recorded(after)).toEqual([`${TAIL} ${a}1234`]);
    after.close();
  });
});

describe("a first flight that a later sighting contradicts is taken back", () => {
  const LONG_AGO = NOW - 3 * DAY_SEC;

  const store = (db: Database, flight: string, left: number, tail = TAIL) =>
    db
      .query(
        `INSERT INTO first_flights (tail_number, airline, flight_number, origin, destination, departed_at, recorded_at)
         VALUES (?, 'UA', ?, 'ORD', 'EWR', ?, ?)`
      )
      .run(tail, flight, left, left + 60);

  /** The claim as the job stored it before it asked for a sighting. */
  function claimed(flight = "UA1234"): Database {
    const db = setUp(flight, { left: LONG_AGO });
    archivePastDepartures(db, NOW);
    store(db, flight, LONG_AGO);
    return db;
  }
  const kept = (db: Database) => getFirstFlights(db, [TAIL], "UA").map((f) => f.flight_number);

  test("the plane flew another number at that time: hidden, and no later flight takes its place", () => {
    const db = claimed();
    heard(db, "UA555", 0.2, 1.5, LONG_AGO);
    expect(recorded(db)).toEqual([]);
    expect(kept(db)).toEqual([]);
    // The row stays, with the time it was taken back, so it can be shown again.
    expect(db.query("SELECT flight_number, withdrawn_at FROM first_flights").all()).toEqual([
      { flight_number: "UA1234", withdrawn_at: NOW },
    ]);
    db.query("DELETE FROM upcoming_flights WHERE tail_number = ?").run(TAIL);
    addFlight(db, TAIL, "UA777", "ORD", LONG_AGO + DAY_SEC, { lastUpdated: NOW });
    expect(recorded(db)).toEqual([]);
    db.close();
  });

  const stays: [string, string, [string, number, number][]][] = [
    ["nothing was heard of the plane", "UA1234", []],
    ["it was heard on the flight", "UA1234", [["UA1234", 0.2, 2.5]]],
    ["an Express flight was heard under United's number", "SKW5201", [["UA5201", 0.2, 1]]],
    [
      "it came in late and then flew it",
      "UA1234",
      [
        ["UA555", -2, 0.5],
        ["UA1234", 1.5, 4],
      ],
    ],
    ["another number only hours later", "UA1234", [["UA555", 5, 7]]],
    [
      "its callsign had a letter in it, which the sweep never keeps",
      "OO5786",
      [["UA5422", -1.3, 0.3]],
    ],
  ];
  test.each(stays)("kept: %s", (_, flight, sightings) => {
    const db = claimed(flight);
    for (const [fn, from, to] of sightings) heard(db, fn, from, to, LONG_AGO);
    recordFirstFlights(db, NOW);
    expect(kept(db)).toEqual([flight]);
    db.close();
  });

  test("not within its first day, while the flight may only be late", () => {
    const db = claimed();
    heard(db, "UA555", 0.2, 1.5, LONG_AGO);
    recordFirstFlights(db, LONG_AGO + 23 * HOUR);
    expect(kept(db)).toEqual(["UA1234"]);
    recordFirstFlights(db, LONG_AGO + 25 * HOUR);
    expect(kept(db)).toEqual([]);
    db.close();
  });

  test("not as its sightings expire, its own flight's before the next one's", () => {
    const db = makeFreshDb();
    const left = NOW - 80 * DAY_SEC;
    store(db, "SKW5496", left);
    heard(db, "UA5496", 0.2, 0.8, left);
    heard(db, "UA5311", 1.8, 3.3, left);
    const expiry = left + ADSB_FLIGHT_DRAW_RETENTION_DAYS * DAY_SEC;
    for (let t = expiry - HOUR; t < expiry + 5 * HOUR; t += HOUR / 12) {
      pruneAdsbFlightDraws(db, t);
      recordFirstFlights(db, t);
    }
    expect(kept(db)).toEqual(["SKW5496"]);
    db.close();
  });

  test("not when far more are contradicted at once than swaps explain", () => {
    const takenBack = (planes: number) => {
      const db = makeFreshDb();
      const tails = Array.from({ length: planes }, (_, i) => `N${37600 + i}`);
      for (const tail of tails) {
        store(db, "UA1234", LONG_AGO, tail);
        heard(db, "UA555", 0.2, 1.5, LONG_AGO, tail);
      }
      recordFirstFlights(db, NOW);
      const left = getFirstFlights(db, tails, "UA").length;
      db.close();
      return planes - left;
    };
    expect(takenBack(10)).toBe(10);
    expect(takenBack(11)).toBe(0);
  });

  test("one claimed again by no later run, though the schedule still lists the flight", () => {
    // Read after its time still on the flight, then swapped, and not read again.
    const left = NOW - 26 * HOUR;
    const db = setUp("UA1234", { left, readBefore: -300 });
    archivePastDepartures(db, left + 360);
    heard(db, "UA555", 1, 2.5, left);
    const claims: string[] = [];
    for (let t = left + 600; t <= NOW; t += 300) claims.push(...recorded(db, t));
    expect(claims).toEqual([`${TAIL} UA1234`]);
    expect(kept(db)).toEqual([]);
    db.close();
  });

  test("a database from before the mark gains the column and keeps its claims", () => {
    const db = makeFreshDb();
    db.exec("ALTER TABLE first_flights DROP COLUMN withdrawn_at");
    store(db, "UA1234", LONG_AGO);
    setupTables(db);
    expect(kept(db)).toEqual(["UA1234"]);
    db.close();
  });
});
