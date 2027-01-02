/**
 * The swap pool: United mainline odds lean SWAP_POOL_WEIGHT of the way toward
 * the share of their body class's recent departures flown on Starlink, since a
 * flight's next plane comes from the planes it shares as well as from its own
 * history. Model assertions compare the served figure with the model's own.
 */
import { describe, expect, test } from "bun:test";
import { type AdsbFlightDraw, ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import type { FleetRosterEntry, VerificationObservation } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import {
  HISTORY_CEILING,
  SWAP_POOL_DAYS,
  SWAP_POOL_MIN_DEPARTURES,
  SWAP_POOL_WEIGHT,
  departurePools,
  withSwapPool,
} from "../src/scripts/leg-estimate";
import { formatRawLines } from "../src/scripts/odds-calibration";
import { buildModel, oddsReplay, predictLegOrFlight } from "../src/scripts/starlink-predictor";
import { addFleet, addPlane, makeFreshDb } from "./helpers";

const DAY = 86400;
const NOW = 1_780_000_000;
const W = SWAP_POOL_WEIGHT;

const CONFIG = {
  priorStrength: 3,
  expressSmoothingPrior: 0.768,
  mainlineSmoothingPrior: 0.2,
  expressColdPrior: 0.15,
  mainlineColdPrior: 0.2,
};

describe("swap pool math", () => {
  test("a pool is the share of each body's departures in the window flown on Starlink", () => {
    const pools = departurePools(
      [
        { t: NOW - DAY, body: "narrowbody", equipped: true },
        { t: NOW - 2 * DAY, body: "narrowbody", equipped: false },
        { t: NOW - 3 * DAY, body: "narrowbody", equipped: false },
        { t: NOW - 3 * DAY, body: "widebody", equipped: false },
        // Before the window, and after the pricing moment: neither counts.
        { t: NOW - (SWAP_POOL_DAYS + 1) * DAY, body: "narrowbody", equipped: true },
        { t: NOW + DAY, body: "widebody", equipped: true },
      ],
      NOW,
      SWAP_POOL_DAYS,
      1
    );
    expect(pools.get("narrowbody")).toBeCloseTo(1 / 3, 12);
    expect(pools.get("widebody")).toBe(0);
    expect(pools.has("regional")).toBe(false);
  });

  test("a body with too few departures in the window has no pool", () => {
    const departures = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        t: NOW - DAY,
        body: "narrowbody",
        equipped: i % 2 === 0,
      }));
    expect(departurePools(departures(SWAP_POOL_MIN_DEPARTURES - 1), NOW).size).toBe(0);
    expect(departurePools(departures(SWAP_POOL_MIN_DEPARTURES), NOW).get("narrowbody")).toBe(0.5);
  });

  test("odds move SWAP_POOL_WEIGHT of the way to their families' pool, weighted by the draws", () => {
    const shares: Record<string, number> = { A: 0.5, B: 0 };
    const pool = (family: string) => shares[family];
    expect(withSwapPool(0.9, new Map([["A", 1]]), pool)).toBeCloseTo((1 - W) * 0.9 + W * 0.5, 12);
    // Three parts A to one part B: the pool is three quarters of A's.
    const mixed = new Map([
      ["A", 3],
      ["B", 1],
    ]);
    expect(withSwapPool(0.9, mixed, pool)).toBeCloseTo((1 - W) * 0.9 + W * 0.375, 12);
    // A family with no pool drops out; with none left the odds stand.
    const withUnpooled = new Map([
      ["A", 1],
      ["C", 5],
    ]);
    expect(withSwapPool(0.9, withUnpooled, pool)).toBeCloseTo((1 - W) * 0.9 + W * 0.5, 12);
    expect(withSwapPool(0.9, new Map([["C", 1]]), pool)).toBe(0.9);
    expect(withSwapPool(0.9, new Map(), pool)).toBe(0.9);
  });
});

