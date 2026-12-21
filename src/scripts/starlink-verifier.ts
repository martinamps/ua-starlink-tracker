/**
 * Starlink Verification Runner
 * Verifies Starlink status for planes using United.com with rate limiting
 * Reads plane/flight data from local SQLite (including mismatched planes so they can self-heal)
 */

import type { Database } from "bun:sqlite";
import {
  getAllStarlinkPlanes,
  getLastCheckTimes,
  getListedUncountedLastReads,
  getSettledStarlinkTails,
  getUpcomingFlights,
  getVerificationStats,
  getWifiMismatches,
  initializeDatabase,
  logVerification,
  needsVerification,
  takeListingTurnFromVerifier,
  verificationWindowHours,
} from "../database/database";
import {
  COUNTERS,
  GAUGES,
  metrics,
  normalizeAircraftType,
  normalizeAirlineTag,
  normalizeFleet,
  normalizeWifiProvider,
  withSpan,
} from "../observability";
import { icaoToIata } from "../utils/airport-tz";
import { checkingBrowserRefused } from "../utils/checking-browser";
import { extractFlightNumber, pickVerifiableFlight, unitedLookupDate } from "../utils/constants";
import { type JobHandle, startJob } from "../utils/job-runner";
import { logger } from "../utils/logger";
import { sleep } from "../utils/sleep";
import {
  type GatedClass,
  UNITED_BUDGET_UNGATED,
  type UnitedBudgetState,
  type UnitedCheckClass,
  claimUnitedCheck,
  doneReadingTail,
  endUnitedCheck,
  recordUnitedCheckHeld,
  startReadingTail,
  unitedBudgetState,
} from "./united-check-budget";
import type { StarlinkCheckResult } from "./united-starlink-checker";
import { checkStarlinkStatusSubprocess } from "./united-starlink-checker-subprocess";
import {
  UNITED_SOURCE,
  type UnitedCheckCategory,
  applyUnitedObservation,
  classifyUnitedCheck,
  logUnitedCheckFailure,
} from "./united-verdict";

const VERIFICATION_DELAY_MS = 5000; // 5 seconds between checks to be polite

export interface VerifyPlaneStarlinkDeps {
  checker?: typeof checkStarlinkStatusSubprocess;
  /** The order due tails are taken in; a test passes another to measure against. */
  order?: typeof verifierOrder;
}

// Wrappers (not method refs) so shared verdict-core log lines keep this
// file's logger tag — the logger derives the tag from the call-site file.
// Block bodies on purpose: a single-expression arrow is a proper tail call
// in JSC and its stack frame (the tag source) gets elided.
const verdictLog = {
  info: (m: string) => {
    logger.info(m);
  },
  warn: (m: string) => {
    logger.warn(m);
  },
  debug: (m: string) => {
    logger.debug(m);
  },
};

// Verification-mode metric tags per verdict category. The mode difference vs
// discovery is deliberate: this ladder tags every tail-unknown cell
// "tail_unknown" and the degenerate no-provider cell "success".
const VERIFIER_RESULT_TAG: Record<UnitedCheckCategory, string> = {
  trusted_starlink: "success",
  trusted_other: "success",
  no_provider: "success",
  tail_unknown_positive: "tail_unknown",
  unattributable: "tail_unknown",
  tail_unknown: "tail_unknown",
  mismatch: "aircraft_mismatch",
  error: "error",
};

interface Flight {
  tail_number: string;
  flight_number: string;
  departure_airport: string;
  arrival_airport: string;
  departure_time: number;
  arrival_time: number;
}

interface Plane {
  TailNumber: string;
  Aircraft: string;
  WiFi: string;
  DateFound: string;
  OperatedBy: string;
  fleet: string;
}

// Tails where the sheet and the united.com consensus disagree are usually fresh
// retrofits united's feed hasn't caught up on — re-check daily instead of ~72h.
// A listed tail no count includes gets this pace after a failed read too: with
// no verdict of ours it fell to ~72h, and N20904 waited 54 h behind a "Flight
// not found" while its flights were listed every 8 h (13-15 Dec 2026).
export const DISPUTED_RECHECK_HOURS = 24;

