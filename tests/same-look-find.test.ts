/**
 * The verifier's reading of a listed tail can be the one that moves the
 * consensus to Starlink. Fleet discovery's turn for that tail, due in the same
 * minute, announces the find from that reading instead of reading the page
 * again: one United check per find, not two. The real verifier, discovery
 * and sheet sync run here against the stand-in checker and a fake clock: no
 * test reaches united.com, FR24, Slack, the sheet or any other host.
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
import {
  getMeta,
  reconcileConsensus,
  setMeta,
  syncSpreadsheetToFleet,
  updateDatabase,
} from "../src/database/database";
import { recordSourceSuccess } from "../src/database/source-health";
import { COUNTERS, metrics } from "../src/observability";
import { runDiscoveryBatch } from "../src/scripts/fleet-discovery";
import { runVerifierTick } from "../src/scripts/starlink-verifier";
import type { FleetStats } from "../src/types";
import { BROWSER_USER, useHostFacts } from "../src/utils/checking-browser";
import { makeFreshDb, utc } from "./helpers";
import { DAY, HOUR, type SimFleet, runClock, seedFleet } from "./united-check-sim";

const T0 = utc("2026-12-01T00:00:00Z");
const STATS: FleetStats = {
  express: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
  mainline: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
};

let lines: string[] = [];
let increments: Array<{ name: string; tags: Record<string, string> }> = [];
let quiet: Array<{ mockRestore(): void }> = [];
beforeEach(() => {
  lines = [];
  increments = [];
  const keep = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  quiet = [
    spyOn(console, "log").mockImplementation(keep),
    spyOn(console, "error").mockImplementation(keep),
    spyOn(metrics, "increment").mockImplementation((name, tags) => {
      increments.push({ name, tags: (tags ?? {}) as Record<string, string> });
    }),
  ];
});
afterEach(() => {
  for (const q of quiet) q.mockRestore();
  setSystemTime();
});
afterAll(() => setSystemTime());

const at = (sec: number) => setSystemTime(new Date(sec * 1000));

interface Refitted {
  db: Database;
  fleet: SimFleet;
  tail: string;
  /** Clock time the verifier's tick runs: its reading is the third Starlink one. */
  readAt: number;
  reads(): SimFleet["checks"];
  row(): {
    starlink_status: string;
    verified_wifi: string | null;
    check_attempts: number;
    last_check_error: string | null;
    next_check_after: number;
  };
}

/**
 * A tail we held as not Starlink, refitted: two Starlink readings already on
 * file, four and five days old, the sheet lists it, and its discovery turn is due. The
 * next reading of united.com is the third Starlink one in a row, which
 * settles the consensus to Starlink.
 */
