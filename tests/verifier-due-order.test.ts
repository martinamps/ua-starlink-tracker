/**
 * The order the verifier takes due tails in, and the one retry a disputed
 * tail gets after a plane swap (src/scripts/starlink-verifier.ts). Both move
 * checks of united.com between tails; neither may add one. Everything runs
 * against a stand-in checker and a fake clock: no test here reaches any host.
 *
 * Why: from 1 to 3 Dec 2026 only 46 of 605 re-reads of counted tails came on
 * time. Oldest row first left 48-hour tails a median 15 h late behind 90-hour
 * ones, and a swap cost a disputed tail its whole window
 * (reports/re-read-lateness-2026-12-03.md).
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
  getSwapRetry,
  needsVerification,
  setMeta,
  verificationWindowHours,
} from "../src/database/database";
import {
  type OrderRow,
  dueAtOf,
  runVerifierTick,
  verifierOrder,
} from "../src/scripts/starlink-verifier";
import {
  UNITED_DAILY_CHECK_BUDGET,
  UNITED_RECONFIRM_HOURLY_PACE,
  UNITED_SETTLE_RESERVE,
  claimUnitedCheck,
} from "../src/scripts/united-check-budget";
import type { StarlinkCheckResult } from "../src/scripts/united-starlink-checker";
import { makeFreshDb, utc } from "./helpers";
import { DAY, HOUR, runClock, seedFleet } from "./united-check-sim";

const T0 = utc("2026-12-01T00:00:00Z");
const T0_MS = T0 * 1000;
const RECONFIRM_LINE = UNITED_DAILY_CHECK_BUDGET - UNITED_SETTLE_RESERVE;

/** The order main used until this change: disputed first, then the oldest row. */
const oldestRowFirst = <T extends OrderRow>(rows: T[]): T[] =>
  [...rows].sort((a, b) => Number(b.disputed) - Number(a.disputed) || a.lastAt - b.lastAt);