/**
 * A listed tail no count includes, whose newest read named its old provider.
 * united.com changes its page some time after the fit, and on the daily pace a
 * rival's read caught N78448, N81449 and N32404 6 to 32 h before ours (7-20
 * Dec 2026). These are settle checks under the same budget: about 16 more a
 * day there, taken from the reserve and then from re-confirmations
 * (reports/old-provider-reread-sizing-2026-12-21.md).
 */
export const LISTED_OLD_PROVIDER_RECHECK_HOURS = 6;

/**
 * How long after the sheet lists a tail the shorter paces last, both of them:
 * past it the tail is back on its own pace, so a listing that never turns
 * costs about 4 checks a day for two weeks, not for as long as it stands
 * (N38446 read Viasat on all 38 checks from 17 Nov 2026). Of the listings
 * that turned in 7-20 Dec 2026, N32404 read Thales for 9.5 days after it was
 * listed, N94750 sat 13 days in its fit with no flight to read it by, and the
 * rest turned within about 3.3 days.
 */
export const LISTED_FAST_PACE_DAYS = 14;

// How far back the per-tail "last checked" read looks. Longer than any
// re-check window, so a tail it does not return is due whatever its window.
const LAST_CHECK_LOOKBACK_SECS = 8 * 24 * 3600;

/**
 * Get planes that need United verification.
 * Queries the local DB directly (including mismatched planes with
 * verified_wifi != 'Starlink') so they can self-heal on re-verification.
 *
 * Previously this pulled from /api/data which filters out mismatches —
 * creating a one-way door where a single false-negative permanently
 * hid a plane.
 */
interface PlaneToVerify {
  plane: Plane;
  flight: Flight;
  recheckHours?: number;
  budgetClass: UnitedCheckClass;
}

/**
 * The order due tails are taken in: disputed tails first, then the tail that
 * fell due first (its newest row plus its own window). Oldest row first put a
 * 48-hour tail behind every 90-hour tail read before it, so under the check
 * budget short windows waited longest (median 15 h late, 1-3 Dec 2026).
 * A tail with no row in the lookback is due from the start.
 */
export interface OrderRow {
  tail: string;
  /** On a settle pace of its own: disputed, or listed and not yet counted (recheckOf). */
  disputed: boolean;
  /** When the tail falls due (unix sec); 0 with no row in the lookback. */
  dueAt: number;
  /** Its newest row (unix sec); 0 with none. */
  lastAt: number;
}

export function verifierOrder<T extends OrderRow>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      Number(b.disputed) - Number(a.disputed) || a.dueAt - b.dueAt || a.tail.localeCompare(b.tail)
  );
}

/** When the tail falls due (unix sec): its newest row plus its window; 0 with no row. */
export function dueAtOf(last: number | undefined, windowHours: number): number {
  return last === undefined ? 0 : last + windowHours * 3600;
}

/** Due planes a tick could not try, by budget class: no flight to look them up by. */
type DueWithoutFlight = Record<GatedClass, number>;

/**
 * `open` is what the check budget allows this tick. A due plane whose class
 * is closed is passed over, not returned: `held` names the class of the first
 * one, so a tick that returns nothing can tell "nothing due" from "sat out".
 * `noFlight` counts the due planes with no flight united.com can be asked
 * about: the pick passes them without a trace, so a plane that is merely
 * parked read as a re-read that was missed (N74751, 4 Dec 2026). Null on a
 * forced run, which takes no count, and where the count could not be read.
 * Only the scheduler's tick reports it: a batch run by hand without --force
 * takes the count and drops it.
 */
