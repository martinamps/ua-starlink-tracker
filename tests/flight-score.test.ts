/**
 * The flight-level precision score, on seeded check-log rows: the test
 * snapshot may hold no firm calls at all. Every belief is an earlier row of
 * the log, never fleet state, so the databases here carry no fleet rows.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readPrecisionScore, storePrecisionScore } from "../src/database/precision-store";
import { GAUGES, metrics } from "../src/observability/metrics";
import { computePrecision, runPrecisionStep } from "../src/scripts/precision-backtest";
import { runSheetScrape } from "../src/scripts/sheet-scrape";
import { applyUnitedObservation, classifyCheckResult } from "../src/scripts/united-verdict";
import type { fetchAllSheets } from "../src/utils/utils";
import { makeFreshDb } from "./helpers";

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;

interface Seed {
  tail: string;
  at: number;
  starlink?: boolean | null;
  provider?: string | null;
  confirmed?: 0 | 1 | null;
  error?: string | null;
  flight?: string | null;
}

function seed(db: Database, r: Seed): void {
  const starlink = r.starlink === undefined ? null : r.starlink;
  const provider =
    r.provider !== undefined
      ? r.provider
      : starlink === null
        ? null
        : starlink
          ? "Starlink"
          : "Viasat";
  db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, error, tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, ?, ?, ?, 'UA')`
  ).run(
    r.tail,
    r.at,
    starlink === null ? null : starlink ? 1 : 0,
    provider,
    r.flight ?? null,
    r.error ?? null,
    r.confirmed === undefined ? 1 : r.confirmed
  );
}

/** A check that found `actual` on the flight in place of `expected`, as applyUnitedObservation writes it. */
function seedSwap(
  db: Database,
  o: {
    expected: string;
    actual: string;
    at: number;
    flight: string;
    actualStarlink: boolean | null;
  }
): void {
  seed(db, {
    tail: o.expected,
    at: o.at,
    confirmed: 0,
    error: `Aircraft mismatch: flight has ${o.actual}`,
    flight: o.flight,
  });
  if (o.actualStarlink !== null) {
    seed(db, { tail: o.actual, at: o.at, starlink: o.actualStarlink, flight: o.flight });
  }
}

const believe = (db: Database, tail: string, starlink: boolean, at = NOW - 5 * DAY) =>
  seed(db, { tail, at, starlink });

function captureGauges(
  run: () => void
): { name: string; value: number; tags: Record<string, unknown> }[] {
  const calls: { name: string; value: number; tags: Record<string, unknown> }[] = [];
  const original = metrics.gauge;
  metrics.gauge = (name, value, tags) => {
    calls.push({ name, value, tags: { ...tags } });
  };
  try {
    run();
  } finally {
    metrics.gauge = original;
  }
  return calls;
}

