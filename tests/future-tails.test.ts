/**
 * The sheet's Future tab named N758EV, N690SK and N759EV from 30 Nov 2026,
 * with no Starlink cell, and each got a fleet row only at its listing, after
 * a rival had counted it. Each tail the Future tab alone names now gets a
 * fleet row, and that row moves no count until a list names it or it is
 * equipped. Nor is it a reason to check united.com: discovery leaves it out
 * until a listing or our own sighting would have made a row without the tab
 * (the check counts are in future-tails-checks.test.ts).
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  getMeta,
  getNextPlanesToVerify,
  getTotalCount,
  refreshFleetMeta,
  syncSpreadsheetToFleet,
  upsertFleetAircraft,
} from "../src/database/database";
import { admitFutureTabTails } from "../src/database/future-tails";
import { programmeRoster } from "../src/database/roster";
import {
  SIGHTING_WINDOW_DAYS,
  admitSightedTails,
  getSightedTailsWithoutRow,
  retireStaleSightedTails,
} from "../src/database/sighted-tails";
import { getTailIndex } from "../src/database/tails";
import { runSheetScrape } from "../src/scripts/sheet-scrape";
import type { FleetStats } from "../src/types";
import { FLEET_SHEETS, FUTURE_SHEET_TAB, fetchAllSheets } from "../src/utils/utils";
import { addFleet, addPlane, makeFreshDb } from "./helpers";

const DAY = 86_400;
const EXPRESS = FLEET_SHEETS.find((s) => s.fleet === "express");
if (!EXPRESS) throw new Error("no express sheet");
const FUTURE_GID = FUTURE_SHEET_TAB.gid;
const CJ5_GID = 6;

/** The Future tab's own shape (18 Dec 2026): conversions, a stale row of a
 * jet CJ5 already lists, a tail with no N, blank conversion slots, jets on
 * order, a second header row and a placeholder block. */
const FUTURE_CSV = [
  "Aircraft,Reg #,AC #,Delivery Year,Seats,WiFi,IFE,Parked,Operated By, ,,,,,,,,",
  "CRJ-700 to 550,N517GJ,517,,,, ,mdh,Ex N683SK,,,,,,,,,",
  "CRJ-700 to 550,N527GJ,527,1999,6F/16E+/48Y,gogo , ,STL,Ex L5,,,,,,,,,",
  "CRJ-700 to 550,N759EV,759,2003,,, ,ROW,,,,,,,,,,",
  "CRJ-700 to 550,N581GJ,581,2005,,, ,STL,Ex QX(Was N218AG),,,,,,,,,",
  "CRJ-700 to 550,N770EV,770,2004,,StrLnk, ,ROW,,,,,,,,,,",
  "CRJ-700 to 550,686SK,686,2003,,,,STL,,,,,,,,,,",
  "CRJ-200 to 450,,,,,,,,,,,,,,,,,",
  "On Order,,, ,,,,,,,,,,,,,,",
  "175SC,N644SY, , ,12F/32E+/26Y,, , ,SkyWest dba UAX, ,, , ,, ,, , ",
  "Aircraft,Reg #,AC #,Delivery Year,Seats,WiFi,IFE,Parked,Operated By,Livery,,,,,,,,",
  "Heart,Aerospace,Electic Prop, , 100 Deliveries,Start 2026, ,,,,,,,,,,,",
  "ES-30, , , ,30, , ,,Mesa dba UAX, ,,,,,,,,",
].join("\n");

const CJ5_CSV = [
  "Aircraft,Reg #,AC #,Winglets,Delivery Year,Seats,WiFi,IFE,Pwr,Parked,Operated By,Livery,J,F,PP,E+,Y",
  "CRJ-550,N501GJ,501,Yes,2002,10F/20E+/20Y,StrLnk,PDE,USB,,GoJet dba UAX,EvoBlu/19,,10,,20,20",
  "CRJ-550,N581GJ,581,Yes,2005,10F/20E+/20Y,StrLnk,PDE,USB,STL,GoJet dba UAX,EvoBlu/19,,10,,20,20",
  "CRJ-550,N690SK,690,Yes,2003,10F/20E+/20Y,,PDE,USB,STL,GoJet dba UAX,EvoBlu/19,,10,,20,20",
].join("\n");

