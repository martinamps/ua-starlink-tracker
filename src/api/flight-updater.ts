import "dotenv/config";
import { AIRLINES } from "../airlines/registry";
import {
  UNCONFIRMED_SCHEDULE_HOLD_SEC,
  dropUnconfirmedSchedule,
  getAllStarlinkPlanes,
  getMovedTailDue,
  getNextCommunityFleetTailNeedingFlights,
  getNextFleetTailNeedingFlights,
  getRosterLapTailDue,
  getSlowLapTailDue,
  getStarlinkTailsByCheckAge,
  getTailAirline,
  initializeDatabase,
  needsFlightCheck,
  noteCancelledLegs,
  type openDatabase,
  pruneStaleUpcomingFlights,
  scheduleSourceBlank,
  stampFlightsPolled,
  updateFlights,
  updateLastFlightCheck,
} from "../database/database";
import { logFlownDepartures, noteLeftDepartures } from "../database/left-departures";
import { failureKindOf, recordSourceFailure, recordSourceSuccess } from "../database/source-health";
import { unixNow } from "../database/sql/windows";
import { DISTRIBUTIONS, metrics, normalizeAirlineTag, withSpan } from "../observability";
import type { Aircraft, Flight } from "../types";
import { FLIGHT_DATA_SOURCE } from "../utils/constants";
import { type JobHandle, type JobRunContext, startJob } from "../utils/job-runner";
import { debug, error, info } from "../utils/logger";
import { sleep } from "../utils/sleep";
import { FlightAwareAPI } from "./flightaware-api";
import { type FlightNumberSource, FlightRadar24API } from "./flightradar24-api";

// A job, not a route handler: it holds the process's raw handle.
type Database = ReturnType<typeof openDatabase>;

// Common interface for flight APIs
type FlightUpdate = Pick<
  Flight,
  "flight_number" | "departure_airport" | "arrival_airport" | "departure_time" | "arrival_time"
> & { departed_at?: number; cancelled?: true; landed?: true };

interface FlightAPI {
  getUpcomingFlights(
    tailNumber: string,
    opts?: {
      flightNumberSource?: FlightNumberSource;
      airlineCode?: string | null;
      withCancelled?: boolean;
      withLanded?: boolean;
    }
  ): Promise<FlightUpdate[]>;
}

/**
 * Create the appropriate flight API based on configuration
 */
function createFlightAPI(): FlightAPI | null {
  const source = FLIGHT_DATA_SOURCE;

  if (source === "flightradar24") {
    info("Using FlightRadar24 API (free)");
    return new FlightRadar24API();
  }

  if (source === "flightaware") {
    const apiKey = process.env.AEROAPI_KEY;
    if (!apiKey) {
      error("AEROAPI_KEY environment variable not set for FlightAware");
      return null;
    }
    info("Using FlightAware API (requires API key)");
    return new FlightAwareAPI(apiKey);
  }

  error(`Unknown flight data source: ${source}`);
  return null;
}

// Distinguishes vendor outages (Cloudflare blocks, timeouts) from app bugs in DD.
function classifyUpdateError(err: unknown): string {
  const msg = (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).toLowerCase();
  if (/cloudflare|403|blocked|captcha|rate.?limit|429/.test(msg)) return "vendor_block";
  if (/timeout|timed.?out|aborted|econnreset|etimedout|socket/.test(msg)) return "timeout";
  if (/json|parse|unexpected.?token|invalid.?response/.test(msg)) return "parse_error";
  return "unknown";
}

type TailUpdateOutcome = "updated" | "empty" | "error";

/** How one poll moves the updater-wide FR24 breaker. An empty answer is FR24
 * responding (200/404), not failing: a parked or undelivered tail on any tier
 * legitimately has no schedule, and five idle QR/AF tails in a row paused
 * every airline's refresh for 30 min. Only thrown errors (HTTP errors,
 * throttles, timeouts) are vendor failures. */
export function breakerEffect(outcome: TailUpdateOutcome): "reset" | "count" | "none" {
  if (outcome === "updated") return "reset";
  if (outcome === "empty") return "none";
  return "count";
}

