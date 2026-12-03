/**
 * The order the verifier takes due tails in (src/scripts/starlink-verifier.ts).
 * It chooses which due tail takes a slot of the check budget, and may never
 * add a check of united.com. Everything runs against a stand-in checker and a
 * fake clock: no test here reaches any host.
 *
 * Why: from 1 to 3 Dec 2026 only 46 of 605 re-reads of counted tails came on
 * time. Oldest row first left 48-hour tails a median 15 h late behind 90-hour
 * ones (reports/re-read-lateness-2026-12-03.md).
 */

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
import { getLastCheckTimes, setMeta, verificationWindowHours } from "../src/database/database";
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
} from "../src/scripts/united-check-budget";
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
