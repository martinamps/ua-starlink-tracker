/**
 * The second reading the two-read rule waits on, for a United tail the sheet
 * does not list, is taken on the tail's next flight: once the flight the first
 * reading looked at has landed, rather than a day later. The same check
 * sooner, never one more: real fleet discovery and the check budget against a
 * stand-in checker, a stand-in flight lookup and a fake clock. No test here
 * reaches united.com, FR24 or any other host.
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
import { awaitingSecondRead, settleReadNotBefore } from "../src/database/database";
import { equippedSql } from "../src/database/sql/equipped";
import { metrics } from "../src/observability";
import {
  type VerifyPlaneDeps,
  nextFlightTurn,
  runDiscoveryBatch,
} from "../src/scripts/fleet-discovery";
import { UNITED_DAILY_CHECK_BUDGET, unitedBudgetState } from "../src/scripts/united-check-budget";
import type { StarlinkCheckResult } from "../src/scripts/united-starlink-checker";
import {
  extractFlightNumber,
  pickVerifiableFlight,
  unitedLookupDate,
} from "../src/utils/constants";
import { utc as csvUtc, replayPlanes } from "./fixtures/shop-exit-replay";
import { makeFreshDb, utc } from "./helpers";
import { DAY, HOUR, busiestDay } from "./united-check-sim";

const T0 = utc("2026-12-01T06:00:00Z");
const DISCOVERY_BEAT = 90;

let quiet: Array<{ mockRestore(): void }> = [];
let skipped: string[] = [];
beforeEach(() => {
  skipped = [];
  const increment = metrics.increment;
  quiet = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
    // No spread on the paces, so a turn can be pinned to the second.
    spyOn(Math, "random").mockImplementation(() => 0.5),
    spyOn(metrics, "increment").mockImplementation((name, tags) => {
      if (name === "fleet.check_skipped")
        skipped.push(String((tags as Record<string, unknown> | undefined)?.reason));
      increment(name, tags);
    }),
  ];
});
afterEach(() => {
  for (const q of quiet) q.mockRestore();
  setSystemTime();
});
afterAll(() => setSystemTime());

const at = (sec: number) => setSystemTime(new Date(sec * 1000));
const nowSec = () => Math.floor(Date.now() / 1000);

interface Leg {
  flight: string;
  from: string;
  to: string;
  departs: number;
  lands: number;
}

/** One leg a day per entry of `day`, repeated for `days` days from `start`'s midnight. */
function rotation(start: number, day: Array<[string, string, string, number, number]>, days = 14) {
  const midnight = start - (start % DAY);
  const legs: Leg[] = [];
  for (let d = 0; d < days; d++)
    for (const [flight, from, to, dep, arr] of day)
      legs.push({
        flight,
        from,
        to,
        departs: midnight + d * DAY + dep * HOUR,
        lands: midnight + d * DAY + arr * HOUR,
      });
  return legs.sort((a, b) => a.departs - b.departs);
}

/** A regional's day: four legs, the first at 06:30. */
const DAY_LEGS: Array<[string, string, string, number, number]> = [
  ["UA3395", "ROW", "STL", 6.5, 8.5],
  ["UA4001", "STL", "ORD", 9.5, 11],
  ["UA4002", "ORD", "STL", 12, 13.5],
  ["UA4003", "STL", "ROW", 15, 17],
];

interface Sim {
  db: Database;
  tails: string[];
  /** Every United check the stand-in was asked for, in order. */
  checks: Array<{ at: number; tail: string; flight: string }>;
  deps: Required<VerifyPlaneDeps>;
  /** The flights the lookup returns for a tail; replace to change its day. */
  legs: Map<string, Leg[]>;
  /** A leg that is late: the lookup keeps it until this time. */
  lateUntil: Map<string, number>;
}

