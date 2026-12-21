/**
 * A check of united.com that finds another aircraft on a flight puts that
 * aircraft on the departure (src/database/site-swap.ts), until a newer
 * Flightradar24 read of either plane says otherwise. The cases are the ones
 * in the 21 Dec 2026 report: a late swap onto a Viasat plane (UA1205), the
 * wrong no (UA1318), a third plane already stored (UA2189), and discovery
 * checking one swapped departure three times (UA929). United's plane goes on
 * only where our evidence on it is empty or agrees with the page's reading.
 *
 * Seeded through the real writers on a fresh database; the check is a stub
 * and the request-path lookup finds nothing, so no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { departureLocalDate, getLoggedDepartureTimes } from "../src/database/assignment-log";
import {
  getNewestScheduleWrite,
  updateFlights,
  updateLastFlightCheck,
} from "../src/database/database";
import { buildFreshnessQueries } from "../src/scripts/data-freshness";
import { verifyPlane } from "../src/scripts/fleet-discovery";
import { verifyPlaneStarlink } from "../src/scripts/starlink-verifier";
import type { StarlinkCheckResult } from "../src/scripts/united-starlink-checker";
import { createApp } from "../src/server/app";
import type { FleetAircraft, Flight } from "../src/types";
import { unitedLookupDate } from "../src/utils/constants";
import { addFleet, addPlane, bodyOf, makeFreshDb } from "./helpers";

const UA_SITE = "unitedstarlinktracker.com";
const HUB = "airlinestarlinktracker.com";
const HOUR = 3600;
const NOW = Math.floor(Date.now() / 1000);

const OLD = "N37523"; // the plane our schedule held on the flight
const SITE = "N69833"; // the plane united.com showed there
const THIRD = "N35236";

const leg = (fn: string, dep: string, arr: string, at: number) => ({
  flight_number: fn,
  departure_airport: dep,
  arrival_airport: arr,
  departure_time: at,
  arrival_time: at + 3 * HOUR,
});
type Leg = ReturnType<typeof leg>;

// IATA codes, as Flightradar24 stores them. The dated answer finds a
// departure's local date by that code and reads an ICAO one by its UTC day,
// so a KEWR row leaving after 00:00Z (19:00 at Newark) answers the next day:
// these tests then failed whenever they ran between 21:00Z and 02:00Z.
const D = leg("UA1205", "EWR", "FLL", NOW + 3 * HOUR);
const NEXT = leg("UA1206", "FLL", "EWR", NOW + 7 * HOUR);
const DATE = departureLocalDate(D.departure_airport, D.departure_time);

/** The flight updater's read of one tail at `at`, as it runs it. */
function tailRead(db: Database, tail: string, flights: Leg[], at: number): void {
  const now = Date.now;
  Date.now = () => at * 1000;
  try {
    updateFlights(db, tail, flights);
    updateLastFlightCheck(db, tail, true);
  } finally {
    Date.now = now;
  }
}

function pageShows(tail: string, provider: string, over: Partial<StarlinkCheckResult> = {}) {
  return {
    hasStarlink: provider === "Starlink",
    tailNumber: tail,
    shipNumber: null,
    aircraftType: "Boeing 737-900",
    wifiProvider: provider,
    flightNumber: "1205",
    date: unitedLookupDate(D.departure_time, D.departure_airport),
    origin: "EWR",
    destination: "FLL",
    ...over,
  } satisfies StarlinkCheckResult;
}

/** The verifier's check of `tail` on its stored D, with the page stubbed. */
async function verifierChecks(db: Database, tail: string, page: StarlinkCheckResult) {
  const flight = db
    .query("SELECT * FROM upcoming_flights WHERE tail_number = ? AND flight_number = ?")
    .get(tail, D.flight_number) as Flight;
  await verifyPlaneStarlink(db, tail, flight, true, undefined, { checker: async () => page });
}

function onD(db: Database) {
  return db
    .query(
      `SELECT tail_number, flight_number, placed_by, last_updated FROM upcoming_flights
       WHERE departure_time = ? ORDER BY tail_number`
    )
    .all(D.departure_time) as Array<{
    tail_number: string;
    flight_number: string;
    placed_by: string | null;
    last_updated: number;
  }>;
}

