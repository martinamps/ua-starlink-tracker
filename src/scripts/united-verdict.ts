/**
 * Shared united.com verdict core for starlink-verifier and fleet-discovery.
 *
 * classifyCheckResult is pure: scrape result + expected tail → typed verdict,
 * no I/O. applyUnitedObservation is the single write path for that verdict
 * (log rows, swap-capture settle, consensus-gated verified_wifi — one
 * transaction). Keeping the trust ladder in one place pins the invariant
 * behind the 1.7k false-on-error audit rows: an error result NEVER writes a
 * negative observation — enforced structurally on result.error, not on the
 * checker happening to null out hasStarlink.
 */

import type { Database } from "bun:sqlite";
import { AIRLINES, OBSERVED_WIFI_SOURCES, verifierSourceTag } from "../airlines/registry";
import { tailStarlinkFlag } from "../database/assignment-log";
import {
  type FirstReadEvent,
  UNITED_MISMATCH_ERROR_PREFIX,
  type WifiConsensus,
  applyFirstRead,
  bumpDiscoveryPriority,
  computeWifiConsensus,
  consensusToFleetStatus,
  emitSettleTransition,
  getFleetEntryByTail,
  getShipToTailMap,
  logVerification,
  updateVerifiedWifi,
} from "../database/database";
import { reconcileFitLineListings } from "../database/fit-line-listing";
import { settleListings } from "../database/listing-rule";
import { type CheckedLeg, placeSiteAircraft } from "../database/site-swap";
import {
  failureKindOf,
  recordSourceFailure,
  recordSourceSuccess,
  unitedRefusesUs,
} from "../database/source-health";
import { unixNow } from "../database/sql/windows";
import { debug, info, warn } from "../utils/logger";
import { pingFirstRead } from "./indexnow";
import type { StarlinkCheckResult } from "./united-starlink-checker";

export const UNITED_SOURCE = verifierSourceTag(AIRLINES.UA);

/**
 * Logger pair for the shared log lines. The logger tags records by call-site
 * file, so callers must pass arrow wrappers defined in their own module to
 * keep their original logger tag (log-keyed monitors depend on it).
 */
export interface VerdictLog {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  /** Optional: callers without a debug channel fall back to info. */
  debug?: (msg: string) => void;
}

const ownLog: VerdictLog = { info: (m) => info(m), warn: (m) => warn(m), debug: (m) => debug(m) };

/**
 * One category per matrix cell; callers map category → mode-specific metric
 * tag with a Record instead of re-deriving the boolean ladder.
 * Precedence: mismatch > error > provider shape. The trusted set is exactly
 * {trusted_starlink, trusted_other, tail_unknown_positive}.
 */
export type UnitedCheckCategory =
  | "trusted_starlink"
  | "trusted_other"
  | "tail_unknown_positive" // no tail on page, but positive Starlink — positive-only trust
  | "unattributable" // no tail on page + non-Starlink provider — cannot attribute
  | "tail_unknown" // no tail on page, no usable provider
  | "no_provider" // tail confirmed but page had no/empty provider
  | "mismatch"
  | "error";

const TRUSTED_CATEGORIES: ReadonlySet<UnitedCheckCategory> = new Set([
  "trusted_starlink",
  "trusted_other",
  "tail_unknown_positive",
]);

export interface UnitedVerdict {
  expectedTail: string;
  /** Tail from the page, or ship-number-resolved tail. */
  resolvedTail: string | null;
  category: UnitedCheckCategory;
  tailMismatch: boolean;
  tailUnknown: boolean;
  /** Non-Starlink result with no tail extracted — cannot be attributed. */
  untrustedNonStarlink: boolean;
  /** Safe to attribute to expectedTail and feed the consensus settle. */
  trusted: boolean;
  /** Raw provider from the page (for logging/metrics; may be unattributable). */
  wifiProvider: string | null;
  /** Verification-log row for the intended tail. */
  observation: {
    has_starlink: boolean | null;
    wifi_provider: string | null;
    tail_confirmed: 0 | 1 | null;
    error: string | null;
  };
  /** On a confirmed swap with a usable, error-free result, the captured tail's row. */
  swapCapture: {
    tail_number: string;
    has_starlink: boolean | null;
    wifi_provider: string | null;
    aircraft_type: string | null;
  } | null;
}