/**
 * `tails` United tails the sheet does not list, each fitted with Starlink and
 * with no reading in the window, their turns spread over `spreadHours`. With
 * `pickOnly`, the lookup returns only the flight it picks: today's pace, with
 * no next flight known.
 */
function seed(opts: {
  tails: number;
  spreadHours?: number;
  pickOnly?: boolean;
  type?: string;
}): Sim {
  const db = makeFreshDb();
  at(T0);
  const tails: string[] = [];
  const legs = new Map<string, Leg[]>();
  const addFleet = db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
       fleet, operated_by, starlink_status, verified_wifi, verified_at, next_check_after, discovery_priority, airline)
     VALUES (?, ?, 'test', 1, ?, 'express', 'SkyWest', 'unknown', NULL, NULL, ?, 0.5, 'UA')`
  );
  for (let i = 0; i < opts.tails; i++) {
    const tail = `N${600 + i}GJ`;
    tails.push(tail);
    const offset =
      opts.tails > 1 ? Math.floor(((opts.spreadHours ?? 0) * HOUR * i) / opts.tails) : 0;
    addFleet.run(tail, opts.type ?? `CRJ-550 #${i}`, T0, T0 + offset);
    legs.set(
      tail,
      rotation(T0, DAY_LEGS).map((l) => ({
        ...l,
        flight: `UA${3395 + i * 10 + DAY_LEGS.findIndex((d) => d[0] === l.flight)}`,
      }))
    );
  }
  const checks: Sim["checks"] = [];
  const byFlight = new Map<string, string>();
  for (const [tail, ls] of legs)
    for (const l of ls) byFlight.set(l.flight.replace(/^UA/, ""), tail);
  const lateUntil = new Map<string, number>();

  const getFlights: Required<VerifyPlaneDeps>["getFlights"] = async (tail) => {
    const now = nowSec();
    const coming = (legs.get(tail) ?? []).filter(
      (l) => l.lands > now || (lateUntil.get(`${l.flight}@${l.departs}`) ?? 0) > now
    );
    const raw = coming.map((l) => ({
      flight_number: l.flight,
      departure_airport: l.from,
      arrival_airport: l.to,
      departure_time: l.departs,
      arrival_time: l.lands,
    }));
    const pick = pickVerifiableFlight(raw, now);
    if (!pick) return null;
    return {
      forVerification: {
        flightNumber: extractFlightNumber(pick.flight_number),
        date: unitedLookupDate(pick.departure_time, pick.departure_airport),
        origin: pick.departure_airport,
        destination: pick.arrival_airport,
      },
      allFlights: opts.pickOnly ? [pick] : raw,
    };
  };
  const checker: Required<VerifyPlaneDeps>["checker"] = async (
    flightNumber,
    date,
    origin,
    dest
  ) => {
    const tail = byFlight.get(flightNumber);
    if (!tail) throw new Error(`stand-in checker asked about an unseeded flight ${flightNumber}`);
    checks.push({ at: nowSec(), tail, flight: `UA${flightNumber}` });
    const result: StarlinkCheckResult = {
      hasStarlink: true,
      tailNumber: tail,
      shipNumber: null,
      aircraftType: "CRJ-550",
      wifiProvider: "Starlink",
      flightNumber,
      date,
      origin,
      destination: dest,
    };
    return result;
  };
  return { db, tails, checks, deps: { checker, getFlights }, legs, lateUntil };
}

function row(db: Database, tail: string) {
  return db
    .query("SELECT starlink_status, next_check_after FROM united_fleet WHERE tail_number = ?")
    .get(tail) as { starlink_status: string; next_check_after: number };
}

function isCounted(db: Database, tail: string): boolean {
  return (
    db
      .query(`SELECT 1 FROM starlink_planes sp WHERE sp.TailNumber = ? AND ${equippedSql("sp")}`)
      .get(tail) != null
  );
}