function refittedTail(opts: { failing?: number } = {}): Refitted {
  const db = makeFreshDb();
  at(T0);
  const fleet = seedFleet(db, T0, { equipped: 0, unequipped: 1 });
  setMeta(db, "united_check_budget", "[]", "UA");
  const [tail] = fleet.unequipped;
  fleet.retrofit(tail);
  const addRead = db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, route, error, tail_confirmed, airline)
     VALUES (?, 'united', ?, 1, 'Starlink', 'Boeing 737-900', 'UA5000', 'SFO-EWR', NULL, 1, 'UA')`
  );
  addRead.run(tail, T0 - 5 * DAY);
  addRead.run(tail, T0 - 4 * DAY);
  if (opts.failing) {
    db.query(
      "UPDATE united_fleet SET check_attempts = ?, last_check_error = 'No upcoming flights' WHERE tail_number = ?"
    ).run(opts.failing, tail);
  }
  fleet.scheduleFlight(db, tail, T0);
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
  db.query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?").run(T0, tail);
  return {
    db,
    fleet,
    tail,
    readAt: T0 + 20,
    reads: () => fleet.checks.filter((c) => c.tail === tail),
    row: () =>
      db
        .query(
          `SELECT starlink_status, verified_wifi, check_attempts, last_check_error, next_check_after
           FROM united_fleet WHERE tail_number = ?`
        )
        .get(tail) as ReturnType<Refitted["row"]>,
  };
}

const announced = (tail: string) =>
  lines.filter((l) => l.includes(`DISCOVERY: ${tail} has Starlink!`));
const noticed = (tail: string) =>
  lines.filter((l) => l.includes("New Starlink plane") && l.includes(tail));
const toConfirmed = () =>
  increments.filter((i) => i.name === COUNTERS.FLEET_STATUS_CHANGE && i.tags.to === "confirmed");

describe("a find made by the verifier's reading is announced from that reading", () => {
  test("the verifier reads, discovery's due turn announces the find and reads nothing", async () => {
    const t = refittedTail();
    expect(t.row().starlink_status).not.toBe("confirmed");
    at(t.readAt);
    await runVerifierTick(t.db, t.fleet.verifier);
    expect(t.reads().map((c) => c.by)).toEqual(["verifier"]);
    at(t.readAt + 60);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);

    expect(t.reads().map((c) => c.by)).toEqual(["verifier"]);
    const row = t.row();
    expect(row.starlink_status).toBe("confirmed");
    expect(row.verified_wifi).toBe("Starlink");
    expect(row.next_check_after).toBeGreaterThan(t.readAt + HOUR);
    expect(announced(t.tail).length).toBe(1);
    expect(noticed(t.tail).length).toBe(1);
    // The notice names the flight the verifier read it on.
    expect(noticed(t.tail)[0]).toMatch(/UA\d+ [A-Z]{3}→[A-Z]{3}/);
    expect(toConfirmed().length).toBe(1);
    expect(toConfirmed()[0].tags.airline).toBeTruthy();
    const skip = increments.find(
      (i) => i.name === COUNTERS.FLEET_CHECK_SKIPPED && i.tags.reason === "just_read"
    );
    expect(skip?.tags.airline).toBeTruthy();
    t.db.close();
  });

  test("the same announcement discovery's own reading makes, with one reading fewer", async () => {
    const own = refittedTail();
    at(own.readAt + 60);
    await runDiscoveryBatch(own.db, 1, own.fleet.discovery);
    expect(own.reads().map((c) => c.by)).toEqual(["discovery"]);
    const ownRow = own.row();
    const ownCounts = {
      announced: announced(own.tail).length,
      noticed: noticed(own.tail).length,
      toConfirmed: toConfirmed().length,
    };
    own.db.close();

    lines = [];
    increments = [];
    const t = refittedTail();
    at(t.readAt);
    await runVerifierTick(t.db, t.fleet.verifier);
    at(t.readAt + 60);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    expect(t.reads().length).toBe(own.reads().length);
    expect({
      announced: announced(t.tail).length,
      noticed: noticed(t.tail).length,
      toConfirmed: toConfirmed().length,
    }).toEqual(ownCounts);
    const row = t.row();
    expect(row.starlink_status).toBe(ownRow.starlink_status);
    expect(row.verified_wifi).toBe(ownRow.verified_wifi);
    // The next turn on the confirmed pace, each spread a tenth either way.
    const wait = row.next_check_after - t.readAt;
    const ownWait = ownRow.next_check_after - (own.readAt + 60);
    expect(wait / ownWait).toBeGreaterThan(0.8);
    expect(wait / ownWait).toBeLessThan(1.25);
    t.db.close();
  });

  test("announced once over the week after, with no two readings inside an hour", async () => {
    const t = refittedTail();
    await runClock({
      db: t.db,
      fleet: t.fleet,
      fromSec: t.readAt,
      toSec: t.readAt + 7 * DAY,
      verifierEverySec: 60,
      discoveryEverySec: 90,
      verifierTick: async () => {
        await runVerifierTick(t.db, t.fleet.verifier);
      },
      discoveryTick: async () => {
        await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
      },
    });
    expect(t.reads()[0].by).toBe("verifier");
    const times = t.reads().map((c) => c.at);
    for (let i = 1; i < times.length; i++) {
      expect(times[i] - times[i - 1]).toBeGreaterThan(HOUR);
    }
    expect(announced(t.tail).length).toBe(1);
    expect(noticed(t.tail).length).toBe(1);
    expect(toConfirmed().length).toBe(1);
    expect(t.row().starlink_status).toBe("confirmed");
    t.db.close();
  }, 60_000);

  test("a failing tail keeps its count of failures and last error", async () => {
    const t = refittedTail({ failing: 4 });
    at(t.readAt);
    await runVerifierTick(t.db, t.fleet.verifier);
    at(t.readAt + 60);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    expect(t.reads().map((c) => c.by)).toEqual(["verifier"]);
    const row = t.row();
    expect(row.starlink_status).toBe("confirmed");
    expect(row.check_attempts).toBe(4);
    expect(row.last_check_error).not.toBeNull();
    expect(announced(t.tail).length).toBe(1);
    t.db.close();
  });
});

describe("the sheet sync between the verifier's reading and discovery's turn", () => {
  test("the find is announced once, from the verifier's reading, with one United check", async () => {
    const t = refittedTail();
    at(t.readAt);
    await runVerifierTick(t.db, t.fleet.verifier);
    at(t.readAt + 30);
    syncSpreadsheetToFleet(t.db, "UA");
    // The sync leaves the status to discovery's turn: no change is counted here.
    expect(t.row().starlink_status).not.toBe("confirmed");
    expect(toConfirmed().length).toBe(0);
    at(t.readAt + 60);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);

    expect(t.reads().map((c) => c.by)).toEqual(["verifier"]);
    expect(t.row().starlink_status).toBe("confirmed");
    expect(announced(t.tail).length).toBe(1);
    expect(noticed(t.tail).length).toBe(1);
    expect(noticed(t.tail)[0]).toMatch(/UA\d+ [A-Z]{3}→[A-Z]{3}/);
    expect(toConfirmed().length).toBe(1);
    t.db.close();
  });

  test("a second run of either job announces nothing more", async () => {
    const t = refittedTail();
    at(t.readAt);
    await runVerifierTick(t.db, t.fleet.verifier);
    at(t.readAt + 30);
    syncSpreadsheetToFleet(t.db, "UA");
    at(t.readAt + 60);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    at(t.readAt + 90);
    syncSpreadsheetToFleet(t.db, "UA");
    t.db
      .query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?")
      .run(t.readAt + 90, t.tail);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    at(t.readAt + 2 * HOUR);
    syncSpreadsheetToFleet(t.db, "UA");

    expect(t.reads().map((c) => c.by)).toEqual(["verifier"]);
    expect(t.row().starlink_status).toBe("confirmed");
    expect(announced(t.tail).length).toBe(1);
    expect(noticed(t.tail).length).toBe(1);
    expect(toConfirmed().length).toBe(1);
    t.db.close();
  });

  test("with no discovery turn inside the hour, the sync confirms the listing as before", async () => {
    const t = refittedTail();
    at(t.readAt);
    await runVerifierTick(t.db, t.fleet.verifier);
    at(t.readAt + HOUR + 60);
    syncSpreadsheetToFleet(t.db, "UA");
    expect(t.row().starlink_status).toBe("confirmed");
    expect(toConfirmed().length).toBe(1);
    t.db.close();
  });

  test("announced once over the week after, with the sync every hour", async () => {
    const t = refittedTail();
    await runClock({
      db: t.db,
      fleet: t.fleet,
      fromSec: t.readAt,
      toSec: t.readAt + 7 * DAY,
      verifierEverySec: 60,
      discoveryEverySec: 90,
      // The hour's sync runs after the verifier's tick and before discovery's.
      verifierTick: async () => {
        await runVerifierTick(t.db, t.fleet.verifier);
        if ((Math.floor(Date.now() / 1000) - t.readAt) % HOUR === 0) {
          syncSpreadsheetToFleet(t.db, "UA");
        }
      },
      discoveryTick: async () => {
        await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
      },
    });
    expect(t.reads()[0].by).toBe("verifier");
    const times = t.reads().map((c) => c.at);
    for (let i = 1; i < times.length; i++) {
      expect(times[i] - times[i - 1]).toBeGreaterThan(HOUR);
    }
    expect(announced(t.tail).length).toBe(1);
    expect(noticed(t.tail).length).toBe(1);
    expect(toConfirmed().length).toBe(1);
    expect(t.row().starlink_status).toBe("confirmed");
    t.db.close();
  }, 60_000);
});

interface SwapCaptured {
  db: Database;
  fleet: SimFleet;
  /** The tail the reading names: on the roster, not on the sheet, not settled. */
  tail: string;
  readAt: number;
  /** Every call the jobs made to the stand-in checker, whatever tail it was for. */
  checks(): SimFleet["checks"];
  status(): string;
}

/**
 * A newly fitted tail the sheet does not list yet: one Starlink reading three
 * days old, then a "None" reading a day old, which the consensus discounts
 * as a regional flap. The verifier, checking another plane's flight, finds
 * this tail on it showing Starlink (a swap capture): the second Starlink
 * reading, which settles the consensus to Starlink. No listing row takes the
 * settle, so the roster waits for discovery's turn, moved up to now. Its two
 * newest readings are Starlink and "None", so the hourly reconcile does not
 * hold it back as a retrofit (retrofittedNegatives).
 */
function swapCapturedTail(): SwapCaptured {
  const db = makeFreshDb();
  at(T0);
  const fleet = seedFleet(db, T0, { equipped: 2, unequipped: 1, lastReadHoursAgo: [100, 100] });
  setMeta(db, "united_check_budget", "[]", "UA");
  // equipped[0] has no flight; equipped[1] is the one the verifier reads.
  const [, carrier] = fleet.equipped;
  const [tail] = fleet.unequipped;
  db.query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number IN (?, ?)").run(
    T0 + 7 * DAY,
    ...fleet.equipped
  );
  db.query("DELETE FROM starlink_verification_log WHERE tail_number = ?").run(tail);
  db.query(
    `UPDATE united_fleet SET starlink_status = 'unknown', verified_wifi = NULL, verified_at = NULL,
            next_check_after = ? WHERE tail_number = ?`
  ).run(T0 + 7 * DAY, tail);
  const addRead = db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, route, error, tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, 'Boeing 737-900', 'UA5000', 'SFO-EWR', NULL, 1, 'UA')`
  );
  addRead.run(tail, T0 - 3 * DAY, 1, "Starlink");
  addRead.run(tail, T0 - DAY, 0, "None");

  const reads = fleet.verifier.checker;
  fleet.verifier.checker = async (...args) => {
    const result = await reads(...args);
    return result.tailNumber === carrier
      ? { ...result, tailNumber: tail, hasStarlink: true, wifiProvider: "Starlink" }
      : result;
  };
  return {
    db,
    fleet,
    tail,
    readAt: T0 + 20,
    checks: () => fleet.checks,
    status: () =>
      (
        db.query("SELECT starlink_status FROM united_fleet WHERE tail_number = ?").get(tail) as {
          starlink_status: string;
        }
      ).starlink_status,
  };
}

