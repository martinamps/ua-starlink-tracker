/**
 * The date a United plane counts under (src/database/counted-dates.ts): its
 * listing's, or the day it joined the count where that came more than three
 * days later. Told through the sheet's own hourly read and the five-minute
 * beat's settle, on a clock the test moves.
 */
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { getListedSince } from "../src/database/assignment-log";
import { settleCountedDates } from "../src/database/counted-dates";
import { migrate, reconcileConsensus, updateDatabase } from "../src/database/database";
import { equippedSql } from "../src/database/sql/equipped";
import { createApp } from "../src/server/app";
import type { FleetStats } from "../src/types";
import { addFleet, bodyOf, makeFreshDb, readableText, utc } from "./helpers";

const UA = SITES.united.canonicalHost;
const X = "N37295";
const FILLER = Array.from({ length: 60 }, (_, i) => `N${20000 + i}`);
const STATS = {
  express: { total: 0, starlink: 0, unverified: 0, percentage: 0 },
  mainline: { total: 100, starlink: 0, unverified: 0, percentage: 0 },
} as unknown as FleetStats;
const noon = (day: string) => utc(`${day}T12:00:00Z`);

afterEach(() => setSystemTime());

/** One day's sheet read and what follows it on the beat. */
function sheet(db: Database, day: string, tails: readonly string[]): void {
  const at = noon(day);
  setSystemTime(new Date(at * 1000));
  const all = [...FILLER, ...tails];
  const refusal = updateDatabase(
    db,
    100,
    all.map((TailNumber) => ({
      TailNumber,
      Aircraft: "Boeing 737-900",
      WiFi: "StrLnk",
      sheet_gid: "100",
      sheet_type: "739",
      fleet: "mainline",
      OperatedBy: "United Airlines",
    })) as never,
    STATS,
    "UA",
    undefined,
    undefined,
    { tabs: [], readTails: new Set(all) }
  );
  expect(refusal).toBeNull();
  reconcileConsensus(db, at);
  settleCountedDates(db, at);
}

function start(day = "2026-12-01"): Database {
  const db = makeFreshDb();
  sheet(db, day, []);
  for (const t of [...FILLER, X]) addFleet(db, t, "unknown", { verifiedAt: null });
  return db;
}

/** The progress workbook has the plane in the shop, which holds its listing back. */
function inShop(db: Database, held: boolean, day: string): void {
  db.query("DELETE FROM fleet_progress_tails WHERE tail = ?").run(X);
  if (!held) return;
  db.query(
    `INSERT INTO fleet_progress_tails (tail, airline, segment, type_code, state, fetched_at)
     VALUES (?, 'UA', 'mainline', '739', 'in_mod', ?)`
  ).run(X, noon(day));
}

const dateOf = (db: Database, tail = X) =>
  (
    db.query("SELECT DateFound AS d FROM starlink_planes WHERE TailNumber = ?").get(tail) as {
      d: string;
    } | null
  )?.d ?? null;
const allDates = (db: Database) =>
  db.query("SELECT TailNumber, DateFound FROM starlink_planes ORDER BY TailNumber").values();
const counts = (db: Database, tail = X) =>
  db
    .query(`SELECT 1 FROM starlink_planes sp WHERE TailNumber = ? AND ${equippedSql("sp")}`)
    .get(tail) !== null;

/** Listed on 10 January, in the shop until `until`. */
function listedThenCounted(until: string): Database {
  const db = start();
  inShop(db, true, "2027-01-10");
  sheet(db, "2027-01-10", [X]);
  sheet(db, "2027-01-12", [X]);
  expect(counts(db)).toBe(false);
  expect(dateOf(db)).toBe("2027-01-10");
  inShop(db, false, until);
  sheet(db, until, [X]);
  expect(counts(db)).toBe(true);
  return db;
}

