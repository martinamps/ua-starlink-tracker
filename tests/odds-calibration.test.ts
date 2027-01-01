import { describe, expect, spyOn, test } from "bun:test";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { createReaderFactory } from "../src/database/reader";
import type { KeptFlightLeg } from "../src/database/route-flights";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { installChance, projectOdds } from "../src/outlook/odds-ahead";
import {
  type LegDraw,
  NUMBER_POOL_NEAR_DAYS,
  SWAP_POOL_NEAR_DAYS,
  SWAP_POOL_WEIGHT,
  legEstimate,
  numberPoolWeight,
  swapPoolWeight,
  withSwapPool,
} from "../src/scripts/leg-estimate";
import {
  AHEAD_ARMS,
  CALIBRATION_HORIZONS,
  NEAR_POOL_WEIGHTS,
  SHARED_HORIZONS,
  SHARED_POOL_WEIGHTS,
  type ScoredDeparture,
  asLegOnDate,
  bandLabelOf,
  depthOf,
  formatAheadLines,
  formatArmLines,
  formatCalibrationLines,
  formatCoverageLines,
  formatLabelLine,
  formatLeakLines,
  formatNearPoolLines,
  formatOwnLines,
  formatSharedLines,
  formatSplitLines,
  formatTypeLine,
  formatWidebodyLines,
  labelCheck,
  pooledAt,
  replayOdds,
  revisableAt,
  runOddsCalibration,
  tabulate,
  tabulateSplits,
  tabulateTypes,
} from "../src/scripts/odds-calibration";
import {
  oddsReplay,
  predictFlight,
  predictLegOrFlight,
  projectedOdds,
} from "../src/scripts/starlink-predictor";
import { addFleet, addPlane, makeFreshDb, openSnapshot } from "./helpers";

const TAILS = 800;
/** Ten MAX 9s listed a day for the 60 days before today: 600 of 800 now. */
const PER_DAY = 10;
const DAYS_BACK = 60;
const FLIGHTS = 40;

const dayStart = (t: number) => Math.floor(t / DAY_SEC) * DAY_SEC;

/**
 * 800 MAX 9s (the census floor), listed ten a day; UA100 to UA139 fly once a
 * day each, on tails spread across the whole fleet, so the share they fly on
 * Starlink is the fleet's share that day. Relative to the wall clock, because
 * the served model reads its ADS-B window from it.
 */
function seeded(now = unixNow(), firstNumber = 100) {
  const db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  const today = dayStart(now);
  const firstListing = today - DAYS_BACK * DAY_SEC;
  const listed = db.query("UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = ?");
  for (let i = 0; i < TAILS; i++) {
    const tail = `N${1000 + i}`;
    const installedDay = Math.floor(i / PER_DAY);
    const on = installedDay < DAYS_BACK;
    addFleet(db, tail, on ? "confirmed" : "unknown", {
      aircraftType: "Boeing 737 MAX 9",
      verifiedWifi: on ? "Starlink" : null,
    });
    if (on) {
      addPlane(db, tail, "Starlink", { aircraft: "Boeing 737 MAX 9" });
      const found = new Date((firstListing + installedDay * DAY_SEC) * 1000).toISOString();
      listed.run(found.slice(0, 10), tail);
    }
  }
  const draw = db.query(
    "INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen) VALUES (?, ?, ?, ?)"
  );
  for (let d = 89; d >= 1; d--) {
    const t = today - d * DAY_SEC + 8 * 3600;
    for (let k = 0; k < FLIGHTS; k++) {
      // 37 is prime to 800: consecutive slots land far apart in the install order.
      const tail = `N${1000 + (((d * FLIGHTS + k) * 37) % TAILS)}`;
      draw.run(`UA${firstNumber + k}`, tail, t + k * 60, t + k * 60 + 3 * 3600);
    }
  }
  return { db, now, today };
}

/** UA100's SFO-LAX departure `d` days back, as the log held it from the day before, in `table`. */
function logLeg(
  db: ReturnType<typeof makeFreshDb>,
  table: "flight_assignment_log" | "flown_assignments",
  today: number,
  d: number,
  firstSeen?: number
) {
  const t = today - d * DAY_SEC + 8 * 3600;
  db.query(
    `INSERT INTO ${table} (airline, flight_number, dep_date, departure_airport, arrival_airport,
       tail_number, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', 'UA100', ?, 'SFO', 'LAX', ?, ?, ?, ?, ?)`
  ).run(
    new Date(t * 1000).toISOString().slice(0, 10),
    `N${1000 + ((d * FLIGHTS * 37) % TAILS)}`,
    t,
    // A block the seeded three-hour sightings fit from above too.
    t + 12600,
    firstSeen ?? t - DAY_SEC,
    t
  );
}

describe("odds calibration: bands and the install projection", () => {
  test("bands are 20 points wide and both ends close", () => {
    expect(bandLabelOf(0)).toBe("0-20%");
    expect(bandLabelOf(0.1999)).toBe("0-20%");
    expect(bandLabelOf(0.2)).toBe("20-40%");
    expect(bandLabelOf(0.8)).toBe("80-100%");
    expect(bandLabelOf(1)).toBe("80-100%");
  });

  test("a type's chance is its last 30 days of installs as a rate over the planes left", () => {
    const asOf = 100 * DAY_SEC;
    const tails = [
      // B: 10 installed in the 30 days before asOf, 50 without.
      ...Array.from({ length: 10 }, () => ({ family: "B", equippedAt: asOf - 5 * DAY_SEC })),
      ...Array.from({ length: 40 }, () => ({ family: "B", equippedAt: asOf - 90 * DAY_SEC })),
      ...Array.from({ length: 50 }, () => ({ family: "B", equippedAt: null })),
      // C: every plane has it.
      ...Array.from({ length: 5 }, () => ({ family: "C", equippedAt: asOf - DAY_SEC })),
      // D: three without, installing fast: nearly all of them, never more.
      ...Array.from({ length: 30 }, () => ({ family: "D", equippedAt: asOf - DAY_SEC })),
      ...Array.from({ length: 3 }, () => ({ family: "D", equippedAt: null })),
    ];
    const chance = installChance(tails, asOf, 15);
    expect(chance.get("B")).toBeCloseTo(1 - Math.exp(-(10 * 15) / 30 / 50), 10);
    expect(chance.get("C")).toBe(0);
    expect(chance.get("D")).toBeCloseTo(1 - Math.exp(-(30 * 15) / 30 / 3), 10);
    expect(chance.get("D")).toBeLessThan(1);
    // A tail installed after asOf is still without at asOf.
    expect(installChance([{ family: "E", equippedAt: asOf + 1 }], asOf, 15).get("E")).toBe(0);
  });

  test("one family moves the odds by p + (1 − p)·q; none moves nothing", () => {
    const share = new Map([["B", 0.5]]);
    const chance = new Map([["B", 0.1]]);
    expect(projectOdds(0.4, new Map([["B", 3]]), share, chance)).toBeCloseTo(0.4 + 0.6 * 0.1, 10);
    expect(projectOdds(0.4, new Map(), share, chance)).toBe(0.4);
    // A family with every plane equipped has no draws left to gain.
    expect(projectOdds(0.4, new Map([["B", 3]]), new Map([["B", 1]]), chance)).toBe(0.4);
  });
});

