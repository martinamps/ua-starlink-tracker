/**
 * A Hawaiian Airbus on an Alaska number reads alike in every answer, whoever
 * logged it. The updater's poll of the plane stores its leg under HA, a look-up
 * of AS810 under AS, and the plane's listing is HA's. While the look-up was the
 * newer of the two, the route list said "No Starlink" where the flight page
 * and the hub said yes.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { departureLocalDate } from "../src/database/assignment-log";
import { utcDay } from "../src/database/chart-bounds";
import { routeHasData, updateFlights } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeSyntheticDb, readableText, req, withDay } from "./helpers";

const NOON = Date.parse(`${utcDay()}T12:00:00Z`);
const now = NOON / 1000;
const DEP = now + 20 * 3600;
const DAY = departureLocalDate("SEA", DEP);
const AIRBUS = "N380HA";

beforeAll(() => {
  setSystemTime(new Date(NOON));
  setAssignmentFetcher(async () => {
    throw new Error("no outside requests in tests");
  });
});
afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
});

let db: Database;
beforeEach(() => {
  db = makeSyntheticDb();
  addPlane(db, AIRBUS, "Starlink", { airline: "HA", aircraft: "Airbus A330-243" });
  addFleet(db, AIRBUS, "confirmed", {
    airline: "HA",
    aircraftType: "Airbus A330-243",
    verifiedWifi: "Starlink",
    verifiedAt: now,
  });
});

const leg = (flight_number: string, from: string, to: string, departure_time: number) => ({
  flight_number,
  departure_airport: from,
  arrival_airport: to,
  departure_time,
  arrival_time: departure_time + 6 * 3600,
});

/** The updater's read of one plane's whole schedule, `ago` seconds back. */
function polled(tail: string, legs: ReturnType<typeof leg>[], ago: number) {
  setSystemTime(new Date(NOON - ago * 1000));
  updateFlights(db, tail, legs);
  setSystemTime(new Date(NOON));
}

/** A reader's look-up of AS810 naming the plane, `ago` seconds back. */
function lookedUp(tail: string, ago: number) {
  const seen = { tail_number: tail, origin: "SEA", destination: "HNL" };
  const times = { departure_time: DEP, arrival_time: DEP + 6 * 3600 };
  createReaderFactory(db)("AS").logResolvedAssignments("AS810", [{ ...seen, ...times }], now - ago);
}

function listed() {
  const reader = createReaderFactory(db)("AS");
  const board = buildRouteFlightBoard(AIRLINES.AS, reader, "SEA", "HNL", { nowSec: now });
  return board.flights.find((f) => f.flight_number === "AS810")?.assignment ?? null;
}

const get = (host: string, path: string) =>
  createApp(db).dispatch(
    req(path, host, {
      headers: { Accept: path.startsWith("/api/") ? "application/json" : "text/html" },
    })
  );
const pageText = async (host: string, path: string) => {
  const res = await get(host, path);
  expect(res.status).toBe(200);
  return readableText(await res.text());
};

const AS_HOST = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;

describe("a Hawaiian plane on an Alaska number", () => {
  const orders: [string, () => void][] = [
    ["only the plane's own poll", () => polled(AIRBUS, [leg("AS810", "SEA", "HNL", DEP)], 60)],
    [
      "a look-up after the poll",
      () => {
        polled(AIRBUS, [leg("AS810", "SEA", "HNL", DEP)], 3600);
        lookedUp(AIRBUS, 60);
      },
    ],
    ["only a look-up", () => lookedUp(AIRBUS, 60)],
  ];
  for (const [order, seed] of orders) {
    test(`Starlink on the list, the flight page and the hub: ${order}`, async () => {
      seed();
      expect(listed()).toMatchObject({
        tail_number: AIRBUS,
        aircraft_type: "Airbus A330-243",
        starlink: "listed",
      });

      for (const page of [
        await pageText(AS_HOST, "/route-planner/SEA/HNL"),
        await pageText(HUB, "/routes/SEA-HNL"),
      ]) {
        expect(page).toContain(AIRBUS);
        expect(page).not.toContain("No Starlink");
      }
      const flight = await pageText(AS_HOST, `/check-flight/AS810/${DAY}`);
      expect(flight).toMatch(withDay(/Yes — AS810 on <day> has Starlink \(N380HA/, DAY));
      const hub = await get(HUB, `/api/check-any-flight?flight_number=AS810&date=${DAY}`);
      expect(await hub.json()).toMatchObject({ hasStarlink: true });
    });
  }

  test("taken off the flight since the look-up, it is no longer named", () => {
    lookedUp(AIRBUS, 3600);
    expect(routeHasData(db, "SEA", "HNL", "AS")).toBe(true);
    polled(AIRBUS, [leg("AS862", "HNL", "SFO", DEP + 86400)], 60);
    expect(listed()).toBeNull();
    expect(routeHasData(db, "SEA", "HNL", "AS")).toBe(false);
  });

  test("a Hawaiian 787 without Starlink stays a no, its type now known", () => {
    addFleet(db, "N780HA", "negative", {
      airline: "HA",
      aircraftType: "Boeing 787-9",
      verifiedWifi: "None",
      verifiedAt: now,
    });
    lookedUp("N780HA", 60);
    expect(listed()).toMatchObject({ aircraft_type: "Boeing 787-9", starlink: "none" });
  });
});

describe("an Alaska plane gains no yes from it", () => {
  for (const [name, status, wifi] of [
    ["our checks found none", "negative", "Intelsat"],
    ["not checked yet", "unknown", null],
  ] as const) {
    test(`${name}, even beside a stray Hawaiian listing`, () => {
      addFleet(db, "N915AK", status, {
        airline: "AS",
        aircraftType: "Boeing 737 MAX 9",
        verifiedWifi: wifi,
        verifiedAt: wifi ? now : null,
      });
      lookedUp("N915AK", 60);
      const before = listed();
      expect(before).toMatchObject({ aircraft_type: "Boeing 737 MAX 9", starlink: "none" });
      addPlane(db, "N915AK", "Starlink", { airline: "HA", aircraft: "Airbus A330-243" });
      expect(listed()).toEqual(before);
    });
  }
});