async function runDiscovery(sim: Sim, from: number, to: number): Promise<void> {
  for (let t = from; t < to; t += DISCOVERY_BEAT) {
    at(t);
    await runDiscoveryBatch(sim.db, 1, sim.deps);
  }
}

const sixThirty = T0 + 30 * 60;
const firstLands = T0 + 2.5 * HOUR;

describe("an unlisted tail's second Starlink reading goes on its next flight", () => {
  test("first read on the 06:30, second once it lands, on the 09:30: counted then, not a day later", async () => {
    const sim = seed({ tails: 1 });
    const [tail] = sim.tails;
    await runDiscoveryBatch(sim.db, 1, sim.deps);
    expect(sim.checks).toEqual([{ at: T0, tail, flight: "UA3395" }]);
    expect(isCounted(sim.db, tail)).toBe(false);
    const awaited = awaitingSecondRead(sim.db, tail);
    expect(awaited).toEqual({
      readAt: T0,
      flightNumber: "UA3395",
      route: "ROW-STL",
      dailyTurn: T0 + 24 * HOUR,
    });
    // The 06:30 lands at 08:30: from then the lookup's first flight is the 09:30.
    expect(row(sim.db, tail).next_check_after).toBe(firstLands);

    await runDiscovery(sim, T0 + DISCOVERY_BEAT, firstLands + DISCOVERY_BEAT);
    expect(sim.checks).toEqual([
      { at: T0, tail, flight: "UA3395" },
      { at: firstLands, tail, flight: "UA3396" },
    ]);
    expect(row(sim.db, tail).starlink_status).toBe("confirmed");
    expect(isCounted(sim.db, tail)).toBe(true);
    expect(awaitingSecondRead(sim.db, tail)).toBeNull();
    sim.db.close();
  });

  test("with no later flight in the lookup it keeps the daily pace", async () => {
    const sim = seed({ tails: 1, pickOnly: true });
    const [tail] = sim.tails;
    await runDiscoveryBatch(sim.db, 1, sim.deps);
    expect(row(sim.db, tail).next_check_after).toBe(T0 + 24 * HOUR);
    sim.db.close();
  });

  test("the hour that makes two readings one look holds when the first flight is already in the air", () => {
    const legs = rotation(T0, DAY_LEGS).map((l) => ({
      flight_number: l.flight,
      departure_airport: l.from,
      arrival_airport: l.to,
      departure_time: l.departs,
      arrival_time: l.lands,
    }));
    // Read at 08:10, with the 06:30 airborne and landing at 08:30.
    expect(nextFlightTurn(T0 + 2 * HOUR + 600, { flightNumber: "3395", origin: "ROW" }, legs)).toBe(
      T0 + 3 * HOUR + 600
    );
    expect(nextFlightTurn(T0, { flightNumber: "3395", origin: "ROW" }, legs)).toBe(firstLands);
    // A flight the lookup does not hold, or the last one it holds, plans nothing.
    expect(nextFlightTurn(T0, { flightNumber: "9999", origin: "ROW" }, legs)).toBeNull();
    expect(
      nextFlightTurn(T0, { flightNumber: "3395", origin: "ROW" }, legs.slice(0, 1))
    ).toBeNull();
  });

  test("a late first flight is never read twice: the turn waits with no check and no slot", async () => {
    const sim = seed({ tails: 1 });
    const [tail] = sim.tails;
    await runDiscoveryBatch(sim.db, 1, sim.deps);
    // The 06:30 is two hours late: the lookup still lists it at 08:30.
    sim.lateUntil.set(`UA3395@${sixThirty}`, firstLands + 2 * HOUR);
    at(firstLands);
    const used = unitedBudgetState(sim.db).used;
    await runDiscoveryBatch(sim.db, 1, sim.deps);
    expect(sim.checks.length).toBe(1);
    expect(skipped).toEqual(["same_departure"]);
    expect(unitedBudgetState(sim.db).used).toBe(used);
    expect(row(sim.db, tail).next_check_after).toBe(firstLands + HOUR);

    await runDiscovery(sim, firstLands + HOUR, firstLands + 3 * HOUR);
    expect(sim.checks.map((c) => [c.flight, (c.at - T0) / HOUR])).toEqual([
      ["UA3395", 0],
      ["UA3396", 4.5],
    ]);
    expect(isCounted(sim.db, tail)).toBe(true);
    sim.db.close();
  });

  test("a first reading another job made, naming its departure, is not held to the daily pace", () => {
    const sim = seed({ tails: 1 });
    const [tail] = sim.tails;
    sim.db
      .query(
        `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, route, tail_confirmed, airline)
         VALUES (?, 'united', ?, 1, 'Starlink', 'UA3395', 'ROW-STL', 1, 'UA')`
      )
      .run(tail, T0 - 3 * HOUR);
    const plane = { tail_number: tail, starlink_status: "unknown" };
    expect(settleReadNotBefore(sim.db, plane, "united", 12 * HOUR, T0)).toBeNull();
    // Inside the hour it is the same look, as before.
    expect(settleReadNotBefore(sim.db, plane, "united", 12 * HOUR, T0 - 2.5 * HOUR)).toBe(
      T0 - 3 * HOUR + 24 * HOUR
    );
    sim.db.close();
  });
});