describe("odds calibration: the replay", () => {
  test("replayed at now, the odds are the ones served", () => {
    const { db, now } = seeded();
    const reader = createReaderFactory(db)("UA");
    const served = predictLegOrFlight(reader, "UA100", null, null, now);
    const replayed = oddsReplay(reader, now).at(now)("UA100");
    expect(served.method).toBe("flight_history_smoothed");
    expect(replayed.pred).toEqual(served);
    expect([...replayed.families.keys()]).toEqual(["B737-MAX9"]);
    expect(replayed.path).toBe("number");
    expect(oddsReplay(reader, now).at(now)("UA999").path).toBe("cold");
  });

  test("a number flying one leg replays that leg's odds, as served", () => {
    const { db, now, today } = seeded();
    const log = db.query(
      `INSERT INTO flight_assignment_log (airline, flight_number, dep_date, departure_airport, arrival_airport,
         tail_number, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', 'UA100', ?, 'SFO', 'LAX', ?, ?, ?, ?, ?)`
    );
    for (let d = 6; d >= 1; d--) {
      const t = today - d * DAY_SEC + 8 * 3600;
      const date = new Date(t * 1000).toISOString().slice(0, 10);
      // A block the seeded three-hour sightings fit from above too.
      log.run(date, `N${1000 + ((d * FLIGHTS * 37) % TAILS)}`, t, t + 12600, t - DAY_SEC, t);
    }
    const reader = createReaderFactory(db)("UA");
    const served = predictLegOrFlight(reader, "UA100", null, null, now);
    const replay = oddsReplay(reader, now);
    expect(replay.at(now)("UA100").pred).toEqual(served);
    expect(replay.at(now)("UA100").path).toBe("leg");
    // The leg's own weighting, not the number's: the leg path was taken.
    expect(served.probability).not.toBeCloseTo(predictFlight(reader, "UA100").probability, 6);

    // Three weeks back the log held none of these departures: the number's own
    // history priced it then, from the draws before then alone.
    const asOf = today - 21 * DAY_SEC;
    const then = replay.at(asOf, () => false)("UA100");
    expect(then.path).toBe("number");
    expect(then.pred.probability).toBeLessThan(served.probability);
    expect(then.pred.n_observations).toBeLessThan(served.n_observations);
  });

  test("each ask reads the legs the log held then, the weeks moved to flown_assignments included", () => {
    const { db, now, today } = seeded();
    for (let d = 30; d >= 23; d--) logLeg(db, "flown_assignments", today, d);
    // Logged only after the ask two weeks back: not a leg it could read.
    logLeg(db, "flown_assignments", today, 15, now);
    for (let d = 6; d >= 1; d--) logLeg(db, "flight_assignment_log", today, d);
    const replay = oddsReplay(createReaderFactory(db)("UA"), now);

    // The week before the run holds the leg, as it did for every ask before.
    expect(replay.loggedPairs("UA100", now)).toBe(1);
    // Three weeks back the log held the week since moved to flown_assignments.
    const three = today - 21 * DAY_SEC;
    expect(replay.loggedPairs("UA100", three)).toBe(1);
    const legThen = replay.at(three, () => false)("UA100");
    expect(legThen.path).toBe("leg");
    expect(legThen.asLeg).toBeNull();
    // Two weeks back its week held no departure of the number it had seen by
    // then: the number's own history, with the candidate beside it.
    const two = today - 14 * DAY_SEC;
    expect(replay.loggedPairs("UA100", two)).toBe(0);
    const numberThen = replay.at(two, () => false)("UA100");
    expect(numberThen.path).toBe("number");
    expect(numberThen.asLeg).not.toBeNull();
    // Every number the log never held keeps its own history.
    expect(replay.at(three, () => false)("UA101").path).toBe("number");
    // The kept log starts at its first whole day: an ask needs its week from there on.
    expect(replay.keptFrom).toBe(
      new Date((today - 30 * DAY_SEC) * 1000).toISOString().slice(0, 10)
    );
    expect(replay.rebuilds(today - 23 * DAY_SEC)).toBe(true);
    expect(replay.rebuilds(today - 24 * DAY_SEC)).toBe(false);
  });

  test("an ask whose week the kept log no longer holds whole is left out, and counted", async () => {
    const { db, now, today } = seeded();
    for (let d = 12; d >= 8; d--) logLeg(db, "flown_assignments", today, d);
    for (let d = 7; d >= 1; d--) logLeg(db, "flight_assignment_log", today, d);
    const run = await replayOdds(db, "UA", now);
    // At 3 days only the asks 4 and 5 days back have their week (11 or 12 days back on) kept;
    // at 2 days the ask 3 days back too.
    expect(run.coverage).toEqual([
      { horizon: 2, departures: 14 * FLIGHTS, replayed: 3 * FLIGHTS },
      { horizon: 3, departures: 14 * FLIGHTS, replayed: 2 * FLIGHTS },
      { horizon: 7, departures: 14 * FLIGHTS, replayed: 0 },
      { horizon: 14, departures: 14 * FLIGHTS, replayed: 0 },
      { horizon: 21, departures: 14 * FLIGHTS, replayed: 0 },
    ]);
    expect(run.departures).toHaveLength(5 * FLIGHTS);
    expect(run.departures.every((d) => d.horizon === 2 || d.horizon === 3)).toBe(true);
    const keptFrom = new Date((today - 12 * DAY_SEC) * 1000).toISOString().slice(0, 10);
    expect(run.keptFrom).toBe(keptFrom);
    expect(formatCoverageLines("UA", run)).toEqual([
      `odds-calibration-coverage UA 2d departures=560 replayed=120 kept_from=${keptFrom}`,
      `odds-calibration-coverage UA 3d departures=560 replayed=80 kept_from=${keptFrom}`,
      `odds-calibration-coverage UA 7d departures=560 replayed=0 kept_from=${keptFrom}`,
      `odds-calibration-coverage UA 14d departures=560 replayed=0 kept_from=${keptFrom}`,
      `odds-calibration-coverage UA 21d departures=560 replayed=0 kept_from=${keptFrom}`,
    ]);
    // UA100 flew its leg in each kept week; the rest kept their own history.
    const ua100 = run.departures.filter((d) => d.flightNumber === "UA100");
    expect(ua100.map((d) => d.path)).toEqual(["leg", "leg", "leg", "leg", "leg"]);
    expect(ua100.every((d) => d.legsAtRun && d.asLeg === null)).toBe(true);
    const rest = run.departures.filter((d) => d.flightNumber !== "UA100");
    expect(rest.every((d) => d.path === "number" && !d.legsAtRun && d.asLeg !== null)).toBe(true);
  });

  test("the leak split reads the log as it stood at each ask, never as it stands at the run", async () => {
    const { db, now, today } = seeded();
    // `slot` minutes after the seeded 08:00 departure, on that slot's seeded tail.
    const log = (
      table: "flight_assignment_log" | "flown_assignments",
      flight: string,
      d: number,
      opts: { firstSeen?: number; to?: string; slot: number }
    ) => {
      const t = today - d * DAY_SEC + 8 * 3600 + opts.slot * 60;
      db.query(
        `INSERT INTO ${table} (airline, flight_number, dep_date, departure_airport, arrival_airport,
           tail_number, departure_time, arrival_time, first_seen, last_seen)
         VALUES ('UA', ?, ?, 'SFO', ?, ?, ?, ?, ?, ?)`
      ).run(
        flight,
        new Date(t * 1000).toISOString().slice(0, 10),
        opts.to ?? "LAX",
        `N${1000 + (((d * FLIGHTS + opts.slot) * 37) % TAILS)}`,
        t,
        t + 12600,
        opts.firstSeen ?? t - DAY_SEC,
        t
      );
    };
    // UA101 flew its leg every day for a month: every ask's week is kept.
    for (let d = 30; d >= 8; d--) log("flown_assignments", "UA101", d, { slot: 1 });
    for (let d = 7; d >= 1; d--) log("flight_assignment_log", "UA101", d, { slot: 1 });
    // UA100 first logged six days back, each row the day before it flew.
    for (let d = 6; d >= 1; d--) log("flight_assignment_log", "UA100", d, { slot: 0 });
    // UA102 dated two days back but first seen at the run (a late lookup).
    log("flight_assignment_log", "UA102", 2, { firstSeen: now, slot: 2 });
    // UA103 on two pairs: some asks held its legs and still priced the number.
    for (let d = 6; d >= 1; d--) {
      log("flight_assignment_log", "UA103", d, { slot: 3, to: d % 2 ? "LAX" : "SEA" });
    }
    const run = await replayOdds(db, "UA", now);
    const of = (flight: string, horizon?: number) =>
      run.departures.filter(
        (d) => d.flightNumber === flight && (horizon === undefined || d.horizon === horizon)
      );

    // A leg path read its legs at the ask: the split there always says so.
    const onLegs = run.departures.filter((d) => d.path === "leg" || d.path === "pooled_legs");
    expect(onLegs.length).toBeGreaterThan(0);
    expect(onLegs.every((d) => d.legsAtAsk)).toBe(true);
    expect(of("UA101").every((d) => d.path === "leg" && d.legsAtAsk && d.legsAtRun)).toBe(true);

    // At 7 and 14 days every ask came before UA100's first row: no leg then,
    // though the run's week holds one.
    for (const horizon of [7, 14]) {
      const ds = of("UA100", horizon);
      expect(ds.length).toBeGreaterThan(0);
      expect(ds.every((d) => d.path === "number" && !d.legsAtAsk && d.legsAtRun)).toBe(true);
    }
    // At 3 days the asks after its first rows read them, and only those.
    const three = of("UA100", 3);
    expect(three.some((d) => d.legsAtAsk)).toBe(true);
    expect(three.some((d) => !d.legsAtAsk)).toBe(true);
    expect(three.every((d) => d.legsAtAsk === (d.path === "leg"))).toBe(true);
    // A row dated before an ask but first seen after it counts at no ask.
    expect(of("UA102").every((d) => !d.legsAtAsk && d.legsAtRun)).toBe(true);
    // A leg the ask held that priced nothing: the number path, legs at the ask.
    expect(of("UA103").some((d) => d.path === "number" && d.legsAtAsk)).toBe(true);

    // The lines: at 7 days no number-path departure had a leg at its ask,
    // while the run's week holds one for UA100 and UA102.
    const seven = run.departures.filter((d) => d.horizon === 7 && d.path === "number");
    const lines = formatLeakLines("UA", run.departures);
    const line = (prefix: string) => lines.find((l) => l.startsWith(prefix));
    expect(line("odds-calibration-leak UA mainline 7d all path=number legs_at_ask=yes")).toBe(
      undefined
    );
    expect(line("odds-calibration-leak UA mainline 7d all path=number legs_at_ask=no")).toContain(
      ` n=${seven.length} `
    );
    const atRun = seven.filter((d) => d.legsAtRun).length;
    expect(atRun).toBe(of("UA100", 7).length + of("UA102", 7).length + of("UA103", 7).length);
    expect(line("odds-calibration-leak UA mainline 7d path=number legs_at_run=yes")).toContain(
      ` n=${atRun} `
    );
  });

  test("the candidate prices the number's own departures as a leg's are, with no United.com check", () => {
    const { db, now, today } = seeded();
    const before = oddsReplay(createReaderFactory(db)("UA"), now).at(now)("UA100");
    expect(before.path).toBe("number");
    const own = before.asLeg;
    if (!own) throw new Error("no candidate");
    // Checks of a Starlink plane on the number: the served history reads them,
    // the candidate reads only the departures the sweep saw.
    const check = db.query(
      `INSERT INTO starlink_verification_log
         (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, error,
          tail_confirmed, airline)
       VALUES ('N1000', 'united', ?, 1, 'Starlink', 'UA100', NULL, 1, 'UA')`
    );
    for (let d = 1; d <= 20; d++) check.run(today - d * DAY_SEC + 9 * 3600);
    const after = oddsReplay(createReaderFactory(db)("UA"), now).at(now)("UA100");
    expect(after.raw).toBeGreaterThan(before.raw);
    expect(after.asLeg).toEqual(own);
    // Before the pool, it is the leg estimate over every departure the sweep
    // saw the number fly, at the leg weighting, smoothed toward its type's share.
    const draws: LegDraw[] = [];
    for (let d = 89; d >= 1; d--) {
      const i = (d * FLIGHTS * 37) % TAILS;
      draws.push({
        t: today - d * DAY_SEC + 8 * 3600,
        tail: `N${1000 + i}`,
        equipped: Math.floor(i / PER_DAY) < DAYS_BACK,
        family: "B737-MAX9",
        type: "Boeing 737 MAX 9",
        source: "adsb",
      });
    }
    const share = (DAYS_BACK * PER_DAY) / TAILS;
    expect(own.raw).toBeCloseTo(legEstimate(draws, () => share, now).probability ?? -1, 10);
    // The pool moves the candidate as it moves the served figure.
    expect(own.probability).not.toBe(own.raw);
  });

  test("the candidate as a dated answer leans on its pool at the number's weight, never a leg's", () => {
    const { db, now, today } = seeded();
    const odds = oddsReplay(createReaderFactory(db)("UA"), now).at(today - 10 * DAY_SEC)("UA101");
    expect(odds.path).toBe("number");
    const own = odds.asLeg;
    const pools = odds.pools;
    if (!own || !pools) throw new Error("no candidate or no pool");
    expect([...own.families.keys()]).toEqual(["B737-MAX9"]);
    const share = new Map([["B737-MAX9", 0.5]]);
    const none = new Map<string, number>();
    // Today, with no installs ahead: the candidate the arms lines score, at SWAP_POOL_WEIGHT.
    expect(asLegOnDate(odds, share, none, 0)).toBeCloseTo(own.probability, 12);
    // Three days out the pool weighs 0.15: the candidate's own figure re-mixed there.
    expect(numberPoolWeight(3)).toBe(0.15);
    const at15 = withSwapPool(own.raw, own.families, pools.poolOf, 0.15);
    expect(asLegOnDate(odds, share, none, 3)).toBeCloseTo(at15, 12);
    expect(at15).not.toBeCloseTo(own.probability, 4);
    // projectedOdds would have leaned it on 0.4: it gives a leg-priced figure swapPoolWeight.
    const asPrediction = { ...odds.pred, probability: own.probability };
    expect(projectedOdds(asPrediction, own.families, share, none, pools, 3)).toBeCloseTo(
      own.probability,
      12
    );
    // Installs ahead lift it; at a week the weight is back at 0.4.
    const chance = new Map([["B737-MAX9", 0.1]]);
    expect(asLegOnDate(odds, share, chance, 3) ?? 0).toBeGreaterThan(at15);
    expect(asLegOnDate(odds, share, none, SWAP_POOL_NEAR_DAYS)).toBeCloseTo(own.probability, 12);
    expect(asLegOnDate({ ...odds, asLeg: null }, share, chance, 3)).toBeNull();
  });

  test("the own lines score the dated candidate beside the dated figure served, per days ahead and per day", async () => {
    const { db, now, today } = seeded();
    // UA100 flies a logged leg: its asks leave the number path. The kept log
    // reaches 30 days back, so the asks up to 23 days back are rebuilt.
    for (let d = 30; d >= 8; d--) logLeg(db, "flown_assignments", today, d);
    for (let d = 7; d >= 1; d--) logLeg(db, "flight_assignment_log", today, d);
    const run = await replayOdds(db, "UA", now);
    const onPath = run.departures.filter((d) => d.path === "number");
    expect(onPath.length).toBeGreaterThan(0);
    for (const d of run.departures) {
      expect(d.asLegDated === null).toBe(d.asLeg === null);
      if (d.asLegDated !== null) {
        expect(d.asLegDated).toBeGreaterThanOrEqual(0);
        expect(d.asLegDated).toBeLessThanOrEqual(1);
      }
    }
    // A week out both lean on the pool at 0.4: the dated candidate moves only by installs.
    for (const d of onPath.filter((x) => x.horizon === SWAP_POOL_NEAR_DAYS)) {
      expect(d.asLegDated ?? 0).toBeGreaterThanOrEqual((d.asLeg ?? 0) - 1e-12);
    }
    const lines = formatOwnLines("UA", run.departures);
    const near = formatNearPoolLines("UA", run.departures);
    for (const h of CALIBRATION_HORIZONS) {
      const ds = onPath.filter((d) => d.horizon === h);
      const weight = numberPoolWeight(h).toFixed(2);
      const head = `odds-calibration-own UA mainline ${h}d all path=number legs_at_ask=all`;
      const served = lines.filter((l) => l.startsWith(`${head} arm=served weight=${weight} `));
      expect(served).toHaveLength(1);
      expect(served[0]).toContain(` n=${ds.length} `);
      // The served arm is the near-pool lines' served figure.
      const brier = / brier=(\S+)/.exec(served[0])?.[1];
      expect(
        near.some(
          (l) =>
            l.startsWith(
              `odds-calibration-near-pool UA mainline ${h}d all path=number weight=served `
            ) && l.endsWith(` brier=${brier}`)
        )
      ).toBe(true);
      const priced = ds.filter((d) => d.asLegDated !== null).length;
      expect(
        lines.filter(
          (l) =>
            l.startsWith(`${head} arm=candidate weight=${weight} `) &&
            l.endsWith(` priced=${priced}`)
        )
      ).toHaveLength(1);
      // One day line per departure day and group, holding each departure once.
      for (const group of ["all", "no"]) {
        const days = lines.filter(
          (l) =>
            l.startsWith(`odds-calibration-own-day UA mainline ${h}d day=`) &&
            l.includes(` legs_at_ask=${group} `)
        );
        const keep = (d: ScoredDeparture) => group === "all" || !d.legsAtAsk;
        expect(days).toHaveLength(new Set(ds.filter(keep).map((d) => d.day)).size);
        expect(days.reduce((n, l) => n + Number(/ n=(\d+)/.exec(l)?.[1]), 0)).toBe(
          ds.filter(keep).length
        );
      }
      expect(
        lines.some(
          (l) => l.includes(` ${h}d `) && l.includes("legs_at_ask=yes") && l.includes("-day ")
        )
      ).toBe(false);
    }
  });

  test("odds priced days ahead run low by the installs in between; the projection closes it", async () => {
    const { db, now } = seeded();
    const run = await replayOdds(db, "UA", now);
    for (const h of CALIBRATION_HORIZONS) {
      expect(run.departures.filter((d) => d.horizon === h)).toHaveLength(14 * FLIGHTS);
    }
    expect(run.departures.every((d) => d.subfleet === "mainline")).toBe(true);

    const all = (h: number) => {
      const row = run.rows.find((r) => r.subfleet === "mainline" && r.horizon === h);
      if (!row) throw new Error(`no row for ${h}d`);
      return row.all;
    };
    const gaps = CALIBRATION_HORIZONS.map((h) => all(h).flown - all(h).shown);
    for (let i = 1; i < gaps.length; i++) expect(gaps[i]).toBeGreaterThan(gaps[i - 1]);
    // 10 installs a day across 800 planes: 1.25 points a day.
    expect(gaps[CALIBRATION_HORIZONS.indexOf(14)]).toBeGreaterThan(0.12);
    expect(gaps[CALIBRATION_HORIZONS.indexOf(14)]).toBeLessThan(0.23);
    for (const h of CALIBRATION_HORIZONS) {
      expect(Math.abs(all(h).flown - all(h).projected)).toBeLessThan(0.05);
      expect(Math.abs(all(h).flown - all(h).projected)).toBeLessThan(
        Math.abs(all(h).flown - all(h).shown)
      );
      // Two days carry 2.5 points of installs here, about what re-mixing the
      // pool at the number's lighter weight moves: the mean lands nearer, the
      // score need not. From 3 days the installs outweigh it.
      if (h >= NUMBER_POOL_NEAR_DAYS) expect(all(h).projectedBrier).toBeLessThan(all(h).brier);
    }
    expect(run.rows.find((r) => r.subfleet === "express" && r.horizon === 3)?.all.n).toBe(0);

    // One type, one path: every departure flew a type its price drew.
    expect(run.departures.every((d) => d.path === "number" && d.pricedType === "B737-MAX9")).toBe(
      true
    );
    expect(run.departures.every((d) => d.onType)).toBe(true);
    const splits = tabulateSplits(run.departures);
    expect(splits.rows.map((r) => r.subfleet)).toEqual(
      Array(CALIBRATION_HORIZONS.length).fill("mainline")
    );
    for (const row of splits.rows) {
      expect(row.paths.reduce((n, p) => n + p.cell.n, 0)).toBe(14 * FLIGHTS);
      expect(row.depths.reduce((n, p) => n + p.cell.n, 0)).toBe(14 * FLIGHTS);
      expect(row.types.map((t) => t.type)).toEqual(["B737-MAX9"]);
      expect(row.types[0].cell.offType).toBe(0);
      expect(row.types[0].cell.tails).toBeGreaterThan(FLIGHTS);
    }
    // The listing is the only label here, so the log and the listing agree.
    expect(run.labels?.every((l) => l.logOnUnlisted === 0 && l.logOffListed === 0)).toBe(true);
    // Every departure flew a MAX 9: its type rows are the mainline rows.
    expect(run.types.map((t) => t.family)).toEqual(CALIBRATION_HORIZONS.map(() => "B737-MAX9"));
    for (const t of run.types) expect(t.all).toEqual(all(t.horizon));

    // A number's own figure leans on its pool less a few days out, as much at
    // a week, and more further out, so figures off their pool move but at a week.
    for (const d of run.departures) {
      if (d.horizon === SWAP_POOL_NEAR_DAYS) expect(d.projected).toBe(d.fixed);
    }
    for (const h of [NUMBER_POOL_NEAR_DAYS, 14]) {
      expect(run.departures.some((d) => d.horizon === h && d.projected !== d.fixed)).toBe(true);
    }
    // The near-pool arms: the number path's dated figure at each weight, the
    // served weight's arm the served figure.
    for (const d of run.departures) {
      expect(d.nearPoolArms).toHaveLength(NEAR_POOL_WEIGHTS.length);
      const i = NEAR_POOL_WEIGHTS.indexOf(SWAP_POOL_WEIGHT);
      if (d.horizon === SWAP_POOL_NEAR_DAYS) expect(d.nearPoolArms[i]).toBeCloseTo(d.projected, 12);
      expect(d.nearPoolArms[i]).toBeCloseTo(d.fixed, 12);
    }
    const near = formatNearPoolLines("UA", run.departures);
    for (const h of CALIBRATION_HORIZONS) {
      for (const weight of ["served", ...NEAR_POOL_WEIGHTS.map((w) => w.toFixed(1))]) {
        const head = `odds-calibration-near-pool UA mainline ${h}d all path=number weight=${weight} n=${14 * FLIGHTS} `;
        expect(near.filter((l) => l.startsWith(head))).toHaveLength(1);
      }
    }
    // The ahead lines: each arm's own figure, one line for all per days ahead.
    const ahead = formatAheadLines("UA", run.departures);
    for (const arm of AHEAD_ARMS) {
      for (const h of CALIBRATION_HORIZONS) {
        const head = `odds-calibration-ahead UA mainline ${h}d all arm=${arm} n=${14 * FLIGHTS} `;
        expect(ahead.filter((l) => l.startsWith(head))).toHaveLength(1);
      }
    }
  });

  test("an Express departure's projected arm is its shown figure, as its dated answer is", async () => {
    const { db, now } = seeded(unixNow(), 5100);
    const run = await replayOdds(db, "UA", now);
    expect(run.departures.length).toBe(CALIBRATION_HORIZONS.length * 14 * FLIGHTS);
    expect(run.departures.every((d) => d.subfleet === "express")).toBe(true);
    for (const d of run.departures) expect(d.projected).toBe(d.shown);
    // The odds still run low by the installs in between: only the arm is held.
    const row = run.rows.find((r) => r.subfleet === "express" && r.horizon === 14);
    expect((row?.all.flown ?? 0) - (row?.all.shown ?? 0)).toBeGreaterThan(0.12);
  });

  test("the daily run logs the splits beside the table and leaves its numbers alone", async () => {
    const { db, now } = seeded();
    const run = await runOddsCalibration(db, "UA", now);
    const again = await replayOdds(db, "UA", now);
    expect(run.rows).toEqual(again.rows);
  });

  test("widebody departures, by the number's last seven as of the ask", async () => {
    const { db, now, today } = seeded();
    // One 787 of four with Starlink. UA900 flew it on every third day, UA901
    // never, UA902 has too few departures behind it, and UA903 took over the
    // plane yesterday, which no ask before that could know.
    for (const [i, tail] of ["N901WB", "N902WB", "N903WB", "N904WB"].entries()) {
      addFleet(db, tail, i === 0 ? "confirmed" : "negative", { aircraftType: "Boeing 787-9" });
      if (i === 0) addPlane(db, tail, "Starlink", { aircraft: "Boeing 787-9" });
    }
    const draw = db.query(
      "INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen) VALUES (?, ?, ?, ?)"
    );
    const fly = (fn: string, tail: string, d: number, hour: number) => {
      const t = today - d * DAY_SEC + hour * 3600;
      draw.run(fn, tail, t, t + 9 * 3600);
    };
    for (let d = 60; d >= 1; d--) {
      fly("UA900", d % 3 === 0 ? "N901WB" : "N902WB", d, 9);
      fly("UA901", "N903WB", d, 10);
      if (d <= 4) fly("UA902", "N904WB", d, 11);
      fly("UA903", d === 1 ? "N901WB" : "N904WB", d, 12);
    }
    const { departures } = await replayOdds(db, "UA", now);
    const at3 = departures.filter((d) => d.horizon === 3 && d.lastWidebodies !== undefined);
    const lastOf = (fn: string) =>
      new Set(at3.filter((d) => d.flightNumber === fn).map((d) => d.lastWidebodies));
    expect([...lastOf("UA900")].sort()).toEqual([2, 3]);
    expect([...lastOf("UA901")]).toEqual([0]);
    expect([...lastOf("UA902")]).toEqual([null]);
    expect([...lastOf("UA903")]).toEqual([0]);
    // A narrowbody's departure is in none of them.
    expect(departures.some((d) => d.family === "B737-MAX9" && "lastWidebodies" in d)).toBe(false);

    const lines = formatWidebodyLines("UA", departures);
    for (const line of lines) {
      expect(line).toMatch(
        /^odds-calibration-widebody UA \d+d last7=(any|none|1-2|3\+|short) n=\d+ numbers=\d+ shown=[\d.]+% dated=[\d.]+% flown=[\d.]+% gap=[+-][\d.]+pt dated_gap=[+-][\d.]+pt$/
      );
    }
    const n = (group: string) =>
      Number(lines.find((l) => l.includes(` 3d last7=${group} `))?.match(/ n=(\d+)/)?.[1] ?? 0);
    expect(n("none") + n("1-2") + n("3+") + n("short")).toBe(n("any"));
    expect(n("any")).toBe(at3.length);
    const three = at3.filter((d) => d.lastWidebodies === 3);
    expect(lines.find((l) => l.includes(" 3d last7=3+ "))).toContain(
      `flown=${((three.filter((d) => d.flown).length / three.length) * 100).toFixed(1)}%`
    );
    db.close();
  });

  test("the daily run pauses between its summaries", async () => {
    const { db, now } = seeded();
    const summaries = {
      types: "odds-calibration UA B737-MAX9",
      table: "odds-calibration UA ",
      split: "odds-calibration-split",
      raw: "odds-calibration-raw",
      ahead: "odds-calibration-ahead",
      arms: "odds-calibration-arms",
      pool: "odds-calibration-near-pool",
      sightings: "leg sightings",
    };
    const heldTogether: string[][] = [];
    let since = new Set<string>();
    let running = true;
    const eachTurn = () => {
      if (since.size) heldTogether.push([...since]);
      since = new Set();
      if (running) setImmediate(eachTurn);
    };
    setImmediate(eachTurn);
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      const of = Object.entries(summaries).find(([, head]) => String(line).includes(head));
      if (of) since.add(of[0]);
    });
    try {
      await runOddsCalibration(db, "UA", now);
      await new Promise((done) => setTimeout(done, 5));
    } finally {
      running = false;
      log.mockRestore();
    }
    // Every summary is logged, and the loop turns after each.
    expect(heldTogether).toEqual([
      ["table"],
      ["types"],
      ["split"],
      ["raw"],
      ["ahead"],
      ["arms"],
      ["pool"],
      ["sightings"],
    ]);
  });

  test("the replay reads the checks and the kept log once, with a pause after each table", async () => {
    const { db, now, today } = seeded();
    for (let d = 1; d <= 45; d++) logLeg(db, "flown_assignments", today, d);
    const tables = {
      checks: /has_starlink, checked_at\s+FROM starlink_verification_log/,
      draws: /landed_at\s+FROM adsb_flight_draws WHERE first_seen >= \?$/,
      kept: /FROM flown_assignments/,
    };
    const readTogether: string[][] = [];
    let since: string[] = [];
    let running = true;
    const eachTurn = () => {
      if (since.length) readTogether.push(since);
      since = [];
      if (running) setImmediate(eachTurn);
    };
    setImmediate(eachTurn);
    const query = db.query.bind(db);
    const spy = spyOn(db, "query").mockImplementation(((sql: string) => {
      const of = Object.entries(tables).find(([, read]) => read.test(sql.trim()));
      if (of) since.push(of[0]);
      return query(sql);
    }) as typeof db.query);
    try {
      expect((await replayOdds(db, "UA", now)).departures.length).toBeGreaterThan(0);
      await new Promise((done) => setTimeout(done, 5));
    } finally {
      running = false;
      spy.mockRestore();
    }
    // The first read of the draws is the departures to score.
    expect(readTogether).toEqual([["draws"], ["checks"], ["draws"], ["kept"]]);
  });

  test("no replay outside United, whose sweep and model it reads", async () => {
    const { db, now } = seeded();
    expect(await replayOdds(db, "AS", now)).toEqual({ departures: [], rows: [], types: [] });
  });

  test("runs on the snapshot without error", async () => {
    const run = await replayOdds(openSnapshot(), "UA");
    expect(run.rows).toHaveLength(3 * CALIBRATION_HORIZONS.length);
    for (const d of run.departures) {
      expect(d.shown).toBeGreaterThanOrEqual(0);
      expect(d.shown).toBeLessThanOrEqual(1);
      expect(d.fixed).toBeGreaterThanOrEqual(d.shown);
      expect(d.fixed).toBeLessThanOrEqual(1);
      expect(d.projected).toBeGreaterThanOrEqual(0);
      expect(d.projected).toBeLessThanOrEqual(1);
      // At a week the pool keeps its weight on every path: the two arms are one.
      if (d.horizon === SWAP_POOL_NEAR_DAYS) expect(d.projected).toBe(d.fixed);
      if (d.path !== "number") expect(d.nearPoolArms).toHaveLength(0);
    }
  });
});

