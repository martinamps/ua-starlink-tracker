import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { resolveFlightVerdict } from "../src/api/check-flight-core";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { addDaysISO } from "../src/api/qatar-verdict";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import {
  FIRM_DAYS_OUT,
  PROJECTION_HORIZON_DAYS,
  daysToProject,
  projectOdds,
  typeInstallChance,
} from "../src/outlook/odds-ahead";
import {
  NUMBER_POOL_NEAR_DAYS,
  NUMBER_POOL_NEAR_WEIGHT,
  SWAP_POOL_DAYS,
  SWAP_POOL_FAR_DAYS,
  SWAP_POOL_FAR_WEIGHT,
  SWAP_POOL_NEAR_DAYS,
  SWAP_POOL_WEIGHT,
  numberPoolWeight,
  swapPoolWeight,
} from "../src/scripts/leg-estimate";
import {
  numberFamilies,
  oddsFamilies,
  oddsOnDate,
  predictFlight,
  predictLegOrFlight,
} from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, jsonOf, makeFreshDb, mcpTool } from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
/** 800 MAX 9s (the census floor): 500 listed 40 to 289 days ago, 58 in the
 * last 30 (two a day), 242 without. */
const TAILS = 800;
const OLD = 500;
const RECENT_DAYS = 29;
const EQUIPPED = OLD + 2 * RECENT_DAYS;
/** The type's chance for a plane without Starlink to have it `days` later:
 * 58 installs in 30 days over 242 planes without, as a per-plane rate. */
const q = (days: number) => 1 - Math.exp(-(2 * RECENT_DAYS * days) / 30 / (TAILS - EQUIPPED));

const isoDay = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

/** A320s that never get Starlink, for the swap pool (seeded with `pool`). */
const A320S = 50;
const POOL_NUMBERS = 20;

function seeded(opts: { recent?: boolean; pool?: boolean } = {}) {
  const recent = opts.recent ?? true;
  const now = unixNow();
  const today = Math.floor(now / DAY_SEC) * DAY_SEC;
  const db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  const listed = db.query("UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = ?");
  for (let i = 0; i < TAILS; i++) {
    const tail = `N${2000 + i}`;
    const on = i < EQUIPPED;
    addFleet(db, tail, on ? "confirmed" : "unknown", {
      aircraftType: "Boeing 737 MAX 9",
      verifiedWifi: on ? "Starlink" : null,
    });
    if (!on) continue;
    addPlane(db, tail, "Starlink", { aircraft: "Boeing 737 MAX 9" });
    const daysAgo =
      i < OLD || !recent ? 40 + (i % 250) : 1 + (Math.floor((i - OLD) / 2) % RECENT_DAYS);
    listed.run(isoDay(today - daysAgo * DAY_SEC), tail);
  }
  const draw = db.query(
    "INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen) VALUES (?, ?, ?, ?)"
  );
  for (let d = 60; d >= 1; d--) {
    const t = today - d * DAY_SEC + 9 * 3600;
    for (const [k, fn] of ["UA100", "UA101", "UA5100"].entries()) {
      // 37 is prime to 800: the draws land all over the fleet.
      draw.run(fn, `N${2000 + (((d * 2 + k) * 37) % TAILS)}`, t + k * 60, t + k * 60 + 3 * 3600);
    }
  }
  if (opts.pool) {
    // Twenty more departures a day for 20 days, half on MAX 9s across the
    // fleet and half on A320s: enough narrowbody departures for a swap pool.
    for (let i = 0; i < A320S; i++) {
      addFleet(db, `N${3000 + i}`, "unknown", { aircraftType: "Airbus A320" });
    }
    for (let d = 20; d >= 1; d--) {
      for (let k = 0; k < POOL_NUMBERS; k++) {
        const t = today - d * DAY_SEC + 6 * 3600 + k * 600;
        const tail =
          k % 2 === 0 ? `N${2000 + ((d * 31 + k * 7) % TAILS)}` : `N${3000 + ((d + k) % A320S)}`;
        draw.run(`UA${2001 + k}`, tail, t, t + 2 * 3600);
      }
    }
  }
  // UA101 also flies one logged leg, so it is priced from that leg's draws.
  const log = db.query(
    `INSERT INTO flight_assignment_log (airline, flight_number, dep_date, departure_airport, arrival_airport,
       tail_number, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', 'UA101', ?, 'SFO', 'LAX', ?, ?, ?, ?, ?)`
  );
  for (let d = 6; d >= 1; d--) {
    const t = today - d * DAY_SEC + 9 * 3600 + 60;
    log.run(isoDay(t), `N${2000 + (((d * 2 + 1) * 37) % TAILS)}`, t, t + 5400, t - DAY_SEC, t);
  }
  return { db, now, today, reader: createReaderFactory(db)("UA") };
}

