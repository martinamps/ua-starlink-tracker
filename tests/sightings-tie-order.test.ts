/**
 * Log rows stamped in one pass tie on last_seen and first_seen: every leg of a
 * flight read together, and a swap's two tails logged at the same moment. The
 * readers once ranked by those stamps alone, so tied rows came back in
 * whatever order SQLite walked the log, and that order picked the lead leg and
 * the plane a tie names. A separate check reversed the ties on a seeded log
 * and 23 public answers changed. Pinned here: the same rows read through a log
 * whose key walks them in reverse give the same rows and the same answers.
 */

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import { migrate } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { flightDateWindow } from "../src/utils/airport-tz";
import { addFleet, addPlane, makeFreshDb, mcpTool } from "./helpers";

const UA = "unitedstarlinktracker.com";
const HUB = "airlinestarlinktracker.com";
const PK = "PRIMARY KEY (airline, flight_number, dep_date, departure_airport, tail_number)";

/** A migrated database whose log key walks a flight's rows newest date,
 * airport and tail first: the reverse of the stock key for every tie. */
function reversedDb(): Database {
  const stock = makeFreshDb();
  const ddl = (
    stock.query("SELECT sql FROM sqlite_master WHERE name = 'flight_assignment_log'").get() as {
      sql: string;
    }
  ).sql;
  stock.close();
  if (!ddl.includes(PK)) throw new Error("the log's key changed; update this test");
  const db = new Database(":memory:");
  db.exec(
    ddl.replace(
      PK,
      "PRIMARY KEY (airline, flight_number, dep_date DESC, departure_airport DESC, tail_number DESC)"
    )
  );
  migrate(db);
  return db;
}

const now = unixNow();
const tomorrow = Math.floor(now / DAY_SEC) * DAY_SEC + DAY_SEC;
const date = departureLocalDate("SLC", tomorrow + 15 * 3600);
const seenAt = now - 3600;

const TAILS = ["N37501", "N37502", "N37503"];

/** Two flights logged in one pass each: UA1810's two legs on one plane, whose
 * airports sort opposite to their times, and UA5521's one departure with two
 * planes logged at the same moment. */
function seed(db: Database): void {
  for (const t of TAILS) {
    addPlane(db, t, "Starlink", { aircraft: "Boeing 737-900" });
    addFleet(db, t, "confirmed", { aircraftType: "Boeing 737-924ER" });
  }
  const log = (fn: string, o: string, d: string, tail: string, dep: number) =>
    db
      .query(
        `INSERT INTO flight_assignment_log
           (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
            starlink, departure_time, arrival_time, first_seen, last_seen)
         VALUES ('UA', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
      )
      .run(fn, departureLocalDate(o, dep), o, d, tail, dep, dep + 3 * 3600, seenAt - 3600, seenAt);
  log("UA1810", "SLC", "IAD", TAILS[0], tomorrow + 15 * 3600);
  log("UA1810", "IAD", "BOS", TAILS[0], tomorrow + 20 * 3600);
  log("UA5521", "DEN", "MSN", TAILS[1], tomorrow + 16 * 3600);
  log("UA5521", "DEN", "MSN", TAILS[2], tomorrow + 16 * 3600);
}

describe("tied log rows read the same whatever order the log is walked in", () => {
  let stock: Database;
  let reversed: Database;

  beforeAll(() => {
    setAssignmentFetcher(async () => []);
    stock = makeFreshDb();
    reversed = reversedDb();
    seed(stock);
    seed(reversed);
  });
  afterAll(() => setAssignmentFetcher(null));

  test("the reversed key does walk the ties the other way", () => {
    const walk = (db: Database) =>
      db
        .query(
          `SELECT departure_airport, tail_number FROM flight_assignment_log
           WHERE airline = 'UA' AND flight_number IN ('UA1810', 'UA5521')`
        )
        .all();
    expect(walk(reversed)).not.toEqual(walk(stock));
  });

  test("each reader returns the same rows in the same order", () => {
    const window = flightDateWindow(date, now);
    if (!window) throw new Error("no window for tomorrow");
    const reads = (db: Database) => {
      const r = createReaderFactory(db)("UA");
      return ["UA1810", "UA5521"].map((fn) => ({
        sightings: r.getListedSightings([fn], window.queryStart, window.queryEnd + 36 * 3600),
        logged: r.getLoggedAircraft([fn], date),
        sighted: r.getSightedAircraft([fn], date),
        times: r.getLoggedDepartureTimes([fn], date, date),
        flagged: r.getFlaggedLogRows([fn], date),
        day: r.getListedSightingsBetween(window.queryStart, window.queryEnd + 36 * 3600),
        departures: r.getLoggedDepartures(date),
      }));
    };
    const a = reads(stock);
    expect(reads(reversed)).toEqual(a);
    const [legs, swap] = a.map((x) => x.sightings);
    expect(legs).toHaveLength(2);
    expect(legs[0].last_updated).toBe(legs[1].last_updated);
    expect(swap).toHaveLength(2);
    expect(swap[0].last_updated).toBe(swap[1].last_updated);
  });

  test("the flight check, the any-airline check and the assistant tool answer alike", async () => {
    const answers = async (db: Database) => {
      const app = createApp(db);
      const out: string[] = [];
      for (const fn of ["UA1810", "UA5521"]) {
        const q = `flight_number=${fn}&date=${date}`;
        for (const [path, host] of [
          [`/api/check-flight?${q}`, UA],
          [`/api/check-flight?${q}`, HUB],
          [`/api/check-any-flight?${q}`, HUB],
        ]) {
          const res = await app.dispatch(
            new Request(`https://${host}${path}`, { headers: { host } })
          );
          out.push(`${res.status} ${await res.text()}`);
        }
        out.push(
          JSON.stringify(await mcpTool(app, HUB, "check_flight", { flight_number: fn, date }))
        );
      }
      return out;
    };
    const a = await answers(stock);
    expect(await answers(reversed)).toEqual(a);
    expect(a.some((b) => b.includes('"hasStarlink":true'))).toBe(true);
  });
});