function getPlanesNeedingVerification(
  db: Database,
  limit: number,
  forceAll = false,
  open: UnitedBudgetState["open"] = UNITED_BUDGET_UNGATED,
  order: typeof verifierOrder = verifierOrder
): { toVerify: PlaneToVerify[]; held: GatedClass | null; noFlight: DueWithoutFlight | null } {
  const result: PlaneToVerify[] = [];
  let held: GatedClass | null = null;
  const now = Math.floor(Date.now() / 1000);

  // Pull ALL planes from starlink_planes (including mismatches) — UA only;
  // HA is type-deterministic and AS uses alaska-json, neither needs united.com checks.
  // Disputed tails (sheet vs verified_wifi mismatch), and tails listed in the
  // last LISTED_FAST_PACE_DAYS that no count includes and whose newest read
  // failed or named another provider, go first on
  // their shorter paces so they self-heal ahead of routine re-checks; then
  // due-time order (verifierOrder). A checked tail's due moves a window on, so
  // no fixed head of the list is re-read for ever.
  const disputed = new Set(getWifiMismatches(db, "UA").map((m) => m.TailNumber));
  const uncounted = getListedUncountedLastReads(db, "UA", now - LISTED_FAST_PACE_DAYS * 24 * 3600);
  const lastCheck = getLastCheckTimes(db, UNITED_SOURCE, now - LAST_CHECK_LOOKBACK_SECS);
  const recheckOf = (tail: string): number | undefined => {
    const last = uncounted.get(tail);
    if (last === "old_provider") return LISTED_OLD_PROVIDER_RECHECK_HOURS;
    return last === "failed" || disputed.has(tail) ? DISPUTED_RECHECK_HOURS : undefined;
  };
  const windowOf = (tail: string) => verificationWindowHours(tail, UNITED_SOURCE, recheckOf(tail));
  const planes = order(
    (getAllStarlinkPlanes(db, "UA") as Plane[]).map((plane) => ({
      plane,
      tail: plane.TailNumber,
      disputed: recheckOf(plane.TailNumber) !== undefined,
      lastAt: lastCheck.get(plane.TailNumber) ?? 0,
      dueAt: dueAtOf(lastCheck.get(plane.TailNumber), windowOf(plane.TailNumber)),
    }))
  ).map((r) => r.plane);
  // needsVerification's own test, answered from the one read above: it rules
  // most planes out without a query each.
  const isDue = (tail: string) => dueAtOf(lastCheck.get(tail), windowOf(tail)) <= now;
  const allFlights = getUpcomingFlights(db, undefined, "UA");
  // A disputed tail is still being settled, whatever verified_wifi says.
  const settled = getSettledStarlinkTails(db, "UA");

  // Group flights by tail number
  const flightsByTail = new Map<string, Flight[]>();
  for (const f of allFlights) {
    if (!flightsByTail.has(f.tail_number)) {
      flightsByTail.set(f.tail_number, []);
    }
    flightsByTail.get(f.tail_number)!.push(f);
  }

  const classOf = (tail: string): GatedClass =>
    settled.has(tail) && !disputed.has(tail) ? "reconfirm" : "settle";
  // Skip flights united.com can't resolve yet (lookup date too far out) —
  // checking them is a guaranteed "redirected to search page" error.
  const flightFor = (tail: string) =>
    pickVerifiableFlight(
      (flightsByTail.get(tail) || []).filter((f) => f.departure_time > now),
      now
    );

  for (const plane of planes) {
    if (result.length >= limit) break;

    const budgetClass: UnitedCheckClass = forceAll ? "manual" : classOf(plane.TailNumber);
    const closed = budgetClass !== "manual" && !open[budgetClass];
    // One held plane is all a sat-out tick needs to know about; the rest of
    // a closed class is not worth a query each.
    if (closed && held) continue;

    const candidate = flightFor(plane.TailNumber);
    if (!candidate) continue;

    const recheckHours = recheckOf(plane.TailNumber);
    // isDue reads UA rows only; needsVerification is the rule itself, and a
    // plane it would refuse must not be picked (it would hold the tick's one
    // place and never be checked).
    if (
      !forceAll &&
      (!isDue(plane.TailNumber) ||
        !needsVerification(db, plane.TailNumber, UNITED_SOURCE, recheckHours))
    ) {
      continue;
    }
    if (closed) {
      held = budgetClass;
      continue;
    }

    result.push({ plane, flight: candidate, recheckHours, budgetClass });
  }

  // Its own pass over every plane, after the pick and apart from it: the
  // pick stops at `limit` and skips a closed class, so a count taken inside
  // it would move with the budget. Due is the pick's own rule, both halves.
  // A count that cannot be read costs the tick its count, never its check.
  let noFlight: DueWithoutFlight | null = null;
  if (!forceAll) {
    try {
      const counted: DueWithoutFlight = { settle: 0, reconfirm: 0 };
      // A tail can hold two listing rows; it is one aircraft.
      for (const tail of new Set(planes.map((p) => p.TailNumber))) {
        if (!isDue(tail) || flightFor(tail)) continue;
        if (!needsVerification(db, tail, UNITED_SOURCE, recheckOf(tail))) continue;
        counted[classOf(tail)]++;
      }
      noFlight = counted;
    } catch (err) {
      logger.warn(`Due aircraft with no flight not counted this tick: ${err}`);
    }
  }

  return { toVerify: result, held, noFlight };
}

