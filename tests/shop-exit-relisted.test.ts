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
import { updateDatabase } from "../src/database/database";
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
