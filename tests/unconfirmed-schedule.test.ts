/**
 * A listed plane whose schedule reads come back with nothing ahead keeps its
 * stored legs through one such read, since one empty answer may be the
 * vendor's blank; a second failed read in a row, the legs older than
 * UNCONFIRMED_SCHEDULE_HOLD_SEC, takes them off. Before this, N37551's last
 * listed day stood through 54 hours of empty reads (19 to 21 Dec 2026), and
 * every surface answered its old flights "yes, N37551", where united.com had
 * one of them (UA1518) on N57466, a Viasat plane we don't follow.
 *
 * Reads are spaced at production's lap: the saturated updater comes round each
 * plane about every 8.3 hours, so an hours-only hold of 8 never held anything.
 * Seeded through the real writers on a fresh database; the updater's vendor
 * and the request path's lookup are stubs, so no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { startFlightUpdater } from "../src/api/flight-updater";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import {
  UNCONFIRMED_SCHEDULE_HOLD_SEC,
  updateFlights,
  updateLastFlightCheck,
} from "../src/database/database";
import { getRouteFlightLegs } from "../src/database/route-flights";
import { getTailUpcomingFlights } from "../src/database/tails";
import { createApp } from "../src/server/app";
import { addPlane, bodyOf, makeFreshDb } from "./helpers";

const UA_SITE = "unitedstarlinktracker.com";
const HUB = "airlinestarlinktracker.com";
const HOUR = 3600;
/** Production's gap between two reads of one plane (p50, 18-21 Dec 2026). */
const LAP = Math.round(8.3 * HOUR);
const NOW = Math.floor(Date.now() / 1000);
const TAIL = "N37551";

const leg = (fn: string, dep: string, arr: string, at: number) => ({
  flight_number: fn,
  departure_airport: dep,
  arrival_airport: arr,
  departure_time: at,
  arrival_time: at + 3 * HOUR,
});
type Leg = ReturnType<typeof leg>;

const OUT = leg("UA1647", "EWR", "TPA", NOW + 4 * HOUR);
const BACK = leg("UA1648", "TPA", "EWR", NOW + 8 * HOUR);
const DATE = departureLocalDate(OUT.departure_airport, OUT.departure_time);

const at = (sec: number) => setSystemTime(new Date(sec * 1000));

/** The flight updater's read of the tail at `when` that listed `flights`. */
function listingRead(db: Database, flights: Leg[], when: number): void {
  at(when);
  updateFlights(db, TAIL, flights);
  updateLastFlightCheck(db, TAIL, true);
}

/** One tick of the running updater at `when`, its vendor answering nothing ahead. */
async function emptyRead(db: Database, when: number): Promise<string[]> {
  at(when);
  const asked: string[] = [];
  const handle = startFlightUpdater(db, {
    api: {
      getUpcomingFlights: async (tail: string) => {
        asked.push(tail);
        return [];
      },
    },
  });
  try {
    await handle?.tick();
  } finally {
    handle?.stop();
  }
  return asked;
}

function listed(listedAt: number): Database {
  const db = makeFreshDb();
  addPlane(db, TAIL, "Starlink", { aircraft: "Boeing 737 MAX 9" });
  listingRead(db, [OUT, BACK], listedAt);
  return db;
}

const legsLeft = (db: Database) =>
  (
    db.query("SELECT COUNT(*) AS n FROM upcoming_flights WHERE tail_number = ?").get(TAIL) as {
      n: number;
    }
  ).n;

const withdrawnAt = (db: Database) =>
  (
    db
      .query(
        "SELECT withdrawn_at FROM flight_assignment_log WHERE tail_number = ? AND flight_number = 'UA1647'"
      )
      .get(TAIL) as { withdrawn_at: number | null }
  ).withdrawn_at;

type Answer = { hasStarlink: boolean | null; flights?: Array<{ tail_number?: string }> };

async function answer(db: Database, path: string, host: string): Promise<Answer> {
  at(NOW);
  const r = await bodyOf(createApp(db), `${path}?flight_number=UA1647&date=${DATE}`, host);
  expect(r.status).toBe(200);
  return JSON.parse(r.text) as Answer;
}

const names = (a: Answer) => (a.flights ?? []).map((f) => f.tail_number);

beforeAll(() => setAssignmentFetcher(async () => []));
afterAll(() => setAssignmentFetcher(null));
afterEach(() => setSystemTime());

describe("one empty read after a listing, a lap later", () => {
  test("keeps the plane's legs, as one blank answer proves nothing", async () => {
    const db = listed(NOW - LAP);
    expect(await emptyRead(db, NOW)).toEqual([TAIL]);

    expect(legsLeft(db)).toBe(2);
    expect(withdrawnAt(db)).toBeNull();
    const ext = await answer(db, "/api/check-flight", UA_SITE);
    expect(ext.hasStarlink).toBe(true);
    expect(names(ext)).toContain(TAIL);
    db.close();
  });
});

