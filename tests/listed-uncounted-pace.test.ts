/**
 * How soon the verifier reads again a tail the sheet lists as Starlink and no
 * count includes (src/scripts/starlink-verifier.ts, recheckOf).
 *
 * After a read of the old provider: every ~6 h (4-8 h by tail), where it was
 * ~24 h. On that pace a rival's read of united.com caught N78448, N81449 and
 * N32404 6 to 32 h before ours (7-20 Dec 2026,
 * reports/old-provider-reread-sizing-2026-12-21.md).
 * After a failed read: the ~24 h pace, where a tail with no verdict of ours
 * fell to ~72 h (N20904 waited 54 h behind "Flight not found", 13-15 Dec 2026).
 *
 * These are settle checks: every one still claims a slot of the same daily
 * budget, so the faster pace can only take slots from re-confirmations, never
 * add to the 364. Everything runs against a stand-in checker and a fake clock:
 * no test here reaches any host.
 */

import type { Database } from "bun:sqlite";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import {
  getLastCheckTimes,
  getListedNotCounted,
  getListedUncountedLastReads,
  setMeta,
  verificationWindowHours,
} from "../src/database/database";
import {
  DISPUTED_RECHECK_HOURS,
  LISTED_FAST_PACE_DAYS,
  LISTED_OLD_PROVIDER_RECHECK_HOURS,
  runVerifierTick,
} from "../src/scripts/starlink-verifier";
import {
  UNITED_DAILY_CHECK_BUDGET,
  UNITED_SETTLE_RESERVE,
} from "../src/scripts/united-check-budget";
import { makeFreshDb, utc } from "./helpers";
import { DAY, HOUR, type SimFleet, busiestDay, runClock, seedFleet } from "./united-check-sim";

const T0 = utc("2026-12-14T00:00:00Z");
const T0_MS = T0 * 1000;
const RECONFIRM_LINE = UNITED_DAILY_CHECK_BUDGET - UNITED_SETTLE_RESERVE;

let quiet: Array<{ mockRestore(): void }> = [];
beforeEach(() => {
  setSystemTime(new Date(T0_MS));
  quiet = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
  ];
});
afterEach(() => {
  for (const q of quiet) q.mockRestore();
  setSystemTime();
});
afterAll(() => setSystemTime());

const readAt = (
  db: Database,
  tail: string,
  at: number,
  read: { provider: string | null; error?: string; confirmed?: 0 | 1 | null }
) =>
  db
    .query(
      `INSERT INTO starlink_verification_log
         (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, error, tail_confirmed, airline)
       VALUES (?, 'united', ?, ?, ?, 'Boeing 737-900', 'UA99', ?, ?, 'UA')`
    )
    .run(
      tail,
      at,
      read.provider === null || read.error ? null : read.provider === "Starlink" ? 1 : 0,
      read.provider,
      read.error ?? null,
      read.confirmed === undefined ? 1 : read.confirmed
    );

/**
 * The sheet lists `tail` as Starlink, noted by the hourly sheet read at
 * `listedAt` (null: a listing from before that stamp); `verified` is our
 * verdict on the listing.
 */
