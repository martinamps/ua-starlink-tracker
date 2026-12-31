/**
 * Fleet Discovery Verifier
 * Discovers Starlink on planes across the entire United fleet
 *
 * Two modes:
 * - Discovery mode: Fast initial scan (1 plane per 30s, ~7.5h for 900 planes)
 * - Maintenance mode: Ongoing re-verification (1 plane per 90s)
 */

import type { Database } from "bun:sqlite";
import {
  CANONICAL_FLIGHT_PERMALINK,
  buildFlightLookupVariants,
  stripFlightNumberZeros,
} from "../airlines/flight-number";
import { AIRLINES } from "../airlines/registry";
import { FlightRadar24API } from "../api/flightradar24-api";
import {
  type AwaitedSecondRead,
  SAME_LOOK_SECS,
  type SameLookFind,
  type WifiConsensus,
  addDiscoveredStarlinkPlane,
  awaitingSecondRead,
  bringDiscoveryCheckForward,
  cascadeSubfleetDiscovery,
  deferConfirmedRecheck,
  dueSameLookFinds,
  flightNumberHasData,
  getFleetDiscoveryStats,
  getFleetEntryByTail,
  getMeta,
  getNextPlanesToVerify,
  holdDiscoveryCheckUntil,
  initializeDatabase,
  isSettledStarlink,
  knowsDeparture,
  lastCheckConfirmedStarlink,
  makeUnreadTurnsDue,
  needsVerification,
  passUnreadTurn,
  postponeDiscoveryCheck,
  recordDiscoveryLag,
  setMeta,
  settleReadNotBefore,
  takeTurnFromSameLook,
  updateFleetVerificationResult,
  updateFlights,
} from "../database/database";
import { noteShopExit } from "../database/shop-exit";
import { unitedRefusesUs } from "../database/source-health";
import { FIT_LINE_GID } from "../database/sql/equipped";
import {
  COUNTERS,
  DISTRIBUTIONS,
  metrics,
  normalizeAircraftType,
  normalizeAirlineTag,
  normalizeFleet,
  normalizeStarlinkStatus,
  normalizeWifiProvider,
  withSpan,
} from "../observability";
import type { FleetAircraft, StarlinkStatus } from "../types";
import { icaoToIata } from "../utils/airport-tz";
import { checkingBrowserRefused } from "../utils/checking-browser";
import { extractFlightNumber, pickVerifiableFlight, unitedLookupDate } from "../utils/constants";
import { type JobHandle, startJob } from "../utils/job-runner";
import { debug, info, error as logError, warn } from "../utils/logger";
import { notifyNewStarlinkPlane } from "../utils/notify";
import { pingIndexNow } from "./indexnow";
import {
  type JobCheckClass,
  claimUnitedCheck,
  doneReadingTail,
  endUnitedCheck,
  gateOf,
  recordUnitedCheckHeld,
  recordUnitedCheckRefused,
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
  isKnownRefusal,
  logUnitedCheckFailure,
} from "./united-verdict";

// Wrappers (not method refs) so shared verdict-core log lines keep this
// file's logger tag — the logger derives the tag from the call-site file.
// Block bodies on purpose: a single-expression arrow is a proper tail call
// in JSC and its stack frame (the tag source) gets elided.
const verdictLog = {
  info: (m: string) => {
    info(m);
  },
  warn: (m: string) => {
    warn(m);
  },
  debug: (m: string) => {
    debug(m);
  },
};

// Discovery-mode metric tags per verdict category. The mode difference vs
// the verifier is deliberate: a tail-unknown positive counts as "success"
// here, and the degenerate empty-provider cells count as "error".
const DISCOVERY_RESULT_TAG: Record<UnitedCheckCategory, string> = {
  trusted_starlink: "success",
  trusted_other: "success",
  tail_unknown_positive: "success",
  unattributable: "tail_unknown",
  tail_unknown: "error",
  no_provider: "error",
  mismatch: "aircraft_mismatch",
  error: "error",
};

// Discovery mode: faster checks for unknown planes
const DISCOVERY_INTERVAL_MS = 30 * 1000; // 30 seconds
// Maintenance mode: slower re-verification of known planes
const MAINTENANCE_INTERVAL_MS = 90 * 1000; // 90 seconds
// Heartbeat interval for logging
const HEARTBEAT_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

const fr24Api = new FlightRadar24API();

function emitFleetSnapshot(db: Database) {
  const breakdown = db
    .query(
      `SELECT fleet, starlink_status, COUNT(*) as cnt
       FROM united_fleet WHERE airline = 'UA' GROUP BY fleet, starlink_status`
    )
    .all() as Array<{ fleet: string; starlink_status: string; cnt: number }>;
  for (const row of breakdown) {
    metrics.distribution(DISTRIBUTIONS.FLEET_PLANES, row.cnt, {
      fleet: normalizeFleet(row.fleet),
      starlink_status: normalizeStarlinkStatus(row.starlink_status),
      airline: normalizeAirlineTag("UA"),
    });
  }
}

interface FlightInfo {
  flightNumber: string;
  date: string;
  origin: string;
  destination: string;
  // Raw flight data for storage
  raw: {
    flight_number: string;
    departure_airport: string;
    arrival_airport: string;
    departure_time: number;
    arrival_time: number;
    departed_at?: number;
  };
}