describe("odds calibration: what a band is made of", () => {
  const dep = (over: Partial<ScoredDeparture> & { tail?: string }) => ({
    flightNumber: "UA1",
    subfleet: "mainline" as const,
    horizon: 3,
    shown: 0.85,
    projected: 0.86,
    flown: 1 as 0 | 1,
    path: "leg" as const,
    pricedType: "B737-800",
    onType: true,
    draws: 12,
    raw: 0.85,
    fixed: 0.86,
    asLeg: null,
    asLegRaw: null,
    asLegDated: null,
    legsAtAsk: true,
    legsAtRun: true,
    tail: "N1",
    ...over,
  });

  test("a band splits by path, with the swaps to types the price never drew counted apart", () => {
    const ds = [
      dep({ tail: "N1" }),
      dep({ tail: "N2", flown: 0, onType: false }),
      dep({ tail: "N3", flown: 0 }),
      dep({ tail: "N4" }),
      dep({ path: "number", shown: 0.05, flown: 1, onType: false, pricedType: "B787", draws: 40 }),
    ];
    const [row] = tabulateSplits(ds).rows;
    expect(row.subfleet).toBe("mainline");
    expect(row.horizon).toBe(3);
    const leg = row.paths.find((p) => p.path === "leg" && p.band === "80-100%");
    expect(leg?.cell.n).toBe(4);
    expect(leg?.cell.flown).toBe(0.5);
    expect(leg?.cell.offType).toBe(0.25);
    expect(leg?.cell.onTypeFlown).toBeCloseTo(2 / 3, 10);
    expect(leg?.cell.tails).toBe(4);
    // Types need TYPE_LINE_MIN departures for a line.
    expect(row.types).toEqual([]);

    const lines = formatSplitLines("UA", row);
    expect(lines).toEqual([
      "odds-calibration-split UA mainline 3d 0-20% path=number n=1 shown=5.0% flown=100.0% gap=+95.0pt off_type=100.0% on_type_flown=0.0% tails=1",
      "odds-calibration-split UA mainline 3d 80-100% path=leg n=4 shown=85.0% flown=50.0% gap=-35.0pt off_type=25.0% on_type_flown=66.7% tails=4",
      "odds-calibration-depth UA mainline 3d 0-20% draws=30+ n=1 shown=5.0% flown=100.0% gap=+95.0pt off_type=100.0% on_type_flown=0.0% tails=1",
      "odds-calibration-depth UA mainline 3d 80-100% draws=10-29 n=4 shown=85.0% flown=50.0% gap=-35.0pt off_type=25.0% on_type_flown=66.7% tails=4",
    ]);
    expect([0, 9, 10, 29, 30, 500].map(depthOf)).toEqual([
      "0-9",
      "0-9",
      "10-29",
      "10-29",
      "30+",
      "30+",
    ]);
  });

  test("a priced type with enough departures gets its own line", () => {
    const ds = Array.from({ length: 120 }, (_, i) =>
      dep({ tail: `N${i % 30}`, pricedType: "B737 MAX 9", flown: i % 2 === 0 ? 1 : 0 })
    );
    const [row] = tabulateSplits(ds).rows;
    expect(formatSplitLines("UA", row).at(-1)).toBe(
      "odds-calibration-type UA mainline 3d B737_MAX_9 n=120 shown=85.0% flown=50.0% gap=-35.0pt off_type=0.0%"
    );
  });

  test("tail labels: the newest check before the cutoff against the listing", () => {
    const listedAt = new Map([
      ["N1", 50],
      ["N2", 200],
    ]);
    const equippedBy = (tail: string, at: number) =>
      (listedAt.get(tail) ?? Number.POSITIVE_INFINITY) <= at;
    const obs = [
      // N1 listed at 50, last checked off at 40: the log calls a listed plane off.
      { tail_number: "N1", has_starlink: 0, checked_at: 40 },
      // N2 checked on at 90, listed only at 200: on in the log, unlisted at 100.
      { tail_number: "N2", has_starlink: 1, checked_at: 90 },
      // N3 never listed, newest check off; an older check on is overruled.
      { tail_number: "N3", has_starlink: 1, checked_at: 10 },
      { tail_number: "N3", has_starlink: 0, checked_at: 20 },
      // A check after the cutoff is not known then.
      { tail_number: "N4", has_starlink: 1, checked_at: 150 },
    ];
    const l = labelCheck(obs, ["N1", "N2", "N3", "N4", "N5"], equippedBy, 100);
    expect(l).toEqual({ asOf: 100, checked: 3, logOnUnlisted: 1, logOffListed: 1 });
    expect(formatLabelLine("UA", { ...l, asOf: 20 * DAY_SEC })).toBe(
      "odds-calibration-labels UA asof=1970-01-21 checked=3 log_on_unlisted=1 log_off_listed=1"
    );
  });
});

