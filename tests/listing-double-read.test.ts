/**
 * A tail the sheet has just listed is due in both jobs at once. Whichever job
 * reads united.com for it first, the other must not read the same page a
 * minute later. The real verifier, fleet discovery and sheet sync run here
 * against a stand-in checker and a fake clock: no test reaches united.com,
 * FR24, the sheet or any other host.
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
import { reconcileConsensus, setMeta, updateDatabase } from "../src/database/database";
import { recordSourceSuccess } from "../src/database/source-health";
import { runDiscoveryBatch } from "../src/scripts/fleet-discovery";
import { runVerifierTick } from "../src/scripts/starlink-verifier";
import type { FleetStats } from "../src/types";
import { makeFreshDb, utc } from "./helpers";
import {
  DAY,
  HOUR,
  type SimFleet,
  runClock,
  seedFleet,
  verifierAtPacesBefore6h,
} from "./united-check-sim";

const VERIFIER_BEAT = 60;
const DISCOVERY_BEAT = 90;
const T0 = utc("2026-12-01T00:00:00Z");
const STATS: FleetStats = {
  express: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
  mainline: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
};

let quiet: Array<{ mockRestore(): void }> = [];
beforeEach(() => {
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

const at = (sec: number) => setSystemTime(new Date(sec * 1000));

type Order = "verifier first" | "discovery first";
const ORDERS: Order[] = ["verifier first", "discovery first"];

interface Listed {
  db: Database;
  fleet: SimFleet;
  tail: string;
  /** Clock time of the sheet read that listed the tail. */
  listedAt: number;
  reads(): SimFleet["checks"];
  dueAt(): number;
  /** Each job's first tick after the listing, a few seconds apart, in `order`. */
  firstTicks(order: Order): Promise<void>;
}

/**
 * One tail we hold as not Starlink, which united.com goes on reading as
 * Viasat, listed by the sheet at T0. `discoveryDueInHours` is where its own
 * discovery turn stood before the listing.
 */
function listTail(opts: { discoveryDueInHours: number; withFlight?: boolean }): Listed {
  const db = makeFreshDb();
  at(T0);
  const fleet = seedFleet(db, T0, { equipped: 0, unequipped: 1 });
  setMeta(db, "united_check_budget", "[]", "UA");
  const [tail] = fleet.unequipped;
  db.query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?").run(
    T0 + Math.floor(opts.discoveryDueInHours * HOUR),
    tail
  );
  if (opts.withFlight !== false) fleet.scheduleFlight(db, tail, T0);
  const sheet = [
    {
      TailNumber: tail,
      Aircraft: "Boeing 737-900",
      WiFi: "StrLnk",
      sheet_gid: "100",
      sheet_type: "B737",
      fleet: "mainline" as const,
      OperatedBy: "United Airlines",
    },
  ];
  expect(updateDatabase(db, 1, sheet, STATS, "UA")).toBeNull();
  recordSourceSuccess(db, "sheet_scrape", "UA");
  reconcileConsensus(db);

  const reads = () => fleet.checks.filter((c) => c.tail === tail);
  const dueAt = () =>
    (
      db.query("SELECT next_check_after FROM united_fleet WHERE tail_number = ?").get(tail) as {
        next_check_after: number;
      }
    ).next_check_after;
  const verifier = () => runVerifierTick(db, fleet.verifier);
  const discovery = () => runDiscoveryBatch(db, 1, fleet.discovery);
  return {
    db,
    fleet,
    tail,
    listedAt: T0,
    reads,
    dueAt,
    async firstTicks(order) {
      const [first, second] =
        order === "verifier first" ? [verifier, discovery] : [discovery, verifier];
      at(T0 + 20);
      await first();
      at(T0 + 20 + VERIFIER_BEAT);
      await second();
    },
  };
}

