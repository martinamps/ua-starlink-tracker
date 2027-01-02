/**
 * The five days of a shop-exit count (sql/equipped.ts, evidence 7) are time in
 * which the sheet or united.com could have confirmed the jet: while neither can
 * be read the clock stands, and it goes on once either answers.
 *
 * Nothing here opens united.com, the sheet or any flight data: reads are
 * reported to source-health.ts as the jobs report them.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { getLikelyShopExits, migrate } from "../src/database/database";
import { reconcileFitLineListings } from "../src/database/fit-line-listing";
import { noteShopExit } from "../src/database/shop-exit";
import { SOURCES, recordSourceFailure, recordSourceSuccess } from "../src/database/source-health";
import {
  FIT_LINE_GID,
  SHOP_EXIT_CONFIRMED_BY,
  SHOP_EXIT_LISTING_SECS,
  SHOP_EXIT_LONGEST_SECS,
  SHOP_EXIT_STANDS_FROM_SQL,
  SHOP_EXIT_STANDS_SECS,
  SHOP_EXIT_UNREAD_SECS,
  type ShopExitStamp,
  shopExitCounts,
  shopExitEndSql,
  shopExitSql,
} from "../src/database/sql/equipped";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { makeFreshDb, openFileDb, readableText, req, stampShopExit } from "./helpers";

const HOUR = 3600;
// The pages read SQLite's clock, which a faked Bun clock doesn't move.
setSystemTime();
const NOW = unixNow();
const TAIL = "N37507";
type Source = (typeof SHOP_EXIT_CONFIRMED_BY)[number];
const isoDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);

const read = (db: Database, at: number, id: Source = "sheet_scrape") =>
  recordSourceSuccess(db, id, "UA", at * 1000);

/** A listed MAX 9 our checks last read with Viasat, seen leaving Melbourne at `at`. */
function leftMelbourne(db: Database, at: number, tail = TAIL, gid = "100"): void {
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
       fleet, operated_by, starlink_status, verified_wifi, verified_at, airline)
     VALUES (?, 'Boeing 737 MAX 9', 'test', 1, 1, 'mainline', 'United Airlines', 'negative', 'Viasat', ?, 'UA')`
  ).run(tail, at - 9 * DAY_SEC);
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet,
       verified_wifi, airline)
     VALUES ('Boeing 737 MAX 9', 'StrLnk', ?, ?, ?, 'United Airlines', 'mainline', ?, 'UA')`
  ).run(gid, isoDay(at), tail, gid === FIT_LINE_GID ? null : "Viasat");
  stampShopExit(db, tail, { at, station: "MLB", family: "B737-MAX9", listedAt: at - HOUR });
}

const counts = (db: Database, now: number, tail = TAIL) =>
  db
    .query(
      `SELECT 1 FROM starlink_planes sp WHERE sp.TailNumber = ? AND ${shopExitSql("sp", String(now))}`
    )
    .get(tail) != null;

const endsAt = (db: Database, now: number, tail = TAIL) =>
  (
    db
      .query(
        `SELECT ${shopExitEndSql("uf", String(now))} AS at FROM united_fleet uf WHERE tail_number = ?`
      )
      .get(tail) as { at: number }
  ).at;

/** The first hour from `from` on at which the jet no longer counts. */
function hourItEnds(db: Database, from: number): number {
  let t = from;
  while (counts(db, t)) t += HOUR;
  return t;
}