describe("flight-level score: swaps", () => {
  test("a swap onto a plane with the same answer is right, and the check counts once", () => {
    const db = makeFreshDb();
    believe(db, "N1YES", true);
    believe(db, "N2YES", true, NOW - 4 * DAY);
    seedSwap(db, {
      expected: "N1YES",
      actual: "N2YES",
      at: NOW,
      flight: "UA10",
      actualStarlink: true,
    });

    const r = computePrecision(db, 14);
    // Three rows describe checks (two beliefs, one swap); the captured row is the swap's own.
    expect(r.flight.checks).toBe(3);
    expect(r.flight.yes).toMatchObject({ n: 1, correct: 1, swapMisses: 0 });
    expect(r.flight.unscored).toEqual({ noBelief: 2, noReading: 0, error: 0, swapNoReading: 0 });
    expect(r.swap).toEqual({ identified: 3, swaps: 1, share: 1 / 3 });
    // The plane level still reads the captured row as a re-read of N2YES, as before.
    expect(r.yes).toMatchObject({ n: 1, correct: 1 });
    expect(r.noFirmCall).toBe(2);
    db.close();
  });

  test("a swap onto a plane without Starlink is a wrong yes, cause swap", () => {
    const db = makeFreshDb();
    believe(db, "N1YES", true);
    seedSwap(db, {
      expected: "N1YES",
      actual: "N3NO",
      at: NOW,
      flight: "UA11",
      actualStarlink: false,
    });

    const r = computePrecision(db, 14);
    expect(r.flight.yes).toMatchObject({
      n: 1,
      correct: 0,
      swapMisses: 1,
      staleMisses: 0,
      unattributedMisses: 0,
    });
    expect(r.flight.yes.precision).toBe(0);
    // The plane level cannot see it: the swap row is no clean observation, and N3NO's is a first sighting.
    expect(r.yes.n).toBe(0);
    expect(r.yes.swapMisses + r.no.swapMisses).toBe(0);
    db.close();
  });

  test("a swap onto a Starlink plane is a wrong no, cause swap", () => {
    const db = makeFreshDb();
    believe(db, "N4NO", false);
    seedSwap(db, {
      expected: "N4NO",
      actual: "N2YES",
      at: NOW,
      flight: "UA12",
      actualStarlink: true,
    });

    const r = computePrecision(db, 14);
    expect(r.flight.no).toMatchObject({ n: 1, correct: 0, swapMisses: 1 });
    expect(r.flight.yes.n).toBe(0);
    db.close();
  });

  test("a swap whose other plane gave no reading is counted as a swap and not scored", () => {
    const db = makeFreshDb();
    believe(db, "N1YES", true);
    seedSwap(db, {
      expected: "N1YES",
      actual: "N5",
      at: NOW,
      flight: "UA13",
      actualStarlink: null,
    });

    const r = computePrecision(db, 14);
    expect(r.flight.yes.n + r.flight.no.n).toBe(0);
    expect(r.flight.unscored.swapNoReading).toBe(1);
    expect(r.swap.swaps).toBe(1);
    db.close();
  });

  test("a later separate check of the other plane is not taken for the swap's reading", () => {
    const db = makeFreshDb();
    believe(db, "N1YES", true);
    seedSwap(db, {
      expected: "N1YES",
      actual: "N5",
      at: NOW - DAY,
      flight: "UA13",
      actualStarlink: null,
    });
    seed(db, { tail: "N5", at: NOW, starlink: false, flight: "UA13" });

    const r = computePrecision(db, 14);
    expect(r.flight.unscored.swapNoReading).toBe(1);
    expect(r.flight.yes.n).toBe(0);
    // N5's own check is its first: a check of its own, with no belief to score.
    expect(r.flight.checks).toBe(3);
    expect(r.flight.unscored.noBelief).toBe(2);
    db.close();
  });

  test("the rows the real write path stores for a swap pair up", () => {
    const db = makeFreshDb();
    believe(db, "N1YES", true);
    const verdict = classifyCheckResult(
      {
        hasStarlink: false,
        wifiProvider: "Viasat",
        tailNumber: "N3NO",
        shipNumber: null,
        aircraftType: "737-900",
        flightNumber: "UA14",
        date: "2026-12-01",
        origin: "ORD",
        destination: "DEN",
      },
      "N1YES",
      new Map()
    );
    const quiet = { info: () => {}, warn: () => {} };
    applyUnitedObservation(db, verdict, {
      flightNumber: "UA14",
      aircraftType: "737-900",
      log: quiet,
    });

    const r = computePrecision(db, 14);
    expect(r.flight.checks).toBe(2);
    expect(r.flight.yes).toMatchObject({ n: 1, correct: 0, swapMisses: 1 });
    expect(r.swap.swaps).toBe(1);
    db.close();
  });
});