/**
 * Get upcoming flights for a plane using FR24 API
 * Returns all flights for storage, plus the first one formatted for verification
 */
async function getUpcomingFlightsForPlane(
  tailNumber: string,
  /** Every leg the lookup returned, before any is picked to check. */
  onFlights?: (flights: FlightInfo["raw"][]) => void
): Promise<{
  forVerification: Omit<FlightInfo, "raw">;
  allFlights: FlightInfo["raw"][];
} | null> {
  try {
    const flights = await fr24Api.getUpcomingFlights(tailNumber, { airlineCode: "UA" });

    if (flights.length === 0) {
      return null;
    }
    onFlights?.(flights);

    // FR24 returns operator callsigns (SKW578A, C54287) and flights weeks out;
    // pick the first one that united.com can actually resolve.
    const verifiable = pickVerifiableFlight(flights);
    if (!verifiable) {
      info(
        `No verifiable flight for ${tailNumber} (next: ${flights[0].flight_number} on ${unitedLookupDate(flights[0].departure_time, flights[0].departure_airport)})`
      );
      return null;
    }

    const departureDate = unitedLookupDate(verifiable.departure_time, verifiable.departure_airport);

    return {
      forVerification: {
        flightNumber: extractFlightNumber(verifiable.flight_number),
        date: departureDate,
        origin: icaoToIata(verifiable.departure_airport),
        destination: icaoToIata(verifiable.arrival_airport),
      },
      allFlights: flights,
    };
  } catch (err) {
    logError(`Error getting flights for ${tailNumber}`, err);
    return null;
  }
}

/**
 * When a reading can look at the tail's next flight after `read`, the flight
 * a reading looked at: once `read` has landed, and no sooner than the hour
 * after `since` that makes two readings one look (SAME_LOOK_SECS). Until it
 * lands the lookup still lists it first, airborne, and the pick would read
 * that departure again. Null when the lookup holds no later flight united.com
 * could look up by then, or does not hold `read` at all.
 */
export function nextFlightTurn(
  since: number,
  read: { flightNumber: string; origin: string },
  flights: readonly FlightInfo["raw"][]
): number | null {
  const at = flights.findIndex(
    (f) =>
      extractFlightNumber(f.flight_number) === read.flightNumber &&
      icaoToIata(f.departure_airport) === read.origin
  );
  if (at < 0) return null;
  const turn = Math.max(since + SAME_LOOK_SECS, flights[at].arrival_time);
  return pickVerifiableFlight(flights.slice(at + 1), turn) ? turn : null;
}

/** The pick is the departure the newest reading of an awaited tail looked at. */
function isAwaitedDeparture(
  awaited: AwaitedSecondRead,
  flight: { flightNumber: string; origin: string; destination: string }
): boolean {
  return (
    knowsDeparture(awaited) &&
    awaited.flightNumber === `UA${flight.flightNumber}` &&
    awaited.route === `${flight.origin}-${flight.destination}`
  );
}

/**
 * What a check that settled the roster's status sets off: the status-change
 * line and snapshot, IndexNow, the new-plane notice, the sheet-disagreement
 * KPI and, for a find, the listing row, its lag, its flights and its family.
 * Discovery's own check calls it, and so does a turn that takes another
 * job's reading of the hour as its own (takeTurnFromSameLook): the find is
 * announced from the reading that made it, and the page is not read again.
 */