describe("the two-read rule and the sheet's listed tails stay as they were", () => {
  test("one Starlink reading never counts an unlisted tail", async () => {
    const sim = seed({ tails: 1 });
    const [tail] = sim.tails;
    await runDiscovery(sim, T0, firstLands);
    expect(sim.checks.length).toBe(1);
    expect(row(sim.db, tail).starlink_status).not.toBe("confirmed");
    expect(isCounted(sim.db, tail)).toBe(false);
    sim.db.close();
  });

  test("a sheet-listed tail's first read keeps the listing's daily pace, next flight or not", async () => {
    const sim = seed({ tails: 1 });
    const [tail] = sim.tails;
    sim.db
      .query(
        `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet, airline)
         VALUES ('CRJ-550', 'StrLnk', '100', '2026-12-01', ?, 'SkyWest', 'express', 'UA')`
      )
      .run(tail);
    await runDiscoveryBatch(sim.db, 1, sim.deps);
    expect(sim.checks.length).toBe(1);
    expect(awaitingSecondRead(sim.db, tail)).toBeNull();
    expect(row(sim.db, tail).next_check_after).toBe(T0 + 24 * HOUR);
    await runDiscovery(sim, T0 + DISCOVERY_BEAT, T0 + 20 * HOUR);
    expect(sim.checks.length).toBe(1);
    sim.db.close();
  });
});

/** A reading of another provider `daysAgo` before T0, as a ferry out of the shop reads. */
function readOtherProvider(sim: Sim, tail: string, daysAgo: number): void {
  sim.db
    .query(
      `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, route, tail_confirmed, airline)
       VALUES (?, 'united', ?, 0, 'Viasat', 'UA3910', 'GSO-EWR', 1, 'UA')`
    )
    .run(tail, T0 - daysAgo * DAY);
}