const list = (
  db: Database,
  tail: string,
  verified: string | null,
  listedAt: number | null = T0 - 2 * DAY
) => {
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, verified_at, airline)
     VALUES ('Boeing 737-900', 'StrLnk', '2026-12-10', ?, 'United Airlines', 'mainline', ?, ?, 'UA')`
  ).run(tail, verified, verified ? T0 - 2 * DAY : null);
  db.query("UPDATE united_fleet SET sheet_listed_at = ? WHERE tail_number = ?").run(listedAt, tail);
};
/** The verifier's cut-off for the shorter paces, at `now`. */
const fastSince = (now = T0) => now - LISTED_FAST_PACE_DAYS * DAY;

/** The sheet's own hangar note: the jet is in for its fit (evidence 4, "fit_pending"). */
const inForFit = (db: Database, tail: string) => {
  db.query(
    `INSERT INTO sheet_mod_notes (airline, tail_number, station, started, unsure, holds_until, read_at)
     VALUES ('UA', ?, 'XMN', '2026-12-01', 0, '2099-12-31', ?)`
  ).run(tail, T0);
  db.query(
    "UPDATE united_fleet SET starlink_status = 'unknown', verified_wifi = NULL WHERE tail_number = ?"
  ).run(tail);
};

/**
 * Four counted tails read an hour or two ago (not due) and four unlisted
 * negative tails. The tests list some of the negative tails, as the sheet does
 * a fresh retrofit, and give them a flight united.com can be asked about.
 */
function fixture(): { db: Database; fleet: SimFleet } {
  const db = makeFreshDb();
  const fleet = seedFleet(db, T0, {
    equipped: 4,
    unequipped: 4,
    noFlightEvery: 0,
    lastReadHoursAgo: [1, 2],
  });
  setMeta(db, "united_check_budget", "[]", "UA");
  return { db, fleet };
}

/** The tail's own window at `pace` hours, spread by tail as the verifier does. */
const windowAt = (tail: string, pace?: number) => verificationWindowHours(tail, "united", pace);

describe("which listed tails get a shorter pace", () => {
  test("old provider, failed read; not a counted tail, a Starlink read or a no-Wi-Fi read", () => {
    const { db, fleet } = fixture();
    const [oldProvider, failed, noWifi, mismatch] = fleet.unequipped;
    const counted = fleet.equipped[0];

    list(db, oldProvider, "Viasat");
    readAt(db, oldProvider, T0 - 9 * HOUR, { provider: "Thales" });

    list(db, failed, null);
    inForFit(db, failed);
    readAt(db, failed, T0 - 30 * HOUR, { provider: null, error: "Flight not found" });

    list(db, noWifi, "Viasat");
    readAt(db, noWifi, T0 - 9 * HOUR, { provider: "None" });

    list(db, mismatch, "Viasat");
    readAt(db, mismatch, T0 - 9 * HOUR, {
      provider: null,
      error: "Aircraft mismatch: flight has N99999",
      confirmed: 0,
    });

    // Counted: its newest read of another provider changes no pace of this rule.
    readAt(db, counted, T0 - HOUR / 2, { provider: "Viasat" });

    expect(Object.fromEntries(getListedUncountedLastReads(db, "UA", fastSince()))).toEqual({
      [oldProvider]: "old_provider",
      [failed]: "failed",
      // Another aircraft on the page says nothing of this one: its Viasat read before speaks.
      [mismatch]: "old_provider",
    });
    // The same tails the public uncounted list names, for the reasons it gives.
    const reasons = Object.fromEntries(
      getListedNotCounted(db, "UA", { scope: "tail" }).map((r) => [r.TailNumber, r.reason])
    );
    expect(reasons[oldProvider]).toBe("other_provider");
    expect(reasons[failed]).toBe("fit_pending");
    expect(reasons[counted]).toBeUndefined();
    db.close();
  });

  test("a tail the sheet does not list is never on it, whatever it read", () => {
    const { db, fleet } = fixture();
    readAt(db, fleet.unequipped[0], T0 - HOUR, { provider: "Viasat" });
    readAt(db, fleet.unequipped[1], T0 - HOUR, { provider: null, error: "Flight not found" });
    expect(getListedUncountedLastReads(db, "UA", fastSince()).size).toBe(0);
    db.close();
  });
});

describe("the verifier's tick", () => {
  test("a listed tail read on the old provider 9 h ago is due now; at the daily pace it waited", async () => {
    const { db, fleet } = fixture();
    const tail = fleet.unequipped[0];
    list(db, tail, "Viasat");
    readAt(db, tail, T0 - 9 * HOUR, { provider: "Viasat" });
    fleet.scheduleFlight(db, tail, T0);

    // 9 h is past any 6 h window (at most 8 h) and inside every 24 h one (at least 16 h).
    expect(windowAt(tail, LISTED_OLD_PROVIDER_RECHECK_HOURS)).toBeLessThan(9);
    expect(windowAt(tail, DISPUTED_RECHECK_HOURS)).toBeGreaterThan(9);

    expect(await runVerifierTick(db, fleet.verifier)).toEqual({ checked: 1, held: null });
    expect(fleet.checks.map((c) => c.tail)).toEqual([tail]);
    db.close();
  });

  test("not before its own window: read 3 h ago, it waits", async () => {
    const { db, fleet } = fixture();
    const tail = fleet.unequipped[0];
    list(db, tail, "Viasat");
    readAt(db, tail, T0 - 3 * HOUR, { provider: "Viasat" });
    fleet.scheduleFlight(db, tail, T0);
    expect(windowAt(tail, LISTED_OLD_PROVIDER_RECHECK_HOURS)).toBeGreaterThan(3);

    expect(await runVerifierTick(db, fleet.verifier)).toEqual({ checked: 0, held: null });
    expect(fleet.checks).toEqual([]);
    db.close();
  });

  test("a counted tail read 9 h ago is not due: the pace is only for uncounted listings", async () => {
    const { db, fleet } = fixture();
    const tail = fleet.equipped[0];
    db.query("DELETE FROM starlink_verification_log WHERE tail_number = ? AND checked_at > ?").run(
      tail,
      T0 - DAY
    );
    readAt(db, tail, T0 - 9 * HOUR, { provider: "Starlink" });
    expect(await runVerifierTick(db, fleet.verifier)).toEqual({ checked: 0, held: null });
    db.close();
  });

  test("a listed tail in for its fit is read a day after a failed read, not three (N20904)", async () => {
    const { db, fleet } = fixture();
    const tail = fleet.unequipped[1];
    list(db, tail, null);
    inForFit(db, tail);
    readAt(db, tail, T0 - 33 * HOUR, { provider: null, error: "Flight not found" });
    fleet.scheduleFlight(db, tail, T0);

    // 33 h is past any 24 h window (at most 32 h) and inside every 72 h one (at least 48 h).
    expect(windowAt(tail, DISPUTED_RECHECK_HOURS)).toBeLessThan(33);
    expect(windowAt(tail)).toBeGreaterThan(33);

    expect(await runVerifierTick(db, fleet.verifier)).toEqual({ checked: 1, held: null });
    expect(fleet.checks.map((c) => c.tail)).toEqual([tail]);
    db.close();
  });

  test("a failed read does not get the 6 h pace: 9 h after it, the tail waits", async () => {
    const { db, fleet } = fixture();
    const tail = fleet.unequipped[1];
    list(db, tail, "Viasat");
    readAt(db, tail, T0 - 20 * HOUR, { provider: "Viasat" });
    readAt(db, tail, T0 - 9 * HOUR, { provider: null, error: "Flight not found" });
    fleet.scheduleFlight(db, tail, T0);
    expect(windowAt(tail, DISPUTED_RECHECK_HOURS)).toBeGreaterThan(9);

    expect(await runVerifierTick(db, fleet.verifier)).toEqual({ checked: 0, held: null });
    db.close();
  });
});

describe("the shorter paces end", () => {
  test("a swap read keeps the 6 h pace: 9 h after it, the tail is due", async () => {
    const { db, fleet } = fixture();
    const tail = fleet.unequipped[0];
    list(db, tail, "Viasat");
    readAt(db, tail, T0 - 15 * HOUR, { provider: "Viasat" });
    readAt(db, tail, T0 - 9 * HOUR, {
      provider: null,
      error: "Aircraft mismatch: flight has N99999",
      confirmed: 0,
    });
    fleet.scheduleFlight(db, tail, T0);
    expect(windowAt(tail, LISTED_OLD_PROVIDER_RECHECK_HOURS)).toBeLessThan(9);
    expect(windowAt(tail, DISPUTED_RECHECK_HOURS)).toBeGreaterThan(9);

    expect(await runVerifierTick(db, fleet.verifier)).toEqual({ checked: 1, held: null });
    expect(fleet.checks.map((c) => c.tail)).toEqual([tail]);
    db.close();
  });

  test("a listing older than the fast-pace days, or never stamped, is back on its own pace", async () => {
    for (const listedAt of [T0 - (LISTED_FAST_PACE_DAYS + 1) * DAY, null]) {
      const { db, fleet } = fixture();
      const [oldProvider, failed] = fleet.unequipped;
      list(db, oldProvider, "Viasat", listedAt);
      readAt(db, oldProvider, T0 - 9 * HOUR, { provider: "Viasat" });
      fleet.scheduleFlight(db, oldProvider, T0);
      list(db, failed, null, listedAt);
      inForFit(db, failed);
      readAt(db, failed, T0 - 33 * HOUR, { provider: null, error: "Flight not found" });
      fleet.scheduleFlight(db, failed, T0);

      expect(getListedUncountedLastReads(db, "UA", fastSince()).size).toBe(0);
      expect(await runVerifierTick(db, fleet.verifier)).toEqual({ checked: 0, held: null });
      db.close();
    }
  });

  /**
   * One listing that never turns, as N38446 (Viasat on every read), from its
   * listing for three weeks: the 6 h pace for its first fortnight, then the
   * daily one it had on main (it is disputed: listed, read on another provider).
   */
  test("a listing that never turns: ~4 reads a day for its fortnight, then daily", async () => {
    const db = makeFreshDb();
    const fleet = seedFleet(db, T0, { equipped: 0, unequipped: 1, noFlightEvery: 0 });
    setMeta(db, "united_check_budget", "[]", "UA");
    const [tail] = fleet.unequipped;
    list(db, tail, "Viasat", T0);
    readAt(db, tail, T0, { provider: "Viasat" });
    fleet.scheduleFlight(db, tail, T0);

    await runClock({
      db,
      fleet,
      fromSec: T0 + 60,
      toSec: T0 + 21 * DAY,
      verifierEverySec: 300,
      discoveryEverySec: 300,
      verifierTick: () => runVerifierTick(db, fleet.verifier),
      discoveryTick: async () => {},
    });
    const end = T0 + LISTED_FAST_PACE_DAYS * DAY;
    const fast = fleet.checks.filter((c) => c.at < end).length;
    const after = fleet.checks.filter((c) => c.at >= end + DAY).length;
    const perDay = (hours: number) => 24 / windowAt(tail, hours);
    // Inside the fortnight: on its own 6 h window (a 5-minute beat late at most).
    expect(fast).toBeGreaterThanOrEqual(Math.floor(LISTED_FAST_PACE_DAYS * perDay(6) * 0.95));
    // The six days after its first day back: on the daily pace, one more at most.
    expect(after).toBeLessThanOrEqual(Math.ceil(6 * perDay(DISPUTED_RECHECK_HOURS)) + 1);
    db.close();
  }, 60_000);
});

describe("inside the daily budget", () => {
  /** `n` check starts in the last 24 hours, one a minute back from now. */
  const spent = (db: Database, n: number) =>
    setMeta(
      db,
      "united_check_budget",
      JSON.stringify(Array.from({ length: n }, (_, i) => T0_MS - (n - i) * 60_000)),
      "UA"
    );

  test("a settle check: it takes the reserve past the re-confirmation line, and waits at the ceiling", async () => {
    for (const [used, checked] of [
      [RECONFIRM_LINE + 1, 1],
      [UNITED_DAILY_CHECK_BUDGET, 0],
    ] as const) {
      const { db, fleet } = fixture();
      const tail = fleet.unequipped[0];
      list(db, tail, "Viasat");
      readAt(db, tail, T0 - 9 * HOUR, { provider: "Viasat" });
      fleet.scheduleFlight(db, tail, T0);
      spent(db, used);

      const tick = await runVerifierTick(db, fleet.verifier);
      expect(tick.checked).toBe(checked);
      if (!checked) expect(tick.held).toBe("settle");
      db.close();
    }
  });

  /**
   * A day at the ceiling, as live: more counted tails fall due than the
   * re-confirmation line allows, and eight listed tails still read the old
   * provider all day. The real verifier tick every 60 s.
   */
  test("a day at the ceiling: listed tails on the old provider are read ~4 times, the 364 holds", async () => {
    const db = makeFreshDb();
    const fleet = seedFleet(db, T0, {
      equipped: 900,
      unequipped: 8,
      noFlightEvery: 0,
      lastReadHoursAgo: [0, 110],
    });
    setMeta(db, "united_check_budget", "[]", "UA");
    const listed = fleet.unequipped;
    for (const [i, tail] of listed.entries()) {
      list(db, tail, "Viasat");
      readAt(db, tail, T0 - (2 + i) * HOUR, { provider: "Viasat" });
      fleet.scheduleFlight(db, tail, T0);
    }
    const last = getLastCheckTimes(db, "united", T0 - 9 * DAY);
    const counted = fleet.equipped.filter(
      (tail) => (last.get(tail) ?? 0) + windowAt(tail) * HOUR <= T0 + DAY
    ).length;
    expect(counted).toBeGreaterThan(RECONFIRM_LINE);

    await runClock({
      db,
      fleet,
      fromSec: T0,
      toSec: T0 + DAY,
      verifierEverySec: 60,
      discoveryEverySec: 60,
      verifierTick: () => runVerifierTick(db, fleet.verifier),
      discoveryTick: async () => {},
    });

    const readsOf = (tail: string) => fleet.checks.filter((c) => c.tail === tail);
    for (const tail of listed) {
      // At the daily pace (16-32 h) a tail read 2-9 h before the day starts is
      // read once at most in it; at 4-8 h, three to six times.
      expect(readsOf(tail).length).toBeGreaterThanOrEqual(3);
      const at = readsOf(tail).map((c) => c.at);
      const gaps = at.slice(1).map((t, k) => (t - at[k]) / HOUR);
      const window = windowAt(tail, LISTED_OLD_PROVIDER_RECHECK_HOURS);
      // On its own window, and a tick or two late at most: they go first.
      for (const gap of gaps) {
        expect(gap).toBeGreaterThanOrEqual(window);
        expect(gap).toBeLessThan(window + 0.1);
      }
    }
    expect(busiestDay(fleet.checks.map((c) => c.at))).toBeLessThanOrEqual(
      UNITED_DAILY_CHECK_BUDGET
    );
    db.close();
  }, 180_000);
});
