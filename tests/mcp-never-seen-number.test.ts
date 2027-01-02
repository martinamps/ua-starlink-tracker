/**
 * A flight number with no history. The tools gave the general mainline figure
 * and called the missing plane "unusual". They now say that we have no recent
 * departures of it to go by, which stays true of a number held for a day still
 * to come. Asked with both airports they list the flights we do see there, as
 * the route tool does: "UA328" Denver-Honolulu read 37% on 22 Dec 2026, on a
 * route whose every flight is at 6-7%. FR24 is stubbed empty: no outside request.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, makeFreshDb, mcpTool } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const now = unixNow();
const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
const isoDay = (offset: number) =>
  new Date((dayStart + offset * DAY_SEC) * 1000).toISOString().slice(0, 10);
const [SOON, LATER, PAST] = [isoDay(1), isoDay(9), isoDay(-5)];

let db: Database;
let app: ReturnType<typeof createApp>;

function log(fn: string, tail: string, pair: [string, string], daysBack: number) {
  const dep = dayStart - daysBack * DAY_SEC + 18 * 3600;
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  ).run(fn, departureLocalDate(pair[0], dep), ...pair, tail, dep, dep + 7 * 3600, now, now);
}

beforeAll(() => {
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  addPlane(db, "N111UA", "Starlink", { aircraft: "Boeing 737 MAX 9" });
  addFleet(db, "N111UA", "confirmed", { aircraftType: "Boeing 737 MAX 9" });
  addFleet(db, "N222UA", "negative", {
    aircraftType: "Boeing 757-224",
    verifiedWifi: "Viasat",
    verifiedAt: now - DAY_SEC,
  });
  for (let d = 1; d <= 14; d++) {
    log("UA384", "N222UA", ["DEN", "HNL"], d);
    log("UA1805", "N222UA", ["DEN", "HNL"], d);
    // An express number on the pair says nothing of a mainline one.
    log("UA5300", "N111UA", ["DEN", "HNL"], d);
    log("UA5301", "N111UA", ["DEN", "ASE"], d);
  }
  // One flight on the pair, seen twice: its 100% is no certainty.
  for (const d of [1, 3]) log("UA702", "N111UA", ["DEN", "CLT"], d);
  addFlight(db, "N111UA", "UA2990", "DEN", dayStart + DAY_SEC + 18 * 3600, {
    arrivalAirport: "HNL",
  });
  app = createApp(db);
});

afterAll(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  db.close();
});

const check = async (args: Record<string, string>, host = UA) =>
  (await mcpTool(app, host, "check_flight", args)).text;

describe("a number we have never seen", () => {
  for (const [when, date] of [
    ["near", SOON],
    ["far", LATER],
  ]) {
    test(`check_flight, ${when}: says so, and that the figure isn't the flight's`, async () => {
      const text = await check({ flight_number: "UA2999", date });
      expect(text).toContain(
        "We have no recent departures of UA2999 to go by, so this is our general mainline"
      );
      expect(text).toContain("check the booking");
      expect(text).toContain("predict_route_starlink");
      expect(text).not.toContain("unusual");
    });
  }

  test("the multi-airline server says it too", async () => {
    expect(await check({ flight_number: "UA2999", date: LATER }, HUB)).toContain(
      "We have no recent departures of UA2999 to go by"
    );
  });

  test("predict_flight_starlink says it, dated or not", async () => {
    for (const date of [{}, { date: LATER }]) {
      const { text } = await mcpTool(app, UA, "predict_flight_starlink", {
        flight_number: "UA328",
        ...date,
      });
      expect(text).toContain("We have no recent departures of UA328 to go by");
      expect(text).toContain("(fleet prior)");
    }
  });

  test("with both airports, the odds of the flights we see there stand in for the estimate", async () => {
    const text = await check({
      flight_number: "UA328",
      date: LATER,
      origin: "DEN",
      destination: "HNL",
    });
    expect(text).toContain(
      "We have no recent departures of UA328 DEN→HNL to go by, so we have no figure for it. The mainline nonstops we do see there"
    );
    expect(text).not.toContain("UA5300");
    expect(text).not.toContain("general mainline");
    // Each flight's line is the route tool's own: odds, departures, confidence.
    const route = await mcpTool(app, UA, "predict_route_starlink", {
      origin: "DEN",
      destination: "HNL",
    });
    for (const fn of ["UA384", "UA1805"]) {
      const line = route.text.split("\n").find((l) => l.includes(fn));
      expect(line).toMatch(/% {2}\(\d+ observed departures · \w+ confidence\)/);
      expect(text).toContain(line as string);
    }
  });

  test("one flight seen twice is not a certainty", async () => {
    const text = await check({
      flight_number: "UA328",
      date: LATER,
      origin: "DEN",
      destination: "CLT",
    });
    expect(text).toContain("The mainline nonstop we do see there, with its Starlink probability:");
    expect(text).toMatch(/UA702 .*% {2}\(2 observed departures · low confidence\)/);
  });

  test("the words stay true of a number we hold for another day, or on another pair", async () => {
    const held = { flight_number: "UA2990", origin: "DEN", destination: "HNL" };
    expect(await check({ ...held, date: SOON })).toContain("on a verified Starlink aircraft");
    const later = await check({ ...held, date: LATER });
    expect(later).toContain("We have no recent departures of UA2990 DEN→HNL to go by");
    expect(later).not.toContain("haven't seen");

    const elsewhere = await check({
      flight_number: "UA384",
      date: LATER,
      origin: "SFO",
      destination: "LAX",
    });
    expect(elsewhere).toContain("We have no recent departures of UA384 SFO→LAX to go by");
    expect(elsewhere).toContain("If the number or an airport may be wrong");
  });

  test("no flight of its kind on the pair: the general estimate, and what it is", async () => {
    const text = await check({
      flight_number: "UA328",
      date: LATER,
      origin: "DEN",
      destination: "ASE",
    });
    expect(text).toContain("our general mainline estimate");
    expect(text).not.toContain("UA5301");
    // The route was asked already, and has nothing more to give.
    expect(text).not.toContain("predict_route_starlink");
  });

  test("a past date is told that we never saw it, as its page says", async () => {
    const text = await check({ flight_number: "UA2999", date: PAST });
    expect(text).toContain("We have never seen UA2999.");
    expect(text).not.toContain("no recent departures");
  });

  test("a number we do hold is answered as before", async () => {
    const text = await check({ flight_number: "UA384", date: LATER });
    expect(text).toContain("historical obs");
    expect(text).not.toContain("no recent departures");
  });
});