function announceSettled(
  db: Database,
  plane: FleetAircraft,
  settled: {
    prevStatus: StarlinkStatus;
    starlinkStatus: StarlinkStatus;
    consensus: WifiConsensus | null;
    aircraftType: string | null;
    /** The flight the reading was made on; its number spelled UA123. */
    flight: { flightNumber: string; origin: string; destination: string } | null;
    /** Every leg a flight lookup returned; empty when none was made. */
    allFlights: FlightInfo["raw"][];
  }
): void {
  const { prevStatus, starlinkStatus, consensus, aircraftType, flight, allFlights } = settled;
  const fleetTag = normalizeFleet(plane.fleet);
  const statusChanged = starlinkStatus !== prevStatus;

  if (statusChanged) {
    info(
      `STATUS CHANGE: ${plane.tail_number} ${prevStatus} → ${starlinkStatus} (${consensus?.reason ?? "n/a"})`
    );
    // FLEET_STATUS_CHANGE is emitted at the DB write site (updateFleetVerificationResult).
    emitFleetSnapshot(db);
    // A flip changes the answer on / and /fleet, and on this tail's
    // flight permalink when we know one — tell IndexNow so Bing-family
    // engines recrawl before the hourly sitemap cycle. The permalink is
    // pinged in its canonical (zero-stripped) spelling and only when it
    // passes BOTH gates the page serves behind — never a URL that would
    // answer 404 or noindex. Shape is not implied by existence: the
    // upstream pickVerifiableFlight only requires bare digits, so a
    // 5-digit row (UA63986) has data behind it and still hard-404s.
    const permalinkFn = flight ? stripFlightNumberZeros(flight.flightNumber) : "";
    const permalinkServes =
      flight !== null &&
      CANONICAL_FLIGHT_PERMALINK.test(permalinkFn) &&
      flightNumberHasData(db, buildFlightLookupVariants(AIRLINES.UA, permalinkFn), "UA");
    pingIndexNow("UA", [
      "/",
      "/fleet",
      ...(permalinkServes ? [`/check-flight/${permalinkFn}`] : []),
    ]);
    if (starlinkStatus === "confirmed") {
      void notifyNewStarlinkPlane({
        tail: plane.tail_number,
        aircraftType,
        fleet: plane.fleet,
        prevStatus,
        firstFlight: flight && {
          flight_number: flight.flightNumber,
          origin: flight.origin,
          dest: flight.destination,
        },
      });
    }
  }

  // Sheet-independence KPI: flag whenever the crawler's consensus
  // disagrees with what the Google Sheet claims. Exclude rows we added
  // ourselves, via discovery or a fit-line exit — those aren't sheet claims.
  if (consensus?.verdict) {
    const sheetClaim = db
      .query(
        `SELECT wifi FROM starlink_planes WHERE TailNumber = ? AND sheet_gid NOT IN ('discovery', '${FIT_LINE_GID}')`
      )
      .get(plane.tail_number) as { wifi: string } | null;
    if (sheetClaim) {
      const sheetSaysStarlink = sheetClaim.wifi === "StrLnk" || sheetClaim.wifi === "Starlink";
      const crawlerSaysStarlink = consensus.verdict === "Starlink";
      if (
        sheetSaysStarlink !== crawlerSaysStarlink &&
        claimSheetDisagreementReport(db, plane.tail_number, consensus.verdict)
      ) {
        metrics.increment(COUNTERS.FLEET_SHEET_DISAGREEMENT, {
          fleet: fleetTag,
          sheet_says: sheetSaysStarlink ? "starlink" : "not_starlink",
          crawler_says: crawlerSaysStarlink ? "starlink" : "not_starlink",
          airline: normalizeAirlineTag("UA"),
        });
        info(
          `SHEET DISAGREEMENT: ${plane.tail_number} sheet=${sheetClaim.wifi} crawler=${consensus.verdict} (${consensus.reason})`
        );
      }
    }
  }

  // First time consensus flips to Starlink → add to starlink_planes and
  // seed its flight cache. Re-checks of already-confirmed planes skip this.
  if (statusChanged && starlinkStatus === "confirmed") {
    // Before the insert below: a tail the sheet already lists was the
    // sheet's find, and its lag was emitted when the sheet listed it.
    const sheetListed = db
      .query(
        `SELECT 1 FROM starlink_planes WHERE TailNumber = ? AND airline = 'UA' AND sheet_gid NOT IN ('discovery', '${FIT_LINE_GID}')`
      )
      .get(plane.tail_number);
    if (!sheetListed) recordDiscoveryLag(db, plane.tail_number, "UA", "own", plane.fleet);
    addDiscoveredStarlinkPlane(
      db,
      plane.tail_number,
      aircraftType,
      "Starlink",
      plane.operated_by,
      plane.fleet === "mainline" ? "mainline" : "express",
      { airline: "UA", evidence: "observed" }
    );
    if (allFlights.length > 0) updateFlights(db, plane.tail_number, allFlights);
    const bumped = cascadeSubfleetDiscovery(db, plane.tail_number, plane.aircraft_type, "UA");
    const cascade = bumped ? `, first-of-family — bumped ${bumped} siblings` : "";
    const source =
      allFlights.length > 0 ? `stored ${allFlights.length} flights` : "from a reading already made";
    info(`DISCOVERY: ${plane.tail_number} has Starlink! (${source}${cascade})`);
  }
}

/** A find a reading already made, announced as discovery's own (takeTurnFromSameLook). */
function announceSameLookFind(db: Database, plane: FleetAircraft, find: SameLookFind): void {
  const [origin, destination] = find.route?.split("-") ?? [];
  announceSettled(db, plane, {
    prevStatus: find.prevStatus,
    starlinkStatus: "confirmed",
    consensus: find.consensus,
    aircraftType: find.aircraftType || plane.aircraft_type,
    flight:
      find.flightNumber && origin && destination
        ? { flightNumber: find.flightNumber, origin, destination }
        : null,
    allFlights: [],
  });
}

/** The leg a check looked at, as the lookup returned it. */
function checkedLeg(
  read: { flightNumber: string; date: string; origin: string; destination: string },
  flights: readonly FlightInfo["raw"][]
): FlightInfo["raw"] | null {
  return (
    flights.find(
      (f) =>
        extractFlightNumber(f.flight_number) === read.flightNumber &&
        icaoToIata(f.departure_airport) === read.origin &&
        icaoToIata(f.arrival_airport) === read.destination &&
        unitedLookupDate(f.departure_time, f.departure_airport) === read.date
    ) ?? null
  );
}

export interface VerifyPlaneDeps {
  checker?: typeof checkStarlinkStatusSubprocess;
  getFlights?: typeof getUpcomingFlightsForPlane;
}

/**
 * A settled-Starlink tail is re-confirmed, sighting-only or not: a sighted
 * tail discovery has equipped keeps its flag until FR24's list or the sheet
 * names it, and its re-checks must still yield to a fresh verifier read
 * (alreadyRead). A tail no list names yet, held on our own sightings alone,
 * waits behind every listed tail (united-check-budget.ts); any other tail is
 * one a check could settle.
 */
function budgetClassOf(db: Database, plane: FleetAircraft): JobCheckClass {
  if (isSettledStarlink(db, plane.tail_number, "UA")) return "reconfirm";
  return plane.sighting_only === 1 ? "sighted" : "settle";
}