describe("flight-level score: what is and is not scored", () => {
  test("a plane's first check has no belief: counted apart, not right", () => {
    const db = makeFreshDb();
    seed(db, { tail: "N6NEW", at: NOW, starlink: true, flight: "UA20" });

    const r = computePrecision(db, 14);
    expect(r.flight.checks).toBe(1);
    expect(r.flight.yes.n + r.flight.no.n).toBe(0);
    expect(r.flight.unscored.noBelief).toBe(1);
    expect(r.noFirmCall).toBe(1);
    expect(r.swap).toEqual({ identified: 1, swaps: 0, share: 0 });
    db.close();
  });

  test("an error row and a page with no provider are not scored and name no plane", () => {
    const db = makeFreshDb();
    believe(db, "N1YES", true);
    seed(db, { tail: "N1YES", at: NOW - 60, confirmed: null, error: "Process exited with code 1" });
    seed(db, { tail: "N1YES", at: NOW - 30, starlink: false, provider: null, confirmed: null });
    seed(db, {
      tail: "N1YES",
      at: NOW,
      confirmed: null,
      error: "Tail not extracted — cannot attribute non-Starlink result",
    });

    const r = computePrecision(db, 14);
    expect(r.flight.checks).toBe(4);
    expect(r.flight.yes.n + r.flight.no.n).toBe(0);
    expect(r.flight.unscored).toEqual({ noBelief: 1, noReading: 1, error: 2, swapNoReading: 0 });
    expect(r.swap.identified).toBe(1);
    // None of the three read a flight, so the newest check is still the belief's.
    expect(r.newestCheckAt).toBe(NOW - 5 * DAY);
    db.close();
  });

  test("a Starlink reading with no tail on the page is scored; a miss is unattributed", () => {
    const db = makeFreshDb();
    believe(db, "N4NO", false);
    seed(db, { tail: "N4NO", at: NOW, starlink: true, confirmed: null, flight: "UA21" });

    const r = computePrecision(db, 14);
    expect(r.flight.no).toMatchObject({ n: 1, correct: 0, unattributedMisses: 1, swapMisses: 0 });
    expect(r.swap.identified).toBe(1);
    db.close();
  });

  test("one plane read many times: each read is scored against the read before it", () => {
    const db = makeFreshDb();
    for (let i = 5; i >= 1; i--) seed(db, { tail: "N7", at: NOW - i * DAY, starlink: false });
    seed(db, { tail: "N7", at: NOW, starlink: true });
    // A later read never reaches back: every earlier no stays right.
    const r = computePrecision(db, 14);
    expect(r.flight.checks).toBe(6);
    expect(r.flight.no).toMatchObject({ n: 5, correct: 4, staleMisses: 1 });
    expect(r.flight.yes.n).toBe(0);
    expect(r.flight.unscored.noBelief).toBe(1);
    // With no swap in the window the two levels agree.
    expect(r.no).toMatchObject({ n: 5, correct: 4, staleMisses: 1 });
    db.close();
  });

  test("a belief from before the window still counts; a check before it does not", () => {
    const db = makeFreshDb();
    believe(db, "N1YES", true, NOW - 40 * DAY);
    seed(db, { tail: "N1YES", at: NOW, starlink: true });

    const r = computePrecision(db, 14);
    expect(r.flight.checks).toBe(1);
    expect(r.flight.yes).toMatchObject({ n: 1, correct: 1 });
    db.close();
  });

  test("an empty window: zeros, no share, no newest check", () => {
    const db = makeFreshDb();
    const r = computePrecision(db, 14);
    expect(r.flight.checks).toBe(0);
    expect(r.flight.yes.n + r.flight.no.n + r.yes.n + r.no.n).toBe(0);
    expect(r.swap).toEqual({ identified: 0, swaps: 0, share: null });
    expect(r.newestCheckAt).toBeNull();
    db.close();
  });

  test("the flight level never counts more checks than rows, nor scores more than it counts", () => {
    const db = makeFreshDb();
    believe(db, "N1YES", true);
    believe(db, "N4NO", false);
    seedSwap(db, {
      expected: "N1YES",
      actual: "N4NO",
      at: NOW - 100,
      flight: "UA30",
      actualStarlink: false,
    });
    seedSwap(db, {
      expected: "N4NO",
      actual: "N1YES",
      at: NOW - 50,
      flight: "UA31",
      actualStarlink: true,
    });
    seed(db, { tail: "N1YES", at: NOW, starlink: true });

    const r = computePrecision(db, 14);
    const rows = (
      db.query("SELECT COUNT(*) AS n FROM starlink_verification_log").get() as { n: number }
    ).n;
    const u = r.flight.unscored;
    const unscored = u.noBelief + u.noReading + u.error + u.swapNoReading;
    expect(rows).toBe(7);
    expect(r.flight.checks).toBe(5);
    expect(r.flight.yes.n + r.flight.no.n + unscored).toBe(r.flight.checks);
    for (const b of [r.flight.yes, r.flight.no]) {
      expect(b.correct + b.swapMisses + b.staleMisses + b.unattributedMisses).toBe(b.n);
    }
    db.close();
  });
});

