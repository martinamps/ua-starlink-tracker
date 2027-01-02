/**
 * Reports stored before 26 Nov 2026 held the visitor's address and three more
 * fields the banner never named. The server blanks them once, at a start
 * (src/database/old-reports.ts).
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expirePassengerDedupeKeys,
  migrate,
  openDatabase,
  recordPassengerReport,
} from "../src/database/database";
import {
  BLANK_OLD_REPORTS_STEP,
  blankOldReportFields,
  clearOldReportsFromLog,
} from "../src/database/old-reports";
import { handlePassengerProbe, reportDedupeKey } from "../src/server/passenger-detect";
import { DEDUPE_WINDOW_SEC } from "../src/server/passenger-report-fields";
import { dedupePrefix } from "../src/utils/ip-prefix";
import { closeBrowser, openFileDb } from "./helpers";

const STEP = `schema:${BLANK_OLD_REPORTS_STEP}`;
const IP = "74.244.242.9";
const OLD_AT = 1_781_500_000;
type Row = Record<string, unknown>;

let dir: string;
let path: string;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "old-reports-"));
  path = join(dir, "plane-data.sqlite");
  db = openFileDb(path);
  // A database from before the step: the live one, at its next start.
  db.query("DELETE FROM meta WHERE key LIKE 'schema:%old_report%'").run();
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const rows = () => db.query("SELECT * FROM passenger_reports ORDER BY id").all() as Row[];
const marked = () => db.query("SELECT value FROM meta WHERE key = ?").get(STEP) !== null;
const blankedForm = (r: Row) => ({ ...r, ip: "", ip_prefix: "", router_id: null, ua_hash: null });

/** A row as the code before 26 Nov wrote it. */
function oldRow(over: Row = {}): void {
  const r = {
    reported_at: OLD_AT,
    ip: IP,
    ip_prefix: dedupePrefix(IP),
    in_geofeed: 1,
    source: "probe",
    outcome: "onboard_unreachable",
    claimed_flight: null,
    claimed_tail: null,
    claimed_date: null,
    router_id: null,
    ua_hash: "abcdef0123456789",
    airborne_match: 0,
    ...over,
  };
  const cols = Object.keys(r);
  db.query(
    `INSERT INTO passenger_reports (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`
  ).run(...(Object.values(r) as string[]));
}

function logged(run: () => void): string[] {
  const lines: string[] = [];
  const spies = (["log", "error", "warn", "info"] as const).map((k) =>
    spyOn(console, k).mockImplementation((...a: unknown[]) => {
      lines.push(a.map(String).join(" "));
    })
  );
  try {
    run();
  } finally {
    for (const s of spies) s.mockRestore();
  }
  return lines;
}

test("a start blanks the four fields on old rows and keeps the rest of every report", () => {
  oldRow();
  oldRow({
    source: "manual",
    outcome: "manual_report",
    claimed_flight: "UA2019",
    claimed_tail: "N73275",
    claimed_date: "2026-06-13",
    router_id: "router-0123456789",
    airborne_match: 1,
  });
  // The address itself stood in for a prefix it could not be cut to.
  oldRow({ ip: "not-an-address", ip_prefix: "not-an-address", ua_hash: null });
  // One field left is enough, whichever it is.
  oldRow({ ip: "", ip_prefix: "", ua_hash: null, router_id: "r1" });
  oldRow({ ip: "", ip_prefix: "", ua_hash: "abcdef0123456789" });
  oldRow({ ip: "", ip_prefix: "v6:260559ca80150b", ua_hash: null });
  oldRow({ ip: "2605:59ca::1", ip_prefix: "", ua_hash: null });
  const before = rows();
  expect(before).toHaveLength(7);

  migrate(db);

  expect(rows()).toEqual(before.map(blankedForm));
  expect(marked()).toBe(true);
});

