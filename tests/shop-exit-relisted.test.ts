/**
 * A shop exit ties to the listing that stands now, not only to the first one
 * the week noted. N17413 (737 MAX 9): the sheet listed it on 8 Dec, dropped
 * it on the 9th and listed it again at 01:30 UTC on 12 Dec; our flight data
 * saw its ferry UA3877 out of Melbourne, FL due at 14:45 that day. The
 * listing stamp stayed on 8 Dec, about 95 hours from the ferry, so the exit
 * never counted it (sql/equipped.ts, evidence 7).
 *
 * The real sheet read (updateDatabase) and the real exit keeper (noteShopExit)
 * write the rows; the count is asked of SQLite's own clock, so every time here
 * is dated from the real one. No test reaches the sheet, FR24 or united.com.
 */

import { afterAll, expect, setSystemTime, test } from "bun:test";
import { getRecentInstalls, updateDatabase } from "../src/database/database";
import { SHEET_LISTING_NOTED_SECS } from "../src/database/discovery-cadence";
import { noteShopExit } from "../src/database/shop-exit";
import {
  type ShopExitStamp,
  equippedSql,
  shopExitCounts,
  shopExitSql,
} from "../src/database/sql/equipped";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import type { FleetStats } from "../src/types";
import { makeFreshDb } from "./helpers";

const HOUR = 3600;
setSystemTime();
const NOW = unixNow();
const TAIL = "N17413";
const STATS: FleetStats = {
  express: { total: 100, starlink: 1, unverified: 0, percentage: 1 },
  mainline: { total: 100, starlink: 1, unverified: 0, percentage: 1 },
};

afterAll(() => setSystemTime());

const row = (TailNumber: string) => ({
  TailNumber,
  Aircraft: "Boeing 737 MAX 9",
  WiFi: "StrLnk",
  sheet_gid: "100",
  sheet_type: "B737",
  fleet: "mainline" as const,
  OperatedBy: "United Airlines",
});
const WITH = [row("N10000"), row(TAIL)];
const WITHOUT = [row("N10000")];

