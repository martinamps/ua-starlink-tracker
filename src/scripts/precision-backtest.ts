#!/usr/bin/env bun
/**
 * Firm-call precision harness.
 *
 * Measures: when check_flight returns a firm YES/NO (flight assigned to a tail
 * with a settled wifi status), how often does the passenger actually get what
 * we said?
 *
 * Two scores come out of one pass over the united.com check log, both
 * point-in-time correct (no dependency on current united_fleet state):
 *
 * Plane level (the firm_call gauges, unchanged): each clean observation is
 * scored against the most recent PRIOR tail-confirmed observation of the same
 * tail. It re-reads one aircraft, so it cannot see a flight that got another
 * aircraft: that check's row carries an error and is not a clean observation.
 *
 * Flight level (the flight_call gauges): one count per check of a flight.
 * The call is the same prior belief, for the tail we expected on the flight;
 * the outcome is what the aircraft united.com showed on that flight read as.
 *   - Expected tail on the flight: its own reading (as the plane level).
 *   - Another tail on the flight (tail_confirmed = 0): that aircraft's
 *     reading, which applyUnitedObservation writes as its own row straight
 *     after the mismatch row. Same answer as the call → right; the other
 *     answer → a miss with cause swap.
 *   - No tail on the page but a Starlink reading (tail_confirmed NULL): the
 *     flight's reading is known, the aircraft is not; a miss is unattributed.
 * Not scored, and counted apart instead of as right:
 *   - noBelief       the flight was read, but the expected tail had no
 *                    earlier confirmed reading (its first check)
 *   - swapNoReading  another tail was on the flight and no reading of it was
 *                    stored (the page errored or showed no provider)
 *   - error          the check failed, or read a non-Starlink provider with
 *                    no tail to attribute it to (stored without its reading)
 *   - noReading      the page loaded with no provider on it
 * The swap-captured row is that same check seen from the other aircraft, so
 * it is a plane-level observation but never a second flight-level check.
 *
 *   bun run precision                      # 30d window on default DB
 *   bun run precision -- --days=7
 *   bun run precision -- --db=.test-snapshot.sqlite --emit
 */

import { Database } from "bun:sqlite";
import { CLEAN_OBSERVATION_WHERE } from "../database/database";
import { type StoredCallCounts, storePrecisionScore } from "../database/precision-store";
import { GAUGES, metrics, normalizeAirlineTag } from "../observability/metrics";
import { info } from "../utils/logger";

interface CallBucket {
  n: number;
  correct: number;
  precision: number;
  swapMisses: number;
  staleMisses: number;
  unattributedMisses: number;
}

interface Row {
  id: number;
  tail_number: string;
  flight_number: string | null;
  checked_at: number;
  has_starlink: number | null;
  tail_confirmed: number | null;
  error: string | null;
  clean: number;
  prior_belief: number | null;
  prior_confirmed: number | null;
}

export interface FlightPrecision {
  /** Checks in the window, one per flight read attempt (swap-captured rows folded into their check). */
  checks: number;
  yes: CallBucket;
  no: CallBucket;
  unscored: { noBelief: number; noReading: number; error: number; swapNoReading: number };
}

export interface SwapShare {
  /** Checks whose page named the aircraft on the flight (tail_confirmed 0 or 1). */
  identified: number;
  /** Of those, the ones that named another aircraft than we expected. */
  swaps: number;
  share: number | null;
}

export interface PrecisionResult {
  windowDays: number;
  anchor: number;
  yes: CallBucket;
  no: CallBucket;
  noFirmCall: number;
  legacyPriorPct: number;
  flight: FlightPrecision;
  swap: SwapShare;
  /** Newest check in the window that read a flight (a reading, or another tail); null when none. */
  newestCheckAt: number | null;
}

// classifyCheckResult's error text for another tail on the flight; the tail
// after it is the only record of which aircraft the swap-captured row belongs to.
const MISMATCH_PREFIX = "Aircraft mismatch: flight has ";
// The mismatch row and its swap-captured row are written in one transaction,
// each stamped with its own clock read: the same second, or the next.
const CAPTURE_PAIR_SECS = 2;