describe("odds calibration: the log lines", () => {
  test("one line per band and one for all, with the gap signed", () => {
    const rows = tabulate([
      {
        flightNumber: "UA1",
        subfleet: "mainline",
        family: "B737-MAX9",
        horizon: 14,
        shown: 0.5,
        projected: 0.55,
        flown: 1,
      },
      {
        flightNumber: "UA1",
        subfleet: "mainline",
        family: "B737-MAX9",
        horizon: 14,
        shown: 0.5,
        projected: 0.55,
        flown: 0,
      },
      {
        flightNumber: "UA2",
        subfleet: "mainline",
        family: "B757",
        horizon: 14,
        shown: 0.1,
        projected: 0.1,
        flown: 0,
      },
    ]);
    const row = rows.find((r) => r.subfleet === "mainline" && r.horizon === 14);
    if (!row) throw new Error("no row");
    expect(row.bands.map((b) => b.band)).toEqual(["0-20%", "40-60%"]);
    const lines = formatCalibrationLines("UA", row);
    expect(lines).toEqual([
      "odds-calibration UA mainline 14d 0-20% n=1 shown=10.0% flown=0.0% gap=-10.0pt projected=10.0%",
      "odds-calibration UA mainline 14d 40-60% n=2 shown=50.0% flown=50.0% gap=+0.0pt projected=55.0%",
      expect.stringMatching(
        /^odds-calibration UA mainline 14d all n=3 shown=36\.7% flown=33\.3% gap=-3\.3pt brier=0\.\d{4} projected_gap=-6\.7pt projected_brier=0\.\d{4}$/
      ),
    ]);
    expect(rows.find((r) => r.subfleet === "all" && r.horizon === 14)?.all.n).toBe(3);
  });

  test("the ahead lines band each arm by its own figure", () => {
    const departure = (fixed: number, projected: number, flown: 0 | 1) => ({
      flightNumber: "UA1",
      subfleet: "mainline" as const,
      family: "B737-800",
      horizon: 14,
      shown: 0.9,
      projected,
      fixed,
      flown,
      path: "number" as const,
      pricedType: "B737-800",
      onType: true,
      draws: 30,
      raw: 0.95,
    });
    const lines = formatAheadLines("UA", [
      departure(0.9, 0.7, 1),
      departure(0.9, 0.7, 0),
      { ...departure(0.1, 0.1, 0), subfleet: "express" as const },
    ]);
    expect(lines).toEqual([
      "odds-calibration-ahead UA mainline 14d 80-100% arm=fixed n=2 shown=90.0% flown=50.0% gap=-40.0pt",
      "odds-calibration-ahead UA mainline 14d all arm=fixed n=2 shown=90.0% flown=50.0% gap=-40.0pt brier=0.4100",
      "odds-calibration-ahead UA mainline 14d 60-80% arm=rising n=2 shown=70.0% flown=50.0% gap=-20.0pt",
      "odds-calibration-ahead UA mainline 14d all arm=rising n=2 shown=70.0% flown=50.0% gap=-20.0pt brier=0.2900",
    ]);
  });

  test("the arms lines band each arm on its own figure, the candidate on the number path only", () => {
    const departure = (over: Partial<ScoredDeparture>): ScoredDeparture => ({
      flightNumber: "UA1",
      subfleet: "mainline",
      family: "B737-800",
      horizon: 3,
      shown: 0.5,
      projected: 0.5,
      fixed: 0.5,
      flown: 1,
      path: "leg",
      pricedType: "B737-800",
      onType: true,
      draws: 30,
      raw: 0.7,
      asLeg: null,
      asLegRaw: null,
      asLegDated: null,
      legsAtAsk: true,
      legsAtRun: true,
      ...over,
    });
    const lines = formatArmLines("UA", [
      departure({}),
      departure({ path: "number", raw: 0.6, asLeg: 0.3, asLegRaw: 0.1, flown: 0 }),
      // Too few departures for a candidate: the candidate arms keep the served figure.
      departure({ path: "number", shown: 0.45, raw: 0.45, flown: 0 }),
      { ...departure({ path: "number", asLeg: 0.1 }), subfleet: "express" },
    ]);
    expect(lines).toEqual([
      "odds-calibration-arms UA mainline 3d 40-60% path=leg arm=served n=1 shown=50.0% flown=100.0% gap=+50.0pt",
      "odds-calibration-arms UA mainline 3d all path=leg arm=served n=1 shown=50.0% flown=100.0% gap=+50.0pt brier=0.2500",
      "odds-calibration-arms UA mainline 3d 60-80% path=leg arm=pre_pool n=1 shown=70.0% flown=100.0% gap=+30.0pt",
      "odds-calibration-arms UA mainline 3d all path=leg arm=pre_pool n=1 shown=70.0% flown=100.0% gap=+30.0pt brier=0.0900",
      "odds-calibration-arms UA mainline 3d 40-60% path=number arm=served n=2 shown=47.5% flown=0.0% gap=-47.5pt",
      expect.stringMatching(
        /^odds-calibration-arms UA mainline 3d all path=number arm=served n=2 shown=47\.5% flown=0\.0% gap=-47\.5pt brier=0\.\d{4}$/
      ),
      "odds-calibration-arms UA mainline 3d 40-60% path=number arm=pre_pool n=1 shown=45.0% flown=0.0% gap=-45.0pt",
      "odds-calibration-arms UA mainline 3d 60-80% path=number arm=pre_pool n=1 shown=60.0% flown=0.0% gap=-60.0pt",
      expect.stringMatching(
        /^odds-calibration-arms UA mainline 3d all path=number arm=pre_pool n=2 /
      ),
      "odds-calibration-arms UA mainline 3d 20-40% path=number arm=candidate n=1 shown=30.0% flown=0.0% gap=-30.0pt",
      "odds-calibration-arms UA mainline 3d 40-60% path=number arm=candidate n=1 shown=45.0% flown=0.0% gap=-45.0pt",
      expect.stringMatching(
        /^odds-calibration-arms UA mainline 3d all path=number arm=candidate n=2 shown=37\.5% flown=0\.0% gap=-37\.5pt brier=0\.\d{4} priced=1$/
      ),
      "odds-calibration-arms UA mainline 3d 0-20% path=number arm=candidate_pre_pool n=1 shown=10.0% flown=0.0% gap=-10.0pt",
      "odds-calibration-arms UA mainline 3d 40-60% path=number arm=candidate_pre_pool n=1 shown=45.0% flown=0.0% gap=-45.0pt",
      expect.stringMatching(
        /^odds-calibration-arms UA mainline 3d all path=number arm=candidate_pre_pool n=2 .* priced=1$/
      ),
      // Every path together, the candidate where the number path has one.
      "odds-calibration-arms UA mainline 3d 20-40% path=all arm=candidate n=1 shown=30.0% flown=0.0% gap=-30.0pt",
      "odds-calibration-arms UA mainline 3d 40-60% path=all arm=candidate n=2 shown=47.5% flown=50.0% gap=+2.5pt",
      expect.stringMatching(
        /^odds-calibration-arms UA mainline 3d all path=all arm=candidate n=3 .* priced=1$/
      ),
      "odds-calibration-arms UA mainline 3d 0-20% path=all arm=candidate_pre_pool n=1 shown=10.0% flown=0.0% gap=-10.0pt",
      "odds-calibration-arms UA mainline 3d 40-60% path=all arm=candidate_pre_pool n=1 shown=45.0% flown=0.0% gap=-45.0pt",
      "odds-calibration-arms UA mainline 3d 60-80% path=all arm=candidate_pre_pool n=1 shown=70.0% flown=100.0% gap=+30.0pt",
      expect.stringMatching(
        /^odds-calibration-arms UA mainline 3d all path=all arm=candidate_pre_pool n=3 .* priced=1$/
      ),
    ]);
  });

  test("the own lines band the served and candidate dated figures on their own, split by a leg at the ask", () => {
    const dayA = Date.UTC(2026, 11, 10) / 1000;
    const dayB = dayA + DAY_SEC;
    const departure = (over: Partial<ScoredDeparture>): ScoredDeparture =>
      ({
        flightNumber: "UA1",
        subfleet: "mainline",
        family: "B737-800",
        horizon: 3,
        shown: 0.3,
        projected: 0.25,
        flown: 0,
        path: "number",
        asLegDated: 0.1,
        legsAtAsk: false,
        day: dayA,
        ...over,
      }) as ScoredDeparture;
    const lines = formatOwnLines("UA", [
      departure({}),
      departure({ flown: 1, projected: 0.5, asLegDated: 0.7, day: dayB }),
      // No candidate: the candidate arm keeps the served figure.
      departure({ asLegDated: null, legsAtAsk: true }),
      // Off the number path, or not mainline: no line.
      departure({ path: "leg" }),
      departure({ subfleet: "express" }),
    ]);
    expect(lines).toEqual([
      "odds-calibration-own UA mainline 3d 20-40% path=number legs_at_ask=all arm=served n=2 shown=25.0% flown=0.0% gap=-25.0pt",
      "odds-calibration-own UA mainline 3d 40-60% path=number legs_at_ask=all arm=served n=1 shown=50.0% flown=100.0% gap=+50.0pt",
      "odds-calibration-own UA mainline 3d all path=number legs_at_ask=all arm=served weight=0.15 n=3 shown=33.3% flown=33.3% gap=+0.0pt brier=0.1250",
      "odds-calibration-own UA mainline 3d 0-20% path=number legs_at_ask=all arm=candidate n=1 shown=10.0% flown=0.0% gap=-10.0pt",
      "odds-calibration-own UA mainline 3d 20-40% path=number legs_at_ask=all arm=candidate n=1 shown=25.0% flown=0.0% gap=-25.0pt",
      "odds-calibration-own UA mainline 3d 60-80% path=number legs_at_ask=all arm=candidate n=1 shown=70.0% flown=100.0% gap=+30.0pt",
      "odds-calibration-own UA mainline 3d all path=number legs_at_ask=all arm=candidate weight=0.15 n=3 shown=35.0% flown=33.3% gap=-1.7pt brier=0.0542 priced=2",
      "odds-calibration-own UA mainline 3d 20-40% path=number legs_at_ask=yes arm=served n=1 shown=25.0% flown=0.0% gap=-25.0pt",
      "odds-calibration-own UA mainline 3d all path=number legs_at_ask=yes arm=served weight=0.15 n=1 shown=25.0% flown=0.0% gap=-25.0pt brier=0.0625",
      "odds-calibration-own UA mainline 3d 20-40% path=number legs_at_ask=yes arm=candidate n=1 shown=25.0% flown=0.0% gap=-25.0pt",
      "odds-calibration-own UA mainline 3d all path=number legs_at_ask=yes arm=candidate weight=0.15 n=1 shown=25.0% flown=0.0% gap=-25.0pt brier=0.0625 priced=0",
      "odds-calibration-own UA mainline 3d 20-40% path=number legs_at_ask=no arm=served n=1 shown=25.0% flown=0.0% gap=-25.0pt",
      "odds-calibration-own UA mainline 3d 40-60% path=number legs_at_ask=no arm=served n=1 shown=50.0% flown=100.0% gap=+50.0pt",
      "odds-calibration-own UA mainline 3d all path=number legs_at_ask=no arm=served weight=0.15 n=2 shown=37.5% flown=50.0% gap=+12.5pt brier=0.1563",
      "odds-calibration-own UA mainline 3d 0-20% path=number legs_at_ask=no arm=candidate n=1 shown=10.0% flown=0.0% gap=-10.0pt",
      "odds-calibration-own UA mainline 3d 60-80% path=number legs_at_ask=no arm=candidate n=1 shown=70.0% flown=100.0% gap=+30.0pt",
      "odds-calibration-own UA mainline 3d all path=number legs_at_ask=no arm=candidate weight=0.15 n=2 shown=40.0% flown=50.0% gap=+10.0pt brier=0.0500 priced=2",
      "odds-calibration-own-day UA mainline 3d day=2026-12-10 path=number legs_at_ask=all n=2 priced=1 flown=0.0% served=25.0% candidate=17.5% served_brier=0.0625 candidate_brier=0.0363 gain=-0.0262",
      "odds-calibration-own-day UA mainline 3d day=2026-12-11 path=number legs_at_ask=all n=1 priced=1 flown=100.0% served=50.0% candidate=70.0% served_brier=0.2500 candidate_brier=0.0900 gain=-0.1600",
      "odds-calibration-own-day UA mainline 3d day=2026-12-10 path=number legs_at_ask=no n=1 priced=1 flown=0.0% served=25.0% candidate=10.0% served_brier=0.0625 candidate_brier=0.0100 gain=-0.0525",
      "odds-calibration-own-day UA mainline 3d day=2026-12-11 path=number legs_at_ask=no n=1 priced=1 flown=100.0% served=50.0% candidate=70.0% served_brier=0.2500 candidate_brier=0.0900 gain=-0.1600",
    ]);
    expect(formatOwnLines("UA", [])).toEqual([]);
  });

  test("the near-pool lines band the number path's dated figure at each weight on its own figure", () => {
    const departure = (over: Partial<ScoredDeparture>): ScoredDeparture =>
      ({
        flightNumber: "UA1",
        subfleet: "mainline",
        family: "B737-800",
        horizon: 3,
        shown: 0.3,
        projected: 0.25,
        flown: 0,
        path: "number",
        nearPoolArms: [0.05, 0.1, 0.15, 0.2, 0.3],
        ...over,
      }) as ScoredDeparture;
    const lines = formatNearPoolLines("UA", [
      departure({}),
      departure({ flown: 1, nearPoolArms: [0.5, 0.55, 0.6, 0.65, 0.7], projected: 0.62 }),
      // Off the number path, or not mainline: no line.
      departure({ path: "leg", nearPoolArms: [] }),
      departure({ subfleet: "express" }),
    ]);
    expect(lines.filter((l) => / all /.test(l))).toHaveLength(1 + NEAR_POOL_WEIGHTS.length);
    expect(lines.every((l) => l.startsWith("odds-calibration-near-pool UA mainline 3d "))).toBe(
      true
    );
    expect(lines).toContain(
      "odds-calibration-near-pool UA mainline 3d 20-40% path=number weight=served n=1 shown=25.0% flown=0.0% gap=-25.0pt"
    );
    expect(lines).toContain(
      "odds-calibration-near-pool UA mainline 3d 0-20% path=number weight=0.0 n=1 shown=5.0% flown=0.0% gap=-5.0pt"
    );
    expect(lines).toContain(
      "odds-calibration-near-pool UA mainline 3d all path=number weight=0.0 n=2 shown=27.5% flown=50.0% gap=+22.5pt brier=0.1263"
    );
    expect(lines).toContain(
      "odds-calibration-near-pool UA mainline 3d 60-80% path=number weight=0.4 n=1 shown=70.0% flown=100.0% gap=+30.0pt"
    );
  });

  test("the leak lines split each path by the log at the ask, by band, and by the run's week beside it", () => {
    const departure = (
      path: ScoredDeparture["path"],
      legsAtAsk: boolean,
      legsAtRun: boolean,
      flown: 0 | 1,
      shown = 0.4
    ) =>
      ({
        flightNumber: "UA1",
        subfleet: "mainline",
        family: "B737-800",
        horizon: 7,
        shown,
        projected: shown,
        fixed: shown,
        flown,
        path,
        pricedType: "B737-800",
        onType: true,
        draws: 30,
        raw: shown,
        asLeg: null,
        asLegRaw: null,
        asLegDated: null,
        legsAtAsk,
        legsAtRun,
      }) satisfies ScoredDeparture;
    expect(
      formatLeakLines("UA", [
        // No leg at the ask: one flew Starlink after it, so the run's week held a leg.
        departure("number", false, false, 0),
        departure("number", false, false, 0, 0.1),
        departure("number", false, true, 1),
        // A leg the ask held but could not price from.
        departure("number", true, true, 1),
        departure("leg", true, true, 1),
        { ...departure("number", false, false, 0), subfleet: "express" },
      ])
    ).toEqual([
      "odds-calibration-leak UA mainline 7d all path=leg legs_at_ask=yes n=1 shown=40.0% flown=100.0% gap=+60.0pt",
      "odds-calibration-leak UA mainline 7d 40-60% path=leg legs_at_ask=yes n=1 shown=40.0% flown=100.0% gap=+60.0pt",
      "odds-calibration-leak UA mainline 7d path=leg legs_at_run=yes n=1 shown=40.0% flown=100.0% gap=+60.0pt",
      "odds-calibration-leak UA mainline 7d all path=number legs_at_ask=yes n=1 shown=40.0% flown=100.0% gap=+60.0pt",
      "odds-calibration-leak UA mainline 7d 40-60% path=number legs_at_ask=yes n=1 shown=40.0% flown=100.0% gap=+60.0pt",
      "odds-calibration-leak UA mainline 7d all path=number legs_at_ask=no n=3 shown=30.0% flown=33.3% gap=+3.3pt",
      "odds-calibration-leak UA mainline 7d 0-20% path=number legs_at_ask=no n=1 shown=10.0% flown=0.0% gap=-10.0pt",
      "odds-calibration-leak UA mainline 7d 40-60% path=number legs_at_ask=no n=2 shown=40.0% flown=50.0% gap=+10.0pt",
      "odds-calibration-leak UA mainline 7d path=number legs_at_run=yes n=2 shown=40.0% flown=100.0% gap=+60.0pt",
      "odds-calibration-leak UA mainline 7d path=number legs_at_run=no n=2 shown=25.0% flown=0.0% gap=-25.0pt",
    ]);
  });

  test("one line per family of the tail that flew, in the subfleet's place", () => {
    const departure = (family: string, shown: number, projected: number, flown: 0 | 1) => ({
      flightNumber: "UA1",
      subfleet: "mainline" as const,
      family,
      horizon: 14,
      shown,
      projected,
      flown,
    });
    const types = tabulateTypes([
      departure("B737-MAX9", 0.4, 0.5, 1),
      departure("B737-MAX9", 0.4, 0.5, 0),
      departure("B757", 0, 0, 0),
    ]);
    expect(types.map((t) => [t.family, t.horizon, t.all.n])).toEqual([
      ["B737-MAX9", 14, 2],
      ["B757", 14, 1],
    ]);
    expect(formatTypeLine("UA", types[0])).toBe(
      "odds-calibration UA B737-MAX9 14d all n=2 shown=40.0% flown=50.0% gap=+10.0pt brier=0.2600 projected_gap=+0.0pt projected_brier=0.2500"
    );
  });
});