describe("the stored score", () => {
  test("nothing stored, or a row of another shape, reads as null", () => {
    const db = makeFreshDb();
    expect(readPrecisionScore(db, "UA")).toBeNull();
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('UA:precisionScore', ?)").run(
      "{oops"
    );
    expect(readPrecisionScore(db, "UA")).toBeNull();
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('UA:precisionScore', ?)").run(
      JSON.stringify({ v: 1, computedAt: NOW })
    );
    expect(readPrecisionScore(db, "UA")).toBeNull();
    db.close();
  });

  test("the hourly step stores both levels, the swap share and both times, for United only", () => {
    const db = makeFreshDb();
    believe(db, "N1YES", true);
    seedSwap(db, {
      expected: "N1YES",
      actual: "N3NO",
      at: NOW - 10,
      flight: "UA40",
      actualStarlink: false,
    });

    const r = runPrecisionStep(db, 14, NOW + 5);
    const s = readPrecisionScore(db, "UA");
    expect(s).not.toBeNull();
    expect(s?.computedAt).toBe(NOW + 5);
    expect(s?.newestCheckAt).toBe(NOW - 10);
    expect(s?.windowDays).toBe(14);
    expect(s?.windowEnd).toBe(r.anchor);
    expect(s?.plane.noBelief).toBe(2);
    expect(s?.flight.checks).toBe(2);
    expect(s?.flight.yes).toEqual({ n: 1, right: 0, swap: 1, stale: 0, unattributed: 0 });
    expect(s?.swap).toEqual({ identified: 2, swaps: 1, share: 0.5 });
    expect(readPrecisionScore(db, "AS")).toBeNull();
    db.close();
  });

  test("a stored score reads back as written", () => {
    const db = makeFreshDb();
    const counts = { n: 3, right: 2, swap: 1, stale: 0, unattributed: 0 };
    const score = {
      v: 1 as const,
      computedAt: NOW,
      newestCheckAt: null,
      windowDays: 14,
      windowEnd: NOW,
      plane: { yes: counts, no: counts, noBelief: 0 },
      flight: {
        checks: 6,
        yes: counts,
        no: counts,
        unscored: { noBelief: 0, noReading: 0, error: 0, swapNoReading: 0 },
      },
      swap: { identified: 0, swaps: 0, share: null },
    };
    storePrecisionScore(db, "UA", score);
    expect(readPrecisionScore(db, "UA")).toEqual(score);
    db.close();
  });
});