describe("a second empty read in a row, a lap after the first", () => {
  test("takes the plane's legs ahead off, and no answer names it on them", async () => {
    const db = listed(NOW - 2 * LAP);
    await emptyRead(db, NOW - LAP);
    expect(legsLeft(db)).toBe(2);
    expect((await answer(db, "/api/check-flight", UA_SITE)).hasStarlink).toBe(true);

    expect(await emptyRead(db, NOW)).toEqual([TAIL]);
    expect(legsLeft(db)).toBe(0);

    const ext = await answer(db, "/api/check-flight", UA_SITE);
    expect(ext.hasStarlink).not.toBe(true);
    expect(names(ext)).not.toContain(TAIL);
    const hub = await answer(db, "/api/check-any-flight", HUB);
    expect(hub.hasStarlink).not.toBe(true);
    expect(names(hub)).not.toContain(TAIL);

    expect(getTailUpcomingFlights(db, "UA", TAIL, NOW)).toEqual([]);
    const board = getRouteFlightLegs(db, "UA", "EWR", "TPA", NOW);
    expect(board.filter((l) => l.tail_number === TAIL)).toEqual([]);
    db.close();
  });

  test("withdraws the log's sighting, which the plane seen there again clears", async () => {
    const db = listed(NOW - 2 * LAP);
    await emptyRead(db, NOW - LAP);
    await emptyRead(db, NOW);
    expect(withdrawnAt(db)).not.toBeNull();

    listingRead(db, [OUT], NOW + 60);
    expect(withdrawnAt(db)).toBeNull();
    expect((await answer(db, "/api/check-flight", UA_SITE)).hasStarlink).toBe(true);
    db.close();
  });

  test("keeps legs a read listed inside the hold", async () => {
    const listedAt = NOW - UNCONFIRMED_SCHEDULE_HOLD_SEC + 360;
    const db = listed(listedAt);
    expect(await emptyRead(db, listedAt + Math.round(4.1 * HOUR))).toEqual([TAIL]);
    expect(await emptyRead(db, NOW)).toEqual([TAIL]);
    expect(legsLeft(db)).toBe(2);
    db.close();
  });
});

describe("a second empty read while the source answers much of the airline with nothing", () => {
  const FLEET = 60;
  /** The airline's other listed planes, read in the hour before `when`, `empty` of them with nothing. */
  function fleetRead(db: Database, empty: number, when: number, airline = "UA"): void {
    for (let i = 0; i < FLEET; i++) {
      const tail = `${airline}-${i}`;
      if (!db.query("SELECT 1 FROM starlink_planes WHERE TailNumber = ?").get(tail)) {
        addPlane(db, tail, "Starlink", { airline });
      }
      at(when - 60 - i * 50);
      updateLastFlightCheck(db, tail, i >= empty);
    }
  }
  /** The plane listed two laps ago and read empty a lap ago, then `others` read, then its second empty read. */
  async function secondEmptyRead(others: (db: Database) => void): Promise<Database> {
    const db = listed(NOW - 2 * LAP);
    await emptyRead(db, NOW - LAP);
    others(db);
    expect(await emptyRead(db, NOW)).toEqual([TAIL]);
    return db;
  }

  test("keeps the plane's legs, and the answer that names it", async () => {
    const db = await secondEmptyRead((db) => fleetRead(db, FLEET, NOW));
    expect(legsLeft(db)).toBe(2);
    expect(withdrawnAt(db)).toBeNull();
    expect((await answer(db, "/api/check-flight", UA_SITE)).hasStarlink).toBe(true);
    db.close();
  });

  test("keeps them when half the reads are empty", async () => {
    const db = await secondEmptyRead((db) => fleetRead(db, FLEET / 2, NOW));
    expect(legsLeft(db)).toBe(2);
    db.close();
  });

  test("keeps them at the first read after hours without any", async () => {
    const db = await secondEmptyRead((db) => fleetRead(db, FLEET, NOW - 5 * HOUR));
    expect(legsLeft(db)).toBe(2);
    db.close();
  });

  test("keeps them when only this airline's reads are empty", async () => {
    const db = await secondEmptyRead((db) => {
      fleetRead(db, FLEET, NOW);
      for (const other of ["HA", "AS", "QR"]) fleetRead(db, 0, NOW, other);
    });
    expect(legsLeft(db)).toBe(2);
    db.close();
  });

  test("ends them when only another airline's reads are empty", async () => {
    const db = await secondEmptyRead((db) => {
      fleetRead(db, 0, NOW);
      for (const other of ["HA", "AS", "QR"]) fleetRead(db, FLEET, NOW, other);
    });
    expect(legsLeft(db)).toBe(0);
    db.close();
  });

  test("ends them when an ordinary share of the airline is parked", async () => {
    const db = await secondEmptyRead((db) => fleetRead(db, FLEET / 5, NOW));
    expect(legsLeft(db)).toBe(0);
    db.close();
  });

  test("ends them at the plane's next empty read once the source is back", async () => {
    const db = await secondEmptyRead((db) => fleetRead(db, FLEET, NOW));
    const later = NOW + 2 * HOUR;
    fleetRead(db, 0, later);
    // The plane's fourth-hour leg is still ahead; its backoff has run out.
    expect(await emptyRead(db, later)).toEqual([TAIL]);
    expect(legsLeft(db)).toBe(0);
    db.close();
  });
});