/** The hourly sheet scrape, in its order: the sheet lists the tail, the fleet
 * follows the listing, then the consensus reconcile (sheet-scrape.ts). */
function sheetScrapeLists(db: Database, tail: string): void {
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
  syncSpreadsheetToFleet(db, "UA");
  reconcileConsensus(db);
}

describe("the hourly reconcile between a reading and discovery's turn", () => {
  test("with no scrape between, discovery's turn announces the swap-captured find", async () => {
    const t = swapCapturedTail();
    at(t.readAt);
    await runVerifierTick(t.db, t.fleet.verifier);
    expect(t.checks().map((c) => c.by)).toEqual(["verifier"]);
    expect(t.status()).not.toBe("confirmed");
    at(t.readAt + 60);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);

    expect(t.checks().map((c) => c.by)).toEqual(["verifier"]);
    expect(t.status()).toBe("confirmed");
    expect(announced(t.tail).length).toBe(1);
    expect(noticed(t.tail).length).toBe(1);
    expect(toConfirmed().length).toBe(1);
    t.db.close();
  });

  test("the scrape lists the tail before discovery's turn: the find is still announced once", async () => {
    const t = swapCapturedTail();
    at(t.readAt);
    await runVerifierTick(t.db, t.fleet.verifier);
    at(t.readAt + 30);
    sheetScrapeLists(t.db, t.tail);
    at(t.readAt + 60);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);

    expect(t.checks().map((c) => c.by)).toEqual(["verifier"]);
    expect(t.status()).toBe("confirmed");
    expect(announced(t.tail).length).toBe(1);
    expect(noticed(t.tail).length).toBe(1);
    expect(toConfirmed().length).toBe(1);
    t.db.close();
  });

  test("the scrape's reconcile leaves the status to discovery's turn", async () => {
    const t = swapCapturedTail();
    at(t.readAt);
    await runVerifierTick(t.db, t.fleet.verifier);
    at(t.readAt + 30);
    sheetScrapeLists(t.db, t.tail);
    expect(t.status()).not.toBe("confirmed");
    expect(toConfirmed().length).toBe(0);
    const listing = t.db
      .query("SELECT verified_wifi FROM starlink_planes WHERE TailNumber = ?")
      .get(t.tail) as { verified_wifi: string | null };
    expect(listing.verified_wifi).toBe("Starlink");
    t.db.close();
  });

  test("another scrape and turn announce nothing more", async () => {
    const t = swapCapturedTail();
    at(t.readAt);
    await runVerifierTick(t.db, t.fleet.verifier);
    at(t.readAt + 30);
    sheetScrapeLists(t.db, t.tail);
    at(t.readAt + 60);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    at(t.readAt + 90);
    sheetScrapeLists(t.db, t.tail);
    t.db
      .query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?")
      .run(t.readAt + 90, t.tail);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    at(t.readAt + 2 * HOUR);
    sheetScrapeLists(t.db, t.tail);

    expect(t.checks().map((c) => c.by)).toEqual(["verifier"]);
    expect(t.status()).toBe("confirmed");
    expect(announced(t.tail).length).toBe(1);
    expect(noticed(t.tail).length).toBe(1);
    expect(toConfirmed().length).toBe(1);
    t.db.close();
  });

  test("with no discovery turn inside the hour, the heal confirms the listing as before", async () => {
    const t = swapCapturedTail();
    at(t.readAt);
    await runVerifierTick(t.db, t.fleet.verifier);
    at(t.readAt + HOUR + 60);
    sheetScrapeLists(t.db, t.tail);
    expect(t.status()).toBe("confirmed");
    expect(toConfirmed().length).toBe(1);
    t.db.close();
  });
});

