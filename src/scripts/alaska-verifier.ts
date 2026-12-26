/**
 * alaska-json verifier backend.
 *
 * Polls alaskaair.com/status/{flight}/{date}/__data.json for tails in
 * `united_fleet` whose `verifierBackend === 'alaska-json'` (HA + AS). For
 * Hawaiian, type→Starlink is deterministic so each check is a confirmation.
 * For Alaska, the endpoint has no wifi field (verified 2026-04: page
 * hardcodes `isHawaiian ? 'Starlink' : 'Wi-Fi'` client-side), so checks are
 * tail/type oracle observations with `wifi_provider=null` until Alaska
 * exposes a real signal. We log every observation so the precision harness
 * + tripwire can detect when that changes.
 */

import type { Database } from "bun:sqlite";
import { AIRLINES, enabledAirlines, providerLabel, verifierSourceTag } from "../airlines/registry";
import { fetchAlaskaFlightStatus } from "../api/alaska-status";
import {
  getNextAlaskaVerifyTarget,
  getNextFlightForTail,
  initializeDatabase,
  logVerification,
  setFleetVerified,
  touchFleetVerifiedAt,
  typeRuleCounts,
} from "../database/database";
import {
  type RobotsFetcher,
  fetchRobotsTxt,
  mayAskSite,
  recordAnswer,
  recordRefusal,
  recordSilentRun,
} from "../database/reader-hold";
import { recordSourceFailure, recordSourceSuccess } from "../database/source-health";
import {
  COUNTERS,
  metrics,
  normalizeAircraftType,
  normalizeAirlineTag,
  normalizeFleet,
  normalizeWifiProvider,
  withSpan,
} from "../observability";
import { airportTimezone, localDateISO } from "../utils/airport-tz";
import {
  type BreakerOutcome,
  type JobHandle,
  type JobRunContext,
  type OutageBreaker,
  createOutageBreaker,
  startJob,
} from "../utils/job-runner";
import { info, error as logError } from "../utils/logger";
import { SiteRefusedError } from "../utils/site-refusal";
import { noteAlaskaFields } from "./alaska-field-report";

const INTERVAL_MS = 90_000;
const OUTAGE_FAILURE_THRESHOLD = 5;
const OUTAGE_SKIP_TICKS = 10;

// checkOne result → breaker outcome. no_target/no_flight/paused never reached
// the vendor and a refusal has its own hold, so none touches the failure streak.
function breakerOutcome(result: string): BreakerOutcome {
  if (result === "error") return "failure";
  if (["no_target", "no_flight", "paused", "refused"].includes(result)) return "neutral";
  return "success";
}