describe("a newly listed tail, read by one job, is not read again by the other", () => {
  for (const order of ORDERS) {
    test(`${order}: one reading of united.com in the two jobs' first ticks, moved to the front`, async () => {
      // Its own discovery turn was a week off, so the listing moved it to now.
      const t = listTail({ discoveryDueInHours: 7 * 24 });
      expect(t.dueAt()).toBeLessThanOrEqual(t.listedAt);
      await t.firstTicks(order);
      expect(t.reads().map((c) => c.tail)).toEqual([t.tail]);
      expect(t.reads()[0].by).toBe(order === "verifier first" ? "verifier" : "discovery");
      // Read no later than it is today: on the first tick after the listing.
      expect(t.reads()[0].at - t.listedAt).toBeLessThanOrEqual(DISCOVERY_BEAT);
      t.db.close();
    });

    test(`${order}: one reading when its own discovery turn was already due`, async () => {
      const t = listTail({ discoveryDueInHours: -1 });
      await t.firstTicks(order);
      expect(t.reads().map((c) => c.tail)).toEqual([t.tail]);
      expect(t.reads()[0].at - t.listedAt).toBeLessThanOrEqual(DISCOVERY_BEAT);
      t.db.close();
    });

    test(`${order}: over the week after, no two readings inside an hour, and none added`, async () => {
      const week = async () => {
        const t = listTail({ discoveryDueInHours: 7 * 24 });
        await runClock({
          db: t.db,
          fleet: t.fleet,
          fromSec: T0 + 30,
          toSec: T0 + 7 * DAY,
          // The jobs' own beats, offset so `order` holds at every shared second.
          verifierEverySec: VERIFIER_BEAT,
          discoveryEverySec: DISCOVERY_BEAT,
          verifierTick: async () => {
            if (order === "discovery first") await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
            await runVerifierTick(t.db, t.fleet.verifier);
          },
          discoveryTick: async () => {
            if (order === "verifier first") await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
          },
        });
        const times = t.reads().map((c) => c.at);
        t.db.close();
        return times;
      };
      // The tail reads Viasat all week, so the verifier takes it on the 6 h pace.
      const times = await week();
      expect(times.length).toBeGreaterThanOrEqual(2);
      // listTail lists the tail at T0.
      expect(times[0] - T0).toBeLessThanOrEqual(DISCOVERY_BEAT);
      for (let i = 1; i < times.length; i++) {
        expect(times[i] - times[i - 1]).toBeGreaterThan(HOUR);
      }
      // No more readings than main made in the same week, and with the
      // verifier first, the pair a minute apart is one fewer: counted on the
      // pace main's count was made at.
      const held = verifierAtPacesBefore6h();
      const daily = await week();
      held.mockRestore();
      expect(daily.length).toBeLessThanOrEqual(READS_IN_WEEK_ON_MAIN[order]);
      if (order === "verifier first") {
        expect(daily.length).toBeLessThan(READS_IN_WEEK_ON_MAIN[order]);
      }
    }, 60_000);
  }

  test("after the verifier's reading, discovery's next turn is where its own reading would have set it", async () => {
    const own = listTail({ discoveryDueInHours: 7 * 24 });
    await own.firstTicks("discovery first");
    const ownWait = own.dueAt() - own.reads()[0].at;
    own.db.close();

    const t = listTail({ discoveryDueInHours: 7 * 24 });
    await t.firstTicks("verifier first");
    const wait = t.dueAt() - t.reads()[0].at;
    // The same pace, each spread a tenth either way.
    expect(wait).toBeGreaterThan(24 * HOUR);
    expect(wait / ownWait).toBeGreaterThan(0.8);
    expect(wait / ownWait).toBeLessThan(1.25);
    // The listing's priority is spent with the turn.
    const row = t.db
      .query("SELECT discovery_priority FROM united_fleet WHERE tail_number = ?")
      .get(t.tail) as { discovery_priority: number };
    expect(row.discovery_priority).toBeLessThan(0.9);
    // When that turn comes, discovery reads: the stand-in is used once. (Had
    // the verifier read the tail first in that tick, its reading would stand
    // in again: no page is read twice within the hour.)
    const later = Math.ceil(t.dueAt()) + 1;
    at(later);
    t.fleet.refreshFlights(t.db, later);
    const readsBefore = t.reads().length;
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    await runVerifierTick(t.db, t.fleet.verifier);
    expect(t.reads().filter((c) => c.by === "discovery").length).toBe(1);
    expect(t.reads().length).toBe(readsBefore + 1);
    t.db.close();
  });
});