describe("what still reads", () => {
  test("a verifier reading that leaves the consensus short of Starlink leaves discovery's turn", async () => {
    const t = refittedTail();
    // Only one Starlink reading on file: the verifier's is the second, not
    // enough to settle, and nothing is announced.
    t.db
      .query("DELETE FROM starlink_verification_log WHERE tail_number = ? AND checked_at = ?")
      .run(t.tail, T0 - 4 * DAY);
    at(t.readAt);
    await runVerifierTick(t.db, t.fleet.verifier);
    at(t.readAt + 60);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    expect(announced(t.tail).length).toBe(0);
    expect(t.row().starlink_status).not.toBe("confirmed");
    t.db.close();
  });

  test("a find the hour's reading did not itself show is not announced from that reading", async () => {
    const t = refittedTail();
    // Three Starlink readings, then one of another provider inside the hour:
    // the consensus is still Starlink, but that reading did not show it.
    const addRead = t.db.query(
      `INSERT INTO starlink_verification_log
         (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, route, error, tail_confirmed, airline)
       VALUES (?, 'united', ?, ?, ?, 'Boeing 737-900', 'UA5000', 'SFO-EWR', NULL, 1, 'UA')`
    );
    addRead.run(t.tail, T0 - 3 * DAY, 1, "Starlink");
    addRead.run(t.tail, T0, 0, "Viasat");
    t.db
      .query("UPDATE united_fleet SET starlink_status = 'unknown' WHERE tail_number = ?")
      .run(t.tail);
    at(t.readAt + 60);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    // Nothing is announced from it; the turn goes on the unsettled pace, as
    // before this change, and the next reading of the page decides.
    expect(announced(t.tail).length).toBe(0);
    expect(t.row().starlink_status).not.toBe("confirmed");
    t.db.close();
  });

  test("a find whose reading is over an hour old is announced from it, not read again", async () => {
    const t = refittedTail();
    at(t.readAt);
    await runVerifierTick(t.db, t.fleet.verifier);
    const later = t.readAt + HOUR + 60;
    at(later);
    t.fleet.refreshFlights(t.db, later);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    expect(t.reads().map((c) => c.by)).toEqual(["verifier"]);
    expect(t.row().starlink_status).toBe("confirmed");
    expect(announced(t.tail).length).toBe(1);
    expect(noticed(t.tail).length).toBe(1);
    t.db.close();
  });

  test("a confirmed tail with no reading in the hour is read on its turn", async () => {
    const t = refittedTail();
    at(t.readAt);
    await runVerifierTick(t.db, t.fleet.verifier);
    at(t.readAt + 60);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    const later = t.readAt + 8 * DAY;
    at(later);
    t.fleet.refreshFlights(t.db, later);
    t.db
      .query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?")
      .run(later, t.tail);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    expect(t.reads().map((c) => c.by)).toEqual(["verifier", "discovery"]);
    expect(announced(t.tail).length).toBe(1);
    t.db.close();
  });

  test("an older newest reading of another provider makes no find", async () => {
    const t = agedOutTail();
    t.db
      .query(
        `INSERT INTO starlink_verification_log
           (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, route, error, tail_confirmed, airline)
         VALUES (?, 'united', ?, 0, 'None', 'Boeing 737-900', 'UA5000', 'SFO-EWR', NULL, 1, 'UA')`
      )
      .run(t.tail, T0 - DAY);
    at(t.agedAt);
    sheetScrapeLists(t.db, t.tail);
    at(t.agedAt + HOUR);
    sheetScrapeLists(t.db, t.tail);
    t.db
      .query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?")
      .run(t.agedAt + HOUR, t.tail);
    at(t.agedAt + HOUR + 90);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    // Not taken from the reading: discovery's turn reads the page.
    expect(t.checks().map((c) => c.by)).toEqual(["discovery"]);
    t.db.close();
  });

  test("a stalled discovery holds an aged find out of the roster for an hour at most", () => {
    const t = agedOutTail();
    at(t.agedAt);
    sheetScrapeLists(t.db, t.tail);
    at(t.agedAt + HOUR);
    sheetScrapeLists(t.db, t.tail);
    expect(t.row().starlink_status).toBe("unknown");
    at(t.agedAt + 2 * HOUR + 60);
    sheetScrapeLists(t.db, t.tail);
    expect(t.row().starlink_status).toBe("confirmed");
    t.db.close();
  });
});