function logged(db: Database, tail: string) {
  return db
    .query(
      `SELECT looked_up, withdrawn_at, last_seen FROM flight_assignment_log
       WHERE tail_number = ? AND flight_number = 'UA1205'`
    )
    .get(tail) as { looked_up: number | null; withdrawn_at: number | null; last_seen: number };
}

type Answer = { hasStarlink: boolean | null; flights?: Array<{ tail_number: string }> };

async function answer(db: Database, path: string, host: string): Promise<Answer> {
  const r = await bodyOf(createApp(db), `${path}?flight_number=UA1205&date=${DATE}`, host);
  expect(r.status).toBe(200);
  return JSON.parse(r.text) as Answer;
}

/** The late swap of UA1205: our Starlink plane read 5 hours before, a Viasat plane at the gate. */
function lateSwap(): Database {
  const db = makeFreshDb();
  addPlane(db, OLD, "Starlink");
  addFleet(db, SITE, "negative", { verifiedWifi: "Viasat", verifiedAt: NOW - 30 * 86400 });
  tailRead(db, OLD, [D, NEXT], NOW - 5 * HOUR);
  return db;
}

beforeAll(() => setAssignmentFetcher(async () => []));
afterAll(() => setAssignmentFetcher(null));

describe("a United check that finds another plane on the flight", () => {
  test("puts United's plane on the departure and takes ours off it, and only it", async () => {
    const db = lateSwap();
    await verifierChecks(db, OLD, pageShows(SITE, "Viasat"));

    const rows = onD(db);
    expect(rows.map((r) => [r.tail_number, r.placed_by])).toEqual([[SITE, "united"]]);
    expect(rows[0].last_updated).toBeGreaterThanOrEqual(NOW);
    const next = db
      .query("SELECT tail_number, placed_by FROM upcoming_flights WHERE flight_number = 'UA1206'")
      .all();
    expect(next).toEqual([{ tail_number: OLD, placed_by: null }]);

    // The log as a lookup would leave it: United's plane seen, ours withdrawn.
    expect(logged(db, SITE).looked_up).toBe(0);
    expect(logged(db, SITE).withdrawn_at).toBeNull();
    expect(logged(db, OLD).withdrawn_at).not.toBeNull();
  });

  test("a Starlink yes on our stored plane becomes United's plane's own answer", async () => {
    const db = lateSwap();
    expect((await answer(db, "/api/check-flight", UA_SITE)).hasStarlink).toBe(true);
    expect((await answer(db, "/api/check-any-flight", HUB)).hasStarlink).toBe(true);

    await verifierChecks(db, OLD, pageShows(SITE, "Viasat"));

    // The airline's site: no Starlink plane on the flight now, and its own
    // lookup (stubbed: nothing found) is what it asks next, as for any flight.
    const site = await answer(db, "/api/check-flight", UA_SITE);
    expect(site.hasStarlink).not.toBe(true);
    expect(site.flights ?? []).toEqual([]);
    // The hub reads the log: United's plane, settled on Viasat, is a no.
    expect((await answer(db, "/api/check-any-flight", HUB)).hasStarlink).toBe(false);
  });

  test("an unlisted plane we know nothing of is no yes either", async () => {
    const db = makeFreshDb();
    addPlane(db, OLD, "Starlink");
    tailRead(db, OLD, [D, NEXT], NOW - 5 * HOUR);
    await verifierChecks(db, OLD, pageShows(SITE, "Viasat"));

    expect((await answer(db, "/api/check-flight", UA_SITE)).hasStarlink).not.toBe(true);
    expect((await answer(db, "/api/check-any-flight", HUB)).hasStarlink).not.toBe(true);
  });

  test("a wrong no on a Viasat plane becomes United's Starlink plane's yes (UA1318)", async () => {
    const db = makeFreshDb();
    addPlane(db, OLD, "Viasat");
    addPlane(db, SITE, "Starlink");
    tailRead(db, OLD, [D, NEXT], NOW - 5 * HOUR);
    tailRead(db, SITE, [leg("UA700", "IAH", "DEN", NOW + 20 * HOUR)], NOW - 4 * HOUR);
    expect((await answer(db, "/api/check-flight", UA_SITE)).hasStarlink).toBe(false);

    await verifierChecks(db, OLD, pageShows(SITE, "Starlink"));

    const site = await answer(db, "/api/check-flight", UA_SITE);
    expect(site.hasStarlink).toBe(true);
    expect(site.flights?.map((f) => f.tail_number)).toEqual([SITE]);
    expect((await answer(db, "/api/check-any-flight", HUB)).hasStarlink).toBe(true);
  });

  test("a third plane stored on the departure, under another spelling, comes off too (UA2189)", async () => {
    const db = lateSwap();
    addPlane(db, THIRD, "Starlink");
    tailRead(
      db,
      THIRD,
      [{ ...D, flight_number: "UAL1205", departure_airport: "KEWR" }],
      NOW - HOUR
    );
    await verifierChecks(db, OLD, pageShows(SITE, "Viasat"));

    expect(onD(db).map((r) => r.tail_number)).toEqual([SITE]);
    expect(logged(db, THIRD).withdrawn_at).not.toBeNull();
  });

  test("United's plane already on the departure keeps its own row", async () => {
    const db = lateSwap();
    addPlane(db, SITE, "Viasat");
    tailRead(db, SITE, [D], NOW - 2 * HOUR);
    await verifierChecks(db, OLD, pageShows(SITE, "Viasat"));

    expect(onD(db)).toEqual([
      { tail_number: SITE, flight_number: "UA1205", placed_by: null, last_updated: NOW - 2 * HOUR },
    ]);
  });

  test("a page that errored, or named no Wi-Fi, moves nothing", async () => {
    for (const page of [
      pageShows(SITE, "Viasat", { error: "timeout after 60000ms" }),
      pageShows(SITE, "Viasat", { wifiProvider: null, hasStarlink: null }),
    ]) {
      const db = lateSwap();
      await verifierChecks(db, OLD, page);
      expect(onD(db).map((r) => [r.tail_number, r.placed_by])).toEqual([[OLD, null]]);
    }
  });
});

