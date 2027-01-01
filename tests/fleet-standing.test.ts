/**
 * Which planes are United's. On 30 Dec 2026 FR24's list alone held seven that
 * don't fly for United and lacked 26 SkyWest jets that do. A plane now counts
 * on two signs of three (roster.ts, fleet-standing.ts), and no source that
 * goes quiet may shrink the total by itself: United had refused our checks for
 * five days when this was written, and the sheet's read had failed for three
 * weeks that autumn.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import {
  getFleetDiscoveryStats,
  getPendingFleetTails,
  getTotalCount,
} from "../src/database/database";
import { SHEET_ABSENT_LIMIT, recordFleetStanding } from "../src/database/fleet-standing";
import { FLOWN_STANDS_SEC, SHEET_ROLL_STANDS_SEC, programmeRoster } from "../src/database/roster";
import { retireStaleSightedTails } from "../src/database/sighted-tails";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { runSheetScrape } from "../src/scripts/sheet-scrape";
import * as logger from "../src/utils/logger";
import { FLEET_SHEETS, type SheetRollRow, fetchAllSheets } from "../src/utils/utils";
import { addPlane, makeFreshDb } from "./helpers";

const START = 1_798_000_000;
const day = (n: number) => START + n * DAY_SEC;

const seq = (n: number, prefix: string) =>
  Array.from({ length: n }, (_, i) => `N${prefix}${String(i).padStart(2, "0")}`);

/** On FR24's list, on the sheet, flying. */
const FLYING = seq(60, "1");
/** On FR24's list and the sheet, but parked: we never see them fly. */
const PARKED = seq(5, "2");
/** Flying and on the sheet; FR24 files them under SkyWest. */
const SKYWEST = seq(26, "3");
/** On FR24's list and flying; the sheet has dropped them. */
const OFF_SHEET = seq(3, "6");
/** On FR24's list alone. */
const NOT_UNITED = seq(7, "4");
/** Equipped, on FR24's list alone. */
const EQUIPPED = seq(3, "5");
const COUNTED = [...FLYING, ...PARKED, ...OFF_SHEET, ...SKYWEST, ...EQUIPPED].sort();
const FR24_LIST = [...FLYING, ...PARKED, ...OFF_SHEET, ...NOT_UNITED, ...EQUIPPED];

const rollOf = (tails: string[], aircraft = "CRJ-200"): SheetRollRow[] =>
  tails.map((tail) => ({ tail, aircraft, operatedBy: "SkyWest floater" }));
const SHEET = rollOf([...FLYING, ...PARKED, ...SKYWEST]);