let quiet: Array<{ mockRestore(): void }> = [];
function report(lines: string[]): void {
  for (const q of quiet) q.mockRestore();
  console.log(lines.join("\n"));
}
beforeEach(() => {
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

describe("due-time order", () => {
  const row = (tail: string, disputed: boolean, lastAt: number, windowHours: number) => ({
    tail,
    disputed,
    lastAt,
    dueAt: dueAtOf(lastAt, windowHours),
  });

  test("a short window read more recently goes before a long one read earlier, when it fell due first", () => {
    // N17429's kind of case: a 48 h tail read 60 h ago fell due 12 h ago; a
    // 90 h tail read 80 h ago is not due for 10 h more. Oldest row first took
    // the 90 h tail first.
    const short = row("NSHORT", false, T0 - 60 * HOUR, 48);
    const long = row("NLONG", false, T0 - 80 * HOUR, 90);
    expect(verifierOrder([long, short]).map((r) => r.tail)).toEqual(["NSHORT", "NLONG"]);
    expect(oldestRowFirst([long, short]).map((r) => r.tail)).toEqual(["NLONG", "NSHORT"]);
  });

  test("disputed tails stay first, and among them the one due first leads", () => {
    const counted = row("NCOUNT", false, T0 - 200 * HOUR, 48);
    const late = row("NDISPA", true, T0 - 30 * HOUR, 20);
    const early = row("NDISPB", true, T0 - 40 * HOUR, 20);
    expect(verifierOrder([counted, late, early]).map((r) => r.tail)).toEqual([
      "NDISPB",
      "NDISPA",
      "NCOUNT",
    ]);
  });

  test("a tail with no row in the lookback is due from the start; ties go by tail", () => {
    expect(dueAtOf(undefined, 72)).toBe(0);
    const never = row("NNEVER", false, 0, 72);
    never.dueAt = dueAtOf(undefined, 72);
    const a = row("NA", false, T0 - 100 * HOUR, 50);
    const b = row("NB", false, T0 - 100 * HOUR, 50);
    expect(verifierOrder([b, a, never]).map((r) => r.tail)).toEqual(["NNEVER", "NA", "NB"]);
  });

  test("the real tick takes the tail that fell due first, whatever the roster's order", async () => {
    const db = makeFreshDb();
    setSystemTime(new Date(T0_MS));
    const fleet = seedFleet(db, T0, { equipped: 140, unequipped: 0, noFlightEvery: 0 });
    setMeta(db, "united_check_budget", "[]", "UA");
    const lastRead = db.query(
      "UPDATE starlink_verification_log SET checked_at = ? WHERE tail_number = ? AND checked_at > ?"
    );
    // Eight tails with windows from 48 to 95 h, read 100 to 114 h ago, the
    // roster's first the most recently; every other tail 30 h ago (not due, and
    // outside the budget's day).
    const picked = [0, 20, 50, 90, 100, 130, 60, 10].map((i) => fleet.equipped[i]);
    for (const tail of fleet.equipped) lastRead.run(T0 - 30 * HOUR, tail, T0 - 9 * DAY);
    picked.forEach((tail, k) => lastRead.run(T0 - 100 * HOUR - k * 2 * HOUR, tail, T0 - 9 * DAY));
    const last = getLastCheckTimes(db, "united", T0 - 9 * DAY);
    const dueAt = (tail: string) =>
      dueAtOf(last.get(tail), verificationWindowHours(tail, "united"));
    const expected = [...picked].sort((a, b) => dueAt(a) - dueAt(b));
    expect(expected.every((tail) => dueAt(tail) <= T0)).toBe(true);
    // Not the oldest-row order, which would take them in reverse.
    expect(expected).not.toEqual([...picked].reverse());

    for (let tick = 0; tick < picked.length; tick++) {
      setSystemTime(new Date(T0_MS + tick * 60_000));
      expect(await runVerifierTick(db, fleet.verifier)).toEqual({ checked: 1, held: null });
    }
    expect(fleet.checks.map((c) => c.tail)).toEqual(expected);
    db.close();
  });
});

describe("a day of dues under the ceiling, both orders", () => {
  /**
   * The same seeded fleet, the real verifier tick every 60 s for 24 hours,
   * once in each order. More tails fall due than the budget allows, as on
   * 1-3 Dec, so the re-confirmation class waits every hour.
   */
  async function day(order: typeof verifierOrder) {
    const db = makeFreshDb();
    setSystemTime(new Date(T0_MS));
    const fleet = seedFleet(db, T0, {
      equipped: 900,
      unequipped: 0,
      noFlightEvery: 0,
      lastReadHoursAgo: [0, 110],
    });
    setMeta(db, "united_check_budget", "[]", "UA");
    const lastAt = getLastCheckTimes(db, "united", T0 - 9 * DAY);
    const dueBefore = [...lastAt].filter(
      ([tail, at]) => at + verificationWindowHours(tail, "united") * HOUR <= T0 + DAY
    ).length;
    await runClock({
      db,
      fleet,
      fromSec: T0,
      toSec: T0 + DAY,
      verifierEverySec: 60,
      discoveryEverySec: 60,
      verifierTick: () => runVerifierTick(db, { ...fleet.verifier, order }),
      discoveryTick: async () => {},
    });
    // Each check's lateness against the tail's own due, replayed from the run.
    const late: Array<{ tail: string; window: number; hours: number }> = [];
    for (const c of fleet.checks) {
      const window = verificationWindowHours(c.tail, "united");
      const due = (lastAt.get(c.tail) ?? 0) + window * HOUR;
      late.push({ tail: c.tail, window, hours: (c.at - due) / HOUR });
      lastAt.set(c.tail, c.at);
    }
    const perHour = Array.from(
      { length: 24 },
      (_, h) => fleet.checks.filter((c) => Math.floor((c.at - T0) / HOUR) === h).length
    );
    let busiestRollingHour = 0;
    for (const c of fleet.checks) {
      const n = fleet.checks.filter((d) => d.at > c.at - HOUR && d.at <= c.at).length;
      busiestRollingHour = Math.max(busiestRollingHour, n);
    }
    db.close();
    return { checks: fleet.checks.length, perHour, busiestRollingHour, late, dueBefore };
  }

  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length / 2)] : 0;
  };

  test("the same checks a day and an hour; short windows no longer wait longest", async () => {
    const before = await day(oldestRowFirst);
    const after = await day(verifierOrder);

    // More fell due than the day allows: the run is at the ceiling, as live.
    expect(before.dueBefore).toBeGreaterThan(RECONFIRM_LINE);

    // The count of checks of united.com: a day, each clock hour, the busiest rolling hour.
    expect(after.checks).toBe(before.checks);
    expect(after.perHour).toEqual(before.perHour);
    expect(after.busiestRollingHour).toBe(before.busiestRollingHour);
    expect(after.checks).toBeLessThanOrEqual(RECONFIRM_LINE);
    expect(after.busiestRollingHour).toBeLessThanOrEqual(UNITED_RECONFIRM_HOURLY_PACE);

    // Due-time order takes the most overdue: its worst lateness is no worse,
    // and 48-60 h tails no longer carry it.
    const worst = (r: typeof before) => Math.max(...r.late.map((l) => l.hours));
    const shortLate = (r: typeof before) =>
      median(r.late.filter((l) => l.window < 60 && l.hours > 0).map((l) => l.hours));
    expect(worst(after)).toBeLessThanOrEqual(worst(before));
    expect(shortLate(after)).toBeLessThan(shortLate(before));

    report([
      `a day of dues, ${before.dueBefore} due against a re-confirmation line of ${RECONFIRM_LINE}:`,
      `  checks           oldest row first ${before.checks}, due-time ${after.checks}`,
      `  per clock hour   ${before.perHour.join(" ")}`,
      `                   ${after.perHour.join(" ")}`,
      `  busiest hour     ${before.busiestRollingHour} / ${after.busiestRollingHour}`,
      `  worst late (h)   ${worst(before).toFixed(1)} / ${worst(after).toFixed(1)}`,
      `  48-60 h tails, median late (h) ${shortLate(before).toFixed(1)} / ${shortLate(after).toFixed(1)}`,
    ]);
  }, 180_000);
});

