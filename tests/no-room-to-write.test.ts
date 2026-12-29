/**
 * The server where no file can grow: it starts, answers, and plans trips.
 *
 * The shell's file size limit does that. A write past it fails, and everything
 * already stored stays readable. The limit is the size of SQLite's
 * shared-memory file, the one file a start has to be able to write.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  keepSideFiles,
  openDatabase,
  refreshSheetOwnedFleetMeta,
  setMeta,
} from "../src/database/database";
import { handlePassengerProbe } from "../src/server/passenger-detect";
import { sleep } from "../src/utils/sleep";
import { TEST_DB, closeBrowser } from "./helpers";

const ROOT = join(import.meta.dir, "..");
const UA_HOST = "unitedstarlinktracker.com";
/** 32 KB, in the 512-byte blocks `ulimit -f` counts in sh. */
const LIMIT_BLOCKS = 64;

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "no-room-to-write-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function snapshotCopy(name: string): string {
  const path = join(dir, name);
  copyFileSync(TEST_DB, path);
  return path;
}

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = Number(probe.port);
  probe.stop(true);
  return port;
}

/** The real server on `dbPath`, without its jobs; `blocks` limits its files. */
async function withServer(
  dbPath: string,
  blocks: number | null,
  use: (get: (path: string) => Promise<Response>) => Promise<void>
): Promise<string> {
  const port = freePort();
  const run = [process.execPath, "--smol", "server.ts"];
  const child = Bun.spawn(
    blocks === null ? run : ["sh", "-c", `ulimit -f ${blocks}; exec "$@"`, "sh", ...run],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        NODE_ENV: "test",
        DISABLE_JOBS: "1",
        DB_PATH: dbPath,
        LOG_DIR: join(dir, "logs"),
        PORT: String(port),
      },
      stdout: "ignore",
      stderr: "pipe",
    }
  );
  const said = new Response(child.stderr).text();
  const get = (path: string) =>
    fetch(`http://127.0.0.1:${port}${path}`, { headers: { host: UA_HOST } });
  try {
    for (let i = 0; i < 100 && child.exitCode === null; i++) {
      if (
        await get("/healthz").then(
          (r) => r.ok,
          () => false
        )
      )
        break;
      await sleep(100);
    }
    if (child.exitCode !== null) throw new Error(`the server did not start: ${await said}`);
    await use(get);
  } finally {
    child.kill("SIGINT");
    await child.exited;
    await closeBrowser(undefined);
  }
  return said;
}

describe("no room to write", () => {
  let old: Database;
  let path: string;

  // Another process holds the database, and its write-ahead file is already
  // longer than the limit.
  beforeAll(() => {
    path = snapshotCopy("shared.sqlite");
    old = openDatabase(path);
    old.exec("PRAGMA wal_autocheckpoint = 0");
    const log = old.query(
      `INSERT OR IGNORE INTO flight_assignment_log (airline, flight_number, dep_date, departure_airport,
         arrival_airport, tail_number, starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', ?, ?, ?, ?, 'N12345', 0, ?, ?, ?, ?)`
    );
    const now = Math.floor(Date.now() / 1000);
    const airports = ["SFO", "EWR", "ORD", "DEN", "IAH", "LAX", "IAD", "BOS"];
    old.transaction(() => {
      for (let i = 0; i < 60_000; i++) {
        const at = now - (i % 7) * 86400 - 3600;
        const from = airports[i % 8];
        const to = airports[(i + 1 + (Math.floor(i / 8) % 7)) % 8];
        const day = new Date(at * 1000).toISOString().slice(0, 10);
        log.run(`UA${1 + (i % 2999)}`, day, from, to, at, at + 9000, at, at);
      }
    })();
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(LIMIT_BLOCKS * 512);
  }, 30_000);
  afterAll(() => old.close());

  test("the server starts, and its pages and trip searches answer", async () => {
    const said = await withServer(path, LIMIT_BLOCKS, async (get) => {
      for (const page of [
        "/",
        "/fleet",
        "/api/data",
        "/api/plan-route?origin=SFO&destination=EWR",
      ]) {
        const res = await get(page);
        expect([page, res.status]).toEqual([page, 200]);
        await res.arrayBuffer();
      }
    });
    // Proof that the limit held: the start could not store its totals.
    expect(said).toContain("Fleet totals not refreshed at start for UA");
  }, 30_000);
});

test("a start that fails halfway through its totals keeps the old ones, all of them", () => {
  const db = openDatabase(snapshotCopy("totals.sqlite"));
  db.exec(`
    UPDATE meta SET value = '4321' WHERE key = 'UA:totalAircraftCount';
    CREATE TEMP TRIGGER no_room BEFORE INSERT ON main.meta WHEN NEW.key = 'UA:expressTotal'
    BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;
  `);
  const totals = () =>
    db.query("SELECT key, value FROM meta WHERE key GLOB 'UA:*' ORDER BY key").all();
  const before = totals();
  expect(before).toContainEqual({ key: "UA:totalAircraftCount", value: "4321" });
  refreshSheetOwnedFleetMeta(db);
  expect(totals()).toEqual(before);
  db.exec("DROP TRIGGER no_room");
  refreshSheetOwnedFleetMeta(db);
  expect(totals()).not.toEqual(before);
  db.close();
});

test("a passenger's report that can't be stored fails quietly", () => {
  const db = openDatabase(snapshotCopy("report.sqlite"));
  db.exec("PRAGMA query_only = 1");
  const report = { source: "manual", claimed_flight: "UA123" };
  expect(handlePassengerProbe(db, "203.0.113.9", true, report)).toBe("failed");
  db.exec("PRAGMA query_only = 0");
  expect(handlePassengerProbe(db, "203.0.113.9", true, report)).toBe("stored");
  db.close();
});

test("the server leaves the database's side files in place when it stops", async () => {
  const path = snapshotCopy("stop.sqlite");
  await withServer(path, null, async (get) => {
    expect((await get("/healthz")).status).toBe(200);
  });
  // So the next start needn't make them again.
  expect(existsSync(`${path}-wal`)).toBe(true);
  expect(statSync(`${path}-shm`).size).toBe(LIMIT_BLOCKS * 512);
}, 30_000);

test("what was written before a stop is there after it, side files or not", () => {
  const path = snapshotCopy("reopen.sqlite");
  const first = openDatabase(path);
  keepSideFiles(first);
  setMeta(first, "noRoomTest", "kept", "ALL");
  first.close();
  expect(existsSync(`${path}-shm`)).toBe(true);
  const second = openDatabase(path);
  expect(second.query("SELECT value FROM meta WHERE key LIKE '%noRoomTest'").get()).toEqual({
    value: "kept",
  });
  expect(second.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  second.close();
});