interface AgedOut {
  db: Database;
  fleet: SimFleet;
  tail: string;
  /** Clock time the other provider's reading leaves the 30-day window. */
  agedAt: number;
  checks(): SimFleet["checks"];
  row(): { starlink_status: string; next_check_after: number };
  listing(): string | null;
}

/**
 * A listed tail the roster does not hold (unknown), read newest first
 * Starlink two days ago, Starlink five days ago and Viasat 29.9 days ago:
 * two of three is short of a verdict. A few hours on, the Viasat reading
 * leaves the 30-day window and the two Starlink readings settle it with no
 * reading made: the window's ageing makes the find. Its two newest readings
 * are Starlink, so the reconcile leaves the roster to the next sync
 * (retrofittedNegatives). Discovery's turn is a week off.
 */
function agedOutTail(): AgedOut {
  const db = makeFreshDb();
  at(T0);
  const fleet = seedFleet(db, T0, { equipped: 0, unequipped: 1 });
  setMeta(db, "united_check_budget", "[]", "UA");
  const [tail] = fleet.unequipped;
  fleet.retrofit(tail);
  db.query("DELETE FROM starlink_verification_log WHERE tail_number = ?").run(tail);
  db.query(
    `UPDATE united_fleet SET starlink_status = 'unknown', verified_wifi = NULL,
            next_check_after = ? WHERE tail_number = ?`
  ).run(T0 + 7 * DAY, tail);
  const addRead = db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, route, error, tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, 'Boeing 737-900', 'UA5000', 'SFO-EWR', NULL, 1, 'UA')`
  );
  const oldest = T0 - Math.round(29.9 * DAY);
  addRead.run(tail, oldest, 0, "Viasat");
  addRead.run(tail, T0 - 5 * DAY, 1, "Starlink");
  addRead.run(tail, T0 - 2 * DAY, 1, "Starlink");
  fleet.scheduleFlight(db, tail, T0);
  sheetScrapeLists(db, tail);
  // The listing is days old: the prompt reading it bought was the newest one.
  db.query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?").run(
    T0 + 7 * DAY,
    tail
  );
  return {
    db,
    fleet,
    tail,
    agedAt: oldest + 30 * DAY + 60,
    checks: () => fleet.checks,
    row: () =>
      db
        .query("SELECT starlink_status, next_check_after FROM united_fleet WHERE tail_number = ?")
        .get(tail) as ReturnType<AgedOut["row"]>,
    listing: () =>
      (
        db.query("SELECT verified_wifi FROM starlink_planes WHERE TailNumber = ?").get(tail) as {
          verified_wifi: string | null;
        }
      ).verified_wifi,
  };
}

describe("a find the 30-day window's ageing makes", () => {
  test("before the other provider's reading ages out, nothing is settled", () => {
    const t = agedOutTail();
    expect(t.listing()).toBeNull();
    expect(t.row().starlink_status).toBe("unknown");
    expect(toConfirmed().length).toBe(0);
    t.db.close();
  });

  test("announced once, from the newest Starlink reading, with no United check", async () => {
    const t = agedOutTail();
    at(t.agedAt);
    sheetScrapeLists(t.db, t.tail);
    expect(t.listing()).toBe("Starlink");
    at(t.agedAt + HOUR);
    sheetScrapeLists(t.db, t.tail);
    at(t.agedAt + HOUR + 90);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);

    expect(t.checks()).toEqual([]);
    expect(t.row().starlink_status).toBe("confirmed");
    expect(announced(t.tail).length).toBe(1);
    expect(noticed(t.tail).length).toBe(1);
    expect(noticed(t.tail)[0]).toMatch(/UA5000 SFO→EWR/);
    expect(toConfirmed().length).toBe(1);
    // The confirmed pace runs from the reading, and is still ahead.
    expect(t.row().next_check_after).toBeGreaterThan(t.agedAt + DAY);
    t.db.close();
  });

  test("the hourly scrape leaves the status to discovery's turn, moved up to now", () => {
    const t = agedOutTail();
    at(t.agedAt);
    sheetScrapeLists(t.db, t.tail);
    at(t.agedAt + HOUR);
    sheetScrapeLists(t.db, t.tail);
    expect(t.row().starlink_status).toBe("unknown");
    expect(t.row().next_check_after).toBeLessThanOrEqual(t.agedAt + HOUR);
    expect(toConfirmed().length).toBe(0);
    t.db.close();
  });

  test("announced on discovery's next tick after the scrape that settles it, its own turn days away", async () => {
    const t = agedOutTail();
    at(t.agedAt);
    sheetScrapeLists(t.db, t.tail);
    expect(t.listing()).toBe("Starlink");
    expect(t.row().next_check_after).toBeGreaterThan(t.agedAt + DAY);
    at(t.agedAt + 30);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);

    expect(t.checks()).toEqual([]);
    expect(t.row().starlink_status).toBe("confirmed");
    expect(announced(t.tail).length).toBe(1);
    expect(noticed(t.tail).length).toBe(1);
    expect(noticed(t.tail)[0]).toMatch(/UA5000 SFO→EWR/);
    expect(toConfirmed().length).toBe(1);

    // The next hour's scrape and turn have nothing left to announce.
    at(t.agedAt + HOUR);
    sheetScrapeLists(t.db, t.tail);
    at(t.agedAt + HOUR + 90);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    expect(announced(t.tail).length).toBe(1);
    expect(toConfirmed().length).toBe(1);
    t.db.close();
  });

  test("the settle moves no turn, so the hold's hour still starts at the next scrape", () => {
    const t = agedOutTail();
    const before = t.row().next_check_after;
    at(t.agedAt);
    sheetScrapeLists(t.db, t.tail);
    expect(t.listing()).toBe("Starlink");
    expect(t.row().next_check_after).toBe(before);
    t.db.close();
  });

  test("a tail that is not due and not settled is left alone", async () => {
    const t = agedOutTail();
    const before = t.row();
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    expect(t.row()).toEqual(before);
    expect(t.checks()).toEqual([]);
    expect(announced(t.tail).length).toBe(0);
    t.db.close();
  });

  // The verifier stays off: a reading of its own would make the find inside
  // the hour, the case above.
  test("a week of scrapes and discovery turns announces it once, first read on the confirmed pace", async () => {
    const t = agedOutTail();
    const start = t.agedAt;
    await runClock({
      db: t.db,
      fleet: t.fleet,
      fromSec: start,
      toSec: start + 7 * DAY,
      verifierEverySec: 60,
      discoveryEverySec: 90,
      verifierTick: async () => {
        if ((Math.floor(Date.now() / 1000) - start) % HOUR === 0) sheetScrapeLists(t.db, t.tail);
      },
      discoveryTick: async () => {
        await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
      },
    });
    expect(announced(t.tail).length).toBe(1);
    expect(noticed(t.tail).length).toBe(1);
    expect(toConfirmed().length).toBe(1);
    expect(t.row().starlink_status).toBe("confirmed");
    // The announcement cost no reading: the first is the confirmed pace's,
    // a week from the newest reading less the tenth of spread.
    const [first] = t.checks();
    expect(first?.by).toBe("discovery");
    expect(first.at).toBeGreaterThan(T0 - 2 * DAY + 6 * DAY);
    t.db.close();
  }, 60_000);
});

/**
 * The aged find's tail, already due (its turn `overdueBy` seconds before the
 * other provider's reading leaves the window), behind another due tail the
 * queue puts first, with the day's United checks all spent: every tick of
 * discovery's is held at the budget until the day rolls over.
 */
function agedOutBehindHeldQueue(overdueBy: number): AgedOut & { spent(): number } {
  const t = agedOutTail();
  t.db
    .query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
         fleet, operated_by, starlink_status, verified_wifi, next_check_after, discovery_priority, airline)
       VALUES ('N77777', 'Boeing 737-900', 'test', 1, ?, 'mainline', 'United Airlines', 'unknown', NULL, ?, 1.0, 'UA')`
    )
    .run(t.agedAt, t.agedAt - DAY);
  t.db
    .query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?")
    .run(t.agedAt - overdueBy, t.tail);
  const starts = Array.from({ length: 364 }, (_, i) => (t.agedAt - 20 * HOUR + i) * 1000);
  setMeta(t.db, "united_check_budget", JSON.stringify(starts), "UA");
  return {
    ...t,
    spent: () => JSON.parse(getMeta(t.db, "united_check_budget", "UA") ?? "[]").length,
  };
}