const EMPTY_FUTURE = "Aircraft,Reg #,AC #,Delivery Year,Seats,WiFi,IFE,Parked,Operated By\n";

function readWith(future: string | null, opts: { futureListed?: boolean } = {}) {
  return fetchAllSheets({
    today: "2026-12-18",
    listedTabs: opts.futureListed
      ? new Set([`express:${FUTURE_GID}`, `express:${CJ5_GID}`])
      : undefined,
    fetchTabs: async (doc) =>
      doc === EXPRESS?.docId ? EXPRESS.gids.map((gid) => ({ gid, name: String(gid) })) : null,
    fetchCsv: async (doc, gid) => {
      if (doc !== EXPRESS?.docId) return "Aircraft,Reg #,WiFi\n";
      if (gid === CJ5_GID) return CJ5_CSV;
      if (gid === FUTURE_GID) {
        if (future === null) throw new Error("tab failed to load");
        return future;
      }
      return "Aircraft,Reg #,WiFi\n";
    },
  });
}

describe("the sheet read", () => {
  test("reads the Future tab as before", () => {
    expect(FUTURE_SHEET_TAB.fleet).toBe("express");
    expect(EXPRESS.gids as readonly number[]).toContain(FUTURE_GID);
  });

  test("hands on the tails only the Future tab names, none with Starlink", async () => {
    const read = await readWith(FUTURE_CSV);
    // N581GJ is CJ5's, N770EV lists Starlink, 686SK is no registration, and
    // the header and placeholder rows name no tail.
    expect(read.futureTails).toEqual(["N517GJ", "N527GJ", "N644SY", "N759EV"]);
  });

  test("the Future tab's Starlink cell still lists the tail there", async () => {
    const read = await readWith(FUTURE_CSV);
    const listed = read.starlinkAircraft.filter((a) => a.sheet_gid === String(FUTURE_GID));
    expect(listed.map((a) => a.TailNumber)).toEqual(["N770EV"]);
  });

  test("every other tab reads exactly as it did", async () => {
    const withRows = await readWith(FUTURE_CSV);
    const without = await readWith(EMPTY_FUTURE);
    const others = (r: typeof withRows) =>
      r.starlinkAircraft.filter((a) => a.sheet_gid !== String(FUTURE_GID));
    expect(others(withRows)).toEqual(others(without));
    expect(withRows.sheetOrder.filter((o) => !o.group.startsWith(`${FUTURE_GID}:`))).toEqual(
      without.sheetOrder
    );
    expect(withRows.held).toEqual(without.held);
    expect(without.futureTails).toEqual([]);
  });

  test("a held Future tab hands on nothing", async () => {
    const read = await readWith(null);
    expect(read.held.map((h) => h.gid)).toEqual([FUTURE_GID]);
    expect(read.futureTails).toBeNull();
  });
});

function fleetRow(db: Database, tail: string) {
  return db
    .query(
      `SELECT first_seen_source, fleet, starlink_status, aircraft_type, sighting_only, airline
       FROM united_fleet WHERE tail_number = ?`
    )
    .get(tail) as {
    first_seen_source: string;
    fleet: string;
    starlink_status: string;
    aircraft_type: string | null;
    sighting_only: number | null;
    airline: string;
  } | null;
}

const rowCount = (db: Database, tail: string) =>
  (
    db.query("SELECT COUNT(*) AS n FROM united_fleet WHERE tail_number = ?").get(tail) as {
      n: number;
    }
  ).n;

const rosterTails = (db: Database) => programmeRoster(db, "UA").map((t) => t.tail_number);

const stored = (db: Database) =>
  JSON.parse(getMeta(db, "sheet_future_tails", "UA") ?? "null") as {
    read_at: number;
    tails: string[];
  } | null;
const storedList = (db: Database) => stored(db)?.tails ?? null;
const storedReadAt = (db: Database) => stored(db)?.read_at ?? null;