const ask = (reader: ReturnType<typeof seeded>["reader"], fn: string, date: string, now: number) =>
  resolveFlightVerdict(AIRLINES.UA, reader, fn, date, { lookupTail: null, now });

describe("odds for a date ahead: the rule", () => {
  test("today and tomorrow project nothing; later days their distance, up to 21 days", () => {
    expect(FIRM_DAYS_OUT).toBe(1);
    expect(PROJECTION_HORIZON_DAYS).toBe(21);
    expect([-3, 0, 1, 2, 14, 21, 22, 45, 365].map(daysToProject)).toEqual([
      0, 0, 0, 2, 14, 21, 21, 21, 21,
    ]);
  });

  test("a type's chance: its recent pace as a rate over the planes left, none without a pace", () => {
    const chance = typeInstallChance(
      [
        { family: "B", total: 100, equipped: 50, recent: 10 },
        { family: "C", total: 10, equipped: 10, recent: 5 },
        { family: "D", total: 33, equipped: 30, recent: 30 },
        { family: "E", total: 50, equipped: 20, recent: 0 },
      ],
      15
    );
    expect(chance.get("B")).toBeCloseTo(1 - Math.exp(-(10 * 15) / 30 / 50), 12);
    expect(chance.get("C")).toBe(0);
    // Thirty a month with three left: nearly all three by then, never more.
    expect(chance.get("D")).toBeGreaterThan(0.99);
    expect(chance.get("D")).toBeLessThan(1);
    expect(chance.get("E")).toBe(0);
  });
});