async function pollTailFlights(
  db: Database,
  api: FlightAPI,
  tailNumber: string
): Promise<TailUpdateOutcome> {
  return withSpan(
    "flight_updater.update_tail",
    async (span) => {
      span.setTag("tail_number", tailNumber);
      let outcome: TailUpdateOutcome = "error";

      try {
        // debug, not info: this trio fired 3x per tail on a 22.5s loop and was
        // 69.5% of the service's entire log volume. The same facts are already
        // in this span (tail_number, flights.count) and in
        // starlink.data.freshness_seconds{job:flight_updater}.
        debug(`Fetching upcoming flights for ${tailNumber}`);
        const airline = getTailAirline(db, tailNumber);
        const read = await api.getUpcomingFlights(tailNumber, {
          flightNumberSource: (airline && AIRLINES[airline]?.flightNumberSource) || "callsign",
          airlineCode: airline,
          withCancelled: true,
          withLanded: true,
        });
        const flights = read.filter((f) => !f.landed);
        const now = unixNow();
        // A list that is all cancelled legs still ahead is an answer: nothing
        // else on it means nothing else is planned. One that only names legs
        // cancelled earlier says as much of the days ahead as an empty one.
        const ahead = flights.filter((f) => !f.cancelled || f.departure_time > now);

        span.setTag("flights.count", flights.filter((f) => !f.cancelled).length);
        if (airline) logFlownDepartures(db, airline, tailNumber, read, now);

        if (ahead.length === 0) {
          noteCancelledLegs(db, tailNumber, flights);
          const blank = scheduleSourceBlank(db, tailNumber);
          const dropped = blank ? 0 : dropUnconfirmedSchedule(db, tailNumber);
          span.setTag("flights.source_blank", blank);
          span.setTag("flights.dropped_unconfirmed", dropped);
          info(
            dropped > 0
              ? `No upcoming flights found for ${tailNumber} again; dropped ${dropped} legs no read has listed for ${UNCONFIRMED_SCHEDULE_HOLD_SEC / 3600}h+, engaging backoff`
              : `No upcoming flights found for ${tailNumber}${blank ? ", nor for much of its airline" : ""}; preserving cache and engaging backoff`
          );
          updateLastFlightCheck(db, tailNumber, false);
          // A parked tail legitimately has no schedule, so one empty answer
          // proves nothing; hours of nothing but empties is the vendor
          // serving us blanks, which the quiet clock then catches.
          recordSourceFailure(db, "flight_schedule", "ALL", "empty");
          outcome = "empty";
        } else {
          debug(`Found ${flights.length} upcoming flights for ${tailNumber}`);
          const landed = read.filter((f) => f.landed);
          const held = updateFlights(db, tailNumber, flights, landed);
          span.setTag("flights.held_overlapping", held);
          if (held > 0) {
            metrics.distribution(DISTRIBUTIONS.UPCOMING_OVERLAP_HELD, held, {
              airline: normalizeAirlineTag(airline),
            });
          }
          updateLastFlightCheck(db, tailNumber, true);
          debug(`Successfully updated ${flights.length} upcoming flights for ${tailNumber}`);
          recordSourceSuccess(db, "flight_schedule", "ALL");
          outcome = "updated";
        }
        // After the log holds the legs of this read.
        if (airline) noteLeftDepartures(db, [airline], read, now, tailNumber);
      } catch (err) {
        error(`Failed to update flights for ${tailNumber}`, err);
        span.setTag("error", true);
        span.setTag("error.type", classifyUpdateError(err));
        recordSourceFailure(db, "flight_schedule", "ALL", failureKindOf(err));

        try {
          updateLastFlightCheck(db, tailNumber, false);
        } catch (updateError) {
          error(`Failed to update last check status for ${tailNumber}`, updateError);
        }
      }

      try {
        stampFlightsPolled(db, tailNumber);
      } catch (stampError) {
        error(`Failed to note the poll of ${tailNumber} on its roster row`, stampError);
      }
      return outcome;
    },
    { tail_number: tailNumber }
  );
}

async function updateFlightsIfNeeded(
  db: Database,
  api: FlightAPI,
  tailNumber: string
): Promise<{ updated: boolean; success: boolean; outcome?: TailUpdateOutcome }> {
  if (needsFlightCheck(db, tailNumber)) {
    const outcome = await pollTailFlights(db, api, tailNumber);
    return { updated: true, success: outcome === "updated", outcome };
  }

  return { updated: false, success: true };
}

function createJitteredDelay(baseMs: number, jitterMs = 500): number {
  return baseMs + Math.random() * jitterMs;
}

// Wall-clock circuit breaker (opens for 30 min) shared by the trickle loop
// and the manual bulk path — distinct from job-runner's tick-count
// createOutageBreaker, which has different reset semantics.
let consecutiveApiFailures = 0;
const MAX_CONSECUTIVE_FAILURES = 5;
const CIRCUIT_BREAKER_RESET_TIME = 30 * 60 * 1000; // 30 minutes
let circuitBreakerOpenedAt: number | null = null;