/**
 * The verifier re-checks every listed tail on its own, shorter window, and
 * both jobs write the same log. When that log's newest row for a settled tail
 * is a clean Starlink read the verifier's own rule still counts as current,
 * discovery's turn would only repeat it.
 */
function verifierHasItCovered(db: Database, plane: FleetAircraft): boolean {
  return (
    !needsVerification(db, plane.tail_number, UNITED_SOURCE) &&
    lastCheckConfirmedStarlink(db, plane.tail_number, UNITED_SOURCE)
  );
}

/**
 * A reading of a tail still being settled, by either job, this recent stands
 * in for discovery's own: its next comes on the unsettled pace, not on top of
 * it (settleReadNotBefore). Half a day is under the shortest gap either job
 * plans between two readings of one tail (16 hours), so no planned reading is
 * taken for a duplicate.
 */
const JUST_READ_SECS = 12 * 3600;

/**
 * Verify a single plane's Starlink status
 */
export async function verifyPlane(
  db: Database,
  plane: FleetAircraft,
  deps: VerifyPlaneDeps = {}
): Promise<StarlinkCheckResult | null> {
  const checker = deps.checker ?? checkStarlinkStatusSubprocess;
  const getFlights = deps.getFlights ?? getUpcomingFlightsForPlane;
  const aircraftTypeTag = normalizeAircraftType(plane.aircraft_type);
  const fleetTag = normalizeFleet(plane.fleet);

  return withSpan(
    "fleet_discovery.verify_plane",
    async (span) => {
      span.setTag("tail_number", plane.tail_number);
      span.setTag("aircraft_type", aircraftTypeTag);
      span.setTag("fleet", fleetTag);

      // No browser can start (utils/checking-browser.ts says why): nothing is
      // looked up, claimed or written, and the plane stays due.
      if (checkingBrowserRefused()) {
        span.setTag("result", "browser_refused");
        return null;
      }

      // Get upcoming flights for this plane. A ferry out of an installation
      // line among them is kept whatever happens next (shop-exit.ts): this
      // lookup is often the only one that sees a jet leave before the sheet
      // lists it.
      const flightData = await getFlights(plane.tail_number, (flights) =>
        noteShopExit(db, plane.tail_number, "UA", flights)
      );

      if (!flightData) {
        // Counting this check, to match the increment updateFleetVerificationResult applies.
        const failures = (plane.check_attempts ?? 0) + 1;
        if (failures === 20) {
          // Warn once at the parked threshold; after that it's weekly backoff and repeats are noise.
          warn(`${plane.tail_number}: ${failures} consecutive no-flights — likely parked/stored`);
        } else {
          debug(`No upcoming flights for ${plane.tail_number}, skipping`);
        }
        span.setTag("result", "no_flights");
        metrics.increment(COUNTERS.FLEET_CHECK_SKIPPED, {
          reason: "no_flights",
          fleet: fleetTag,
          airline: normalizeAirlineTag("UA"),
        });
        // Schedule for later check
        updateFleetVerificationResult(db, plane.tail_number, {
          starlinkStatus: plane.starlink_status as StarlinkStatus,
          verifiedWifi: plane.verified_wifi,
          error: "No upcoming flights",
          noFlights: true,
        });
        return null;
      }

      const { forVerification, allFlights } = flightData;
      span.setTag("flight_number", `UA${forVerification.flightNumber}`);
      span.setTag("route", `${forVerification.origin}-${forVerification.destination}`);

      // The next reading the settling rule waits on is taken on the tail's
      // next flight. A pick that is still the departure the newest reading
      // looked at is put off until that flight has landed, with no check and
      // no slot claimed; past the daily pace it is read as it always was.
      const awaited = awaitingSecondRead(db, plane.tail_number);
      const nowSec = Math.floor(Date.now() / 1000);
      if (awaited && nowSec < awaited.dailyTurn && isAwaitedDeparture(awaited, forVerification)) {
        const turn = Math.min(
          awaited.dailyTurn,
          nextFlightTurn(nowSec, forVerification, allFlights) ?? awaited.dailyTurn
        );
        postponeDiscoveryCheck(db, plane.tail_number, turn);
        span.setTag("result", "same_departure");
        metrics.increment(COUNTERS.FLEET_CHECK_SKIPPED, {
          reason: "same_departure",
          fleet: fleetTag,
          airline: normalizeAirlineTag("UA"),
        });
        debug(
          `${plane.tail_number}: UA${forVerification.flightNumber} is the departure its first Starlink reading looked at, next reading put off to its next flight`
        );
        return null;
      }

      // The claim is the last thing before the check. runDiscoveryBatch asked
      // the budget before picking this plane, but the verifier can take the
      // last slot while the flight lookup above is awaited. Nothing is written:
      // the plane stays due and the next tick asks again.
      const budgetClass = budgetClassOf(db, plane);
      if (!claimUnitedCheck(db, budgetClass)) {
        if (unitedRefusesUs(db)) {
          passUnreadTurn(db, plane, { awaitingSettle: awaited !== null });
          span.setTag("result", "site_refuses");
          metrics.increment(COUNTERS.FLEET_CHECK_SKIPPED, {
            reason: "site_refuses",
            fleet: fleetTag,
            airline: normalizeAirlineTag("UA"),
          });
          return null;
        }
        span.setTag("result", "budget_held");
        recordUnitedCheckHeld("discovery", budgetClass);
        return null;
      }

      info(
        `Checking ${plane.tail_number} via UA${forVerification.flightNumber} ${forVerification.origin}-${forVerification.destination} on ${forVerification.date}`
      );

      try {
        const result = await checker(
          forVerification.flightNumber,
          forVerification.date,
          forVerification.origin,
          forVerification.destination
        );

        // Aircraft-swap detection: United.com returns the actual tail on the
        // flight. A mismatched result is for a different plane — don't
        // attribute it.
        const verdict = classifyUnitedCheck(db, result, plane.tail_number, verdictLog);
        const { tailMismatch, resolvedTail } = verdict;
        const knownRefusal = isKnownRefusal(db, verdict);
        const leg = checkedLeg(forVerification, allFlights);

        // Discovery mode settles united_fleet.starlink_status from the same
        // consensus the shared writer computes; one transaction over the log
        // row(s), the starlink_planes settle, and the united_fleet write so
        // the two tables can't diverge mid-check.
        const prevStatus = plane.starlink_status as StarlinkStatus;
        let consensus: WifiConsensus | null = null;
        let starlinkStatus: StarlinkStatus = prevStatus;
        let needsMoreObs = false;
        db.transaction(() => {
          consensus = applyUnitedObservation(db, verdict, {
            flightNumber: `UA${forVerification.flightNumber}`,
            route: `${forVerification.origin}-${forVerification.destination}`,
            aircraftType: result.aircraftType || plane.aircraft_type,
            log: verdictLog,
            leg,
          });

          if (verdict.trusted) {
            if (consensus?.verdict === "Starlink") {
              starlinkStatus = "confirmed";
            } else if (consensus?.verdict != null) {
              starlinkStatus = "negative";
            } else {
              needsMoreObs = true;
              // A first-read count drops the roster's stale 'negative' in the
              // settle above; writing the status this check started with
              // would put it back.
              if (consensus?.rule === "first_read") {
                starlinkStatus =
                  (getFleetEntryByTail(db, plane.tail_number)?.starlink_status as
                    | StarlinkStatus
                    | undefined) ?? prevStatus;
              }
            }
          }

          updateFleetVerificationResult(db, plane.tail_number, {
            starlinkStatus,
            verifiedWifi: consensus ? consensus.verdict : plane.verified_wifi,
            error: verdict.observation.error ?? undefined,
            needsMoreObs,
            // The page showed Starlink and the tail is not settled yet: the
            // next read is what settles it, so it comes on the daily pace
            // whatever the 30-day share says of the older reads.
            awaitingSettle:
              verdict.trusted && result.hasStarlink === true && starlinkStatus !== "confirmed",
          });

          // A Starlink reading of a tail the sheet does not list, not yet
          // settled: the next reading the settling rule waits on (the second
          // of two, or of three in a row after another provider's) goes on
          // the next flight rather than a day later. The same check, sooner.
          if (verdict.trusted && result.hasStarlink === true && starlinkStatus !== "confirmed") {
            const first = awaitingSecondRead(db, plane.tail_number);
            const turn =
              first && isAwaitedDeparture(first, forVerification)
                ? nextFlightTurn(first.readAt, forVerification, allFlights)
                : null;
            if (first && turn !== null && turn < first.dailyTurn) {
              bringDiscoveryCheckForward(db, plane.tail_number, turn);
              info(
                `${plane.tail_number}: Starlink read, the next on its next flight at ${new Date(turn * 1000).toISOString()}`
              );
            }
          }
        }).immediate();

        const wifiProviderTag = normalizeWifiProvider(result.wifiProvider);
        const checkTags = {
          fleet: fleetTag,
          aircraft_type: aircraftTypeTag,
          wifi_provider: wifiProviderTag,
          source: UNITED_SOURCE,
          airline: normalizeAirlineTag("UA"),
        };

        const resultTag = DISCOVERY_RESULT_TAG[verdict.category];
        if (knownRefusal) {
          recordUnitedCheckRefused("discovery");
        } else {
          metrics.increment(COUNTERS.VERIFICATION_CHECK, { result: resultTag, ...checkTags });
        }
        if (!verdict.trusted) {
          span.setTag("result", resultTag);
        } else if (result.hasStarlink) {
          span.setTag("result", "starlink");
          metrics.increment(COUNTERS.PLANES_STARLINK_DETECTED, {
            fleet: fleetTag,
            aircraft_type: aircraftTypeTag,
            airline: checkTags.airline,
          });
        } else {
          span.setTag("result", "not_starlink");
        }

        span.setTag("wifi_provider", wifiProviderTag);

        announceSettled(db, plane, {
          prevStatus,
          starlinkStatus,
          consensus,
          aircraftType: result.aircraftType || plane.aircraft_type,
          flight: {
            flightNumber: `UA${forVerification.flightNumber}`,
            origin: forVerification.origin,
            destination: forVerification.destination,
          },
          allFlights,
        });

        // United has another plane on the departure the lookup gave this tail,
        // and the lookup can go on listing it there until it flies: on the
        // error backoff alone, UA929 on 20 Dec 2026 was checked three times
        // in three hours. The next check waits for it to land.
        if (tailMismatch && leg) holdDiscoveryCheckUntil(db, plane.tail_number, leg.arrival_time);

        if (result.error) {
          warn(`${plane.tail_number} error: ${result.error}`);
        } else if (tailMismatch) {
          info(`${plane.tail_number} skipped (aircraft swap to ${resolvedTail})`);
        } else if (result.hasStarlink) {
          info(`${plane.tail_number} confirmed Starlink (${result.wifiProvider})`);
        } else {
          debug(`${plane.tail_number} no Starlink (${result.wifiProvider || "unknown"})`);
        }

        return result;
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        logError(`Error verifying ${plane.tail_number}`, errorMessage);
        span.setTag("error", true);
        metrics.increment(COUNTERS.VERIFICATION_CHECK, {
          result: "error",
          fleet: fleetTag,
          aircraft_type: aircraftTypeTag,
          wifi_provider: "unknown",
          source: UNITED_SOURCE,
          airline: normalizeAirlineTag("UA"),
        });

        logUnitedCheckFailure(db, plane.tail_number, errorMessage, {
          flightNumber: `UA${forVerification.flightNumber}`,
          route: `${forVerification.origin}-${forVerification.destination}`,
          aircraftType: plane.aircraft_type,
        });

        updateFleetVerificationResult(db, plane.tail_number, {
          starlinkStatus: plane.starlink_status as StarlinkStatus,
          verifiedWifi: plane.verified_wifi,
          error: errorMessage,
        });

        // Return null to allow batch processing to continue
        return null;
      } finally {
        endUnitedCheck(db);
      }
    },
    { tail_number: plane.tail_number }
  );
}

