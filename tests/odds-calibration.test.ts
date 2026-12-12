import { describe, expect, test } from "bun:test";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { installChance, projectOdds } from "../src/outlook/odds-ahead";
import {
  CALIBRATION_HORIZONS,
  bandLabelOf,
  formatCalibrationLines,
  formatTypeLine,
  replayOdds,
  tabulate,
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
function seeded(now = unixNow()) {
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
      draw.run(`UA${100 + k}`, tail, t + k * 60, t + k * 60 + 3 * 3600);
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
      log.run(date, `N${1000 + ((d * FLIGHTS * 37) % TAILS)}`, t, t + 5400, t - DAY_SEC, t);
    }
    const reader = createReaderFactory(db)("UA");
    const served = predictLegOrFlight(reader, "UA100", null, null, now);
    const replay = oddsReplay(reader, now);
    expect(replay.at(now)("UA100").pred).toEqual(served);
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
    // Every departure flew a MAX 9: its type rows are the mainline rows.
    expect(run.types.map((t) => t.family)).toEqual(CALIBRATION_HORIZONS.map(() => "B737-MAX9"));
    for (const t of run.types) expect(t.all).toEqual(all(t.horizon));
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
      expect(d.projected).toBeGreaterThanOrEqual(d.shown);
      expect(d.projected).toBeLessThanOrEqual(1);
    }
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
