/**
 * A flight that has flown, asked of an answer that makes no lookup (the hub's
 * REST answers and its MCP check_flight). The landed leg leaves the schedule
 * at its plane's next read, and its own log row is never newer than that
 * read, so the sightings' freshness test can't pass for it. It answers from
 * the flown record instead, and only where the dated page would say the
 * flight "had" Starlink (flownDepartureRecords' `near`): the date is over at
 * the departure airport, and the aircraft last seen on the departure was seen
 * within two hours of it, with the Starlink flag stored beside it on the
 * flight's day, and a read showed the flight gone or a day has passed since it
 * was due in. One test is stricter than the page: the plane's schedule
 * still held the flight when its departure time passed (the departure
 * archive), so a plane our own read saw leave the flight is never named.
 *
 * On the day itself the answer stays as it was, unless a read said when the
 * flight really left (departed_at). Every other time we store is the scheduled
 * one, so nothing else tells a flight that left from one still at the gate
 * whose plane was then swapped.
 *
 * Every case that the rule must not turn into a yes is here too, each seeded
 * through the real writers on a fresh database; no outside request.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { logFlightAssignments, withdrawUnreturnedSightings } from "../src/database/assignment-log";
import { updateFlights, updateLastFlightCheck } from "../src/database/database";
import { noteLeftDepartures } from "../src/database/left-departures";
import { createApp } from "../src/server/app";
import { addPlane, bodyOf, makeFreshDb, mcpTool, utc } from "./helpers";

const HUB = "airlinestarlinktracker.com";
const HOUR = 3600;
// The UTC date 56 hours back: its 18:00Z is the same local date at every US
// airport used here, that date is over at each of them (Denver, the furthest
// west, is seven hours behind UTC), and a day has passed since the last leg
// was due in, which is what says it left where no read showed it gone.
const FLOWN = new Date(Date.now() - 56 * HOUR * 1000).toISOString().slice(0, 10);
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
function tailRead(tail: string, flights: Parameters<typeof updateFlights>[2], at: number) {
  const now = Date.now;
  Date.now = () => at * 1000;
  try {
    updateFlights(db, tail, flights);
    noteLeftDepartures(db, ["UA"], flights, at, tail);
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
      // In the air on the first leg: the read that sees the second close to it.
      tailRead(
        tail,
        [leg("UA5295", "BHM", "DEN"), leg("UA5295", "DEN", "JAC", DEP + 3 * HOUR)],
        DEP + 1.5 * HOUR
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
  {
    // The review's W01: our own read saw the plane leave the flight.
    name: "a plane held three hours out and gone at the next read, two hours out",
    flight: "UA2462",
    date: FLOWN,
    seed: () => {
      const tail = listed();
      tailRead(tail, [leg("UA2462", "ORD", "EWR")], DEP - 3 * HOUR);
      tailRead(tail, [leg("UA9102", "ORD", "DSM")], DEP - 2 * HOUR);
      readPastLanding(tail);
      return null;
    },
  },
  {
    // Inside the page's two hours, so the page would say "had"; our read
    // still saw the plane leave before departure, and the archive holds none.
    name: "a plane held 90 minutes out and gone at a read 30 minutes out",
    flight: "UA2463",
    date: FLOWN,
    seed: () => {
      const tail = listed();
      tailRead(tail, [leg("UA2463", "ORD", "EWR")], DEP - 1.5 * HOUR);
      tailRead(tail, [leg("UA9103", "ORD", "DSM", DEP + HOUR)], DEP - 0.5 * HOUR);
      readPastLanding(tail);
      return null;
    },
  },
  {
    // The archive keeps the plane, the airport and the minute, not the
    // number: the other flight's departure must not stand in for this one.
    name: "a plane moved 30 minutes out onto another flight leaving at the same minute",
    flight: "UA2467",
    date: FLOWN,
    seed: () => {
      const tail = listed();
      tailRead(tail, [leg("UA2467", "ORD", "EWR")], DEP - 1.5 * HOUR);
      tailRead(tail, [leg("UA9104", "ORD", "DSM")], DEP - 0.5 * HOUR);
      readPastLanding(tail);
      return null;
    },
  },
  {
    name: "a plane last seen on the flight two hours and a minute out",
    flight: "UA2464",
    date: FLOWN,
    seed: () => {
      const tail = listed();
      tailRead(tail, [leg("UA2464", "ORD", "EWR")], DEP - 2 * HOUR - 60);
      readPastLanding(tail);
      return null;
    },
  },
  {
    name: "a plane only a lookup placed on the flight, never its own schedule",
    flight: "UA2465",
    date: FLOWN,
    seed: () => {
      const tail = listed();
      logFlightAssignments(db, "UA", tail, [leg("UA2465", "ORD", "EWR")], DEP - HOUR);
      readPastLanding(tail);
      return null;
    },
  },
  {
    name: "a flown leg still held at a read after it left, dropped once landed",
    flight: "UA2466",
    date: FLOWN,
    seed: () => {
      const tail = listed();
      tailRead(tail, [leg("UA2466", "ORD", "EWR")], DEP - 1.5 * HOUR);
      tailRead(tail, [leg("UA2466", "ORD", "EWR")], DEP + HOUR);
      readPastLanding(tail, DEP + 2.5 * HOUR);
      return tail;
    },
  },
];

const named = new Map<string, string | null>();

// The day itself, on a pinned clock: noon in Chicago (18:00Z) of today's UTC
// date, far from either end of the local day, so "today" can't end mid-run.
const TODAY = new Date().toISOString().slice(0, 10);
const NOON = depOn(TODAY);
// When that date ends in Chicago, from Chicago's two literal offsets and the
// US rule (summer time from the second Sunday in March to the first Sunday in
// November, each change at 02:00 local, so both of those days begin on the
// old offset), never from the site's zone table: a wrong zone for ORD there
// must fail this test. A fixed 12 hours after 18:00Z is midnight in winter
// only, and failed every day whose end Chicago met on summer time.
function chicagoDayEnd(date: string): number {
  const next = utc(`${date}T00:00:00Z`) + 24 * HOUR;
  const year = new Date(next * 1000).getUTCFullYear();
  const sunday = (month: number, nth: number) => {
    const firstDay = new Date(Date.UTC(year, month, 1)).getUTCDay();
    return Date.UTC(year, month, 1 + ((7 - firstDay) % 7) + 7 * (nth - 1)) / 1000;
  };
  const summer = next > sunday(2, 2) && next <= sunday(10, 1);
  return next + (summer ? 5 : 6) * HOUR;
}
const CHICAGO_DAY_END = chicagoDayEnd(TODAY);

interface SameDay {
  name: string;
  flight: string;
  seed: () => string;
  /** When it is asked, and whether it may then name the seeded plane. */
  asks: Array<{ at: number; when: string; names: boolean }>;
}

