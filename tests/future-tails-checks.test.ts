/**
 * A fleet row only the sheet's Future tab holds up must add no check of
 * united.com: whether those checks may grow is the owner's decision, still
 * open, and the daily ceiling is a limit, not a quota, so on any day under it
 * each such row read would be one more check. A separate look at #777 ran
 * seven such rows flying United numbers through two simulated days and
 * counted 14 more checks than without them.
 *
 * Here the real verifier and fleet discovery run against a stand-in checker
 * and a fake clock (united-check-sim.ts). No test reaches any host.
 */

import type { Database } from "bun:sqlite";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { setMeta } from "../src/database/database";
import { admitFutureTabTails } from "../src/database/future-tails";
import { admitSightedTails } from "../src/database/sighted-tails";
import { runDiscoveryBatch } from "../src/scripts/fleet-discovery";
import { runVerifierTick } from "../src/scripts/starlink-verifier";
import { makeFreshDb, utc } from "./helpers";
import { DAY, HOUR, type SimCheck, runClock, seedFleet } from "./united-check-sim";

const T0 = utc("2026-12-01T00:00:00Z");
const DAYS = 2;
/** The tails the Future tab alone named on 18 Dec 2026, the look's seven. */
const FUTURE = ["N517GJ", "N527GJ", "N528GJ", "N584GJ", "N644SY", "N645SY", "N646SY"];
/** United Express numbers, so a sighting on one is the sighting rule's. */
const flightOf = (i: number) => `${4000 + i}`;

let quiet: Array<{ mockRestore(): void }> = [];
beforeEach(() => {
  setSystemTime(new Date(T0 * 1000));
  quiet = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
  ];
});
afterEach(() => {
  for (const q of quiet) q.mockRestore();
  setSystemTime();
});
afterAll(() => setSystemTime());

/** Our flight lookups saw the tail on its United number two hours ago. */
function sighted(db: Database, tail: string, flight: string): void {
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, '2026-11-30', 'KORD', 'KCLE', ?, ?, ?, ?, ?)`
  ).run(`UA${flight}`, tail, T0 - 2 * HOUR, T0 - HOUR, T0 - 3 * HOUR, T0 - 3 * HOUR);
}

/**
 * Two days of the verifier (60 s) and discovery (90 s, with the sighting job
 * on the same beat) over 60 equipped and 20 unequipped listed tails, the
 * look's smaller fleet. `futureTab` gives the seven Future-tab rows;
 * `flying` has each of the seven fly a United number, which FR24's per-tail
 * lookup returns and the stand-in answers Starlink for; `sightings` logs
 * each on that number, as our flight lookups would.
 */
async function simulate(opts: {
  futureTab: boolean;
  flying: boolean;
  sightings: boolean;
}): Promise<SimCheck[]> {
  // The re-check spread draws on Math.random: every run draws the same numbers.
  let seed = 42;
  const random = spyOn(Math, "random").mockImplementation(() => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  });
  const db = makeFreshDb();
  const fleet = seedFleet(db, T0, { equipped: 60, unequipped: 20 });
  setMeta(db, "united_check_budget", "[]", "UA");
  FUTURE.forEach((tail, i) => {
    if (opts.flying) fleet.flyUnlisted(tail, flightOf(i), true);
    if (opts.sightings) sighted(db, tail, flightOf(i));
  });
  if (opts.futureTab) {
    expect(admitFutureTabTails(db, "UA", FUTURE, "express", T0)).toEqual(FUTURE);
  }
  await runClock({
    db,
    fleet,
    fromSec: T0,
    toSec: T0 + DAYS * DAY,
    verifierEverySec: 60,
    discoveryEverySec: 90,
    verifierTick: () => runVerifierTick(db, fleet.verifier),
    discoveryTick: async () => {
      admitSightedTails(db, "UA");
      await runDiscoveryBatch(db, 1, fleet.discovery);
    },
  });
  db.close();
  random.mockRestore();
  return fleet.checks;
}

const listed = (checks: readonly SimCheck[]) => checks.filter((c) => c.kind !== "unlisted");
const ofFuture = (checks: readonly SimCheck[]) => checks.filter((c) => c.kind === "unlisted");
/** Each check's time, tail and job: lateBy carries the stand-in's own due-time read. */
const when = (checks: readonly SimCheck[]) => checks.map((c) => [c.at, c.tail, c.by]);

describe("Future-tab rows and checks of united.com", () => {
  test("seven Future-only rows flying United numbers add no check in two days", async () => {
    const without = await simulate({ futureTab: false, flying: true, sightings: false });
    const withRows = await simulate({ futureTab: true, flying: true, sightings: false });

    // The run does check: the listed tails' own reads are there to compare.
    expect(listed(without).length).toBeGreaterThan(0);
    expect(ofFuture(without)).toEqual([]);
    expect(ofFuture(withRows)).toEqual([]);
    // Every listed tail is read at the same moment, by the same job.
    expect(when(listed(withRows))).toEqual(when(listed(without)));
    expect(withRows.length).toBe(without.length);
  }, 120_000);

  test("once our lookups see them on United numbers, they get the checks the sighting rows would have had, and no more", async () => {
    // Without the tab the sighting job makes each row from its sighting;
    // with it, the Future-tab rows already stand and the sighting frees them.
    const bySighting = await simulate({ futureTab: false, flying: true, sightings: true });
    const fromTab = await simulate({ futureTab: true, flying: true, sightings: true });

    expect(ofFuture(bySighting).length).toBeGreaterThan(0);
    expect(fromTab.length).toBe(bySighting.length);
    expect(when(fromTab)).toEqual(when(bySighting));
  }, 120_000);
});