describe("a plane swap on a disputed tail", () => {
  const TAIL = "N17429";
  const OTHER = "N77592";

  let db: Database;
  let asked: string[];
  /** What the stand-in shows on each flight number: the tail it names. */
  let onFlight: Map<string, string>;

  const checker = async (
    flightNumber: string,
    date: string,
    origin: string,
    destination: string
  ): Promise<StarlinkCheckResult> => {
    asked.push(flightNumber);
    return {
      hasStarlink: false,
      tailNumber: onFlight.get(flightNumber) ?? TAIL,
      shipNumber: null,
      aircraftType: "Boeing 737-900",
      wifiProvider: "Viasat",
      flightNumber,
      date,
      origin,
      destination,
    };
  };

  function logRow(at: number, opts: { flight: string; swappedWith?: string }) {
    db.query(
      `INSERT INTO starlink_verification_log
         (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, error, tail_confirmed, airline)
       VALUES (?, 'united', ?, ?, ?, 'Boeing 737-900', ?, ?, ?, 'UA')`
    ).run(
      TAIL,
      at,
      opts.swappedWith ? null : 0,
      opts.swappedWith ? null : "Viasat",
      opts.flight,
      opts.swappedWith ? `Aircraft mismatch: flight has ${opts.swappedWith}` : null,
      opts.swappedWith ? 0 : 1
    );
  }

  function addFlight(tail: string, flight: string, departsIn: number) {
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
       VALUES (?, ?, 'KORD', 'KLAX', ?, ?, ?, 'UA')`
    ).run(tail, flight, T0 + departsIn, T0 + departsIn + 4 * HOUR, T0);
  }

  /** Sheet says Starlink, our reads say Viasat: disputed, on the 24 h pace. */
  function setup(disputed = true) {
    db = makeFreshDb();
    setSystemTime(new Date(T0_MS));
    asked = [];
    onFlight = new Map();
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, verified_at, airline)
       VALUES ('Boeing 737-900', 'StrLnk', '2026-11-30', ?, 'United Airlines', 'mainline', ?, ?, 'UA')`
    ).run(TAIL, disputed ? "Viasat" : "Starlink", T0 - 2 * DAY);
    setMeta(db, "united_check_budget", "[]", "UA");
    // A clean read 40 h ago, past any 24 h window (16-32 h), then a swap an
    // hour ago on UA2361: the full window from the swap has hours to run.
    logRow(T0 - 40 * HOUR, { flight: "UA547" });
    logRow(T0 - HOUR, { flight: "UA2361", swappedWith: OTHER });
  }
  afterEach(() => db?.close());

  test("it is read again at once, on another flight", async () => {
    setup();
    addFlight(TAIL, "UA2361", 3 * HOUR);
    addFlight(TAIL, "UA1020", 6 * HOUR);
    expect(getSwapRetry(db, TAIL, "united")).toEqual({
      clockFrom: T0 - 40 * HOUR,
      swappedAt: T0 - HOUR,
      swapFlight: "UA2361",
    });
    // The rule without the retry still says not due: the swap row restarted it.
    expect(needsVerification(db, TAIL, "united", 24)).toBe(false);
    expect(needsVerification(db, TAIL, "united", 24, true)).toBe(true);

    expect(await runVerifierTick(db, { checker })).toEqual({ checked: 1, held: null });
    expect(asked).toEqual(["1020"]);
  });

  test("only once: a second swap in a row waits the full window", async () => {
    setup();
    addFlight(TAIL, "UA1020", 3 * HOUR);
    addFlight(TAIL, "UA446", 6 * HOUR);
    onFlight.set("1020", "N99999");
    expect(await runVerifierTick(db, { checker })).toEqual({ checked: 1, held: null });
    expect(getSwapRetry(db, TAIL, "united")).toBeNull();

    // A tick a minute later, and every tick for the next 15 h: nothing.
    for (const minutes of [1, 60, 15 * 60]) {
      setSystemTime(new Date(T0_MS + minutes * 60_000));
      expect(await runVerifierTick(db, { checker })).toEqual({ checked: 0, held: null });
    }
    expect(asked).toEqual(["1020"]);
  });

  test("with no other flight it waits, as before", async () => {
    setup();
    addFlight(TAIL, "UA2361", 3 * HOUR);
    expect(await runVerifierTick(db, { checker })).toEqual({ checked: 0, held: null });
    expect(asked).toEqual([]);
  });

  test("the retry takes a re-confirmation's slot, never the settle reserve", async () => {
    setup();
    addFlight(TAIL, "UA1020", 3 * HOUR);
    // The day's re-confirmations are spent; the reserve above them is open.
    for (let i = 0; i < RECONFIRM_LINE; i++) {
      expect(claimUnitedCheck(db, "settle", T0_MS - DAY * 1000 + 60_000 + i * 200_000)).toBe(true);
    }
    expect(await runVerifierTick(db, { checker })).toEqual({ checked: 0, held: "reconfirm" });
    expect(asked).toEqual([]);
  });

  test("a counted tail gets no retry: only a disputed one is wrong on the page until read", async () => {
    setup(false);
    addFlight(TAIL, "UA1020", 3 * HOUR);
    expect(await runVerifierTick(db, { checker })).toEqual({ checked: 0, held: null });
    expect(asked).toEqual([]);
  });

  test("a swap on a tail's first row retries from nothing, and still only once", () => {
    setup();
    db.query("DELETE FROM starlink_verification_log WHERE error IS NULL").run();
    expect(getSwapRetry(db, TAIL, "united")?.clockFrom).toBe(0);
    logRow(T0, { flight: "UA1020", swappedWith: OTHER });
    expect(getSwapRetry(db, TAIL, "united")).toBeNull();
  });
});
