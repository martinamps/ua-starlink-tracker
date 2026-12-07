/**
 * The hourly precision score, stored as one `meta` row per airline so a page
 * can read it with a single keyed read instead of re-scanning the check log.
 * Written by runPrecisionStep (src/scripts/precision-backtest.ts); counts
 * only, so a reader states n beside any share it prints.
 */

import type { Database } from "bun:sqlite";
import { getMeta, setMeta } from "./database";

export const PRECISION_SCORE_KEY = "precisionScore";

export interface StoredCallCounts {
  n: number;
  right: number;
  /** Misses by cause; n - right is their sum. */
  swap: number;
  stale: number;
  unattributed: number;
}

export interface StoredPrecisionScore {
  v: 1;
  /** Unix seconds the score was computed. */
  computedAt: number;
  /** Unix seconds of the newest check that read a flight in the window; null when none did. */
  newestCheckAt: number | null;
  windowDays: number;
  /** Unix seconds the window ends on (the newest error-free check). */
  windowEnd: number;
  /** Re-reads of the same aircraft: the long-standing firm_call gauges. */
  plane: { yes: StoredCallCounts; no: StoredCallCounts; noBelief: number };
  /** One count per check of a flight, whichever aircraft was on it. */
  flight: {
    checks: number;
    yes: StoredCallCounts;
    no: StoredCallCounts;
    unscored: { noBelief: number; noReading: number; error: number; swapNoReading: number };
  };
  /** Checks that named the aircraft on the flight, and how many named another one. */
  swap: { identified: number; swaps: number; share: number | null };
}

export function storePrecisionScore(
  db: Database,
  airline: string,
  score: StoredPrecisionScore
): void {
  setMeta(db, PRECISION_SCORE_KEY, JSON.stringify(score), airline);
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

function isCallCounts(v: unknown): v is StoredCallCounts {
  const c = v as StoredCallCounts | null;
  return (
    !!c &&
    isCount(c.n) &&
    isCount(c.right) &&
    isCount(c.swap) &&
    isCount(c.stale) &&
    isCount(c.unattributed)
  );
}

/**
 * The stored score, or null when none was written or the row is not the
 * shape this version writes. It applies no freshness or sample-size rule:
 * a caller that prints a figure owns those (computedAt, newestCheckAt, n).
 */
export function readPrecisionScore(db: Database, airline: string): StoredPrecisionScore | null {
  return parsePrecisionScore(getMeta(db, PRECISION_SCORE_KEY, airline));
}

/** readPrecisionScore over a row already read, as a scoped reader's getMeta returns it. */
export function parsePrecisionScore(raw: string | null): StoredPrecisionScore | null {
  if (!raw) return null;
  let s: StoredPrecisionScore;
  try {
    s = JSON.parse(raw);
  } catch {
    return null;
  }
  const u = s?.flight?.unscored;
  const ok =
    s?.v === 1 &&
    isCount(s.computedAt) &&
    (s.newestCheckAt === null || isCount(s.newestCheckAt)) &&
    isCount(s.windowDays) &&
    isCount(s.windowEnd) &&
    isCallCounts(s.plane?.yes) &&
    isCallCounts(s.plane?.no) &&
    isCount(s.plane.noBelief) &&
    isCount(s.flight.checks) &&
    isCallCounts(s.flight.yes) &&
    isCallCounts(s.flight.no) &&
    !!u &&
    isCount(u.noBelief) &&
    isCount(u.noReading) &&
    isCount(u.error) &&
    isCount(u.swapNoReading) &&
    isCount(s.swap?.identified) &&
    isCount(s.swap.swaps) &&
    (s.swap.share === null || isCount(s.swap.share));
  return ok ? s : null;
}