function withRoster(): Database {
  const db = makeFreshDb();
  addFleet(db, "N101UA", "negative");
  addFleet(db, "N102UA", "unknown");
  addFleet(db, "N584GJ", "unknown", { aircraftType: "CRJ-700" });
  db.query("UPDATE united_fleet SET fleet = 'express'").run();
  return db;
}

describe("a Future-tab tail", () => {
  test("gets an unread express row held out of the roster", () => {
    const db = withRoster();
    expect(admitFutureTabTails(db, "UA", ["N759EV"], "express")).toEqual(["N759EV"]);
    expect(fleetRow(db, "N759EV")).toEqual({
      first_seen_source: "sheet_future",
      fleet: "express",
      starlink_status: "unknown",
      aircraft_type: null,
      sighting_only: 1,
      airline: "UA",
    });
    expect(rosterTails(db)).not.toContain("N759EV");
    db.close();
  });

  test("leaves a tail that has a row of its own as it was", () => {
    const db = withRoster();
    const before = fleetRow(db, "N584GJ");
    expect(admitFutureTabTails(db, "UA", ["N584GJ"], "express")).toEqual([]);
    expect(fleetRow(db, "N584GJ")).toEqual(before);
    expect(rosterTails(db)).toContain("N584GJ");
    db.close();
  });

  test("a second read adds nothing", () => {
    const db = withRoster();
    admitFutureTabTails(db, "UA", ["N759EV"], "express");
    expect(admitFutureTabTails(db, "UA", ["N759EV"], "express")).toEqual([]);
    expect(rowCount(db, "N759EV")).toBe(1);
    db.close();
  });

  test("an invalid registration gets no row", () => {
    const db = withRoster();
    expect(admitFutureTabTails(db, "UA", ["686SK"], "express")).toEqual([]);
    expect(fleetRow(db, "686SK")).toBeNull();
    db.close();
  });
});

describe("the counts", () => {
  test("a Future-tab row moves neither the total, the roster nor the equipped count", () => {
    const db = withRoster();
    addPlane(db, "N101UA", "StrLnk");
    refreshFleetMeta(db, "UA");
    const total = getTotalCount(db, "UA");
    const roster = programmeRoster(db, "UA");
    const equipped = roster.filter((t) => t.equipped).length;

    admitFutureTabTails(db, "UA", ["N759EV", "N644SY", "N527GJ"], "express");
    refreshFleetMeta(db, "UA");

    expect(getTotalCount(db, "UA")).toBe(total);
    expect(programmeRoster(db, "UA").length).toBe(roster.length);
    expect(programmeRoster(db, "UA").filter((t) => t.equipped).length).toBe(equipped);
    db.close();
  });
});

describe("public pages", () => {
  test("a Future-tab row is no indexable tail page", () => {
    const db = withRoster();
    admitFutureTabTails(db, "UA", ["N759EV"], "express");
    const entry = getTailIndex(db, "UA").find((t) => t.tail === "N759EV");
    expect(entry?.indexable).toBe(false);
    db.close();
  });
});

describe("one row per jet", () => {
  test("its listing on a real tab writes the same row, now counted", () => {
    const db = withRoster();
    admitFutureTabTails(db, "UA", ["N759EV"], "express");
    addPlane(db, "N759EV", null, { aircraft: "CRJ-550" });
    syncSpreadsheetToFleet(db, "UA");

    expect(rowCount(db, "N759EV")).toBe(1);
    expect(fleetRow(db, "N759EV")?.sighting_only).toBeNull();
    expect(fleetRow(db, "N759EV")?.first_seen_source).toBe("sheet_future");
    expect(rosterTails(db)).toContain("N759EV");
    db.close();
  });

  test("FR24's list naming it writes the same row, now counted", () => {
    const db = withRoster();
    admitFutureTabTails(db, "UA", ["N759EV"], "express");
    upsertFleetAircraft(db, "N759EV", "CRJ-550", "fr24", "express", null, "UA");

    expect(rowCount(db, "N759EV")).toBe(1);
    expect(fleetRow(db, "N759EV")?.sighting_only).toBeNull();
    expect(rosterTails(db)).toContain("N759EV");
    db.close();
  });

  test("a read that names it on both tabs hands it on only as the listing", async () => {
    const read = await readWith(FUTURE_CSV);
    expect(read.futureTails).not.toContain("N581GJ");
    expect(read.starlinkAircraft.map((a) => a.TailNumber)).toContain("N581GJ");
  });
});

