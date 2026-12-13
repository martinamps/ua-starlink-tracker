/**
 * A number that flies two legs in a day (SLC→IAD→BOS) lists them in the order
 * they fly. The readers hand legs back in their own orders: the schedule by
 * when each plane was last read, the flight log newest first and then by its
 * key, which puts IAD→BOS before SLC→IAD. The assistant tool printed them that
 * way while the API sorted its own copy; every list now goes through one rule
 * (src/utils/leg-order.ts).
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { flightDayLegs } from "../src/api/check-flight-core";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { flyingOrder, inFlyingOrder } from "../src/utils/leg-order";
import { addFleet, addFlight, addPlane, jsonOf, makeFreshDb, mcpTool } from "./helpers";

const UA = "unitedstarlinktracker.com";
const HUB = "airlinestarlinktracker.com";

const now = unixNow();
const tomorrow = Math.floor(now / DAY_SEC) * DAY_SEC + DAY_SEC;
const FIRST = tomorrow + 15 * 3600;
const SECOND = tomorrow + 20 * 3600;
const date = departureLocalDate("SLC", FIRST);
const seenAt = now - 3600;

/** The airports a text or body names, in the order it names them. */
const airports = (s: string) => [...s.matchAll(/SLC|IAD|BOS/g)].map((m) => m[0]);
const IN_ORDER = ["SLC", "IAD", "IAD", "BOS"];

function starlinkPlane(db: Database, tail: string): void {
  addPlane(db, tail, "Starlink", { aircraft: "Boeing 737-900" });
  addFleet(db, tail, "confirmed", { aircraftType: "Boeing 737-924ER" });
}

/** One log row, as a lookup that read both legs in one pass stores it. */
function logLeg(
  db: Database,
  fn: string,
  from: string,
  to: string,
  tail: string,
  dep: number,
  starlink: number
): void {
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen, looked_up)
     VALUES ('UA', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
  ).run(
    fn,
    departureLocalDate(from, dep),
    from,
    to,
    tail,
    starlink,
    dep,
    dep + 3 * 3600,
    seenAt - 3600,
    seenAt
  );
}

describe("the order rule", () => {
  test("departure time first, an untimed leg last, ties by airports", () => {
    const legs = [
      { origin: "IAD", destination: "BOS", departure_time: null, tail: "N2" },
      { departure_airport: "IAD", arrival_airport: "BOS", departure_time: 200, tail_number: "N1" },
      { departure_airport: "SLC", arrival_airport: "IAD", departure_time: 100, tail_number: "N1" },
      { departure_airport: "DEN", arrival_airport: "MSN", departure_time: 200, tail_number: "N3" },
      { departure_airport: "DEN", arrival_airport: "MSN", departure_time: 200, tail_number: "N0" },
    ];
    const order = (xs: typeof legs) =>
      inFlyingOrder(xs).map((l) => `${l.departure_airport ?? l.origin}/${l.tail_number ?? l.tail}`);
    expect(order(legs)).toEqual(["SLC/N1", "DEN/N3", "DEN/N0", "IAD/N1", "IAD/N2"]);
    // Two planes on one departure keep the order the reader ranked them in.
    expect(order([...legs].reverse())).toEqual(["SLC/N1", "DEN/N0", "DEN/N3", "IAD/N1", "IAD/N2"]);
    expect(flyingOrder(legs[3], legs[4])).toBe(0);
  });
});

describe("a through flight's legs list in the order they fly", () => {
  let logged: Database;
  let scheduled: Database;

  beforeAll(() => {
    setAssignmentFetcher(async () => []);
    setRouteFetcher(async () => []);
    // Both legs read in one pass: the log's stamps tie, and its key puts IAD first.
    logged = makeFreshDb();
    starlinkPlane(logged, "N37501");
    logLeg(logged, "UA1810", "SLC", "IAD", "N37501", FIRST, 1);
    logLeg(logged, "UA1810", "IAD", "BOS", "N37501", SECOND, 1);
    // A plane change at IAD, the second plane read more recently than the first.
    scheduled = makeFreshDb();
    starlinkPlane(scheduled, "N37502");
    starlinkPlane(scheduled, "N37503");
    addFlight(scheduled, "N37502", "UA1810", "SLC", FIRST, {
      arrivalAirport: "IAD",
      lastUpdated: seenAt - 600,
    });
    addFlight(scheduled, "N37503", "UA1810", "IAD", SECOND, {
      arrivalAirport: "BOS",
      lastUpdated: seenAt,
    });
  });
  afterAll(() => {
    setAssignmentFetcher(null);
    setRouteFetcher(null);
  });

  const q = `flight_number=UA1810&date=${date}`;

  for (const [name, db] of [
    ["logged in one pass", () => logged],
    ["held in the schedule", () => scheduled],
  ] as const) {
    test(`${name}: the assistant tool`, async () => {
      const { text } = await mcpTool(createApp(db()), HUB, "check_flight", {
        flight_number: "UA1810",
        date,
      });
      expect(text).toContain("Yes!");
      expect(airports(text)).toEqual(IN_ORDER);
    });

    test(`${name}: the flight checks' flights`, async () => {
      const app = createApp(db());
      for (const [path, host] of [
        [`/api/check-flight?${q}`, HUB],
        [`/api/check-any-flight?${q}`, HUB],
      ] as const) {
        const body = await jsonOf(app, path, host);
        expect(body.hasStarlink).toBe(true);
        expect(
          body.flights.map(
            (f: { departure_airport: string; arrival_airport: string }) =>
              `${f.departure_airport}>${f.arrival_airport}`
          )
        ).toEqual(["SLC>IAD", "IAD>BOS"]);
      }
    });
  }

  test("held in the schedule: the airline site's own check", async () => {
    const body = await jsonOf(createApp(scheduled), `/api/check-flight?${q}`, UA);
    expect(body.hasStarlink).toBe(true);
    expect(airports(JSON.stringify(body.flights))).toEqual(IN_ORDER);
  });

  test("the day's legs a page tells apart, a logged leg beside a scheduled one", () => {
    const db = makeFreshDb();
    starlinkPlane(db, "N37504");
    addFleet(db, "N37505", "negative", { aircraftType: "Boeing 737-924ER" });
    // The first leg's plane is one we don't list, so only the log holds it.
    logLeg(db, "UA1810", "SLC", "IAD", "N37505", FIRST, 0);
    addFlight(db, "N37504", "UA1810", "IAD", SECOND, {
      arrivalAirport: "BOS",
      lastUpdated: seenAt,
    });
    const legs = flightDayLegs(AIRLINES.UA, createReaderFactory(db)("UA"), "UA1810", date, now);
    expect(legs.map((l) => `${l.origin}>${l.destination}`)).toEqual(["SLC>IAD", "IAD>BOS"]);
  });
});