describe("after another provider's reading, the three in a row go on its next flights", () => {
  test("N47340's shape: Viasat on the ferry, then three Starlink readings on three flights the same morning", async () => {
    const sim = seed({ tails: 1 });
    const [tail] = sim.tails;
    readOtherProvider(sim, tail, 1);
    await runDiscovery(sim, T0, T0 + 12 * HOUR);
    expect(sim.checks.map((c) => [c.flight, (c.at - T0) / HOUR])).toEqual([
      ["UA3395", 0],
      ["UA3396", 2.5],
      ["UA3397", 5],
    ]);
    expect(row(sim.db, tail).starlink_status).toBe("confirmed");
    expect(isCounted(sim.db, tail)).toBe(true);
    expect(awaitingSecondRead(sim.db, tail)).toBeNull();
    sim.db.close();
  });

  test("three earlier Viasat readings (N17422's shape): the first Starlink reading settles nothing, the next two still come on its next flights", async () => {
    const sim = seed({ tails: 1 });
    const [tail] = sim.tails;
    for (const d of [3, 9, 19]) readOtherProvider(sim, tail, d);
    sim.db
      .query("UPDATE united_fleet SET starlink_status = 'negative' WHERE tail_number = ?")
      .run(tail);
    await runDiscoveryBatch(sim.db, 1, sim.deps);
    expect(sim.checks.length).toBe(1);
    expect(row(sim.db, tail).starlink_status).toBe("negative");
    expect(awaitingSecondRead(sim.db, tail)?.readAt).toBe(T0);
    expect(row(sim.db, tail).next_check_after).toBe(firstLands);
    await runDiscovery(sim, T0 + DISCOVERY_BEAT, T0 + 12 * HOUR);
    expect(sim.checks.length).toBe(3);
    expect(new Set(sim.checks.map((c) => c.flight)).size).toBe(3);
    expect(isCounted(sim.db, tail)).toBe(true);
    sim.db.close();
  });

  test("a tail that went back to another provider after Starlink keeps the daily pace: no next-flight read at every flip", async () => {
    const sim = seed({ tails: 1 });
    const [tail] = sim.tails;
    const log = sim.db.query(
      `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, route, tail_confirmed, airline)
       VALUES (?, 'united', ?, ?, ?, 'UA3398', 'ROW-STL', 1, 'UA')`
    );
    log.run(tail, T0 - 6 * DAY, 1, "Starlink");
    log.run(tail, T0 - 3 * DAY, 0, "Viasat");
    await runDiscoveryBatch(sim.db, 1, sim.deps);
    expect(sim.checks.length).toBe(1);
    expect(awaitingSecondRead(sim.db, tail)).toBeNull();
    expect(row(sim.db, tail).next_check_after).toBe(T0 + 24 * HOUR);
    sim.db.close();
  });

  test("a late flight is not read twice in the run either", async () => {
    const sim = seed({ tails: 1 });
    const [tail] = sim.tails;
    readOtherProvider(sim, tail, 1);
    await runDiscovery(sim, T0, firstLands);
    // The 09:30 the second reading looked at runs two hours late.
    const second = T0 + 3.5 * HOUR;
    await runDiscovery(sim, firstLands, second);
    expect(sim.checks.map((c) => c.flight)).toEqual(["UA3395", "UA3396"]);
    sim.lateUntil.set(`UA3396@${second}`, T0 + 7 * HOUR);
    await runDiscovery(sim, second, T0 + 12 * HOUR);
    expect(sim.checks.map((c) => c.flight)).toEqual(["UA3395", "UA3396", "UA3397"]);
    expect(skipped).toContain("same_departure");
    sim.db.close();
  });
});