describe("United's plane goes on only where our evidence on it agrees with the page", () => {
  type Ours = "Starlink" | "Viasat" | "none";
  /** Our plane held the flight; our evidence on United's plane is `ours`. */
  function seeded(ours: Ours, oldWifi = "Starlink"): Database {
    const db = makeFreshDb();
    addPlane(db, OLD, oldWifi);
    if (ours !== "none") addPlane(db, SITE, ours);
    tailRead(db, OLD, [D, NEXT], NOW - 5 * HOUR);
    return db;
  }

  test.each([
    ["Starlink", "Starlink", true],
    ["Viasat", "Viasat", true],
    ["none", "Viasat", true],
    ["none", "Starlink", true],
    ["Starlink", "Viasat", false],
    ["Viasat", "Starlink", false],
  ] as const)("ours %s, the page %s: put on %p, and ours comes off", async (ours, page, on) => {
    const db = seeded(ours);
    await verifierChecks(db, OLD, pageShows(SITE, page));

    expect(onD(db).map((r) => [r.tail_number, r.placed_by])).toEqual(on ? [[SITE, "united"]] : []);
    expect(logged(db, OLD).withdrawn_at).not.toBeNull();
    if (on) expect(logged(db, SITE).withdrawn_at).toBeNull();
    else expect(logged(db, SITE)).toBeNull();
  });

  test("a listed Starlink plane the page read as Viasat gives odds, not a yes", async () => {
    const db = seeded("Starlink", "Viasat");
    expect((await answer(db, "/api/check-flight", UA_SITE)).hasStarlink).toBe(false);

    await verifierChecks(db, OLD, pageShows(SITE, "Viasat"));

    // Neither plane answers: the flight reads as one whose aircraft we don't
    // know, odds on both sites.
    const site = await answer(db, "/api/check-flight", UA_SITE);
    expect(site.hasStarlink).toBeNull();
    expect(site.flights ?? []).toEqual([]);
    expect((await answer(db, "/api/check-any-flight", HUB)).hasStarlink).toBeNull();
  });

  test("a plane settled off Starlink that the page read as Starlink gives odds, not a firm no", async () => {
    const db = seeded("Viasat");
    await verifierChecks(db, OLD, pageShows(SITE, "Starlink"));

    // Not the firm "verified Viasat" no that our evidence on it would give.
    expect((await answer(db, "/api/check-flight", UA_SITE)).hasStarlink).toBeNull();
    expect((await answer(db, "/api/check-any-flight", HUB)).hasStarlink).toBeNull();
  });
});