describe("a plane that joins the count", () => {
  test("within three days of its listing keeps the listing's date", () => {
    const db = listedThenCounted("2027-01-13");
    expect(dateOf(db)).toBe("2027-01-10");
    db.close();
  });

  test("later than that is dated by the day it joined, and its page gives both days", async () => {
    const db = listedThenCounted("2027-01-14");
    expect(dateOf(db)).toBe("2027-01-14");
    sheet(db, "2027-01-20", [X]);
    expect(dateOf(db)).toBe("2027-01-14");
    const page = readableText((await bodyOf(createApp(db), `/fleet/${X}`, UA)).text);
    expect(page).toContain(
      "Jan 14, 2027, from the community fleet sheet; first listed Jan 10, 2027"
    );
    expect(page).toContain("The day it joined our list can be before or after the day its antenna");
    // The sheet's own listing is as old as it was.
    expect(page).toContain("has listed this aircraft with Starlink since January 10, 2027");
    // What a flight's record says of the plane: found on a list that day.
    expect(getListedSince(db, ["UA"], X)).toBe("2027-01-10");
    db.close();
  });

  test("in a new year is dated in it, so the year that closed stays as it was told", () => {
    const db = start();
    sheet(db, "2026-12-31", [X]);
    expect(counts(db)).toBe(false);
    sheet(db, "2027-01-02", [X]);
    expect(counts(db)).toBe(true);
    expect(dateOf(db)).toBe("2027-01-02");
    db.close();
  });
});

describe("a plane that counts, leaves and returns", () => {
  /** Counted under 10 January; its row is gone from the 20th, its listing from the 21st. */
  function gone(): Database {
    const db = start();
    sheet(db, "2027-01-10", [X]);
    sheet(db, "2027-01-11", [X]);
    sheet(db, "2027-01-20", []);
    sheet(db, "2027-01-21", []);
    expect(dateOf(db)).toBeNull();
    return db;
  }

  test("has its date back within three days, before it even counts again", () => {
    const db = gone();
    sheet(db, "2027-01-24", [X]);
    expect(counts(db)).toBe(false);
    expect(dateOf(db)).toBe("2027-01-10");
    sheet(db, "2027-01-25", [X]);
    expect(counts(db)).toBe(true);
    expect(dateOf(db)).toBe("2027-01-10");
    db.close();
  });

  test("is a new listing after that, dropped again in between or not", () => {
    const db = gone();
    sheet(db, "2027-01-25", [X]);
    expect(dateOf(db)).toBe("2027-01-25");
    sheet(db, "2027-01-26", [X]);
    expect(counts(db)).toBe(true);
    expect(dateOf(db)).toBe("2027-01-25");
    db.close();
  });

  test("keeps its date while the listing stands, however long it didn't count", () => {
    const db = start();
    sheet(db, "2027-01-10", [X]);
    sheet(db, "2027-01-11", [X]);
    const settle = (wifi: string | null) =>
      db.query("UPDATE starlink_planes SET verified_wifi = ? WHERE TailNumber = ?").run(wifi, X);
    settle("Viasat");
    settleCountedDates(db, noon("2027-01-12"));
    expect(counts(db)).toBe(false);
    settle("Starlink");
    settleCountedDates(db, noon("2027-02-20"));
    expect(counts(db)).toBe(true);
    expect(dateOf(db)).toBe("2027-01-10");
    db.close();
  });

  test("a date set by hand stands", () => {
    const db = start();
    sheet(db, "2027-01-10", [X]);
    sheet(db, "2027-01-11", [X]);
    db.query("UPDATE starlink_planes SET DateFound = '2027-01-05' WHERE TailNumber = ?").run(X);
    sheet(db, "2027-01-12", [X]);
    expect(dateOf(db)).toBe("2027-01-05");
    db.close();
  });
});

describe("the planes that counted before this record began", () => {
  test("starting it changes no date, and none is dated anew when it dips out and returns", () => {
    const db = start("2025-10-01");
    sheet(db, "2025-10-02", [X]);
    sheet(db, "2025-10-03", [X]);
    // As the record finds a database: planes with dates of any age, and no record.
    db.exec("DROP TABLE counted_planes; DELETE FROM meta WHERE key LIKE '%note_counted_planes'");
    db.query("UPDATE starlink_planes SET DateFound = NULL WHERE TailNumber = ?").run(FILLER[0]);
    db.query("UPDATE starlink_planes SET DateFound = 'unknown' WHERE TailNumber = ?").run(
      FILLER[1]
    );
    setSystemTime(new Date("2026-12-31T12:00:00Z"));
    const before = allDates(db);
    migrate(db);
    migrate(db);
    settleCountedDates(db);
    expect(allDates(db)).toEqual(before);

    sheet(db, "2027-01-20", []);
    sheet(db, "2027-01-21", []);
    expect(dateOf(db)).toBeNull();
    sheet(db, "2027-01-22", [X]);
    sheet(db, "2027-01-24", [X]);
    expect(counts(db)).toBe(true);
    expect(dateOf(db)).toBe("2025-10-02");
    db.close();
  });
});
