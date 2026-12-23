import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { archivePastDepartures, recordFirstFlights } from "../src/database/database";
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
const heard = (db: Database, flight: string, from: number, to: number, left = LEFT) =>
  db
    .query(
      "INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen) VALUES (?, ?, ?, ?)"
    )
    .run(flight, TAIL, left + from * HOUR, left + to * HOUR);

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