function applyBreakerEffect(outcome: TailUpdateOutcome) {
  const effect = breakerEffect(outcome);
  if (effect === "reset") consecutiveApiFailures = 0;
  if (effect !== "count") return effect;
  consecutiveApiFailures++;
  if (consecutiveApiFailures >= MAX_CONSECUTIVE_FAILURES) {
    circuitBreakerOpenedAt = Date.now();
    error(`Circuit breaker opened after ${MAX_CONSECUTIVE_FAILURES} consecutive API failures`);
  }
  return effect;
}

// Per-tail backoff for the alaska-json fleet fallback so a stored/maintenance
// tail with no FR24 flights doesn't pin the queue.
const FLEET_TAIL_ATTEMPT_TTL_MS = 60 * 60 * 1000;
const fleetTailAttempts = new Map<string, number>();
function recentlyAttemptedFleetTails(): string[] {
  const cutoff = Date.now() - FLEET_TAIL_ATTEMPT_TTL_MS;
  for (const [t, at] of fleetTailAttempts) if (at < cutoff) fleetTailAttempts.delete(t);
  return [...fleetTailAttempts.keys()];
}
function markFleetTailAttempted(tail: string) {
  fleetTailAttempts.set(tail, Date.now());
}

async function processPlanesInBatches(
  db: Database,
  api: FlightAPI,
  planes: Aircraft[],
  batchSize = 3
) {
  let updatedCount = 0;
  let apiCallCount = 0;

  if (circuitBreakerOpenedAt) {
    const timeSinceOpened = Date.now() - circuitBreakerOpenedAt;
    if (timeSinceOpened < CIRCUIT_BREAKER_RESET_TIME) {
      info(
        `Circuit breaker is open. Will retry in ${Math.round((CIRCUIT_BREAKER_RESET_TIME - timeSinceOpened) / 1000)}s`
      );
      return { updatedCount: 0, apiCallCount: 0 };
    }
    info("Circuit breaker reset, retrying API calls...");
    circuitBreakerOpenedAt = null;
    consecutiveApiFailures = 0;
  }

  const planesToUpdate = planes.filter(
    (plane) => plane.TailNumber && needsFlightCheck(db, plane.TailNumber)
  );

  info(`${planesToUpdate.length} aircraft need flight updates out of ${planes.length} total`);

  if (planesToUpdate.length === 0) {
    info("No aircraft need flight updates at this time");
    return { updatedCount: 0, apiCallCount: 0 };
  }

  for (let i = 0; i < planesToUpdate.length; i += batchSize) {
    const batch = planesToUpdate.slice(i, i + batchSize);

    const batchPromises = batch.map(async (plane, index) => {
      try {
        const staggerDelay = createJitteredDelay(2000 + index * 2000, 500);
        await sleep(staggerDelay);

        const result = await updateFlightsIfNeeded(db, api, plane.TailNumber);

        if (result.outcome) applyBreakerEffect(result.outcome);

        return {
          updated: result.updated,
          apiCall: result.updated,
          success: result.success,
          tailNumber: plane.TailNumber,
        };
      } catch (err) {
        error(`Error processing ${plane.TailNumber}`, err);
        applyBreakerEffect("error");
        return {
          updated: false,
          apiCall: false,
          success: false,
          tailNumber: plane.TailNumber,
          error,
        };
      }
    });

    const batchResults = await Promise.all(batchPromises);

    for (const result of batchResults) {
      if (result.updated) updatedCount++;
      if (result.apiCall) apiCallCount++;
    }

    if (i + batchSize < planesToUpdate.length) {
      const batchDelay = createJitteredDelay(5000, 3000);
      info(`Batch completed, waiting ${Math.round(batchDelay / 1000)}s before next batch...`);
      await sleep(batchDelay);
    }
  }

  return { updatedCount, apiCallCount };
}

/** @public `bun run update-flights` imports this via `bun -e`. */
export async function updateAllFlights() {
  const api = createFlightAPI();
  if (!api) {
    error("Failed to create flight API");
    return;
  }

  const db = initializeDatabase();
  // Include mismatched planes so they keep getting fresh flight data for re-verification
  const planes = getAllStarlinkPlanes(db);

  info(`Checking flight updates for ${planes.length} Starlink aircraft...`);
  info(`Data source: ${FLIGHT_DATA_SOURCE}`);

  const { updatedCount, apiCallCount } = await processPlanesInBatches(db, api, planes, 5);
  db.close();

  info(
    `Flight updates completed: ${updatedCount} aircraft updated, ${apiCallCount} API calls made`
  );
}