test("a report of today keeps its network code: it still blocks a repeat and is still erased on time", () => {
  oldRow();
  const body = { source: "probe", outcome: "onboard_reachable" };
  expect(handlePassengerProbe(db, IP, true, body)).toBe("stored");
  const today = rows()[1];
  expect(today.ip_prefix).toBe(reportDedupeKey(IP));

  migrate(db);

  expect(rows()[1]).toEqual(today);
  expect(handlePassengerProbe(db, "74.244.242.7", true, body)).toBe("duplicate");
  const at = today.reported_at as number;
  expect(expirePassengerDedupeKeys(db, DEDUPE_WINDOW_SEC, at + DEDUPE_WINDOW_SEC)).toBe(1);
  expect(rows()[1].ip_prefix).toBe("");
});

test("it runs once, a second run changes nothing, and row numbers go on from the last", () => {
  oldRow();
  oldRow();
  // The newest row is gone, so the next number comes from the table's counter.
  db.query("DELETE FROM passenger_reports WHERE id = 2").run();
  migrate(db);
  const after = rows();

  db.query("DELETE FROM meta WHERE key = ?").run(STEP);
  migrate(db);
  expect(rows()).toEqual(after);

  oldRow();
  expect(rows().map((r) => r.id)).toEqual([1, 3]);
  migrate(db);
  // Marked as done: a later start no longer looks at the table.
  expect(rows()[1].ip).toBe(IP);
});

test("a stop half-way leaves every row as it was, the site starts, and the next start finishes", () => {
  oldRow();
  oldRow({ router_id: "router-0123456789" });
  const before = rows();
  // After the rows were blanked and taken out, before they are back: the
  // first fails there, the second loses a row without an error.
  for (const stop of ["RAISE(ABORT, 'stopped')", "RAISE(IGNORE)"]) {
    db.exec(`CREATE TRIGGER stop_half_way BEFORE INSERT ON passenger_reports
             WHEN NEW.id = 2 BEGIN SELECT ${stop}; END`);
    const lines = logged(() => migrate(db));
    db.exec("DROP TRIGGER stop_half_way");
    expect(rows()).toEqual(before);
    expect(marked()).toBe(false);
    expect(lines.filter((l) => l.includes("Old passenger reports not blanked"))).toHaveLength(1);
  }

  migrate(db);
  expect(rows()).toEqual(before.map(blankedForm));
  expect(marked()).toBe(true);
});