/** Our lookups saw `tail` on `flight`, `hoursAgo` before `now`. */
function sighting(
  db: Database,
  tail: string,
  flight: string,
  now: number,
  opts: { hoursAgo?: number; withdrawn?: boolean; table?: string } = {}
) {
  const at = now - (opts.hoursAgo ?? 2) * 3600;
  const depDate = new Date(at * 1000).toISOString().slice(0, 10);
  db.query(
    `INSERT INTO ${opts.table ?? "flight_assignment_log"}
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        departure_time, arrival_time, first_seen, last_seen, withdrawn_at)
     VALUES ('UA', ?, ?, 'KORD', 'KCLE', ?, ?, ?, ?, ?, ?)`
  ).run(flight, depDate, tail, at, at + 3600, at - 3600, at - 3600, opts.withdrawn ? at : null);
}

describe("discovery", () => {
  const queued = (db: Database, now: number, opts = {}) =>
    getNextPlanesToVerify(db, 50, "UA", now, opts).map((p) => p.tail_number);

  test("leaves a Future-only row out of its queue, however due or bumped", () => {
    const db = withRoster();
    admitFutureTabTails(db, "UA", ["N759EV"], "express");
    const now = Math.floor(Date.now() / 1000) + DAY;
    // A user lookup or a ground-gap return bumps a tail by writing its due
    // time and priority; neither may make this row a check.
    db.query("UPDATE united_fleet SET next_check_after = 0, discovery_priority = 1.0").run();

    expect(queued(db, now)).toEqual(expect.arrayContaining(["N101UA", "N102UA", "N584GJ"]));
    expect(queued(db, now)).not.toContain("N759EV");
    expect(queued(db, now, { unsettledOnly: true, listedOnly: true })).not.toContain("N759EV");
    db.close();
  });

  test("a sighting on a United number puts it in the queue as the sighting's own row would be", () => {
    const db = withRoster();
    admitFutureTabTails(db, "UA", ["N759EV"], "express");
    const now = Math.floor(Date.now() / 1000);
    db.query("UPDATE united_fleet SET next_check_after = 0").run();
    sighting(db, "N759EV", "UA5212", now);

    const order = queued(db, now);
    expect(order).toContain("N759EV");
    // Behind the listed tails of its standing, as a sighted row is.
    expect(order.indexOf("N759EV")).toBeGreaterThan(order.indexOf("N102UA"));
    expect(order.indexOf("N759EV")).toBeGreaterThan(order.indexOf("N584GJ"));
    expect(queued(db, now, { listedOnly: true })).not.toContain("N759EV");
    db.close();
  });

  test("a sighting that would make no row frees nothing", () => {
    const now = Math.floor(Date.now() / 1000);
    const cases: Array<[string, Parameters<typeof sighting>[4]]> = [
      ["UA7123", {}], // a codeshare on a partner's jet
      ["UA5212", { withdrawn: true }],
      ["UA5212", { hoursAgo: (SIGHTING_WINDOW_DAYS + 2) * 24 }],
      ["UA51234", {}],
      ["UA0", {}],
      ["DL5212", {}],
    ];
    for (const [flight, opts] of cases) {
      const db = withRoster();
      admitFutureTabTails(db, "UA", ["N759EV"], "express");
      db.query("UPDATE united_fleet SET next_check_after = 0").run();
      sighting(db, "N759EV", flight, now, opts);
      expect([flight, queued(db, now).includes("N759EV")]).toEqual([flight, false]);
      db.close();
    }
  });

  test("its hold and the sighting job read one rule", () => {
    const now = Math.floor(Date.now() / 1000);
    const cases: Array<[string, Parameters<typeof sighting>[4]]> = [
      ["UA5212", {}],
      ["UA1", {}],
      ["UA0012", {}],
      ["UA2999", { table: "flown_assignments" }],
      ["UA6999", {}],
      ["UA7000", {}],
      ["UA7123", {}],
      ["UA5212", { withdrawn: true }],
      ["UA5212", { hoursAgo: (SIGHTING_WINDOW_DAYS + 2) * 24 }],
      ["UA5212", { hoursAgo: SIGHTING_WINDOW_DAYS * 24 - 3 }],
      ["UA51234", {}],
      ["UA0", {}],
      ["UAX12", {}],
      ["DL5212", {}],
    ];
    for (const [flight, opts] of cases) {
      const db = withRoster();
      sighting(db, "N759EV", flight, now, opts);
      // The sighting job would make the row ...
      const wouldMakeRow = getSightedTailsWithoutRow(db, "UA", now).some(
        (s) => s.tail_number === "N759EV"
      );
      // ... exactly when the Future-tab row's hold lifts.
      admitFutureTabTails(db, "UA", ["N759EV"], "express");
      db.query("UPDATE united_fleet SET next_check_after = 0").run();
      const freed = queued(db, now).includes("N759EV");
      expect([flight, opts, freed]).toEqual([flight, opts, wouldMakeRow]);
      db.close();
    }
  });

  test("a listing on a real tab or FR24's list puts it in the queue as a listed tail", () => {
    const now = Math.floor(Date.now() / 1000) + DAY;
    const bySheet = withRoster();
    admitFutureTabTails(bySheet, "UA", ["N759EV"], "express");
    addPlane(bySheet, "N759EV", null, { aircraft: "CRJ-550" });
    syncSpreadsheetToFleet(bySheet, "UA");
    bySheet.query("UPDATE united_fleet SET next_check_after = 0").run();
    expect(queued(bySheet, now, { listedOnly: true })).toContain("N759EV");
    bySheet.close();

    const byFr24 = withRoster();
    admitFutureTabTails(byFr24, "UA", ["N759EV"], "express");
    upsertFleetAircraft(byFr24, "N759EV", "CRJ-550", "fr24", "express", null, "UA");
    byFr24.query("UPDATE united_fleet SET next_check_after = 0").run();
    expect(queued(byFr24, now, { listedOnly: true })).toContain("N759EV");
    byFr24.close();
  });

  test("a sighting's own row is queued as it always was", () => {
    const db = withRoster();
    const now = Math.floor(Date.now() / 1000);
    sighting(db, "N759EV", "UA5212", now);
    expect(admitSightedTails(db, "UA", now)).toEqual(["N759EV"]);
    sighting(db, "N759EV", "UA5212", now, { hoursAgo: (SIGHTING_WINDOW_DAYS + 2) * 24 });
    db.query("DELETE FROM flight_assignment_log WHERE departure_time > ?").run(
      now - SIGHTING_WINDOW_DAYS * DAY
    );
    // Its sighting has aged out: the row stays queued, as on main.
    expect(queued(db, now)).toContain("N759EV");
    db.close();
  });
});