/** The hourly scrape on each whole hour from `from`, discovery's tick every 90 s. */
async function scrapesAndTicks(t: AgedOut, from: number, hours: number): Promise<number> {
  let held = 0;
  for (let s = from; s <= from + hours * HOUR; s += 90) {
    at(s);
    if ((s - from) % HOUR === 0) sheetScrapeLists(t.db, t.tail);
    const stats = await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    if (stats.held) held++;
  }
  return held;
}

describe("an aged find on a tail already due, behind a queue the check budget holds", () => {
  test.each([
    ["ten minutes", 600],
    ["three hours", 3 * HOUR],
  ])("due %s before it is found, it is announced once, with no United check", async (_, by) => {
    const t = agedOutBehindHeldQueue(by);
    const held = await scrapesAndTicks(t, t.agedAt, 3);
    // The queue stayed held throughout: the find did not wait on it.
    expect(held).toBeGreaterThan(100);
    expect(t.checks()).toEqual([]);
    expect(t.spent()).toBe(364);
    expect(t.row().starlink_status).toBe("confirmed");
    expect(announced(t.tail).length).toBe(1);
    expect(noticed(t.tail).length).toBe(1);
    expect(noticed(t.tail)[0]).toMatch(/UA5000 SFO→EWR/);
    expect(toConfirmed().length).toBe(1);
    t.db.close();
  });

  test("announced on discovery's first tick after the find", async () => {
    const t = agedOutBehindHeldQueue(3 * HOUR);
    at(t.agedAt);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    expect(announced(t.tail).length).toBe(1);
    expect(t.row().starlink_status).toBe("confirmed");
    expect(t.checks()).toEqual([]);
    t.db.close();
  });

  test("the scrape that sees the find first leaves it to discovery, though the turn is hours past", () => {
    const t = agedOutBehindHeldQueue(3 * HOUR);
    at(t.agedAt);
    sheetScrapeLists(t.db, t.tail);
    expect(t.listing()).toBe("Starlink");
    expect(t.row().starlink_status).toBe("unknown");
    expect(toConfirmed().length).toBe(0);
    t.db.close();
  });

  test("with discovery stalled, the hold still ends an hour after the find was made", () => {
    const t = agedOutBehindHeldQueue(3 * HOUR);
    // The other provider's reading left the window a minute before agedAt.
    at(t.agedAt);
    sheetScrapeLists(t.db, t.tail);
    at(t.agedAt + HOUR - 120);
    sheetScrapeLists(t.db, t.tail);
    expect(t.row().starlink_status).toBe("unknown");
    at(t.agedAt + HOUR - 60);
    sheetScrapeLists(t.db, t.tail);
    expect(t.row().starlink_status).toBe("confirmed");
    expect(toConfirmed().length).toBe(1);
    t.db.close();
  });

  test("a tail that is due with no find is left to the queue and the budget", async () => {
    const t = agedOutBehindHeldQueue(3 * HOUR);
    // Its newest reading is of another provider: no find, so no turn is taken.
    t.db
      .query(
        `INSERT INTO starlink_verification_log
           (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, route, error, tail_confirmed, airline)
         VALUES (?, 'united', ?, 0, 'Viasat', 'Boeing 737-900', 'UA5000', 'SFO-EWR', NULL, 1, 'UA')`
      )
      .run(t.tail, T0 - DAY);
    const before = t.row().next_check_after;
    at(t.agedAt);
    const stats = await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    expect(stats.held).toBe("settle");
    expect(t.row().next_check_after).toBe(before);
    expect(announced(t.tail).length).toBe(0);
    t.db.close();
  });
});

