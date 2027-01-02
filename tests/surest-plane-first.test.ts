/**
 * Which of several flights with a Starlink plane on the chosen day comes first
 * in a route's list. They went by time of day alone, so a plane that is only
 * listed, or a 737 MAX 8 a day or two ahead (about two in three of those left
 * on a Starlink plane, ahead-shares.ts), could stand above a sure one.
 *
 * Every flight here is made up, and the clock is set.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { buildHubRouteBoard } from "../src/api/hub-route-board";
import {
  type RouteFlightBoard,
  type RouteFlightRow,
  buildRouteFlightBoard,
} from "../src/api/route-flights";
import { oddsCell } from "../src/components/route-flights-copy";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC } from "../src/database/sql/windows";
import { HISTORY_CEILING } from "../src/scripts/leg-estimate";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, bodyOf, makeFreshDb, utc } from "./helpers";

const NOW = utc("2026-12-29T15:00:00Z");
const TODAY = "2026-12-29";
const TOMORROW = "2026-12-30";
const DAY_AFTER = "2026-12-31";

/** In order of time: the first two are the doubtful ones. */
const FLIGHTS = [
  { fn: "UA601", tail: "N37601", type: "Boeing 737 MAX 8", hour: 20, wifi: "Starlink" },
  { fn: "UA602", tail: "N37602", type: "Boeing 737-800", hour: 21, wifi: null },
  { fn: "UA603", tail: "N37603", type: "Boeing 737-900", hour: 22, wifi: "Starlink" },
  { fn: "UA3604", tail: "N37604", type: "Embraer E175LR", hour: 23, wifi: "Starlink" },
] as const;

let db: Database;
let list: (date?: string) => RouteFlightBoard;
const numbers = (b: RouteFlightBoard) => b.flights.map((f) => f.flight_number);