describe("leaving the Future tab", () => {
  const aged = (db: Database, tail: string, at: number) =>
    db.query("UPDATE united_fleet SET first_seen_at = ? WHERE tail_number = ?").run(at, tail);

  test("its row stays while the tab names it, however long unflown", () => {
    const db = withRoster();
    admitFutureTabTails(db, "UA", ["N759EV"], "express");
    const now = Math.floor(Date.now() / 1000);
    aged(db, "N759EV", now - 3 * SIGHTING_WINDOW_DAYS * DAY);
    expect(retireStaleSightedTails(db, "UA", now)).toEqual([]);
    expect(fleetRow(db, "N759EV")).not.toBeNull();
    db.close();
  });

  test("once a full read drops it, it goes like a sighted row", () => {
    const db = withRoster();
    admitFutureTabTails(db, "UA", ["N759EV", "N517GJ"], "express");
    const now = Math.floor(Date.now() / 1000);
    aged(db, "N759EV", now - 3 * SIGHTING_WINDOW_DAYS * DAY);
    aged(db, "N517GJ", now - 3 * SIGHTING_WINDOW_DAYS * DAY);
    admitFutureTabTails(db, "UA", ["N517GJ"], "express");

    expect(storedList(db)).toEqual(["N517GJ"]);
    expect(retireStaleSightedTails(db, "UA", now)).toEqual(["N759EV"]);
    expect(fleetRow(db, "N517GJ")).not.toBeNull();
    db.close();
  });

  test("a read that finds the tab empty keeps the last list, for the window only", () => {
    const db = withRoster();
    const now = Math.floor(Date.now() / 1000);
    const readAt = now - 2 * DAY;
    admitFutureTabTails(db, "UA", ["N759EV"], "express", readAt);
    aged(db, "N759EV", now - 3 * SIGHTING_WINDOW_DAYS * DAY);
    // A header-only export reads like an emptied tab.
    expect(admitFutureTabTails(db, "UA", [], "express", now)).toEqual([]);

    expect(storedList(db)).toEqual(["N759EV"]);
    expect(storedReadAt(db)).toBe(readAt);
    expect(retireStaleSightedTails(db, "UA", now)).toEqual([]);
    // Once the last read that found it is a window old, the row goes.
    const later = readAt + (SIGHTING_WINDOW_DAYS + 1) * DAY;
    expect(retireStaleSightedTails(db, "UA", later)).toEqual(["N759EV"]);
    db.close();
  });

  test("a list from before this version protects nothing", () => {
    const db = withRoster();
    admitFutureTabTails(db, "UA", ["N759EV"], "express");
    const now = Math.floor(Date.now() / 1000);
    aged(db, "N759EV", now - 3 * SIGHTING_WINDOW_DAYS * DAY);
    db.query("UPDATE meta SET value = ? WHERE key = ?").run(
      JSON.stringify(["N759EV"]),
      "UA:sheet_future_tails"
    );
    expect(retireStaleSightedTails(db, "UA", now)).toEqual(["N759EV"]);
    db.close();
  });
});

