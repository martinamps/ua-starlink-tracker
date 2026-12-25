/**
 * Keeps private copies of the database for a week. The server starts it once a
 * day as a process of its own (startDatabaseCopyJob); by hand it is
 *
 *   bun run copy-database
 *
 * The copy is made with VACUUM INTO, because a plain file copy of a database
 * that is being written comes out damaged. Visitors' private details are taken
 * out first. It only reads the live database, and exits 1 when any step fails.
 * The server watches for copies that stop coming (`database_copy` in
 * src/database/source-health.ts).
 */

import { Database } from "bun:sqlite";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  statfsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { metaJobStamps } from "../database/database";
import { recordSourceFailure, recordSourceSuccess } from "../database/source-health";
import { SPEED_KEEP_DAYS } from "../server/speed-check";
import { DB_COPY_DIR, DB_PATH } from "../utils/constants";
import { type JobHandle, startJob } from "../utils/job-runner";
import { info, error as logError } from "../utils/logger";

const DAY_MS = 86_400_000;
/** A copy goes once it is older than this and as many newer ones, each as good
 * as it, are there. Age alone would empty the folder while runs fail. */
const KEPT_DAYS = 7;
/** Goes at this age even without them: a speed check may not outlive its year
 * in a copy, so a copy takes only checks that are younger than the rest. */
const LONGEST_KEPT_DAYS = 180;
/** What can't be fetched again, counted in each copy's name so that a later
 * run can tell when it shrank. The file's size hardly shows it. */
const HISTORY = { checks: "starlink_verification_log", flights: "flown_assignments" } as const;
type History = Record<keyof typeof HISTORY, number>;
/** This history only grows, or keeps a year, so a copy with less of it than
 * this share of an older one was made from a database that lost some. */
const SMALLEST_SHARE = 0.75;
const COPY_NAME =
  /^plane-data-(\d{4}-\d\d-\d\dT\d\d)(\d\d)(\d\d)Z-(\d+)-checks-(\d+)-flights\.sqlite\.gz$/;
const UNFINISHED = ".part";
const FOLDER_PREFIX = "ua-starlink-database-copy-";
/** Then the server ends the process, before the job runner calls it stuck. */
const TIME_LIMIT_MS = 10 * 60_000;

/**
 * What a copy may not hold. The site promises that a report's network code is
 * erased within a day, a held flight number within days and a speed check
 * within a year, and a copy outlives the row it was made from. What names a
 * report's flight goes from every report, new ones too: nothing reads it back.
 * Flight-notice rows can reach a visitor's browser.
 */
const TAKE_OUT = [
  `UPDATE passenger_reports SET ip = '', ip_prefix = '', router_id = NULL, ua_hash = NULL,
     claimed_flight = NULL, claimed_tail = NULL, claimed_date = NULL`,
  "DELETE FROM flight_notice_subscriptions",
  "DELETE FROM flight_notice_keys",
  "DELETE FROM speed_unplaced_flights",
  `DELETE FROM speed_samples WHERE measured_hour < unixepoch() - ${SPEED_KEEP_DAYS - LONGEST_KEPT_DAYS} * 86400`,
  // Not private, but most of the file. Only the sweep reads these rows, half
  // an hour back; what they add up to is adsb_flight_draws.
  "DELETE FROM adsb_observations",
];

interface Copy extends History {
  name: string;
  madeAt: number;
}

/** The finished copies, newest first. A file of any other name isn't ours. */
function finishedCopies(): Copy[] {
  return readdirSync(DB_COPY_DIR)
    .flatMap((name) => {
      const [, hour, min, sec, checks, flights] = COPY_NAME.exec(name) ?? [];
      if (!hour) return [];
      const madeAt = Date.parse(`${hour}:${min}:${sec}Z`);
      return [{ name, madeAt, checks: Number(checks), flights: Number(flights) }];
    })
    .sort((a, b) => b.madeAt - a.madeAt);
}

const holdsAsMuch = (copy: History, as: History) =>
  copy.checks >= as.checks * SMALLEST_SHARE && copy.flights >= as.flights * SMALLEST_SHARE;

function clearOldCopies(): void {
  const staying: Copy[] = [];
  for (const copy of finishedCopies()) {
    const days = (Date.now() - copy.madeAt) / DAY_MS;
    const newerAsGood = staying.filter((newer) => holdsAsMuch(newer, copy)).length;
    if (days > LONGEST_KEPT_DAYS || (days > KEPT_DAYS && newerAsGood >= KEPT_DAYS)) {
      rmSync(join(DB_COPY_DIR, copy.name));
    } else {
      staying.push(copy);
    }
  }
}

/** Runs `fn` as the only copy at work on this folder. The lock is SQLite's, on
 * an empty file, so it goes with its process however that ends. */
async function alone<T>(fn: () => T | Promise<T>): Promise<T> {
  mkdirSync(DB_COPY_DIR, { recursive: true, mode: 0o700 });
  const lock = new Database(join(DB_COPY_DIR, "one-at-a-time.lock"));
  try {
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (err) {
      const busy = (err as { code?: string }).code === "SQLITE_BUSY";
      throw busy ? new Error("another copy is being made") : err;
    }
    return await fn();
  } finally {
    lock.close();
  }
}

/** What a killed run left. Its folder still holds visitors' details. Only
 * `alone`, or it takes the files of a run at work. */