const priorSubquery = (column: string) => `(SELECT p.${column}
           FROM starlink_verification_log p
          WHERE p.tail_number = v.tail_number
            AND p.source = 'united'
            AND ${CLEAN_OBSERVATION_WHERE}
            AND (p.tail_confirmed = 1 OR p.tail_confirmed IS NULL)
            AND p.checked_at < v.checked_at
          ORDER BY p.checked_at DESC
          LIMIT 1)`;

function tally(bucket: CallBucket, right: boolean, tailConfirmed: number | null) {
  bucket.n++;
  if (right) bucket.correct++;
  else if (tailConfirmed === 0) bucket.swapMisses++;
  else if (tailConfirmed === 1) bucket.staleMisses++;
  else bucket.unattributedMisses++;
}

/**
 * For each mismatch row, the swap-captured row of the same check: the first
 * later clean, tail-confirmed row for the tail the mismatch names, on the same
 * flight number, within CAPTURE_PAIR_SECS. Rows must be in (checked_at, id)
 * order. A captured row pairs with one mismatch only.
 */
function pairSwapCaptures(rows: Row[]): { captureOf: Map<number, Row>; captured: Set<number> } {
  const captureOf = new Map<number, Row>();
  const captured = new Set<number>();
  for (let i = 0; i < rows.length; i++) {
    const m = rows[i];
    if (m.tail_confirmed !== 0 || !m.error?.startsWith(MISMATCH_PREFIX)) continue;
    const actual = m.error.slice(MISMATCH_PREFIX.length).trim().toUpperCase();
    for (let j = i + 1; j < rows.length; j++) {
      const c = rows[j];
      if (c.checked_at > m.checked_at + CAPTURE_PAIR_SECS) break;
      if (
        c.id > m.id &&
        c.clean === 1 &&
        c.tail_confirmed === 1 &&
        c.flight_number === m.flight_number &&
        c.tail_number.toUpperCase() === actual &&
        !captured.has(c.id)
      ) {
        captureOf.set(m.id, c);
        captured.add(c.id);
        break;
      }
    }
  }
  return { captureOf, captured };
}

export function computePrecision(db: Database, windowDays = 30): PrecisionResult {
  const anchor =
    (
      db
        .query(
          "SELECT MAX(checked_at) as m FROM starlink_verification_log WHERE source='united' AND error IS NULL"
        )
        .get() as { m: number | null }
    ).m ?? Math.floor(Date.now() / 1000);
  const windowStart = anchor - windowDays * 86400;

  const rows = db
    .query(`
      SELECT
        v.id, v.tail_number, v.flight_number, v.checked_at, v.has_starlink, v.tail_confirmed,
        v.error,
        (${CLEAN_OBSERVATION_WHERE}) AS clean,
        ${priorSubquery("has_starlink")} AS prior_belief,
        ${priorSubquery("tail_confirmed")} AS prior_confirmed
      FROM starlink_verification_log v
      WHERE v.source = 'united'
        AND v.checked_at > ?
      ORDER BY v.checked_at, v.id
    `)
    .all(windowStart) as Row[];

  const mk = (): CallBucket => ({
    n: 0,
    correct: 0,
    precision: 0,
    swapMisses: 0,
    staleMisses: 0,
    unattributedMisses: 0,
  });
  const yes = mk();
  const no = mk();
  let noFirmCall = 0;
  let legacyPriors = 0;
  let totalPriors = 0;

  for (const r of rows) {
    if (r.clean !== 1) continue;
    if (r.prior_belief === null) {
      noFirmCall++;
      continue;
    }
    totalPriors++;
    if (r.prior_confirmed === null) legacyPriors++;
    tally(r.prior_belief === 1 ? yes : no, r.has_starlink === r.prior_belief, r.tail_confirmed);
  }

  const flight: FlightPrecision = {
    checks: 0,
    yes: mk(),
    no: mk(),
    unscored: { noBelief: 0, noReading: 0, error: 0, swapNoReading: 0 },
  };
  const swap: SwapShare = { identified: 0, swaps: 0, share: null };
  let newestCheckAt: number | null = null;
  const { captureOf, captured } = pairSwapCaptures(rows);

  for (const r of rows) {
    if (captured.has(r.id)) continue;
    flight.checks++;
    const swapped = r.tail_confirmed === 0;
    if (swapped || r.tail_confirmed === 1) swap.identified++;
    if (swapped) swap.swaps++;

    const reading =
      r.clean === 1 ? r.has_starlink : swapped ? (captureOf.get(r.id)?.has_starlink ?? null) : null;
    if (reading !== null || swapped) {
      newestCheckAt = Math.max(newestCheckAt ?? 0, r.checked_at);
    }
    if (reading === null) {
      if (swapped) flight.unscored.swapNoReading++;
      else if (r.error !== null) flight.unscored.error++;
      else flight.unscored.noReading++;
      continue;
    }
    if (r.prior_belief === null) {
      flight.unscored.noBelief++;
      continue;
    }
    tally(
      r.prior_belief === 1 ? flight.yes : flight.no,
      reading === r.prior_belief,
      r.tail_confirmed
    );
  }

  for (const b of [yes, no, flight.yes, flight.no]) b.precision = b.n > 0 ? b.correct / b.n : 0;
  swap.share = swap.identified > 0 ? swap.swaps / swap.identified : null;
  const legacyPriorPct = totalPriors > 0 ? legacyPriors / totalPriors : 0;

  return { windowDays, anchor, yes, no, noFirmCall, legacyPriorPct, flight, swap, newestCheckAt };
}