const obs = (
  flight_number: string,
  tail_number: string,
  has_starlink: number,
  daysAgo: number
): VerificationObservation => ({
  flight_number,
  tail_number,
  has_starlink,
  checked_at: NOW - daysAgo * DAY,
});

const draw = (flight_number: string, tail_number: string, daysAgo: number): AdsbFlightDraw => ({
  flight_number,
  tail_number,
  first_seen: NOW - daysAgo * DAY,
  last_seen: NOW - daysAgo * DAY + 3 * 3600,
});

// 200 737-800s, the first 100 with Starlink; 100 787s and 60 E175s, none and all.
function roster(): FleetRosterEntry[] {
  const out: FleetRosterEntry[] = [];
  for (let i = 0; i < 200; i++) {
    out.push({
      tail_number: `N738${i}`,
      aircraft_type: "Boeing 737-824",
      verified_wifi: i < 100 ? "Starlink" : null,
    });
  }
  for (let i = 0; i < 100; i++) {
    out.push({ tail_number: `N787${i}`, aircraft_type: "Boeing 787-9", verified_wifi: null });
  }
  for (let i = 0; i < 60; i++) {
    out.push({
      tail_number: `NE75${i}`,
      aircraft_type: "Embraer ERJ-175",
      verified_wifi: "Starlink",
    });
  }
  return out;
}

describe("swap pool in the flight model", () => {
  const r = roster();
  const log = [
    // UA100 was caught eight times, always on a Starlink 737-800.
    ...Array.from({ length: 8 }, (_, i) => obs("UA100", `N738${i}`, 1, i + 1)),
    // UA200 five times on 787s, none with Starlink.
    ...Array.from({ length: 5 }, (_, i) => obs("UA200", `N787${i}`, 0, i + 1)),
    // UA4500 five times on E175s, all with it.
    ...Array.from({ length: 5 }, (_, i) => obs("UA4500", `NE75${i}`, 1, i + 1)),
  ];
  // Other numbers' departures in the window: 400 on 737-800s, two on each,
  // half of them with Starlink; 200 on 787s without. And 100 long gone, all
  // on a Starlink 737-800, that the window leaves out.
  const pool = [
    ...Array.from({ length: 400 }, (_, i) =>
      draw(`UA${1000 + (i % 50)}`, `N738${i % 200}`, 1 + (i % 10))
    ),
    ...Array.from({ length: 200 }, (_, i) => draw(`UA${1100 + (i % 20)}`, `N787${i % 100}`, 2)),
    ...Array.from({ length: 100 }, (_, i) =>
      draw(`UA${1200 + (i % 20)}`, "N7380", SWAP_POOL_DAYS + 5)
    ),
  ];

  test("a narrowbody flight leans toward the narrowbody departures' share", () => {
    const model = buildModel(log, CONFIG, r, pool);
    const own = buildModel(log, CONFIG, r, null).predict("UA100").probability;
    expect(model.raw("UA100")).toBe(own);
    expect(own).toBeGreaterThan(0.8);
    expect(model.predict("UA100").probability).toBeCloseTo((1 - W) * own + W * 0.5, 12);
    expect(model.predict("UA100").confidence).toBe(
      buildModel(log, CONFIG, r, null).predict("UA100").confidence
    );
  });

  test("a widebody flight leans toward widebodies, not the narrowbody pool", () => {
    const model = buildModel(log, CONFIG, r, pool);
    const served = model.predict("UA200").probability;
    expect(served).toBeLessThanOrEqual(model.raw("UA200"));
    expect(served).toBeLessThan(0.1);
  });

  test("Express, other airlines and a model without ADS-B are left alone", () => {
    const model = buildModel(log, CONFIG, r, pool);
    expect(model.raw("UA4500")).toBe(1);
    expect(model.predict("UA4500").probability).toBe(HISTORY_CEILING);

    const asLog = log.map((o) => ({ ...o, flight_number: o.flight_number.replace("UA", "AS") }));
    const asPool = pool.map((d) => ({ ...d, flight_number: d.flight_number.replace("UA", "AS") }));
    const asModel = buildModel(asLog, CONFIG, r, asPool, "AS");
    expect(asModel.predict("AS100").probability).toBe(asModel.raw("AS100"));

    const bare = buildModel(log, CONFIG, r, null);
    expect(bare.predict("UA100").probability).toBe(bare.raw("UA100"));
  });
});