describe("the clock", () => {
  test("its sources are those that decide United's count, and a silence is theirs", () => {
    const deciding = Object.entries(SOURCES).filter(([, s]) => s.counts?.().includes("UA"));
    expect(deciding.map(([id]) => id).sort()).toEqual([...SHOP_EXIT_CONFIRMED_BY].sort());
    for (const [, s] of deciding) expect(s.quietAfterHours * HOUR).toBe(SHOP_EXIT_UNREAD_SECS);
  });

  test("while either source answers, a count ends five days after the ferry to the second", () => {
    for (const dead of SHOP_EXIT_CONFIRMED_BY) {
      const alive = SHOP_EXIT_CONFIRMED_BY.find((id) => id !== dead) as Source;
      const db = makeFreshDb();
      leftMelbourne(db, NOW);
      read(db, NOW - 8 * DAY_SEC, dead);
      const end = NOW + SHOP_EXIT_STANDS_SECS;
      for (let t = NOW; t <= end; t += HOUR) {
        recordSourceFailure(db, dead, "UA", "blocked", t * 1000);
        read(db, t, alive);
        expect(endsAt(db, t)).toBe(end);
      }
      expect([counts(db, end - 1), counts(db, end)]).toEqual([true, false]);
      db.close();
    }
  });

  test("with no read on record the clock runs, whatever `meta` holds", () => {
    const db = makeFreshDb();
    leftMelbourne(db, NOW);
    const ends = () => [
      counts(db, NOW + SHOP_EXIT_STANDS_SECS - 1),
      counts(db, NOW + SHOP_EXIT_STANDS_SECS),
    ];
    expect(ends()).toEqual([true, false]);
    recordSourceFailure(db, "sheet_scrape", "UA", "error", NOW * 1000);
    expect(ends()).toEqual([true, false]);
    const set = db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
    for (const junk of ["", "{", "null", "[]", '{"lastSuccessAt":null}']) {
      set.run("UA:source_health.sheet_scrape", junk);
      expect(ends(), junk).toEqual([true, false]);
    }
    db.close();
  });

  test("it stands while neither answers, and goes on with what was left", () => {
    const db = makeFreshDb();
    leftMelbourne(db, NOW);
    read(db, NOW + DAY_SEC);
    read(db, NOW - 8 * DAY_SEC, "united_site");
    // Silent for 12 days: the clock ran for 30 hours of them.
    const back = NOW + 13 * DAY_SEC;
    for (let t = NOW + DAY_SEC; t < back; t += HOUR) expect(counts(db, t)).toBe(true);
    read(db, back);
    const left = SHOP_EXIT_STANDS_SECS - DAY_SEC - SHOP_EXIT_UNREAD_SECS;
    expect(endsAt(db, back)).toBe(back + left);
    // The other source's answer a minute later credits nothing twice.
    read(db, back + 60, "united_site");
    for (let t = back; t < back + left; t += HOUR) read(db, t);
    expect([counts(db, back + left - 1), counts(db, back + left)]).toEqual([true, false]);
    db.close();
  });

  test("a second silence adds to the first", () => {
    const db = makeFreshDb();
    leftMelbourne(db, NOW);
    for (const day of [0, 3, 6]) read(db, NOW + day * DAY_SEC);
    const stood = 2 * (3 * DAY_SEC - SHOP_EXIT_UNREAD_SECS);
    expect(endsAt(db, NOW + 6 * DAY_SEC)).toBe(NOW + SHOP_EXIT_STANDS_SECS + stood);
    db.close();
  });

  test("a failed read moves nothing, nor do five hours of them", () => {
    const db = makeFreshDb();
    leftMelbourne(db, NOW);
    for (let t = NOW; t <= NOW + SHOP_EXIT_STANDS_SECS; t += 6 * HOUR) {
      read(db, t);
      for (let h = 1; h < 6; h++) {
        recordSourceFailure(db, "sheet_scrape", "UA", "timeout", (t + h * HOUR) * 1000);
        expect(endsAt(db, t + h * HOUR)).toBe(NOW + SHOP_EXIT_STANDS_SECS);
      }
    }
    db.close();
  });

  test("a restart moves nothing, in a silence or out of one", () => {
    const path = join(tmpdir(), `silence-${process.pid}-${NOW}.sqlite`);
    try {
      let db = openFileDb(path);
      const restart = () => {
        db.close();
        db = openFileDb(path);
        migrate(db);
      };
      leftMelbourne(db, NOW);
      read(db, NOW);
      restart();
      expect(endsAt(db, NOW + HOUR)).toBe(NOW + SHOP_EXIT_STANDS_SECS);
      const silent = NOW + 9 * DAY_SEC;
      const before = endsAt(db, silent);
      restart();
      expect(endsAt(db, silent)).toBe(before);
      read(db, silent);
      const after = endsAt(db, silent);
      expect(after).toBe(NOW + SHOP_EXIT_STANDS_SECS + 9 * DAY_SEC - SHOP_EXIT_UNREAD_SECS);
      restart();
      expect(endsAt(db, silent)).toBe(after);
      db.close();
    } finally {
      for (const f of ["", "-wal", "-shm"]) rmSync(path + f, { force: true });
    }
  });

  test("however long the silence, a count ends 30 days after the ferry", () => {
    const db = makeFreshDb();
    leftMelbourne(db, NOW);
    read(db, NOW);
    expect(hourItEnds(db, NOW)).toBe(NOW + SHOP_EXIT_LONGEST_SECS);
    read(db, NOW + 29 * DAY_SEC);
    expect(hourItEnds(db, NOW + 29 * DAY_SEC)).toBe(NOW + SHOP_EXIT_LONGEST_SECS);
    read(db, NOW + 40 * DAY_SEC);
    expect(counts(db, NOW + 40 * DAY_SEC)).toBe(false);
    db.close();
  });

  test("a count that was over before the silence never comes back in it", () => {
    const db = makeFreshDb();
    leftMelbourne(db, NOW);
    const over = NOW + SHOP_EXIT_STANDS_SECS;
    read(db, over - HOUR);
    for (let t = over; t < over + 9 * DAY_SEC; t += HOUR) expect(counts(db, t)).toBe(false);
    read(db, over + 9 * DAY_SEC);
    expect(endsAt(db, over + 9 * DAY_SEC)).toBe(over);
    db.close();
  });

  test("a jet that leaves in the silence has its whole five days once it ends", () => {
    const db = makeFreshDb();
    read(db, NOW - 9 * DAY_SEC);
    leftMelbourne(db, NOW);
    expect(counts(db, NOW + 8 * DAY_SEC)).toBe(true);
    read(db, NOW + 8 * DAY_SEC);
    expect(endsAt(db, NOW + 8 * DAY_SEC)).toBe(NOW + 8 * DAY_SEC + SHOP_EXIT_STANDS_SECS);
    db.close();
  });

  test("a new visit, or a ferry put back to a later hour, takes no old silence along", () => {
    const ferry = (departsAt: number) => [
      {
        flight_number: "UA3875",
        departure_airport: "KMLB",
        arrival_airport: "KIAH",
        departure_time: departsAt,
      },
    ];
    const db = makeFreshDb();
    read(db, NOW - 9 * DAY_SEC);
    leftMelbourne(db, NOW);
    const back = NOW + DAY_SEC;
    read(db, back);
    expect(endsAt(db, back)).toBe(NOW + SHOP_EXIT_STANDS_SECS + DAY_SEC);
    // The same ferry seen again keeps it; put back past the silence, or another visit, drops it.
    noteShopExit(db, TAIL, "UA", ferry(NOW), back);
    expect(endsAt(db, back)).toBe(NOW + SHOP_EXIT_STANDS_SECS + DAY_SEC);
    noteShopExit(db, TAIL, "UA", ferry(back + HOUR), back);
    expect(endsAt(db, back)).toBe(back + HOUR + SHOP_EXIT_STANDS_SECS);
    const next = NOW + 40 * DAY_SEC;
    read(db, next);
    noteShopExit(db, TAIL, "UA", ferry(next), next);
    expect(endsAt(db, next)).toBe(next + SHOP_EXIT_STANDS_SECS);
    db.close();
  });

  test("a ferry that left later than stored keeps only the silence after it left", () => {
    const db = makeFreshDb();
    read(db, NOW - 9 * DAY_SEC);
    leftMelbourne(db, NOW);
    const back = NOW + 12 * HOUR;
    read(db, back);
    for (const late of [5, 20]) {
      const left = NOW + late * HOUR;
      noteShopExit(
        db,
        TAIL,
        "UA",
        [
          {
            flight_number: "UA3875",
            departure_airport: "KMLB",
            arrival_airport: "KIAH",
            departure_time: left,
          },
        ],
        NOW + 21 * HOUR
      );
      expect(endsAt(db, back)).toBe(Math.max(left, back) + SHOP_EXIT_STANDS_SECS);
    }
    db.close();
  });

  test("a read whose silence can't be kept is not recorded, so the next one keeps it", () => {
    const db = makeFreshDb();
    read(db, NOW);
    leftMelbourne(db, NOW);
    const back = NOW + 9 * DAY_SEC;
    db.run(
      "CREATE TRIGGER stuck BEFORE UPDATE ON united_fleet BEGIN SELECT RAISE(ABORT, 'stuck'); END"
    );
    read(db, back);
    expect(counts(db, back)).toBe(true);
    db.run("DROP TRIGGER stuck");
    read(db, back + HOUR);
    expect(endsAt(db, back + HOUR)).toBe(
      back + HOUR + SHOP_EXIT_STANDS_SECS - SHOP_EXIT_UNREAD_SECS
    );
    db.close();
  });

  test("the JS twin agrees with the SQL on every mix of ferry, silence and hour", () => {
    const db = makeFreshDb();
    leftMelbourne(db, NOW);
    const listing = { airline: "UA", sheet_gid: "100" };
    const standsFrom = () =>
      (db.query(`SELECT ${SHOP_EXIT_STANDS_FROM_SQL} AS at`).get() as { at: number | null }).at;
    const row = () =>
      db.query("SELECT * FROM united_fleet WHERE tail_number = ?").get(TAIL) as ShopExitStamp;
    const seen = new Set<string>();
    const agree = () => {
      for (let t = NOW - DAY_SEC; t < NOW + 33 * DAY_SEC; t += 7 * HOUR) {
        const sql = counts(db, t);
        expect(shopExitCounts(listing, row(), t, null, standsFrom()), String(t)).toBe(sql);
        seen.add(`${standsFrom() === null} ${sql} ${t > NOW + SHOP_EXIT_STANDS_SECS}`);
      }
    };
    agree();
    for (const at of [-9, -1, 2, 4, 9, 11, 26]) {
      read(db, NOW + at * DAY_SEC, at % 2 ? "sheet_scrape" : "united_site");
      agree();
    }
    // Counted and not, inside the five days and past them, with a silence and with none.
    expect([...seen].sort()).toEqual([
      "false false true",
      "false true false",
      "false true true",
      "true false true",
      "true true false",
    ]);
    db.close();
  });
});