export function classifyCheckResult(
  result: StarlinkCheckResult,
  expectedTail: string,
  shipToTail: ReadonlyMap<string, string>
): UnitedVerdict {
  let resolvedTail = result.tailNumber;
  if (!resolvedTail && result.shipNumber) {
    resolvedTail = shipToTail.get(result.shipNumber) ?? null;
  }

  const tailMismatch = !!resolvedTail && resolvedTail.toUpperCase() !== expectedTail.toUpperCase();
  // No tail on the page means we can't rule out an aircraft swap. Only trust
  // a POSITIVE Starlink result then (can't falsely hide a plane, only falsely
  // show one — less bad).
  const tailUnknown = !resolvedTail;
  const untrustedNonStarlink =
    tailUnknown && !!result.wifiProvider && result.wifiProvider !== "Starlink";

  let category: UnitedCheckCategory;
  if (tailMismatch) {
    category = "mismatch";
  } else if (result.error) {
    category = "error";
  } else if (!result.wifiProvider) {
    category = tailUnknown ? "tail_unknown" : "no_provider";
  } else if (untrustedNonStarlink) {
    category = "unattributable";
  } else if (tailUnknown) {
    category = "tail_unknown_positive";
  } else {
    category = result.wifiProvider === "Starlink" ? "trusted_starlink" : "trusted_other";
  }
  const trusted = TRUSTED_CATEGORIES.has(category);

  return {
    expectedTail,
    resolvedTail,
    category,
    tailMismatch,
    tailUnknown,
    untrustedNonStarlink,
    trusted,
    wifiProvider: result.wifiProvider,
    observation: {
      // Structural false-on-error guard: an error result NEVER carries an
      // observation, even when the checker also populated hasStarlink (the
      // 1.7k-row audit class).
      has_starlink:
        result.error || tailMismatch || untrustedNonStarlink ? null : result.hasStarlink,
      wifi_provider: tailMismatch || untrustedNonStarlink ? null : result.wifiProvider,
      tail_confirmed: tailMismatch ? 0 : tailUnknown ? null : 1,
      error: tailMismatch
        ? `${UNITED_MISMATCH_ERROR_PREFIX}${resolvedTail}`
        : untrustedNonStarlink
          ? "Tail not extracted — cannot attribute non-Starlink result"
          : result.error || null,
    },
    // Same guard for the swap side: an errored scrape is not a trustworthy
    // observation for the captured tail either.
    swapCapture:
      !result.error && tailMismatch && resolvedTail && result.wifiProvider
        ? {
            tail_number: resolvedTail,
            has_starlink: result.hasStarlink,
            wifi_provider: result.wifiProvider,
            aircraft_type: result.aircraftType ?? null,
          }
        : null,
  };
}

/** classifyCheckResult with the lazy ship-map fetch + resolve log both callers need. */
export function classifyUnitedCheck(
  db: Database,
  result: StarlinkCheckResult,
  expectedTail: string,
  log: VerdictLog = ownLog
): UnitedVerdict {
  const shipMap =
    !result.tailNumber && result.shipNumber
      ? getShipToTailMap(db)
      : (new Map() as ReadonlyMap<string, string>);
  const verdict = classifyCheckResult(result, expectedTail, shipMap);
  if (verdict.resolvedTail && !result.tailNumber) {
    log.info(`Resolved ship #${result.shipNumber} → ${verdict.resolvedTail}`);
  }
  return verdict;
}

/** How the browser reports a page load that united.com turns away. */
const TURNED_AWAY = "net::ERR_HTTP2_PROTOCOL_ERROR";