describe("the hourly scrape", () => {
  const STATS: FleetStats = {
    express: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
    mainline: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
  };
  const listing = (tail: string) => ({
    TailNumber: tail,
    Aircraft: "CRJ-550",
    WiFi: "StrLnk",
    sheet_gid: String(CJ5_GID),
    sheet_type: "CRJ",
    fleet: "express" as const,
    OperatedBy: "GoJet dba UAX",
  });
  const sheetOf = (listed: string[], futureTails: string[] | null) =>
    (async () => ({
      totalAircraftCount: 900,
      starlinkAircraft: listed.map(listing),
      fleetStats: STATS,
      modNotes: [],
      sheetOrder: null,
      futureTails,
    })) as unknown as typeof fetchAllSheets;

  test("gives the Future tab's tails their rows after the listing's own", async () => {
    const db = withRoster();
    const result = await runSheetScrape(db, sheetOf(["N501GJ"], ["N759EV", "N501GJ"]));
    expect(result.outcome).toBe("success");
    expect(fleetRow(db, "N759EV")?.sighting_only).toBe(1);
    expect(fleetRow(db, "N501GJ")?.first_seen_source).toBe("spreadsheet");
    expect(fleetRow(db, "N501GJ")?.sighting_only).toBeNull();
    db.close();
  });

  test("a read without the Future tab adds nothing and keeps the stored list", async () => {
    const db = withRoster();
    await runSheetScrape(db, sheetOf(["N501GJ"], ["N759EV"]));
    const stored = getMeta(db, "sheet_future_tails", "UA");
    await runSheetScrape(db, sheetOf(["N501GJ"], null));
    expect(getMeta(db, "sheet_future_tails", "UA")).toBe(stored);
    expect(storedList(db)).toEqual(["N759EV"]);
    db.close();
  });

  test("a read that finds the Future tab empty keeps the stored list as it was", async () => {
    const db = withRoster();
    await runSheetScrape(db, sheetOf(["N501GJ"], ["N759EV"]));
    const stored = getMeta(db, "sheet_future_tails", "UA");
    await runSheetScrape(db, sheetOf(["N501GJ"], []));
    expect(getMeta(db, "sheet_future_tails", "UA")).toBe(stored);
    db.close();
  });
});