describe("the hourly step and the sheet read", () => {
  const scoredDb = () => {
    const db = makeFreshDb();
    believe(db, "N1YES", true);
    seed(db, { tail: "N1YES", at: NOW - 10, starlink: true, flight: "UA50" });
    return db;
  };

  async function scrapeWith(fetchSheets: typeof fetchAllSheets, current = true) {
    const db = scoredDb();
    const before = Math.floor(Date.now() / 1000);
    let outcome = "";
    const gauges = await (async () => {
      const calls: string[] = [];
      const original = metrics.gauge;
      metrics.gauge = (name) => {
        calls.push(name);
      };
      try {
        outcome = (await runSheetScrape(db, fetchSheets, { isCurrent: () => current })).outcome;
      } finally {
        metrics.gauge = original;
      }
      return calls;
    })();
    const stored = readPrecisionScore(db, "UA");
    db.close();
    return { outcome, gauges, stored, before };
  }

  test("a sheet read that throws still leaves a fresh stored score and its gauges", async () => {
    const down = (async () => {
      throw new Error("HTTP 403 from sheets");
    }) as unknown as typeof fetchAllSheets;
    const { outcome, gauges, stored, before } = await scrapeWith(down);
    expect(outcome).toBe("error");
    expect(stored?.computedAt).toBeGreaterThanOrEqual(before);
    expect(stored?.flight.yes).toMatchObject({ n: 1, right: 1 });
    expect(gauges).toContain(GAUGES.PRECISION_FIRM_CALL);
    expect(gauges).toContain(GAUGES.PRECISION_FLIGHT_CALL);
  });

  test("a refused sheet answer still leaves a fresh stored score and its gauges", async () => {
    const blockedPage = (async () => ({
      totalAircraftCount: 900,
      starlinkAircraft: [],
      fleetStats: {
        express: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
        mainline: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
      },
    })) as unknown as typeof fetchAllSheets;
    const { outcome, gauges, stored, before } = await scrapeWith(blockedPage);
    expect(outcome).toBe("refused");
    expect(stored?.computedAt).toBeGreaterThanOrEqual(before);
    expect(gauges).toContain(GAUGES.PRECISION_FLIGHT_CALL_N);
  });

  test("a run abandoned during its sheet read has already scored", async () => {
    const slow = (async () => ({})) as unknown as typeof fetchAllSheets;
    const { outcome, stored, before } = await scrapeWith(slow, false);
    expect(outcome).toBe("abandoned");
    expect(stored?.computedAt).toBeGreaterThanOrEqual(before);
  });
});

describe("precision gauges", () => {
  test("the old three keep their names; the new ones use the same tag keys and always an airline", () => {
    const db = makeFreshDb();
    believe(db, "N1YES", true);
    seedSwap(db, {
      expected: "N1YES",
      actual: "N3NO",
      at: NOW,
      flight: "UA60",
      actualStarlink: false,
    });
    const calls = captureGauges(() => runPrecisionStep(db, 14));
    db.close();

    const names = new Set(calls.map((c) => c.name));
    expect(names).toContain("precision.firm_call");
    expect(names).toContain("precision.firm_call.n");
    expect(names).toContain("precision.firm_call.miss");
    for (const name of [
      GAUGES.PRECISION_FLIGHT_CALL_N,
      GAUGES.PRECISION_FLIGHT_CALL_MISS,
      GAUGES.PRECISION_FLIGHT_CALL_UNSCORED,
      GAUGES.PRECISION_SWAP_SHARE,
      GAUGES.PRECISION_SWAP_N,
      GAUGES.PRECISION_SWAP_CHECKS,
    ]) {
      expect(names).toContain(name);
    }
    const allowed = new Set(["airline", "window", "call", "cause"]);
    for (const c of calls) {
      expect(c.tags.airline).toBe("united");
      expect(c.tags.window).toBe("14d");
      for (const key of Object.keys(c.tags)) expect(allowed.has(key)).toBe(true);
    }
    const swapMiss = calls.find(
      (c) =>
        c.name === GAUGES.PRECISION_FLIGHT_CALL_MISS &&
        c.tags.call === "yes" &&
        c.tags.cause === "swap"
    );
    expect(swapMiss?.value).toBe(1);
  });

  test("a share with nothing under it is not sent", () => {
    const db = makeFreshDb();
    const calls = captureGauges(() => runPrecisionStep(db, 14));
    db.close();
    const names = calls.map((c) => c.name);
    expect(names).not.toContain(GAUGES.PRECISION_FLIGHT_CALL);
    expect(names).not.toContain(GAUGES.PRECISION_SWAP_SHARE);
    expect(names).toContain(GAUGES.PRECISION_FLIGHT_CALL_N);
  });
});
