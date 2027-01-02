/**
 * A flight without Starlink offers at most three of the day's Starlink flights
 * on its route. It took the first three of the day: on the schedule of 31 Dec
 * 2026, someone booked on a 2:56 PM flight from Aspen to Denver was offered
 * three morning flights. Whoever can change a ticket wants the smallest change.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import {
  type SameDayAlternativesQuery,
  departureLocalDate,
  getSameDayStarlinkAlternatives,
} from "../src/database/assignment-log";
import { updateFlights } from "../src/database/database";
import { createApp } from "../src/server/app";
import { addPlane, bodyOf, jsonOf, makeFreshDb } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;

// Tomorrow at SFO, late enough in the UTC day that every departure is ahead.
const date = departureLocalDate("SFO", Math.floor(Date.now() / 1000) + 86400);
const at = (hhmmZ: string) => Math.floor(Date.parse(`${date}T${hhmmZ}:00Z`) / 1000);

/** SFO to Denver: a morning and an afternoon flight without Starlink, five with. */
const STARLINK = [
  ["UA301", "15:00"],
  ["UA302", "16:00"],
  ["UA303", "17:00"],
  ["UA304", "21:00"],
  ["UA305", "23:00"],
] as const;

function schedule(unverified?: string): Database {
  const db = makeFreshDb();
  const fly = (tail: string, wifi: string | null, fn: string, time: string) => {
    addPlane(db, tail, wifi);
    updateFlights(db, tail, [
      {
        flight_number: fn,
        departure_airport: "SFO",
        arrival_airport: "DEN",
        departure_time: at(time),
        arrival_time: at(time) + 2 * 3600,
      },
    ]);
  };
  STARLINK.forEach(([fn, time], i) => {
    fly(`N5100${i}`, fn === unverified ? null : "Starlink", fn, time);
  });
  fly("N51010", "Thales", "UA200", "15:30");
  fly("N51011", "Thales", "UA210", "22:00");
  return db;
}

const offered = (list: { flight_number: string }[]) => list.map((a) => a.flight_number);

const ask = (db: Database, time: string, more: Partial<SameDayAlternativesQuery> = {}) =>
  offered(
    getSameDayStarlinkAlternatives(db, ["UA"], {
      origin: "SFO",
      destination: "DEN",
      dateLocal: date,
      aroundUnix: at(time),
      ...more,
    })
  );

describe("the three Starlink flights nearest to the traveler's own", () => {
  let app: ReturnType<typeof createApp>;
  beforeAll(() => {
    setAssignmentFetcher(async () => []);
    app = createApp(schedule());
  });
  afterAll(() => setAssignmentFetcher(null));

  test("both APIs offer them, in order of departure", async () => {
    for (const [host, api] of [
      [UA, "check-flight"],
      [HUB, "check-any-flight"],
    ]) {
      const list = async (fn: string) => {
        const body = await jsonOf(app, `/api/${api}?flight_number=${fn}&date=${date}`, host);
        expect(body.hasStarlink).toBe(false);
        return offered(body.sameDayAlternatives);
      };
      expect(await list("UA210")).toEqual(["UA303", "UA304", "UA305"]);
      expect(await list("UA200")).toEqual(["UA301", "UA302", "UA303"]);
    }
  });

  test("the page and the calendar entry name the same three", async () => {
    for (const path of [`/check-flight/UA210/${date}`, `/cal/UA210/${date}.ics`]) {
      const text = (await bodyOf(app, path, UA)).text.replace(/\r\n[ \t]/g, "");
      const from = text.indexOf("on this route that day");
      expect(from).toBeGreaterThan(-1);
      const named = text.slice(from, from + 1500).match(/UA30\d/g);
      expect([...new Set(named)]).toEqual(["UA303", "UA304", "UA305"]);
    }
  });
});

describe("which three", () => {
  test("of two equally near, the later", () => {
    // 19:00 is two hours from both 17:00 and 21:00.
    expect(ask(schedule(), "19:00", { limit: 1 })).toEqual(["UA304"]);
  });

  test("a flight that has left makes room for the next nearest", () => {
    expect(ask(schedule(), "16:10", { now: at("15:30") })).toEqual(["UA302", "UA303", "UA304"]);
  });

  test("a plane we haven't verified keeps its place", () => {
    expect(ask(schedule("UA304"), "22:00")).toEqual(["UA303", "UA304", "UA305"]);
  });
});