/**
 * united.com turned this check away, and was refusing us already, which
 * source.quiet reports. Everything else is counted in verification.check as it
 * always was, whatever the site's state: the first refusals after an answer, a
 * page that loads and can't be read, a timeout, a fault of ours, and a refusal
 * of another shape.
 *
 * Ask before the verdict is written. Writing it adds this check to the run of
 * failures, and the one that completes the run would pass for known.
 */
export function isKnownRefusal(db: Database, verdict: UnitedVerdict): boolean {
  return (
    verdict.category === "error" &&
    !!verdict.observation.error?.includes(TURNED_AWAY) &&
    unitedRefusesUs(db)
  );
}

/**
 * Write a classified united.com observation in one transaction: log row(s),
 * swap-capture settle, and the consensus-gated starlink_planes.verified_wifi
 * update — no divergence window between the log and the settle. Returns the
 * intended tail's consensus (null when the result wasn't trusted) so
 * discovery mode can derive united_fleet status from the same settle.
 */
export function applyUnitedObservation(
  db: Database,
  verdict: UnitedVerdict,
  opts: {
    flightNumber: string | null;
    /** The checked leg, "ORIGIN-DEST". */
    route?: string | null;
    aircraftType: string | null;
    log?: VerdictLog;
    /** The leg as we hold it, for a swap to put the page's aircraft on. */
    leg?: CheckedLeg | null;
  }
): WifiConsensus | null {
  const log = opts.log ?? ownLog;

  // Source health asks one thing: did united.com give us a provider reading?
  // A page that loads without one (blocked, redesigned, not yet published) is
  // an empty answer, whichever tail it turned out to describe.
  if (verdict.category === "error") recordSourceFailure(db, "united_site", "UA", "error");
  else if (!verdict.wifiProvider) recordSourceFailure(db, "united_site", "UA", "empty");
  else recordSourceSuccess(db, "united_site", "UA");

  const consensus = db.transaction(() => {
    if (verdict.tailMismatch) {
      log.warn(
        `Aircraft mismatch: expected ${verdict.expectedTail} but flight has ${verdict.resolvedTail} — skipping verification update`
      );
    }

    logVerification(db, {
      tail_number: verdict.expectedTail,
      airline: "UA",
      source: UNITED_SOURCE,
      has_starlink: verdict.observation.has_starlink,
      wifi_provider: verdict.observation.wifi_provider,
      aircraft_type: opts.aircraftType,
      flight_number: opts.flightNumber,
      route: opts.route ?? null,
      tail_confirmed: verdict.observation.tail_confirmed,
      error: verdict.observation.error,
    });

    if (verdict.swapCapture) {
      logVerification(db, {
        tail_number: verdict.swapCapture.tail_number,
        airline: "UA",
        source: UNITED_SOURCE,
        has_starlink: verdict.swapCapture.has_starlink,
        wifi_provider: verdict.swapCapture.wifi_provider,
        aircraft_type: verdict.swapCapture.aircraft_type,
        flight_number: opts.flightNumber,
        route: opts.route ?? null,
        tail_confirmed: 1,
        error: null,
      });
      // Swap-captured tails never get a direct check soon — needsVerification
      // sees the log entry above and skips them — so settle their consensus
      // here or they'd be stuck accumulating obs forever.
      settleConsensus(db, verdict.swapCapture.tail_number, log, {
        tag: " (swap-captured)",
        clearOnAmbiguous: false,
      });
      if (opts.leg) placeSwap(db, opts.leg, verdict.swapCapture, log);
    }

    if (!verdict.trusted) {
      if (verdict.untrustedNonStarlink) {
        log.warn(
          `${verdict.expectedTail}: got "${verdict.wifiProvider}" but couldn't confirm tail number — skipping update to avoid false negative`
        );
      }
      return null;
    }

    // The log row above is already in the window, so consensus includes this
    // check. Gating the column write on the 30-day consensus means one flaky
    // scrape can't hide a plane.
    return settleConsensus(db, verdict.expectedTail, log);
  })();
  // A read of another provider takes our own fit-line listing of the jet
  // away at once; a settle on Starlink keeps it (fit-line-listing.ts).
  for (const tail of new Set([verdict.expectedTail, verdict.swapCapture?.tail_number])) {
    if (tail) reconcileFitLineListings(db, unixNow(), tail);
  }
  return consensus;
}