describe("swap pool in the daily replay", () => {
  test("the raw lines band mainline departures by the odds before the pool", () => {
    const dep = (raw: number, flown: 0 | 1, subfleet: "mainline" | "express" = "mainline") => ({
      flightNumber: "UA1",
      subfleet,
      horizon: 3,
      shown: 0.7,
      projected: 0.7,
      flown,
      path: "number" as const,
      pricedType: "B737-800",
      onType: true,
      draws: 12,
      raw,
    });
    const lines = formatRawLines("UA", [
      dep(0.9, 1),
      dep(0.9, 0),
      dep(0.1, 1),
      dep(0.9, 1, "express"),
    ]);
    expect(lines).toEqual([
      "odds-calibration-raw UA mainline 3d 0-20% n=1 shown=10.0% flown=100.0% gap=+90.0pt",
      "odds-calibration-raw UA mainline 3d 80-100% n=2 shown=90.0% flown=50.0% gap=-40.0pt",
      "odds-calibration-raw UA mainline 3d all n=3 shown=63.3% flown=66.7% gap=+3.3pt brier=0.5433",
    ]);
  });
});

describe("swap pool on a leg, as served", () => {
  test("a leg leans toward the pool, and the replay keeps the figure before it", () => {
    const db = makeFreshDb();
    ensureAdsbFlightDrawsTable(db);
    const now = unixNow();
    const today = Math.floor(now / DAY_SEC) * DAY_SEC;
    // 800 737-800s (the census floor), the first 400 with Starlink.
    for (let i = 0; i < 800; i++) {
      const tail = `N${1000 + i}`;
      const on = i < 400;
      addFleet(db, tail, on ? "confirmed" : "unknown", {
        aircraftType: "Boeing 737-824",
        verifiedWifi: on ? "Starlink" : null,
      });
      if (on) addPlane(db, tail, "Starlink", { aircraft: "Boeing 737-824" });
    }
    // 300 departures of other numbers in the last ten days, every other one on Starlink.
    const draw = db.query(
      "INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen) VALUES (?, ?, ?, ?)"
    );
    for (let k = 0; k < 300; k++) {
      const t = today - (1 + (k % 10)) * DAY_SEC + 8 * 3600 + k * 60;
      const tail = `N${1000 + (k % 2 === 0 ? k % 400 : 400 + (k % 400))}`;
      draw.run(`UA${2000 + (k % 30)}`, tail, t, t + 3 * 3600);
    }
    // UA100 SFO-LAX, logged on a plane without Starlink each of the last six days.
    const log = db.query(
      `INSERT INTO flight_assignment_log (airline, flight_number, dep_date, departure_airport, arrival_airport,
         tail_number, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', 'UA100', ?, 'SFO', 'LAX', 'N1500', ?, ?, ?, ?)`
    );
    for (let d = 6; d >= 1; d--) {
      const t = today - d * DAY_SEC + 8 * 3600;
      log.run(new Date(t * 1000).toISOString().slice(0, 10), t, t + 5400, t - DAY_SEC, t);
    }

    const reader = createReaderFactory(db)("UA");
    const served = predictLegOrFlight(reader, "UA100", null, null, now);
    const replayed = oddsReplay(reader, now).at(now)("UA100");
    expect(replayed.path).toBe("leg");
    expect(replayed.pred).toEqual(served);
    expect(replayed.raw).toBeLessThan(0.5);
    expect(served.probability).toBeCloseTo((1 - W) * replayed.raw + W * 0.5, 12);
  });
});