const SAME_DAY: SameDay[] = [
  {
    // The review's W03: a delay with a swap. It has not left.
    name: "departure time 30 minutes past, plane dropped it after that time",
    flight: "UA2470",
    seed: () => {
      const tail = listed();
      tailRead(tail, [leg("UA2470", "ORD", "EWR", NOON - 0.5 * HOUR)], NOON - 2 * HOUR);
      tailRead(tail, [leg("UA9110", "ORD", "DSM", NOON + 30 * HOUR)], NOON - HOUR / 6);
      return tail;
    },
    asks: [{ at: NOON, when: "30 minutes after its departure time", names: false }],
  },
  {
    // The review's W03c: the same rows asked twice, nothing new stored between.
    name: "plane dropped it before a departure 30 minutes ahead",
    flight: "UA2471",
    seed: () => {
      const tail = listed();
      tailRead(tail, [leg("UA2471", "ORD", "EWR", NOON + 0.5 * HOUR)], NOON - 2 * HOUR);
      tailRead(tail, [leg("UA9111", "ORD", "DSM", NOON + 30 * HOUR)], NOON - HOUR / 6);
      return tail;
    },
    asks: [
      { at: NOON, when: "30 minutes before its departure time", names: false },
      { at: NOON + HOUR, when: "30 minutes after its departure time", names: false },
      { at: NOON + 18 * HOUR, when: "the next morning", names: false },
    ],
  },
  {
    name: "still held at a read after its departure time, then dropped before its arrival time",
    flight: "UA2472",
    seed: () => {
      const tail = listed();
      tailRead(tail, [leg("UA2472", "ORD", "EWR", NOON - HOUR)], NOON - 2 * HOUR);
      tailRead(tail, [leg("UA2472", "ORD", "EWR", NOON - HOUR)], NOON - 0.5 * HOUR);
      tailRead(tail, [leg("UA9112", "ORD", "DSM", NOON + 30 * HOUR)], NOON - HOUR / 6);
      return tail;
    },
    asks: [{ at: NOON, when: "an hour after its departure time", names: false }],
  },
  {
    // A flight that truly flew today: a read saw it leave, so it is named from
    // then on, as on its own page, and once the date is over in Chicago.
    name: "flown this morning, read while in the air and dropped once landed",
    flight: "UA2473",
    seed: () => {
      const tail = listed();
      const flight = leg("UA2473", "ORD", "EWR", NOON - 5 * HOUR);
      tailRead(tail, [flight], NOON - 6 * HOUR);
      const inTheAir = { ...flight, departed_at: flight.departure_time + HOUR / 6 };
      tailRead(tail, [inTheAir], NOON - 4.5 * HOUR);
      tailRead(tail, [leg("UA9113", "EWR", "SFO", NOON + 30 * HOUR)], NOON - 2.5 * HOUR);
      return tail;
    },
    asks: [
      { at: NOON, when: "three hours after it landed", names: true },
      // Half an hour either side, inside the hour that separates Chicago from
      // its neighbours' zones and from its own other offset.
      {
        at: CHICAGO_DAY_END - HOUR / 2,
        when: "half an hour before midnight in Chicago",
        names: true,
      },
      {
        at: CHICAGO_DAY_END + HOUR / 2,
        when: "half an hour after midnight in Chicago",
        names: true,
      },
    ],
  },
  {
    // Due out two hours before midnight and still at the gate after it: the
    // date is over, but the plane can still change. No read ever shows it
    // gone, so a day after it was due in is what settles it.
    name: "running late, still at the gate past midnight",
    flight: "UA2474",
    seed: () => {
      const tail = listed();
      const flight = leg("UA2474", "ORD", "EWR", CHICAGO_DAY_END - 2 * HOUR);
      tailRead(tail, [flight], CHICAGO_DAY_END - 3 * HOUR);
      tailRead(tail, [flight], CHICAGO_DAY_END - HOUR);
      const next = leg("UA9114", "EWR", "SFO", CHICAGO_DAY_END + 30 * HOUR);
      tailRead(tail, [next], CHICAGO_DAY_END);
      return tail;
    },
    asks: [
      { at: CHICAGO_DAY_END + HOUR / 2, when: "half an hour after midnight", names: false },
      { at: CHICAGO_DAY_END + 25 * HOUR, when: "a day after it was due in", names: true },
    ],
  },
];