/**
 * The page's aircraft goes on the departure in place of the plane we held
 * there (site-swap.ts), so the answers read it from the check on, not from
 * that plane's next Flightradar24 read. It answers by our own evidence on it
 * (sql/equipped.ts), which one swap-captured reading doesn't settle, so it goes
 * on only where that evidence is empty or agrees with the page: a listed
 * Starlink plane the page read as Viasat would otherwise answer yes. Our plane
 * comes off either way, since the page says it isn't on the flight.
 */
function placeSwap(
  db: Database,
  leg: CheckedLeg,
  seen: NonNullable<UnitedVerdict["swapCapture"]>,
  log: VerdictLog
): void {
  const ours = tailStarlinkFlag(db, seen.tail_number, "UA");
  const agrees =
    ours === null || (seen.has_starlink !== null && (ours === 1) === seen.has_starlink);
  const placement = placeSiteAircraft(db, "UA", leg, seen.tail_number, UNITED_SOURCE, {
    putOn: agrees,
  });
  if (!placement || (!placement.placed && placement.takenOff.length === 0)) return;
  const off = placement.takenOff.length > 0 ? placement.takenOff.join(", ") : "no plane";
  const on = agrees
    ? `${seen.tail_number} put on the departure`
    : `${seen.tail_number} not put on it (the page read ${seen.wifi_provider}, our evidence ${ours === 1 ? "Starlink" : "not Starlink"})`;
  log.info(
    `${leg.flight_number} ${leg.departure_airport}-${leg.arrival_airport} at ${new Date(leg.departure_time * 1000).toISOString()}: ${on}, ${off} taken off`
  );
}

function settleConsensus(
  db: Database,
  tail: string,
  log: VerdictLog,
  opts: { tag?: string; clearOnAmbiguous?: boolean } = {}
): WifiConsensus {
  const { tag = "", clearOnAmbiguous = true } = opts;
  settleListings(db, undefined, tail);
  const consensus = computeWifiConsensus(db, tail, {
    sources: OBSERVED_WIFI_SOURCES,
    airline: "UA",
  });
  const status = consensusToFleetStatus(consensus.verdict);
  // Read starlink_planes, NOT united_fleet: updateVerifiedWifi writes
  // starlink_planes.verified_wifi, and the two tables both carry the column.
  const listing = db
    .query(
      "SELECT verified_wifi, verified_at FROM starlink_planes WHERE TailNumber = ? AND airline = 'UA'"
    )
    .get(tail) as { verified_wifi: string | null; verified_at: number | null } | null;
  // Before the writes below: a count it takes back also settles the roster,
  // so the re-check queued for a roster that disagrees is not queued for it.
  const firstRead = applyFirstRead(db, tail, "UA", consensus, "verifier");
  if (firstRead) announceFirstRead(firstRead);
  if (status !== null) {
    // Change-gated: a re-confirmation of the value already on file is a debug
    // fact, a transition is the event worth an info line. The un-gated version
    // re-logged every settle and was a top log-volume shape (~80/day of
    // "verified_wifi → Starlink" for tails that were already Starlink).
    const prev = listing?.verified_wifi ?? null;
    updateVerifiedWifi(db, tail, "UA", consensus.verdict);
    if (listing) {
      emitSettleTransition(
        { wifi: prev, at: listing.verified_at },
        consensus.verdict,
        consensus,
        "verifier",
        "UA"
      );
    }
    const line = `${tail}${tag}: verified_wifi → ${consensus.verdict} (${consensus.reason})`;
    if (prev === consensus.verdict) (log.debug ?? log.info)(line);
    else log.info(line);
    // Discovery is the sole united_fleet status writer; queue a re-check when
    // its row disagrees so the verifier/swap path can't leave it stale.
    if (getFleetEntryByTail(db, tail)?.starlink_status !== status) {
      bumpDiscoveryPriority(db, tail, "UA");
    }
  } else if (clearOnAmbiguous && unsettledMayClear(listing?.verified_wifi ?? null, consensus)) {
    // Ambiguous — clear to NULL so the check-flight filter
    // (IS NULL OR = 'Starlink') falls through to spreadsheet trust.
    updateVerifiedWifi(db, tail, "UA", null);
    if (listing) {
      emitSettleTransition(
        { wifi: listing.verified_wifi, at: listing.verified_at },
        null,
        consensus,
        "verifier",
        "UA"
      );
    }
    log.info(`${tail}${tag}: consensus ambiguous, verified_wifi cleared (${consensus.reason})`);
  } else if (clearOnAmbiguous) {
    (log.debug ?? log.info)(
      `${tail}${tag}: consensus unsettled on reads that can't clear it, verified_wifi stays ${listing?.verified_wifi} (${consensus.reason})`
    );
  }
  return consensus;
}

