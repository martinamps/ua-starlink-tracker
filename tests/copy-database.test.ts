/**
 * The daily database copy (src/scripts/copy-database.ts), run as the server
 * runs it: a process of its own.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SITES } from "../src/airlines/registry";
import { recordPassengerReport } from "../src/database/database";
import { readSourceState } from "../src/database/source-health";
import { createApp } from "../src/server/app";
import { SPEED_KEEP_DAYS } from "../src/server/speed-check";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  closeBrowser,
  makeFreshDb,
  openFileDb,
  utc,
} from "./helpers";

const ROOT = join(import.meta.dir, "..");
/** Planted in every place a visitor's details can stand. */
const PRIVATE = "PLANTED-PRIVATE";
const DAY = 86_400;

// Each run is a process of its own, and some tests start two.
setDefaultTimeout(30_000);

let dir: string;
let dbPath: string;
let copies: string;
let temp: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "copy-database-test-"));
  dbPath = join(dir, "live.sqlite");
  copies = join(dir, "copies");
  temp = join(dir, "tmp");
  mkdirSync(temp);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const nowSec = () => Math.floor(Date.now() / 1000);

function seed(): void {
  const db = openFileDb(dbPath);
  addPlane(db, "N100UA", "Starlink");
  db.query(
    `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, airline)
     VALUES ('N100UA', 'united', 1, 1, 'UA')`
  ).run();
  db.query(
    `INSERT INTO flown_assignments
       (airline, flight_number, dep_date, departure_airport, tail_number, first_seen, last_seen)
     VALUES ('UA', 'UA100', '2026-12-01', 'SFO', 'N100UA', 1, 1)`
  ).run();
  db.query(
    `INSERT INTO adsb_observations (observed_at, tail_number, airborne, provider)
     VALUES (1, 'N100UA', 1, 'adsb.fi')`
  ).run();
  const row = { in_geofeed: true, source: "banner", outcome: "yes", airborne_match: true };
  const claims = { claimed_flight: PRIVATE, claimed_tail: PRIVATE, claimed_date: PRIVATE };
  recordPassengerReport(db, { ...row, ...claims, dedupe_key: `h:${PRIVATE}` });
  db.query("UPDATE passenger_reports SET ip = ?1, router_id = ?1, ua_hash = ?1").run(PRIVATE);
  db.query(
    `INSERT INTO flight_notice_subscriptions
       (endpoint, p256dh, auth, airline, flight_number, dep_date, created_at, expires_at)
     VALUES (?1, ?1, ?1, 'UA', 'UA100', '2026-12-24', 1, 2)`
  ).run(PRIVATE);
  db.query("INSERT INTO flight_notice_keys VALUES (1, ?1, ?1, 1)").run(PRIVATE);
  db.query("INSERT INTO speed_unplaced_flights VALUES (1, 'UA', ?, 1)").run(PRIVATE);
  for (const ageDays of [1, SPEED_KEEP_DAYS - 180 + 1]) {
    db.query(
      `INSERT INTO speed_samples (measured_hour, airline, our_answer, in_geofeed, device,
         down_kbps, rtt_ms, down_bytes, down_ms) VALUES (?, 'UA', 'none', 1, 'phone', 1, 1, 1, 1)`
    ).run(nowSec() - ageDays * DAY);
  }
  db.close();
}

async function run(...args: string[]) {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: "test",
      DB_PATH: dbPath,
      DB_COPY_DIR: copies,
      LOG_DIR: join(dir, "logs"),
      TMPDIR: temp,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  await closeBrowser(undefined);
  return { said: out + err, code };
}
const runCopy = () => run("src/scripts/copy-database.ts");

const LOCK = "one-at-a-time.lock";
const LEFT_FOLDER = "ua-starlink-database-copy-abc";
const stored = () => readdirSync(copies).filter((name) => name !== LOCK);

/** An older copy, by its name alone: nothing opens one. */
function older(ageDays: number, checks = 1, flights = 1): string {
  mkdirSync(copies, { recursive: true });
  const at = new Date(Date.now() - ageDays * DAY * 1000).toISOString().slice(0, 19);
  const name = `plane-data-${at.replaceAll(":", "")}Z-${checks}-checks-${flights}-flights.sqlite.gz`;
  writeFileSync(join(copies, name), "x");
  return name;
}

function unpack(name: string): string {
  const path = join(dir, "restored.sqlite");
  writeFileSync(path, Bun.gunzipSync(readFileSync(join(copies, name))));
  return path;
}

