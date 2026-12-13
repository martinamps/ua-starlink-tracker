import { describe, expect, test } from "bun:test";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { installChance, projectOdds } from "../src/outlook/odds-ahead";
import { SWAP_POOL_NEAR_DAYS } from "../src/scripts/leg-estimate";
import {
  AHEAD_ARMS,
  CALIBRATION_HORIZONS,
  type ScoredDeparture,
  bandLabelOf,
  depthOf,
  formatAheadLines,
  formatCalibrationLines,
  formatLabelLine,
  formatSplitLines,
  formatTypeLine,
  labelCheck,
  replayOdds,
  runOddsCalibration,
  tabulate,
  tabulateSplits,
  tabulateTypes,
} from "../src/scripts/odds-calibration";
import { oddsReplay, predictFlight, predictLegOrFlight } from "../src/scripts/starlink-predictor";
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

    // Three weeks back the same leg prices from the draws before then alone.
    const asOf = today - 21 * DAY_SEC;
    const then = replay.at(asOf, () => false)("UA100");
    expect(then.pred.probability).toBeLessThan(served.probability);
    expect(then.pred.n_observations).toBeLessThan(served.n_observations);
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
      expect(all(h).projectedBrier).toBeLessThan(all(h).brier);
    }
    expect(run.rows.find((r) => r.subfleet === "express" && r.horizon === 3)?.all.n).toBe(0);

    // One type, one path: every departure flew a type its price drew.
    expect(run.departures.every((d) => d.path === "number" && d.pricedType === "B737-MAX9")).toBe(
      true
    );
    expect(run.departures.every((d) => d.onType)).toBe(true);
    const splits = tabulateSplits(run.departures);
    expect(splits.rows.map((r) => r.subfleet)).toEqual(Array(4).fill("mainline"));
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

    // Through a week the pool keeps its weight; further out it weighs more,
    // so figures off their pool move.
    for (const d of run.departures) {
      if (d.horizon <= SWAP_POOL_NEAR_DAYS) expect(d.projected).toBe(d.fixed);
    }
    expect(
      run.departures.some((d) => d.horizon > SWAP_POOL_NEAR_DAYS && d.projected !== d.fixed)
    ).toBe(true);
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
      // Through a week the pool keeps its weight: the two arms are one.
      if (d.horizon <= SWAP_POOL_NEAR_DAYS) expect(d.projected).toBe(d.fixed);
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