describe("no check is added: the same checks, each as soon or sooner", () => {
  test("40 unlisted tails over 10 days: as many checks as today's pace, none later, the busiest day no higher", async () => {
    const next = seed({ tails: 40, spreadHours: 48 });
    await runDiscovery(next, T0, T0 + 10 * DAY);
    const today = seed({ tails: 40, spreadHours: 48, pickOnly: true });
    await runDiscovery(today, T0, T0 + 10 * DAY);

    expect(next.checks.length).toBe(today.checks.length);
    const startsOf = (s: Sim) => s.checks.map((c) => c.at);
    expect(busiestDay(startsOf(next))).toBeLessThanOrEqual(busiestDay(startsOf(today)));
    expect(busiestDay(startsOf(next))).toBeLessThanOrEqual(UNITED_DAILY_CHECK_BUDGET);
    let hoursSooner = 0;
    for (const tail of next.tails) {
      const a = next.checks.filter((c) => c.tail === tail).map((c) => c.at);
      const b = today.checks.filter((c) => c.tail === tail).map((c) => c.at);
      expect(a.length, tail).toBe(b.length);
      for (let i = 0; i < a.length; i++)
        expect(a[i], `${tail} check ${i + 1}`).toBeLessThanOrEqual(b[i]);
      // The second reading, the one that counts the tail.
      hoursSooner += (b[1] - a[1]) / HOUR;
    }
    expect(hoursSooner / next.tails.length).toBeGreaterThan(12);
    next.db.close();
    today.db.close();
  });

  test("40 unlisted retrofits with a Viasat reading behind them: the same three readings each, none later, the same pace after", async () => {
    const withViasat = (opts: { pickOnly?: boolean }) => {
      const sim = seed({ tails: 40, spreadHours: 48, ...opts });
      for (const tail of sim.tails) readOtherProvider(sim, tail, 2);
      return sim;
    };
    const next = withViasat({});
    await runDiscovery(next, T0, T0 + 10 * DAY);
    const today = withViasat({ pickOnly: true });
    await runDiscovery(today, T0, T0 + 10 * DAY);

    // Readings two and three move from the next two days onto the first, so a
    // day with many such finds is busier; the ceiling still holds every day.
    expect(busiestDay(next.checks.map((c) => c.at))).toBeLessThanOrEqual(UNITED_DAILY_CHECK_BUDGET);
    let hoursSooner = 0;
    for (const tail of next.tails) {
      const a = next.checks.filter((c) => c.tail === tail).map((c) => c.at);
      const b = today.checks.filter((c) => c.tail === tail).map((c) => c.at);
      // Three readings count the tail in both; each comes as soon or sooner.
      for (let i = 0; i < 3; i++) expect(a[i], `${tail} check ${i + 1}`).toBeLessThanOrEqual(b[i]);
      expect(isCounted(next.db, tail), tail).toBe(true);
      // After that, the counted tail's own pace: no reading in between.
      if (a[3] !== undefined && b[3] !== undefined) expect(a[3] - a[2], tail).toBe(b[3] - b[2]);
      hoursSooner += (b[2] - a[2]) / HOUR;
    }
    expect(hoursSooner / next.tails.length).toBeGreaterThan(24);
    next.db.close();
    today.db.close();
  });
});

describe("N581GJ, 5 Dec 2026 (shop-exit replay file)", () => {
  test("first read on UA3395 ROW-STL at 11:25; with a next leg after it lands, counted the same day", async () => {
    const plane = replayPlanes().find((p) => p.tail === "N581GJ");
    expect(plane?.exit_flight).toBe("UA3395");
    expect(plane?.exit_route).toBe("ROW-STL");
    const firstRead = csvUtc(plane?.exit_seen_utc as string);
    // Our recorded count, from the 11 Dec new-tail lag read: the second read
    // came on the daily pace.
    const recordedCount = utc("2026-12-06T10:03:00Z");

    const sim = seed({ tails: 1 });
    const [tail] = sim.tails;
    // The CSV's flight; the legs after it are stand-ins, not the jet's real day.
    const lands = firstRead + 2 * HOUR;
    sim.legs.set(tail, [
      { flight: "UA3395", from: "ROW", to: "STL", departs: firstRead, lands },
      {
        flight: "UA3396",
        from: "STL",
        to: "ORD",
        departs: lands + HOUR,
        lands: lands + 2.5 * HOUR,
      },
    ]);
    sim.db
      .query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?")
      .run(firstRead, tail);
    await runDiscovery(sim, firstRead, lands + DISCOVERY_BEAT);
    expect(sim.checks.map((c) => c.at)).toEqual([firstRead, lands]);
    expect(isCounted(sim.db, tail)).toBe(true);
    expect((recordedCount - lands) / HOUR).toBeGreaterThan(20);
    sim.db.close();
  });
});
