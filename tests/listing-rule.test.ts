/**
 * When a plane counts because the community sheet lists it
 * (src/database/listing-rule.ts), told through the sheet's own hourly read:
 * updateDatabase and the reconcile after it, on a clock the test moves. Where a
 * case writes no read, united.com is silent.
 */

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { resolveTailVerdict } from "../src/api/flight-verdict";
import { tailStarlinkFlag } from "../src/database/assignment-log";
import {
  getListedNotCounted,
  heldSheetChanges,
  migrate,
  reconcileConsensus,
  updateDatabase,
} from "../src/database/database";
import {
  LISTING_WAIT_SECS,
  SHEET_CHANGES_REVIEWED_THROUGH,
  SHEET_DAILY_LIMIT,
  holdDrops,
  listingHold,
  overDailyLimit,
} from "../src/database/listing-rule";
import { createReaderFactory } from "../src/database/reader";
import { recordSourceSuccess } from "../src/database/source-health";
import { equippedSql } from "../src/database/sql/equipped";
import { createApp } from "../src/server/app";
import type { FleetStats } from "../src/types";
import { addFleet, makeFreshDb, req, utc } from "./helpers";

const HOUR = 3600;
const DAY = 24 * HOUR;
/** The first hourly read of each case, well after the last reviewed change. */
const T0 = utc("2027-01-10T00:00:00Z");
const FILLER = Array.from({ length: 60 }, (_, i) => `N${20000 + i}`);

afterEach(() => {
  setSystemTime();
});

const STATS = {
  express: { total: 0, starlink: 0, unverified: 0, percentage: 0 },
  mainline: { total: 100, starlink: 0, unverified: 0, percentage: 0 },
} as unknown as FleetStats;

/** The hourly read at `at`: the sheet lists the filler and `tails`, those in
 * `tab2` on a second tab, which `unread` says this read couldn't open. The rows
 * of `other` are there, and name another system. */
function sheet(
  db: Database,
  at: number,
  tails: readonly string[],
  filler = FILLER,
  o: {
    tab2?: readonly string[];
    unread?: boolean;
    other?: readonly string[];
    takenBack?: string[];
  } = {}
): string | null {
  setSystemTime(new Date(at * 1000));
  const all = [...filler, ...tails].filter((t) => !(o.unread && o.tab2?.includes(t)));
  const refusal = updateDatabase(
    db,
    100,
    all.map((TailNumber) => ({
      TailNumber,
      Aircraft: "Boeing 737-900",
      WiFi: "StrLnk",
      sheet_gid: o.tab2?.includes(TailNumber) ? "200" : "100",
      sheet_type: "739",
      fleet: "mainline",
      OperatedBy: "United Airlines",
    })) as never,
    STATS,
    "UA",
    undefined,
    o.takenBack,
    {
      tabs: o.unread ? [{ gid: "200", fleet: "mainline" }] : [],
      readTails: new Set([...all, ...(o.other ?? [])]),
    }
  );
  reconcileConsensus(db, at);
  return refusal;
}

