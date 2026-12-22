/**
 * A closed fit line (SHOP_EXIT_LINES' closedAt): Wichita's 737-800s, closed
 * when N12221's count was taken back on 19 Dec 2026. An exit whose ferry left
 * after that counts nothing on the sheet's listing alone and waits for a
 * Starlink read of ours; the exits the line counted before keep their
 * account. The two cases are the planes as our pages showed them on 20 Dec:
 *
 * - N12221: ferry UA3873 IAB-ORD seen 14 Dec 11:28Z, due out 14:00Z; the
 *   sheet listed it at 18:48:06Z; every read since named Viasat. Counted on
 *   the exit, taken back on 19 Dec.
 * - N12238: settled Viasat since 13 Dec, 0 of 33 Starlink reads, the latest
 *   on 19 Dec; ferry UA3873 IAB-ORD due out 20 Dec 08:05Z; the sheet listed
 *   it that UTC day. The hours of the sighting and the listing are not on
 *   its page, so they are put a few hours before the ferry.
 *
 * Every clock is pinned, so the cases read the same on any day.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { firstReadDecision } from "../src/database/first-read";
import { shopExitLinesPhrase } from "../src/database/shop-exit";
import {
  OPEN_SHOP_EXIT_LINES,
  SHOP_EXIT_LINES,
  SHOP_EXIT_STANDS_SECS,
  lastingEquippedSql,
  shopExitCounts,
  shopExitEndedSql,
  shopExitLineCounts,
  shopExitSql,
  shopExitTimelineColumnsSql,
  tailEvidence,
} from "../src/database/sql/equipped";
import { DAY_SEC } from "../src/database/sql/windows";
import { makeFreshDb, stampShopExit } from "./helpers";

const HOUR = 3600;
const utc = (iso: string) => Date.parse(iso) / 1000;
const CLOSED_AT = SHOP_EXIT_LINES.find((l) => l.station === "IAB" && l.family === "B737-800")
  ?.closedAt as number;

interface Plane {
  tail: string;
  type: string;
  family: string;
  settledAt: number;
  listedAt: number;
  seenAt: number;
  departsAt: number;
  /** Clean united.com reads, has_starlink 0 or 1, at these times. */
  reads: Array<[at: number, starlink: 0 | 1]>;
}

const N12221: Plane = {
  tail: "N12221",
  type: "Boeing 737-824",
  family: "B737-800",
  settledAt: utc("2026-12-01T00:00:00Z"),
  listedAt: utc("2026-12-14T18:48:06Z"),
  seenAt: utc("2026-12-14T11:28:00Z"),
  departsAt: utc("2026-12-14T14:00:00Z"),
  reads: [
    [utc("2026-12-14T18:50:01Z"), 0],
    [utc("2026-12-17T02:00:00Z"), 0],
  ],
};

const N12238: Plane = {
  tail: "N12238",
  type: "Boeing 737-824",
  family: "B737-800",
  settledAt: utc("2026-12-13T00:00:00Z"),
  listedAt: utc("2026-12-20T04:00:00Z"),
  seenAt: utc("2026-12-20T02:00:00Z"),
  departsAt: utc("2026-12-20T08:05:00Z"),
  reads: [[utc("2026-12-19T03:00:00Z"), 0]],
};

/** On the roster, settled on Viasat, listed by the sheet, and its exit kept. */
function seed(db: Database, p: Plane): void {
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
       fleet, operated_by, starlink_status, verified_wifi, verified_at, airline)
     VALUES (?, ?, 'test', 1, 1, 'mainline', 'United Airlines', 'negative', 'Viasat', ?, 'UA')`
  ).run(p.tail, p.type, p.settledAt);
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet,
       verified_wifi, verified_at, airline)
     VALUES (?, 'Starlink', '100', ?, ?, 'United Airlines', 'mainline', 'Viasat', ?, 'UA')`
  ).run(p.type, new Date(p.listedAt * 1000).toISOString().slice(0, 10), p.tail, p.settledAt);
  stampShopExit(db, p.tail, {
    at: p.departsAt,
    station: "IAB",
    family: p.family,
    listedAt: p.listedAt,
    seenAt: p.seenAt,
    to: "ORD",
    flight: "UA3873",
  });
  for (const [at, starlink] of p.reads) {
    db.query(
      `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink,
         wifi_provider, tail_confirmed, airline)
       VALUES (?, 'united', ?, ?, ?, 1, 'UA')`
    ).run(p.tail, at, starlink, starlink ? "Starlink" : "Viasat");
  }
}