describe("odds for a date ahead: a figure leaned on its swap pool", () => {
  test("each part projects on its own planes: the flight's types, and the pool's body class", () => {
    const p = 0.7;
    const P = 0.4;
    const w = SWAP_POOL_WEIGHT;
    const qOwn = 0.2;
    const qPool = 0.05;
    const shown = (1 - w) * p + w * P;
    const families = new Map([["B", 1]]);
    const projected = projectOdds(shown, families, new Map([["B", 0.5]]), new Map([["B", qOwn]]), {
      weight: w,
      share: P,
      gain: (1 - P) * qPool,
    });
    expect(projected).toBeCloseTo((1 - w) * (p + (1 - p) * qOwn) + w * (P + (1 - P) * qPool), 12);
    // The pool's planes installing at the flight's own pace: the plain projection.
    expect(
      projectOdds(shown, families, new Map([["B", 0.5]]), new Map([["B", qOwn]]), {
        weight: w,
        share: P,
        gain: (1 - P) * qOwn,
      })
    ).toBeCloseTo(shown + (1 - shown) * qOwn, 12);
    // Never below the figure, never above 1.
    const lower = { weight: w, share: 0, gain: 0 };
    expect(projectOdds(0.01, families, new Map([["B", 0]]), new Map([["B", 0]]), lower)).toBe(0.01);
    const upper = { weight: 1, share: 0, gain: 1 };
    expect(projectOdds(0.99, families, new Map([["B", 0]]), new Map([["B", 1]]), upper)).toBe(1);
  });

  test("further out the figure is mixed again at the pool's weight for that day", () => {
    const p = 0.7;
    const P = 0.4;
    const w = SWAP_POOL_WEIGHT;
    const a = SWAP_POOL_FAR_WEIGHT;
    const qOwn = 0.2;
    const gain = (1 - P) * 0.05;
    const shown = (1 - w) * p + w * P;
    const families = new Map([["B", 1]]);
    const share = new Map([["B", 0.5]]);
    const chance = new Map([["B", qOwn]]);
    const project = (ahead?: number) =>
      projectOdds(shown, families, share, chance, { weight: w, share: P, gain, ahead });
    expect(project(a)).toBeCloseTo((1 - a) * (p + (1 - p) * qOwn) + a * (P + gain), 12);
    // At the weight the figure was pooled at, the same as with none named.
    expect(project(w)).toBe(project());
    // No installs either way: the figure on today's fleet at that weight,
    // lower here since the pool is below the flight's own planes, and higher
    // where it is above them.
    const still = (shown0: number, pool: number) =>
      projectOdds(shown0, families, share, new Map([["B", 0]]), {
        weight: w,
        share: pool,
        gain: 0,
        ahead: a,
      });
    expect(still(shown, P)).toBeCloseTo((1 - a) * p + a * P, 12);
    expect(still(shown, P)).toBeLessThan(shown);
    const low = (1 - w) * 0.1 + w * P;
    expect(still(low, P)).toBeCloseTo((1 - a) * 0.1 + a * P, 12);
    expect(still(low, P)).toBeGreaterThan(low);
    // Families all fitted still remix: the pool's weight moves, not an install.
    expect(
      projectOdds(shown, families, new Map([["B", 1]]), chance, {
        weight: w,
        share: P,
        gain: 0,
        ahead: a,
      })
    ).toBeCloseTo((1 - a) * p + a * P, 12);
    // Within 0 and 1.
    expect(
      projectOdds(0.999, families, share, new Map([["B", 1]]), {
        weight: w,
        share: 1,
        gain: 1,
        ahead: a,
      })
    ).toBe(1);
  });

  test("the pool's weight: SWAP_POOL_WEIGHT through a week, rising evenly to its far weight by two", () => {
    for (const d of [Number.NaN, -1, 0, 3, SWAP_POOL_NEAR_DAYS]) {
      expect(swapPoolWeight(d)).toBe(SWAP_POOL_WEIGHT);
    }
    expect(swapPoolWeight((SWAP_POOL_NEAR_DAYS + SWAP_POOL_FAR_DAYS) / 2)).toBeCloseTo(
      (SWAP_POOL_WEIGHT + SWAP_POOL_FAR_WEIGHT) / 2,
      12
    );
    for (const d of [SWAP_POOL_FAR_DAYS, 21, 330]) {
      expect(swapPoolWeight(d)).toBe(SWAP_POOL_FAR_WEIGHT);
    }
    let last = 0;
    for (let d = 0; d <= 30; d++) {
      expect(swapPoolWeight(d)).toBeGreaterThanOrEqual(last);
      last = swapPoolWeight(d);
    }
  });

  test("a number-priced figure's pool weight: lighter a few days out, back to SWAP_POOL_WEIGHT by a week", () => {
    expect(NUMBER_POOL_NEAR_WEIGHT).toBeLessThan(SWAP_POOL_WEIGHT);
    // Today and tomorrow project nothing: today's figure at its own weight.
    for (const d of [Number.NaN, -1, 0]) expect(numberPoolWeight(d)).toBe(SWAP_POOL_WEIGHT);
    for (const d of [2, NUMBER_POOL_NEAR_DAYS]) {
      expect(numberPoolWeight(d)).toBe(NUMBER_POOL_NEAR_WEIGHT);
    }
    expect(numberPoolWeight((NUMBER_POOL_NEAR_DAYS + SWAP_POOL_NEAR_DAYS) / 2)).toBeCloseTo(
      (NUMBER_POOL_NEAR_WEIGHT + SWAP_POOL_WEIGHT) / 2,
      12
    );
    for (const d of [SWAP_POOL_NEAR_DAYS, 10, SWAP_POOL_FAR_DAYS, 21, 330]) {
      expect(numberPoolWeight(d)).toBe(swapPoolWeight(d));
    }
    let last = 0;
    for (let d = 2; d <= 30; d++) {
      expect(numberPoolWeight(d)).toBeGreaterThanOrEqual(last);
      last = numberPoolWeight(d);
    }
  });

  test("a mainline number's pooled figure is what projects, its pool at the pool's own pace", async () => {
    const plain = seeded();
    const { db, reader, now, today } = seeded({ pool: true });
    const served = predictLegOrFlight(reader, "UA100", null, null, now);
    // The pool moved today's figure: the projection starts from the pooled one.
    expect(served.probability).not.toBeCloseTo(
      predictLegOrFlight(plain.reader, "UA100", null, null, plain.now).probability,
      6
    );

    // The pool as it reads now: narrowbody departures of the last 14 days.
    const rows = db
      .query("SELECT tail_number FROM adsb_flight_draws WHERE first_seen >= ? AND first_seen <= ?")
      .all(now - SWAP_POOL_DAYS * DAY_SEC, now) as Array<{ tail_number: string }>;
    let on = 0;
    let offMax9 = 0;
    let offA320 = 0;
    for (const { tail_number } of rows) {
      const i = Number(tail_number.slice(1));
      if (i >= 3000) offA320++;
      else if (i - 2000 < EQUIPPED) on++;
      else offMax9++;
    }
    expect(rows.length).toBeGreaterThanOrEqual(200);
    const P = on / rows.length;
    // A320s get none: the pool's planes without Starlink install at the MAX 9's
    // pace only on the MAX 9's share of them.
    const p = served.probability;
    const own = (p - SWAP_POOL_WEIGHT * P) / (1 - SWAP_POOL_WEIGHT);
    // The figure at SWAP_POOL_WEIGHT, its pool projected on its own planes.
    const atPoolWeight = (fig: number, days: number, qPool: number) =>
      fig + (1 - fig) * q(days) + SWAP_POOL_WEIGHT * ((1 - P) * qPool - (1 - P) * q(days));
    for (const days of [2, NUMBER_POOL_NEAR_DAYS, 5, 7, 14, 21]) {
      const qPool = (q(days) * offMax9) / (offMax9 + offA320);
      const v = await ask(reader, "UA100", isoDay(today + days * DAY_SEC), now);
      if (v.kind !== "prediction") throw new Error(`expected a prediction, got ${v.kind}`);
      if (days === SWAP_POOL_NEAR_DAYS) {
        expect(v.pred.probability).toBeCloseTo(atPoolWeight(p, days, qPool), 10);
        expect(v.pred.probability).toBeLessThan(p + (1 - p) * q(days));
        expect(v.pred.probability).toBeGreaterThan(p);
      }
      // A few days out the number's own figure leans on the pool less, and
      // further out more: each part projected, mixed at that day's weight.
      const a = numberPoolWeight(days);
      expect(v.pred.probability).toBeCloseTo(
        (1 - a) * (own + (1 - own) * q(days)) + a * (P + (1 - P) * qPool),
        10
      );
      // The pool, A320s and all, sits below the number's own planes: leaning
      // on it less a few days out reads higher than SWAP_POOL_WEIGHT would.
      if (days < SWAP_POOL_NEAR_DAYS) {
        expect(v.pred.probability).toBeGreaterThan(atPoolWeight(p, days, qPool) + 0.01);
      }
    }

    // A leg's figure keeps SWAP_POOL_WEIGHT a few days out: the replay found
    // the number path's lift, not the legs'.
    const leg = predictLegOrFlight(reader, "UA101", null, null, now);
    const qPool = (q(NUMBER_POOL_NEAR_DAYS) * offMax9) / (offMax9 + offA320);
    const v = await ask(reader, "UA101", isoDay(today + NUMBER_POOL_NEAR_DAYS * DAY_SEC), now);
    if (v.kind !== "prediction") throw new Error(`expected a prediction, got ${v.kind}`);
    expect(v.pred.probability).toBeCloseTo(
      atPoolWeight(leg.probability, NUMBER_POOL_NEAR_DAYS, qPool),
      10
    );
  });
});