/** Overwrites the first page of the checks, as a failing disk might. */
function damage(): void {
  const db = new Database(dbPath);
  const { size, page } = db
    .query(
      `SELECT (SELECT page_size FROM pragma_page_size) AS size, rootpage AS page
       FROM sqlite_master WHERE name = 'starlink_verification_log'`
    )
    .get() as { size: number; page: number };
  db.close();
  const fd = openSync(dbPath, "r+");
  writeSync(fd, Buffer.alloc(size, 0xa5), 0, size, (page - 1) * size);
  closeSync(fd);
}

describe("the daily database copy", () => {
  test("is sound, for the server's user only, and holds no visitor's private details", async () => {
    seed();
    const before = readFileSync(dbPath);
    const { said, code } = await runCopy();
    expect(said).toContain("Database copy stored and read back");
    expect(code).toBe(0);
    expect(readdirSync(temp)).toEqual([]);
    expect(readFileSync(dbPath).equals(before)).toBe(true);

    const [name, ...others] = stored();
    expect(others).toEqual([]);
    expect(name).toMatch(/^plane-data-\d{4}-\d\d-\d\dT\d{6}Z-1-checks-1-flights\.sqlite\.gz$/);
    expect(statSync(copies).mode & 0o777).toBe(0o700);
    expect(statSync(join(copies, name)).mode & 0o777).toBe(0o600);

    const path = unpack(name);
    expect(readFileSync(path).includes(PRIVATE)).toBe(false);
    const copy = new Database(path);
    const n = (table: string) =>
      (copy.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    expect(copy.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(n("starlink_planes")).toBe(1);
    expect(n("starlink_verification_log")).toBe(1);
    // The report itself stays, without anything that names the visitor's flight.
    expect(copy.query("SELECT * FROM passenger_reports").all()).toEqual([
      {
        id: 1,
        reported_at: expect.any(Number),
        ip: "",
        ip_prefix: "",
        in_geofeed: 1,
        source: "banner",
        outcome: "yes",
        claimed_flight: null,
        claimed_tail: null,
        claimed_date: null,
        router_id: null,
        ua_hash: null,
        airborne_match: 1,
      },
    ]);
    // A check that could turn a year old while a copy is kept stays out.
    expect(n("speed_samples")).toBe(1);
    expect(n("adsb_observations")).toBe(0);
    copy.close();
  });

  test("put back, it gives the site the same answers", async () => {
    seed();
    // Around noon in the States, so the day is the same there.
    const date = new Date(Date.now() + DAY * 1000).toISOString().slice(0, 10);
    const db = openFileDb(dbPath);
    addFleet(db, "N100UA", "confirmed", { verifiedWifi: "Starlink" });
    addFlight(db, "N100UA", "UA100", "SFO", utc(`${date}T19:00:00Z`));
    db.close();
    expect((await runCopy()).code).toBe(0);

    const answersFrom = async (path: string) => {
      const opened = openFileDb(path);
      const app = createApp(opened);
      const read = (p: string) => bodyOf(app, p, SITES.united.canonicalHost);
      const home = await read("/");
      const tails = await read("/data/starlink-tails.csv");
      const flight = await read(`/api/check-flight?flight_number=UA100&date=${date}`);
      opened.close();
      return { home: home.status, tails: tails.text, flight: flight.text };
    };
    const live = await answersFrom(dbPath);
    expect(live.home).toBe(200);
    expect(live.tails).toContain("N100UA");
    expect(live.flight).toContain("N100UA");
    expect(await answersFrom(unpack(stored()[0]))).toEqual(live);
  });

  test("goes only when it is over a week old and seven newer ones are there", async () => {
    seed();
    const week = [1, 2, 3, 4, 5, 6].map((days) => older(days));
    const oldest = older(9);
    expect((await runCopy()).code).toBe(0);
    // It had six newer ones when that run began.
    expect(stored()).toContain(oldest);
    expect((await runCopy()).code).toBe(0);
    expect(stored()).not.toContain(oldest);
    for (const name of week) expect(stored()).toContain(name);
  });

  test("stays while the database can't be copied", async () => {
    seed();
    damage();
    const good = [8, 9, 10, 40, 170].map((days) => older(days));
    const { said, code } = await runCopy();
    expect(code).toBe(1);
    expect(said).toContain("Database copy failed");
    expect(readdirSync(temp)).toEqual([]);
    expect(stored().sort()).toEqual(good.sort());
  });

  test("goes at 180 days in any case, before a speed check in it turns a year old", async () => {
    seed();
    damage();
    const kept = older(179);
    older(181);
    expect((await runCopy()).code).toBe(1);
    expect(stored()).toEqual([kept]);
  });

  test("stays when the newer ones come from a database that lost history", async () => {
    seed();
    const fuller = [older(20, 9, 1), older(21, 1, 9)];
    const emptier = [1, 2, 3, 4, 5, 6, 7, 8].map((days) => older(days));
    for (let i = 0; i < 2; i++) {
      const { said, code } = await runCopy();
      expect(code).toBe(1);
      expect(said).toContain("is history lost?");
    }
    for (const name of fuller) expect(stored()).toContain(name);
    expect(stored()).not.toContain(emptier[7]);
  });

  test("clears what a killed run left, and no file of another name", async () => {
    seed();
    const half = `${older(1)}.part`;
    writeFileSync(join(copies, half), "x");
    writeFileSync(join(copies, "by-hand.sqlite"), "x");
    mkdirSync(join(temp, LEFT_FOLDER));
    expect((await runCopy()).code).toBe(0);
    expect(readdirSync(temp)).toEqual([]);
    expect(stored()).toHaveLength(3);
    expect(stored()).toContain("by-hand.sqlite");
    expect(stored()).not.toContain(half);
  });

  test("a second run beside the first stops, and leaves its files alone", async () => {
    seed();
    writeFileSync(join(copies, `${older(1)}.part`), "x");
    mkdirSync(join(temp, LEFT_FOLDER));
    const first = new Database(join(copies, LOCK));
    first.exec("BEGIN EXCLUSIVE");
    const { said, code } = await runCopy();
    first.close();
    expect(code).toBe(1);
    expect(said).toContain("another copy is being made");
    expect(readdirSync(temp)).toEqual([LEFT_FOLDER]);
    expect(stored()).toHaveLength(2);
  });

  test("isn't made of an emptied database, or of none", async () => {
    expect((await runCopy()).code).toBe(1);
    expect(existsSync(dbPath)).toBe(false);
    openFileDb(dbPath).close();
    const { said, code } = await runCopy();
    expect(code).toBe(1);
    expect(said).toContain("0 planes");
    expect(stored()).toEqual([]);
  });

  // A name without a table is fine: some come with changes that merge on their own.
  // A new table joins this list once someone has asked whether a row can say
  // anything about a visitor. If it can, TAKE_OUT in the script names it.
  test("every table has been looked at for visitors' details", () => {
    const lookedAt = new Set(
      `adsb_flight_draws adsb_observations adsb_sweeps bts_monthly_flights bts_monthly_operators
       bts_monthly_routes bts_monthly_tails cancelled_departures counted_planes
       day_ahead_answers departure_log equipped_by_day
       faa_registry first_flights fleet_anchors fleet_guide_tails fleet_progress
       fleet_progress_history fleet_progress_tails flight_assignment_log flight_notice_keys
       flight_notice_subscriptions flight_page_answers flight_routes flown_assignments
       flown_reports meta overlap_held_legs passenger_reports pipeline_events
       pipeline_last_seen qatar_equipment_history qatar_fetch_coverage qatar_schedule sec_filings_seen
       sheet_mod_notes speed_samples
       speed_unplaced_flights starlink_planes starlink_prefixes starlink_verification_log
       united_fleet unread_aircraft_log upcoming_flights`.split(/\s+/)
    );
    const db = makeFreshDb();
    const tables = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .values()
      .flat() as string[];
    db.close();
    expect(tables.filter((t) => !lookedAt.has(t))).toEqual([]);
  });
});

describe("the server's copy job", () => {
  const JOB = "tests/fixtures/copy-job-child.ts";
  const health = () => {
    const db = new Database(dbPath, { readonly: true });
    const state = readSourceState(db, "database_copy", "ALL");
    db.close();
    return state;
  };

  test("makes one, says so, and waits a day after a restart", async () => {
    seed();
    mkdirSync(join(temp, LEFT_FOLDER));
    const { said, code } = await run(JOB, "once");
    expect(code).toBe(0);
    expect(said).toContain("watched before the first run: true");
    expect(said).toContain("in the temp folder after the start: 0");
    expect(said).toMatch(/\[job:database_copy\] last run 0min ago; next in 14\d\dmin/);
    expect(stored()).toHaveLength(1);
    expect(health()?.lastSuccessAt).toBeGreaterThan(0);
  });

  test("counts a run that fails", async () => {
    seed();
    damage();
    await run(JOB, "once");
    expect(health()).toMatchObject({ lastSuccessAt: null, failuresSinceSuccess: 1 });
  });

  test("a restart in the middle of a copy leaves nothing behind", async () => {
    seed();
    const good = older(9);
    expect((await run(JOB, "cut")).code).toBe(0);
    expect(readdirSync(temp)).toEqual([]);
    expect(stored()).toEqual([good]);
    expect(health()).toBeNull();
  });
});