/** Runs `ask` with the process clock at `at`, as the answer reads it. */
async function askedAt<T>(at: number, ask: () => Promise<T>): Promise<T> {
  const now = Date.now;
  Date.now = () => at * 1000;
  try {
    return await ask();
  } finally {
    Date.now = now;
  }
}

beforeAll(() => {
  setAssignmentFetcher(async () => []);
  // The MCP tool looks a number's route up where none is stored.
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  for (const c of [...CASES, ...SAME_DAY]) named.set(c.flight, c.seed());
  app = createApp(db);
});
afterAll(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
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

describe("on the day itself a dropped leg stays unanswered; the date's end decides", () => {
  for (const c of SAME_DAY) {
    const q = `flight_number=${c.flight}&date=${TODAY}`;
    for (const { at, when, names } of c.asks) {
      test(`${c.flight}: ${c.name}, asked ${when}`, async () => {
        const tail = named.get(c.flight) ?? "";
        for (const path of ["/api/check-any-flight", "/api/check-flight"]) {
          const r = await askedAt(at, () => bodyOf(app, `${path}?${q}`, HUB));
          expect(r.status).toBe(200);
          const body = JSON.parse(r.text) as Answer;
          if (names) {
            expect(body.hasStarlink).toBe(true);
            expect(body.flights.map((f) => f.tail_number)).toEqual([tail]);
          } else {
            expect(body.hasStarlink).not.toBe(true);
            expect(body.flights).toEqual([]);
          }
        }
        const { text, isError } = await askedAt(at, () =>
          mcpTool(app, HUB, "check_flight", { flight_number: c.flight, date: TODAY })
        );
        expect(isError).toBe(false);
        expect(text.includes("verified Starlink aircraft")).toBe(names);
        expect(text.includes(tail)).toBe(names);
      });
    }
  }
});