function read(db: Database, tail: string, at: number, wifi: "Starlink" | "Viasat" | "None") {
  db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number,
        error, tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, 'Boeing 737-900', 'UA99', NULL, 1, 'UA')`
  ).run(tail, at, wifi === "Starlink" ? 1 : 0, wifi);
}

function mark(db: Database, tail: string, state: string, at: number) {
  db.query(
    `INSERT INTO fleet_progress_tails (tail, airline, segment, type_code, state, fetched_at)
     VALUES (?, 'UA', 'mainline', '739', ?, ?)`
  ).run(tail, state, at);
}

/** What the count says and what a live look-up of its flight says: one answer. */
function counts(db: Database, tail: string): boolean {
  const counted =
    db
      .query(
        `SELECT 1 FROM starlink_planes sp WHERE TailNumber = ? AND airline = 'UA' AND ${equippedSql("sp")}`
      )
      .get(tail) !== null;
  const lookedUp = resolveTailVerdict(createReaderFactory(db)("UA"), tail);
  expect(lookedUp.hasStarlink === true, `${tail}: look-up ${JSON.stringify(lookedUp)}`).toBe(
    counted
  );
  expect(tailStarlinkFlag(db, tail, "UA") === 1).toBe(counted);
  return counted;
}

const reason = (db: Database, tail: string) =>
  getListedNotCounted(db, "UA").find((r) => r.TailNumber === tail)?.reason ?? null;

const X = "N37295";

/** The filler has been listed for weeks and one read was already made. */
function start(fleet: { status?: string; wifi?: string } = {}): Database {
  const db = makeFreshDb();
  sheet(db, T0 - 30 * DAY, []);
  for (const t of FILLER) addFleet(db, t, "unknown", { verifiedAt: null });
  addFleet(db, X, fleet.status ?? "unknown", { verifiedWifi: fleet.wifi, verifiedAt: null });
  return db;
}

describe("a plane the sheet lists", () => {
  test("counts from its second day on, as long as the sheet lists it", () => {
    const db = start();
    sheet(db, T0, [X]);
    expect(counts(db, X)).toBe(false);
    expect(reason(db, X)).toBe("new_listing");
    sheet(db, T0 + 23 * HOUR, [X]);
    expect(counts(db, X)).toBe(false);
    sheet(db, T0 + 24 * HOUR, [X]);
    expect(counts(db, X)).toBe(true);
    for (const d of [7, 40, 120]) {
      sheet(db, T0 + d * DAY, [X]);
      expect(counts(db, X), `day ${d}`).toBe(true);
    }
    sheet(db, T0 + 121 * DAY, []);
    sheet(db, T0 + 122 * DAY, []);
    expect(counts(db, X)).toBe(false);
    db.close();
  });

  test("is told as listed, never as verified, with the listing's day", () => {
    const db = start();
    sheet(db, T0, [X]);
    sheet(db, T0 + 2 * DAY, [X]);
    const v = resolveTailVerdict(createReaderFactory(db)("UA"), X);
    expect(v).toMatchObject({ hasStarlink: true, confidence: "spreadsheet", listed_since: T0 });
    db.close();
  });

  test("counts whatever united.com read before the listing", () => {
    for (const reads of [
      ["Viasat", "Viasat", "Viasat"],
      ["Starlink", "Viasat", "Viasat"],
      ["Viasat", "Viasat", "Starlink"],
      ["Viasat", "Starlink", "Starlink"],
      ["None", "None", "None"],
    ] as const) {
      const db = start({ status: "negative", wifi: "Viasat" });
      reads.forEach((w, i) => read(db, X, T0 - (9 - 2 * i) * DAY, w));
      sheet(db, T0 - HOUR, []);
      expect(counts(db, X)).toBe(false);
      sheet(db, T0, [X]);
      for (const d of [1, 3, 5, 12, 31, 60]) {
        sheet(db, T0 + d * DAY, [X]);
        expect(counts(db, X), `${reads.join(" ")}, day ${d}`).toBe(true);
      }
      db.close();
    }
  });

  test("keeps its count after our first Starlink read, however old that read grows", () => {
    const db = start({ status: "negative", wifi: "Viasat" });
    for (const d of [8, 6, 4]) read(db, X, T0 - d * DAY, "Viasat");
    sheet(db, T0, [X]);
    sheet(db, T0 + 2 * DAY, [X]);
    expect(counts(db, X)).toBe(true);
    read(db, X, T0 + 3 * DAY, "Starlink");
    for (const d of [3, 7, 12, 20, 31, 60]) {
      setSystemTime(new Date((T0 + d * DAY + HOUR) * 1000));
      recordSourceSuccess(db, "sheet_scrape", "UA");
      sheet(db, T0 + d * DAY + HOUR, [X]);
      expect(counts(db, X), `day ${d}`).toBe(true);
    }
    // Nor does an import that has gone stale take it off.
    setSystemTime(new Date((T0 + 62 * DAY) * 1000));
    reconcileConsensus(db);
    expect(counts(db, X)).toBe(true);
    // A read of another system does.
    read(db, X, T0 + 62 * DAY, "Viasat");
    read(db, X, T0 + 62 * DAY + HOUR, "Viasat");
    sheet(db, T0 + 62 * DAY + 2 * HOUR, [X]);
    expect(counts(db, X)).toBe(false);
    db.close();
  });

  test("waits while the progress workbook has it in the shop or awaiting verification", () => {
    for (const state of ["in_mod", "verification_needed"]) {
      const db = start();
      mark(db, X, state, T0);
      sheet(db, T0, [X]);
      sheet(db, T0 + 2 * DAY, [X]);
      expect(counts(db, X)).toBe(false);
      expect(reason(db, X)).toBe("workbook_mark");
      // The mark goes, or the workbook has not been readable for two weeks.
      sheet(db, T0 + 15 * DAY, [X]);
      expect(counts(db, X)).toBe(true);
      db.close();
    }
  });

  test("goes with the listing, and the reads it had set aside speak again", () => {
    const db = start({ status: "negative", wifi: "Viasat" });
    for (const d of [8, 6, 4]) read(db, X, T0 - d * DAY, "Viasat");
    sheet(db, T0, [X]);
    sheet(db, T0 + 2 * DAY, [X]);
    expect(counts(db, X)).toBe(true);
    sheet(db, T0 + 3 * DAY, []);
    sheet(db, T0 + 4 * DAY, []);
    expect(counts(db, X)).toBe(false);
    const row = db
      .query(
        "SELECT starlink_status AS s, verified_wifi AS w FROM united_fleet WHERE tail_number = ?"
      )
      .get(X);
    expect(row).toEqual({ s: "negative", w: "Viasat" });
    // Listed again later: the day starts over.
    sheet(db, T0 + 5 * DAY, [X]);
    expect(counts(db, X)).toBe(false);
    sheet(db, T0 + 6 * DAY, [X]);
    expect(counts(db, X)).toBe(true);
    db.close();
  });

  test("stays without the listing where united.com's last answers were Starlink", () => {
    const db = start();
    for (const d of [8, 6, 4]) read(db, X, T0 - d * DAY, "Starlink");
    sheet(db, T0, [X]);
    expect(counts(db, X)).toBe(true);
    sheet(db, T0 + 3 * DAY, []);
    expect(counts(db, X)).toBe(true);
    sheet(db, T0 + 60 * DAY, []);
    expect(counts(db, X)).toBe(true);
    db.close();
  });
});

describe("a read of united.com after the listing", () => {
  test("that shows another system holds the plane back, one that shows Starlink counts it", () => {
    const db = start();
    sheet(db, T0, [X]);
    sheet(db, T0 + DAY, [X]);
    expect(counts(db, X)).toBe(true);
    read(db, X, T0 + 30 * HOUR, "Viasat");
    sheet(db, T0 + 31 * HOUR, [X]);
    expect(counts(db, X)).toBe(false);
    expect(reason(db, X)).toBe("other_provider");
    for (const h of [40, 50, 60]) read(db, X, T0 + h * HOUR, "Starlink");
    sheet(db, T0 + 61 * HOUR, [X]);
    expect(counts(db, X)).toBe(true);
    expect(resolveTailVerdict(createReaderFactory(db)("UA"), X).confidence).toBe("verified");
    db.close();
  });

  test("stays the answer while united.com is silent", () => {
    const db = start();
    sheet(db, T0, [X]);
    read(db, X, T0 + 30 * HOUR, "Viasat");
    for (const d of [2, 10, 45, 100]) {
      sheet(db, T0 + d * DAY, [X]);
      expect(counts(db, X), `day ${d}`).toBe(false);
    }
    db.close();
  });
});

describe("a plane's row is missing", () => {
  /** X has counted since T0, listed five days before it. */
  function counted(): Database {
    const db = start();
    for (const d of [5, 3, 0]) sheet(db, T0 - d * DAY, [X]);
    expect(counts(db, X)).toBe(true);
    return db;
  }
  const PAGES = [
    "/",
    "/fleet",
    `/fleet/${X}`,
    "/newly-equipped",
    "/feed.xml",
    "/data/starlink-tails.csv",
    "/api/fleet-summary",
  ];
  const pages = (db: Database) => {
    const app = createApp(db);
    return Promise.all(
      PAGES.map(async (p) => {
        const res = await app.dispatch(req(p, SITES.united.canonicalHost));
        expect(res.status, p).toBe(200);
        return res.text();
      })
    );
  };
  const stored = (db: Database) => [
    db.query("SELECT * FROM starlink_planes WHERE TailNumber = ?").all(X).map(withoutId),
    db.query("SELECT * FROM united_fleet WHERE tail_number = ?").all(X),
  ];
  const withoutId = (row: unknown) => ({ ...(row as object), id: null });

  test("for less than a day: nothing a reader sees, then or later, tells it from one that was there", async () => {
    for (const hours of [1, 23]) {
      const slipped = counted();
      const steady = counted();
      const takenBack: string[] = [];
      for (let h = 1; h <= 50; h++) {
        sheet(slipped, T0 + h * HOUR, h <= hours ? [] : [X], FILLER, { takenBack });
        sheet(steady, T0 + h * HOUR, [X]);
        expect(counts(slipped, X), `hour ${h}`).toBe(true);
        if (![1, 23, 24, 50].includes(h)) continue;
        const [is, was] = [await pages(slipped), await pages(steady)];
        for (const [i, p] of PAGES.entries())
          expect(is[i] === was[i], `${p}, hour ${h}`).toBe(true);
      }
      expect(takenBack).toEqual([]);
      expect(stored(slipped)).toEqual(stored(steady));
      slipped.close();
      steady.close();
    }
  });

  test("for a day: it goes, and a row that was back in between starts the day again", () => {
    const db = counted();
    const takenBack: string[] = [];
    sheet(db, T0 + HOUR, [], FILLER, { takenBack });
    sheet(db, T0 + 20 * HOUR, [X], FILLER, { takenBack });
    for (const h of [21, 30, 44]) {
      sheet(db, T0 + h * HOUR, [], FILLER, { takenBack });
      expect(counts(db, X), `hour ${h}`).toBe(true);
    }
    expect(takenBack).toEqual([]);
    sheet(db, T0 + 45 * HOUR, [], FILLER, { takenBack });
    expect(counts(db, X)).toBe(false);
    expect(takenBack).toEqual([X]);
    db.close();
  });

  test("a row that is there and names another system takes the plane out at once", () => {
    for (const missedFirst of [false, true]) {
      const db = counted();
      if (missedFirst) sheet(db, T0 + HOUR, []);
      sheet(db, T0 + 2 * HOUR, [], FILLER, { other: [X] });
      expect(counts(db, X)).toBe(false);
      db.close();
    }
  });

  test("on the listing's first day the plane goes with its row, and the day starts over", () => {
    const db = start();
    sheet(db, T0, [X]);
    sheet(db, T0 + 20 * HOUR, []);
    sheet(db, T0 + 21 * HOUR, [X]);
    sheet(db, T0 + 44 * HOUR, [X]);
    expect(counts(db, X)).toBe(false);
    sheet(db, T0 + 45 * HOUR, [X]);
    expect(counts(db, X)).toBe(true);
    db.close();
  });

  test("a listing held back keeps its hold, and what holds it still speaks to it after", () => {
    const db = start();
    sheet(db, T0 - 5 * DAY, [X]);
    read(db, X, T0 - 3 * DAY, "Viasat");
    sheet(db, T0, [X]);
    expect(reason(db, X)).toBe("other_provider");
    const takenBack: string[] = [];
    sheet(db, T0 + HOUR, [], FILLER, { takenBack });
    expect(reason(db, X)).toBe("other_provider");
    for (const h of [2, 26, 27, 240]) {
      sheet(db, T0 + h * HOUR, [X], FILLER, { takenBack });
      expect(counts(db, X), `hour ${h}`).toBe(false);
    }
    expect(takenBack).toEqual([]);
    // Gone for a day it goes, and uses up none of the day's limit.
    for (const h of [250, 274]) sheet(db, T0 + h * HOUR, [], FILLER, { takenBack });
    expect(takenBack).toEqual([X]);
    sheet(db, T0 + 275 * HOUR, [], FILLER.slice(SHEET_DAILY_LIMIT));
    expect(heldSheetChanges(db, "UA").dropped).toEqual([]);
    db.close();
  });

  test("more than fifteen held listings gone for a day go, and wait for nobody", () => {
    const db = start();
    const slip = Array.from({ length: SHEET_DAILY_LIMIT + 5 }, (_, i) => `N${70000 + i}`);
    for (const d of [0, 2]) sheet(db, T0 + d * DAY, slip);
    const takenBack: string[] = [];
    for (const h of [49, 60, 73]) {
      expect(takenBack).toEqual([]);
      sheet(db, T0 + h * HOUR, [], FILLER, { takenBack });
      expect(heldSheetChanges(db, "UA").dropped).toEqual([]);
      expect(slip.some((t) => counts(db, t))).toBe(false);
    }
    expect(takenBack.sort()).toEqual(slip);
    db.close();
  });

  test("a read that is refused, or couldn't open the plane's tab, starts no day", () => {
    const db = counted();
    const tab2 = [X];
    sheet(db, T0 + HOUR, [X], FILLER, { tab2 });
    expect(sheet(db, T0 + 2 * HOUR, [], [])).not.toBeNull();
    sheet(db, T0 + 3 * HOUR, [X], FILLER, { tab2, unread: true });
    for (const h of [27, 40, 50]) {
      sheet(db, T0 + h * HOUR, [], FILLER, { tab2 });
      expect(counts(db, X), `hour ${h}`).toBe(true);
    }
    // Nor does such a read end a day that has started.
    sheet(db, T0 + 50.5 * HOUR, [], FILLER, { tab2, unread: true });
    sheet(db, T0 + 51 * HOUR, [], FILLER, { tab2 });
    expect(counts(db, X)).toBe(false);
    db.close();
  });

  test("our own read of another system still takes it out while its row is missing", () => {
    const db = counted();
    sheet(db, T0 + HOUR, []);
    read(db, X, T0 + 2 * HOUR, "Viasat");
    sheet(db, T0 + 3 * HOUR, []);
    expect(counts(db, X)).toBe(false);
    // Back within the day, the listing is the old one, and the read speaks to it.
    for (const h of [4, 40, 200]) sheet(db, T0 + h * HOUR, [X]);
    expect(counts(db, X)).toBe(false);
    db.close();
  });

  test("it waits for nobody, but the day's limit counts it from the hour it went missing", () => {
    const db = start();
    const [first, second] = [FILLER.slice(0, 8), FILLER.slice(8, 16)];
    sheet(db, T0, []);
    sheet(db, T0 + HOUR, [], FILLER.slice(8));
    expect(heldSheetChanges(db, "UA").dropped).toEqual([]);
    // Eight more a day and a half later: no more than eight in any 24 hours.
    for (const h of [25, 37, 61]) sheet(db, T0 + h * HOUR, [], FILLER.slice(h > 25 ? 16 : 8));
    expect(heldSheetChanges(db, "UA").dropped).toEqual([]);
    expect([...first, ...second].some((t) => counts(db, t))).toBe(false);
    db.close();
  });
});

describe("more than fifteen planes in a day", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => `N${70000 + i}`);

  test("listed at once wait for a person; fifteen do not", () => {
    for (const n of [SHEET_DAILY_LIMIT, SHEET_DAILY_LIMIT + 1]) {
      const db = start();
      const tails = many(n);
      for (const t of tails) addFleet(db, t, "unknown", { verifiedAt: null });
      sheet(db, T0, tails.slice(0, 8));
      sheet(db, T0 + 20 * HOUR, tails);
      sheet(db, T0 + 5 * DAY, tails);
      const held = n > SHEET_DAILY_LIMIT;
      expect(tails.map((t) => counts(db, t))).toEqual(tails.map(() => !held));
      expect(heldSheetChanges(db, "UA").added).toHaveLength(held ? n : 0);
      if (held) expect(reason(db, tails[0])).toBe("many_at_once");
      db.close();
    }
  });

  test("gone at once stay until a person has looked; fewer go", () => {
    const db = start();
    const gone = FILLER.slice(0, SHEET_DAILY_LIMIT + 1);
    const rest = FILLER.slice(SHEET_DAILY_LIMIT + 1);
    sheet(db, T0, []);
    expect(sheet(db, T0 + HOUR, [], rest)).toBeNull();
    for (const d of [1, 9]) {
      sheet(db, T0 + d * DAY, [], rest);
      expect(gone.every((t) => counts(db, t))).toBe(true);
      expect(heldSheetChanges(db, "UA").dropped).toEqual(gone);
    }
    // One comes back: fifteen have gone, which is no mass removal.
    sheet(db, T0 + 10 * DAY, [gone[0]], rest);
    expect(counts(db, gone[0])).toBe(true);
    expect(gone.slice(1).some((t) => counts(db, t))).toBe(false);
    expect(heldSheetChanges(db, "UA").dropped).toEqual([]);
    db.close();
  });

  test("taken off a few at a time are still that many", () => {
    const db = start();
    sheet(db, T0, []);
    for (let i = 1; i <= 5; i++) sheet(db, T0 + i * HOUR, [], FILLER.slice(5 * i));
    const left = FILLER.slice(0, 25).filter((t) => counts(db, t));
    expect(left.length).toBeGreaterThanOrEqual(10);
    expect(heldSheetChanges(db, "UA").dropped).toEqual(left);
    // Time lets none of them go: only a person, or the sheet, does.
    for (const d of [20, 31, 45]) sheet(db, T0 + d * DAY, [], FILLER.slice(25));
    expect(heldSheetChanges(db, "UA").dropped).toEqual(left);
    expect(left.every((t) => counts(db, t))).toBe(true);
    db.close();
  });

  test("a slip that is taken back leaves nothing behind", () => {
    for (const n of [SHEET_DAILY_LIMIT, SHEET_DAILY_LIMIT + 5]) {
      const db = start();
      const slip = many(n);
      const rest = FILLER.slice(1);
      sheet(db, T0, []);
      sheet(db, T0 + HOUR, slip);
      // Taken back within the hour, on a day the sheet drops one plane for good.
      sheet(db, T0 + 2 * HOUR, [], rest);
      expect(heldSheetChanges(db, "UA")).toEqual({ added: [], dropped: [] });
      // A plane listed for real that day counts a day later, and none of the slip does.
      for (const at of [T0 + 6 * HOUR, T0 + 3 * DAY, T0 + 40 * DAY]) sheet(db, at, [X], rest);
      expect(counts(db, X)).toBe(true);
      expect([FILLER[0], ...slip].some((t) => counts(db, t))).toBe(false);
      db.close();
    }
  });

  test("a slip taken back in steps, or with a sign against its planes, leaves nothing either", () => {
    const slip = many(SHEET_DAILY_LIMIT);
    const rest = FILLER.slice(1);
    for (const against of [
      () => {},
      (db: Database, t: string) => mark(db, t, "in_mod", T0 + HOUR),
      (db: Database, t: string) => read(db, t, T0 + 90 * 60, "Viasat"),
    ]) {
      const db = start();
      sheet(db, T0, []);
      sheet(db, T0 + HOUR, slip);
      for (const t of slip) against(db, t);
      sheet(db, T0 + 2 * HOUR, slip.slice(5));
      // A restart changes nothing.
      migrate(db);
      sheet(db, T0 + 3 * HOUR, [], rest);
      expect(heldSheetChanges(db, "UA")).toEqual({ added: [], dropped: [] });
      // Nor does it use up the day's limit for a plane that is really gone.
      sheet(db, T0 + 4 * HOUR, [], FILLER.slice(2));
      for (const at of [T0 + 28 * HOUR, T0 + 30 * DAY]) {
        sheet(db, at, [], FILLER.slice(2));
        expect([...FILLER.slice(0, 2), ...slip].some((t) => counts(db, t))).toBe(false);
      }
      db.close();
    }
  });

  test("of a slip that is partly taken back, what still stands counts once it is few enough", () => {
    const db = start();
    const slip = many(SHEET_DAILY_LIMIT + 5);
    sheet(db, T0, slip);
    const taken = (from: number) => ({ other: slip.slice(from) });
    const most = SHEET_DAILY_LIMIT + 1;
    sheet(db, T0 + HOUR, slip.slice(0, most), FILLER, taken(most));
    sheet(db, T0 + 2 * DAY, slip.slice(0, most), FILLER, taken(most));
    expect(slip.some((t) => counts(db, t))).toBe(false);
    sheet(db, T0 + 3 * DAY, slip.slice(0, 8), FILLER, taken(8));
    expect(slip.filter((t) => counts(db, t))).toEqual(slip.slice(0, 8));
    db.close();
  });

  test("a listing on a tab we can't read waits for a read that still shows it", () => {
    const db = start();
    const slip = many(SHEET_DAILY_LIMIT - 1);
    const tab2 = [...slip, X];
    sheet(db, T0, tab2, FILLER, { tab2 });
    // The slip is taken back while the tab can't be read.
    for (const h of [1, 24, 40, 72]) {
      sheet(db, T0 + h * HOUR, [X], FILLER, { tab2, unread: true });
      expect(tab2.some((t) => counts(db, t))).toBe(false);
    }
    for (const h of [73, 97]) sheet(db, T0 + h * HOUR, [X], FILLER.slice(1), { tab2 });
    expect(counts(db, X)).toBe(true);
    expect([FILLER[0], ...slip].some((t) => counts(db, t))).toBe(false);
    expect(heldSheetChanges(db, "UA").dropped).toEqual([]);
    db.close();
  });

  test("gone at once and put back, a plane that united.com showed otherwise is still held back", () => {
    const db = start();
    sheet(db, T0, [X]);
    read(db, X, T0 + 30 * HOUR, "Viasat");
    sheet(db, T0 + 2 * DAY, [X]);
    sheet(db, T0 + 3 * DAY, [], FILLER.slice(20));
    expect(heldSheetChanges(db, "UA").dropped).toEqual([...FILLER.slice(0, 20), X]);
    for (const d of [4, 6, 12]) {
      sheet(db, T0 + d * DAY, [X]);
      expect(counts(db, X), `day ${d}`).toBe(false);
      expect(FILLER.every((t) => counts(db, t))).toBe(true);
    }
    db.close();
  });

  test("while a removal waits, a plane truly gone later still goes", () => {
    const db = start();
    const gone = FILLER.slice(0, SHEET_DAILY_LIMIT + 5);
    sheet(db, T0, [], FILLER.slice(gone.length));
    for (const [i, d] of [3, 6].entries()) {
      for (const day of [d, d + 1]) {
        sheet(db, T0 + day * DAY, [], FILLER.slice(gone.length + 1 + i));
        expect(heldSheetChanges(db, "UA").dropped).toEqual(gone);
      }
      expect(counts(db, FILLER[gone.length + i])).toBe(false);
    }
    expect(gone.every((t) => counts(db, t))).toBe(true);
    db.close();
  });

  test("verified planes deleted and put back hold up no true listing of that day", () => {
    const db = start();
    const slip = FILLER.slice(0, SHEET_DAILY_LIMIT);
    for (const t of slip) for (const h of [50, 30]) read(db, t, T0 - h * HOUR, "Starlink");
    sheet(db, T0 - HOUR, []);
    sheet(db, T0, [], FILLER.slice(slip.length));
    sheet(db, T0 + HOUR, []);
    for (const h of [2, 26, 27]) sheet(db, T0 + h * HOUR, [X]);
    expect(slip.every((t) => counts(db, t))).toBe(true);
    expect(counts(db, X)).toBe(true);
    db.close();
  });

  test("a removal that waits isn't let through because one of its planes stops counting", () => {
    const db = start();
    const gone = many(SHEET_DAILY_LIMIT + 1);
    // Listed a few a day, so none of them waits for a person.
    for (const d of [0, 2]) sheet(db, T0 + d * DAY, gone.slice(0, d ? undefined : 8));
    sheet(db, T0 + 4 * DAY, gone);
    expect(gone.every((t) => counts(db, t))).toBe(true);
    sheet(db, T0 + 5 * DAY, []);
    read(db, gone[0], T0 + 5 * DAY + HOUR, "Viasat");
    for (const d of [6, 40]) {
      sheet(db, T0 + d * DAY, []);
      expect(counts(db, gone[0])).toBe(false);
      expect(heldSheetChanges(db, "UA").dropped).toEqual(gone);
    }
    db.close();
  });

  test("gone from two tabs stay while one of them can't be read", () => {
    const db = start();
    const gone = FILLER.slice(0, SHEET_DAILY_LIMIT + 5);
    const tab2 = FILLER.filter((_, i) => i % 2 === 0);
    const rest = FILLER.slice(gone.length);
    sheet(db, T0, [], FILLER, { tab2 });
    sheet(db, T0 + HOUR, [], rest, { tab2 });
    for (const unread of [true, false, false]) {
      sheet(db, T0 + 2 * HOUR, [], rest, { tab2, unread });
      expect(heldSheetChanges(db, "UA").dropped).toEqual(gone);
      expect(gone.every((t) => counts(db, t))).toBe(true);
    }
    db.close();
  });
});

test("two last Starlink reads over older ones of another system: the look-up says yes, as the count does", () => {
  const db = start();
  sheet(db, T0 - DAY, [X]);
  for (const d of [20, 15, 10, 6, 4]) read(db, X, T0 - d * DAY, "Viasat");
  read(db, X, T0 - 20 * HOUR, "Starlink");
  read(db, X, T0 - 10 * HOUR, "Starlink");
  for (const d of [0, 2, 10, 25]) {
    sheet(db, T0 + d * DAY, [X]);
    expect(counts(db, X), `day ${d}`).toBe(true);
  }
  db.close();
});

test("listings from before the dates were kept change nothing on the first start", () => {
  const db = start();
  sheet(db, T0, [X]);
  db.query(
    "UPDATE starlink_planes SET listed_at = NULL, listing_hold = NULL, reads_count_from = NULL"
  ).run();
  db.query("DELETE FROM meta WHERE key LIKE '%date_sheet_listings'").run();
  const before = db
    .query(`SELECT COUNT(*) AS n FROM starlink_planes sp WHERE ${equippedSql("sp")}`)
    .get();
  migrate(db);
  reconcileConsensus(db, T0 + HOUR);
  const after = db
    .query(`SELECT COUNT(*) AS n FROM starlink_planes sp WHERE ${equippedSql("sp")}`)
    .get();
  expect(after).toEqual(before);
  db.close();
});

describe("the rule's parts", () => {
  const facts = {
    listedAt: T0,
    starlinkSince: false,
    starlinkNewest: false,
    otherSince: false,
    workbookMark: false,
    manyAtOnce: false,
    beforeService: false,
  };

  test("the wait ends after a full day, and a hold outlasts it", () => {
    expect(listingHold(facts, T0 + LISTING_WAIT_SECS - 1)).toBe("new");
    expect(listingHold(facts, T0 + LISTING_WAIT_SECS)).toBeNull();
    const later = T0 + 90 * DAY;
    expect(listingHold({ ...facts, otherSince: true }, later)).toBe("other_reading");
    expect(listingHold({ ...facts, workbookMark: true }, later)).toBe("workbook");
    expect(listingHold({ ...facts, manyAtOnce: true }, later)).toBe("many_at_once");
    expect(listingHold({ ...facts, beforeService: true }, later)).toBe("before_service");
    expect(listingHold({ ...facts, otherSince: true, starlinkSince: true }, T0)).toBeNull();
  });

  test("the day's limit is any 24 hours, and a reviewed batch is let through", () => {
    const spread = (n: number, step: number) => Array.from({ length: n }, (_, i) => T0 + i * step);
    expect(overDailyLimit(spread(16, HOUR)).size).toBe(16);
    expect(overDailyLimit(spread(15, HOUR)).size).toBe(0);
    expect(overDailyLimit(spread(40, 2 * HOUR)).size).toBe(0);
    expect(overDailyLimit(spread(16, HOUR), T0 + 16 * HOUR).size).toBe(0);
    expect(SHEET_CHANGES_REVIEWED_THROUGH).toBeLessThan(T0);
  });

  test("a held drop stays held, and accepted drops of the day count with it", () => {
    const missing = Array.from({ length: 6 }, (_, i) => ({ tail: `N${i}`, missing_since: null }));
    expect(holdDrops(missing, [], T0).size).toBe(0);
    expect(holdDrops(missing, Array(10).fill(T0 - HOUR), T0).size).toBe(6);
    expect(holdDrops(missing, Array(10).fill(T0 - 2 * DAY), T0).size).toBe(0);
  });
});

/** One plane, listed among random reads of ours. Twelve are listed in a day,
 * since more than fifteen would wait for a person. */
function randomLife(seed: number): {
  listedAt: number;
  reads: { at: number; wifi: "Starlink" | "Viasat" | "None" }[];
} {
  let x = seed * 2654435761;
  const next = () => {
    x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
    return x / 2 ** 32;
  };
  const pick = <T>(of: readonly T[]) => of[Math.floor(next() * of.length)];
  const lean = pick([0.1, 0.5, 0.9]);
  const listedAt = T0 + seed * 2 * HOUR;
  return {
    listedAt,
    reads: Array.from({ length: Math.floor(next() * 6) }, () => ({
      at: listedAt + Math.floor((next() * 14 - 7) * DAY),
      wifi: next() < lean ? ("Starlink" as const) : pick(["Viasat", "None"] as const),
    })).sort((a, b) => a.at - b.at),
  };
}

test("whatever was read and when, the count and the look-up agree, and silence for a day counts", () => {
  const lives = new Map(
    Array.from({ length: 60 }, (_, i) => [`N${40000 + i}`, randomLife(i + 1)] as const)
  );
  const db = start();
  for (const tail of lives.keys()) addFleet(db, tail, "unknown", { verifiedAt: null });
  let shown = 0;
  let last = T0 - 8 * DAY;
  for (let now = T0; now <= T0 + 13 * DAY; now += 6 * HOUR) {
    for (const [tail, life] of lives) {
      for (const r of life.reads) if (r.at > last && r.at <= now) read(db, tail, r.at, r.wifi);
    }
    last = now;
    const listed = [...lives].filter(([, l]) => l.listedAt <= now).map(([tail]) => tail);
    sheet(db, now, listed);
    for (const [tail, life] of lives) {
      const counted = counts(db, tail);
      if (counted) shown++;
      const firstRead = db
        .query("SELECT listed_at FROM starlink_planes WHERE TailNumber = ?")
        .get(tail) as { listed_at: number } | null;
      if (!firstRead || now < firstRead.listed_at + LISTING_WAIT_SECS) continue;
      const since = life.reads.some((r) => r.at >= firstRead.listed_at && r.at <= now);
      if (!since) expect(counted, `${tail} at ${(now - T0) / HOUR} h`).toBe(true);
    }
  }
  expect(shown).toBeGreaterThan(0);
  db.close();
  // 3,180 look-ups of a plane, each a real one: nearly all of the time, and
  // what the test is for. Five seconds were not enough on a busy machine.
}, 30_000);