/**
 * Verify a single plane's Starlink status via United.com
 */
export async function verifyPlaneStarlink(
  db: Database,
  tailNumber: string,
  flight: Flight,
  forceCheck = false,
  context?: {
    aircraftType?: string | null;
    fleet?: string | null;
    recheckHours?: number;
    /** Unforced callers that do not say are held to the stricter class. */
    budgetClass?: UnitedCheckClass;
  },
  deps: VerifyPlaneStarlinkDeps = {}
): Promise<StarlinkCheckResult | null> {
  // Discovery is deciding on or reading this tail now; its row, once
  // written, makes the tail not due here. Taken before the log is asked.
  if (!forceCheck && !startReadingTail(tailNumber)) return null;
  try {
    return await readPlaneStarlink(db, tailNumber, flight, forceCheck, context, deps);
  } finally {
    if (!forceCheck) doneReadingTail(tailNumber);
  }
}

async function readPlaneStarlink(
  db: Database,
  tailNumber: string,
  flight: Flight,
  forceCheck: boolean,
  context: Parameters<typeof verifyPlaneStarlink>[4],
  deps: VerifyPlaneStarlinkDeps
): Promise<StarlinkCheckResult | null> {
  const checker = deps.checker ?? checkStarlinkStatusSubprocess;
  if (!forceCheck && !needsVerification(db, tailNumber, UNITED_SOURCE, context?.recheckHours)) {
    return null;
  }
  // No browser can start (utils/checking-browser.ts says why, as an error and
  // on its gauge): nothing is claimed or written, and the plane stays due.
  if (checkingBrowserRefused()) return null;
  // The claim is the last thing before the check: nothing below can decline to
  // make it. A forced run is a person's, counted and not refused.
  const budgetClass = forceCheck ? "manual" : (context?.budgetClass ?? "reconfirm");
  if (!claimUnitedCheck(db, budgetClass)) {
    if (budgetClass !== "manual") recordUnitedCheckHeld("verifier", budgetClass);
    return null;
  }

  const aircraftTypeTag = normalizeAircraftType(context?.aircraftType);
  const fleetTag = normalizeFleet(context?.fleet);

  return withSpan(
    "starlink_verifier.verify_plane",
    async (span) => {
      span.setTag("tail_number", tailNumber);
      span.setTag("aircraft_type", aircraftTypeTag);
      span.setTag("fleet", fleetTag);

      const departureDate = unitedLookupDate(flight.departure_time, flight.departure_airport);
      const flightNumber = extractFlightNumber(flight.flight_number);
      const origin = icaoToIata(flight.departure_airport);
      const destination = icaoToIata(flight.arrival_airport);

      span.setTag("flight_number", `UA${flightNumber}`);
      span.setTag("route", `${origin}-${destination}`);

      logger.debug(
        `Checking ${tailNumber} via UA${flightNumber} ${origin}-${destination} on ${departureDate}`
      );

      try {
        const result = await checker(flightNumber, departureDate, origin, destination);

        const verdict = classifyUnitedCheck(db, result, tailNumber, verdictLog);
        const { tailMismatch, resolvedTail } = verdict;

        applyUnitedObservation(db, verdict, {
          flightNumber: `UA${flightNumber}`,
          route: `${origin}-${destination}`,
          aircraftType: result.aircraftType,
          log: verdictLog,
        });
        // A discovery turn not taken because this job has just read the tail:
        // the same fact discovery counts as just_read.
        if (verdict.trusted && takeListingTurnFromVerifier(db, tailNumber) !== null) {
          metrics.increment(COUNTERS.FLEET_CHECK_SKIPPED, {
            reason: "just_read",
            fleet: fleetTag,
            airline: normalizeAirlineTag("UA"),
          });
          logger.debug(`${tailNumber}: listing's reading made here; discovery's turn set from it`);
        }

        const wifiProviderTag = normalizeWifiProvider(result.wifiProvider);
        const checkTags = {
          fleet: fleetTag,
          aircraft_type: aircraftTypeTag,
          wifi_provider: wifiProviderTag,
          source: UNITED_SOURCE,
          airline: normalizeAirlineTag("UA"),
        };
        span.setTag("wifi_provider", wifiProviderTag);

        const resultTag = VERIFIER_RESULT_TAG[verdict.category];
        metrics.increment(COUNTERS.VERIFICATION_CHECK, { result: resultTag, ...checkTags });
        if (verdict.category === "mismatch") {
          span.setTag("result", "aircraft_mismatch");
          span.setTag("expected_tail", tailNumber);
          span.setTag("actual_tail", resolvedTail);
        } else if (resultTag === "success") {
          span.setTag("result", result.hasStarlink ? "starlink" : "not_starlink");
        } else {
          span.setTag("result", resultTag);
        }

        if (tailMismatch) {
          // Already logged above, just note we're not updating
          logger.debug(
            `Flight ${flightNumber} aircraft: ${resolvedTail} (${result.wifiProvider || "unknown"})`
          );
        } else if (result.hasStarlink) {
          // debug: overwhelmingly re-confirmations. The state CHANGE line
          // (verified_wifi → X in united-verdict) stays at info.
          logger.debug(
            `✓ ${tailNumber} confirmed Starlink (${result.wifiProvider} via ${result.providerSource})`
          );
        } else if (result.error) {
          logger.warn(
            `✗ ${tailNumber} error: ${result.error}`,
            result.debugFile ? { debugFile: result.debugFile } : undefined
          );
        } else {
          logger.debug(
            `✗ ${tailNumber} no Starlink (${
              result.wifiProvider
                ? `${result.wifiProvider} via ${result.providerSource}`
                : "unknown provider"
            })`,
            result.debugFile ? { debugFile: result.debugFile } : undefined
          );
        }

        return result;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.error(`Error verifying ${tailNumber}`, errorMessage);
        metrics.increment(COUNTERS.VERIFICATION_CHECK, {
          result: "error",
          fleet: fleetTag,
          aircraft_type: aircraftTypeTag,
          wifi_provider: "unknown",
          source: UNITED_SOURCE,
          airline: normalizeAirlineTag("UA"),
        });
        span.setTag("error", true);
        span.setTag("result", "error");

        logUnitedCheckFailure(db, tailNumber, errorMessage, {
          flightNumber: `UA${flightNumber}`,
          route: `${origin}-${destination}`,
          aircraftType: context?.aircraftType ?? null,
        });

        // Return null to allow batch processing to continue
        return null;
      } finally {
        endUnitedCheck(db);
      }
    },
    { tail_number: tailNumber }
  );
}

