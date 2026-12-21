/**
 * A plane whose schedule reads come back with nothing ahead keeps its stored
 * legs for a while, since one empty answer may be the vendor's blank; past
 * UNCONFIRMED_SCHEDULE_HOLD_SEC they come off. Before that hold, N37551's
 * last listed day stood for 54 hours of empty reads (19 to 21 Dec 2026), and
 * every surface answered its old flights "yes, N37551", where united.com had
 * one of them (UA1518) on N57466, a Viasat plane we don't follow.
 *
 * Seeded through the real writers on a fresh database; the updater's vendor
 * and the request path's lookup are stubs, so no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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

/** The flight updater's read of the tail at `at` that listed `flights`. */
function tailRead(db: Database, flights: Leg[], at: number): void {
  const now = Date.now;
  Date.now = () => at * 1000;
  try {
    updateFlights(db, TAIL, flights);
    updateLastFlightCheck(db, TAIL, true);
  } finally {
    Date.now = now;
  }
}

/** One tick of the running updater, its vendor answering nothing ahead. */
async function emptyRead(db: Database): Promise<string[]> {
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

function listedSince(db: Database, readAgo: number): Database {
  addPlane(db, TAIL, "Starlink", { aircraft: "Boeing 737 MAX 9" });
  tailRead(db, [OUT, BACK], NOW - readAgo);
  return db;
}

type Answer = { hasStarlink: boolean | null; flights?: Array<{ tail_number?: string }> };

async function answer(db: Database, path: string, host: string): Promise<Answer> {
  const r = await bodyOf(createApp(db), `${path}?flight_number=UA1647&date=${DATE}`, host);
  expect(r.status).toBe(200);
  return JSON.parse(r.text) as Answer;
}

const names = (a: Answer) => (a.flights ?? []).map((f) => f.tail_number);

beforeAll(() => setAssignmentFetcher(async () => []));
afterAll(() => setAssignmentFetcher(null));

describe("an empty read of a plane whose last listed day is older than the hold", () => {
  test("takes its legs ahead off, and no answer names it on them", async () => {
    const db = listedSince(makeFreshDb(), 30 * HOUR);
    expect((await answer(db, "/api/check-flight", UA_SITE)).hasStarlink).toBe(true);

    expect(await emptyRead(db)).toEqual([TAIL]);

    const left = db
      .query("SELECT COUNT(*) AS n FROM upcoming_flights WHERE tail_number = ?")
      .get(TAIL) as { n: number };
    expect(left.n).toBe(0);

    const ext = await answer(db, "/api/check-flight", UA_SITE);
    expect(ext.hasStarlink).not.toBe(true);
    expect(names(ext)).not.toContain(TAIL);
    const hub = await answer(db, "/api/check-any-flight", HUB);
    expect(hub.hasStarlink).not.toBe(true);
    expect(names(hub)).not.toContain(TAIL);

    expect(getTailUpcomingFlights(db, "UA", TAIL)).toEqual([]);
    const board = getRouteFlightLegs(db, "UA", "EWR", "TPA", NOW);
    expect(board.filter((l) => l.tail_number === TAIL)).toEqual([]);
    db.close();
  });

  test("withdraws the log's sighting, which the tail seen there again clears", async () => {
    const db = listedSince(makeFreshDb(), 30 * HOUR);
    await emptyRead(db);
    const stamp = () =>
      (
        db
          .query(
            "SELECT withdrawn_at FROM flight_assignment_log WHERE tail_number = ? AND flight_number = 'UA1647'"
          )
          .get(TAIL) as { withdrawn_at: number | null }
      ).withdrawn_at;
    expect(stamp()).not.toBeNull();

    tailRead(db, [OUT], NOW + 60);
    expect(stamp()).toBeNull();
    expect((await answer(db, "/api/check-flight", UA_SITE)).hasStarlink).toBe(true);
    db.close();
  });
});

describe("an empty read inside the hold", () => {
  test("keeps the plane's legs, as one blank answer proves nothing", async () => {
    const db = listedSince(makeFreshDb(), UNCONFIRMED_SCHEDULE_HOLD_SEC - HOUR);
    // Due for a read by the updater's own clock: a failed read an hour later.
    db.run("UPDATE starlink_planes SET last_flight_check = ?, consecutive_failures = 0", [
      NOW - 2 * HOUR,
    ]);
    expect(await emptyRead(db)).toEqual([TAIL]);

    const left = db
      .query("SELECT COUNT(*) AS n FROM upcoming_flights WHERE tail_number = ?")
      .get(TAIL) as { n: number };
    expect(left.n).toBe(2);
    const ext = await answer(db, "/api/check-flight", UA_SITE);
    expect(ext.hasStarlink).toBe(true);
    expect(names(ext)).toContain(TAIL);
    db.close();
  });
});