function setup() {
  const db = makeFreshDb();
  // Held as another provider when the sheet first lists it.
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
       fleet, operated_by, starlink_status, verified_wifi, verified_at, airline)
     VALUES (?, 'Boeing 737 MAX 9', 'test', 1, 1, 'mainline', 'United Airlines', 'negative', 'Viasat', ?, 'UA')`
  ).run(TAIL, NOW - 20 * DAY_SEC);
  const read = (at: number, sheet: typeof WITH) => {
    setSystemTime(new Date(at * 1000));
    expect(updateDatabase(db, 1000, sheet, STATS, "UA")).toBeNull();
  };
  return { db, read };
}

const stamp = (db: ReturnType<typeof makeFreshDb>) =>
  db
    .query(
      `SELECT airline, shop_exit_at, shop_exit_station, shop_exit_family, shop_exit_withdrawn_at,
              sheet_listed_at, sheet_relisted_at, sheet_bumped_at
       FROM united_fleet WHERE tail_number = ?`
    )
    .get(TAIL) as ShopExitStamp & { sheet_bumped_at: number | null };

const counted = (db: ReturnType<typeof makeFreshDb>, where: string) =>
  (
    db
      .query(`SELECT COUNT(*) AS n FROM starlink_planes WHERE TailNumber = ? AND ${where}`)
      .get(TAIL) as { n: number }
  ).n;

test("listed, dropped, listed again hours before the ferry: the exit counts it", () => {
  const { db, read } = setup();
  const first = NOW - 4 * DAY_SEC;
  const relisted = NOW - HOUR;
  read(first, WITH);
  read(first + 14 * HOUR, WITHOUT);
  read(relisted, WITH);
  setSystemTime();
  const ferry = NOW + 12 * HOUR;
  noteShopExit(
    db,
    TAIL,
    "UA",
    [
      {
        flight_number: "UA3877",
        departure_airport: "KMLB",
        arrival_airport: "KIAH",
        departure_time: ferry,
      },
    ],
    NOW - HOUR / 2
  );

  const s = stamp(db);
  // The first listing still holds the week: no second lag point or queue move.
  expect(s.sheet_listed_at).toBe(first);
  expect(s.sheet_bumped_at).toBe(first);
  expect(s.sheet_relisted_at).toBe(relisted);
  expect(s.shop_exit_at).toBe(ferry);
  expect(Math.abs(ferry - first)).toBeGreaterThan(72 * HOUR);

  expect(counted(db, shopExitSql("starlink_planes"))).toBe(1);
  expect(counted(db, equippedSql("starlink_planes"))).toBe(1);
  expect(shopExitCounts({ airline: "UA", sheet_gid: "100" }, s, NOW)).toBe(true);

  // The first listing's time alone, as before: too far from the ferry.
  db.query("UPDATE united_fleet SET sheet_relisted_at = NULL WHERE tail_number = ?").run(TAIL);
  expect(counted(db, equippedSql("starlink_planes"))).toBe(0);
  expect(
    shopExitCounts({ airline: "UA", sheet_gid: "100" }, { ...s, sheet_relisted_at: null }, NOW)
  ).toBe(false);
  db.close();
});

test("a listing past the week is a new one: it clears the relisting", () => {
  const { db, read } = setup();
  const first = NOW - 4 * DAY_SEC;
  read(first, WITH);
  read(first + HOUR, WITHOUT);
  read(first + 2 * HOUR, WITH);
  expect(stamp(db).sheet_relisted_at).toBe(first + 2 * HOUR);
  read(first + 3 * HOUR, WITHOUT);
  const fresh = first + SHEET_LISTING_NOTED_SECS + HOUR;
  read(fresh, WITH);
  setSystemTime();
  expect(stamp(db)).toMatchObject({ sheet_listed_at: fresh, sheet_relisted_at: null });
  db.close();
});

/**
 * The account the newly-equipped log, the feed and the tail page tell (when
 * the exit counted it, when our checks first read Starlink) stays on the
 * listing the exit tied to first: a relisting later that week dates only an
 * exit that ties to it alone.
 */
function timelineJet(db: ReturnType<typeof makeFreshDb>, tail: string, listedAt: number) {
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
       fleet, operated_by, starlink_status, verified_wifi, verified_at, sheet_listed_at, airline)
     VALUES (?, 'Boeing 737 MAX 9', 'test', 1, 1, 'mainline', 'United Airlines', 'negative', 'Thales', ?, ?, 'UA')`
  ).run(tail, listedAt - 20 * DAY_SEC, listedAt);
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet,
       verified_wifi, verified_at, airline)
     VALUES ('Boeing 737 MAX 9', 'StrLnk', '100', ?, ?, 'United Airlines', 'mainline', 'Thales', ?, 'UA')`
  ).run(new Date(listedAt * 1000).toISOString().slice(0, 10), tail, listedAt - 20 * DAY_SEC);
  read(db, tail, listedAt - 20 * DAY_SEC, false);
}

function read(db: ReturnType<typeof makeFreshDb>, tail: string, at: number, starlink: boolean) {
  db.query(
    `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider,
       tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, 1, 'UA')`
  ).run(tail, at, starlink ? 1 : 0, starlink ? "Starlink" : "Thales");
}

function exitAt(
  db: ReturnType<typeof makeFreshDb>,
  tail: string,
  departsAt: number,
  seenAt: number
) {
  noteShopExit(
    db,
    tail,
    "UA",
    [
      {
        flight_number: "UA3875",
        departure_airport: "KMLB",
        arrival_airport: "KIAH",
        departure_time: departsAt,
      },
    ],
    seenAt
  );
}

const relist = (db: ReturnType<typeof makeFreshDb>, tail: string, at: number) =>
  db.query("UPDATE united_fleet SET sheet_relisted_at = ? WHERE tail_number = ?").run(at, tail);

const account = (db: ReturnType<typeof makeFreshDb>, tail: string) => {
  const r = getRecentInstalls(db, ["UA"], 50).find((x) => x.TailNumber === tail);
  return { counted: r?.shop_exit_counted_at ?? null, confirmed: r?.shop_exit_confirmed_at ?? null };
};

test("an exit tied to the first listing keeps its dates through a relisting", () => {
  const db = makeFreshDb();
  const first = NOW - 4 * DAY_SEC;
  timelineJet(db, "N37701", first);
  exitAt(db, "N37701", first + 12 * HOUR, first + HOUR);
  read(db, "N37701", first + 48 * HOUR, true);
  const before = account(db, "N37701");
  expect(before).toEqual({ counted: first + HOUR, confirmed: first + 48 * HOUR });
  relist(db, "N37701", first + 72 * HOUR);
  expect(account(db, "N37701")).toEqual(before);

  // With no Starlink read yet, still counted from the first listing.
  timelineJet(db, "N37702", first);
  exitAt(db, "N37702", first + 12 * HOUR, first + HOUR);
  relist(db, "N37702", first + 72 * HOUR);
  expect(account(db, "N37702").counted).toBe(first + HOUR);
  db.close();
});

test("an exit tied to the relisting alone is dated from it", () => {
  const db = makeFreshDb();
  const first = NOW - 4 * DAY_SEC;
  const relisted = NOW - HOUR;
  timelineJet(db, "N37703", first);
  relist(db, "N37703", relisted);
  exitAt(db, "N37703", NOW + 12 * HOUR, NOW - 2 * HOUR);
  read(db, "N37703", NOW - 30 * 60, true);
  expect(account(db, "N37703")).toEqual({ counted: relisted, confirmed: NOW - 30 * 60 });
  db.close();
});