beforeAll(() => {
  setSystemTime(new Date(NOW * 1000));
  db = makeFreshDb();
  const log = db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, 'SFO', 'SEA', ?, 1, ?, ?, ?, ?)`
  );
  for (const { fn, tail, type, hour, wifi } of FLIGHTS) {
    addPlane(db, tail, wifi, { aircraft: type });
    addFleet(db, tail, wifi ? "confirmed" : "unknown", { aircraftType: type, verifiedWifi: wifi });
    const day = utc("2026-12-29T00:00:00Z") + hour * 3600;
    // Only the flight that leaves second, on a listed plane, has one two days out.
    for (const n of [-5, -4, -3, -2, 0, 1, ...(fn === "UA602" ? [2] : [])]) {
      const at = day + n * DAY_SEC;
      const seen = Math.min(NOW, at);
      log.run(fn, departureLocalDate("SFO", at), tail, at, at + 2 * 3600, seen - DAY_SEC, seen);
      if (at > NOW) addFlight(db, tail, fn, "SFO", at, { arrivalAirport: "SEA", lastUpdated: NOW });
    }
  }
  const reader = createReaderFactory(db)("UA");
  list = (date) => buildRouteFlightBoard(AIRLINES.UA, reader, "SFO", "SEA", { date, nowSec: NOW });
});
afterAll(() => {
  setSystemTime();
  db.close();
});

describe("flights with a Starlink plane on the chosen day", () => {
  test("a day ahead: sure planes, then a type often swapped, then one only listed", () => {
    const board = list(TOMORROW);
    expect(board.flights.map((f) => f.assignment?.starlink)).toEqual([
      "verified",
      "verified",
      "verified",
      "listed",
    ]);
    // Among the sure ones the earlier leaves first: the E175's 99% against the
    // 737-900's 87% is no order that a list of times should follow.
    expect(numbers(board)).toEqual(["UA603", "UA3604", "UA601", "UA602"]);
  });

  test("a flight with no plane yet follows them all, even at the highest odds", () => {
    const { flights } = list(DAY_AFTER);
    expect(flights.map((f) => f.assignment?.starlink ?? f.probability)).toEqual([
      "listed",
      HISTORY_CEILING,
      HISTORY_CEILING,
      HISTORY_CEILING,
    ]);
    expect(flights[0].flight_number).toBe("UA602");
  });

  test("on Alaska's list a plain Starlink stands above one that is only likely", () => {
    const own = makeFreshDb();
    // An hour before the E175, whose whole type has Starlink.
    for (const [fn, tail, type, hour] of [
      ["AS295", "N295AK", "Boeing 737-900ER", 21],
      ["AS2016", "N655QX", "Embraer E175LR", 22],
    ] as const) {
      addPlane(own, tail, "Starlink", { aircraft: type, airline: "AS" });
      addFleet(own, tail, "confirmed", {
        aircraftType: type,
        verifiedWifi: "Starlink",
        airline: "AS",
      });
      for (const n of [-3, -2, 1]) {
        const at = utc("2026-12-29T00:00:00Z") + hour * 3600 + n * DAY_SEC;
        const seen = Math.min(NOW, at);
        own
          .query(
            `INSERT INTO flight_assignment_log
               (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
                starlink, departure_time, arrival_time, first_seen, last_seen)
             VALUES ('AS', ?, ?, 'SEA', 'BOI', ?, 1, ?, ?, ?, ?)`
          )
          .run(fn, departureLocalDate("SEA", at), tail, at, at + 5400, seen - DAY_SEC, seen);
      }
    }
    const on = { date: TOMORROW, nowSec: NOW };
    const reader = createReaderFactory(own);
    const want = ["AS2016 Starlink", "AS295 Likely"];
    const said = (r: RouteFlightRow) => `${r.flight_number} ${oddsCell(r)}`;
    const board = buildRouteFlightBoard(AIRLINES.AS, reader("AS"), "SEA", "BOI", on);
    expect(board.flights.map(said)).toEqual(want);
    const hub = buildHubRouteBoard(reader, "SEA", "BOI", on);
    expect(hub.rows.map((r) => said(r.row))).toEqual(want);
    own.close();
  });

  test("on the day itself the MAX 8 is as good as there: only the listed plane waits", () => {
    expect(numbers(list(TODAY))).toEqual(["UA601", "UA603", "UA3604", "UA602"]);
  });

  test("a plane read long ago is as sure as it was then, as on the flight's own page", async () => {
    // Told now, a MAX 8 leaving today is as good as there; told a day ago it was not.
    const day = `/api/route-flights?origin=SFO&destination=SEA&date=${TODAY}`;
    const sent = async () =>
      JSON.parse((await bodyOf(createApp(db), day, SITES.united.canonicalHost)).text)
        .flights as RouteFlightBoard["flights"];
    expect((await sent()).some((f) => f.assignment && "schedule_read_at" in f.assignment)).toBe(
      false
    );
    const read = NOW - 26 * 3600;
    db.query("UPDATE upcoming_flights SET last_updated = ? WHERE tail_number = 'N37601'").run(read);
    db.query(
      "UPDATE flight_assignment_log SET last_seen = ? WHERE tail_number = 'N37601' AND departure_time > ?"
    ).run(read, NOW);
    try {
      const flights = await sent();
      expect(flights.map((f) => f.flight_number)).toEqual(["UA603", "UA3604", "UA601", "UA602"]);
      expect(flights.map((f) => f.assignment?.schedule_read_at)).toEqual([
        undefined,
        undefined,
        read,
        undefined,
      ]);
      const hub = buildHubRouteBoard(createReaderFactory(db), "SFO", "SEA", {
        date: TODAY,
        nowSec: NOW,
      });
      expect(hub.rows.map((r) => r.row.flight_number)).toEqual(
        numbers({ flights } as RouteFlightBoard)
      );
    } finally {
      db.query("UPDATE upcoming_flights SET last_updated = ? WHERE tail_number = 'N37601'").run(
        NOW
      );
      db.query(
        "UPDATE flight_assignment_log SET last_seen = ? WHERE tail_number = 'N37601' AND departure_time > ?"
      ).run(NOW, NOW);
    }
  });

  test("with no day chosen each plane is for its own day, so the list keeps to the time", () => {
    const byTime = FLIGHTS.map((f) => f.fn);
    expect(numbers(list())).toEqual(byTime);
    const hub = buildHubRouteBoard(createReaderFactory(db), "SFO", "SEA", { nowSec: NOW });
    expect(hub.rows.map((r) => r.row.flight_number)).toEqual(byTime);
  });

  test("the planner's page and the hub's list keep that order", async () => {
    const want = ["UA603", "UA3604", "UA601", "UA602"];
    const path = `/route-planner?origin=SFO&destination=SEA&date=${TOMORROW}`;
    const { text } = await bodyOf(createApp(db), path, SITES.united.canonicalHost);
    const rows = text.split('<tr class="align-top">').slice(1);
    expect(rows.map((r) => r.match(/>(UA\d+)<\/a>/)?.[1])).toEqual(want);
    const hub = buildHubRouteBoard(createReaderFactory(db), "SFO", "SEA", {
      date: TOMORROW,
      nowSec: NOW,
    });
    expect(hub.rows.map((r) => r.row.flight_number)).toEqual(want);
  });

  test("the line above a dated list says so, on both sites, and an undated one's doesn't", async () => {
    const app = createApp(db);
    const united = SITES.united.canonicalHost;
    for (const [site, path] of [
      [united, "/route-planner?origin=SFO&destination=SEA&date="],
      [united, "/route-planner/SFO/SEA?date="],
      [SITES.airline.canonicalHost, "/routes/SFO-SEA?date="],
    ]) {
      const said = "past week, the surest Starlink planes first, then by odds.";
      expect((await bodyOf(app, path + TOMORROW, site)).text, path).toContain(said);
      const undated = (await bodyOf(app, path.replace(/.date=/, ""), site)).text;
      expect(undated, path).toContain("seen on this route in the past week, ");
      expect(undated, path).not.toContain("surest");
    }
  });
});