test("a copy that comes out short is noticed before anything is kept", () => {
  for (let i = 0; i < 3; i++) oldRow();
  const before = rows();
  const short = new Proxy(db, {
    get(target, key) {
      if (key === "exec") {
        return (sql: string) =>
          target.exec(sql.startsWith("CREATE TEMP TABLE") ? `${sql} LIMIT 2` : sql);
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  expect(() => db.transaction(() => blankOldReportFields(short))()).toThrow("row check failed");
  expect(rows()).toEqual(before);
});

test("the log gives the number of rows and none of what they held", () => {
  for (let i = 0; i < 3; i++) oldRow({ router_id: "router-0123456789" });
  recordPassengerReport(db, {
    dedupe_key: "h:0123456789abcdef0123456789abcdef",
    in_geofeed: true,
    source: "probe",
    outcome: "timeout",
    claimed_flight: null,
    claimed_tail: null,
    claimed_date: null,
    airborne_match: false,
  });
  const text = logged(() => migrate(db)).join("\n");
  expect(text).toContain("private fields blanked on 3 old passenger reports");
  for (const held of [IP, dedupePrefix(IP)!, "abcdef0123456789", "router-0123456789", "h:0123"]) {
    expect(text).not.toContain(held);
  }
  // A start with nothing to blank says nothing.
  expect(logged(() => migrate(db)).join("\n")).not.toContain("passenger reports");
});

test("no old value is left in the database file or its log", () => {
  // Enough rows to split the first pages of the table and its index, which
  // then hold copies that no row points to, and new reports among them.
  const ip = (i: number) => `74.244.${i >> 8}.${i & 255}`;
  db.transaction(() => {
    for (let i = 0; i < 2000; i++) {
      oldRow({
        reported_at: OLD_AT + i * 1000,
        ip: `${ip(i)}-SECRET`,
        ip_prefix: `v4:${i.toString(16)}-SECRET`,
        ua_hash: `${i.toString(16)}-SECRET`,
        router_id: i % 9 === 0 ? `${i}-SECRET` : null,
      });
    }
  })();
  for (let i = 0; i < 200; i++) {
    const at = OLD_AT + 2_000_000 + i * 1000;
    expirePassengerDedupeKeys(db, DEDUPE_WINDOW_SEC, at);
    oldRow({ reported_at: at, ip: "", ip_prefix: reportDedupeKey(ip(i * 256)), ua_hash: null });
  }
  const copies = () =>
    [path, `${path}-wal`]
      .filter((f) => existsSync(f))
      .reduce((n, f) => n + readFileSync(f).toString("latin1").split("SECRET").length - 1, 0);
  db.query("PRAGMA wal_checkpoint(TRUNCATE)").get();
  expect(copies()).toBeGreaterThan(6000);
  const erasing = db.query("PRAGMA secure_delete").values();

  migrate(db);
  expect(clearOldReportsFromLog(db)).toBe(true);
  expect(copies()).toBe(0);
  expect(db.query("PRAGMA integrity_check").values()).toEqual([["ok"]]);
  expect(rows()).toHaveLength(2200);
  // Everything else this connection deletes costs what it did before.
  expect(db.query("PRAGMA secure_delete").values()).toEqual(erasing);
});

const READER = `
  import { Database } from "bun:sqlite";
  const db = new Database(process.env.HELD_DB);
  db.exec("BEGIN");
  db.query("SELECT COUNT(*) FROM meta").get();
  console.log("held");
  await Bun.sleep(60000);
`;

test("the log is emptied once, and never waits for another process", async () => {
  db.close();
  db = openDatabase(path);
  // Before the clean-up there is nothing to clear.
  expect(clearOldReportsFromLog(db)).toBe(false);
  oldRow();
  const reader = Bun.spawn([process.execPath, "-e", READER], {
    env: { ...process.env, HELD_DB: path },
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    const { value } = await reader.stdout.getReader().read();
    expect(new TextDecoder().decode(value)).toContain("held");
    migrate(db);
    const asked = performance.now();
    const busy = logged(() => expect(clearOldReportsFromLog(db)).toBe(false));
    expect(performance.now() - asked).toBeLessThan(2000);
    expect(busy.filter((l) => l.includes("write-ahead log not emptied"))).toHaveLength(1);
    expect(db.query("PRAGMA busy_timeout").values()).toEqual([[5000]]);
  } finally {
    reader.kill();
    await reader.exited;
    // Collects the child, which every test file that starts one has to do (helpers.ts).
    await closeBrowser(undefined);
  }
  const cleared = logged(() => expect(clearOldReportsFromLog(db)).toBe(true));
  expect(cleared.filter((l) => l.includes("write-ahead log emptied"))).toHaveLength(1);
  expect(Bun.file(`${path}-wal`).size).toBeLessThan(100_000);
  // Done for good: a later sweep leaves the log alone.
  oldRow();
  const size = Bun.file(`${path}-wal`).size;
  expect(logged(() => expect(clearOldReportsFromLog(db)).toBe(true))).toEqual([]);
  expect(Bun.file(`${path}-wal`).size).toBe(size);
});

test("the server's sweep empties the log after everything else", () => {
  const server = readFileSync(join(import.meta.dir, "..", "server.ts"), "utf8");
  const job = server.slice(server.indexOf('name: "expire_passenger_dedupe_keys"'));
  expect(job.slice(0, job.indexOf("track("))).toMatch(
    /settleSpeedSamples[\s\S]*clearOldReportsFromLog\(db\);\n\s+},\n\s+}\)/
  );
});
