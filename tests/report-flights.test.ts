/**
 * What names a flight in an on-flight report goes within two days, for good
 * (src/database/report-flights.ts), and the banner says so. Everything that
 * reads a report goes on as before: the counts, the block on repeats, the
 * day's cap.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expirePassengerDedupeKeys,
  migrate,
  passengerReportsSince,
} from "../src/database/database";
import { emptyWriteAheadLog } from "../src/database/erased-bytes";
import { eraseReportFlights } from "../src/database/report-flights";
import { handlePassengerProbe } from "../src/server/passenger-detect";
import {
  DEDUPE_KEY_SWEEP_INTERVAL_SEC,
  DEDUPE_WINDOW_SEC,
  PASSENGER_REPORT_PRIVACY_NOTE,
  REPORT_FLIGHT_MAX_LIFE_SEC,
  REPORT_FLIGHT_WINDOW_SEC,
} from "../src/server/passenger-report-fields";
import { openFileDb } from "./helpers";

const NOW = 1_798_000_000;
const DUE = NOW - REPORT_FLIGHT_WINDOW_SEC;
const IP = "74.244.242.9";
type Row = Record<string, unknown>;

let dir: string;
let path: string;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "report-flights-"));
  path = join(dir, "plane-data.sqlite");
  db = openFileDb(path);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const rows = () => db.query("SELECT * FROM passenger_reports ORDER BY id").all() as Row[];
const noFlight = (r: Row) => ({
  ...r,
  claimed_flight: null,
  claimed_tail: null,
  claimed_date: null,
});

function report(over: Row = {}): void {
  const r = {
    reported_at: DUE,
    ip: "",
    ip_prefix: "",
    in_geofeed: 1,
    source: "manual",
    outcome: "manual_report",
    claimed_flight: "UA2019",
    airborne_match: 1,
    ...over,
  };
  const cols = Object.keys(r);
  db.query(
    `INSERT INTO passenger_reports (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`
  ).run(...(Object.values(r) as string[]));
}

const erase = (rowsPerStep?: number) =>
  eraseReportFlights(db, REPORT_FLIGHT_WINDOW_SEC, NOW, rowsPerStep);

describe("the erase", () => {
  test("takes the flight, tail and date of a report past its window and leaves the rest", () => {
    report();
    report({ claimed_flight: null, claimed_tail: "N73275" });
    report({ claimed_flight: null, claimed_date: "2026-06-13" });
    report({ source: "probe", outcome: "timeout", claimed_flight: null, airborne_match: 0 });
    report({ reported_at: DUE + 1, claimed_tail: "N73275", claimed_date: "2026-06-13" });
    // A row out of time order: judged by its own time, not by its place.
    report({ reported_at: DUE - 1 });
    const before = rows();

    expect(erase()).toBe(4);
    expect(rows()).toEqual(before.map((r, i) => (i === 4 ? r : noFlight(r))));
    expect(erase()).toBe(0);
    expect(rows()).toEqual(before.map((r, i) => (i === 4 ? r : noFlight(r))));
  });

  test("goes in steps, and one that fails keeps those before it for the next run", () => {
    for (let i = 0; i < 7; i++) report({ claimed_flight: `UA${100 + i}` });
    db.exec(
      `CREATE TEMP TRIGGER stop BEFORE UPDATE ON passenger_reports WHEN OLD.id = 5
       BEGIN SELECT RAISE(ABORT, 'stopped'); END`
    );
    db.exec("PRAGMA secure_delete = OFF");
    expect(() => erase(2)).toThrow("stopped");
    expect(rows().map((r) => r.claimed_flight)).toEqual([
      ...[null, null, null, null],
      ...["UA104", "UA105", "UA106"],
    ]);
    expect(db.query("PRAGMA secure_delete").values()).toEqual([[0]]);
    db.exec("DROP TRIGGER temp.stop");
    expect(erase(2)).toBe(3);
    expect(rows().every((r) => r.claimed_flight === null)).toBe(true);
  });

  test("a full last step ends the run too", () => {
    for (let i = 0; i < 4; i++) report();
    expect(erase(2)).toBe(4);
  });

  test("the connection deletes as it did before", () => {
    for (const [set, reads] of [
      ["OFF", 0],
      ["ON", 1],
      ["FAST", 2],
    ] as const) {
      db.exec(`PRAGMA secure_delete = ${set}`);
      erase();
      expect(db.query("PRAGMA secure_delete").values()).toEqual([[reads]]);
    }
  });

  test("leaves no erased flight in the database file", () => {
    db.query("DELETE FROM meta WHERE key LIKE 'schema:%old_report%'").run();
    db.exec("PRAGMA secure_delete = OFF");
    const at = (i: number) => DUE - 5000 + i;
    db.transaction(() => {
      for (let i = 0; i < 1500; i++) {
        // As before 26 Nov 2026, for the first few: those rows are what makes
        // the clean-up at the next start rewrite the table's first pages.
        const old = i < 20 ? { ip: IP, ip_prefix: "v4:4af4f2" } : {};
        report({ reported_at: at(i), claimed_flight: `UA${i}-SECRET`, ...old });
      }
      report({ reported_at: DUE + 60, claimed_flight: "UA1-STILL-DUE" });
    })();
    const file = () => {
      db.query("PRAGMA wal_checkpoint(TRUNCATE)").get();
      return [path, `${path}-wal`]
        .filter((f) => existsSync(f))
        .map((f) => readFileSync(f).toString("latin1"))
        .join("");
    };
    expect(file().split("SECRET").length - 1).toBeGreaterThanOrEqual(1500);
    migrate(db);
    expect(erase()).toBe(1500);
    const left = file();
    expect(left).not.toContain("SECRET");
    expect(left).toContain("UA1-STILL-DUE");
    expect(db.query("PRAGMA integrity_check").values()).toEqual([["ok"]]);
  });

  test("nor a plane number, whose index keeps copies when its pages split", () => {
    db.exec("PRAGMA journal_mode = WAL");
    db.transaction(() => {
      for (let i = 0; i < 3000; i++) {
        // None among the first, whose table pages are split, as on the live table.
        const claimed_tail = i >= 500 ? `N${i}-SECRET` : null;
        report({ reported_at: DUE - 4e6 + i * 600, claimed_flight: null, claimed_tail });
      }
    })();
    erase();
    expect(emptyWriteAheadLog(db)).toBe(true);
    expect(readFileSync(path).toString("latin1")).not.toContain("SECRET");
    expect(db.query("PRAGMA integrity_check").values()).toEqual([["ok"]]);
  });

  test("nor one that the row's earlier rewrites left behind", () => {
    db.exec("PRAGMA journal_mode = WAL");
    // Enough rows that no first page is split any more, as on the live table.
    db.transaction(() => {
      for (let i = 0; i < 500; i++) report({ reported_at: DUE - 4e6, claimed_flight: null });
    })();
    // A month as the server runs it: each new report first blanks the network
    // codes past their window, on rows that still hold their flight.
    const start = DUE - 30 * 86400;
    for (let i = 0; i < 1500; i++) {
      const at = start + i * 1700;
      expirePassengerDedupeKeys(db, DEDUPE_WINDOW_SEC, at);
      const key = `h:${String(i).padStart(32, "0")}`;
      const flight = i % 5 === 0 ? `UA${i}-SECRET` : null;
      const [source, outcome] = flight ? ["manual", "manual_report"] : ["probe", "timeout"];
      report({ reported_at: at, ip_prefix: key, claimed_flight: flight, source, outcome });
      if (i % 12 === 0) eraseReportFlights(db, REPORT_FLIGHT_WINDOW_SEC, at);
    }
    erase();
    expect(emptyWriteAheadLog(db)).toBe(true);
    expect(statSync(`${path}-wal`).size).toBe(0);
    expect(readFileSync(path).toString("latin1")).not.toContain("SECRET");
  });
});

test("a report with its flight erased still counts, and still blocks a repeat", () => {
  const body = { source: "manual", outcome: "manual_report", claimed_flight: "UA2019" };
  expect(handlePassengerProbe(db, IP, true, body)).toBe("stored");
  const at = rows()[0].reported_at as number;
  expect(rows()[0].claimed_flight).toBe("UA2019");
  expect(eraseReportFlights(db, REPORT_FLIGHT_WINDOW_SEC, at + REPORT_FLIGHT_WINDOW_SEC)).toBe(1);
  expect(rows()[0].claimed_flight).toBeNull();
  expect(passengerReportsSince(db, at - 1)).toBe(1);
  expect(handlePassengerProbe(db, IP, true, body)).toBe("duplicate");
});

describe("the two days the banner promises", () => {
  test("the sentence says them, and the window and two sweeps fit inside with room", () => {
    expect(PASSENGER_REPORT_PRIVACY_NOTE).toContain("We erase the flight number within two days.");
    expect(REPORT_FLIGHT_MAX_LIFE_SEC).toBe(2 * 24 * 3600);
    // Two: one sweep may fail and the next still keeps the promise.
    expect(
      REPORT_FLIGHT_WINDOW_SEC + 2 * DEDUPE_KEY_SWEEP_INTERVAL_SEC + 2 * 3600
    ).toBeLessThanOrEqual(REPORT_FLIGHT_MAX_LIFE_SEC);
  });

  test("the server erases at boot and at the top of each sweep, whatever else fails", () => {
    const server = readFileSync(join(import.meta.dir, "..", "server.ts"), "utf8");
    expect(server).toMatch(
      /const eraseOldReportFlights = \(\) => \{\n\s+const erased = eraseReportFlights\(db, REPORT_FLIGHT_WINDOW_SEC\);/
    );
    const job = server.indexOf('name: "expire_passenger_dedupe_keys"');
    expect(server.slice(0, job)).toMatch(/try \{\n\s+eraseOldReportFlights\(\);\n\s+\} catch/);
    expect(server.slice(job)).toMatch(
      /run: \(\) => \{\n[^{}]*try \{\n\s+eraseSpeedHolds\(\);\n\s+\} finally \{\n\s+eraseOldReportFlights\(\);\n\s+\}\n\s+expirePassengerDedupeKeys/
    );
    // Then the log, which still holds older copies of the erased rows.
    expect(server.slice(job)).toMatch(
      /expirePassengerDedupeKeys\(db, DEDUPE_WINDOW_SEC\);\n(\s+\/\/.*\n)+\s+emptyWriteAheadLog\(db\);\n/
    );
  });
});
