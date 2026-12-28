/**
 * After a flight from abroad, a connection leaves time for US customs.
 *
 * On 27 Dec 2026 the planner opened London to San Diego with 65 minutes in
 * Newark, and three of fourteen other trips into the US with 65 to 86: it
 * asked an hour everywhere. A traveller landing from abroad passes passport
 * control, collects and drops the bags and goes through security again, for
 * which the airports' own minimum is 90 minutes or more. The line: 90 where
 * they clear US customs, an hour everywhere else, and a trip that only the
 * shorter time allowed gives way to a later flight or says none is known.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { emptyPlanMessage, planRoute } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { clearsUsCustoms } from "../src/utils/airport-geo";
import { addFleet, addPlane, makeFreshDb, mcpTool } from "./helpers";

const NOW = Date.parse("2026-12-28T00:00:00Z") / 1000;
const HOUR = 3600;
const DAY = 24 * HOUR;
const SEARCHED = "2027-01-09";

let db: Database;

/** Flown each of the last six days and down to fly today, `minutes` after noon UTC. */
function flown(fn: string, route: string, minutes: number, hours: number, tail = "N111UA") {
  const [from, to] = route.split("-");
  const today = NOW + 12 * HOUR + minutes * 60;
  db.query(
    `INSERT INTO upcoming_flights
       (tail_number, flight_number, departure_airport, arrival_airport, departure_time,
        arrival_time, last_updated, airline)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'UA')`
  ).run(tail, fn, from, to, today, today + hours * HOUR, NOW - HOUR);
  for (let d = 0; d <= 6; d++) {
    const dep = NOW - d * DAY + 12 * HOUR + minutes * 60;
    db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      fn,
      departureLocalDate(from, dep),
      from,
      to,
      tail,
      tail === "N900UA" ? 0 : 1,
      dep,
      dep + hours * HOUR,
      NOW - DAY,
      NOW - HOUR
    );
  }
}

/** A two-leg trip by way of `hub`, its second flight leaving `gap` minutes after the first lands. */
function trip(from: string, hub: string, to: string, gap: number, tail?: string) {
  flown("UA900", `${from}-${hub}`, 0, 4);
  flown("UA901", `${hub}-${to}`, 4 * 60 + gap, 3, tail);
}

const plan = (from: string, to: string, date: string | null = SEARCHED) =>
  planRoute(createReaderFactory(db)("UA"), from, to, {
    maxItineraries: 12,
    ...(date ? { targetDateUnix: Date.parse(`${date}T12:00:00Z`) / 1000 } : {}),
  });
const offered = (from: string, to: string, date?: string | null) =>
  plan(from, to, date).itineraries.map((it) => [
    it.legs.map((l) => l.flight_number).join("+"),
    it.connection_minutes?.[0],
  ]);

beforeAll(() => setSystemTime(new Date(NOW * 1000)));
afterAll(() => {
  setSystemTime();
});
beforeEach(() => {
  db = makeFreshDb();
  addPlane(db, "N111UA", "Starlink", { aircraft: "Boeing 737-900", fleet: "mainline" });
  addFleet(db, "N111UA", "confirmed", { aircraftType: "Boeing 737-900" });
  addFleet(db, "N900UA", "negative", {
    aircraftType: "Airbus A319-131",
    verifiedWifi: "None",
    verifiedAt: NOW - DAY,
  });
});

describe("the time to change planes", () => {
  test.each([
    ["LHR", "EWR", "SAN", 89],
    ["NRT", "GUM", "HNL", 65],
    ["GUM", "HNL", "SFO", 65],
    // Whoever lands clears, also on the way abroad.
    ["MEX", "IAH", "LHR", 65],
  ])("%s-%s-%s with %i minutes is not offered after a flight that clears", (a, hub, c, gap) => {
    trip(a, hub, c, gap);
    expect(offered(a, c).map(([flights]) => flights)).not.toContain("UA900+UA901");
  });

  test.each([
    ["LHR", "EWR", "SAN", 90],
    // US officers clear these before the flight.
    ["YYZ", "ORD", "SAN", 65],
    ["DUB", "EWR", "SAN", 65],
    ["NAS", "IAH", "SAN", 65],
    // Leaving the country, within it, and from Puerto Rico.
    ["SAN", "EWR", "LHR", 65],
    ["SAN", "DEN", "BOS", 65],
    ["SJU", "IAH", "SAN", 65],
    // A hub abroad has no US customs.
    ["SFO", "NRT", "MNL", 65],
  ])("%s-%s-%s with %i minutes is offered", (a, hub, c, gap) => {
    trip(a, hub, c, gap);
    expect(offered(a, c)).toContainEqual(["UA900+UA901", gap]);
  });
});