/**
 * Run verification for planes that need checking
 * Fetches data from unitedstarlinktracker.com API
 */
export async function runVerificationBatch(
  db: Database,
  maxPlanes = 5,
  delayMs = VERIFICATION_DELAY_MS,
  forceAll = false,
  deps: VerifyPlaneStarlinkDeps = {}
): Promise<{
  checked: number;
  starlink: number;
  notStarlink: number;
  errors: number;
  skipped: number;
}> {
  // Get planes that need verification (from local DB, includes mismatches so they can self-heal)
  const { toVerify } = getPlanesNeedingVerification(
    db,
    maxPlanes,
    forceAll,
    forceAll ? UNITED_BUDGET_UNGATED : unitedBudgetState(db).open,
    deps.order
  );
  return verifyPicked(db, toVerify, delayMs, forceAll, deps);
}

async function verifyPicked(
  db: Database,
  toVerify: PlaneToVerify[],
  delayMs: number,
  forceAll: boolean,
  deps: VerifyPlaneStarlinkDeps
): Promise<{
  checked: number;
  starlink: number;
  notStarlink: number;
  errors: number;
  skipped: number;
}> {
  const stats = { checked: 0, starlink: 0, notStarlink: 0, errors: 0, skipped: 0 };

  if (toVerify.length === 0) {
    logger.debug("No planes need verification at this time");
    return stats;
  }

  logger.debug(`${toVerify.length} plane(s) need verification`);

  for (let i = 0; i < toVerify.length; i++) {
    const { plane, flight, recheckHours, budgetClass } = toVerify[i];
    const result = await verifyPlaneStarlink(
      db,
      plane.TailNumber,
      flight,
      forceAll,
      { aircraftType: plane.Aircraft, fleet: plane.fleet, recheckHours, budgetClass },
      deps
    );

    if (result === null) {
      stats.skipped++;
    } else if (result.error) {
      stats.errors++;
    } else if (result.hasStarlink) {
      stats.starlink++;
    } else {
      stats.notStarlink++;
    }
    stats.checked++;

    // Delay between checks
    if (i < toVerify.length - 1) {
      logger.debug(`Waiting ${delayMs / 1000}s before next check`);
      await sleep(delayMs);
    }
  }

  // Log verification stats
  const dbStats = getVerificationStats(db);
  logger.debug(
    `Stats: ${dbStats.total_checks} total checks, ${dbStats.last_24h_checks} in last 24h`
  );

  return stats;
}