/**
 * Run a single discovery batch
 */
export async function runDiscoveryBatch(
  db: Database,
  limit = 1,
  deps: VerifyPlaneDeps = {}
): Promise<{
  checked: number;
  starlink: number;
  notStarlink: number;
  errors: number;
  noFlights: number;
  /** Turns put off unspent: a settled tail the verifier had just confirmed, or a tail read within the last half day. */
  deferred: number;
  /** The class the check budget refused, when this batch checked nothing because of it. */
  held: JobCheckClass | null;
}> {
  const stats = {
    checked: 0,
    starlink: 0,
    notStarlink: 0,
    errors: 0,
    noFlights: 0,
    deferred: 0,
    held: null as JobCheckClass | null,
  };
  const verify = async (plane: FleetAircraft) => {
    const result = await verifyPlane(db, plane, deps);

    if (result === null) {
      stats.noFlights++;
    } else if (result.error) {
      stats.errors++;
    } else if (result.hasStarlink) {
      stats.starlink++;
    } else {
      stats.notStarlink++;
    }
    stats.checked++;
  };

  const skipped = (reason: "verifier_fresh" | "just_read", plane: FleetAircraft) => {
    stats.deferred++;
    metrics.increment(COUNTERS.FLEET_CHECK_SKIPPED, {
      reason,
      fleet: normalizeFleet(plane.fleet),
      airline: normalizeAirlineTag("UA"),
    });
  };

  /**
   * True when a reading already made stands in for this plane's: its turn is
   * then moved and no check is made. A deferral uses the plane's place in the
   * batch: the tick that would have checked it checks nothing, so no other
   * plane is reached sooner for it.
   */
  const alreadyRead = (plane: FleetAircraft, budgetClass: JobCheckClass): boolean => {
    if (budgetClass === "reconfirm" && verifierHasItCovered(db, plane)) {
      deferConfirmedRecheck(db, plane.tail_number);
      skipped("verifier_fresh", plane);
      debug(`${plane.tail_number}: verifier confirmed it within its window, re-check put off`);
      return true;
    }
    const sameLook = takeTurnFromSameLook(db, plane.tail_number);
    if (sameLook !== null) {
      if (sameLook.find) announceSameLookFind(db, plane, sameLook.find);
      skipped("just_read", plane);
      debug(`${plane.tail_number}: read within the hour, that reading taken as discovery's`);
      return true;
    }
    const notBefore =
      budgetClass !== "reconfirm"
        ? settleReadNotBefore(db, plane, UNITED_SOURCE, JUST_READ_SECS)
        : null;
    if (notBefore !== null) {
      postponeDiscoveryCheck(db, plane.tail_number, notBefore);
      skipped("just_read", plane);
      debug(
        `${plane.tail_number}: read within the last half day, next reading put on the unsettled pace`
      );
      return true;
    }
    return false;
  };

  // A find a reading already made is announced ahead of the queue, the budget
  // and the checking browser: it costs no check. It takes the tick, as a
  // deferral does, so no check comes sooner.
  for (const plane of dueSameLookFinds(db)) {
    if (!startReadingTail(plane.tail_number)) continue;
    try {
      if (alreadyRead(plane, budgetClassOf(db, plane))) return stats;
    } finally {
      doneReadingTail(plane.tail_number);
    }
  }

  if (checkingBrowserRefused()) return stats;
  // While united.com refuses us, tails still being settled keep their turns
  // though no check follows: the flight lookup a turn begins with is the one
  // that sees a jet leave its fit line (noteShopExit). A settled tail's turn
  // has no other use, so it waits.
  const refused = unitedRefusesUs(db);
  if (!refused) makeUnreadTurnsDue(db);
  const planes = getNextPlanesToVerify(db, limit, "UA", undefined, { unsettledOnly: refused });
  if (planes.length === 0) {
    debug("No planes need verification at this time");
    return stats;
  }

  let held: JobCheckClass | null = null;
  for (const plane of planes) {
    // The verifier is reading it this moment: its row decides the next tick.
    if (!startReadingTail(plane.tail_number)) continue;
    try {
      const budgetClass = budgetClassOf(db, plane);
      if (alreadyRead(plane, budgetClass)) continue;
      if (!unitedBudgetState(db).open[gateOf(budgetClass)] && !refused) {
        held ??= budgetClass;
        continue;
      }
      await verify(plane);
    } finally {
      doneReadingTail(plane.tail_number);
    }
  }

  // The queue puts unknown and negative tails first, but a confirmed tail that
  // is not settled sorts among the settled ones, and a sighted tail ahead of
  // listed negatives. When such turns were all this batch found and the
  // budget is closed to them, the first listed tail a check could still
  // settle goes in their place.
  if (held !== null && held !== "settle" && stats.checked === 0 && stats.deferred === 0) {
    const [unsettled] = getNextPlanesToVerify(db, 1, "UA", undefined, {
      unsettledOnly: true,
      listedOnly: true,
    });
    if (unsettled && unitedBudgetState(db).open.settle && startReadingTail(unsettled.tail_number)) {
      try {
        if (!alreadyRead(unsettled, "settle")) {
          await verify(unsettled);
          held = null;
        }
      } finally {
        doneReadingTail(unsettled.tail_number);
      }
    }
  }

  if (held && stats.checked === 0 && stats.deferred === 0) {
    stats.held = held;
    recordUnitedCheckHeld("discovery", held);
    debug(`Check budget closed to ${held} checks, sitting this tick out`);
  }

  return stats;
}