/**
 * Whether an unsettled consensus may clear the listing's verdict. A cleared
 * listing counts (sql/equipped.ts, evidence 5), so clearing a verdict of
 * another provider or of no Wi-Fi puts the tail on the count. That takes a
 * Starlink read among the reads the settle weighed. A window of united.com
 * "None" reads after a Starlink one (the regional flap, which the settle
 * drops as no evidence either way) has none, nor do reads that agree with
 * the verdict: neither may count a tail our reads settled off Starlink,
 * whatever its Starlink history. The hourly reconcile writes nothing on an
 * unsettled consensus; this
 * keeps a check's settle from doing more on the same reads. A Starlink
 * verdict clears too, which leaves the tail counted, unverified, but not on
 * reads that all agree with it: once a tail has gone unread for longer than
 * the window, its next Starlink read stands alone there, too few to settle
 * on, and clearing on it called a confirmed plane unconfirmed until the
 * second one, which then dated it as a new find.
 */
function unsettledMayClear(listingWifi: string | null, consensus: WifiConsensus): boolean {
  if (listingWifi === null) return true;
  if (listingWifi === "Starlink") return consensus.starlinkPct < 1;
  return consensus.starlinkPct > 0;
}

/**
 * A first-read count changes the home page, /fleet, the install log, the feed
 * and the tail's own page at once. A recrawl request cannot be recalled, but
 * it claims nothing: it names pages whose answer changed. So the same pages
 * are named when the count is made and again if it is taken back, and an
 * engine that came for the first sees the correction on the second
 * (pingFirstRead keeps a take-back until it is told).
 */
function announceFirstRead(event: FirstReadEvent): void {
  pingFirstRead("UA", event.tail, event.outcome);
}

/**
 * Shared checker-failure row (the checker threw — no page observation).
 * Unified format: flight_number is the UA-prefixed number when known
 * (discovery previously logged null) and aircraft_type is whatever the
 * caller knows about the plane (the verifier previously logged null).
 */
export function logUnitedCheckFailure(
  db: Database,
  tailNumber: string,
  errorMessage: string,
  opts: { flightNumber: string | null; route?: string | null; aircraftType: string | null }
): void {
  recordSourceFailure(db, "united_site", "UA", failureKindOf(errorMessage));
  logVerification(db, {
    tail_number: tailNumber,
    airline: "UA",
    source: UNITED_SOURCE,
    has_starlink: null,
    wifi_provider: null,
    aircraft_type: opts.aircraftType,
    flight_number: opts.flightNumber,
    route: opts.route ?? null,
    error: errorMessage,
  });
}