describe("until a newer Flightradar24 read of either plane", () => {
  test("a read of our plane that still holds the flight puts it back", async () => {
    const db = lateSwap();
    await verifierChecks(db, OLD, pageShows(SITE, "Viasat"));
    tailRead(db, OLD, [D, NEXT], NOW + 60);

    expect((await answer(db, "/api/check-flight", UA_SITE)).hasStarlink).toBe(true);
    expect((await answer(db, "/api/check-any-flight", HUB)).hasStarlink).toBe(true);
  });

  test("a read of our plane without the flight leaves United's plane on it", async () => {
    const db = lateSwap();
    await verifierChecks(db, OLD, pageShows(SITE, "Viasat"));
    tailRead(db, OLD, [NEXT], NOW + 60);

    expect(onD(db).map((r) => r.tail_number)).toEqual([SITE]);
    expect((await answer(db, "/api/check-any-flight", HUB)).hasStarlink).toBe(false);
  });

  test("a read of United's plane without the flight takes the placed row off", async () => {
    const db = lateSwap();
    addPlane(db, SITE, "Viasat");
    await verifierChecks(db, OLD, pageShows(SITE, "Viasat"));
    expect(onD(db).map((r) => r.tail_number)).toEqual([SITE]);

    tailRead(db, SITE, [leg("UA700", "IAH", "DEN", NOW + 20 * HOUR)], NOW + 60);
    expect(onD(db)).toEqual([]);
  });
});

describe("a placed row is no read of its plane's schedule", () => {
  test("the updater's clock and its freshness gauge skip it", async () => {
    const db = lateSwap();
    await verifierChecks(db, OLD, pageShows(SITE, "Viasat"));

    expect(getNewestScheduleWrite(db, "UA")).toBe(NOW - 5 * HOUR);
    const gauge = db.query(buildFreshnessQueries(false).flight_updater).all() as Array<{
      airline: string;
      ts: number;
    }>;
    expect(gauge).toEqual([{ airline: "UA", ts: NOW - 5 * HOUR }]);
  });

  test("United's plane's other flights are not read as taken off it", async () => {
    const db = lateSwap();
    addPlane(db, SITE, "Viasat");
    const later = leg("UA700", "IAH", "DEN", NOW + 20 * HOUR);
    tailRead(db, SITE, [later], NOW - 4 * HOUR);
    await verifierChecks(db, OLD, pageShows(SITE, "Viasat"));

    const day = departureLocalDate(later.departure_airport, later.departure_time);
    const [row] = getLoggedDepartureTimes(db, ["UA"], ["UA700"], day, day);
    expect(row.droppedBeforeDeparture).toBe(false);
  });
});

describe("fleet discovery's check", () => {
  const plane: FleetAircraft = {
    tail_number: OLD,
    aircraft_type: "Boeing 737-900",
    first_seen_source: "flightradar24",
    first_seen_at: 1,
    last_seen_at: 1,
    fleet: "mainline",
    operated_by: "United Airlines",
    starlink_status: "unknown",
    verified_wifi: null,
    verified_at: null,
    discovery_priority: 1,
    next_check_after: 0,
    check_attempts: 0,
    last_check_error: null,
  };

  test("puts United's plane on the departure and waits for it to land before looking again (UA929)", async () => {
    const db = makeFreshDb();
    addFleet(db, OLD, "unknown");
    addPlane(db, THIRD, "Starlink");
    tailRead(db, THIRD, [D], NOW - 6 * HOUR);

    await verifyPlane(db, plane, {
      checker: async () => pageShows(SITE, "Viasat"),
      getFlights: async () => ({
        forVerification: {
          flightNumber: "1205",
          date: unitedLookupDate(D.departure_time, D.departure_airport),
          origin: "EWR",
          destination: "FLL",
        },
        allFlights: [D, NEXT],
      }),
    });

    expect(onD(db).map((r) => [r.tail_number, r.placed_by])).toEqual([[SITE, "united"]]);
    const fleet = db
      .query("SELECT next_check_after FROM united_fleet WHERE tail_number = ?")
      .get(OLD) as { next_check_after: number };
    expect(fleet.next_check_after).toBeGreaterThanOrEqual(D.arrival_time);
  });
});
