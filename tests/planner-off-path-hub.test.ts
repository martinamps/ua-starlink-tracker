/**
 * With no nonstop to take, a hub past the detour bound is offered when it is the
 * quicker way. On 2 Jan 2027 the planner gave Columbus-Fort Myers one trip, by
 * Washington in 9.4 hours. It left out Chicago, 19 miles past the bound, where
 * two flights that our own pages answered "Yes" for made the trip in 6.3.
 *
 * Made-up numbers on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { planRoute } from "../src/scripts/starlink-predictor";
import { airportDistanceMiles, detourBoundMiles } from "../src/utils/airport-geo";
import { addFleet, addPlane, makeFreshDb, utc } from "./helpers";

const HOUR = 3600;
const DAY = 24 * HOUR;
const NOW = utc("2027-01-02T12:00:00Z");
const TOMORROW = "2027-01-03";
const TAIL = "N111UA";

let db: Database;

beforeEach(() => {
  setSystemTime(new Date(NOW * 1000));
  db = makeFreshDb();
  addPlane(db, TAIL, "Starlink", { aircraft: "Boeing 737-900" });
  addFleet(db, TAIL, "confirmed", { aircraftType: "Boeing 737-900" });
});
afterEach(() => {
  setSystemTime();
  db.close();
});

/** Flown on a Starlink plane each of the last six days and down for it on the
 * next two: `hour` after midnight UTC, for `hours`. */
function daily(fn: string, route: string, hour: number, hours: number) {
  const [from, to] = route.split("-") as [string, string];
  for (let d = -6; d <= 2; d++) {
    const dep = utc("2027-01-02T00:00:00Z") + d * DAY + hour * HOUR;
    db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
    ).run(
      fn,
      departureLocalDate(from, dep),
      from,
      to,
      TAIL,
      dep,
      dep + hours * HOUR,
      NOW - 7 * DAY,
      NOW - HOUR
    );
    if (d < 1) continue;
    db.query(
      `INSERT INTO upcoming_flights
         (tail_number, flight_number, departure_airport, arrival_airport, departure_time,
          arrival_time, last_updated, airline)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'UA')`
    ).run(TAIL, fn, from, to, dep, dep + hours * HOUR, NOW - HOUR);
  }
}

const plan = (from: string, to: string, more: { maxStops?: number } = {}) =>
  planRoute(createReaderFactory(db)("UA"), from, to, {
    targetDateUnix: utc(`${TOMORROW}T12:00:00Z`),
    ...more,
  });
const trips = (from: string, to: string, more: { maxStops?: number } = {}) =>
  plan(from, to, more).itineraries.map(
    (it) => `${it.via.join("-")} ${it.elapsed_hours?.toFixed(1)}`
  );

/** Miles by a hub over the straight line, and whether the bound lets it in. */
function detour(from: string, hub: string, to: string) {
  const miles = (a: string, b: string) => airportDistanceMiles(a, b) as number;
  const by = miles(from, hub) + miles(hub, to);
  return { times: by / miles(from, to), within: by <= detourBoundMiles(miles(from, to)) };
}

const byWashington = () => {
  daily("UA501", "CMH-IAD", 11, 1.5);
  daily("UA502", "IAD-RSW", 17.5, 2.9);
};
const byChicago = (onward = 13.7) => {
  daily("UA503", "CMH-ORD", 10.2, 1.5);
  daily("UA504", "ORD-RSW", onward, 2.8);
};

describe("Columbus-Fort Myers, with no nonstop", () => {
  test("Chicago is past the detour bound, and Washington isn't", () => {
    expect(detour("CMH", "ORD", "RSW").within).toBe(false);
    expect(detour("CMH", "ORD", "RSW").times).toBeLessThan(2);
    expect(detour("CMH", "IAD", "RSW").within).toBe(true);
  });

  test("the quicker trip by Chicago is offered with the one by Washington", () => {
    byWashington();
    byChicago();
    expect(trips("CMH", "RSW").sort()).toEqual(["IAD 9.4", "ORD 6.3"]);
  });

  test("and where there is no other, in place of a word that nothing connects", () => {
    byChicago();
    const { empty } = plan("CMH", "RSW");
    expect(empty).toBeNull();
    expect(trips("CMH", "RSW")).toEqual(["ORD 6.3"]);
  });

  test("one that is no quicker is not", () => {
    byWashington();
    byChicago(17.5);
    expect(trips("CMH", "RSW")).toEqual(["IAD 9.4"]);
  });

  test("nor one whose flights don't connect", () => {
    // 30 minutes after the landing, and the next day's 23.5 hours later.
    byChicago(12.2);
    expect(trips("CMH", "RSW")).toEqual([]);
  });

  test("nor any where a nonstop flies, or none but a nonstop is asked for", () => {
    byChicago();
    expect(trips("CMH", "RSW", { maxStops: 0 })).toEqual([]);
    daily("UA505", "CMH-RSW", 20, 2.6);
    expect(trips("CMH", "RSW")).toEqual([" 2.6"]);
  });
});

test("a hub that is the wrong way altogether is still left out", () => {
  expect(detour("CLE", "ORD", "PIT").times).toBeGreaterThan(2);
  daily("UA511", "CLE-ORD", 12, 1.3);
  daily("UA512", "ORD-PIT", 15, 1.4);
  expect(trips("CLE", "PIT")).toEqual([]);
});

test("a trip on the way that isn't sure stays beside it", () => {
  // Only the second flight by Washington is known, so that trip names no first.
  daily("UA502", "IAD-RSW", 17.5, 2.9);
  const before = trips("CMH", "RSW");
  byChicago();
  const after = trips("CMH", "RSW");
  expect(before.length).toBeGreaterThan(0);
  expect(after).toEqual(expect.arrayContaining([...before, "ORD 6.3"]));
});