function addRow(db: Database, tail: string, source: string, at: number, type: string | null) {
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at,
       last_seen_at, fleet, starlink_status, airline, sighting_only)
     VALUES (?1, ?2, ?3, ?4, ?4, 'express', 'unknown', 'UA', ?5)`
  ).run(tail, type, source, at, source === "fr24" ? null : 1);
}

const fr24Read = (db: Database, tails: string[], at: number) =>
  db
    .query(
      "UPDATE united_fleet SET last_seen_at = ?1 WHERE tail_number IN (SELECT value FROM json_each(?2))"
    )
    .run(at, JSON.stringify(tails));

function fly(db: Database, tail: string, at: number, flight = "UA5209", withdrawn = false) {
  db.query(
    `INSERT INTO flown_assignments (airline, flight_number, dep_date, departure_airport,
       arrival_airport, tail_number, departure_time, first_seen, last_seen, withdrawn_at)
     VALUES ('UA', ?1, date(?2, 'unixepoch'), 'DEN', 'ROW', ?3, ?2, ?2, ?2, ?4)`
  ).run(flight, at, tail, withdrawn ? at : null);
}

function unitedPage(db: Database, tail: string, at: number, error: string | null = null) {
  db.query(
    `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink,
       wifi_provider, flight_number, tail_confirmed, airline, error)
     VALUES (?1, 'united', ?2, ?3, ?4, 'UA5209', ?5, 'UA', ?6)`
  ).run(tail, at, error ? null : 0, error ? null : "None", error ? null : 1, error);
}

const counted = (db: Database) => programmeRoster(db, "UA").map((t) => t.tail_number);
const read = (db: Database, roll = SHEET, now = day(0), whole = true) =>
  recordFleetStanding(db, "UA", roll, { whole }, now);

function fleet(): Database {
  const db = makeFreshDb();
  for (const t of FR24_LIST) {
    addRow(db, t, "fr24", day(-200), "CRJ-200");
  }
  fr24Read(db, FR24_LIST, day(0));
  for (const t of SKYWEST) addRow(db, t, "sighting", day(-20), null);
  for (const t of EQUIPPED) addPlane(db, t, "Starlink", { aircraft: "CRJ-200" });
  for (const t of [...FLYING, ...OFF_SHEET, ...SKYWEST]) fly(db, t, day(-1));
  return db;
}

describe("two signs of three", () => {
  test("planes only FR24's list names leave, and flying ones it lacks join", () => {
    const db = fleet();
    expect(counted(db)).toEqual([...FR24_LIST].sort());

    const moved = read(db);
    expect(moved.joined.sort()).toEqual(SKYWEST);
    expect(moved.left.sort()).toEqual(NOT_UNITED);
    expect(counted(db)).toEqual(COUNTED);
    expect(getTotalCount(db, "UA")).toBe(COUNTED.length);
    db.close();
  });

  test("a plane that joins takes the sheet's type and operator, and keeps its own", () => {
    const db = fleet();
    db.query("UPDATE united_fleet SET aircraft_type = 'E170' WHERE tail_number = ?").run(
      SKYWEST[1]
    );
    read(db);
    const row = (tail: string) =>
      db
        .query(
          "SELECT aircraft_type AS type, operated_by AS op FROM united_fleet WHERE tail_number = ?"
        )
        .get(tail);
    expect(row(SKYWEST[0])).toEqual({ type: "CRJ-200", op: "SkyWest dba UAX" });
    expect(row(SKYWEST[1])).toEqual({ type: "E170", op: "SkyWest dba UAX" });
    db.close();
  });

  test("a plane whose type nobody names waits outside the total", () => {
    const db = fleet();
    read(db, [...rollOf([...FLYING, ...PARKED, ...SKYWEST.slice(1)]), ...rollOf([SKYWEST[0]], "")]);
    expect(counted(db)).not.toContain(SKYWEST[0]);
    expect(counted(db)).toContain(SKYWEST[1]);
    db.close();
  });

  test.each([
    ["on another airline's number", (db: Database, t: string) => fly(db, t, day(-1), "UA7012")],
    ["withdrawn", (db: Database, t: string) => fly(db, t, day(-1), "UA5209", true)],
    ["still ahead", (db: Database, t: string) => fly(db, t, day(1))],
    ["on a page that failed", (db: Database, t: string) => unitedPage(db, t, day(-1), "HTTP 403")],
  ])("a flight %s is no sign", (_what, sign) => {
    const db = fleet();
    addRow(db, "N900EV", "bts", day(-1), null);
    sign(db, "N900EV");
    read(db, [...SHEET, ...rollOf(["N900EV"])]);
    expect(counted(db)).not.toContain("N900EV");
    db.close();
  });

  test("a united.com page that names the plane is a sign", () => {
    const db = fleet();
    addRow(db, "N900EV", "bts", day(-1), null);
    unitedPage(db, "N900EV", day(-3));
    read(db, [...SHEET, ...rollOf(["N900EV"])]);
    expect(counted(db)).toContain("N900EV");
    db.close();
  });

  test("a plane new on FR24's list counts at once, and has two weeks to reach the sheet", () => {
    const db = fleet();
    read(db);
    addRow(db, "N777ZZ", "fr24", day(1), "CRJ-200");
    read(db, SHEET, day(1) + 3600);
    expect(counted(db)).toContain("N777ZZ");
    for (let n = 2; n <= 16; n++) {
      fr24Read(db, ["N777ZZ"], day(n));
      read(db, SHEET, day(n));
      expect(counted(db).includes("N777ZZ")).toBe(n <= 15);
    }
    db.close();
  });

  test("a sheet never stored, or another airline, keeps FR24's list as it was", () => {
    const db = fleet();
    const before = counted(db);
    expect(read(db, [])).toEqual({ joined: [], left: [] });
    expect(counted(db)).toEqual(before);
    db.query("UPDATE united_fleet SET airline = 'HA' WHERE tail_number = ?").run(NOT_UNITED[0]);
    read(db);
    expect(programmeRoster(db, "HA").map((t) => t.tail_number)).toEqual([NOT_UNITED[0]]);
    db.close();
  });

  test("the pending planes add up to the pending total", () => {
    const db = fleet();
    read(db);
    const pending = getPendingFleetTails(db, "UA").filter((p) => p.counted);
    expect(pending.length).toBe(getFleetDiscoveryStats(db, "UA").pending_verification);
    expect(pending.map((p) => p.tail_number)).toContain(SKYWEST[0]);
    db.close();
  });
});

describe("no source that goes quiet moves the total", () => {
  type Source = "fr24" | "sheet" | "flights" | "united";
  const SOURCES: Source[] = ["fr24", "sheet", "flights", "united"];
  const cuts: Source[][] = [];
  for (let mask = 1; mask < 1 << SOURCES.length; mask++) {
    cuts.push(SOURCES.filter((_, i) => mask & (1 << i)));
  }

  /** One day of every job the sources feed, in the order production runs them. */
  function runDay(db: Database, n: number, quiet: readonly Source[], sheetFails?: SheetFailure) {
    const at = day(n);
    if (!quiet.includes("fr24")) {
      fr24Read(db, FR24_LIST, at);
    }
    // Each plane flies on two days of three, so nobody is seen every day.
    if (!quiet.includes("flights")) {
      for (const [i, t] of [...FLYING, ...OFF_SHEET, ...SKYWEST].entries()) {
        if ((i + n) % 3) fly(db, t, at);
      }
    }
    if (!quiet.includes("united")) {
      unitedPage(db, FLYING[Math.abs(n) % FLYING.length], at);
    }
    retireStaleSightedTails(db, "UA", at);
    if (!quiet.includes("sheet")) read(db, SHEET, at + 3600);
    else if (sheetFails) read(db, sheetFails.roll, at + 3600, sheetFails.whole);
  }
  interface SheetFailure {
    roll: SheetRollRow[];
    whole: boolean;
  }

  function cutFor90Days(quiet: readonly Source[], sheetFails?: SheetFailure) {
    const db = fleet();
    for (let n = 0; n < 5; n++) runDay(db, n, []);
    expect(counted(db)).toEqual(COUNTED);
    for (let n = 5; n < 95; n++) {
      runDay(db, n, quiet, sheetFails);
      if (counted(db).join() !== COUNTED.join()) {
        throw new Error(`day ${n - 4} without ${quiet.join(", ")}: ${counted(db).length} counted`);
      }
    }
    for (let n = 95; n < 100; n++) {
      runDay(db, n, []);
      expect(counted(db)).toEqual(COUNTED);
    }
    db.close();
  }

  test.each(cuts.map((c) => [c.join(" and "), c] as const))(
    "%s quiet for 90 days, then back",
    (_name, quiet) => cutFor90Days(quiet)
  );

  test.each([
    ["with a tab held", { roll: rollOf(FLYING), whole: false }],
    ["cut short", { roll: rollOf(FLYING.slice(0, 20)), whole: true }],
    ["with every tab empty", { roll: [], whole: true }],
  ])("a sheet read %s for 90 days", (_name, failure) => cutFor90Days(["sheet"], failure));

  test("a tab held for 90 days still lets a plane join", () => {
    const db = fleet();
    read(db);
    addRow(db, "N900EV", "sighting", day(80), null);
    fly(db, "N900EV", day(80));
    read(db, rollOf(["N900EV"]), day(90), false);
    expect(counted(db)).toEqual([...COUNTED, "N900EV"].sort());
    db.close();
  });
});

describe("a plane does not go in and out", () => {
  test("a row missing from the sheet for less than two weeks changes nothing", () => {
    const db = fleet();
    read(db);
    const without = SHEET.filter((r) => r.tail !== SKYWEST[0] && r.tail !== PARKED[0]);
    for (let n = 1; n <= SHEET_ROLL_STANDS_SEC / DAY_SEC; n++) {
      fr24Read(db, FLYING, day(n));
      expect(read(db, without, day(n))).toEqual({ joined: [], left: [] });
    }
    expect(read(db, SHEET, day(15))).toEqual({ joined: [], left: [] });
    expect(counted(db)).toEqual(COUNTED);
    db.close();
  });

  test("off the sheet for good, a plane FR24 lacks goes in two weeks", () => {
    const db = fleet();
    read(db);
    const without = SHEET.filter((r) => r.tail !== SKYWEST[0]);
    for (let n = 1; n <= 14; n++) expect(read(db, without, day(n)).left).toEqual([]);
    fly(db, SKYWEST[0], day(14));
    expect(read(db, without, day(15)).left).toEqual([SKYWEST[0]]);
    db.close();
  });

  test("off the sheet but on FR24's list, it stays two months past its last flight", () => {
    const db = fleet();
    read(db);
    const without = SHEET.filter((r) => r.tail !== FLYING[0]);
    const last = FLOWN_STANDS_SEC / DAY_SEC - 1;
    for (let n = 1; n <= last + 1; n++) {
      fr24Read(db, FR24_LIST, day(n));
      for (const t of [FLYING[1], ...OFF_SHEET]) fly(db, t, day(n) - 60);
      const { left } = read(db, without, day(n));
      expect(left).toEqual(n <= last ? [] : [FLYING[0]]);
    }
    db.close();
  });

  test("a plane only united.com's pages name stays while United refuses them", () => {
    const db = fleet();
    const [plane] = NOT_UNITED;
    unitedPage(db, plane, day(-1));
    for (let n = 0; n <= 90; n++) {
      fr24Read(db, FR24_LIST, day(n));
      for (const t of FLYING) fly(db, t, day(n) - 60);
      unitedPage(db, plane, day(n) - 60, "HTTP 403");
      read(db, SHEET, day(n));
      expect(counted(db)).toContain(plane);
    }
    db.close();
  });

  test("an equipped plane stays with no sign but its listing", () => {
    const db = fleet();
    for (let n = 0; n <= 90; n++) {
      fr24Read(db, FLYING, day(n));
      for (const t of FLYING) fly(db, t, day(n) - 60);
      read(db, SHEET, day(n));
    }
    expect(counted(db)).toEqual(expect.arrayContaining(EQUIPPED));
    expect(counted(db)).not.toContain(PARKED[0]);
    db.close();
  });

  test("more than the limit missing at once takes nobody out, and warns", () => {
    const db = fleet();
    read(db);
    const warned = spyOn(logger, "warn").mockImplementation(() => {});
    const short = SHEET.filter((r) => !FLYING.slice(0, SHEET_ABSENT_LIMIT).includes(r.tail));
    for (let n = 1; n <= 30; n++) read(db, short, day(n));
    expect(counted(db)).toEqual(COUNTED);
    expect(warned.mock.calls.flat().join(" ")).toContain("takes no plane out");
    warned.mockRestore();
    db.close();
  });
});

describe("the hourly sheet read", () => {
  const EXPRESS = FLEET_SHEETS[0];
  const csv = (rows: string[]) => ["Aircraft,Reg #,WiFi,Operated By", ...rows].join("\n");

  test("hands on every plane of the working tabs, Starlink or not, and none of the Future tab", async () => {
    const FUTURE = 969079667;
    const { roll } = await fetchAllSheets({
      fetchTabs: async (doc) =>
        FLEET_SHEETS.find((s) => s.docId === doc)?.gids.map((gid) => ({
          gid,
          name: String(gid),
        })) ?? null,
      fetchCsv: async (doc, gid) => {
        if (doc !== EXPRESS.docId) return csv([]);
        if (gid === FUTURE) return csv(["ERJ-175,N999FU,,SkyWest"]);
        if (gid === EXPRESS.gids[0]) return csv(["CRJ-200,N917EV,,SkyWest floater"]);
        if (gid === EXPRESS.gids[1]) return csv(["ERJ-175,N100SY,StrLnk,SkyWest dba UAX"]);
        return csv([]);
      },
    });
    expect(roll).toEqual([
      { tail: "N917EV", aircraft: "CRJ-200", operatedBy: "SkyWest floater" },
      { tail: "N100SY", aircraft: "ERJ-175", operatedBy: "SkyWest dba UAX" },
    ]);
  });

  test("moves the total after a whole read, and only lets planes in when a tab is held", async () => {
    const now = unixNow();
    const run = async (failing: number[]) => {
      const db = makeFreshDb();
      addRow(db, "N801SK", "fr24", now - 200 * DAY_SEC, "ERJ-175");
      addRow(db, "N802SK", "fr24", now - 200 * DAY_SEC, "ERJ-175");
      fr24Read(db, ["N801SK", "N802SK"], now);
      addRow(db, "N917EV", "sighting", now - DAY_SEC, null);
      fly(db, "N917EV", now - DAY_SEC);
      const result = await runSheetScrape(db, (opts = {}) =>
        fetchAllSheets({
          ...opts,
          fetchTabs: async () => null,
          fetchCsv: async (doc, gid) => {
            if (failing.includes(gid) && doc === EXPRESS.docId) throw new Error("HTTP 503");
            if (doc !== EXPRESS.docId || gid !== EXPRESS.gids[0]) return csv([]);
            return csv([
              "CRJ-200,N917EV,,SkyWest floater",
              "ERJ-175,N801SK,StrLnk,SkyWest dba UAX",
            ]);
          },
        })
      );
      expect(result.outcome).toBe("success");
      const tails = counted(db);
      db.close();
      return tails;
    };
    expect(await run([])).toEqual(["N801SK", "N917EV"]);
    // The first read ever has no earlier one to stand on, so it waits for a whole one.
    expect(await run([EXPRESS.gids[1]])).toEqual(["N801SK", "N802SK"]);
  });
});