describe("what goes by the same clock", () => {
  test("our own fit-line listing is not taken away in a silence, and is after it", () => {
    const db = makeFreshDb();
    const at = NOW - 8 * DAY_SEC;
    leftMelbourne(db, at, TAIL, FIT_LINE_GID);
    db.query(
      `INSERT INTO sheet_mod_notes (airline, tail_number, station, started, due_back, holds_until, unsure,
         induction, read_at) VALUES ('UA', ?, 'MLB', ?, NULL, ?, 0, 0, ?)`
    ).run(TAIL, isoDay(at - 4 * DAY_SEC), isoDay(at + 9 * DAY_SEC), at);
    read(db, at);
    expect(reconcileFitLineListings(db, NOW).withdrawn).toEqual([]);
    expect(counts(db, NOW)).toBe(true);
    read(db, NOW);
    const end = endsAt(db, NOW);
    expect(end).toBeGreaterThan(NOW + 4 * DAY_SEC);
    for (let t = NOW; t <= end; t += HOUR) read(db, t);
    expect(reconcileFitLineListings(db, end).withdrawn).toEqual([TAIL]);
    db.close();
  });

  test("a listing made in the silence, and noted after it, still goes with the ferry", () => {
    const db = makeFreshDb();
    const at = NOW - 9 * DAY_SEC;
    leftMelbourne(db, at);
    read(db, at);
    read(db, NOW);
    const listedAt = (t: number) => db.query("UPDATE united_fleet SET sheet_listed_at = ?").run(t);
    const row = () =>
      db.query("SELECT * FROM united_fleet WHERE tail_number = ?").get(TAIL) as ShopExitStamp;
    const stood = row().shop_exit_stood_secs as number;
    expect(stood).toBe(9 * DAY_SEC - SHOP_EXIT_UNREAD_SECS);
    const last = at + SHOP_EXIT_LISTING_SECS + stood;
    for (const [t, tied] of [
      [at - SHOP_EXIT_LISTING_SECS - 1, false],
      [at - SHOP_EXIT_LISTING_SECS, true],
      [NOW, true],
      [last, true],
      [last + 1, false],
    ] as const) {
      listedAt(t);
      expect(counts(db, NOW), String(t - at)).toBe(tied);
      expect(shopExitCounts({ airline: "UA", sheet_gid: "100" }, row(), NOW)).toBe(tied);
    }
    db.close();
  });

  test("an unlisted jet stays on the likely list, with the latest day it can", () => {
    const db = makeFreshDb();
    const at = NOW - 8 * DAY_SEC;
    leftMelbourne(db, at);
    db.exec("DELETE FROM starlink_planes; UPDATE united_fleet SET sheet_listed_at = NULL");
    expect(getLikelyShopExits(db, "UA", NOW)).toEqual([]);
    read(db, at);
    expect(getLikelyShopExits(db, "UA", NOW)).toMatchObject([
      {
        tail: TAIL,
        shop_exit_ends_at: at + SHOP_EXIT_LONGEST_SECS,
        shop_exit_unread_since: at,
      },
    ]);
    db.close();
  });
});

