/**
 * Our reads settled a United tail off Starlink: three Starlink readings two
 * months back, then a month and more of another provider, with no listing
 * holding it. The community sheet then lists it again. Nothing we read
 * changed, so nothing we count may change: the hourly reconcile must not heal
 * the tail back to Starlink on the sheet's word, and a reading of another
 * provider must not be announced as a find. The real sheet sync, reconcile
 * and discovery run here against the stand-in checker and a fake clock: no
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
import { OBSERVED_WIFI_SOURCES } from "../src/airlines/registry";
import {
  computeWifiConsensus,
  equippedCountsByAirline,
  reconcileConsensus,
  setMeta,
  syncSpreadsheetToFleet,
  updateDatabase,
} from "../src/database/database";
import { recordSourceSuccess } from "../src/database/source-health";
import { COUNTERS, metrics } from "../src/observability";
import { runDiscoveryBatch } from "../src/scripts/fleet-discovery";
import type { FleetStats } from "../src/types";
import { makeFreshDb, utc } from "./helpers";
import { DAY, type SimFleet, seedFleet } from "./united-check-sim";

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

const announced = (tail: string) =>
  lines.filter((l) => l.includes(`DISCOVERY: ${tail} has Starlink!`));
const toConfirmed = () =>
  increments.filter((i) => i.name === COUNTERS.FLEET_STATUS_CHANGE && i.tags.to === "confirmed");

interface Settled {
  db: Database;
  fleet: SimFleet;
  tail: string;
  row(): { starlink_status: string; verified_wifi: string | null };
  listing(): { verified_wifi: string | null } | null;
  counted(): number;
}

/**
 * A tail our reads settled off Starlink: Starlink on 2, 6 and 10 Oct, then
 * Viasat every three days from 30 Oct to 29 Nov, twelve reads. The last
 * Starlink read is over a month old and twelve named reads of another
 * provider follow it, so with no listing the hold on established Starlink
 * tails gives way (sustained_other) and the roster reads "not Starlink".
 * `standing` lists it on the sheet and confirms it throughout instead.
 */