function clearUnfinished(): void {
  for (const [dir, isLeft] of [
    [tmpdir(), (name: string) => name.startsWith(FOLDER_PREFIX)],
    [DB_COPY_DIR, (name: string) => name.endsWith(UNFINISHED)],
  ] as const) {
    for (const name of readdirSync(dir).filter(isLeft)) {
      rmSync(join(dir, name), { recursive: true, force: true });
    }
  }
}

/** The copy, and two more like it while SQLite compacts it: at most three. */
function checkRoom(): void {
  for (const dir of [tmpdir(), DB_COPY_DIR]) {
    const { bavail, bsize } = statfsSync(dir);
    if (bavail * bsize < statSync(DB_PATH).size * 5) {
      throw new Error("less free disk than five times the database, so no copy was started");
    }
  }
}

function makeCopy(path: string): History & { planes: number } {
  const live = new Database(DB_PATH, { readonly: true });
  try {
    live.exec("PRAGMA busy_timeout = 5000");
    live.query("VACUUM INTO ?").run(path);
  } finally {
    live.close();
  }
  const copy = new Database(path);
  try {
    for (const sql of TAKE_OUT) copy.exec(sql);
    // A deleted row's bytes stay in the file until it is rewritten.
    copy.exec("VACUUM");
    const { integrity_check } = copy.query("PRAGMA integrity_check").get() as {
      integrity_check: string;
    };
    if (integrity_check !== "ok") throw new Error(`the copy is damaged: ${integrity_check}`);
    const held = copy
      .query(
        `SELECT (SELECT COUNT(*) FROM starlink_planes) AS planes,
                (SELECT COUNT(*) FROM ${HISTORY.checks}) AS checks,
                (SELECT COUNT(*) FROM ${HISTORY.flights}) AS flights`
      )
      .get() as History & { planes: number };
    if (held.planes === 0 || held.checks === 0) {
      throw new Error(`the database holds ${held.planes} planes and ${held.checks} checks`);
    }
    return held;
  } finally {
    copy.close();
  }
}

async function sha256(chunks: AsyncIterable<Uint8Array>): Promise<string> {
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of chunks) hash.update(chunk);
  return hash.digest("hex");
}

function flush(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Packs the copy into the folder. It gets its name, by which later runs count
 * on it, only once it is on the disk and reads back whole. */
async function store(path: string, name: string): Promise<number> {
  const stored = join(DB_COPY_DIR, name);
  const part = stored + UNFINISHED;
  await pipeline(createReadStream(path), createGzip(), createWriteStream(part, { mode: 0o600 }));
  flush(part);
  const [made, readBack] = await Promise.all([
    sha256(createReadStream(path)),
    pipeline(createReadStream(part), createGunzip(), sha256),
  ]);
  if (readBack !== made) throw new Error(`${name} reads back different from what was written`);
  renameSync(part, stored);
  flush(DB_COPY_DIR);
  return statSync(stored).size;
}

async function copyDatabase(): Promise<string> {
  clearUnfinished();
  clearOldCopies();
  checkRoom();
  const folder = mkdtempSync(join(tmpdir(), FOLDER_PREFIX));
  try {
    const older = finishedCopies();
    const path = join(folder, "copy.sqlite");
    const { planes, ...now } = makeCopy(path);
    const at = new Date().toISOString().slice(0, 19).replaceAll(":", "");
    const name = `plane-data-${at}Z-${now.checks}-checks-${now.flights}-flights.sqlite.gz`;
    const bytes = await store(path, name);
    const fuller = older.find((copy) => !holdsAsMuch(now, copy));
    if (fuller) {
      throw new Error(`${name} was stored, but ${fuller.name} holds far more: is history lost?`);
    }
    return `${name}, ${Math.round(bytes / 1e6)} MB, ${planes} planes`;
  } finally {
    clearUnfinished();
  }
}

async function main(): Promise<number> {
  try {
    if (!DB_COPY_DIR) throw new Error("DB_COPY_DIR names no folder to keep copies in");
    info(`Database copy stored and read back: ${await alone(copyDatabase)}`);
    return 0;
  } catch (err) {
    logError(`Database copy failed: ${err instanceof Error ? err.message : err}`);
    return 1;
  }
}

/** Daily, in a process of its own, because copying holds its thread for
 * seconds. */
export function startDatabaseCopyJob(db: Database): JobHandle {
  let child: Bun.Subprocess | null = null;
  let stopped = false;
  const clearLeft = () =>
    alone(clearUnfinished).catch((err) => logError("Database copy: could not clear up", err));
  clearLeft();
  const handle = startJob({
    name: "database_copy",
    stamps: metaJobStamps(db),
    intervalMs: DAY_MS,
    initialDelayMs: 30 * 60_000,
    run: async () => {
      child = Bun.spawn([process.execPath, "--smol", import.meta.path], {
        stdio: ["ignore", "inherit", "inherit"],
        timeout: TIME_LIMIT_MS,
        killSignal: "SIGKILL",
      });
      const code = await child.exited;
      if (code === 0) {
        recordSourceSuccess(db, "database_copy", "ALL");
        return;
      }
      await clearLeft();
      if (stopped) return;
      // Killed, it couldn't say so itself.
      if (child.signalCode) logError(`Database copy failed: ended by ${child.signalCode}`);
      recordSourceFailure(db, "database_copy", "ALL", "error");
    },
  });
  return {
    ...handle,
    stop: () => {
      stopped = true;
      handle.stop();
      child?.kill();
    },
  };
}

if (import.meta.main) process.exitCode = await main();