function shiftDate(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Adapter: registry verdict → the wifi-provider keyspace the log/fleet store.
// A type the roster holds more of than the airline counts connected reads no
// verdict here, as in the reconcile (typeRuleCounts): a 'confirmed' written
// on the extra tail would answer its flights yes while no count includes it.
function deriveWifi(
  db: Database,
  airline: "AS" | "HA",
  equipmentType: string | null
): string | null {
  if (!equipmentType) return null;
  const verdict = AIRLINES[airline].typeDeterministicWifi?.(equipmentType) ?? null;
  if (verdict === "confirmed") {
    const family = normalizeAircraftType(equipmentType);
    if (typeRuleCounts(db, airline).some((c) => c.family === family && c.over)) return null;
  }
  return providerLabel(verdict);
}

export async function checkOne(
  db: Database,
  airline: "AS" | "HA",
  fetchStatus: typeof fetchAlaskaFlightStatus = fetchAlaskaFlightStatus,
  fetchRobots: RobotsFetcher | null = fetchStatus === fetchAlaskaFlightStatus
    ? fetchRobotsTxt
    : null
): Promise<string> {
  const target = getNextAlaskaVerifyTarget(db, airline);
  if (!target) return "no_target";

  const flight = getNextFlightForTail(db, target.tail_number);
  if (!flight) {
    touchFleetVerifiedAt(db, target.tail_number);
    return "no_flight";
  }

  const sourceTag = verifierSourceTag(AIRLINES[airline]);
  const countRefusal = () => {
    recordSourceFailure(db, "alaska_site", airline, "blocked");
    metrics.increment(COUNTERS.VERIFICATION_CHECK, {
      fleet: normalizeFleet(target.fleet),
      aircraft_type: normalizeAircraftType(target.aircraft_type),
      wifi_provider: normalizeWifiProvider(null),
      result: "refused",
      source: sourceTag,
      airline: normalizeAirlineTag(airline),
    });
  };

  const leave = await mayAskSite(db, "alaska_site", fetchRobots);
  if (leave === "held") return "paused";
  if (leave === "refused") {
    countRefusal();
    return "refused";
  }

  const flightNum = flight.flight_number.replace(/[^0-9]/g, "");
  const mappedTz = airportTimezone(flight.departure_airport);
  // Default to AS's home tz for unmapped airports (pre-existing behavior).
  const tz = mappedTz ?? "America/Los_Angeles";
  const dateLocal = localDateISO(flight.departure_time, tz);

  // The answer's field names alone, so a new one is noticed (alaska-fields.ts).
  const keepNames = (paths: string[]) => {
    noteAlaskaFields(db, paths, Math.floor(Date.now() / 1000));
  };
  // fetchStatus throws on transport failure and returns null when the fetch
  // succeeded but no flight is published — two different states.
  let status: Awaited<ReturnType<typeof fetchAlaskaFlightStatus>> = null;
  let dateUsed = dateLocal;
  let fetchFailed = false;
  const askedAt = Date.now();
  try {
    status = await fetchStatus(flightNum, dateLocal, airline, keepNames);
    if (!status) {
      // Schedule-vs-published date skew: try the prior local day. The +1
      // probe is the unmapped-fallback strategy only — the LA default
      // computes a date one day EARLY for eastern stations with 00:00-03:00
      // local departures, so D-1 alone would never find those flights.
      // Mapped airports compute the true local date and never need +1.
      const deltas = mappedTz ? [-1] : [-1, +1];
      for (const delta of deltas) {
        const shifted = shiftDate(dateLocal, delta);
        status = await fetchStatus(flightNum, shifted, airline, keepNames);
        if (status) {
          dateUsed = shifted;
          break;
        }
      }
    }
    recordAnswer(db, "alaska_site", askedAt);
  } catch (e) {
    if (e instanceof SiteRefusedError) {
      // Nothing was learned about this plane: no log row, no stamp, and it is
      // the first one due when the site is asked again.
      recordRefusal(db, "alaska_site", e, Date.now(), askedAt);
      countRefusal();
      return "refused";
    }
    fetchFailed = true;
    // A site can refuse by dropping the connection: enough checks in a row
    // without an answer pause the reader too.
    recordSilentRun(db, "alaska_site", Date.now(), target.tail_number);
    logError(`alaska-verifier ${airline} fetch failed for ${flightNum}@${dateLocal}`, e);
  }

  const tailConfirmed = status?.tailNumber === target.tail_number ? 1 : status ? 0 : null;
  const equipmentType = status?.equipmentType ?? target.aircraft_type;
  const wifi = tailConfirmed === 1 ? deriveWifi(db, airline, equipmentType) : null;
  const hasStarlink = wifi === "Starlink" ? true : wifi === "None" ? false : null;

  logVerification(db, {
    tail_number: target.tail_number,
    source: sourceTag,
    has_starlink: hasStarlink,
    wifi_provider: wifi,
    aircraft_type: equipmentType,
    flight_number: flight.flight_number,
    error: status ? null : fetchFailed ? "fetch_failed" : "not_published",
    tail_confirmed: tailConfirmed,
    airline,
  });

  if (tailConfirmed === 1 && wifi !== null) {
    setFleetVerified(db, target.tail_number, wifi, wifi === "Starlink" ? "confirmed" : "negative");
  } else if (!fetchFailed) {
    // Real but inconclusive observation (mismatch / no wifi oracle / nothing
    // published for the flight) — defer ~7 days.
    touchFleetVerifiedAt(db, target.tail_number);
  }
  // Fetch failure: leave verified_at untouched, so an outage hour does not
  // cycle the roster 7 days out. The fetch_failed log row holds this tail out
  // of getNextAlaskaVerifyTarget for a few hours; the next due tail goes next.

  const result = fetchFailed
    ? "error"
    : status
      ? tailConfirmed === 1
        ? "success"
        : "aircraft_mismatch"
      : "not_published";
  // not_published = alaskaair.com answered with no flight on any date we
  // tried; one is routine, days of nothing else is the site serving blanks.
  if (result === "error") recordSourceFailure(db, "alaska_site", airline, "error");
  else if (result === "not_published") recordSourceFailure(db, "alaska_site", airline, "empty");
  else recordSourceSuccess(db, "alaska_site", airline);
  metrics.increment(COUNTERS.VERIFICATION_CHECK, {
    fleet: normalizeFleet(target.fleet),
    aircraft_type: normalizeAircraftType(equipmentType),
    wifi_provider: normalizeWifiProvider(wifi),
    result,
    source: sourceTag,
    airline: normalizeAirlineTag(airline),
  });

  info(
    `alaska-verifier ${airline} ${target.tail_number} ${flight.flight_number}@${dateUsed}(${tz}) → ${
      status
        ? `tail=${status.tailNumber} type=${equipmentType} wifi=${wifi ?? "unknown"}`
        : fetchFailed
          ? "fetch_failed"
          : "not_published"
    }`
  );

  return result;
}

interface AlaskaTickDeps {
  getTarget: typeof getNextAlaskaVerifyTarget;
  check: (db: Database, airline: "AS" | "HA") => Promise<string>;
  breakerFor: () => OutageBreaker;
}

/**
 * Round-robin AS/HA verification tick. Breaker state is per airline: an
 * AS-only outage interleaved with healthy HA ticks must still trip, and a
 * tripped AS must not pause HA. shouldSkip is consulted AFTER airline
 * selection so a skip burns only that airline's turn — the rotation proceeds.
 */
export function makeAlaskaTick(
  db: Database,
  targets: Array<"AS" | "HA">,
  deps: Partial<AlaskaTickDeps> = {}
): (ctx?: JobRunContext) => Promise<void> {
  const getTarget = deps.getTarget ?? getNextAlaskaVerifyTarget;
  const check = deps.check ?? checkOne;
  const breakerFor =
    deps.breakerFor ?? (() => createOutageBreaker(OUTAGE_FAILURE_THRESHOLD, OUTAGE_SKIP_TICKS));
  const breakers = new Map(targets.map((a) => [a, breakerFor()]));
  let cursor = 0;

  return async (ctx?: JobRunContext) => {
    const airline = targets[cursor % targets.length];
    cursor++;
    const breaker = breakers.get(airline) as OutageBreaker;
    if (breaker.shouldSkip()) return;

    // Most ticks find nothing to verify — skip span creation on no-op runs.
    let target: ReturnType<typeof getNextAlaskaVerifyTarget> = null;
    try {
      target = getTarget(db, airline);
    } catch (e) {
      logError(`alaska-verifier ${airline} pre-check failed`, e);
      return;
    }
    if (!target) return;

    return withSpan(
      "airline_verifier.run",
      async (span) => {
        span.setTag("airline", normalizeAirlineTag(airline));
        try {
          const result = await check(db, airline);
          span.setTag("result", result);
          // An abandoned run settling late must not feed the breaker its
          // successor reads.
          if ((ctx?.isCurrent() ?? true) && breaker.record(breakerOutcome(result))) {
            logError(
              `alaska-verifier ${airline}: consecutive fetch failures tripped the outage breaker — skipping its upcoming ticks`
            );
          }
        } catch (e) {
          span.setTag("error", true);
          logError(`alaska-verifier ${airline} tick failed`, e);
        }
      },
      { "job.type": "background" }
    );
  };
}

export function startAlaskaVerifier(db: Database): JobHandle | undefined {
  const targets = enabledAirlines()
    .filter((a) => a.verifierBackend === "alaska-json")
    .map((a) => a.code as "AS" | "HA");
  if (targets.length === 0) {
    info("alaska-verifier: no enabled airlines with verifierBackend=alaska-json; not starting");
    return undefined;
  }
  info(
    `alaska-verifier: starting (${INTERVAL_MS / 1000}s interval, airlines: ${targets.join(",")})`
  );

  return startJob({
    name: "alaska_verifier",
    intervalMs: INTERVAL_MS,
    initialDelayMs: 30_000,
    run: makeAlaskaTick(db, targets),
  });
}

if (import.meta.main) {
  const airline = (process.argv[2] as "AS" | "HA") || "AS";
  const db = initializeDatabase();
  checkOne(db, airline)
    .then((r) => {
      console.log(`result: ${r}`);
      db.close();
    })
    .catch((e) => {
      logError("alaska-verifier CLI failed", e);
      db.close();
      process.exit(1);
    });
}