/**
 * Start the fleet discovery background process
 */
export function startFleetDiscovery(
  db: Database,
  mode: "discovery" | "maintenance" = "maintenance"
): JobHandle {
  const intervalMs = mode === "discovery" ? DISCOVERY_INTERVAL_MS : MAINTENANCE_INTERVAL_MS;

  let runCount = 0;
  let lastHeartbeat = Date.now();
  const totalStats = { checked: 0, starlink: 0, notStarlink: 0, errors: 0, noFlights: 0 };

  const runVerification = async () => {
    runCount++;

    try {
      await withSpan(
        "fleet_discovery.run",
        async (span) => {
          span.setTag("job.type", "background");
          span.setTag("mode", mode);

          const stats = await runDiscoveryBatch(db, 1);

          // Accumulate stats
          totalStats.checked += stats.checked;
          totalStats.starlink += stats.starlink;
          totalStats.notStarlink += stats.notStarlink;
          totalStats.errors += stats.errors;
          totalStats.noFlights += stats.noFlights;

          span.setTag("checked", stats.checked);
          span.setTag("starlink", stats.starlink);
          span.setTag("errors", stats.errors);
          if (stats.held) span.setTag("budget_held", stats.held);

          // Only worth an info line when something actually changed; half of
          // these batches were "0 Starlink, 0/1 not, 0 errors".
          if (stats.starlink > 0 || stats.errors > 0) {
            info(
              `Batch complete: ${stats.starlink} Starlink, ${stats.notStarlink} not, ${stats.errors} errors`
            );
          } else if (stats.checked > 0) {
            debug(
              `Batch complete: ${stats.starlink} Starlink, ${stats.notStarlink} not, ${stats.errors} errors`
            );
          }

          // Heartbeat log
          const now = Date.now();
          if (now - lastHeartbeat >= HEARTBEAT_INTERVAL_MS) {
            const fleetStats = getFleetDiscoveryStats(db, "UA");
            // Counters live in the data field, not the message: an
            // incrementing runCount inside the string makes every line a
            // distinct message and defeats Datadog pattern grouping.
            info("Heartbeat: fleet-discovery scheduler healthy", {
              runs: runCount,
              fleet: fleetStats.total_fleet,
              outsideProgramme: fleetStats.outside_programme,
              starlink: fleetStats.verified_starlink,
              nonStarlink: fleetStats.verified_non_starlink,
              pending: fleetStats.pending_verification,
            });

            emitFleetSnapshot(db);

            lastHeartbeat = now;
          }
        },
        { "job.type": "background", mode }
      );
    } catch (err) {
      logError("Discovery batch failed", err);
    }
  };

  // A never-settling vendor call must not hold the loop forever — the
  // runner's stuck-run escape abandons it past the deadline.
  const handle = startJob({
    name: "fleet_discovery",
    intervalMs,
    initialDelayMs: 10 * 1000,
    run: runVerification,
  });

  info(`Fleet discovery started in ${mode} mode (every ${intervalMs / 1000}s)`);
  return handle;
}