describe("odds for a date ahead: the flight answer", () => {
  test("a flight today or tomorrow keeps today's figure exactly", async () => {
    const { reader, now, today } = seeded();
    const served = predictLegOrFlight(reader, "UA100", null, null, now);
    for (const days of [0, 1]) {
      const v = await ask(reader, "UA100", isoDay(today + days * DAY_SEC), now);
      if (v.kind !== "prediction") throw new Error(`expected a prediction, got ${v.kind}`);
      expect(v.pred).toEqual(served);
    }
  });

  test("on a route it has no odds of its own on, the figure for a date is still the number's", () => {
    const { reader, now } = seeded({ pool: true });
    const number = predictFlight(reader, "UA100");
    const asked = predictLegOrFlight(reader, "UA100", "DEN", "BOS", now);
    expect(asked).toEqual({ ...number, confidence: "low" });
    const families = numberFamilies(reader, "UA100", now);
    for (const days of [2, 3, 5, 14]) {
      const on = (pred: typeof number) => oddsOnDate(reader, pred, families, days, now).probability;
      expect(on(number)).not.toBe(number.probability);
      expect(on(asked)).toBe(on(number));
    }
  });

  test("weeks out, the number's figure adds its type's installs by then: p + (1 − p)·q", async () => {
    const { reader, now, today } = seeded();
    const p = predictLegOrFlight(reader, "UA100", null, null, now).probability;
    expect([...numberFamilies(reader, "UA100", now).keys()]).toEqual(["B737-MAX9"]);
    let last = p;
    for (const days of [2, 7, 14, 21]) {
      const v = await ask(reader, "UA100", isoDay(today + days * DAY_SEC), now);
      if (v.kind !== "prediction") throw new Error(`expected a prediction, got ${v.kind}`);
      expect(v.pred.probability).toBeCloseTo(p + (1 - p) * q(days), 10);
      expect(v.pred.probability).toBeGreaterThan(last);
      last = v.pred.probability;
    }
  });

  test("a number on one logged leg projects from that leg's draws, as it is priced", async () => {
    const { reader, now, today } = seeded();
    const served = predictLegOrFlight(reader, "UA101", null, null, now);
    const families = oddsFamilies(reader, "UA101", null, null, now);
    expect([...families.keys()]).toEqual(["B737-MAX9"]);
    const v = await ask(reader, "UA101", isoDay(today + 14 * DAY_SEC), now);
    if (v.kind !== "prediction") throw new Error(`expected a prediction, got ${v.kind}`);
    expect(v.pred.probability).toBeCloseTo(
      served.probability + (1 - served.probability) * q(14),
      10
    );
    // Asked for that leg by name, the same figure.
    const scoped = await resolveFlightVerdict(
      AIRLINES.UA,
      reader,
      "UA101",
      isoDay(today + 14 * DAY_SEC),
      { lookupTail: null, now, leg: { origin: "SFO", destination: "LAX" } }
    );
    if (scoped.kind !== "prediction") throw new Error(`expected a prediction, got ${scoped.kind}`);
    expect(scoped.pred.probability).toBeCloseTo(v.pred.probability, 10);
  });

  test("only the probability moves", async () => {
    const { reader, now, today } = seeded();
    const near = await ask(reader, "UA100", isoDay(today + DAY_SEC), now);
    const far = await ask(reader, "UA100", isoDay(today + 21 * DAY_SEC), now);
    if (near.kind !== "prediction" || far.kind !== "prediction") throw new Error("not odds");
    const { probability: _a, ...nearRest } = near.pred;
    const { probability: _b, ...farRest } = far.pred;
    expect(farRest).toEqual(nearRest);
  });

  test("a type with no installs in the last 30 days adds none", async () => {
    const { reader, now, today } = seeded({ recent: false });
    const served = predictLegOrFlight(reader, "UA100", null, null, now);
    const v = await ask(reader, "UA100", isoDay(today + 21 * DAY_SEC), now);
    if (v.kind !== "prediction") throw new Error(`expected a prediction, got ${v.kind}`);
    expect(v.pred).toEqual(served);
  });

  test("a number priced from no draw (a cold start) is not moved", async () => {
    const { reader, now, today } = seeded();
    const served = predictLegOrFlight(reader, "UA4321", null, null, now);
    expect(served.n_observations).toBe(0);
    const v = await ask(reader, "UA4321", isoDay(today + 21 * DAY_SEC), now);
    if (v.kind !== "prediction") throw new Error(`expected a prediction, got ${v.kind}`);
    expect(v.pred).toEqual(served);
    expect(oddsOnDate(reader, served, new Map(), 21)).toBe(served);
  });

  test("past 21 days the figure stops rising: 45 days out reads as 21", async () => {
    const { reader, now, today } = seeded();
    const at = async (fn: string, days: number) => {
      const v = await ask(reader, fn, isoDay(today + days * DAY_SEC), now);
      if (v.kind !== "prediction") throw new Error(`expected a prediction, got ${v.kind}`);
      return v.pred;
    };
    for (const fn of ["UA100", "UA101"]) {
      const at21 = await at(fn, 21);
      expect(at21.probability).toBeGreaterThan((await at(fn, 20)).probability);
      for (const days of [22, 45, 90]) expect(await at(fn, days)).toEqual(at21);
    }
  });

  test("a United Express number keeps today's figure at any date", async () => {
    const { reader, now, today } = seeded();
    const served = predictLegOrFlight(reader, "UA5100", null, null, now);
    // Priced from MAX 9 draws still installing: the projection would move it.
    expect(served.n_observations).toBeGreaterThan(0);
    const families = numberFamilies(reader, "UA5100", now);
    expect([...families.keys()]).toEqual(["B737-MAX9"]);
    expect(oddsOnDate(reader, served, families, 14, now)).toBe(served);
    for (const days of [2, 7, 14, 21, 45]) {
      const v = await ask(reader, "UA5100", isoDay(today + days * DAY_SEC), now);
      if (v.kind !== "prediction") throw new Error(`expected a prediction, got ${v.kind}`);
      expect(v.pred).toEqual(served);
    }
  });

  test("a tail already assigned keeps its firm answer", async () => {
    const { db, reader, now, today } = seeded();
    const day = today + 14 * DAY_SEC;
    addFlight(db, "N2000", "UA100", "SFO", day + 15 * 3600, { arrivalAirport: "LAX" });
    const v = await ask(reader, "UA100", isoDay(day), now);
    expect(v.kind).toBe("scheduled");
  });
});