describe("a connection that is now too short", () => {
  test.each([SEARCHED, null])("gives way to the next flight (date: %p)", (date) => {
    trip("LHR", "EWR", "SAN", 65);
    flown("UA902", "EWR-SAN", 4 * 60 + 200, 3);
    expect(offered("LHR", "SAN", date)).toEqual([["UA900+UA902", 200]]);
  });

  test("does so when the second flight is on a plane without Starlink", () => {
    trip("LHR", "EWR", "SAN", 65, "N900UA");
    flown("UA902", "EWR-SAN", 4 * 60 + 200, 3, "N900UA");
    expect(offered("LHR", "SAN")).toEqual([["UA900+UA902", 200]]);
  });

  test("says no flight is known when there is no later one", () => {
    trip("LHR", "EWR", "SAN", 65);
    const { itineraries } = plan("LHR", "SAN");
    expect(itineraries.length).toBeGreaterThan(0);
    for (const it of itineraries) {
      expect(it.legs.filter((l) => l.flight_number === "(any)")).toHaveLength(1);
      expect(it.connection_minutes).toEqual([null]);
    }
  });

  test("the sentence for an empty plan names the 90 minutes only where they apply", () => {
    const why = { kind: "no_same_day" as const, hubs: ["EWR"] };
    expect(emptyPlanMessage({ ...why, customs: true }, "SAN")).toContain(
      "(at least 90 minutes where you clear US customs)"
    );
    expect(emptyPlanMessage(why, "SAN")).not.toContain("customs");
  });

  test("an empty plan knows that customs was in the way", () => {
    trip("LHR", "EWR", "SAN", 65);
    const reader = createReaderFactory(db)("UA");
    // No census of who flies EWR-SAN: the trip can't be completed by "any" flight.
    const none = { ...reader, getServedRoutePairs: () => new Set<string>() } as typeof reader;
    expect(planRoute(none, "LHR", "SAN", {}).empty).toEqual({
      kind: "no_same_day",
      hubs: ["EWR"],
      customs: true,
    });
  });
});

test("an empty plan knows it too when the first of two changes is the one missed", () => {
  flown("UA947", "AMS-IAD", 0, 8);
  flown("UA1786", "IAD-ORD", 8 * 60 + 75, 2);
  flown("UA1787", "ORD-OMA", 8 * 60 + 75 + 4 * 60, 1.5);
  const none = {
    ...createReaderFactory(db)("UA"),
    getServedRoutePairs: () => new Set<string>(),
  } as ReturnType<ReturnType<typeof createReaderFactory>>;
  expect(planRoute(none, "AMS", "OMA", {}).empty).toEqual({
    kind: "no_same_day",
    hubs: ["IAD"],
    customs: true,
  });
});

test("where a flight's passengers clear US customs", () => {
  const cleared = (route: string) => clearsUsCustoms(...(route.split("-") as [string, string]));
  for (const route of ["LHR-EWR", "NRT-GUM", "GUM-HNL", "CUN-IAH", "SXM-EWR"])
    expect(cleared(route), route).toBe(true);
  for (const route of ["YVR-SFO", "BDA-EWR", "SNN-EWR", "SJU-EWR", "STT-IAD", "SFO-HNL"])
    expect(cleared(route), route).toBe(false);
  for (const route of ["EWR-LHR", "LHR-FRA", "SFO-NRT"]) expect(cleared(route), route).toBe(false);
});

test("the assistants' planner gives the later flight too", async () => {
  trip("LHR", "EWR", "SAN", 65);
  flown("UA902", "EWR-SAN", 4 * 60 + 200, 3);
  const { text } = await mcpTool(
    createApp(db),
    SITES.united.canonicalHost,
    "plan_starlink_itinerary",
    {
      origin: "LHR",
      destination: "SAN",
      date: SEARCHED,
    }
  );
  expect(text).toContain("UA902");
  expect(text).not.toContain("UA901");
});