describe("what a visitor is told", () => {
  beforeAll(() => setAssignmentFetcher(async () => []));
  afterAll(() => setAssignmentFetcher(null));

  // 20:00 UTC tomorrow is the same day in San Francisco, at whatever hour this runs.
  const UA100_DEPARTS = (Math.floor(NOW / DAY_SEC) + 1) * DAY_SEC + 20 * HOUR;
  const UA100 = `/api/check-flight?flight_number=UA100&date=${isoDay(UA100_DEPARTS)}`;

  /** A jet out of Melbourne eight days ago, with UA100 on it tomorrow. */
  function flying(): { db: Database; at: number; get: (path: string) => Promise<string> } {
    const db = makeFreshDb();
    const at = NOW - 8 * DAY_SEC;
    leftMelbourne(db, at);
    const departs = UA100_DEPARTS;
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport,
         departure_time, arrival_time, last_updated, airline)
       VALUES (?, 'UA100', 'KSFO', 'KEWR', ?, ?, ?, 'UA')`
    ).run(TAIL, departs, departs + 5 * HOUR, NOW);
    const get = async (path: string) =>
      readableText(
        await (await createApp(db).dispatch(req(path, SITES.united.canonicalHost))).text()
      );
    return { db, at, get };
  }

  test("in a silence the flight keeps its yes, and its note says the days stand still", async () => {
    const { db, at, get } = flying();
    read(db, at + DAY_SEC);
    const answer = JSON.parse(await get(UA100));
    expect(answer.hasStarlink).toBe(true);
    expect(answer.confidence).not.toBe("verified");
    expect(answer.shop_exit.counted_until).toBe(at + SHOP_EXIT_LONGEST_SECS);
    const held =
      /Neither the sheet nor united\.com could be read since \d{4}-\d\d-\d\d, so the five days this count has from that flight stand still until one of them can, to \d{4}-\d\d-\d\d at the latest\./;
    expect(answer.shop_exit.note).toMatch(held);
    const page = await get(`/fleet/${TAIL}`);
    expect(page).toContain("probably has Starlink.");
    expect(page).toMatch(held);
    db.close();
  });

  test("once one answers, the note gives the day, and leaves the silence out of the five", async () => {
    const { db, at, get } = flying();
    read(db, at + DAY_SEC);
    read(db, NOW - HOUR);
    const { shop_exit } = JSON.parse(await get(UA100));
    expect(shop_exit.counted_until).toBe(endsAt(db, NOW));
    expect(shop_exit.note).toContain(
      "five days after that flight, not counting the time when neither the sheet nor united.com could be read, the count is taken back"
    );
    expect(shop_exit.note).not.toContain("stand still");
    db.close();
  });

  test("with a source answering all along, the same flight is a no after five days", async () => {
    const { db, get } = flying();
    for (let t = NOW - 8 * DAY_SEC; t <= NOW; t += HOUR) read(db, t);
    expect(JSON.parse(await get(UA100)).hasStarlink).toBe(false);
    expect(await get(`/fleet/${TAIL}`)).toContain(
      ", five days after that flight, so the count was taken back"
    );
    db.close();
  });

  test("a count the longest silence ended is taken back 30 days after the ferry", async () => {
    const { db, get } = flying();
    const at = NOW - 31 * DAY_SEC;
    stampShopExit(db, TAIL, { at, station: "MLB", family: "B737-MAX9", listedAt: at - HOUR });
    read(db, at);
    expect(JSON.parse(await get(UA100)).hasStarlink).toBe(false);
    expect(await get(`/fleet/${TAIL}`)).toMatch(
      /had not read Starlink on it by \d{4}-\d\d-\d\d, 30 days after that flight, so the count was taken back/
    );
    db.close();
  });
});