describe("odds for a date ahead: the public answers", () => {
  const realFetch = globalThis.fetch;
  beforeAll(() => {
    globalThis.fetch = (() => Promise.reject(new Error("network disabled"))) as never;
    setAssignmentFetcher(async () => []);
  });
  afterAll(() => {
    globalThis.fetch = realFetch;
    setAssignmentFetcher(null);
  });

  test("/api/check-flight: same keys, a higher figure weeks out", async () => {
    const { db, today } = seeded();
    const app = createApp(db);
    const at = (days: number) =>
      jsonOf(
        app,
        `/api/check-flight?flight_number=UA100&date=${isoDay(today + days * DAY_SEC)}`,
        UA_HOST
      );
    const near = await at(1);
    const far = await at(21);
    expect(Object.keys(far).sort()).toEqual(Object.keys(near).sort());
    expect(Object.keys(far.prediction).sort()).toEqual(Object.keys(near.prediction).sort());
    expect(far.hasStarlink).toBe(near.hasStarlink);
    expect(far.prediction.probability).toBeGreaterThan(near.prediction.probability);
  });

  test("/api/check-flight: an Express number's prediction weeks out is tomorrow's", async () => {
    const { db, today } = seeded();
    const app = createApp(db);
    const at = (days: number) =>
      jsonOf(
        app,
        `/api/check-flight?flight_number=UA5100&date=${isoDay(today + days * DAY_SEC)}`,
        UA_HOST
      );
    const near = await at(1);
    expect(near.prediction.probability).toBeGreaterThan(0);
    for (const days of [14, 45]) expect((await at(days)).prediction).toEqual(near.prediction);
  });

  test("MCP predict_flight_starlink: a date weeks out reads the projected figure; none or tomorrow, today's", async () => {
    const { db, today } = seeded();
    const app = createApp(db);
    const call = (args: Record<string, unknown>) =>
      mcpTool(app, UA_HOST, "predict_flight_starlink", { flight_number: "UA100", ...args });
    const undated = await call({});
    const tomorrow = await call({ date: addDaysISO(isoDay(today), 1) });
    const far = await call({ date: addDaysISO(isoDay(today), 21) });
    expect(tomorrow.text).toBe(undated.text);
    expect(far.text).not.toBe(undated.text);
    const pctOf = (t: string) => Number(t.match(/(\d+)% Starlink probability/)?.[1]);
    expect(pctOf(far.text)).toBeGreaterThan(pctOf(undated.text));
  });
});