/**
 * Root with the image's browser user and no setpriv: the checking browser is
 * refused (no_setpriv), so no United check can run or be counted.
 */
function refuseCheckingBrowser(): void {
  useHostFacts(() => ({
    platform: "linux",
    uid: 0,
    passwd: `browser:x:${BROWSER_USER.uid}:${BROWSER_USER.gid}::/home/browser:/usr/sbin/nologin\n`,
    setpriv: null,
    wrapper: "/app/scripts/browser-as-user.sh",
    binaries: ["/browsers/chrome-headless-shell"],
    preflight: () => "passed",
    clearLeftovers: () => {},
    pause: () => {},
  }));
}

// A due find costs no check, so a refused browser does not hold it: the hold's
// hour would otherwise lapse into a write no feed or notice ever shows.
describe("a due aged find while the checking browser is refused", () => {
  afterEach(() => useHostFacts(null));

  test("announced on discovery's first tick, with no United check", async () => {
    const t = agedOutBehindHeldQueue(3 * HOUR);
    refuseCheckingBrowser();
    at(t.agedAt);
    const stats = await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    expect(stats.checked).toBe(0);
    expect(t.checks()).toEqual([]);
    expect(t.spent()).toBe(364);
    expect(t.row().starlink_status).toBe("confirmed");
    expect(announced(t.tail).length).toBe(1);
    expect(noticed(t.tail).length).toBe(1);
    expect(noticed(t.tail)[0]).toMatch(/UA5000 SFO→EWR/);
    t.db.close();
  });

  test("a find whose own turn is days away is announced as soon, too", async () => {
    const t = agedOutTail();
    refuseCheckingBrowser();
    at(t.agedAt);
    sheetScrapeLists(t.db, t.tail);
    at(t.agedAt + 30);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    expect(t.checks()).toEqual([]);
    expect(t.row().starlink_status).toBe("confirmed");
    expect(announced(t.tail).length).toBe(1);
    t.db.close();
  });

  test("the only due tail, with the budget open: announced, and nothing is read", async () => {
    const t = agedOutBehindHeldQueue(3 * HOUR);
    t.db.query("DELETE FROM united_fleet WHERE tail_number = 'N77777'").run();
    setMeta(t.db, "united_check_budget", "[]", "UA");
    refuseCheckingBrowser();
    at(t.agedAt);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    expect(t.checks()).toEqual([]);
    expect(t.spent()).toBe(0);
    expect(t.row().starlink_status).toBe("confirmed");
    expect(announced(t.tail).length).toBe(1);
    t.db.close();
  });

  test("three hours of scrapes and ticks announce it once, and read nothing", async () => {
    const t = agedOutBehindHeldQueue(3 * HOUR);
    refuseCheckingBrowser();
    await scrapesAndTicks(t, t.agedAt, 3);
    expect(t.checks()).toEqual([]);
    expect(t.spent()).toBe(364);
    expect(t.row().starlink_status).toBe("confirmed");
    expect(announced(t.tail).length).toBe(1);
    expect(noticed(t.tail).length).toBe(1);
    expect(toConfirmed().length).toBe(1);
    t.db.close();
  });

  test("with no due find, the tick reads nothing and moves no turn", async () => {
    const t = agedOutBehindHeldQueue(3 * HOUR);
    setMeta(t.db, "united_check_budget", "[]", "UA");
    t.db
      .query(
        `INSERT INTO starlink_verification_log
           (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, route, error, tail_confirmed, airline)
         VALUES (?, 'united', ?, 0, 'Viasat', 'Boeing 737-900', 'UA5000', 'SFO-EWR', NULL, 1, 'UA')`
      )
      .run(t.tail, T0 - DAY);
    const turns = () =>
      t.db.query("SELECT tail_number, next_check_after FROM united_fleet ORDER BY 1").all();
    const before = turns();
    refuseCheckingBrowser();
    at(t.agedAt);
    const stats = await runDiscoveryBatch(t.db, 1, t.fleet.discovery);
    expect(stats).toMatchObject({ checked: 0, deferred: 0, held: null });
    expect(t.checks()).toEqual([]);
    expect(t.spent()).toBe(0);
    expect(turns()).toEqual(before);
    expect(announced(t.tail).length).toBe(0);
    t.db.close();
  });
});