describe("what the mend must not hold back", () => {
  test("a tail with no flight on file is read by discovery on its first tick", async () => {
    const t = listTail({ discoveryDueInHours: 7 * 24, withFlight: false });
    await t.firstTicks("verifier first");
    expect(t.reads().map((c) => c.by)).toEqual(["discovery"]);
    expect(t.reads()[0].at - t.listedAt).toBeLessThanOrEqual(DISCOVERY_BEAT + VERIFIER_BEAT);
    t.db.close();
  });

  test("a reading made minutes before the listing is the listing's look: no second reading in the hour", async () => {
    // Discovery read it on its own turn at 23:40; the sheet listed it at 00:00.
    // Read again twenty minutes later the page is the same.
    const db = makeFreshDb();
    at(T0 - 20 * 60);
    const fleet = seedFleet(db, T0, { equipped: 0, unequipped: 1 });
    setMeta(db, "united_check_budget", "[]", "UA");
    const [tail] = fleet.unequipped;
    db.query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?").run(
      T0 - 30 * 60,
      tail
    );
    await runDiscoveryBatch(db, 1, fleet.discovery);
    expect(fleet.checks.length).toBe(1);
    const turn = (
      db.query("SELECT next_check_after FROM united_fleet WHERE tail_number = ?").get(tail) as {
        next_check_after: number;
      }
    ).next_check_after;

    at(T0);
    const sheet = [
      {
        TailNumber: tail,
        Aircraft: "Boeing 737-900",
        WiFi: "StrLnk",
        sheet_gid: "100",
        sheet_type: "B737",
        fleet: "mainline" as const,
        OperatedBy: "United Airlines",
      },
    ];
    expect(updateDatabase(db, 1, sheet, STATS, "UA")).toBeNull();
    reconcileConsensus(db);
    at(T0 + 20);
    await runDiscoveryBatch(db, 1, fleet.discovery);
    await runVerifierTick(db, fleet.verifier);
    expect(fleet.checks.map((c) => c.by)).toEqual(["discovery"]);
    // Its turn stays where discovery's own reading put it.
    expect(
      db.query("SELECT next_check_after FROM united_fleet WHERE tail_number = ?").get(tail)
    ).toEqual({ next_check_after: turn });
    db.close();
  });

  test("a verifier check that found another aircraft on the flight leaves discovery's turn", async () => {
    const t = listTail({ discoveryDueInHours: 7 * 24 });
    at(T0 + 20);
    await runVerifierTick(t.db, {
      ...t.fleet.verifier,
      checker: async (...args) => ({
        ...(await t.fleet.verifier.checker(...args)),
        tailNumber: "N99999",
      }),
    });
    expect(t.reads().length).toBe(1);
    at(T0 + 20 + VERIFIER_BEAT);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    expect(t.reads().map((c) => c.by)).toEqual(["verifier", "discovery"]);
    t.db.close();
  });

  test("a verifier check that failed leaves discovery's turn", async () => {
    const t = listTail({ discoveryDueInHours: 7 * 24 });
    at(T0 + 20);
    await runVerifierTick(t.db, {
      ...t.fleet.verifier,
      checker: async (...args) => ({
        ...(await t.fleet.verifier.checker(...args)),
        wifiProvider: null,
        error: "timeout",
      }),
    });
    at(T0 + 20 + VERIFIER_BEAT);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    expect(t.reads().map((c) => c.by)).toEqual(["verifier", "discovery"]);
    t.db.close();
  });
});

/**
 * Readings of the one listed tail in the week after its listing, counted by
 * running the third test above on main at 083191f. A ceiling for this branch:
 * the mend may remove readings and add none.
 */
const READS_IN_WEEK_ON_MAIN: Record<Order, number> = {
  "verifier first": 12,
  "discovery first": 11,
};
