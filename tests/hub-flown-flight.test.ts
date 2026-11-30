/**
 * A flight that has flown, asked of an answer that makes no lookup (the hub's
 * REST answers and its MCP check_flight). The landed leg leaves the schedule
 * at its plane's next read, and its own log row is never newer than that
 * read, so the sightings' freshness test can't pass for it. It answers from
 * the flown record instead, by the dated page's rule (flownDepartureRecords):
 * the aircraft last seen on the departure, still assigned when it left, with
 * the Starlink flag stored beside it on the flight's day.
 *
 * Every case that the rule must not turn into a yes is here too, each seeded
 * through the real writers on a fresh database; no outside request.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { logFlightAssignments, withdrawUnreturnedSightings } from "../src/database/assignment-log";
import { updateFlights, updateLastFlightCheck } from "../src/database/database";
import { createApp } from "../src/server/app";
import { addPlane, bodyOf, makeFreshDb, mcpTool, utc } from "./helpers";

const HUB = "airlinestarlinktracker.com";
const HOUR = 3600;
// The UTC date 30 hours back: its 18:00Z left between 6 and 30 hours ago, and
// is the same local date at every US airport used here.
const FLOWN = new Date(Date.now() - 30 * HOUR * 1000).toISOString().slice(0, 10);
const AHEAD = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10);
const depOn = (date: string) => utc(`${date}T18:00:00Z`);
const DEP = depOn(FLOWN);

let db: Database;
let app: ReturnType<typeof createApp>;
let tails = 0;

function listed(wifi: string | null = "Starlink"): string {
  const tail = `N7${String(++tails).padStart(2, "0")}F`;
  addPlane(db, tail, wifi, { aircraft: "Embraer E175" });
  return tail;
}

const leg = (fn: string, dep: string, arr: string, at = DEP) => ({
  flight_number: fn,
  departure_airport: dep,
  arrival_airport: arr,
  departure_time: at,
  arrival_time: at + 2 * HOUR,
});

/** The flight updater's read of one tail at `at`, as pollTailFlights runs it. */
function tailRead(tail: string, flights: ReturnType<typeof leg>[], at: number) {
  const now = Date.now;
  Date.now = () => at * 1000;
  try {
    updateFlights(db, tail, flights);
    updateLastFlightCheck(db, tail, true);
  } finally {
    Date.now = now;
  }
}

let onward = 0;
/** The plane's first read past landing: the flown legs are gone from its schedule. */
function readPastLanding(tail: string, at = DEP + 5 * HOUR) {
  tailRead(tail, [leg(`UA${9000 + ++onward}`, "EWR", "SFO", Date.now() / 1000 + 40 * HOUR)], at);
}

interface Case {
  name: string;
  flight: string;
  date: string;
  /** Returns the tail the answer must name; null where it must name none. */
  seed: () => string | null;
  legs?: number;
  scope?: { origin: string; destination: string };
}