/**
 * Log a FlightRadar24 verification (used when scraping FR24 data)
 */
export function logFR24Verification(db: Database, tailNumber: string, aircraftType: string): void {
  logVerification(db, {
    tail_number: tailNumber,
    airline: "UA",
    source: "flightradar24",
    has_starlink: null, // FR24 doesn't tell us Starlink status
    wifi_provider: null,
    aircraft_type: aircraftType,
    flight_number: null,
    error: null,
  });
}

/**
 * Log a spreadsheet verification (used when scraping Google Sheets)
 */
export function logSpreadsheetVerification(
  db: Database,
  tailNumber: string,
  hasStarlink: boolean,
  aircraftType: string
): void {
  logVerification(db, {
    tail_number: tailNumber,
    airline: "UA",
    source: "spreadsheet",
    has_starlink: hasStarlink,
    wifi_provider: hasStarlink ? "Starlink" : null,
    aircraft_type: aircraftType,
    flight_number: null,
    error: null,
  });
}

/**
 * Start the background Starlink verifier
 * Runs every ~60 seconds, checking 1 plane per run
 * With ~100 planes, full cycle takes ~100 minutes
 * Combined with 48-96hr jitter per plane, this spreads load nicely
 */
const PLANES_PER_RUN = 1;

/** Both classes on every tick, zero included: a gauge left unsent keeps its last value. */
function recordDueWithoutFlight(noFlight: DueWithoutFlight): void {
  for (const cls of ["settle", "reconfirm"] as const) {
    metrics.gauge(GAUGES.UNITED_CHECK_DUE_NO_FLIGHT, noFlight[cls], {
      class: cls,
      airline: normalizeAirlineTag("UA"),
    });
  }
}

/**
 * One scheduler tick: at most PLANES_PER_RUN checks, and none when the check
 * budget is closed to every plane that is due. A tick sat out is counted and
 * dropped; the next tick asks afresh, at its usual time.
 */
export async function runVerifierTick(
  db: Database,
  deps: VerifyPlaneStarlinkDeps = {}
): Promise<{ checked: number; held: GatedClass | null }> {
  if (checkingBrowserRefused()) return { checked: 0, held: null };
  // ~97% of ticks find nothing to do — skip span creation on no-op runs.
  const { toVerify, held, noFlight } = getPlanesNeedingVerification(
    db,
    PLANES_PER_RUN,
    false,
    unitedBudgetState(db).open,
    deps.order
  );
  if (noFlight) recordDueWithoutFlight(noFlight);
  if (toVerify.length === 0) {
    if (held) recordUnitedCheckHeld("verifier", held);
    return { checked: 0, held };
  }

  let checked = 0;
  await withSpan(
    "starlink_verifier.run",
    async (span) => {
      const stats = await verifyPicked(db, toVerify, VERIFICATION_DELAY_MS, false, deps);
      checked = stats.checked;

      span.setTag("checked", stats.checked);
      span.setTag("starlink", stats.starlink);
      span.setTag("errors", stats.errors);

      // See fleet-discovery: a no-change batch is a debug-level fact.
      if (stats.starlink > 0 || stats.errors > 0) {
        logger.info(
          `Batch complete: ${stats.starlink} Starlink, ${stats.notStarlink} not, ${stats.errors} errors`
        );
      } else if (stats.checked > 0) {
        logger.debug(
          `Batch complete: ${stats.starlink} Starlink, ${stats.notStarlink} not, ${stats.errors} errors`
        );
      }
    },
    { "job.type": "background" }
  );
  return { checked, held: null };
}