/**
 * Verify a specific tail number manually
 */
async function verifySpecificTail(tailNumber: string): Promise<void> {
  const db = initializeDatabase();

  try {
    console.log(`\nVerifying ${tailNumber}...\n`);

    // Get flights from FR24
    const flightData = await getUpcomingFlightsForPlane(tailNumber);

    if (!flightData) {
      console.log(`No upcoming flights found for ${tailNumber}`);
      return;
    }

    const { forVerification, allFlights } = flightData;
    console.log(`Found ${allFlights.length} upcoming flights`);
    console.log(
      `Checking via UA${forVerification.flightNumber} ${forVerification.origin}-${forVerification.destination} on ${forVerification.date}\n`
    );

    // A check a person asked for by tail: counted against the budget so the
    // jobs make room for it, never refused.
    claimUnitedCheck(db, "manual");

    // Check Starlink status
    const result = await checkStarlinkStatusSubprocess(
      forVerification.flightNumber,
      forVerification.date,
      forVerification.origin,
      forVerification.destination
    );

    console.log("=== Result ===");
    console.log(`Has Starlink: ${result.hasStarlink}`);
    console.log(`WiFi Provider: ${result.wifiProvider || "unknown"}`);
    console.log(`Aircraft Type: ${result.aircraftType || "unknown"}`);
    if (result.error) console.log(`Error: ${result.error}`);

    // If Starlink found, add to database
    if (result.hasStarlink && result.wifiProvider === "Starlink") {
      // Check if already in starlink_planes
      const existing = db
        .query("SELECT id FROM starlink_planes WHERE TailNumber = ?")
        .get(tailNumber);

      if (existing) {
        console.log(`\n${tailNumber} already in database, updating flights...`);
        updateFlights(db, tailNumber, allFlights);
      } else {
        console.log(`\nAdding ${tailNumber} to database with ${allFlights.length} flights...`);
        addDiscoveredStarlinkPlane(
          db,
          tailNumber,
          result.aircraftType || null,
          "Starlink",
          null,
          "express",
          { airline: "UA", evidence: "observed" }
        );
        updateFlights(db, tailNumber, allFlights);
      }
      console.log("Done!");
    } else {
      console.log(`\n${tailNumber} does not have Starlink, not adding to database.`);
    }
  } finally {
    db.close();
  }
}