describe("odds calibration: the same departure days at every horizon", () => {
  test("every horizon is scored on the days all three replayed, the pool arms beside the served figure", async () => {
    const { db, now, today } = seeded();
    for (let d = 30; d >= 8; d--) logLeg(db, "flown_assignments", today, d);
    for (let d = 7; d >= 1; d--) logLeg(db, "flight_assignment_log", today, d);
    // UA105's one row, five days back, first seen the day before it flew and
    // seen again at the run: a later revision may have made its pair.
    const t = today - 5 * DAY_SEC + 8 * 3600 + 5 * 60;
    db.query(
      `INSERT INTO flight_assignment_log (airline, flight_number, dep_date, departure_airport,
         arrival_airport, tail_number, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', 'UA105', ?, 'SFO', 'SEA', ?, ?, ?, ?, ?)`
    ).run(
      new Date(t * 1000).toISOString().slice(0, 10),
      `N${1000 + (((5 * FLIGHTS + 5) * 37) % TAILS)}`,
      t,
      t + 12600,
      t - DAY_SEC,
      now
    );
    const run = await replayOdds(db, "UA", now);

    // The kept log starts 30 days back and an ask needs its week from there:
    // at 14 days only the departures of the last 9 days have one.
    const shared = Array.from({ length: 9 }, (_, i) => today - (9 - i) * DAY_SEC);
    expect(run.sharedDays).toEqual(shared);
    expect(run.coverage?.find((c) => c.horizon === 14)?.replayed).toBe(9 * FLIGHTS);
    expect(run.coverage?.find((c) => c.horizon === 3)?.replayed).toBe(14 * FLIGHTS);
    for (const d of run.departures) {
      expect(d.day % DAY_SEC).toBe(0);
      expect(d.day).toBeGreaterThanOrEqual(today - 14 * DAY_SEC);
      expect(d.day).toBeLessThan(today);
    }

    const lines = formatSharedLines("UA", run.departures, run.sharedDays ?? []);
    for (const h of SHARED_HORIZONS) {
      const head = `odds-calibration-shared UA mainline ${h}d`;
      const all = lines.filter((l) => l.startsWith(`${head} all `));
      expect(all).toHaveLength(1);
      expect(all[0]).toContain(` days=9 n=${9 * FLIGHTS} `);
      // The bands hold every departure of those days once.
      const bandN = lines
        .filter((l) => new RegExp(`^${head} \\d+-\\d+% n=`).test(l))
        .reduce((n, l) => n + Number(/ n=(\d+)/.exec(l)?.[1]), 0);
      expect(bandN).toBe(9 * FLIGHTS);
      for (const weight of ["served", ...SHARED_POOL_WEIGHTS.map((w) => w.toFixed(1))]) {
        const pool = `odds-calibration-shared-pool UA mainline ${h}d all weight=${weight} n=${9 * FLIGHTS} `;
        expect(lines.filter((l) => l.startsWith(pool))).toHaveLength(1);
      }
    }
    // 21 days is no shared horizon, and every departure here is mainline.
    expect(lines.some((l) => / 21d /.test(l) || / express /.test(l))).toBe(false);

    // At 14 days the served pool weight is the first arm's; nearer, it is
    // SWAP_POOL_WEIGHT, and the heavier arms move a pooled figure.
    for (const d of run.departures) {
      expect(d.poolArms).toHaveLength(SHARED_POOL_WEIGHTS.length);
      if (d.horizon === 14) expect(d.poolArms[0]).toBeCloseTo(d.projected, 12);
    }
    expect(run.departures.some((d) => d.horizon === 3 && d.poolArms[2] !== d.projected)).toBe(true);

    // One type flies everything: whatever drew it, the plane was its top type.
    expect(run.departures.every((d) => d.topType && d.onType)).toBe(true);
    // UA100's rows were last seen as they flew, before every ask that read
    // them; UA105's only row was seen again after: its leg asks are marked.
    const legs = (flight: string) =>
      run.departures.filter((d) => d.flightNumber === flight && d.path === "leg");
    expect(legs("UA100").length).toBeGreaterThan(0);
    expect(legs("UA100").every((d) => !d.revisable)).toBe(true);
    expect(legs("UA105").length).toBeGreaterThan(0);
    expect(legs("UA105").every((d) => d.revisable)).toBe(true);
    expect(run.departures.every((d) => d.path === "leg" || !d.revisable)).toBe(true);
  });

  test("a pool arm at the served weight is the served dated figure", () => {
    const { db, now, today } = seeded();
    for (let d = 30; d >= 8; d--) logLeg(db, "flown_assignments", today, d);
    for (let d = 7; d >= 1; d--) logLeg(db, "flight_assignment_log", today, d);
    const at = oddsReplay(createReaderFactory(db)("UA"), now).at(today - 10 * DAY_SEC);
    const odds = at("UA101");
    expect(odds.path).toBe("number");
    expect(odds.pools).not.toBeNull();
    const share = new Map([["B737-MAX9", 0.5]]);
    const chance = new Map([["B737-MAX9", 0.1]]);
    // The number's own figure at numberPoolWeight, a leg's at swapPoolWeight.
    const leg = at("UA100");
    expect(leg.path).toBe("leg");
    for (const days of [0, 2, 3, 5, 7, 10, 14, 21]) {
      expect(pooledAt(odds, share, chance, numberPoolWeight(days))).toBeCloseTo(
        projectedOdds(odds.pred, odds.families, share, chance, odds.pools, days),
        12
      );
      expect(pooledAt(leg, share, chance, swapPoolWeight(days))).toBeCloseTo(
        projectedOdds(leg.pred, leg.families, share, chance, leg.pools, days),
        12
      );
    }
    // A heavier pool moves the figure; without a pool there is nothing to move.
    expect(pooledAt(odds, share, chance, 0.7)).not.toBeCloseTo(
      pooledAt(odds, share, chance, 0.4),
      6
    );
    const bare = { ...odds, pools: null };
    expect(pooledAt(bare, share, chance, 0.7)).toBe(pooledAt(bare, share, chance, 0.4));
  });

  test("a pair resting only on rows seen again after the ask is revisable; one row last seen by then holds it", () => {
    const asOf = Date.UTC(2026, 11, 10) / 1000;
    const row = (over: Partial<KeptFlightLeg>): KeptFlightLeg => ({
      flight_number: "UA1",
      departure_airport: "SFO",
      arrival_airport: "LAX",
      dep_date: "2026-12-09",
      departure_time: asOf - 20 * 3600,
      arrival_time: null,
      tail_number: "N1",
      aircraft_type: null,
      equipped: false,
      verified: false,
      last_seen: asOf - 10 * 3600,
      first_seen: asOf - 40 * 3600,
      ...over,
    });
    expect(revisableAt([row({})], asOf)).toBe(false);
    // Seen again after the ask: an arrival filled in or a departure moved then may have made it.
    expect(revisableAt([row({ last_seen: asOf + 3600 })], asOf)).toBe(true);
    // An older row of the pair, last seen before the ask, holds it.
    const older = row({ dep_date: "2026-12-08", departure_time: asOf - 44 * 3600 });
    expect(revisableAt([row({ last_seen: asOf + 3600 }), older], asOf)).toBe(false);
    // A second pair resting only on a row seen again marks the number.
    expect(
      revisableAt([row({}), row({ arrival_airport: "SEA", last_seen: asOf + 60 })], asOf)
    ).toBe(true);
    // Rows the ask never read count for nothing: first seen after it,
    // departing after it, or dated before the log's week then.
    expect(revisableAt([row({ first_seen: asOf + 1, last_seen: asOf + 3600 })], asOf)).toBe(false);
    expect(revisableAt([row({ departure_time: asOf + 3600, last_seen: asOf + 7200 })], asOf)).toBe(
      false
    );
    expect(revisableAt([row({ dep_date: "2026-11-20", last_seen: asOf + 3600 })], asOf)).toBe(
      false
    );
    expect(revisableAt([], asOf)).toBe(false);
  });

  test("the shared lines split each band by the type flown, and the 60-80% band by path and day", () => {
    const dayA = Date.UTC(2026, 11, 10) / 1000;
    const dayB = dayA + DAY_SEC;
    const dep = (over: Partial<ScoredDeparture>): ScoredDeparture => ({
      flightNumber: "UA1",
      subfleet: "mainline",
      family: "B737-800",
      horizon: 7,
      shown: 0.7,
      projected: 0.72,
      flown: 1,
      path: "leg",
      pricedType: "B737-800",
      onType: true,
      draws: 12,
      raw: 0.8,
      fixed: 0.72,
      asLeg: null,
      asLegRaw: null,
      asLegDated: null,
      legsAtAsk: true,
      legsAtRun: true,
      day: dayA,
      topType: true,
      poolArms: [0.7, 0.68, 0.66],
      revisable: false,
      ...over,
    });
    const ds = [
      dep({}),
      dep({ flown: 0, topType: false }),
      dep({
        day: dayB,
        flown: 0,
        topType: false,
        onType: false,
        path: "pooled_legs",
        revisable: true,
      }),
      dep({ day: dayB }),
      // A day not every horizon replayed stays out.
      dep({ day: dayA - DAY_SEC, flown: 0 }),
      dep({ horizon: 3, shown: 0.1, projected: 0.1, flown: 0, poolArms: [0.1, 0.1, 0.1] }),
      dep({
        subfleet: "express",
        horizon: 14,
        shown: 0.95,
        projected: 0.95,
        path: "number",
        poolArms: [0.95, 0.95, 0.95],
      }),
    ];
    const lines = formatSharedLines("UA", ds, [dayA, dayB]);
    const of = (prefix: string) => lines.filter((l) => l.startsWith(prefix));
    expect(of("odds-calibration-shared UA mainline 7d")).toEqual([
      "odds-calibration-shared UA mainline 7d 60-80% n=4 shown=70.0% dated=72.0% flown=50.0% gap=-20.0pt dated_gap=-22.0pt top=50.0% drawn=25.0% off=25.0% revisable=25.0%",
      "odds-calibration-shared UA mainline 7d 60-80% type=top n=2 shown=70.0% dated=72.0% flown=100.0% gap=+30.0pt dated_gap=+28.0pt",
      "odds-calibration-shared UA mainline 7d 60-80% type=drawn n=1 shown=70.0% dated=72.0% flown=0.0% gap=-70.0pt dated_gap=-72.0pt",
      "odds-calibration-shared UA mainline 7d 60-80% type=off n=1 shown=70.0% dated=72.0% flown=0.0% gap=-70.0pt dated_gap=-72.0pt",
      "odds-calibration-shared UA mainline 7d 60-80% path=leg n=3 shown=70.0% dated=72.0% flown=66.7% gap=-3.3pt dated_gap=-5.3pt top=66.7% drawn=33.3% off=0.0% revisable=0.0%",
      "odds-calibration-shared UA mainline 7d 60-80% path=pooled_legs n=1 shown=70.0% dated=72.0% flown=0.0% gap=-70.0pt dated_gap=-72.0pt top=0.0% drawn=0.0% off=100.0% revisable=100.0%",
      "odds-calibration-shared UA mainline 7d 60-80% day=2026-12-10 n=2 shown=70.0% dated=72.0% flown=50.0% gap=-20.0pt dated_gap=-22.0pt top=50.0% drawn=50.0% off=0.0% revisable=0.0%",
      "odds-calibration-shared UA mainline 7d 60-80% day=2026-12-11 n=2 shown=70.0% dated=72.0% flown=50.0% gap=-20.0pt dated_gap=-22.0pt top=50.0% drawn=0.0% off=50.0% revisable=50.0%",
      "odds-calibration-shared UA mainline 7d all days=2 n=4 shown=70.0% dated=72.0% flown=50.0% gap=-20.0pt dated_gap=-22.0pt brier=0.2900 dated_brier=0.2984",
    ]);
    expect(of("odds-calibration-shared-pool UA mainline 7d")).toEqual([
      "odds-calibration-shared-pool UA mainline 7d 60-80% weight=served n=4 shown=72.0% flown=50.0% gap=-22.0pt",
      "odds-calibration-shared-pool UA mainline 7d all weight=served n=4 shown=72.0% flown=50.0% gap=-22.0pt brier=0.2984",
      "odds-calibration-shared-pool UA mainline 7d 60-80% weight=0.5 n=4 shown=70.0% flown=50.0% gap=-20.0pt",
      "odds-calibration-shared-pool UA mainline 7d all weight=0.5 n=4 shown=70.0% flown=50.0% gap=-20.0pt brier=0.2900",
      "odds-calibration-shared-pool UA mainline 7d 60-80% weight=0.6 n=4 shown=68.0% flown=50.0% gap=-18.0pt",
      "odds-calibration-shared-pool UA mainline 7d all weight=0.6 n=4 shown=68.0% flown=50.0% gap=-18.0pt brier=0.2824",
      "odds-calibration-shared-pool UA mainline 7d 60-80% weight=0.7 n=4 shown=66.0% flown=50.0% gap=-16.0pt",
      "odds-calibration-shared-pool UA mainline 7d all weight=0.7 n=4 shown=66.0% flown=50.0% gap=-16.0pt brier=0.2756",
    ]);
    // Each horizon apart, over the same days; Express with no pool lines, as it leans on no pool.
    expect(of("odds-calibration-shared UA mainline 3d all")).toEqual([
      "odds-calibration-shared UA mainline 3d all days=2 n=1 shown=10.0% dated=10.0% flown=0.0% gap=-10.0pt dated_gap=-10.0pt brier=0.0100 dated_brier=0.0100",
    ]);
    expect(of("odds-calibration-shared UA express 14d all")).toEqual([
      "odds-calibration-shared UA express 14d all days=1 n=1 shown=95.0% dated=95.0% flown=100.0% gap=+5.0pt dated_gap=+5.0pt brier=0.0025 dated_brier=0.0025",
    ]);
    expect(of("odds-calibration-shared-pool UA express")).toEqual([]);
    expect(formatSharedLines("UA", ds, [])).toEqual([]);
  });
});
