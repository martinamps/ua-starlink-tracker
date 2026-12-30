/**
 * A deploy starts the new container while the old one still serves and writes
 * to the same database file. A one-off step at boot has to wait its turn, and
 * so do the writes of the jobs that run on either side of the handover.
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  countStarlinkPlanes,
  getFleetEntryByTail,
  getNextPlanesToVerify,
  migrate,
  openDatabase,
  syncSpreadsheetToFleet,
  updateDatabase,
  updateFlights,
} from "../src/database/database";
import { getDayCounts, recordDayCounts } from "../src/database/day-counts";
import { getYearClose, recordYearClose } from "../src/database/year-close";
import { verifyPlane } from "../src/scripts/fleet-discovery";
import type { FleetStats } from "../src/types";
import { addFleet, addPlane, closeBrowser, openFileDb } from "./helpers";

const STEP = "schema:backfill_alaska_regional_operators";

// Another process, not a second handle here: migrate blocks this thread while
// it waits, so a holder in this process could never let go.
const HOLDER = `
  import { Database } from "bun:sqlite";
  const db = new Database(process.env.HELD_DB);
  for await (const _ of console) break; // hold() below
  db.exec("BEGIN IMMEDIATE");
  db.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('test:holder', 'done');" + process.env.HELD_SQL);
  console.log("held");
  await Bun.sleep(1000);
  db.exec("COMMIT");
`;

type Hold = () => Promise<void>;

/** Seed a database file, then `run` on a connection to it as the server opens it. */
async function onFile(
  seed: (db: Database) => void,
  run: (db: Database, path: string) => unknown
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "migrate-lock-"));
  const path = join(dir, "plane-data.sqlite");
  const seeded = openFileDb(path);
  seed(seeded);
  seeded.close();

  const db = openDatabase(path);
  try {
    await run(db, path);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The same, but from `hold` on another process is in the middle of a write (of `sql`, if given). */
const besideAnotherWriter = (
  seed: (db: Database) => void,
  run: (db: Database, hold: Hold) => unknown,
  sql = ""
): Promise<void> =>
  onFile(seed, async (db, path) => {
    const holder = Bun.spawn([process.execPath, "-e", HOLDER], {
      env: { ...process.env, HELD_DB: path, HELD_SQL: sql },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    try {
      await run(db, async () => {
        holder.stdin.write("hold\n");
        holder.stdin.flush();
        const { value } = await holder.stdout.getReader().read();
        expect(new TextDecoder().decode(value)).toContain("held");
      });
      // The holder's write landed first, so the one under test did wait for it.
      expect(db.query("SELECT value FROM meta WHERE key = 'test:holder'").get()).toEqual({
        value: "done",
      });
    } finally {
      holder.kill();
      await holder.exited;
      // Collects the child, which every test file that starts one has to do (helpers.ts).
      await closeBrowser(undefined);
    }
  });

test("a one-off boot step waits for another process's write instead of failing", () =>
  besideAnotherWriter(
    (db) => {
      addPlane(db, "N199SY", null, { airline: "AS" });
      db.query("DELETE FROM meta WHERE key = ?").run(STEP);
    },
    async (db, hold) => {
      await hold();
      migrate(db);
      expect(db.query("SELECT value FROM meta WHERE key = ?").get(STEP)).not.toBeNull();
      expect(db.query("SELECT OperatedBy AS o FROM starlink_planes").get()).toEqual({
        o: "SkyWest Airlines",
      });
    }
  ));

test("a table that a release adds waits for another process's write", () =>
  besideAnotherWriter(
    (db) => db.exec("DROP TABLE pipeline_last_seen"),
    async (db, hold) => {
      await hold();
      migrate(db);
      expect(db.query("SELECT COUNT(*) AS n FROM pipeline_last_seen").get()).toEqual({ n: 0 });
    }
  ));

test("a start with nothing to change leaves the tables alone", () =>
  onFile(
    () => {},
    (db) => {
      const version = () => db.query("PRAGMA schema_version").get();
      const before = version();
      migrate(db);
      expect(version()).toEqual(before);
    }
  ));

const TAIL = "N37536";
const YEAR_END = Date.parse("2026-12-31T23:55:00Z");
const STATS: FleetStats = {
  express: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
  mainline: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
};
const nowSec = () => Math.floor(Date.now() / 1000);

const JOB_WRITES: Array<{
  name: string;
  seed: (db: Database) => void;
  run: (db: Database, hold: Hold) => unknown;
}> = [
  {
    name: "the day's counts",
    seed: (db) => addPlane(db, TAIL, "Starlink"),
    run: async (db, hold) => {
      await hold();
      expect(recordDayCounts(db, YEAR_END)).toBe(true);
      expect(getDayCounts(db, "UA").map((r) => [r.day, r.equipped])).toEqual([["2026-12-31", 1]]);
    },
  },
  {
    name: "the year's closing list",
    seed: (db) => addPlane(db, TAIL, "Starlink"),
    run: async (db, hold) => {
      await hold();
      expect(recordYearClose(db, () => YEAR_END)).toContain("UA");
      expect(getYearClose(db, "UA", 2026)?.recordedAt).toBe(YEAR_END / 1000);
    },
  },
  {
    name: "the sheet's roster",
    seed: () => {},
    run: async (db, hold) => {
      await hold();
      const row = {
        TailNumber: TAIL,
        Aircraft: "Boeing 737 MAX 9",
        WiFi: "StrLnk",
        sheet_gid: "100",
        sheet_type: "B737",
        fleet: "mainline" as const,
        OperatedBy: "United Airlines",
      };
      expect(updateDatabase(db, 1000, [row], STATS, "UA")).toBeNull();
      expect(db.query("SELECT TailNumber AS t FROM starlink_planes").all()).toEqual([{ t: TAIL }]);
    },
  },
  {
    name: "the sheet's sync to the fleet",
    seed: (db) => addPlane(db, TAIL),
    run: async (db, hold) => {
      await hold();
      syncSpreadsheetToFleet(db, "UA");
      expect(getFleetEntryByTail(db, TAIL)).not.toBeNull();
    },
  },
  {
    name: "a plane's schedule",
    seed: (db) => {
      addPlane(db, TAIL);
      addFleet(db, TAIL, "unknown");
    },
    run: async (db, hold) => {
      await hold();
      updateFlights(db, TAIL, [
        {
          flight_number: "UA123",
          departure_airport: "SFO",
          arrival_airport: "EWR",
          departure_time: nowSec() + 86400,
          arrival_time: nowSec() + 86400 + 5 * 3600,
        },
      ]);
      expect(db.query("SELECT flight_number AS f FROM upcoming_flights").all()).toEqual([
        { f: "UA123" },
      ]);
    },
  },
  {
    name: "a check's reading",
    seed: (db) => addFleet(db, TAIL, "unknown"),
    run: async (db, hold) => {
      const [plane] = getNextPlanesToVerify(db, 1, "UA");
      const date = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      const leg = { flightNumber: "123", origin: "SFO", destination: "EWR", date };
      await verifyPlane(db, plane, {
        getFlights: async () => ({ forVerification: leg, allFlights: [] }),
        checker: async () => {
          await hold();
          return { hasStarlink: true, wifiProvider: "Starlink", tailNumber: TAIL };
        },
      } as unknown as Parameters<typeof verifyPlane>[2]);
      expect(
        db.query("SELECT has_starlink AS s, error FROM starlink_verification_log").all()
      ).toEqual([{ s: 1, error: null }]);
    },
  },
];

for (const { name, seed, run } of JOB_WRITES) {
  test(`${name}: the write waits for another process's instead of failing`, () =>
    besideAnotherWriter(seed, run));
}

test("no other write lands between the day's counts and the row that holds them", () =>
  onFile(
    (db) => addPlane(db, TAIL, "Starlink"),
    (db, path) => {
      const other = new Database(path);
      const landed: boolean[] = [];
      let readings = 0;
      const stored = recordDayCounts(db, () => {
        // The clock's second reading comes once the counts are in.
        if (++readings === 2) {
          try {
            other.exec("INSERT INTO meta (key, value) VALUES ('test:between', 'done')");
            landed.push(true);
          } catch {
            landed.push(false);
          }
        }
        return YEAR_END;
      });
      other.close();
      expect(landed).toEqual([false]);
      expect(stored).toBe(true);
    }
  ));

test("the sheet's sync to the fleet keeps the answer that another process stored meanwhile", () =>
  besideAnotherWriter(
    (db) => {
      addPlane(db, TAIL, "Viasat");
      addFleet(db, TAIL, "negative", { verifiedWifi: "Viasat" });
    },
    async (db, hold) => {
      expect(countStarlinkPlanes(db, "UA")).toBe(0);
      await hold();
      syncSpreadsheetToFleet(db, "UA");
      expect(getFleetEntryByTail(db, TAIL)).toMatchObject({
        starlink_status: "confirmed",
        verified_wifi: "Starlink",
      });
      expect(countStarlinkPlanes(db, "UA")).toBe(1);
    },
    `UPDATE starlink_planes SET verified_wifi = 'Starlink' WHERE TailNumber = '${TAIL}';
     UPDATE united_fleet SET verified_wifi = 'Starlink', starlink_status = 'confirmed'
     WHERE tail_number = '${TAIL}';`
  ));

/** A clean reading of `TAIL` as SQL, `at` being SQL for its second. */
const starlinkReading = (at: string) => `
  INSERT INTO starlink_verification_log
    (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, airline)
  VALUES ('${TAIL}', 'united', ${at}, 1, 'Starlink', 1, 'UA');`;

test("the sheet's sync leaves a find that another process read meanwhile to discovery", () =>
  besideAnotherWriter(
    (db) => {
      addPlane(db, TAIL, "Viasat");
      addFleet(db, TAIL, "negative", { verifiedWifi: "Viasat" });
      db.exec(starlinkReading(String(nowSec() - 2 * 86400)));
    },
    async (db, hold) => {
      await hold();
      syncSpreadsheetToFleet(db, "UA");
      // Written confirmed here, the find would never be announced.
      expect(getFleetEntryByTail(db, TAIL)?.starlink_status).toBe("negative");
      // Discovery's turn is moved up to now, and tells of it.
      const [next] = getNextPlanesToVerify(db, 1, "UA");
      expect(next?.tail_number).toBe(TAIL);
    },
    // The reading that settles it, stored as the other process's second of writing ends.
    `${starlinkReading("CAST(strftime('%s', 'now') AS INTEGER) + 1")}
     UPDATE starlink_planes SET verified_wifi = 'Starlink' WHERE TailNumber = '${TAIL}';`
  ));