export function emitPrecisionGauges(r: PrecisionResult) {
  const base = { airline: normalizeAirlineTag("UA"), window: `${r.windowDays}d` };
  for (const [call, b] of [
    ["yes", r.yes],
    ["no", r.no],
  ] as const) {
    metrics.gauge(GAUGES.PRECISION_FIRM_CALL, b.precision, { ...base, call });
    metrics.gauge(GAUGES.PRECISION_FIRM_CALL_N, b.n, { ...base, call });
    metrics.gauge(GAUGES.PRECISION_FIRM_CALL_MISS, b.swapMisses, { ...base, call, cause: "swap" });
    metrics.gauge(GAUGES.PRECISION_FIRM_CALL_MISS, b.staleMisses, {
      ...base,
      call,
      cause: "stale",
    });
    metrics.gauge(GAUGES.PRECISION_FIRM_CALL_MISS, b.unattributedMisses, {
      ...base,
      call,
      cause: "unattributed",
    });
  }
  metrics.gauge(GAUGES.PRECISION_LEGACY_PRIOR_PCT, r.legacyPriorPct, base);

  for (const [call, b] of [
    ["yes", r.flight.yes],
    ["no", r.flight.no],
  ] as const) {
    // A share of nothing is not sent: 0 would read as every call wrong.
    if (b.n > 0) metrics.gauge(GAUGES.PRECISION_FLIGHT_CALL, b.precision, { ...base, call });
    metrics.gauge(GAUGES.PRECISION_FLIGHT_CALL_N, b.n, { ...base, call });
    for (const [cause, n] of [
      ["swap", b.swapMisses],
      ["stale", b.staleMisses],
      ["unattributed", b.unattributedMisses],
    ] as const) {
      metrics.gauge(GAUGES.PRECISION_FLIGHT_CALL_MISS, n, { ...base, call, cause });
    }
  }
  const u = r.flight.unscored;
  for (const [cause, n] of [
    ["no_belief", u.noBelief],
    ["no_reading", u.noReading],
    ["error", u.error],
    ["swap_no_reading", u.swapNoReading],
  ] as const) {
    metrics.gauge(GAUGES.PRECISION_FLIGHT_CALL_UNSCORED, n, { ...base, cause });
  }
  if (r.swap.share !== null) metrics.gauge(GAUGES.PRECISION_SWAP_SHARE, r.swap.share, base);
  metrics.gauge(GAUGES.PRECISION_SWAP_N, r.swap.swaps, base);
  metrics.gauge(GAUGES.PRECISION_SWAP_CHECKS, r.swap.identified, base);
}

const stored = (b: CallBucket): StoredCallCounts => ({
  n: b.n,
  right: b.correct,
  swap: b.swapMisses,
  stale: b.staleMisses,
  unattributed: b.unattributedMisses,
});