export function startStarlinkVerifier(db: Database): JobHandle {
  const BASE_INTERVAL_MS = 60 * 1000; // 60 seconds
  const HEARTBEAT_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

  let runCount = 0;
  let lastHeartbeat = Date.now();

  const runVerification = async () => {
    runCount++;

    // Heartbeat log every 10 minutes to show scheduler is alive
    const now = Date.now();
    if (now - lastHeartbeat >= HEARTBEAT_INTERVAL_MS) {
      // See fleet-discovery: the counter belongs in the data field so the
      // 2,950 heartbeat lines/week group as one pattern instead of 2,950.
      logger.info("Heartbeat: verifier scheduler healthy", { runs: runCount });
      lastHeartbeat = now;
    }

    await runVerifierTick(db);
  };

  const handle = startJob({
    name: "starlink_verifier",
    intervalMs: BASE_INTERVAL_MS,
    initialDelayMs: 5 * 1000,
    run: runVerification,
  });

  logger.info(
    `Background verifier started (every ${BASE_INTERVAL_MS / 1000}s, ${PLANES_PER_RUN} plane/run)`
  );
  return handle;
}

// CLI usage
if (import.meta.main) {
  const args = process.argv.slice(2);
  const forceAll = args.includes("--force");
  const tailArg = args.find((a) => a.startsWith("--tail="));
  const tailNumber = tailArg?.split("=")[1];

  if (tailNumber) {
    // Verify a specific plane
    console.log(`Verifying specific plane: ${tailNumber}\n`);

    const db = initializeDatabase();

    // Get flight data for this plane
    const flight = db
      .query(
        `SELECT * FROM upcoming_flights
         WHERE tail_number = ? AND departure_time > ?
         ORDER BY departure_time LIMIT 1`
      )
      .get(tailNumber, Math.floor(Date.now() / 1000)) as Flight | null;

    if (!flight) {
      console.error(`No upcoming flights found for ${tailNumber}`);
      db.close();
      process.exit(1);
    }

    console.log(
      `Using flight: ${flight.flight_number} ${flight.departure_airport}-${flight.arrival_airport}`
    );

    verifyPlaneStarlink(db, tailNumber, flight, true)
      .then((result) => {
        console.log("\n=== Result ===");
        console.log(JSON.stringify(result, null, 2));

        // Show updated plane record
        const plane = db
          .query(
            "SELECT TailNumber, wifi, verified_wifi, verified_at FROM starlink_planes WHERE TailNumber = ?"
          )
          .get(tailNumber);
        console.log("\n=== Updated Plane Record ===");
        console.log(JSON.stringify(plane, null, 2));

        db.close();
      })
      .catch((err) => {
        console.error(err);
        db.close();
        process.exit(1);
      });
  } else {
    // Batch verification
    let maxPlanes = Number.parseInt(args.find((a) => !a.startsWith("--")) || "5", 10);
    if (maxPlanes > 20 && !forceAll) {
      console.warn(`Batch size ${maxPlanes} exceeds cap of 20; clamping. Use --force to override.`);
      maxPlanes = 20;
    }

    console.log(
      `Running Starlink verification for up to ${maxPlanes} planes${forceAll ? " (FORCE ALL - ignoring rate limits)" : ""}...\n`
    );

    const db = initializeDatabase();
    runVerificationBatch(db, maxPlanes, VERIFICATION_DELAY_MS, forceAll)
      .then((stats) => {
        console.log("\n=== Batch Results ===");
        console.log(`Checked: ${stats.checked}`);
        console.log(`Starlink confirmed: ${stats.starlink}`);
        console.log(`Not Starlink: ${stats.notStarlink}`);
        console.log(`Errors: ${stats.errors}`);
        console.log(`Skipped: ${stats.skipped}`);
      })
      .catch(console.error);
  }
}