const CASES: Case[] = [
  {
    name: "a flown leg, read until it left and dropped at the next read",
    flight: "UA2455",
    date: FLOWN,
    seed: () => {
      const tail = listed();
      tailRead(tail, [leg("UA2455", "ORD", "EWR")], DEP - 2 * HOUR);
      readPastLanding(tail);
      return tail;
    },
  },
  {
    name: "a flown leg logged under the regional operator's spelling",
    flight: "UA5212",
    date: FLOWN,
    seed: () => {
      const tail = listed();
      tailRead(tail, [leg("SKW5212", "ORD", "MSN")], DEP - 2 * HOUR);
      readPastLanding(tail);
      return tail;
    },
  },
  {
    name: "both flown legs of a two-leg number",
    flight: "UA5295",
    date: FLOWN,
    legs: 2,
    scope: { origin: "DEN", destination: "JAC" },
    seed: () => {
      const tail = listed();
      tailRead(
        tail,
        [leg("UA5295", "BHM", "DEN"), leg("UA5295", "DEN", "JAC", DEP + 3 * HOUR)],
        DEP - 2 * HOUR
      );
      readPastLanding(tail, DEP + 7 * HOUR);
      return tail;
    },
  },
  {
    name: "a leg still to fly after a swap off the plane",
    flight: "UA2456",
    date: AHEAD,
    seed: () => {
      const tail = listed();
      const dep = depOn(AHEAD);
      const seen = Math.floor(Date.now() / 1000) - 2 * HOUR;
      tailRead(tail, [leg("UA2456", "ORD", "EWR", dep)], seen);
      tailRead(tail, [leg("UA9100", "ORD", "DSM", dep)], seen + HOUR);
      return null;
    },
  },
  {
    name: "a flown leg whose plane was withdrawn by a later lookup",
    flight: "UA2457",
    date: FLOWN,
    seed: () => {
      const tail = listed();
      tailRead(tail, [leg("UA2457", "ORD", "EWR")], DEP - 2 * HOUR);
      withdrawUnreturnedSightings(
        db,
        ["UA"],
        "UA2457",
        [{ origin: "ORD", departure_time: DEP, tail_number: null }],
        DEP - HOUR
      );
      readPastLanding(tail);
      return null;
    },
  },
  {
    name: "a flown leg the plane left long before departure",
    flight: "UA2458",
    date: FLOWN,
    seed: () => {
      const tail = listed();
      tailRead(tail, [leg("UA2458", "ORD", "EWR")], DEP - 10 * HOUR);
      tailRead(tail, [leg("UA9101", "ORD", "DSM")], DEP - 9 * HOUR);
      return null;
    },
  },
  {
    name: "a flown leg with a newer plane off the Starlink list",
    flight: "UA2459",
    date: FLOWN,
    seed: () => {
      const tail = listed();
      tailRead(tail, [leg("UA2459", "ORD", "EWR")], DEP - 3 * HOUR);
      logFlightAssignments(db, "UA", "N12345", [leg("UA2459", "ORD", "EWR")], DEP - HOUR);
      readPastLanding(tail);
      return null;
    },
  },
  {
    // A lookup made after the flight logs the plane with a flag read after
    // departure: what the plane has now, not what the flight had.
    name: "a plane first seen on the flight long after it left",
    flight: "UA2460",
    date: FLOWN,
    seed: () => {
      const tail = listed();
      logFlightAssignments(db, "UA", tail, [leg("UA2460", "ORD", "EWR")], DEP + 5 * HOUR);
      readPastLanding(tail, DEP + 6 * HOUR);
      return null;
    },
  },
  {
    name: "a flown leg on a plane listed only after the flight",
    flight: "UA2461",
    date: FLOWN,
    seed: () => {
      const tail = `N7${String(++tails).padStart(2, "0")}F`;
      logFlightAssignments(db, "UA", tail, [leg("UA2461", "ORD", "EWR")], DEP - 2 * HOUR);
      addPlane(db, tail, "Starlink", { aircraft: "Embraer E175" });
      readPastLanding(tail);
      return null;
    },
  },
];

const named = new Map<string, string | null>();

beforeAll(() => {
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  for (const c of CASES) named.set(c.flight, c.seed());
  app = createApp(db);
});
afterAll(() => {
  setAssignmentFetcher(null);
  db.close();
});

interface Answer {
  hasStarlink: boolean | null;
  confidence?: string;
  reason?: string;
  flights: Array<{ tail_number: string; departure_airport: string; arrival_airport: string }>;
}

describe("a flown flight answers from the flown record where no lookup is made", () => {
  for (const c of CASES) {
    const q = `flight_number=${c.flight}&date=${c.date}`;

    for (const path of ["/api/check-any-flight", "/api/check-flight"]) {
      test(`${c.flight}: ${c.name}, hub ${path}`, async () => {
        const tail = named.get(c.flight);
        const r = await bodyOf(app, `${path}?${q}`, HUB);
        expect(r.status).toBe(200);
        const body = JSON.parse(r.text) as Answer;
        expect(Array.isArray(body.flights)).toBe(true);
        if (!tail) {
          expect(body.hasStarlink).not.toBe(true);
          expect(body.flights).toEqual([]);
          return;
        }
        expect(body.hasStarlink).toBe(true);
        expect(body.flights).toHaveLength(c.legs ?? 1);
        for (const f of body.flights) expect(f.tail_number).toBe(tail);
        if (path === "/api/check-any-flight") {
          expect(Object.keys(body.flights[0]).sort()).toEqual([
            "aircraft_type",
            "arrival_airport",
            "departure_airport",
            "departure_time",
            "tail_number",
          ]);
        }
      });
    }

    test(`${c.flight}: ${c.name}, hub MCP check_flight`, async () => {
      const tail = named.get(c.flight);
      const { text, isError } = await mcpTool(app, HUB, "check_flight", {
        flight_number: c.flight,
        date: c.date,
      });
      expect(isError).toBe(false);
      expect(text.includes("verified Starlink aircraft")).toBe(tail !== null);
      if (tail) expect(text).toContain(tail);
    });

    if (c.scope) {
      const { origin, destination } = c.scope;
      test(`${c.flight}: its ${origin}-${destination} leg alone`, async () => {
        const r = await bodyOf(
          app,
          `/api/check-any-flight?${q}&origin=${origin}&destination=${destination}`,
          HUB
        );
        const body = JSON.parse(r.text) as Answer & { leg?: { match?: string } };
        expect(body.hasStarlink).toBe(true);
        expect(body.leg?.match).toBe("exact");
        expect(body.flights).toHaveLength(1);
        expect(body.flights[0].departure_airport).toBe(origin);
        expect(body.flights[0].tail_number).toBe(named.get(c.flight) ?? "");
      });
    }
  }
});