/**
 * The hourly step: score, send the gauges, store the result for UA. It reads
 * only the check log, so it needs nothing from the sheet read it runs beside.
 */
export function runPrecisionStep(
  db: Database,
  windowDays = 14,
  now: number = Math.floor(Date.now() / 1000)
): PrecisionResult {
  const r = computePrecision(db, windowDays);
  emitPrecisionGauges(r);
  storePrecisionScore(db, "UA", {
    v: 1,
    computedAt: now,
    newestCheckAt: r.newestCheckAt,
    windowDays: r.windowDays,
    windowEnd: r.anchor,
    plane: { yes: stored(r.yes), no: stored(r.no), noBelief: r.noFirmCall },
    flight: {
      checks: r.flight.checks,
      yes: stored(r.flight.yes),
      no: stored(r.flight.no),
      unscored: { ...r.flight.unscored },
    },
    swap: { ...r.swap },
  });
  return r;
}

function fmt(b: CallBucket, label: string) {
  const pct = b.n > 0 ? (b.precision * 100).toFixed(2) : "n/a ";
  const miss = b.n - b.correct;
  return `  ${label.padEnd(4)} n=${String(b.n).padStart(5)}  precision=${pct}${b.n > 0 ? "%" : ""}  misses=${miss} (swap=${b.swapMisses} stale=${b.staleMisses} unattributed=${b.unattributedMisses})`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const dbPath =
    args.find((a) => a.startsWith("--db="))?.slice(5) ?? process.env.DB_PATH ?? "plane-data.sqlite";
  const days = Number(args.find((a) => a.startsWith("--days="))?.slice(7) ?? 30);
  const emit = args.includes("--emit");

  const db = new Database(dbPath, { readonly: true });
  const r = computePrecision(db, days);
  db.close();

  const anchorIso = new Date(r.anchor * 1000).toISOString().slice(0, 16).replace("T", " ");
  console.log(`\n=== Firm-call precision · ${days}d window ending ${anchorIso} ===`);
  // An empty sample used to print "precision=0.00%" and "North-star bar: FAIL",
  // which reads as a real regression rather than "there is no data here" — the
  // exact failure mode you hit running this against an empty local DB.
  if (r.yes.n === 0 && r.no.n === 0 && r.flight.yes.n === 0 && r.flight.no.n === 0) {
    console.error(
      `\n  NO DATA: no firm calls in the ${days}d window (db=${dbPath}). Nothing was measured — this is not a precision result.\n`
    );
    process.exit(2);
  }
  console.log("  Plane level (re-reads of the same aircraft)");
  console.log(fmt(r.yes, "YES"));
  console.log(fmt(r.no, "NO"));
  console.log(`  (no firm call possible: ${r.noFirmCall} obs — first sighting of tail)`);
  const u = r.flight.unscored;
  console.log(`\n  Flight level (${r.flight.checks} checks, whichever aircraft was on the flight)`);
  console.log(fmt(r.flight.yes, "YES"));
  console.log(fmt(r.flight.no, "NO"));
  console.log(
    `  (not scored: ${u.noBelief} no earlier belief · ${u.swapNoReading} other aircraft, no reading · ${u.error} error · ${u.noReading} no provider on page)`
  );
  const share = r.swap.share === null ? "n/a" : `${(r.swap.share * 100).toFixed(2)}%`;
  console.log(
    `  Another aircraft on the flight: ${r.swap.swaps} of ${r.swap.identified} checks that named one (${share})`
  );
  if (r.legacyPriorPct > 0.05) {
    console.log(
      `  ⚠ ${(r.legacyPriorPct * 100).toFixed(0)}% of prior beliefs from legacy (tail_confirmed=NULL) rows — number is swap-contaminated until log fills`
    );
  }

  const bar = r.yes.precision >= 0.95 ? "PASS" : "FAIL";
  console.log(`\n  North-star bar (YES ≥95%): ${bar}\n`);

  if (emit) {
    emitPrecisionGauges(r);
    info(
      `precision gauges emitted: yes=${r.yes.precision.toFixed(4)} no=${r.no.precision.toFixed(4)}`
    );
  }
}