// CLI usage
const SHEET_DISAGREEMENT_REPORT_INTERVAL_S = 7 * 86400;

/**
 * A stable disagreement (N786SK: sheet StrLnk, 20× None on united.com) used
 * to re-fire the KPI on every daily re-check and dominate it. Report a tail
 * again only when its verdict changes or a week has passed; records the
 * report when it returns true.
 */
export function claimSheetDisagreementReport(
  db: Database,
  tail: string,
  verdict: string,
  now = Math.floor(Date.now() / 1000)
): boolean {
  const key = `sheet_disagreement:${tail}`;
  let last: { verdict?: string; at?: number } = {};
  try {
    last = JSON.parse(getMeta(db, key, "UA") ?? "{}");
  } catch {}
  const due =
    last.verdict !== verdict ||
    typeof last.at !== "number" ||
    now - last.at >= SHEET_DISAGREEMENT_REPORT_INTERVAL_S;
  if (due) setMeta(db, key, JSON.stringify({ verdict, at: now }), "UA");
  return due;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const mode = args.find((a) => a === "--discovery" || a === "--maintenance") || "--maintenance";
  const batch = args.find((a) => a.startsWith("--batch="));
  const force = args.includes("--force");
  let batchSize = batch ? Number.parseInt(batch.split("=")[1], 10) : 0;
  if (batchSize > 20 && !force) {
    console.warn(`--batch=${batchSize} exceeds cap of 20; clamping. Use --force to override.`);
    batchSize = 20;
  }
  const tailArg = args.find((a) => a.startsWith("--tail="));
  const tailNumber = tailArg?.split("=")[1];
  const stats = args.includes("--stats");

  if (tailNumber) {
    // Verify a specific tail
    verifySpecificTail(tailNumber).catch((err) => {
      console.error("Verification failed:", err);
      process.exit(1);
    });
  } else if (stats) {
    // Just show stats
    const db = initializeDatabase();
    const fleetStats = getFleetDiscoveryStats(db, "UA");
    db.close();

    console.log("\n=== Fleet Discovery Stats ===");
    console.log(`Total fleet: ${fleetStats.total_fleet}`);
    console.log(`Verified Starlink: ${fleetStats.verified_starlink}`);
    console.log(`Verified non-Starlink: ${fleetStats.verified_non_starlink}`);
    console.log(`Pending verification: ${fleetStats.pending_verification}`);
    console.log(`Discovered (not in spreadsheet): ${fleetStats.discovered_not_in_spreadsheet}`);

    if (fleetStats.recent_discoveries.length > 0) {
      console.log("\nRecent discoveries:");
      for (const d of fleetStats.recent_discoveries) {
        const date = d.verified_at ? new Date(d.verified_at * 1000).toISOString() : "unknown";
        console.log(
          `  ${d.tail_number} (${d.aircraft_type || "unknown"}) - ${d.verified_wifi} @ ${date}`
        );
      }
    }
  } else if (batchSize > 0) {
    // Run a single batch
    console.log(`Running discovery batch for ${batchSize} planes...\n`);

    runDiscoveryBatch(initializeDatabase(), batchSize)
      .then((result) => {
        console.log("\n=== Batch Results ===");
        console.log(`Checked: ${result.checked}`);
        console.log(`Starlink: ${result.starlink}`);
        console.log(`Not Starlink: ${result.notStarlink}`);
        console.log(`Errors: ${result.errors}`);
        console.log(`No flights: ${result.noFlights}`);
      })
      .catch((err) => {
        console.error("Discovery batch failed:", err);
        process.exit(1);
      });
  } else {
    // Start background process
    console.log(`Starting fleet discovery in ${mode.replace("--", "")} mode...\n`);
    startFleetDiscovery(initializeDatabase(), mode === "--discovery" ? "discovery" : "maintenance");
  }
}