/** The tail is counted at `now`: the one definition, with its clock pinned. */
function countedAt(db: Database, tail: string, now: number): boolean {
  return (
    db
      .query(
        `SELECT 1 FROM starlink_planes sp WHERE sp.TailNumber = ?
           AND (${lastingEquippedSql("sp")} OR ${shopExitSql("sp", String(now))})`
      )
      .get(tail) != null
  );
}

const takenBackAt = (db: Database, tail: string, now: number) =>
  db
    .query(
      `SELECT 1 FROM starlink_planes sp WHERE sp.TailNumber = ? AND ${shopExitEndedSql("sp", String(now))}`
    )
    .get(tail) != null;

const stampOf = (db: Database, tail: string) =>
  db
    .query(
      `SELECT airline, shop_exit_at, shop_exit_station, shop_exit_family, sheet_listed_at
       FROM united_fleet WHERE tail_number = ?`
    )
    .get(tail) as {
    airline: string;
    shop_exit_at: number;
    shop_exit_station: string;
    shop_exit_family: string;
    sheet_listed_at: number;
  };

const SHEET = { airline: "UA", sheet_gid: "100" };

describe("Wichita's 737-800 line closed on 19 Dec 2026", () => {
  test("closed when N12221's count was taken back, five days after its ferry", () => {
    expect(CLOSED_AT).toBe(N12221.departsAt + SHOP_EXIT_STANDS_SECS);
    expect(OPEN_SHOP_EXIT_LINES.map((l) => `${l.station} ${l.family}`)).toEqual([
      "MLB B737-MAX9",
      "IAB B737-MAX8",
    ]);
    expect(shopExitLinesPhrase()).toBe(
      "Melbourne, FL for the 737 MAX 9, and Wichita, KS for the 737 MAX 8"
    );
  });

  test("N12238: the sheet's listing and its 20 Dec ferry no longer count it", () => {
    const db = makeFreshDb();
    seed(db, N12238);
    const now = utc("2026-12-20T14:00:00Z");
    expect(countedAt(db, "N12238", now)).toBe(false);
    expect(shopExitCounts(SHEET, stampOf(db, "N12238"), now)).toBe(false);
    expect(
      tailEvidence({
        listed: { verified_wifi: "Viasat" },
        fleet: { starlink_status: "negative" },
        shopExit: shopExitCounts(SHEET, stampOf(db, "N12238"), now),
      })
    ).toBe("settled_negative");
    // Never counted, so never "taken back", and no "counted on its exit" line.
    expect(takenBackAt(db, "N12238", now + 10 * DAY_SEC)).toBe(false);
    const timeline = db
      .query(
        `SELECT shop_exit_counted_at FROM (SELECT ${shopExitTimelineColumnsSql("sp", String(now))}
         FROM starlink_planes sp WHERE sp.TailNumber = 'N12238')`
      )
      .get() as { shop_exit_counted_at: number | null };
    expect(timeline.shop_exit_counted_at).toBeNull();
    db.close();
  });

  test("N12238 is what decides it: the same exit counts before the close, and on a MAX 8", () => {
    const db = makeFreshDb();
    seed(db, N12238);
    const now = utc("2026-12-20T14:00:00Z");
    // The ferry an hour before the close: the line's old rule.
    const early = CLOSED_AT - HOUR;
    db.query(
      "UPDATE united_fleet SET shop_exit_at = ?, shop_exit_seen_at = ?, sheet_listed_at = ? WHERE tail_number = 'N12238'"
    ).run(early, early - 6 * HOUR, early - 2 * HOUR);
    expect(countedAt(db, "N12238", early + HOUR)).toBe(true);
    expect(shopExitCounts(SHEET, stampOf(db, "N12238"), early + HOUR)).toBe(true);
    db.close();

    const max8 = makeFreshDb();
    seed(max8, { ...N12238, tail: "N17322", type: "Boeing 737 MAX 8", family: "B737-MAX8" });
    expect(countedAt(max8, "N17322", now)).toBe(true);
    expect(shopExitCounts(SHEET, stampOf(max8, "N17322"), now)).toBe(true);
    max8.close();
  });

  test("N12238 waits for a Starlink read, which the first-read rule counts", () => {
    const viasat = { has_starlink: 0, wifi_provider: "Viasat" };
    const reads = [{ has_starlink: 1, wifi_provider: "Starlink" }, ...Array(33).fill(viasat)];
    const decision = firstReadDecision(reads, true, null, () => ({ verdict: null }), HOUR);
    expect(decision?.rule).toBe("first_read");
  });

  test("N12221 keeps its account: counted on its exit, taken back on 19 Dec", () => {
    const db = makeFreshDb();
    seed(db, N12221);
    const counting = utc("2026-12-15T12:00:00Z");
    expect(countedAt(db, "N12221", counting)).toBe(true);
    expect(shopExitCounts(SHEET, stampOf(db, "N12221"), counting)).toBe(true);
    expect(takenBackAt(db, "N12221", counting)).toBe(false);
    const after = utc("2026-12-20T14:00:00Z");
    expect(countedAt(db, "N12221", after)).toBe(false);
    expect(takenBackAt(db, "N12221", after)).toBe(true);
    db.close();
  });

  test("a later Wichita 737-800 exit is never counted, so never taken back", () => {
    const db = makeFreshDb();
    const departsAt = CLOSED_AT + 2 * DAY_SEC;
    seed(db, {
      ...N12238,
      tail: "N12299",
      departsAt,
      seenAt: departsAt - 8 * HOUR,
      listedAt: departsAt - 2 * HOUR,
    });
    expect(countedAt(db, "N12299", departsAt + HOUR)).toBe(false);
    expect(takenBackAt(db, "N12299", departsAt + 6 * DAY_SEC)).toBe(false);
    db.close();
  });

  test("the JS twin and the SQL agree on each line, either side of the close", () => {
    const db = makeFreshDb();
    const lines = [
      ["IAB", "B737-800", "Boeing 737-824"],
      ["IAB", "B737-MAX8", "Boeing 737 MAX 8"],
      ["MLB", "B737-MAX9", "Boeing 737 MAX 9"],
    ] as const;
    let n = 0;
    for (const [station, family, type] of lines) {
      for (const departsAt of [CLOSED_AT - 1, CLOSED_AT, CLOSED_AT + DAY_SEC]) {
        const tail = `N9${String(n++).padStart(3, "0")}T`;
        seed(db, {
          ...N12238,
          tail,
          type,
          family,
          departsAt,
          seenAt: departsAt - 6 * HOUR,
          listedAt: departsAt - HOUR,
        });
        db.query("UPDATE united_fleet SET shop_exit_station = ? WHERE tail_number = ?").run(
          station,
          tail
        );
        const now = departsAt + HOUR;
        const js = shopExitCounts(SHEET, stampOf(db, tail), now);
        expect(countedAt(db, tail, now), `${tail} ${station} ${family} ${departsAt}`).toBe(js);
        expect(js).toBe(shopExitLineCounts(station, family, departsAt));
        expect(js).toBe(!(family === "B737-800" && departsAt >= CLOSED_AT));
      }
    }
    db.close();
  });
});