/**
 * Report newly discovered planes (last_flight_check = 0) waiting in the
 * trickle queue. Enqueue-only: rows insert at last_flight_check=0, which
 * sorts first in getStarlinkTailsByCheckAge and passes needsFlightCheck
 * unconditionally, so the 22.5s trickle picks them up on its next ticks.
 * Fetching here used to race the trickle on the identical tails (duplicate
 * simultaneous FR24 calls + diluted circuit breaker).
 */
export async function checkNewPlanes(db: Database): Promise<number> {
  return withSpan(
    "flight_updater.check_new_planes",
    async (span) => {
      span.setTag("job.type", "background");

      const row = db
        .query(
          `SELECT COUNT(*) AS cnt FROM starlink_planes
           WHERE last_flight_check = 0 OR last_flight_check IS NULL`
        )
        .get() as { cnt: number };
      const enqueued = row.cnt;

      span.setTag("new_planes_count", enqueued);

      if (enqueued > 0) {
        info(`${enqueued} new plane(s) queued for the trickle updater (last_flight_check=0)`);
      }
      return enqueued;
    },
    { "job.type": "background" }
  );
}

/** One Flightradar24 request per tick, so 3,840 in a day of ticks. That
 * figure is the ceiling agreed for the vendor: a schedule change moves polls
 * between tails and never adds one. tests/flight-updater-schedule.test.ts
 * holds the tick length, the one tail pickNextTail names, and the one request
 * the running loop makes per tick. */
export const FLIGHT_UPDATER_INTERVAL_MS = 22.5 * 1000;

export type QueueTier = "starlink" | "moved" | "slow_lap" | "roster_lap" | "fleet" | "community";

/**
 * At most one main-queue read in this many goes to a moved plane.
 *
 * A look-up is a visitor's to make, and a crawler's, so the share must hold
 * whatever they ask for. One in five stretches everyone else's round by a
 * quarter at worst, about two hours on the eight or so it takes, and only if
 * finds keep coming for that whole round: otherwise their number sets the
 * cost, not the share. At one in ten, some moved planes waited up to 40
 * minutes (27 Dec 2026).
 */
export const MOVED_TAIL_ONE_IN = 5;

/** Main-queue reads since the last moved plane's; none yet reads as enough. In
 * memory: a restart lets one through early, and the finds are in the table. */
const readsSinceMoved = new WeakMap<Database, number>();

function movedTailInTurn(db: Database): string | null {
  const since = readsSinceMoved.get(db) ?? MOVED_TAIL_ONE_IN - 1;
  const moved = since >= MOVED_TAIL_ONE_IN - 1 ? getMovedTailDue(db) : null;
  readsSinceMoved.set(db, moved ? 0 : since + 1);
  return moved;
}

/**
 * The one tail this tick polls, or none.
 *
 * 1. A slow-lap airline's tail when one is due: no public surface reads
 *    those flights, so the airline keeps a lap of its own
 *    (flightPollLapHours), spread evenly, and no place in the main queue.
 * 2. A roster-lap airline's unlisted tail when one is due (rosterPollLap):
 *    Alaska's mainline planes we don't list, once a day each, so their
 *    flights get a dated answer from Alaska's count for their type. A fixed
 *    share like the slow lap's, never a fallback: the main queue always has
 *    a tail due, so a tier that waits for it to run dry never runs.
 * 3. Otherwise the main queue, stalest first, so no airline starves behind
 *    the UA/AS DateFound-ordered block. The two laps take only their own
 *    tail counts a lap; every other tick is its. A plane that a look-up has
 *    since found elsewhere (getMovedTailDue) goes ahead of the stalest, for
 *    one read in MOVED_TAIL_ONE_IN. It only takes the place of a read that is
 *    due, and the queue always has one due (see 4), so it changes whose turn
 *    it is and not how many there are.
 * 4. The roster fallbacks, only when the main queue has nothing due. That is
 *    never while a lap outlasts needsFlightCheck's longest wait.
 */
export function pickNextTail(db: Database): { tail: string | null; tier: QueueTier } {
  const tickSec = FLIGHT_UPDATER_INTERVAL_MS / 1000;
  const slow = getSlowLapTailDue(db, unixNow(), tickSec);
  if (slow) return { tail: slow, tier: "slow_lap" };
  const roster = getRosterLapTailDue(db, unixNow(), tickSec);
  if (roster) return { tail: roster, tier: "roster_lap" };

  for (const tail of getStarlinkTailsByCheckAge(db)) {
    if (!needsFlightCheck(db, tail)) continue;
    const moved = movedTailInTurn(db);
    return moved ? { tail: moved, tier: "moved" } : { tail, tier: "starlink" };
  }

  const recent = recentlyAttemptedFleetTails();
  const fleet = getNextFleetTailNeedingFlights(db, recent);
  if (fleet) {
    markFleetTailAttempted(fleet);
    return { tail: fleet, tier: "fleet" };
  }
  const community = getNextCommunityFleetTailNeedingFlights(db, recent);
  if (community) markFleetTailAttempted(community);
  return { tail: community, tier: "community" };
}