function settledOff(opts: { standing?: boolean } = {}): Settled {
  const db = makeFreshDb();
  at(T0);
  const fleet = seedFleet(db, T0, { equipped: 0, unequipped: 1 });
  setMeta(db, "united_check_budget", "[]", "UA");
  const [tail] = fleet.unequipped;
  db.query("DELETE FROM starlink_verification_log WHERE tail_number = ?").run(tail);
  const addRead = db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, route, error, tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, 'Boeing 737-900', 'UA5000', 'SFO-EWR', NULL, 1, 'UA')`
  );
  for (const d of [60, 56, 52]) addRead.run(tail, T0 - d * DAY, 1, "Starlink");
  for (let d = 32; d >= 2; d -= 3) addRead.run(tail, T0 - d * DAY, 0, "Viasat");
  addRead.run(tail, T0 - DAY, 0, "Viasat");
  if (opts.standing) {
    sheetScrapeLists(db, tail);
    db.query(
      "UPDATE united_fleet SET starlink_status = 'confirmed', verified_wifi = 'Starlink' WHERE tail_number = ?"
    ).run(tail);
    db.query("UPDATE starlink_planes SET verified_wifi = 'Starlink' WHERE TailNumber = ?").run(
      tail
    );
  }
  fleet.scheduleFlight(db, tail, T0);
  return {
    db,
    fleet,
    tail,
    row: () =>
      db
        .query("SELECT starlink_status, verified_wifi FROM united_fleet WHERE tail_number = ?")
        .get(tail) as ReturnType<Settled["row"]>,
    listing: () =>
      db
        .query("SELECT verified_wifi FROM starlink_planes WHERE TailNumber = ?")
        .get(tail) as ReturnType<Settled["listing"]>,
    counted: () => equippedCountsByAirline(db).find((r) => r.airline === "UA")?.equipped ?? 0,
  };
}

/** The sheet's rows, written as the hourly scrape writes them. */
function sheetLists(db: Database, tail: string): void {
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
}

/** The hourly sheet scrape, in its order: the sheet lists the tail, the fleet
 * follows the listing, then the consensus reconcile (sheet-scrape.ts). */
function sheetScrapeLists(db: Database, tail: string): void {
  sheetLists(db, tail);
  syncSpreadsheetToFleet(db, "UA");
  reconcileConsensus(db);
}

const consensus = (db: Database, tail: string) =>
  computeWifiConsensus(db, tail, { sources: OBSERVED_WIFI_SOURCES, airline: "UA" });

describe("the sheet lists again a tail our reads settled off Starlink", () => {
  test("before the listing, our reads hold it as not Starlink", () => {
    const t = settledOff();
    expect(t.row().starlink_status).toBe("negative");
    expect(consensus(t.db, t.tail)).toMatchObject({ verdict: "Viasat", rule: "sustained_other" });
    t.db.close();
  });

  test("the hour's reconcile does not count it on the sheet's word", () => {
    const t = settledOff();
    at(T0 + 60);
    sheetScrapeLists(t.db, t.tail);

    expect(t.row().starlink_status).toBe("negative");
    expect(t.listing()?.verified_wifi).not.toBe("Starlink");
    expect(t.counted()).toBe(0);
    expect(toConfirmed().length).toBe(0);
    expect(consensus(t.db, t.tail).verdict).toBe("Viasat");
    t.db.close();
  });

  test("hours of scrapes after it change nothing", () => {
    const t = settledOff();
    for (let h = 0; h < 6; h++) {
      at(T0 + 60 + h * 3600);
      sheetScrapeLists(t.db, t.tail);
    }
    expect(t.row().starlink_status).toBe("negative");
    expect(t.counted()).toBe(0);
    expect(toConfirmed().length).toBe(0);
    t.db.close();
  });

  test("discovery's reading of another provider is announced as no find", async () => {
    const t = settledOff();
    at(T0 + 60);
    // The listing alone, before the scrape's own sync and reconcile run.
    sheetLists(t.db, t.tail);
    t.db
      .query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?")
      .run(T0 + 60, t.tail);
    at(T0 + 120);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);

    expect(t.fleet.checks.map((c) => c.by)).toEqual(["discovery"]);
    expect(announced(t.tail).length).toBe(0);
    expect(t.row().starlink_status).toBe("negative");
    expect(t.counted()).toBe(0);
    expect(toConfirmed().length).toBe(0);
    t.db.close();
  });
});

describe("what still counts", () => {
  test("a tail the sheet listed throughout keeps its hold on the same reads", () => {
    const t = settledOff({ standing: true });
    increments = [];
    at(T0 + 60);
    sheetScrapeLists(t.db, t.tail);
    expect(consensus(t.db, t.tail)).toMatchObject({ verdict: "Starlink", rule: "disputed_hold" });
    expect(t.row().starlink_status).toBe("confirmed");
    expect(t.listing()?.verified_wifi).toBe("Starlink");
    expect(t.counted()).toBe(1);
    t.db.close();
  });

  test("a Starlink reading after the listing counts it, announced once", async () => {
    const t = settledOff();
    at(T0 + 60);
    sheetScrapeLists(t.db, t.tail);
    t.fleet.retrofit(t.tail);
    t.db
      .query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?")
      .run(T0 + 120, t.tail);
    at(T0 + 120);
    await runDiscoveryBatch(t.db, 1, t.fleet.discovery);

    expect(t.fleet.checks.map((c) => c.by)).toEqual(["discovery"]);
    expect(t.row().starlink_status).toBe("confirmed");
    expect(announced(t.tail).length).toBe(1);
    expect(toConfirmed().length).toBe(1);
    expect(t.counted()).toBe(1);

    at(T0 + 3600 + 60);
    sheetScrapeLists(t.db, t.tail);
    expect(announced(t.tail).length).toBe(1);
    expect(toConfirmed().length).toBe(1);
    t.db.close();
  });

  test("a sheet listing over our reads of another provider alone stays out", () => {
    const t = settledOff();
    // No Starlink read ever: three of Viasat, as the sheet's N17413 on 8 Dec.
    t.db
      .query("DELETE FROM starlink_verification_log WHERE tail_number = ? AND has_starlink = 1")
      .run(t.tail);
    at(T0 + 60);
    sheetScrapeLists(t.db, t.tail);
    expect(t.row().starlink_status).toBe("negative");
    expect(t.counted()).toBe(0);
    t.db.close();
  });
});