/**
 * Trickle-based flight updater
 * Instead of bulk updates every 8 hours, continuously updates 1 plane at a time
 * Much more polite to APIs and avoids rate limiting
 */
export function startFlightUpdater(
  db: Database,
  /** A stand-in vendor, so a test can drive the loop and count its requests. */
  deps: { api?: FlightAPI } = {}
): JobHandle | undefined {
  const INTERVAL_MS = FLIGHT_UPDATER_INTERVAL_MS;
  const HEARTBEAT_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

  const api = deps.api ?? createFlightAPI();
  if (!api) {
    error("Failed to create flight API, flight updater disabled");
    return undefined;
  }

  let lastHeartbeat = Date.now();
  let lastPruneAt = 0;
  let totalUpdates = 0;
  let totalErrors = 0;

  const runSingleUpdate = async (ctx: JobRunContext) => {
    if (Date.now() - lastPruneAt >= PRUNE_INTERVAL_MS) {
      lastPruneAt = Date.now();
      runStaleUpcomingPrune(db);
    }

    // Check circuit breaker
    if (circuitBreakerOpenedAt) {
      const timeSinceOpened = Date.now() - circuitBreakerOpenedAt;
      if (timeSinceOpened < CIRCUIT_BREAKER_RESET_TIME) {
        return; // Silently skip while circuit breaker is open
      }
      info("Circuit breaker reset, resuming flight updates...");
      circuitBreakerOpenedAt = null;
      consecutiveApiFailures = 0;
    }

    try {
      await withSpan(
        "flight_updater.run",
        async (span) => {
          span.setTag("job.type", "background");

          const { tail: tailToUpdate, tier } = pickNextTail(db);

          if (!tailToUpdate) {
            // No planes need updates right now
            return;
          }

          span.setTag("tail_number", tailToUpdate);
          span.setTag("queue.tier", tier);

          const outcome = await pollTailFlights(db, api, tailToUpdate);

          // Abandoned (stuck-escaped) runs settling late must not feed the
          // breaker/counters the successor reads — stacked orphans settling in
          // a burst could open the breaker against a healthy API.
          if (!ctx.isCurrent()) {
            span.setTag("result", "abandoned");
            return;
          }

          const effect = applyBreakerEffect(outcome);
          if (effect === "reset") {
            totalUpdates++;
            span.setTag("result", "success");
          } else if (effect === "none") {
            span.setTag("result", "empty");
          } else {
            totalErrors++;
            span.setTag("result", "failure");
          }

          // Heartbeat logging
          const now = Date.now();
          if (now - lastHeartbeat >= HEARTBEAT_INTERVAL_MS) {
            info(`Flight updater heartbeat: ${totalUpdates} updates, ${totalErrors} errors`);
            lastHeartbeat = now;
          }
        },
        { "job.type": "background" }
      );
    } catch (err) {
      error("Error in flight updater", err);
      if (ctx.isCurrent()) {
        consecutiveApiFailures++;
        totalErrors++;
      }
    }
  };

  // A wedged vendor call held the in-progress flag for 19h on 2026-05-20 —
  // the runner's stuck-run escape is load-bearing here.
  const handle = startJob({
    name: "flight_updater",
    intervalMs: INTERVAL_MS,
    initialDelayMs: 15 * 1000,
    run: runSingleUpdate,
  });

  info(`Flight updater started (trickle mode, every ${INTERVAL_MS / 1000}s)`);
  return handle;
}

// DB-only, so it runs even while the FR24 breaker is open, and never feeds it.
const PRUNE_INTERVAL_MS = 10 * 60 * 1000;

export function runStaleUpcomingPrune(db: Database, now = unixNow()): number {
  try {
    const pruned = pruneStaleUpcomingFlights(db, now);
    let total = 0;
    for (const [airline, count] of Object.entries(pruned)) {
      total += count;
      metrics.distribution(DISTRIBUTIONS.UPCOMING_PRUNED, count, {
        airline: normalizeAirlineTag(airline),
      });
    }
    if (total > 0) info(`Pruned ${total} stale upcoming_flights rows`, pruned);
    return total;
  } catch (err) {
    error("Stale upcoming_flights prune failed", err);
    return 0;
  }
}
