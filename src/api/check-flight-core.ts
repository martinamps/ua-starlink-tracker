/**
 * Single check-flight verdict engine. /api/check-flight, the hub's
 * /api/check-any-flight, and MCP check_flight are thin formatters over
 * resolveFlightVerdict — the date-window math, local-date matching, row
 * classification, FR24 fallback, and prediction ladder live only here.
 *
 * Date semantics: callers pass the traveler's printed LOCAL departure date.
 * The SQL window is widened to cover every UTC instant that can carry that
 * local date (UTC-12..UTC+14), then rows are filtered by the departure
 * airport's local date; unmapped airports keep the strict UTC window.
 */

import { type AheadNote, noAhead, oldestRead, yesAhead } from "../airlines/ahead-shares";
import { type AircraftTiming, SOURCE_ASSIGNMENT_DAYS } from "../airlines/aircraft-timing";
import {
  CANONICAL_FLIGHT_PERMALINK,
  buildAirlineFlightNumberVariants,
  canonicalFlightInput,
  detectMarketingCarrier,
  ensureAirlinePrefix,
  prefixBelongsTo,
} from "../airlines/flight-number";
import { isPartnerNumber, partnerOddsNote } from "../airlines/partner-numbers";
import {
  AIRLINES,
  type AirlineConfig,
  COMMUNITY_SOURCE_UPDATED_META,
  VERIFIER_SITE,
  enabledAirlines,
  hubLookupAirlines,
  isGuideStale,
  programTypeOf,
  publicAirlines,
  verifierReadsWifi,
  wifiPhaseFamilies,
} from "../airlines/registry";
import { type YesBasis, yesBasis } from "../airlines/starlink-basis";
import { conversionOddsNote } from "../airlines/type-conversions";
import {
  type CheckFlightBody,
  type DayLeg,
  type WireDayLeg,
  cancelledClause,
  cancelledDoubt,
  cancelledKinds,
  datePassed,
  inTravelOrder,
  restOfDaySentences,
  unansweredLegs,
} from "../client/flight-answer";
import type { UnseenFlight, UnseenRoute } from "../components/check-flight/unseen";
import {
  type AssignmentLogRow,
  type HeldFlightNumbers,
  departureLocalDate,
} from "../database/assignment-log";
import type {
  DepartureSlot,
  FlightAssignmentRow,
  UnequippedAssignment,
} from "../database/database";
import { firstReadNote } from "../database/first-read";
import { type ListingCount, listingNote } from "../database/listing-note";
import { newestPerDeparture } from "../database/newest-row";
import type { Scope, ScopedReader } from "../database/reader";
import {
  type ShopExitFacts,
  shopExitEndsAt,
  shopExitFactsOf,
  shopExitNote,
} from "../database/shop-exit";
import { rowEvidence } from "../database/sql/equipped";
import { OWN_NUMBERS } from "../database/sql/sightings";
import {
  LEAVES_AGAIN_SEC,
  TRAILING_WINDOW_DAYS,
  TRAILING_WINDOW_SEC,
  unixNow,
} from "../database/sql/windows";
import {
  COUNTERS,
  DISTRIBUTIONS,
  type LookupCaller,
  type Tags,
  bucketDaysOut,
  classifyUnparsedShape,
  metrics,
  normalizeAirlineTag,
  normalizeCarrierPrefix,
  normalizeLegEffect,
  normalizeLegMatch,
  normalizeLegReason,
  normalizeScopeTag,
} from "../observability";
import { type AskedBy, askedCarrierCode, logAskedAirline } from "../observability/asked-airline";
import { daysToProject } from "../outlook/odds-ahead";
import type { Unassigned } from "../outlook/unassigned-odds";
import {
  type AircraftSighting,
  type CarrierPrediction,
  type QuotedCount,
  type StoredNoOn,
  askedLegs,
  carrierPrediction,
  carrierPredictionTelemetry,
  noModelConfidence,
  numberFamilies,
  oddsConversion,
  oddsFamilies,
  oddsOnDate,
  oddsWithoutPlane,
  offLegOn,
  partnerInPlaceOfOdds,
  type predictFlight,
  predictLeg,
  predictLegOrFlight,
  pricedOffRoute,
  soleLeg,
} from "../scripts/starlink-predictor";
import { toIata } from "../utils/airport-code";
import { airportCoords } from "../utils/airport-geo";
import { currentAirportCode } from "../utils/airport-renames";
import {
  AIRPORT_TZ,
  type DatedLeg,
  type FlightDateWindow,
  THROUGH_SPAN_SEC,
  airportLocalDate,
  airportTimezone,
  flightDateWindow,
  legsOnFlightDate,
  matchesLocalDate,
  throughLegsOnFlightDate,
} from "../utils/airport-tz";
import { inFlyingOrder, legsInFlyingOrder } from "../utils/leg-order";
import { unconfirmedNote } from "../utils/reported-reason";
import {
  type FallbackSegment,
  STORED_SIGHTING_MAX_AGE_SEC,
  lookupAnswerBehind,
  lookupDayGap,
  lookupFlightTailVerdict,
  storedSightingAsOf,
  storedSightingKey,
  storedTailSightings,
  unreadAircraft,
  withoutSegments,
} from "./flight-verdict";
import { Fr24UnavailableError } from "./flightradar24-api";
import { flownDepartureRecords } from "./flown-record";
import type { DayGap } from "./fr24-listing";
import { FR24_OUTAGE_NOTE, FR24_SHED_BARE_NOTE, FR24_SHED_NOTE } from "./lookup-notes";
import { QATAR_AIRCRAFT_TIMING } from "./qatar-status";
import {
  type QatarGrade,
  type QatarLeg,
  type QatarVerdict,
  addDaysISO,
  qatarLegsDepartingOn,
  qatarLiveLegs,
  qatarNotOnLeg,
  resolveQatarVerdict,
} from "./qatar-verdict";
import { unseenRoute } from "./unseen-route";

// flightDateWindow lives in airport-tz next to its partner matchesLocalDate;
// re-exported here so check-flight surfaces keep one import site.
export { flightDateWindow, type FlightDateWindow };

type Prediction = ReturnType<typeof predictFlight>;

// Outage caveat copy shared by the REST and MCP renderers so the two surfaces
// can't drift. FR24_OUTAGE_NOTE replaces "no assignment data / not yet
// published" claims; SWAP_DEGRADED_NOTE qualifies a firm no whose swap
// re-check couldn't run.
// Both live in lookup-notes.ts, where the flight page's script reads them too.
export { FR24_OUTAGE_NOTE, FR24_SHED_NOTE };
export const SWAP_DEGRADED_NOTE =
  "Note: aircraft-swap detection is degraded right now — the live assignment check couldn't run.";

/** The caveat for an answer given because FR24 wasn't consulted. `estimate`:
 * whether odds stand beside it. */
export function fr24DegradedNote(verdict: { fr24Shed?: boolean }, estimate = true): string {
  if (!verdict.fr24Shed) return FR24_OUTAGE_NOTE;
  return estimate ? FR24_SHED_NOTE : FR24_SHED_BARE_NOTE;
}

/**
 * One carrier-resolution decision shared by the flight-number-taking API
 * surfaces it owns — REST /api/check-flight, /api/check-any-flight,
 * /api/predict-flight and MCP check_flight / predict_flight_starlink — whose
 * entry points are renderers over this (404 Response vs tool error). The
 * SEO/permalink routing (resolveFlightCfg in app.ts) is deliberately looser
 * and NOT covered.
 *
 *  - Pinned scope (tenant host / airline MCP scope): a flight number carrying
 *    ANOTHER registered airline's marketing prefix is refused — answering it
 *    under this carrier's branding is the cross-tenant leak. Digits-only,
 *    own-prefix, and operating-carrier (OO/SKW/YX…) numbers proceed.
 *  - Unpinned (hub): detect the marketing carrier across publicly-tracked
 *    airlines; undetectable numbers (incl. digits-only and shared operating
 *    prefixes) fail closed rather than defaulting to any carrier.
 *
 * `pinned: false` tells the caller to swap readers via carrierReader.
 * `not_tracked` carries what a renderer needs (the pinned carrier, if any,
 * and the publicly-tracked list) so renderers don't re-derive policy.
 */
export type CarrierDecision =
  | { outcome: "resolved"; cfg: AirlineConfig; pinned: boolean }
  | {
      outcome: "not_tracked";
      pinnedCfg: AirlineConfig | null;
      tracked: readonly AirlineConfig[];
    };

// Registry is process-static — snapshot the airline lists once.
const ENABLED_AIRLINES: readonly AirlineConfig[] = enabledAirlines();
const PUBLIC_AIRLINES: readonly AirlineConfig[] = publicAirlines();
const HUB_LOOKUP_AIRLINES: readonly AirlineConfig[] = hubLookupAirlines();

/**
 * `pool` picks the unpinned (hub) population: "public" for surfaces that sit
 * beside the fleet model (hub REST check-flight / predict-flight), "lookup"
 * for the cross-carrier lookup surfaces that also answer hubFlightLookup
 * airlines. A pinned scope ignores it — tenant isolation is not pool-shaped.
 */
export function decideCarrier(
  pinnedCfg: AirlineConfig | null,
  flightNumber: string,
  opts: { pool?: "public" | "lookup" } = {}
): CarrierDecision {
  if (pinnedCfg) {
    const marketing = detectMarketingCarrier(flightNumber, ENABLED_AIRLINES);
    if (marketing && marketing.code !== pinnedCfg.code) {
      return { outcome: "not_tracked", pinnedCfg, tracked: PUBLIC_AIRLINES };
    }
    // An unrecognised carrier prefix is not this carrier's flight either.
    // Without this, untracked carriers (DL, AA, B6) fell through to the pinned
    // airline's model and were answered with its priors.
    if (!marketing && !prefixBelongsTo(pinnedCfg, flightNumber)) {
      return { outcome: "not_tracked", pinnedCfg, tracked: PUBLIC_AIRLINES };
    }
    return { outcome: "resolved", cfg: pinnedCfg, pinned: true };
  }
  const pool = opts.pool === "lookup" ? HUB_LOOKUP_AIRLINES : PUBLIC_AIRLINES;
  const cfg =
    detectMarketingCarrier(flightNumber, pool) ?? malformedNumberCarrier(flightNumber, pool);
  if (!cfg) return { outcome: "not_tracked", pinnedCfg: null, tracked: pool };
  return { outcome: "resolved", cfg, pinned: false };
}

/**
 * "QR" or "QR1A" names a tracked carrier with a malformed number: resolve it so
 * the shape gate answers "invalid flight number" instead of "airline not
 * tracked". Only a bare prefix or one followed by a digit counts, so QRA1 or
 * UAE123 (Emirates) stay untracked.
 */
function malformedNumberCarrier(
  flightNumber: string,
  pool: readonly AirlineConfig[]
): AirlineConfig | null {
  const fn = canonicalFlightInput(flightNumber);
  return (
    pool.find((cfg) =>
      [cfg.iata, cfg.icao].some(
        (p) => !!p && fn.startsWith(p) && (fn.length === p.length || /\d/.test(fn[p.length]))
      )
    ) ?? null
  );
}

/** Count a not_tracked lookup by the prefix asked for — every renderer of a
 * not_tracked decision calls this, so REST and MCP demand land in one series.
 * The metric's prefix is bounded; the asked-airline log line keeps every code,
 * with who asked, for the by-airline read. An input no code could be read
 * from carries its shape (classifyUnparsedShape) on both, never its text. */
export function recordUntrackedLookup(
  flightNumber: string,
  route: "check_flight" | "check_any_flight" | "predict_flight" | "mcp",
  site: string,
  by: AskedBy
): void {
  const code = askedCarrierCode(flightNumber);
  const shape = code === "unparsed" ? classifyUnparsedShape(flightNumber) : undefined;
  metrics.increment(COUNTERS.FLIGHT_LOOKUP_UNTRACKED, {
    airline: "unmapped",
    prefix: normalizeCarrierPrefix(flightNumber),
    route,
    caller: by.caller,
    ...(shape ? { reason: shape } : {}),
  });
  logAskedAirline({ kind: "flight", code, shape, route, site, by });
}

/**
 * A person's ask of a flight of an airline held only by its statement: which
 * canonical number, and what the answer said, on the asked-airline log. A
 * number is an open space, so it is a log line and never a tag. Robots,
 * assistants and askers off our pages write nothing: the read names the
 * flights people ask, which one crawler's sweep would swamp.
 */
export function recordStatementFlightAsk(
  cfg: AirlineConfig,
  normalized: string,
  outcome: VerdictTelemetry["outcome"],
  by: AskedBy
): void {
  if (!cfg.statementRule || by.asker !== "people") return;
  logAskedAirline({
    kind: "statement",
    code: cfg.iata,
    flight: normalized,
    outcome,
    route: "check_any_flight",
    site: "ALL",
    by,
  });
}

/**
 * Is this a shape a real flight number could take for `cfg`?
 *
 * Exactly `{IATA}` + 1-4 digits. An unbounded number would let callers drive
 * arbitrary FR24 lookups through the public surfaces, and a trailing-letter
 * form (UA4680A) parsed as subfleet "unknown" and returned the express/mainline
 * midpoint for a string that is not a flight number. Shared by the verdict path
 * and /api/predict-flight so the two cannot drift.
 */
export function isPlausibleFlightNumber(cfg: AirlineConfig, normalized: string): boolean {
  // Same shape the permalink router and the sitemap enumerator accept, so the
  // three surfaces cannot drift into advertising a URL no page can answer.
  return CANONICAL_FLIGHT_PERMALINK.test(normalized) && normalized.startsWith(cfg.iata);
}

/** The reader a resolved decision answers from: the pinned scope's own, or a
 * swap to the detected carrier's. Shared by the REST and MCP renderers so the
 * security-relevant swap isn't copy-pasted. */
export function carrierReader(
  decision: Extract<CarrierDecision, { outcome: "resolved" }>,
  pinnedReader: ScopedReader,
  getReader: (scope: Scope) => ScopedReader
): ScopedReader {
  return decision.pinned ? pinnedReader : getReader(decision.cfg.code);
}

/** Why a row landed in the firm-no bucket. */
export type NegativeReason = "settled" | "verified_other";
export type ScheduledNoRow = FlightAssignmentRow & { negativeReason: NegativeReason };

/** Display name for the WiFi a firm-no row actually carries. */
export function negativeWifi(row: ScheduledNoRow): string {
  return wifiLabel(row.negativeReason === "settled" ? row.settled_wifi : row.verified_wifi);
}

/**
 * Provider word for "{x} WiFi" prose. The fleet stores verified_wifi 'None'
 * for no-WiFi tails, which rendered as "None WiFi". A missing value means we
 * know it isn't Starlink but not what it is, so it stays "non-Starlink".
 */
export function wifiLabel(provider: string | null | undefined): string {
  const w = (provider ?? "").trim();
  if (!w) return "non-Starlink";
  return /^none$/i.test(w) ? "no" : w;
}

/** An earlier lookup's planes, given because the live lookup asked for now was
 * refused by our own limits (`shed`) or failed: when they were seen. */
export interface InsteadOfLookup {
  seenAt: number;
  shed: boolean;
}

/** Its additive wire key, absent on an answer the lookup itself gave. */
export function readBackField(verdict: { insteadOfLookup?: InsteadOfLookup }): {
  read_back?: { seen_at: number; lookup: "busy" | "failed" };
} {
  const r = verdict.insteadOfLookup;
  return r ? { read_back: { seen_at: r.seenAt, lookup: r.shed ? "busy" : "failed" } } : {};
}

export type FlightVerdict =
  | { kind: "invalid_date" }
  | { kind: "invalid_flight_number"; normalized: string }
  | (AnsweredVerdict & {
      leg?: LegResolution;
      /** Legs of the number listed as cancelled that date, beside the ones the
       * answer is about; set only where there are some. */
      cancelledLegs?: CancelledLeg[];
    });

/** A leg the flight feed lists as cancelled on the date asked. */
export interface CancelledLeg {
  origin: string;
  destination: string;
  departure_time: number;
  arrival_time: number | null;
  /** A lookup of the flight has it as cancelled. False where one plane's own
   * list alone does: it may have gone to a plane we don't follow. */
  confirmed: boolean;
}

/** A plane that a community sheet lists with Starlink and our checks don't
 * confirm: its own page says "Not confirmed" or "Not verified yet"
 * (getUnconfirmedListing), so an answer that names it is never a bare no. */
export interface UnconfirmedPlane {
  tail: string;
  /** Unix seconds of our newest reading of it; null without one. */
  lastReadAt: number | null;
  /** What the sheet lists and what our check read, in a sentence. */
  note: string;
}

export type AnsweredVerdict =
  | {
      kind: "scheduled";
      window: FlightDateWindow;
      normalized: string;
      verified: FlightAssignmentRow[];
      unverified: FlightAssignmentRow[];
      /** Set for an airline whose yes says what it rests on (withBasis). */
      restsOn?: YesBasis;
      /** Set on a yes that leaves out a leg of the date (legsOfPart). */
      day?: DayLeg[];
      insteadOfLookup?: InsteadOfLookup;
      /** The planes it names that their own pages call not confirmed (withUnconfirmed). */
      unconfirmed?: UnconfirmedPlane[];
    }
  | {
      kind: "scheduled_no";
      window: FlightDateWindow;
      normalized: string;
      flights: ScheduledNoRow[];
      /** Swap detection degraded — the firm no stands, but FR24 couldn't be consulted. */
      fr24Error: boolean;
      fr24Shed?: boolean;
      /** Legs the live lookup put on a tail we hold no status for: the no is
       * for `flights` alone, not for these. Never serialized. */
      unchecked?: FallbackSegment[];
      /** Set on a no that leaves out a leg of the date (legsOfPart). */
      day?: DayLeg[];
      /** The planes it names that their own pages call not confirmed (withUnconfirmed). */
      unconfirmed?: UnconfirmedPlane[];
    }
  | {
      kind: "fr24";
      window: FlightDateWindow;
      normalized: string;
      starlink: FallbackSegment[];
      /** Set for an airline whose yes says what it rests on (withBasis). */
      restsOn?: YesBasis;
      /** As fr24_no's: the legs left on these planes, by our log. Never serialized. */
      storedAsOf?: number;
      /** Set on a yes that leaves out a leg of the date (legsOfPart). */
      day?: DayLeg[];
      insteadOfLookup?: InsteadOfLookup;
      /** The planes it names that their own pages call not confirmed (withUnconfirmed). */
      unconfirmed?: UnconfirmedPlane[];
    }
  | {
      kind: "fr24_no";
      window: FlightDateWindow;
      normalized: string;
      segments: FallbackSegment[];
      /** Set when the segments are logged sightings read back, not a lookup
       * made now: when the oldest of them was seen. Never serialized. */
      storedAsOf?: number;
      /** Set on a no that leaves out a leg of the date (legsOfPart). */
      day?: DayLeg[];
      insteadOfLookup?: InsteadOfLookup;
      /** The planes it names that their own pages call not confirmed (withUnconfirmed). */
      unconfirmed?: UnconfirmedPlane[];
    }
  | {
      kind: "no_model";
      window: FlightDateWindow;
      normalized: string;
      /** Registry-driven answer for carriers without a flight-history model. */
      answer: CarrierPrediction;
      fr24Error: boolean;
      /** fr24Error came from our own request-path shed, not from FR24. */
      fr24Shed?: boolean;
    }
  | {
      kind: "prediction";
      window: FlightDateWindow;
      normalized: string;
      pred: Prediction;
      /** Set where `pred` is lower than the flight's usual odds, and why. */
      unassigned?: Unassigned;
      /** A plane is named for it that we can't place: its Wi-Fi is not known to
       * us, or its registration didn't read. That is no flight without a
       * plane, so the odds are never lowered. Never serialized. */
      planeNamed?: true;
      /** Whose planes the odds are about, on a number partners may fly too. */
      partnerNote?: string;
      fr24Error: boolean;
      fr24Shed?: boolean;
    }
  | {
      /** Every leg asked about is listed as cancelled: no aircraft, no odds. */
      kind: "cancelled";
      window: FlightDateWindow;
      normalized: string;
      legs: CancelledLeg[];
    }
  | {
      /** The live lookup lists the number on days around the date and not on
       * it: no odds, as there may be no flight for them to be about. */
      kind: "not_listed";
      window: FlightDateWindow;
      normalized: string;
      listed: DayGap;
    }
  | QatarVerdict;

/** Equipped rows merged for display, in the order they fly. */
export function scheduledFlights(
  verdict: Extract<FlightVerdict, { kind: "scheduled" }>
): FlightAssignmentRow[] {
  return inFlyingOrder([...verdict.verified, ...verdict.unverified]);
}

/** The legs a firm yes covers, one spelling for both kinds. */
export function yesLegs(verdict: Extract<FlightVerdict, { kind: "scheduled" } | { kind: "fr24" }>) {
  return verdict.kind === "scheduled"
    ? scheduledFlights(verdict).map((f) => ({
        departure_airport: f.departure_airport,
        arrival_airport: f.arrival_airport,
        departure_time: f.departure_time,
        tail_number: f.tail_number,
        aircraft_type: f.aircraft_type,
      }))
    : verdict.starlink.map((s) => ({
        departure_airport: s.origin,
        arrival_airport: s.destination,
        departure_time: s.departure_time,
        tail_number: s.tail_number,
        aircraft_type: s.aircraft_model,
      }));
}

/** Response-facing confidence label for firm-yes verdicts. "verified" is a
 * check that read the plane's Wi-Fi, so a yes by type is "type", as Qatar's is. */
export function verdictConfidence(
  verdict: Extract<FlightVerdict, { kind: "scheduled" } | { kind: "fr24" }>
): "verified" | "type" | "likely" {
  if (verdict.restsOn) return verdict.restsOn.by === "type" ? "type" : "likely";
  return allVerified(verdict) ? "verified" : "likely";
}

const allVerified = (
  verdict: Extract<FlightVerdict, { kind: "scheduled" } | { kind: "fr24" }>
): boolean =>
  verdict.kind === "scheduled"
    ? verdict.unverified.length === 0
    : verdict.starlink.every((s) => s.confidence === "verified");

export interface VerdictTelemetry {
  /** type_yes/type_no: answered from a scheduled aircraft TYPE (QR), kept
   * apart from tail-verified answers. */
  outcome:
    | "verified_yes"
    | "verified_no"
    | "type_yes"
    | "type_no"
    | "predicted"
    | "no_data"
    | "error";
  confidence: "high" | "medium" | "low" | "none";
}

/** One outcome/confidence mapping for FLIGHT_LOOKUP_RESULT so REST and MCP tags can't drift. */
export function verdictTelemetry(
  verdict: Exclude<FlightVerdict, { kind: "invalid_date" } | { kind: "invalid_flight_number" }>
): VerdictTelemetry {
  switch (verdict.kind) {
    case "scheduled":
      return {
        outcome: "verified_yes",
        confidence: allVerified(verdict) ? "high" : "medium",
      };
    case "scheduled_no":
      return { outcome: "verified_no", confidence: "high" };
    case "fr24":
      return allVerified(verdict)
        ? { outcome: "verified_yes", confidence: "high" }
        : { outcome: "predicted", confidence: "medium" };
    case "fr24_no":
      return { outcome: "verified_no", confidence: "medium" };
    case "prediction": {
      const informative = verdict.pred.n_observations > 0;
      return {
        outcome:
          verdict.fr24Error && !verdict.fr24Shed ? "error" : informative ? "predicted" : "no_data",
        confidence: informative ? verdict.pred.confidence : "none",
      };
    }
    case "no_model":
      if (verdict.fr24Error && !verdict.fr24Shed) return { outcome: "error", confidence: "none" };
      return carrierPredictionTelemetry(verdict.answer);
    case "cancelled":
    case "not_listed":
    case "qatar_no_data":
      return { outcome: "no_data", confidence: "none" };
    case "qatar":
      if (verdict.qclass === "yes") return { outcome: "type_yes", confidence: "medium" };
      if (verdict.qclass === "partly") return { outcome: "predicted", confidence: "medium" };
      if (verdict.qclass === "no") return { outcome: "type_no", confidence: "medium" };
      if (verdict.qclass === "cancelled") return { outcome: "no_data", confidence: "none" };
      return { outcome: "predicted", confidence: "low" };
    case "qatar_history":
      return {
        outcome: verdict.probability === null ? "no_data" : "predicted",
        confidence: verdict.grade,
      };
  }
}

/** The aircraft an answer names: the first equipped leg for a yes, the
 * non-Starlink leg for a no. */
export interface VerdictAssignment {
  tail: string;
  aircraft: string | null;
  /** The non-Starlink WiFi a firm no names; null on a yes. */
  wifi: string | null;
  origin: string;
  destination: string;
  departure: number;
  arrival: number;
}

/**
 * The surface-neutral answer every renderer starts from: REST check-flight,
 * hub check-any-flight, MCP check_flight and the Watch feed read hasStarlink,
 * confidence, probability and the named aircraft from here rather than
 * re-deriving them per kind. `confidence` is the REST label; a surface that
 * publishes a different vocabulary (check-any-flight's model grade) maps it.
 */
export type SummaryConfidence =
  | ReturnType<typeof verdictConfidence>
  | ReturnType<typeof noModelConfidence>
  | "predicted"
  | "no_data"
  | QatarGrade
  | "none";

export interface VerdictSummary {
  hasStarlink: boolean | null;
  /** null where the REST body carries no confidence (fr24_no). */
  confidence: SummaryConfidence | null;
  probability: number | null;
  /** Flight-history observations behind `probability`; 0 for a type share. */
  observations: number | null;
  /** The type rule answers yes for the number's block, and we have no recent
   * record of the number. Every surface says that first, and gives no odds. */
  unseen: UnseenFlight | null;
  assignment: VerdictAssignment | null;
  /** The airline's own dated count, where that count and not ours decided the
   * answer. Every surface words such an answer as the airline's, with its
   * date: never a yes or a no of our own. */
  airlineCount: QuotedCount | null;
  /** The named aircraft is counted on one Starlink read of ours and the
   * sheet's listing, and waits for the next read. Every surface says so. */
  firstRead: { tail: string; readAt: number } | null;
  /** The named aircraft is counted on the sheet's listing and our flight
   * data showing it leave an installation line (sql/equipped.ts, evidence
   * 7), until our checks catch up or the count is taken back. Every surface
   * says so. */
  shopExit: ({ tail: string } & ShopExitFacts) | null;
  /** The named aircraft is counted because the community sheet lists it, and
   * no check of ours has verified it (database/listing-rule.ts). A surface
   * says "Probably", the day of the listing, and that we haven't verified it. */
  listing: ListingCount | null;
  /** The aircraft a no names is on the sheet's list and not confirmed by us:
   * hasStarlink stays false, and every surface says "Not confirmed", and why. */
  unconfirmed: UnconfirmedPlane | null;
  /** The no is for some of the date's legs only; every surface names them and
   * says what we hold of the rest. Null on any other answer. */
  partNo: PartAnswer | null;
  /** The same for a yes. */
  partYes: PartAnswer | null;
}

/**
 * The additive wire key for `firstRead`; absent unless such a count stands.
 * `note` is the sentence every surface shows, so none words its own.
 */
export function firstReadField(
  summary: VerdictSummary,
  cfg: Pick<AirlineConfig, "verifySite">
): Record<string, unknown> {
  const f = summary.firstRead;
  return f
    ? {
        first_read: {
          tail_number: f.tail,
          read_at: f.readAt,
          note: firstReadNote(f.readAt, cfg.verifySite),
        },
      }
    : {};
}

/**
 * The additive wire key for `shopExit`; absent unless such a count stands.
 * `note` is the sentence every surface shows, so none words its own.
 */
export function shopExitField(
  summary: VerdictSummary,
  cfg: Pick<AirlineConfig, "verifySite">
): Record<string, unknown> {
  const e = summary.shopExit;
  return e
    ? {
        shop_exit: {
          tail_number: e.tail,
          station: e.station,
          to: e.to,
          flight_number: e.flight,
          departs_at: e.departsAt,
          counted_until: shopExitEndsAt(e),
          note: shopExitNote(e, cfg.verifySite),
        },
      }
    : {};
}

/**
 * The additive wire key for `listing`; absent unless the count rests on the
 * sheet's listing alone. `note` is the sentence every surface shows.
 */
export function listingField(
  summary: VerdictSummary,
  cfg: Pick<AirlineConfig, "verifySite">
): Record<string, unknown> {
  const l = summary.listing;
  return l
    ? {
        listing: {
          tail_number: l.tail,
          listed_at: l.listedAt,
          note: listingNote(l.listedAt, cfg.verifySite),
        },
      }
    : {};
}

/**
 * The additive wire key for the planes an answer names without a yes that the
 * sheet lists with Starlink and our checks don't confirm, on whichever of its
 * legs; absent where there is none. hasStarlink says what it always did: a
 * reader is not to count on Starlink there. `note` is the sentence every
 * surface shows.
 */
export function notConfirmedField(verdict: AnsweredVerdict): {
  not_confirmed?: NonNullable<CheckFlightBody["not_confirmed"]>;
} {
  const planes = "unconfirmed" in verdict ? verdict.unconfirmed : undefined;
  return planes?.length
    ? {
        not_confirmed: planes.map((p) => ({
          tail_number: p.tail,
          last_read_at: p.lastReadAt,
          note: p.note,
        })),
      }
    : {};
}

/**
 * The additive wire key for `partNo` and `partYes`: the legs the answer is for
 * and the ones it leaves out. Absent on every other answer, a yes or no for the
 * whole day included.
 */
export function partField({ partNo, partYes }: VerdictSummary): { legs?: WireDayLeg[] } {
  const part = partNo ?? partYes;
  return part ? { legs: part.legs } : {};
}

/** The sentence a summary's count rests on, for a text answer: a first-read,
 * shop-exit or listing count's own note; empty for a verified plane. */
export function countNoteSentence(
  verdict: AnsweredVerdict,
  cfg: Pick<AirlineConfig, "verifySite">
): string {
  const s = verdictSummary(verdict);
  if (s.firstRead) return firstReadNote(s.firstRead.readAt, cfg.verifySite);
  if (s.shopExit) return shopExitNote(s.shopExit, cfg.verifySite);
  return s.listing ? listingNote(s.listing.listedAt, cfg.verifySite) : "";
}

/** The additive wire key for `airlineCount`; absent where no count decided. */
export function airlineCountField(summary: VerdictSummary): Record<string, unknown> {
  const c = summary.airlineCount;
  return c
    ? {
        airline_count: {
          airline: c.airline,
          aircraft: c.aircraft,
          connected: c.connected,
          total: c.total,
          named: c.named,
          as_of: c.asOf,
        },
      }
    : {};
}

export type AssignedVerdict = Extract<
  AnsweredVerdict,
  { kind: "scheduled" } | { kind: "scheduled_no" } | { kind: "fr24" } | { kind: "fr24_no" }
>;

export function verdictAssignment(verdict: AssignedVerdict): VerdictAssignment {
  switch (verdict.kind) {
    case "scheduled":
      return rowAssignment(scheduledFlights(verdict)[0], null);
    case "scheduled_no":
      return rowAssignment(verdict.flights[0], negativeWifi(verdict.flights[0]));
    case "fr24":
      return segmentAssignment(verdict.starlink[0], null);
    case "fr24_no": {
      const s = verdict.segments.find((x) => x.hasStarlink === false) ?? verdict.segments[0];
      return segmentAssignment(s, s.verified_wifi ?? null);
    }
  }
}

/**
 * How a tail that is listed with Starlink and settled by no check is worded.
 * "Not yet verified" holds only where our check reads Wi-Fi (united.com). A
 * check that sees the aircraft and not its Wi-Fi (alaskaair.com) will never
 * settle the tail, so those answers say what the site can't show instead of
 * promising a check. The united wording is pinned by the contract goldens.
 */
export interface ListedWording {
  /** After "Starlink": "listed, not yet verified". */
  status: string;
  /** Why the airline's site can't settle it; null where our check can. */
  siteLimit: string | null;
}

/** "alaskaair.com shows which aircraft flies a flight, not its Wi-Fi": names
 * the site our check reads, or the airline's own where we check none. */
export function siteShowsAircraftNotWifi(
  cfg: Pick<AirlineConfig, "verifierBackend" | "verifySite">
): string {
  const site = cfg.verifierBackend ? VERIFIER_SITE[cfg.verifierBackend] : cfg.verifySite;
  return `${site} shows which aircraft flies a flight, not its Wi-Fi`;
}

/** Who names what a dated answer reads, and about when (aircraft-timing.ts):
 * Qatar's answers read the type its schedule publishes (resolveFlightVerdict),
 * United's check reads the Wi-Fi of the aircraft United assigns, and every
 * other airline's aircraft is the one our flight source shows. */
export function aircraftTiming(
  cfg: Pick<AirlineConfig, "code" | "verifierBackend">
): AircraftTiming {
  if (cfg.code === "QR") return QATAR_AIRCRAFT_TIMING;
  return { by: verifierReadsWifi(cfg) ? "airline" : "source", days: SOURCE_ASSIGNMENT_DAYS };
}

/** Whether a flight's answer gives odds before its aircraft is known: UA's
 * flight-history model and the subfleet penetration path do. A type-by-type
 * programme table (HA, QR) answers with the split by type, and QR's odds come
 * only for numbers seen on the routes it tracks; a statement or a community
 * guide answers per type too. */
export function oddsBeforeAircraft(
  cfg: Pick<AirlineConfig, "code" | "statementRule" | "communitySource">
): boolean {
  return !wifiPhaseFamilies(cfg.code) && !cfg.statementRule && !cfg.communitySource;
}

export function listedWording(
  cfg: Pick<AirlineConfig, "verifierBackend" | "verifySite">
): ListedWording {
  if (verifierReadsWifi(cfg)) return { status: "listed, not yet verified", siteLimit: null };
  return {
    status: "listed, not confirmed",
    // No backend: we read nothing off that site, so we say nothing about it.
    siteLimit: cfg.verifierBackend ? siteShowsAircraftNotWifi(cfg) : null,
  };
}

/** The answer names a plane our checks could verify and haven't: a surface
 * says "Probably", never "Yes". An airline whose site shows no Wi-Fi has its
 * own words (listedWording's siteLimit). */
export function saysProbably(
  cfg: Pick<AirlineConfig, "verifierBackend">,
  confidence: SummaryConfidence | null
): boolean {
  return verifierReadsWifi(cfg) && confidence === "likely";
}

/** No plane is assigned yet, and every one that can fly the number has
 * Starlink: the flight page's "Yes", which no surface gives as odds. */
export const everyPlaneHasIt = (
  s: Pick<VerdictSummary, "hasStarlink" | "confidence" | "probability" | "airlineCount" | "unseen">
): boolean =>
  s.hasStarlink === null &&
  s.confidence === "type" &&
  (s.probability ?? 0) >= 1 &&
  !s.airlineCount &&
  !s.unseen;

/** What a yes rests on, as a sentence of its own; "" where the airline's yes doesn't say. */
export const basisSentence = (basis: YesBasis | undefined): string =>
  !basis
    ? ""
    : basis.by === "type"
      ? `${capitalized(basis.every.join(" and "))} has Starlink.`
      : "On our list of Starlink aircraft, not confirmed.";

/** What a yes or no says of the date's legs, where it isn't one for all of them. */
export interface PartAnswer {
  /** The leg on the assignment's plane: "LAX → MCO". */
  leg: string;
  /** What we hold of each other leg that day, its odds included, in sentences. */
  rest: string;
  legs: WireDayLeg[];
}

const isYes = (verdict: AssignedVerdict) => verdict.kind === "scheduled" || verdict.kind === "fr24";

function partOf(verdict: AssignedVerdict): PartAnswer | null {
  if (!verdict.day) return null;
  const { origin, destination } = verdictAssignment(verdict);
  const named = { origin: toIata(origin), destination: toIata(destination) };
  const isNamed = (l: DayLeg) =>
    l.starlink === isYes(verdict) && legPairKey(l) === legPairKey(named);
  return {
    leg: `${named.origin} → ${named.destination}`,
    rest: restOfDaySentences(verdict.day.filter((l) => !isNamed(l))),
    legs: verdict.day.map((l) => ({
      origin: l.origin,
      destination: l.destination,
      scheduled: l.dated,
      departure_time: l.departure_time,
      tail_number: l.tail,
      hasStarlink: l.starlink,
      ...(l.cancelled
        ? l.confirmed
          ? { cancelled: true as const }
          : { possibly_cancelled: true as const }
        : {}),
      ...(l.left ? { left: true as const } : {}),
      ...(l.odds ?? {}),
    })),
  };
}

export function verdictSummary(verdict: AnsweredVerdict): VerdictSummary {
  const none = {
    partNo: null,
    partYes: null,
    probability: null,
    observations: null,
    unseen: null,
    assignment: null,
    airlineCount: null,
    firstRead: null,
    shopExit: null,
    listing: null,
    unconfirmed: null,
  };
  const noNames = (verdict: AssignedVerdict) => {
    const assignment = verdictAssignment(verdict);
    return {
      assignment,
      unconfirmed: verdict.unconfirmed?.find((p) => p.tail === assignment.tail) ?? null,
    };
  };
  switch (verdict.kind) {
    case "scheduled":
    case "fr24": {
      const assignment = verdictAssignment(verdict);
      const readAt =
        verdict.kind === "scheduled"
          ? scheduledFlights(verdict)[0].first_read_counted_at
          : verdict.starlink[0].first_read_at;
      const exit =
        verdict.kind === "scheduled"
          ? shopExitFactsOf(scheduledFlights(verdict)[0])
          : (verdict.starlink[0].shop_exit ?? null);
      // The listed plane may fly a later leg than the one the answer names.
      const listed = (
        verdict.kind === "scheduled"
          ? verdict.unverified
          : verdict.starlink.filter((s) => s.confidence !== "verified")
      ).find((p) => p.listed_since != null);
      return {
        ...none,
        hasStarlink: true,
        confidence: verdictConfidence(verdict),
        assignment,
        partYes: partOf(verdict),
        firstRead: readAt ? { tail: assignment.tail, readAt } : null,
        shopExit: exit && !readAt ? { tail: assignment.tail, ...exit } : null,
        listing:
          listed && !readAt && !exit
            ? { tail: listed.tail_number, listedAt: listed.listed_since || null }
            : null,
      };
    }
    case "scheduled_no":
      return {
        ...none,
        hasStarlink: false,
        confidence: "verified",
        ...noNames(verdict),
        partNo: partOf(verdict),
      };
    case "fr24_no":
      return {
        ...none,
        hasStarlink: false,
        confidence: null,
        ...noNames(verdict),
        partNo: partOf(verdict),
      };
    case "no_model": {
      const { answer } = verdict;
      const pen = answer.kind === "penetration" ? answer.pen.pct : null;
      const basis =
        answer.kind === "penetration" || answer.kind === "no_model" ? answer.aircraft : undefined;
      return {
        ...none,
        airlineCount: basis?.count ?? null,
        hasStarlink: null,
        confidence: noModelConfidence(verdict.answer),
        probability: pen,
        observations: pen === null ? null : 0,
        unseen: (answer.kind === "penetration" && answer.unseen) || null,
      };
    }
    case "prediction":
      return {
        ...none,
        hasStarlink: null,
        confidence: "predicted",
        probability: verdict.pred.probability,
        observations: verdict.pred.n_observations,
      };
    case "qatar":
      return {
        ...none,
        hasStarlink: verdict.hasStarlink,
        confidence: "type",
        ...(verdict.probability !== undefined
          ? { probability: verdict.probability, observations: 0 }
          : {}),
      };
    case "cancelled":
    case "not_listed":
    case "qatar_no_data":
      return { ...none, hasStarlink: null, confidence: "no_data" };
    case "qatar_history":
      return {
        ...none,
        hasStarlink: null,
        confidence: verdict.probability !== null ? verdict.grade : "none",
        probability: verdict.probability,
      };
  }
}

/**
 * The verdict for one departure slot whose aircraft our own rows already name,
 * or null when they hold no settled answer for it. The undated flight page
 * leads with this; it classifies the slot's row exactly as the dated lookup
 * does, and answers only where the slot's own equipped test agrees, so the
 * page's opening, its departures list and the lookup cannot contradict.
 */
export function slotVerdict(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  slot: DepartureSlot,
  now: number = unixNow()
): AssignedVerdict | null {
  // Qatar answers per aircraft type; its rows never name a tail.
  if (cfg.code === "QR") return null;
  const date = airportLocalDate(slot.departure_airport, slot.departure_time);
  const window = date ? flightDateWindow(date, now) : null;
  if (!window) return null;
  const normalized = ensureAirlinePrefix(cfg, flightNumber);
  // Newest first, so a swap's stale row can't answer for the slot's current tail.
  const row = reader
    .getFlightAssignments(
      buildAirlineFlightNumberVariants(cfg, normalized),
      slot.departure_time,
      slot.departure_time + 1
    )
    .find((r) => r.departure_airport === slot.departure_airport);
  if (!row || row.tail_number !== slot.tail_number) return null;
  const verdict = rowVerdict(row, window, normalized);
  if ((verdict.kind === "scheduled") !== (slot.equipped === 1)) return null;
  return withBasis(cfg, reader, withUnconfirmed(cfg, reader, verdict, now));
}

/**
 * The same for a Starlink plane that a lookup named after our last read of its
 * schedule (getListedSightings): no slot holds the departure yet, and the
 * dated page's first paint answers yes from this row. Null for any other row.
 */
export function sightingVerdict(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  row: FlightAssignmentRow,
  now: number = unixNow()
): AssignedVerdict | null {
  const date = airportLocalDate(row.departure_airport, row.departure_time);
  const window = date ? flightDateWindow(date, now) : null;
  if (!window) return null;
  const verdict = rowVerdict(row, window, ensureAirlinePrefix(cfg, flightNumber));
  return verdict.kind === "scheduled" ? withBasis(cfg, reader, verdict) : null;
}

function rowVerdict(
  row: FlightAssignmentRow,
  window: FlightDateWindow,
  normalized: string
): AssignedVerdict {
  const c = classifyRow(row);
  if (c === "settled" || c === "verified_other") {
    return {
      kind: "scheduled_no",
      window,
      normalized,
      flights: [{ ...row, negativeReason: c }],
      fr24Error: false,
    };
  }
  return {
    kind: "scheduled",
    window,
    normalized,
    verified: c === "verified" ? [row] : [],
    unverified: c === "verified" ? [] : [row],
  };
}

/** A slot answered by its aircraft's type: no list of ours names the plane. */
export type SlotTypeVerdict = Extract<AnsweredVerdict, { kind: "no_model" }> & {
  answer: Extract<CarrierPrediction, { kind: "penetration" }>;
};

/**
 * The verdict for one departure slot flown by a plane the airline's roster
 * lap polls and no list of ours names (an Alaska 737 or 787 off the Starlink
 * list): the share its type gets from the airline's own count, as the dated
 * lookup answers with that one aircraft scheduled. Null for any other slot,
 * so a listed plane's own answer (slotVerdict) is the only one it gets, and
 * null where the counts price no share for the aircraft: an untyped plane, a
 * type with no line, a line the chart marks complete.
 */
export function slotTypeVerdict(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  slot: DepartureSlot,
  now: number = unixNow()
): SlotTypeVerdict | null {
  if (!cfg.rosterPollLap || !reader.isRosterLapTail(slot.tail_number)) return null;
  const date = airportLocalDate(slot.departure_airport, slot.departure_time);
  const window = date ? flightDateWindow(date, now) : null;
  if (!window) return null;
  const normalized = ensureAirlinePrefix(cfg, flightNumber);
  const aircraftType =
    reader.assignedTails.getFleetEntryByTail(slot.tail_number)?.aircraft_type ?? null;
  const answer = carrierPrediction(cfg, reader, normalized, {
    nowMs: now * 1000,
    scheduled: [{ tail: slot.tail_number, aircraftType, equipped: false }],
  });
  if (
    answer.kind !== "penetration" ||
    answer.aircraft?.basis !== "scheduled" ||
    answer.aircraft.tail !== slot.tail_number ||
    !answer.aircraft.counted
  ) {
    return null;
  }
  return { kind: "no_model", window, normalized, answer, fr24Error: false };
}

function rowAssignment(f: FlightAssignmentRow, wifi: string | null): VerdictAssignment {
  return {
    tail: f.tail_number,
    aircraft: f.aircraft_type ?? null,
    wifi,
    origin: f.departure_airport,
    destination: f.arrival_airport,
    departure: f.departure_time,
    arrival: f.arrival_time,
  };
}

function segmentAssignment(s: FallbackSegment, wifi: string | null): VerdictAssignment {
  return {
    tail: s.tail_number,
    aircraft: s.aircraft_model,
    wifi,
    origin: s.origin,
    destination: s.destination,
    departure: s.departure_time,
    arrival: s.arrival_time,
  };
}

/**
 * FLIGHT_LOOKUP_RESULT, the single product-truth metric: how often a caller
 * actually got an answer. Shared by REST and MCP so the cross-channel view
 * can't drift. `result` mirrors `outcome`: monitors group by result, older
 * series by outcome.
 */
export function recordFlightLookup(
  endpoint: "api_check" | "api_predict" | "mcp",
  outcome: VerdictTelemetry["outcome"],
  confidence: VerdictTelemetry["confidence"],
  scope: string,
  daysOut?: number
): void {
  metrics.increment(COUNTERS.FLIGHT_LOOKUP_RESULT, {
    endpoint,
    outcome,
    result: outcome,
    confidence,
    airline: normalizeScopeTag(scope),
    ...(daysOut !== undefined && { days_out: bucketDaysOut(daysOut) }),
  });
}

/** What prediction was actually served — a flood of 2% fleet-prior cold starts
 * is invisible in success-rate metrics but is a real product problem. */
export function recordPrediction(
  pred: { probability: number; confidence: "high" | "medium" | "low"; method: string },
  scope: string
): void {
  metrics.distribution(DISTRIBUTIONS.PREDICTION_PROBABILITY, pred.probability, {
    confidence: pred.confidence,
    method: pred.method.startsWith("fleet_prior") ? "fleet_prior" : "flight_history",
    airline: normalizeScopeTag(scope),
  });
}

export interface ResolveDeps {
  now?: number;
  /** The booking's aircraft type, for carriers whose answer is per programme
   * type (community-source), used only when no tail is known, and for an
   * airline whose own statement names one type, where it is all there is. */
  aircraftType?: string | null;
  /** Override the FR24 reverse lookup; pass null to disable it (hub check-any-flight). */
  lookupTail?: typeof lookupFlightTailVerdict | null;
  /** With lookupTail null: read back what an earlier lookup logged for the
   * date (storedTailSightings), so a page's first paint can name an aircraft
   * the schedule does not hold. The hub's answers leave it off. Beside a
   * lookupTail that itself reads the log (the calendar feed's), it names the
   * listed planes the first paint names, and that lookup answers the rest. */
  storedSightings?: boolean;
  /** With lookupTail null: a date the schedule holds no row for answers with
   * the no an earlier lookup logged (storedTailSightings), as the dated page
   * and the calendar feed do, where every leg logged is on a checked
   * non-Starlink plane; a date that is over still answers from the flown
   * record. The hub's answers set it. */
  storedNo?: boolean;
  /** With lookupTail unset: in place of the live lookup, read back what the
   * last one logged, a listed plane's yes and the no, as the hub's answers do
   * (storedNo). The answer an airline's site would give if its lookup found
   * what the last one logged, for an ask that makes no lookup of its own. A
   * date that is over answers from the flown record, as everywhere. A
   * community carrier, which never reads the log, answers from its schedule. */
  loggedLookup?: boolean;
  /** The date's logged rows, where the asker reads only some of them: a
   * calendar entry's leg on a day its number leaves that airport twice. */
  dayLog?: readonly AssignmentLogRow[];
  predict?: typeof predictFlight;
  /** The traveller's own leg. Absent = every leg of the number (the unscoped answer). */
  leg?: LegQuery;
  /** A leg was asked for but can't be used: answer unscoped and say why. */
  unscoped?: UnscopedLeg;
  /** Who is asking; tags a shed live lookup. Absent = other. */
  caller?: LookupCaller;
  /** Asked for one leg's odds alone (legOdds): an answer that falls back to
   * the whole number then lists no other legs, or the two would ask in turn. */
  oddsOnly?: boolean;
}

/**
 * How a dated flight page answers as it opens, with no live lookup made. The
 * day-ahead record (src/scripts/answer-record.ts) asks the same way, so what
 * it keeps is what a visitor was shown.
 */
export const DATED_PAGE_READS = { lookupTail: null, storedSightings: true } satisfies ResolveDeps;

const lookedUpLegs = (segments: readonly FallbackSegment[]) =>
  segments.map((s) => ({ aircraft_type: s.aircraft_model, departure_time: s.departure_time }));

/** The schedule rows an answer rests on; none for a lookup's. */
const scheduleRows = (verdict: FlightVerdict) =>
  verdict.kind === "scheduled"
    ? scheduledFlights(verdict)
    : verdict.kind === "scheduled_no"
      ? verdict.flights
      : [];

/** Additive wire key, unix seconds: when we read the schedule an answer rests
 * on, present only where that is too long ago for an answer as of now. */
export function scheduleReadField(
  verdict: FlightVerdict,
  nowSec: number
): { schedule_read_at?: number } {
  const at = oldestRead(scheduleRows(verdict), nowSec);
  return at ? { schedule_read_at: at } : {};
}

/** How far to trust a yes or a no given hours ahead, by the shares of the
 * airline measured; for any airline, that the schedule was read long ago, or
 * that its planes were last seen at `seenAt`, where the answer says that too. */
export function aheadOf(
  cfg: AirlineConfig,
  verdict: Extract<
    FlightVerdict,
    { kind: "scheduled" } | { kind: "scheduled_no" } | { kind: "fr24" } | { kind: "fr24_no" }
  >,
  nowSec: number,
  seenAt?: number
): AheadNote | null {
  switch (verdict.kind) {
    case "scheduled":
      return yesAhead(cfg.code, scheduledFlights(verdict), nowSec, seenAt);
    case "fr24":
      return yesAhead(cfg.code, lookedUpLegs(verdict.starlink), nowSec, seenAt);
    case "scheduled_no":
      return noAhead(cfg.code, verdict.flights, nowSec, seenAt);
    case "fr24_no":
      return noAhead(
        cfg.code,
        lookedUpLegs(verdict.segments.filter((s) => s.hasStarlink === false)),
        nowSec,
        seenAt
      );
  }
}

/**
 * When the planes an answer names were last seen by a lookup, for an answer
 * read from the lookup log; null for any other. A schedule row that the log
 * stands in for carries id 0 and the time of the sighting (listedLogRowSql).
 */
export function readBackSeenAt(verdict: FlightVerdict): number | null {
  if (verdict.kind === "fr24" || verdict.kind === "fr24_no") return verdict.storedAsOf ?? null;
  if (verdict.kind !== "scheduled") return null;
  const flights = scheduledFlights(verdict);
  return flights.some((f) => f.id !== 0) ? null : Math.min(...flights.map((f) => f.last_updated));
}

/**
 * A live lookup that was refused or failed says nothing of the flight, so the
 * answer is then the one the flight's page opens with (DATED_PAGE_READS),
 * where that names a plane an earlier lookup saw. Without this the extension
 * and an assistant were given odds beside a page that named the plane.
 */
export async function resolveFlightVerdict(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  date: string,
  asked: ResolveDeps = {}
): Promise<FlightVerdict> {
  const now = asked.now ?? unixNow();
  const verdict = withBasis(
    cfg,
    reader,
    withUnconfirmed(
      cfg,
      reader,
      await verdictUnlessCancelled(cfg, reader, flightNumber, date, { ...asked, now }),
      now
    )
  );
  const lookupFailed =
    asked.lookupTail !== null && !asked.loggedLookup && "fr24Error" in verdict && verdict.fr24Error;
  if (lookupFailed) {
    const opened = await resolveFlightVerdict(cfg, reader, flightNumber, date, {
      ...asked,
      now,
      ...DATED_PAGE_READS,
    });
    const seenAt = readBackSeenAt(opened);
    if (seenAt !== null) {
      const shed = "fr24Shed" in verdict && !!verdict.fr24Shed;
      return { ...opened, insteadOfLookup: { seenAt, shed } } as FlightVerdict;
    }
  }
  // The schedule holds another leg of the number and the live lookup had
  // nothing on this one. The whole number's answer lists the plane an earlier
  // lookup stored for it (assignmentRowsOn), so the leg's own answer does too.
  if (
    !lookupFailed &&
    asked.lookupTail !== null &&
    "leg" in verdict &&
    verdict.leg?.match === "unmatched" &&
    verdict.leg.answered === null
  ) {
    const stored = await resolveFlightVerdict(cfg, reader, flightNumber, date, {
      ...asked,
      now,
      lookupTail: null,
    });
    if (stored.kind === "scheduled" && stored.leg?.match === "exact") return stored;
  }
  // For every caller at once, a prediction is lowered where no Starlink plane
  // is down to fly it that date, whether a live lookup ran, failed or was not
  // made: one that names no plane has found no Starlink plane either. Of eleven
  // such flights whose plane we know (22-26 Dec 2026) three had Starlink; the
  // lowered odds expected two, the usual ones five.
  if (verdict.kind !== "prediction" || asked.predict || verdict.planeNamed) return verdict;
  const ask = verdict.leg?.match === "unscoped" ? undefined : asked.leg;
  const legs = askedLegs(reader, verdict.normalized, ask?.origin, ask?.destination, now, date);
  return {
    ...verdict,
    ...oddsWithoutPlane(reader, verdict.pred, verdict.normalized, legs, date, now),
  };
}

/**
 * usualVerdict, with the date's cancelled legs taken out of it. A leg asked
 * for, or a number whose every leg we know of that date is cancelled, answers
 * so; a number that still flies another leg answers for that one and names
 * the cancelled ones beside it (cancelledLegs).
 */
async function verdictUnlessCancelled(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  date: string,
  asked: ResolveDeps & { now: number }
): Promise<FlightVerdict> {
  // The lookup's own answer names the legs that have no aircraft yet, which
  // the verdict drops.
  let answered: ReturnType<typeof lookupAnswerBehind>;
  let gap: DayGap | undefined;
  const lookup = asked.lookupTail ?? lookupFlightTailVerdict;
  const deps: ResolveDeps =
    asked.lookupTail === null || asked.loggedLookup
      ? asked
      : {
          ...asked,
          lookupTail: async (...args) => {
            const segments = await lookup(...args);
            answered = lookupAnswerBehind(segments);
            gap = lookupDayGap(segments);
            // A cancellation that stands is newer than this answer, which may be an hour old.
            const off = new Set(cancelledLegsOn(cfg, reader, args[1], date).map((l) => l.origin));
            const isOff = (s: FallbackSegment) =>
              off.has(normalizeAirportCode(s.origin) ?? "") &&
              airportLocalDate(s.origin, s.departure_time) === date;
            return segments?.some(isOff) ? withoutSegments(segments, isOff) : segments;
          },
        };
  let verdict = await usualVerdict(cfg, reader, flightNumber, date, deps);
  // Qatar's own schedule says which of its flights are cancelled.
  if (!("window" in verdict) || cfg.code === "QR") return verdict;
  const legs = cancelledLegsOn(cfg, reader, verdict.normalized, date);
  if (legs.length === 0) {
    const odds = verdict.kind === "prediction" || verdict.kind === "no_model";
    // Only where the answer would be odds. A plane once seen on the day, by
    // whichever read, outweighs a list without it.
    if (
      !gap ||
      !odds ||
      !cfg.flightHistoryModel ||
      // A partner's flight sold under our number may be listed only on some days.
      Number(verdict.normalized.replace(/\D/g, "")) > (OWN_NUMBERS[cfg.code]?.last ?? 0) ||
      heldThatDay(cfg, reader, verdict.normalized, date, asked.now)
    ) {
      return verdict;
    }
    const { window, normalized, leg } = verdict;
    return { kind: "not_listed", window, normalized, listed: gap, ...(leg ? { leg } : {}) };
  }
  const isCancelled = (origin: string | null) => legs.some((l) => l.origin === origin);
  // The rows were read before the lookup that took the plane off them.
  if (verdictOrigins(verdict).some(isCancelled)) {
    verdict = await usualVerdict(cfg, reader, flightNumber, date, deps);
    if (!("window" in verdict)) return verdict;
  }
  const { window, normalized, leg } = verdict;
  if (asked.leg && leg && leg.match !== "unscoped") {
    // Asked for the whole trip, it answers for one leg: the others may be off.
    if (leg.answered) return answersOtherLeg(leg) ? { ...verdict, cancelledLegs: legs } : verdict;
    const sel = selectLeg(
      legs,
      (l) => l.origin,
      (l) => l.destination,
      asked.leg
    );
    if (sel.match === null) return verdict;
    if (sel.match === "ambiguous") {
      const unscoped = unscopedResolution(ambiguousLeg(asked.leg));
      return { kind: "cancelled", window, normalized, legs, leg: unscoped };
    }
    const { origin, destination } = sel.items[0];
    return {
      kind: "cancelled",
      window,
      normalized,
      legs: sel.items,
      leg: { ...leg, match: sel.match, answered: { origin, destination } },
    };
  }
  const flying =
    verdictOrigins(verdict).length > 0 ||
    (window.daysOut < 0 &&
      withoutCancelledLegs(
        reader.getFlownAssignmentHistory(buildAirlineFlightNumberVariants(cfg, normalized), date),
        legs
      ).length > 0) ||
    flightDayLegs(cfg, reader, normalized, date, asked.now).some((l) => !l.cancelled) ||
    (answered ?? []).some(
      (a) =>
        !a.cancelled &&
        matchesLocalDate(date, a.origin, a.departure_time, window.start, window.end) &&
        !isCancelled(normalizeAirportCode(a.origin))
    );
  if (flying) return { ...verdict, cancelledLegs: legs };
  return { kind: "cancelled", window, normalized, legs, ...(leg ? { leg } : {}) };
}

/** Does anything of ours say the number flies that date: a leg on a schedule
 * or in a lookup's log, or one that a lookup returned with no plane we know. */
function heldThatDay(
  cfg: AirlineConfig,
  reader: ScopedReader,
  normalized: string,
  date: string,
  now?: number
): boolean {
  return (
    flightDayLegs(cfg, reader, normalized, date, now).length > 0 ||
    reader.wasDepartureReturned(buildAirlineFlightNumberVariants(cfg, normalized), date)
  );
}

/** The airports a verdict names an aircraft at. */
function verdictOrigins(verdict: AnsweredVerdict): Array<string | null> {
  switch (verdict.kind) {
    case "scheduled":
      return scheduledFlights(verdict).map(rowDeparture);
    case "scheduled_no":
      return [...verdict.flights.map(rowDeparture), ...(verdict.unchecked ?? []).map(segDeparture)];
    case "fr24":
      return verdict.starlink.map(segDeparture);
    case "fr24_no":
      return verdict.segments.map(segDeparture);
    default:
      return [];
  }
}

/** The number's legs listed as cancelled on that date, first to leave first. */
export function cancelledLegsOn(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  date: string
): CancelledLeg[] {
  const variants = buildAirlineFlightNumberVariants(cfg, ensureAirlinePrefix(cfg, flightNumber));
  const legs = new Map<string, CancelledLeg>();
  for (const c of reader.getCancelledDepartures(variants, date)) {
    const origin = normalizeAirportCode(c.departure_airport);
    const destination = normalizeAirportCode(c.arrival_airport);
    if (!origin || !destination || legs.has(origin)) continue;
    const { departure_time, arrival_time } = c;
    const confirmed = c.confirmed === 1;
    legs.set(origin, { origin, destination, departure_time, arrival_time, confirmed });
  }
  return [...legs.values()];
}

/** The log's rows but those of a cancelled leg: the planes on it flew nobody. */
export function withoutCancelledLegs<T extends { departure_airport: string }>(
  rows: readonly T[],
  legs: readonly CancelledLeg[]
): readonly T[] {
  if (legs.length === 0) return rows;
  return rows.filter(
    (r) => !legs.some((l) => l.origin === normalizeAirportCode(r.departure_airport))
  );
}

/**
 * What the log holds of a number's day, to read back where no lookup is made.
 * A plane taken off a leg because the leg was cancelled says nothing of the
 * number's other legs; one taken off for any other reason leaves its leg open.
 */
function loggedDay(
  cfg: AirlineConfig,
  reader: ScopedReader,
  normalized: string,
  date: string,
  dayLog?: readonly AssignmentLogRow[]
): readonly AssignmentLogRow[] {
  const rows =
    dayLog ?? reader.getAssignmentHistory(buildAirlineFlightNumberVariants(cfg, normalized), date);
  if (!rows.some((r) => r.withdrawn_at)) return rows;
  const flying = new Set(
    withoutCancelledLegs(rows, cancelledLegsOn(cfg, reader, normalized, date))
  );
  return rows.filter((r) => !r.withdrawn_at || flying.has(r));
}

/**
 * For a leg given by both its airports, that our log holds: the day without
 * the number's other departure from the same airport, hours before or after to
 * somewhere else. The stored answer names one plane for each airport, the
 * newest seen, and it answered for the first of the two with the plane of the
 * second. Null where the number leaves that airport once.
 */
function ownDeparture(
  cfg: AirlineConfig,
  reader: ScopedReader,
  normalized: string,
  date: string,
  { origin, destination }: LegQuery,
  dayLog?: readonly AssignmentLogRow[]
) {
  if (!origin || !destination) return null;
  type Departure = Pick<
    AssignmentLogRow,
    "departure_airport" | "arrival_airport" | "departure_time"
  >;
  const log = loggedDay(cfg, reader, normalized, date, dayLog);
  const from = (r: Departure) => normalizeAirportCode(r.departure_airport) === origin;
  const to = (r: Departure) => normalizeAirportCode(r.arrival_airport);
  const times = log
    .filter((r) => from(r) && to(r) === destination && !r.withdrawn_at)
    .flatMap((r) => r.departure_time ?? []);
  if (times.length === 0) return null;
  const keeps = (r: Departure): boolean => {
    const at = r.departure_time;
    if (!from(r) || to(r) === null || to(r) === destination || at === null) return true;
    return times.some((t) => Math.abs(t - at) < LEAVES_AGAIN_SEC);
  };
  return { dayLog: log.filter(keeps), keeps };
}

/**
 * What a cancelled answer says, on every surface: which legs, and whom to ask.
 * "UA3519 EWR → IND on 2026-12-24 is listed as cancelled. Check with United."
 * One that only may be says why. Past once the date is over where each leg
 * leaves from, as on the flight's page.
 */
export function cancelledText(
  verdict: Pick<Extract<AnsweredVerdict, { kind: "cancelled" }>, "normalized" | "legs">,
  date: string,
  past = verdict.legs.every((l) => (airportLocalDate(l.origin, unixNow()) ?? date) > date)
): string {
  const [first = [], ...rest] = cancelledKinds(verdict.legs);
  const said = [
    `${verdict.normalized} ${legList(first)} on ${date} ${cancelledClause(first, past)}`,
    ...rest.map((kind) => `${legList(kind)} ${cancelledClause(kind, past)}`),
  ];
  return [
    `${said.join(" and ")}.`,
    cancelledDoubt(verdict.legs, past),
    checkWith(verdict.normalized),
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * What an answer says of a number that isn't listed on the date: what we read,
 * and that it may not fly, since a list can lack a flight that does.
 */
export function notListedText(
  verdict: Pick<Extract<AnsweredVerdict, { kind: "not_listed" }>, "normalized" | "listed">,
  date: string
): string {
  const { previous, next } = verdict.listed;
  return `We find no ${verdict.normalized} on ${date}. The schedule we read has it on ${previous} and next on ${next}, so ${date} may be a day it doesn't fly. We could be missing it: check the date and number with ${carrierName(verdict.normalized)}.`;
}

/** The sentence an answer adds for the legs of its number that are cancelled,
 * or "" where it carries none. */
export function cancelledLegsNote(verdict: {
  normalized: string;
  cancelledLegs?: readonly CancelledLeg[];
}): string {
  const legs = verdict.cancelledLegs ?? [];
  if (legs.length === 0) return "";
  const said = cancelledKinds(legs).map(
    (kind) => `its ${legList(kind)} leg${kind.length > 1 ? "s" : ""} ${cancelledClause(kind)}`
  );
  return `${capitalized(said.join(" and "))}. ${checkWith(verdict.normalized)}`;
}

const carrierName = (normalized: string) =>
  detectMarketingCarrier(normalized)?.shortName ?? "the airline";

const checkWith = (normalized: string) => `Check with ${carrierName(normalized)}.`;

function legList(legs: readonly CancelledLeg[]): string {
  const names = legs.map((l) => `${l.origin} → ${l.destination}`);
  const last = names.pop();
  return names.length > 0 ? `${names.join(", ")} and ${last}` : `${last}`;
}

/** The verdict for a flight on a date, a prediction with its usual odds. */
async function usualVerdict(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  date: string,
  sent: ResolveDeps = {}
): Promise<FlightVerdict> {
  let asked = sent;
  const now = asked.now ?? unixNow();
  const window = flightDateWindow(date, now);
  if (!window) return { kind: "invalid_date" };

  const normalized = ensureAirlinePrefix(cfg, flightNumber);
  if (!isPlausibleFlightNumber(cfg, normalized)) {
    return { kind: "invalid_flight_number", normalized };
  }

  if (cfg.code === "QR") return resolveQatarLeg(reader, normalized, date, window, now, asked);
  if (cfg.statementRule) return statementVerdict(cfg, reader, normalized, date, window, now, asked);

  const own = sent.leg && ownDeparture(cfg, reader, normalized, date, sent.leg, sent.dayLog);
  if (own) asked = { ...sent, dayLog: own.dayLog };
  const held = assignmentRowsOn(cfg, reader, normalized, date, window, asked, now);
  const { wholeRows, journey } = held;
  const rows = own ? held.rows.filter(own.keeps) : held.rows;
  const unequipped = own ? held.unequipped.filter(own.keeps) : held.unequipped;
  // Community carriers hold their unequipped tails in the schedule already.
  let deps = asked;
  // Another leg's rows say nothing of the one asked for.
  const unanswered = asked.leg
    ? selectLeg(rows, rowDeparture, rowArrival, asked.leg).items.length === 0
    : rows.length === 0;
  const flownDay =
    unanswered && !asked.storedSightings && !cfg.communitySource
      ? flownSegments(cfg, reader, normalized, date, window, now)
      : null;
  const readsLog =
    asked.lookupTail === null ? asked.storedSightings || asked.storedNo : asked.loggedLookup;
  if (flownDay) {
    deps = { ...asked, lookupTail: async () => flownDay };
  } else if (readsLog && !cfg.communitySource) {
    const scheduled = new Set(
      rows.map((r) => storedSightingKey(r.departure_airport, r.tail_number))
    );
    const variants = buildAirlineFlightNumberVariants(cfg, normalized);
    deps = {
      ...asked,
      lookupTail: async (scope, _fn, day, start, end, at) => {
        const seen = storedTailSightings(scope, variants, day, start, end, scheduled, at, () =>
          loggedDay(cfg, scope, normalized, day, asked.dayLog)
        );
        // The page words a leg on a tail we hold no status for itself; an
        // answer without that wording reads the log only where it settles
        // every leg. A yes there is a leg that a read showed leave on its plane.
        if (asked.storedSightings || seen?.every((s) => s.hasStarlink !== null)) return seen;
        return null;
      },
    };
  } else if (readsLog) {
    deps = { ...asked, lookupTail: null };
  }

  const leg = deps.leg;
  if (!leg) {
    const { verdict } = await verdictFromRows(
      cfg,
      reader,
      normalized,
      date,
      window,
      wholeRows,
      unequipped,
      deps,
      now
    );
    const dated = await withLegsOfPart(
      cfg,
      reader,
      date,
      onItsDate(reader, verdict, null, now),
      deps,
      now
    );
    return deps.unscoped
      ? ({ ...dated, leg: unscopedResolution(deps.unscoped) } as FlightVerdict)
      : dated;
  }

  // A leg that matches more than one (origin, destination) pair would mix
  // legs under a scoped label; the honest answer is the unscoped one. One
  // FR24 fetch serves both the scoped attempt and that fallback.
  const shared: ResolveDeps = { ...deps, lookupTail: onceLookup(deps.lookupTail) };
  const unscopedAnswer = async (): Promise<FlightVerdict> => {
    const { verdict } = await verdictFromRows(
      cfg,
      reader,
      normalized,
      date,
      window,
      wholeRows,
      unequipped,
      shared,
      now
    );
    const dated = onItsDate(reader, verdict, null, now);
    return {
      ...(await withLegsOfPart(cfg, reader, date, dated, shared, now)),
      leg: unscopedResolution(ambiguousLeg(leg)),
    } as FlightVerdict;
  };
  // A leg asked for is the one departing on that local date at its origin, the
  // date a ticket prints for it. A through flight's leg past midnight still
  // tells a whole-journey ask apart from its first hop, but never answers one:
  // the same pair departing that local date may be the earlier night's, on
  // another plane, and not stored at all.
  const ownDay = (r: { departure_airport: string; departure_time: number }) =>
    matchesLocalDate(date, r.departure_airport, r.departure_time, window.start, window.end);
  const onOwnDay = <T extends { departure_airport: string; departure_time: number }>(
    s: LegSelection<T>
  ): LegSelection<T> => {
    if (s.match !== "exact" && s.match !== "origin") return s;
    const items = s.items.filter(ownDay);
    return items.length > 0 ? { items, match: s.match } : { items: [], match: null };
  };
  const sel = onOwnDay(selectLeg(rows, rowDeparture, rowArrival, leg));
  // Community carriers also hold rows for unequipped tails; they scope the same way.
  const unequippedSel = onOwnDay(selectLeg(unequipped, rowDeparture, rowArrival, leg));
  const journeySel = selectLeg(
    journey,
    (r) => normalizeAirportCode(r.departure_airport),
    (r) => normalizeAirportCode(r.arrival_airport),
    leg
  );
  if (
    sel.match === "ambiguous" ||
    unequippedSel.match === "ambiguous" ||
    journeySel.match === "ambiguous"
  ) {
    return unscopedAnswer();
  }
  const scoped = await verdictFromRows(
    cfg,
    reader,
    normalized,
    date,
    window,
    sel.items,
    unequippedSel.items,
    shared,
    now,
    leg
  );
  if (scoped.segmentMatch === "ambiguous") return unscopedAnswer();
  const answeredSel: LegSelection<{ departure_airport: string; arrival_airport: string }> =
    sel.items.length > 0 ? sel : unequippedSel;
  const resolution = legResolution(
    leg,
    rows.length + unequipped.length,
    answeredSel,
    otherLegsOf(rows, sel.items, rowDeparture, rowArrival, (r) => ({
      departure_time: r.departure_time,
      tail_number: r.tail_number,
      hasStarlink: rowOutcome(r) === "yes",
    })),
    unscopedRowsOutcome(rows, scoped.segments),
    scoped.answeredSegment
  );
  if (scoped.segmentMatch === "exact" || scoped.segmentMatch === "origin") {
    resolution.segmentMatch = scoped.segmentMatch;
  }
  const liveSeg = answeredSel.items.length === 0 ? scoped.answeredSegment : undefined;
  if (liveSeg) {
    resolution.liveAnswered = {
      origin: segDeparture(liveSeg) ?? liveSeg.origin,
      destination: segArrival(liveSeg),
      departure_time: liveSeg.departure_time,
      tail_number: liveSeg.tail_number,
      hasStarlink: liveSeg.hasStarlink,
    };
  }
  const liveLegs = scoped.segments ? fr24OtherLegs(scoped.segments, resolution) : [];
  if (liveLegs.length > 0) resolution.liveLegs = liveLegs;

  let verdict = scoped.verdict;
  // One leg answers from that leg's own draws, so a through flight's other
  // legs can't lend it their aircraft (UA1922: 757 SFO-ORD, A321neo ORD-IAD):
  // the pair asked, or the one leg an asked end is on (soleLeg). The scoped
  // prediction is already that figure (predictLegOrFlight); this says a leg
  // priced it. A stubbed predictor pins the per-number path in tests.
  const pricedLeg =
    verdict.kind === "prediction" && !deps.predict
      ? soleLeg(reader, normalized, leg.origin, leg.destination, now, date)
      : null;
  const legPred = pricedLeg
    ? predictLeg(reader, normalized, pricedLeg.origin, pricedLeg.destination, now)
    : null;
  if (pricedLeg && legPred) resolution.pricedLeg = pricedLeg;
  const gone =
    verdict.kind === "prediction" && !deps.predict && !legPred
      ? unseenRoute(cfg, reader, normalized, leg, date, now)
      : null;
  if (gone) resolution.unseenRoute = gone;
  else if (
    !legPred &&
    verdict.kind === "prediction" &&
    !deps.predict &&
    verdict.pred.n_observations > 0 &&
    pricedOffRoute(reader, normalized, leg.origin, leg.destination, now)
  ) {
    resolution.offRoute = true;
  }
  // Otherwise the history model is per flight number, so on a through flight
  // whose legs change aircraft it says nothing firm about one leg we couldn't find.
  if (
    !legPred &&
    verdict.kind === "prediction" &&
    (resolution.match === "no_data" || resolution.match === "unmatched") &&
    isThroughFlightLeg(reader, normalized, leg, now) &&
    changesAircraftEnRoute(reader, normalized, now)
  ) {
    resolution.multiRoute = true;
    verdict = { ...verdict, pred: { ...verdict.pred, confidence: "low" } };
  }
  verdict = onItsDate(reader, verdict, deps.predict ? "flight" : leg, now, leg);
  return { ...verdict, leg: resolution } as FlightVerdict;
}

/**
 * An unscoped yes or no with every leg of its date, where it isn't one for all
 * of them. A number can fly two legs in a day on two planes. `hasStarlink` is
 * true once we hold one of them on a Starlink plane, and false once we hold
 * one on a plane without: said of the number alone, either reached the
 * traveller on the other leg, whose plane is another or unknown. An answer
 * that covers the day, one leg or several, comes back as it was.
 */
async function withLegsOfPart(
  cfg: AirlineConfig,
  reader: ScopedReader,
  date: string,
  verdict: FlightVerdict,
  deps: ResolveDeps,
  now: number
): Promise<FlightVerdict> {
  if (deps.oddsOnly) return verdict;
  if (
    verdict.kind !== "scheduled" &&
    verdict.kind !== "fr24" &&
    verdict.kind !== "scheduled_no" &&
    verdict.kind !== "fr24_no"
  ) {
    return verdict;
  }
  const day = legsOfPart(cfg, reader, date, verdict, now);
  if (!day) return verdict;
  const priced: DayLeg[] = [];
  for (const l of day) {
    const odds =
      l.tail || l.cancelled || l.left
        ? null
        : await legOdds(cfg, reader, date, verdict.normalized, l, deps, now);
    priced.push(odds ? { ...l, odds } : l);
  }
  return { ...verdict, day: priced };
}

/** `tail` as an answer names it where its own page gives neither a yes nor a no
 * (reader.getUnconfirmedListing); else null. */
export function unconfirmedPlane(
  cfg: Pick<AirlineConfig, "verifySite">,
  reader: ScopedReader,
  tail: string,
  now: number
): UnconfirmedPlane | null {
  const r = reader.getUnconfirmedListing(tail, now);
  return r && { tail, lastReadAt: r.last_read_at, note: unconfirmedNote(r, cfg.verifySite) };
}

/** A firm answer with the planes it names that are not confirmed, on its own
 * legs and on the day's others. Every other answer as it came. */
function withUnconfirmed<V extends FlightVerdict>(
  cfg: AirlineConfig,
  reader: ScopedReader,
  verdict: V,
  now: number
): V {
  if (
    verdict.kind !== "scheduled" &&
    verdict.kind !== "scheduled_no" &&
    verdict.kind !== "fr24" &&
    verdict.kind !== "fr24_no"
  ) {
    return verdict;
  }
  const tails = [...legsHeldBy(verdict), ...(verdict.day ?? [])].flatMap((l) =>
    l.tail && l.starlink !== true ? [l.tail] : []
  );
  const unconfirmed = [...new Set(tails)].flatMap(
    (tail) => unconfirmedPlane(cfg, reader, tail, now) ?? []
  );
  return unconfirmed.length > 0 ? { ...verdict, unconfirmed } : verdict;
}

/** A yes with what it rests on, for an airline whose yes says it. */
function withBasis<V extends FlightVerdict>(
  cfg: AirlineConfig,
  reader: ScopedReader,
  verdict: V
): V {
  if (verdict.kind !== "scheduled" && verdict.kind !== "fr24") return verdict;
  const types =
    verdict.kind === "scheduled"
      ? scheduledFlights(verdict).map((f) => f.aircraft_type)
      : verdict.starlink.map((s) => s.aircraft_model);
  const basis = yesBasis(cfg, types, reader.getUnfinishedTypes());
  return basis ? { ...verdict, restsOn: basis } : verdict;
}

/** The legs a firm verdict holds a plane for, each with that plane's answer. */
function legsHeldBy(verdict: AssignedVerdict) {
  const seen = (s: FallbackSegment) => ({ ...s, tail: s.tail_number, starlink: s.hasStarlink });
  const row = (f: FlightAssignmentRow) => ({
    origin: f.departure_airport,
    destination: f.arrival_airport,
    departure_time: f.departure_time,
    tail: f.tail_number,
    starlink: verdict.kind === "scheduled",
  });
  switch (verdict.kind) {
    case "scheduled":
      return scheduledFlights(verdict).map(row);
    case "scheduled_no":
      return [...verdict.flights.map(row), ...(verdict.unchecked ?? []).map(seen)];
    case "fr24":
      return verdict.starlink.map(seen);
    case "fr24_no":
      return verdict.segments.map(seen);
  }
}

function legsOfPart(
  cfg: AirlineConfig,
  reader: ScopedReader,
  date: string,
  verdict: AssignedVerdict,
  now: number
): DayLeg[] | null {
  const held: DayLeg[] = [];
  // One pair is one leg, whatever number of planes stand on it. After a swap
  // our schedule and a lookup can name two; the answer's own is kept, or that
  // leg would be told as the day's other one.
  const answersFirst = legsHeldBy(verdict).sort(
    (a, b) => Number(b.starlink === isYes(verdict)) - Number(a.starlink === isYes(verdict))
  );
  for (const f of answersFirst) {
    const leg: DayLeg = {
      origin: toIata(f.origin),
      destination: toIata(f.destination),
      departure_time: f.departure_time,
      tail: f.tail,
      starlink: f.starlink,
      dated: true,
    };
    if (!held.some((h) => legPairKey(h) === legPairKey(leg))) held.push(leg);
  }
  if (held.some((l) => !l.origin || !l.destination)) return null;
  const covered = held.map((l) => ({
    departure_airport: l.origin,
    arrival_airport: l.destination,
  }));
  const beside = dayLegsBeside(cfg, reader, verdict.normalized, date, covered, true, now).map(
    // A plane read too long ago to name is left out: the leg has odds instead.
    ({ lastRead, ...l }) => l
  );
  for (const l of held) {
    const plane = l.starlink !== true && l.tail && unconfirmedPlane(cfg, reader, l.tail, now);
    if (plane) l.unconfirmed = plane.note;
  }
  const day = [...held, ...beside];
  // One word for the whole day: a no beside a plane not confirmed is two.
  const alike = day.every(
    (l) => l.starlink === isYes(verdict) && !l.unconfirmed === !day[0].unconfirmed
  );
  return alike ? null : inTravelOrder(day);
}

/** Whether a local date has ended at the airport a leg leaves. */
function dateOver(origin: string, date: string, now: number): boolean {
  const today = airportLocalDate(origin, now);
  return !!today && date < today;
}

/** The odds a leg's own page gives for the date while its plane is unknown;
 * null where that page gives a count, a rule or a date already over. */
async function legOdds(
  cfg: AirlineConfig,
  reader: ScopedReader,
  date: string,
  normalized: string,
  leg: DayLeg,
  deps: ResolveDeps,
  now: number
): Promise<DayLeg["odds"] | null> {
  const own = await ownPageOdds(cfg, reader, date, normalized, leg, now, deps.predict);
  if (!own || own.probability <= 0 || own.probability >= 1) return null;
  return { probability: own.probability, n_observations: own.n_observations };
}

/** legOdds, with the leg's usual odds (`usual`) where the page's are lowered
 * because no Starlink plane is down to fly it that date. */
export async function ownPageOdds(
  cfg: AirlineConfig,
  reader: ScopedReader,
  date: string,
  normalized: string,
  leg: { origin: string; destination: string },
  now: number,
  predict?: ResolveDeps["predict"]
): Promise<{ probability: number; n_observations: number; usual?: number } | null> {
  if (dateOver(leg.origin, date, now)) return null;
  const own = await resolveFlightVerdict(cfg, reader, normalized, date, {
    lookupTail: null,
    storedSightings: true,
    predict,
    leg: { origin: leg.origin, destination: leg.destination },
    now,
    oddsOnly: true,
  });
  if (own.kind !== "prediction" && own.kind !== "no_model") return null;
  if (own.leg?.match === "unscoped") return null;
  const { probability, observations, airlineCount } = verdictSummary(own);
  if (airlineCount || probability === null) return null;
  return {
    probability,
    n_observations: observations ?? 0,
    ...(own.kind === "prediction" && own.unassigned ? { usual: own.unassigned.usual } : {}),
  };
}

const askedDay = (window: FlightDateWindow): string =>
  new Date(window.mid * 1000).toISOString().slice(0, 10);

/**
 * A prediction for a date past tomorrow, with the installs expected by then
 * (oddsOnDate). `pricedOn` names the ask the figure came from: the leg asked,
 * or null unscoped, whose predictLegOrFlight figure it is; "flight" for the
 * number's own model. Every other verdict, and a flight today or tomorrow, is
 * returned as it came.
 */
function onItsDate(
  reader: ScopedReader,
  verdict: AnsweredVerdict,
  pricedOn: LegQuery | "flight" | null,
  now: number,
  /** The leg asked, where `pricedOn` is "flight". */
  asked?: LegQuery
): AnsweredVerdict {
  if (verdict.kind !== "prediction") return verdict;
  const rebuilt = conversionVerdict(reader, verdict, pricedOn, now, asked);
  if (rebuilt) return rebuilt;
  // The date is near enough to look up, our own list holds no Starlink plane
  // for the flight, and the lookup that would have named its plane was refused
  // or failed. The odds count neither, so the page's figure stands and its
  // grade does not: our extension shows no badge on a low grade. Lowered last,
  // since a copy of the figure is projected as another (projectedOdds).
  const graded = (v: typeof verdict): typeof verdict =>
    v.fr24Error ? { ...v, pred: { ...v.pred, confidence: "low" } } : v;
  if (daysToProject(verdict.window.daysOut) === 0) return graded(verdict);
  const families =
    pricedOn === "flight"
      ? numberFamilies(reader, verdict.normalized, now)
      : oddsFamilies(
          reader,
          verdict.normalized,
          pricedOn?.origin,
          pricedOn?.destination,
          now,
          undefined,
          askedDay(verdict.window)
        );
  const pred = oddsOnDate(reader, verdict.pred, families, verdict.window.daysOut, now);
  return graded(pred === verdict.pred ? verdict : { ...verdict, pred });
}

/**
 * A prediction whose odds rest mostly on a type the airline is rebuilding as
 * a Starlink type, on a route it named for the new one (type-conversions.ts):
 * no figure, and the reason in its place. The old type's share would price
 * the new type's flights as a no.
 */
function conversionVerdict(
  reader: ScopedReader,
  verdict: Extract<AnsweredVerdict, { kind: "prediction" }>,
  pricedOn: LegQuery | "flight" | null,
  now: number,
  asked?: LegQuery
): AnsweredVerdict | null {
  const leg = pricedOn === "flight" ? asked : pricedOn;
  const day = askedDay(verdict.window);
  const conv = oddsConversion(
    reader,
    verdict.normalized,
    leg?.origin,
    leg?.destination,
    day,
    now,
    pricedOn === "flight" ? numberFamilies(reader, verdict.normalized, now) : undefined
  );
  if (!conv) return null;
  const airline =
    (AIRLINES as Record<string, AirlineConfig | undefined>)[reader.scope]?.shortName ??
    reader.scope;
  return {
    kind: "no_model",
    window: verdict.window,
    normalized: verdict.normalized,
    answer: { kind: "no_model", reason: conversionOddsNote(conv, airline) },
    fr24Error: verdict.fr24Error,
    ...(verdict.fr24Shed ? { fr24Shed: true } : {}),
  };
}

/** Is the date over at every airport these departures left from (datePassed)? */
const dateOverAtAll = (
  departures: readonly { dep: string }[],
  date: string,
  { daysOut }: FlightDateWindow,
  now: number
): boolean =>
  departures.every(({ dep }) =>
    datePassed({ date, daysOut, nowSec: now, originZone: airportTimezone(dep) ?? null })
  );

/**
 * A date that is over, on the planes that the flown record names, as the
 * flight's page tells them: the no beside assignmentRowsOn's flown yes, under
 * the same tests of when the plane and its flag were read. After the log's
 * week that yes is answered here too. Null where the record settles no leg.
 */
function flownSegments(
  cfg: AirlineConfig,
  reader: ScopedReader,
  normalized: string,
  date: string,
  window: FlightDateWindow,
  now: number
): FallbackSegment[] | null {
  if (window.daysOut > 0) return null;
  const departures = flownDepartureRecords(
    withoutCancelledLegs(
      reader.getFlownAssignmentHistory(buildAirlineFlightNumberVariants(cfg, normalized), date),
      cancelledLegsOn(cfg, reader, normalized, date)
    ),
    now
  );
  if (departures.length === 0 || !dateOverAtAll(departures, date, window, now)) return null;
  // While the log holds the date, a yes is assignmentRowsOn's to give, or to refuse.
  const inLog =
    reader.getAssignmentHistory(buildAirlineFlightNumberVariants(cfg, normalized), date).length > 0;
  const segments: FallbackSegment[] = [];
  for (const { record, near, left, flagAsOfFlight } of departures) {
    const { tail_number, departure_airport, arrival_airport, departure_time, arrival_time } =
      record;
    if (!arrival_airport || departure_time === null || arrival_time === null) return null;
    const flag = near && left && flagAsOfFlight ? record.starlink : null;
    const starlink = flag === null || (flag === 1 && inLog) ? null : flag === 1;
    segments.push({
      tail_number,
      aircraft_model: reader.assignedTails.getFleetEntryByTail(tail_number)?.aircraft_type ?? null,
      origin: departure_airport,
      destination: arrival_airport,
      departure_time,
      arrival_time,
      hasStarlink: starlink,
      confidence:
        starlink === null
          ? "unknown"
          : !starlink
            ? "negative"
            : record.starlink_unverified
              ? "spreadsheet"
              : "verified",
    });
  }
  return segments.some((s) => s.hasStarlink !== null) ? segments : null;
}

/**
 * The schedule rows a date's answer is read from: the newest row of each
 * departure on the airport's local date, for a community-source carrier its
 * unequipped rows beside them, and, where no live lookup is made, the planes
 * earlier lookups named on the legs the schedule doesn't hold.
 */
function assignmentRowsOn(
  cfg: AirlineConfig,
  reader: ScopedReader,
  normalized: string,
  date: string,
  window: FlightDateWindow,
  deps: Pick<ResolveDeps, "lookupTail" | "storedSightings" | "loggedLookup" | "dayLog">,
  now: number
): {
  rows: FlightAssignmentRow[];
  /** `rows` for an answer about the whole number, every leg of it. */
  wholeRows: FlightAssignmentRow[];
  unequipped: UnequippedAssignment[];
  /** Every leg a through flight flies on the date, both nights' where two are held. */
  journey: DatedLeg[];
} {
  const variants = buildAirlineFlightNumberVariants(cfg, normalized);
  const fetchEnd = window.queryEnd + THROUGH_SPAN_SEC;

  // The newest row of each departure, so a swap answers from the new tail;
  // then keep only the rows that fly on the queried date (legsOnFlightDate:
  // its local date at the departure airport, or a through flight's later legs
  // past local midnight).
  // Every carrier's unequipped rows can claim a pair for its own local date
  // (the earlier night of a daily through flight); only a community carrier's
  // are read for the answer.
  const unequippedHeld = reader.getUnequippedAssignments(variants, window.queryStart, fetchEnd);
  const unequippedAll = cfg.communitySource ? unequippedHeld : [];
  const scheduledAll = newestPerDeparture(
    reader.getFlightAssignments(variants, window.queryStart, fetchEnd)
  );
  // An answer made with no live lookup (the hub, a page's first paint) reads
  // what an earlier lookup stored: a listed tail it named after our last read
  // of that tail's schedule is on the flight as far as we know.
  // An ask for odds (loggedLookup) isn't told of a plane as on its way once the
  // date is over everywhere.
  const readsBack =
    deps.lookupTail === null ||
    deps.storedSightings ||
    (deps.loggedLookup && window.queryEnd > now);
  const sightings = () => reader.getListedSightings(variants, window.queryStart, fetchEnd);
  const onDateWith = (sighted: readonly FlightAssignmentRow[]) =>
    legsOnFlightDate<DatedLeg>(
      date,
      [...scheduledAll, ...unequippedAll, ...sighted],
      window.start,
      window.end,
      unequippedHeld
    );
  const sightedAll = readsBack ? sightings() : [];
  const onDate = onDateWith(sightedAll);
  const unequipped = unequippedAll.filter((u) => onDate.has(u));
  // Both nights' legs, for telling a whole-journey ask from its first hop.
  const throughOn = throughLegsOnFlightDate<DatedLeg>(
    date,
    [...scheduledAll, ...unequippedAll, ...sightedAll],
    window.start,
    window.end
  );
  // Only an airline that polls non-★ tails can hold a newer non-★ row that
  // supersedes a ★ row for the same departure (a swap): a community carrier,
  // and a roster lap's unlisted planes (rosterPollLap), the departures list's
  // newest row per departure (getDepartureSlots) on both.
  const supersededAt = new Map<number, number>();
  for (const u of cfg.communitySource ? unequipped : cfg.rosterPollLap ? unequippedHeld : []) {
    supersededAt.set(
      u.departure_time,
      Math.max(u.last_updated, supersededAt.get(u.departure_time) ?? 0)
    );
  }
  const scheduled = scheduledAll
    .filter((r) => onDate.has(r))
    .filter((r) => r.last_updated >= (supersededAt.get(r.departure_time) ?? 0));
  // Leg by leg: a number can fly one leg on a plane whose schedule we follow
  // and the next on one only a lookup has named. Where the schedule holds a
  // plane leaving the airport that day, its row answers for the leg.
  const heldFrom = new Set(scheduled.map((r) => toIata(r.departure_airport)));
  const notHeld = (r: FlightAssignmentRow) => !heldFrom.has(toIata(r.departure_airport));
  // Beside a schedule that still holds another leg, a leg due out by now has
  // most likely left, or waits for a plane our look-up came too early to name.
  // Only one made since names it, and not once a read showed the leg gone.
  const logOf = (day: string) =>
    (day === date && deps.dayLog) || reader.getAssignmentHistory(variants, day);
  const gone = (r: FlightAssignmentRow) =>
    logOf(departureLocalDate(r.departure_airport, r.departure_time)).some(
      (h) => h.departed_at && toIata(h.departure_airport) === toIata(r.departure_airport)
    );
  const toFly = (r: FlightAssignmentRow) =>
    scheduled.length === 0 ||
    r.departure_time > now ||
    (r.last_updated >= r.departure_time && !gone(r));
  const sighted = sightedAll.filter((r) => notHeld(r) && toFly(r));
  const seen = sighted.filter((r) => onDate.has(r));
  // A leg that has left drops out of the schedule at its plane's next read,
  // and its own log row is never newer than that read, so the test above
  // can't pass for it. It is read from the flown record instead, and only
  // where the dated page would itself say the flight "had" Starlink:
  //  - the date is over at every airport the number left from that day
  //    (datePassed, the page's own gate). On the day itself nothing we store
  //    tells a flight that flew from one still at the gate: every time held
  //    is the scheduled one, and a delayed flight's plane can still be swapped;
  //  - the aircraft last seen on the departure was seen close to it (near)
  //    with a flag read on the flight's day, and was never withdrawn;
  //  - a read showed the flight gone, or a day has passed since it was due in
  //    (left): one still at the gate after midnight can change planes;
  //  - and, stricter than the page, the plane's schedule still held the
  //    flight when its departure time passed (getFlaggedLogRows), so a plane
  //    our own read saw leave the flight is never told as having flown it.
  // A leg still to fly keeps the sightings' test, which is what tells a fresh
  // lookup from a swap's leftover.
  // A page's first paint (storedSightings) is left as it was: where a host
  // tells flown flights, the page does it in a card of its own (flownOn).
  const flown = () => {
    const seenFrom = new Set(seen.map((r) => toIata(r.departure_airport)));
    const departures = flownDepartureRecords(reader.getAssignmentHistory(variants, date), now);
    if (!dateOverAtAll(departures, date, window, now)) return [];
    const records = departures.filter(
      ({ dep, record, near, left, flagAsOfFlight }) =>
        near && left && flagAsOfFlight && record.starlink === 1 && !seenFrom.has(dep)
    );
    if (records.length === 0) return [];
    const flagged = reader.getFlaggedLogRows(variants, date);
    return records.flatMap(({ record }) => {
      const row = flagged.find(
        (r) =>
          r.logAirline === record.airline &&
          r.flight_number === record.flight_number &&
          r.tail_number === record.tail_number &&
          r.departure_airport === record.departure_airport &&
          r.departure_time === record.departure_time
      );
      if (!row) return [];
      const { logAirline: _, ...asScheduled } = row;
      // Today's listing must still read yes: the flag says what the plane had
      // then, and a body built from this row prints the listing as it is now.
      return rowOutcome(asScheduled) === "yes" ? [asScheduled] : [];
    });
  };
  const nothingHeld = scheduled.length === 0 && readsBack;
  // Where a live lookup may be made this spares it: it has nothing newer to say.
  const left =
    scheduled.length === 0 && !deps.storedSightings
      ? flown().sort((a, b) => a.departure_time - b.departure_time)
      : [];
  const rows = [...scheduled, ...seen, ...left];
  const journey =
    nothingHeld || left.length > 0
      ? rows
      : [...scheduledAll, ...unequippedAll, ...sighted].filter((r) => throughOn.has(r));
  // Where a live lookup may be made, a schedule's yes for the whole number
  // spares it, so nothing newer than the log will name the other legs' planes.
  let wholeRows = rows;
  if (!readsBack && left.length === 0 && rows.some((r) => rowOutcome(r) === "yes")) {
    const all = sightings();
    const on = onDateWith(all);
    wholeRows = [...rows, ...all.filter((r) => on.has(r) && notHeld(r) && toFly(r))];
  }
  return { rows, wholeRows, unequipped, journey };
}

interface StoredDay {
  /** The reader its rows were read with, for what the log adds. */
  reader: ScopedReader;
  window: FlightDateWindow;
  normalized: string;
  rows: FlightAssignmentRow[];
}

/**
 * The schedule rows a date's answer opens with when no lookup is made, or null
 * for a carrier answered by rule or community list, a date out of range, or a
 * number that can't be one: what storedNoOn and plannerStoredNo both read.
 * `readerFor` gives the reader for a number's day, or null where the day holds
 * no row of it.
 */
function storedDayRows(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  date: string,
  now: number,
  readerFor?: (
    date: string,
    window: FlightDateWindow,
    variants: readonly string[]
  ) => ScopedReader | null
): StoredDay | null {
  if (cfg.code === "QR" || cfg.statementRule || cfg.communitySource) return null;
  const window = flightDateWindow(date, now);
  if (!window) return null;
  const normalized = ensureAirlinePrefix(cfg, flightNumber);
  if (!isPlausibleFlightNumber(cfg, normalized)) return null;
  const variants = buildAirlineFlightNumberVariants(cfg, normalized);
  const from = readerFor ? readerFor(date, window, variants) : reader;
  if (!from) return null;
  const { rows } = assignmentRowsOn(
    cfg,
    from,
    normalized,
    date,
    window,
    { lookupTail: null, storedSightings: true },
    now
  );
  return { reader: from, window, normalized, rows };
}

/**
 * The no an earlier lookup stored for the date, with no lookup made and no
 * odds worked out: what resolveFlightVerdict answers with `lookupTail: null,
 * storedSightings: true` wherever that answer is the log's own (fr24_no with
 * storedAsOf), and null everywhere else. The undated flight page reads it to
 * open with the aircraft the dated page would name, so it follows that read
 * step for step: the schedule answers first, a community carrier never reads
 * the log, and storedTailSightings keeps its all-or-nothing rule. Beside a leg
 * that left with Starlink, where the dated page leads with that yes, it holds
 * the date's other legs: both readers ask leg by leg.
 *
 * `leg` is the one a page was opened for. Its no is read too on a day when the
 * schedule holds only the number's other legs, as the route page lists it and
 * the dated page answers it. A page for the whole number opens on those.
 */
export function storedNoOn(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  date: string,
  now: number = unixNow(),
  leg?: LegQuery
): Extract<FlightVerdict, { kind: "fr24_no" }> | null {
  const day = storedDayRows(cfg, reader, flightNumber, date, now);
  if (!day || (day.rows.length > 0 && !leg)) return null;
  const no = storedNoOfDay(cfg, date, day, now, day.rows.length > 0 ? legFilter(leg) : undefined);
  return no && withUnconfirmed(cfg, reader, no, now);
}

/**
 * What earlier lookups logged on a day's legs, and when: all of them where the
 * schedule holds none, else those that leave from an airport it has no row of.
 */
function storedOffSchedule(
  cfg: AirlineConfig,
  date: string,
  { reader, window, normalized, rows }: StoredDay,
  now: number
): { segments: FallbackSegment[]; asOf: number } | null {
  const heldFrom = new Set(rows.map((r) => toIata(r.departure_airport)));
  const read = () => loggedDay(cfg, reader, normalized, date);
  const beside = rows.length > 0 ? read() : null;
  // Most numbers have no other leg.
  if (beside?.every((r) => heldFrom.has(toIata(r.departure_airport)))) return null;
  const seen = storedTailSightings(
    reader,
    buildAirlineFlightNumberVariants(cfg, normalized),
    date,
    window.start,
    window.end,
    new Set(rows.map((r) => storedSightingKey(r.departure_airport, r.tail_number))),
    now,
    () => beside ?? read()
  );
  const asOf = storedSightingAsOf(seen);
  if (!seen || !asOf) return null;
  return { segments: seen.filter((s) => !heldFrom.has(toIata(s.origin))), asOf };
}

/** storedNoOn's no for a day whose schedule rows are read, before the planes that
 * their own pages call not confirmed are looked up. */
function storedNoOfDay(
  cfg: AirlineConfig,
  date: string,
  day: StoredDay,
  now: number,
  onLeg: ReturnType<typeof legFilter> = () => true
) {
  const { window, normalized } = day;
  const seen = storedOffSchedule(cfg, date, day, now);
  const segments =
    seen?.segments.filter((s) => s.hasStarlink !== true && onLeg(s.origin, s.destination)) ?? [];
  if (!seen || !segments.some((s) => s.hasStarlink === false)) return null;
  return { kind: "fr24_no" as const, window, normalized, segments, storedAsOf: seen.asOf };
}

const holds = (numbers: ReadonlySet<string>, variants: readonly string[]) =>
  variants.some((v) => numbers.has(v));

/**
 * `reader` for the flights of one date: no read is made of rows that `held`
 * shows to be none, or of other days alone.
 */
function readerOfDay(
  reader: ScopedReader,
  date: string,
  window: FlightDateWindow,
  held: HeldFlightNumbers
): ScopedReader {
  const end = window.queryEnd + THROUGH_SPAN_SEC;
  const inWindow =
    <T>(
      numbers: ReadonlySet<string>,
      read: (variants: string[], from: number, to: number) => T[]
    ): typeof read =>
    (variants, from, to) =>
      from >= window.queryStart &&
      to <= end &&
      !(holds(held.onDate, variants) && holds(numbers, variants))
        ? []
        : read(variants, from, to);
  return {
    ...reader,
    getFlightAssignments: inWindow(held.scheduled, reader.getFlightAssignments),
    getUnequippedAssignments: inWindow(held.scheduled, reader.getUnequippedAssignments),
    getListedSightings: inWindow(held.sighted, reader.getListedSightings),
    getAssignmentHistory: (variants, day) =>
      day === date && !holds(held.logged, variants)
        ? []
        : reader.getAssignmentHistory(variants, day),
  };
}

/**
 * The planes a dated flight check names on the number that day with no lookup
 * made, each with whether it has Starlink, for the route planner
 * (PlanOptions.storedNo). The schedule's rows answer first, a listed tail
 * read as verified without Starlink (rowOutcome) as a no; for a leg with none,
 * the no an earlier lookup stored. A plane whose Wi-Fi was never verified is never a
 * no here, so a dated plan calls a plane "no Starlink" only where this check
 * does.
 */
export function plannerStoredNo(cfg: AirlineConfig, reader: ScopedReader): StoredNoOn {
  // A plan asks about every leg it weighs, and most numbers hold no row that
  // day: one read of the day's numbers spares each of those its own reads. Plans
  // for the same day weigh many of the same legs, so they share the answers.
  interface PlannedDay {
    held?: HeldFlightNumbers;
    reader?: ScopedReader;
    answers: Map<string, ReturnType<StoredNoOn>>;
  }
  const days = new Map<string, PlannedDay>();
  const plannedDay = (date: string): PlannedDay => {
    let day = days.get(date);
    if (!day) {
      day = reader.untilWrite(`plannedDay:${cfg.code}:${date}`, () => ({ answers: new Map() }));
      days.set(date, day);
    }
    return day;
  };
  // Null where no spelling holds a row of the date: the answer is the null that
  // an empty day gives.
  const readerFor = (date: string, window: FlightDateWindow, variants: readonly string[]) => {
    const day = plannedDay(date);
    day.held ??= reader.getHeldFlightNumbers(
      date,
      window.queryStart,
      window.queryEnd + THROUGH_SPAN_SEC
    );
    if (!holds(day.held.onDate, variants) && !holds(day.held.logged, variants)) return null;
    day.reader ??= readerOfDay(reader, date, window, day.held);
    return day.reader;
  };
  const read: StoredNoOn = (flightNumber, date, nowSec) => {
    const day = storedDayRows(cfg, reader, flightNumber, date, nowSec, readerFor);
    if (!day) return null;
    if (day.rows.length === 0) {
      const no = storedNoOfDay(cfg, date, day, nowSec);
      return no?.segments.map((s) => ({ ...s, aircraft_type: s.aircraft_model })) ?? null;
    }
    // Beside a leg the schedule holds, the date's other legs answer from the
    // log, as the check scoped to one of them does. Most numbers have no other.
    const seen = storedOffSchedule(cfg, date, day, nowSec);
    return [
      ...day.rows.map((r) => ({
        tail_number: r.tail_number,
        aircraft_type: r.aircraft_type,
        departure_time: r.departure_time,
        origin: r.departure_airport,
        destination: r.arrival_airport,
        hasStarlink: rowOutcome(r) === "yes",
      })),
      ...(seen?.segments ?? []).map((s) => ({ ...s, aircraft_type: s.aircraft_model })),
    ];
  };
  return (flightNumber, date, nowSec) => {
    const { answers } = plannedDay(date);
    let answer = answers.get(flightNumber);
    if (answer === undefined) {
      answer = read(flightNumber, date, nowSec);
      answers.set(flightNumber, answer);
    }
    return answer;
  };
}

/**
 * Every leg our own tables hold under the number for that date, from its
 * schedule rows and logged lookups, for a page that answers the whole number:
 * a yes names only its Starlink legs, and a traveller on another leg must not
 * read it as theirs. No lookup is made. Empty for carriers answered by rule,
 * not by tail.
 */
export function flightDayLegs(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  date: string,
  now = unixNow()
): DayLeg[] {
  const window = flightDateWindow(date, now);
  if (!window || cfg.code === "QR" || cfg.statementRule) return [];
  const normalized = ensureAirlinePrefix(cfg, flightNumber);
  const variants = buildAirlineFlightNumberVariants(cfg, normalized);
  const legs = new Map<string, DayLeg>();
  const add = (
    from: string | null | undefined,
    to: string | null | undefined,
    rest: Omit<DayLeg, "origin" | "destination">
  ) => {
    const origin = normalizeAirportCode(from);
    const destination = normalizeAirportCode(to);
    if (!origin || !destination || origin === destination) return;
    const key = `${origin}>${destination}`;
    if (!legs.has(key)) legs.set(key, { origin, destination, ...rest });
  };
  // A tail off our Starlink list is a no only once its own check settled that.
  const settledNo = (tail: string) =>
    reader.assignedTails.getFleetEntryByTail(tail)?.starlink_status === "negative" ? false : null;
  // A plane on a leg the answer does not cover is named only from a read the
  // answer's own read-back would still trust (STORED_SIGHTING_MAX_AGE_SEC),
  // timed by when that read was made: by the leg's departure, once it has
  // left. An older read is handed over as what it was, and the leg reads as
  // one with no plane everywhere else, so no other line names it either.
  const plane = (
    tail: string,
    starlink: boolean | null,
    readAt: number | null | undefined,
    departure: number | null
  ): Pick<DayLeg, "tail" | "starlink" | "lastRead"> => {
    const asOf = departure === null ? now : Math.min(now, departure);
    if (readAt != null && asOf - readAt <= STORED_SIGHTING_MAX_AGE_SEC) return { tail, starlink };
    return {
      tail: null,
      starlink: null,
      ...(readAt != null ? { lastRead: { tail, starlink, at: readAt } } : {}),
    };
  };

  const { rows } = assignmentRowsOn(
    cfg,
    reader,
    normalized,
    date,
    window,
    { lookupTail: null, storedSightings: true },
    now
  );
  // Roster tails off the Starlink list, where the carrier's schedule holds
  // them: the answer reads these for a community-source carrier only, but a
  // leg they fly exists for any carrier.
  const unequippedAll = reader.getUnequippedAssignments(
    variants,
    window.queryStart,
    window.queryEnd + THROUGH_SPAN_SEC
  );
  const unequippedOn = legsOnFlightDate<DatedLeg>(
    date,
    [...rows, ...unequippedAll],
    window.start,
    window.end
  );
  const unequipped = unequippedAll.filter((u) => unequippedOn.has(u));
  for (const r of inFlyingOrder(rows)) {
    add(r.departure_airport, r.arrival_airport, {
      departure_time: r.departure_time,
      tail: r.tail_number,
      starlink: rowOutcome(r) === "yes",
      dated: true,
    });
  }
  for (const u of unequipped) {
    add(u.departure_airport, u.arrival_airport, {
      departure_time: u.departure_time,
      ...plane(u.tail_number, settledNo(u.tail_number), u.last_updated, u.departure_time),
      dated: true,
    });
  }
  const sightings = new Map(
    reader
      .getAssignmentHistory(variants, date)
      .map((h) => [`${h.departure_airport}|${h.tail_number}`, h] as const)
  );
  const gone = new Set(
    [...sightings.values()]
      .filter((h) => h.departed_at)
      .map((h) => normalizeAirportCode(h.departure_airport))
  );
  for (const l of reader.getLoggedAircraft(variants, date)) {
    const seen = sightings.get(`${l.departure_airport}|${l.tail_number}`) as
      | (AssignmentLogRow & { withdrawn_at?: number | null })
      | undefined;
    const departure_time = seen?.departure_time ?? null;
    // A listed tail still on the leg has a schedule row above; one found only
    // in the log is from before a swap, as is a tail a later lookup no longer
    // returned. The leg stands and its plane doesn't.
    add(
      l.departure_airport,
      l.arrival_airport,
      l.equipped || seen?.withdrawn_at
        ? { departure_time, tail: null, starlink: null, dated: true }
        : {
            departure_time,
            ...plane(l.tail_number, settledNo(l.tail_number), seen?.last_seen, departure_time),
            dated: true,
          }
    );
  }
  for (const l of legs.values()) if (!l.tail && gone.has(l.origin)) l.left = true;
  for (const l of legs.values()) {
    for (const p of [l, l.lastRead]) {
      const plane =
        p?.tail && p.starlink !== true ? unconfirmedPlane(cfg, reader, p.tail, now) : null;
      if (p && plane) p.unconfirmed = plane.note;
    }
  }
  for (const c of cancelledLegsOn(cfg, reader, normalized, date)) {
    for (const [key, l] of legs) if (l.origin === c.origin) legs.delete(key);
    const { origin, destination, departure_time } = c;
    legs.set(legPairKey(c), {
      origin,
      destination,
      departure_time,
      tail: null,
      starlink: null,
      dated: true,
      cancelled: true,
      confirmed: c.confirmed,
    });
  }
  return inFlyingOrder(legs.values());
}

/** How far past the asked date a held leg still says what the number flies. */
const HELD_AHEAD_DAYS = 2;
const DAY_MS = 86_400_000;

export const legPairKey = (l: { origin: string; destination: string }) =>
  `${l.origin}>${l.destination}`;

export interface CompanionLeg {
  origin: string;
  destination: string;
  /** legPairKey of every leg held on a date this one was held on too. */
  heldWith: string[];
}

/**
 * The legs a number was held on beside another of its legs on one local date,
 * within the trailing window and the days still to fly: the only legs that
 * may stand as "the other leg" of a date we hold part of.
 *
 * A route the number was merely seen on recently is not enough. Replayed on
 * three months of United's own flights (BTS, Jul to Sep 2026) at today's
 * Starlink share, a leg named because the route cache saw it within 30 days
 * was flown that day 38% of the time, and how often it had been seen told
 * nothing: an old city pair has the most sightings. Having been held on one
 * date with a leg of the answer raised that to 59% and took 9% of dated yes
 * pages out of a partial answer they had not earned, for 1% more that read a
 * plain yes with another leg flying.
 *
 * Nor one the number is off by the date (offLegOn), as the page's odds leg by
 * leg say too: a leg left with a move of many numbers was held for weeks
 * beside one that is still flown.
 */
export function legsHeldTogether(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  date: string,
  now = unixNow()
): CompanionLeg[] {
  const day = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(day) || cfg.code === "QR" || cfg.statementRule) return [];
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const number = ensureAirlinePrefix(cfg, flightNumber);
  const variants = buildAirlineFlightNumberVariants(cfg, number);
  const byDate = new Map<string, Map<string, { origin: string; destination: string }>>();
  // Each leg as the records spell it: a renamed airport has two codes.
  const logged = new Map<string, Set<string>>();
  for (const r of reader.getHeldLegDays(
    variants,
    iso(Math.min(day, now * 1000) - TRAILING_WINDOW_DAYS * DAY_MS),
    iso(Math.max(day, now * 1000) + HELD_AHEAD_DAYS * DAY_MS)
  )) {
    const origin = normalizeAirportCode(r.departure_airport);
    const destination = normalizeAirportCode(r.arrival_airport);
    if (!origin || !destination || origin === destination) continue;
    const key = legPairKey({ origin, destination });
    const legs = byDate.get(r.dep_date) ?? new Map();
    legs.set(key, { origin, destination });
    byDate.set(r.dep_date, legs);
    const pairs = logged.get(key) ?? new Set();
    logged.set(key, pairs.add(`${r.departure_airport}-${r.arrival_airport}`));
  }
  const offLeg = (key: string) =>
    [...(logged.get(key) ?? [])].every((pair) => offLegOn(reader, number, pair, date, now));
  const out = new Map<string, CompanionLeg & { days: number; last: string }>();
  for (const [depDate, legs] of byDate) {
    if (legs.size < 2) continue;
    for (const [key, leg] of legs) {
      const entry = out.get(key) ?? { ...leg, heldWith: [], days: 0, last: "" };
      entry.days++;
      if (depDate > entry.last) entry.last = depDate;
      for (const other of legs.keys()) {
        if (other !== key && !entry.heldWith.includes(other)) entry.heldWith.push(other);
      }
      out.set(key, entry);
    }
  }
  // Two routings into one airport stand for one leg, and the reader takes the
  // first: the one held beside others on more dates, then the later.
  return [...out.entries()]
    .filter(([key]) => !offLeg(key))
    .map(([, leg]) => leg)
    .sort((a, b) => b.days - a.days || b.last.localeCompare(a.last))
    .map(({ origin, destination, heldWith }) => ({ origin, destination, heldWith }));
}

/** A leg an answer names, as the wire's flights carry it. */
export interface AnsweredLeg {
  departure_airport?: string | null;
  arrival_airport?: string | null;
}

/**
 * The date's legs an answer for the whole number has to tell its own apart
 * from: what the dated page lists beside its card and the assistant's text
 * names. A yes (`yes` true, `flights` its Starlink legs) keeps only the legs
 * it does not cover, so a yes that covers the day carries none. Any other
 * answer keeps every leg, or none when the number flies one. A yes or no hands
 * in the legs it holds a plane for and is told the rest (legsOfPart).
 */
export function dayLegsBeside(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  date: string,
  flights: AnsweredLeg[],
  yes: boolean,
  now = unixNow()
): DayLeg[] {
  if (cfg.statementRule) return [];
  const legs = flightDayLegs(cfg, reader, flightNumber, date, now);
  // A leg we hold no row for on this date is named only where the number was
  // held on it beside a leg of this date (legsHeldTogether): the one trace of
  // a leg flown by a plane we hold no schedule for. With no leg held yet, the
  // browser's re-check picks among the legs the number flies together.
  const heldToday = new Set(legs.map(legPairKey));
  for (const f of flights) {
    if (!f.departure_airport || !f.arrival_airport) continue;
    heldToday.add(
      legPairKey({ origin: toIata(f.departure_airport), destination: toIata(f.arrival_airport) })
    );
  }
  for (const c of legsHeldTogether(cfg, reader, flightNumber, date, now)) {
    const origin = toIata(c.origin);
    const destination = toIata(c.destination);
    if (!/^[A-Z]{3}$/.test(origin) || !/^[A-Z]{3}$/.test(destination)) continue;
    if (heldToday.has(legPairKey({ origin, destination }))) continue;
    if (heldToday.size > 0 && !c.heldWith.some((k) => heldToday.has(k))) continue;
    legs.push({
      origin,
      destination,
      departure_time: null,
      tail: null,
      starlink: null,
      dated: false,
    });
  }
  const told = legs.map((l) => (dateOver(l.origin, date, now) ? { ...l, over: true as const } : l));
  if (yes) return unansweredLegs(flights, told);
  return told.length > 1 ? told : [];
}

/**
 * Recent routes that chain (SFO→DEN + DEN→SAN) mark a through flight; routes
 * that don't (SFO→EWR some days, SFO→IAD others) are alternative routings,
 * where the whole-flight history is still about the traveller's aircraft. The
 * leg counts when it is a chained route or one we have never seen.
 */
function isThroughFlightLeg(
  reader: ScopedReader,
  normalized: string,
  leg: LegQuery,
  now: number
): boolean {
  const routes = reader.getCachedFlightRoutes(normalized, now - TRAILING_WINDOW_SEC).map((r) => ({
    origin: normalizeAirportCode(r.origin),
    destination: normalizeAirportCode(r.destination),
  }));
  const chained = routes.filter((r) =>
    routes.some(
      (s) =>
        s !== r &&
        ((r.destination !== null && r.destination === s.origin) ||
          (s.destination !== null && s.destination === r.origin))
    )
  );
  if (chained.length === 0) return false;
  const isLeg = (r: (typeof routes)[number]) =>
    (!leg.origin || r.origin === leg.origin) &&
    (!leg.destination || r.destination === leg.destination);
  const matched = routes.filter(isLeg);
  return matched.length === 0 || matched.some((r) => chained.includes(r));
}

const TAIL_CHANGE_WINDOW_SEC = 60 * 86400;
// Legs of one trip turn within hours; the next day's first leg is overnight.
export const TRIP_GAP_SEC = 6 * 3600;
export const TAIL_CHANGE_MIN_TRIPS = 5;
export const TAIL_CHANGE_RATE_MIN = 0.2;

/**
 * Share of a number's trips (ADS-B departures chained by short turns) flown
 * on more than one tail, or null with too few trips to say. A same-aircraft
 * through flight often rolls up into one draw, and counts as a kept tail.
 */
export function tailChangeRate(
  draws: readonly { tail_number: string; first_seen: number; last_seen: number }[]
): number | null {
  const trips: Set<string>[] = [];
  let lastSeen = Number.NEGATIVE_INFINITY;
  for (const d of [...draws].sort((a, b) => a.first_seen - b.first_seen)) {
    if (d.first_seen - lastSeen > TRIP_GAP_SEC) trips.push(new Set());
    trips[trips.length - 1].add(d.tail_number);
    lastSeen = Math.max(lastSeen, d.last_seen);
  }
  if (trips.length < TAIL_CHANGE_MIN_TRIPS) return null;
  return trips.filter((t) => t.size > 1).length / trips.length;
}

/** No ADS-B evidence either way keeps the cautious answer. */
function changesAircraftEnRoute(reader: ScopedReader, normalized: string, now: number): boolean {
  const rate = tailChangeRate(
    reader.getAdsbFlightDrawsFor(normalized, now - TAIL_CHANGE_WINDOW_SEC)
  );
  return rate === null || rate >= TAIL_CHANGE_RATE_MIN;
}

const segDeparture = (s: FallbackSegment) => normalizeAirportCode(s.origin);
const segArrival = (s: FallbackSegment) => normalizeAirportCode(s.destination);

/** FR24 legs neither answered nor already listed from our rows. */
function fr24OtherLegs(segments: FallbackSegment[], resolution: LegResolution): OtherLeg[] {
  const key = (o: string | null, d: string | null) => `${o}>${d}`;
  const listed = new Set(resolution.otherLegs.map((l) => key(l.origin, l.destination)));
  const answered = resolution.answered
    ? key(resolution.answered.origin, resolution.answered.destination)
    : null;
  return otherLegsOf(
    segments,
    segments.filter((s) => key(segDeparture(s), segArrival(s)) === answered),
    segDeparture,
    segArrival,
    (s) => ({
      departure_time: s.departure_time,
      tail_number: s.tail_number,
      hasStarlink: s.hasStarlink,
    })
  ).filter((l) => !listed.has(key(l.origin, l.destination)));
}

function onceLookup(lookupTail: ResolveDeps["lookupTail"]): ResolveDeps["lookupTail"] {
  if (lookupTail === null) return null;
  const lookup = lookupTail ?? lookupFlightTailVerdict;
  let pending: ReturnType<typeof lookupFlightTailVerdict> | undefined;
  return (...args) => {
    pending ??= lookup(...args);
    return pending;
  };
}

type RowClass = "settled" | "verified_other" | "verified" | "unverified";

// The one evidence ranking (database/sql/equipped.ts): a settled negative
// outranks the listing, whatever verified_wifi says.
function classifyRow(r: FlightAssignmentRow): RowClass {
  switch (rowEvidence(r)) {
    case "settled_negative":
      return "settled";
    case "verified_other":
      return "verified_other";
    case "verified":
      return "verified";
    default:
      return "unverified";
  }
}

function rowOutcome(r: FlightAssignmentRow): "yes" | "no" {
  const c = classifyRow(r);
  return c === "verified" || c === "unverified" ? "yes" : "no";
}

const rowDeparture = (r: { departure_airport: string | null }) =>
  normalizeAirportCode(r.departure_airport);
const rowArrival = (r: { arrival_airport: string | null }) =>
  normalizeAirportCode(r.arrival_airport);

interface RowsAnswer {
  verdict: AnsweredVerdict;
  segments: FallbackSegment[] | null;
  /** How FR24 segments scoped to the leg; "ambiguous" means `verdict` must not be served. */
  segmentMatch?: LegSelection<FallbackSegment>["match"];
  answeredSegment?: FallbackSegment;
}

async function verdictFromRows(
  cfg: AirlineConfig,
  reader: ScopedReader,
  normalized: string,
  date: string,
  window: FlightDateWindow,
  rows: FlightAssignmentRow[],
  unequipped: readonly UnequippedAssignment[],
  deps: ResolveDeps,
  now: number,
  leg?: LegQuery
): Promise<RowsAnswer> {
  const verified: FlightAssignmentRow[] = [];
  const unverified: FlightAssignmentRow[] = [];
  const nonStarlink: ScheduledNoRow[] = [];
  for (const r of rows) {
    const c = classifyRow(r);
    if (c === "settled" || c === "verified_other") {
      nonStarlink.push({ ...r, negativeReason: c });
    } else if (c === "verified") {
      verified.push(r);
    } else {
      unverified.push(r);
    }
  }

  if (verified.length > 0 || unverified.length > 0) {
    // The rows come in the reader's order (the schedule by when each plane
    // was read, the log newest first); the yes lists its legs as they fly.
    return {
      verdict: {
        kind: "scheduled",
        window,
        normalized,
        verified: inFlyingOrder(verified),
        unverified: inFlyingOrder(unverified),
      },
      segments: null,
    };
  }

  // A community-source carrier's non-equipped tail is still an answer: name
  // it with its guide status, and skip the live lookup that would only find
  // the same tail.
  if (cfg.communitySource) {
    const assigned = assignedFromDb(cfg, reader, unequipped, now);
    if (assigned) {
      return {
        verdict: { kind: "no_model", window, normalized, answer: assigned, fr24Error: false },
        segments: null,
      };
    }
  }

  // FR24 runs whenever there are no equipped rows: with firm-no rows it can
  // still discover an aircraft swap onto a Starlink tail; with no rows at all
  // it is the primary fallback.
  let fr24Error = false;
  let fr24Shed = false;
  let raw: FallbackSegment[] | null = null;
  let live: FallbackSegment[] = [];
  let scopedTo: Pick<RowsAnswer, "segmentMatch" | "answeredSegment"> = {};
  if (deps.lookupTail !== null) {
    const lookup = deps.lookupTail ?? lookupFlightTailVerdict;
    try {
      raw = await lookup(reader, normalized, date, window.start, window.end, now, deps.caller);
    } catch (err) {
      // FR24 outage ≠ "no assignment published" — never a confident no.
      // Anything else (e.g. a DB error) must not masquerade as an outage.
      if (!(err instanceof Fr24UnavailableError)) throw err;
      // Not logged here. cachedFlightAssignments caches a rejection for
      // ASSIGNMENT_FAILURE_TTL and replays it to every request in that window,
      // and concurrent requests await the same promise — so a consumer-side log
      // fired 3-4 times per real failure. It is logged once, at the producer,
      // in flight-verdict.ts. The degradation is still visible to the caller
      // via fr24Error -> FR24_OUTAGE_NOTE.
      fr24Error = true;
      fr24Shed = err.message.startsWith("shed:");
    }
    // The FR24 cache holds every leg of the number; scope after the fetch so
    // all legs share one call. An ambiguous selection is the caller's to
    // answer unscoped, never a mix of legs under this leg's label.
    const segSel = raw !== null && leg ? scopeSegments(raw, leg) : null;
    if (segSel) scopedTo = { segmentMatch: segSel.match, answeredSegment: segSel.items[0] };
    const segments = segSel && segSel.match !== "ambiguous" ? segSel.items : raw;
    if (segments !== null) {
      live = segments;
      const starlink = segments.filter((s) => s.hasStarlink);
      const storedAsOf = storedSightingAsOf(raw);
      const stored = storedAsOf ? { storedAsOf } : {};
      if (starlink.length > 0) {
        return {
          verdict: { kind: "fr24", window, normalized, starlink, ...stored },
          segments: raw,
          ...scopedTo,
        };
      }
      const assigned =
        cfg.communitySource && segments.length > 0
          ? assignedFromSegments(cfg, reader, segments, now)
          : null;
      if (assigned) {
        return {
          verdict: { kind: "no_model", window, normalized, answer: assigned, fr24Error: false },
          segments: raw,
          ...scopedTo,
        };
      }
      // Segments whose tail we know nothing about are not a "no" — only a
      // verified non-Starlink tail is. With our own firm-no rows in hand,
      // prefer those (they carry per-row reasons); otherwise fr24_no.
      if (nonStarlink.length === 0 && segments.some((s) => s.hasStarlink === false)) {
        return {
          verdict: { kind: "fr24_no", window, normalized, segments, ...stored },
          segments: raw,
          ...scopedTo,
        };
      }
    }
  }

  if (nonStarlink.length > 0) {
    const unchecked = live.filter((s) => s.hasStarlink === null);
    // A no names its first row's leg and plane: the first leg flown, each leg
    // still led by the plane the reader read last for it.
    return {
      verdict: {
        kind: "scheduled_no",
        window,
        normalized,
        flights: legsInFlyingOrder(nonStarlink),
        fr24Error,
        ...(fr24Shed ? { fr24Shed } : {}),
        ...(unchecked.length > 0 ? { unchecked } : {}),
      },
      segments: raw,
      ...scopedTo,
    };
  }

  // Carriers without a flight-history model get the registry-driven answer
  // (type rules / subfleet penetration) — never another carrier's priors.
  if (!cfg.flightHistoryModel) {
    return {
      verdict: {
        kind: "no_model",
        window,
        normalized,
        answer: carrierPrediction(cfg, reader, normalized, {
          aircraftType: deps.aircraftType,
          nowMs: now * 1000,
          scheduled: scheduledAircraft(cfg, reader, normalized, date, live, leg),
          onLeg: legFilter(leg),
          route: leg,
          // With no lookup's answer in hand, the mark the last one left stands in.
          unreadAircraft:
            unreadAircraft(raw) > 0 ||
            (raw === null &&
              reader.hasUnreadAircraft(buildAirlineFlightNumberVariants(cfg, normalized), date)),
        }),
        fr24Error,
        ...(fr24Shed ? { fr24Shed } : {}),
      },
      segments: raw,
      ...scopedTo,
    };
  }

  // A plane of our own is no partner's: found by the lookup or, where none ran,
  // the one our log last saw on the flight.
  const onIt =
    live.length > 0 || !isPartnerNumber(normalized)
      ? live.map((s) => s.tail_number)
      : loggedOnLeg(cfg, reader, normalized, date, leg).map((r) => r.tail_number);
  const ownLive = onIt.some((tail) => reader.assignedTails.getFleetEntryByTail(tail));
  const partner = ownLive
    ? null
    : partnerInPlaceOfOdds(reader, normalized, {
        leg,
        found: live.map((s) => ({
          tail: s.tail_number,
          aircraftType: s.aircraft_model,
          equipped: false,
        })),
        nowSec: now,
      });
  if (partner) {
    return {
      verdict: {
        kind: "no_model",
        window,
        normalized,
        answer: partner,
        fr24Error,
        ...(fr24Shed ? { fr24Shed } : {}),
      },
      segments: raw,
      ...scopedTo,
    };
  }

  // The flight's own figure (predictLegOrFlight) for the legs asked, as its
  // page and the planner print it: unscoped, the legs it flies now.
  const predict =
    deps.predict ??
    ((r: ScopedReader, fn: string) =>
      predictLegOrFlight(r, fn, leg?.origin ?? null, leg?.destination ?? null, now, date));
  const pred = predict(reader, normalized);
  const partnerNote = ownLive ? null : partnerOddsNote(normalized);
  return {
    verdict: {
      kind: "prediction",
      window,
      normalized,
      ...(partnerNote ? { partnerNote } : {}),
      pred,
      fr24Error,
      ...(fr24Shed ? { fr24Shed } : {}),
      ...(live.length > 0 || unreadAircraft(raw) > 0 ? { planeNamed: true } : {}),
    },
    segments: raw,
    ...scopedTo,
  };
}

/** The newest logged plane of each departure of that date, on the leg asked. */
function loggedOnLeg(
  cfg: AirlineConfig,
  reader: ScopedReader,
  normalized: string,
  date: string,
  leg?: LegQuery
) {
  const onLeg = legFilter(leg);
  return reader
    .getLoggedAircraft(buildAirlineFlightNumberVariants(cfg, normalized), date)
    .filter((r) => !onLeg || onLeg(r.departure_airport, r.arrival_airport));
}

/**
 * The aircraft our own data puts on the flight that day: the live lookup's
 * tails where it ran and found any, else the newest logged tail of each
 * departure. A listed tail is left out: one still on the flight was answered
 * from the schedule before this, so here it is a stale row from before a swap.
 */
function scheduledAircraft(
  cfg: AirlineConfig,
  reader: ScopedReader,
  normalized: string,
  date: string,
  live: readonly FallbackSegment[],
  leg?: LegQuery
): AircraftSighting[] {
  if (!cfg.subfleets.some((s) => s.families)) return [];
  if (live.length > 0) {
    const logged = loggedOnLeg(cfg, reader, normalized, date);
    // The lookup logs what it resolves, so the log carries our own type for its tails.
    const ours = new Map(logged.map((r) => [r.tail_number, r.aircraft_type]));
    return live.map((s) => ({
      tail: s.tail_number,
      aircraftType: ours.get(s.tail_number) ?? s.aircraft_model,
      equipped: s.hasStarlink === true,
    }));
  }
  return loggedOnLeg(cfg, reader, normalized, date, leg)
    .filter((r) => !r.equipped)
    .map((r) => ({ tail: r.tail_number, aircraftType: r.aircraft_type, equipped: false }));
}

/** Whether a logged departure flies the asked leg; undefined when none was asked. */
export function legFilter(leg?: LegQuery) {
  if (!leg) return undefined;
  return (departure: string, arrival: string | null) =>
    (!leg.origin || normalizeAirportCode(departure) === leg.origin) &&
    (!leg.destination || normalizeAirportCode(arrival) === leg.destination);
}

function scopeSegments(segments: FallbackSegment[], leg: LegQuery): LegSelection<FallbackSegment> {
  return selectLeg(segments, segDeparture, segArrival, leg);
}

/** What the unscoped engine would have answered from the same rows and FR24 fetch. */
function unscopedRowsOutcome(
  rows: FlightAssignmentRow[],
  segments: FallbackSegment[] | null
): LegOutcome {
  const outcomes = rows.map(rowOutcome);
  if (outcomes.includes("yes")) return "yes";
  if (segments?.some((s) => s.hasStarlink)) return "yes";
  if (outcomes.length > 0) return "no";
  if (segments?.some((s) => s.hasStarlink === false)) return "no";
  return "none";
}

type AssignedAnswer = Extract<
  CarrierPrediction,
  { kind: "assigned_unconfirmed" } | { kind: "partner_operated" }
>;

function assignedFromDb(
  cfg: AirlineConfig,
  reader: ScopedReader,
  unequipped: readonly UnequippedAssignment[],
  now: number
): AssignedAnswer | null {
  // Before the first guide sync every tail would read "not yet listed".
  const guideUpdated = reader.getMeta(COMMUNITY_SOURCE_UPDATED_META);
  // The same rule as a firm no: the first leg flown, led by its newest read.
  const row = legsInFlyingOrder(unequipped)[0];
  if (!guideUpdated || !row) return null;
  return {
    kind: "assigned_unconfirmed",
    tail: row.tail_number,
    aircraftType: row.aircraft_type,
    programLabel: programTypeOf(cfg, row.aircraft_type).label,
    mark: row.mark,
    guideUpdated,
    guideStale: isGuideStale(guideUpdated, now * 1000),
  };
}

// FR24's tail, which resolveTailVerdict could not place: ours (not on the
// Starlink list) or another airline's metal on a codeshare.
function assignedFromSegments(
  cfg: AirlineConfig,
  reader: ScopedReader,
  segments: readonly FallbackSegment[],
  now: number
): AssignedAnswer | null {
  const own = segments.find((s) => cfg.tailPattern.test(s.tail_number));
  if (!own) return { kind: "partner_operated", tail: segments[0].tail_number };
  const guideUpdated = reader.getMeta(COMMUNITY_SOURCE_UPDATED_META);
  if (!guideUpdated) return null;
  const guide = reader.getFleetGuideTails().find((t) => t.tail === own.tail_number);
  const aircraftType = guide?.aircraftType ?? own.aircraft_model;
  return {
    kind: "assigned_unconfirmed",
    tail: own.tail_number,
    aircraftType,
    programLabel: programTypeOf(cfg, aircraftType).label,
    mark: guide?.mark ?? null,
    guideUpdated,
    guideStale: isGuideStale(guideUpdated, now * 1000),
  };
}

/**
 * An airline held by its own statement: no row, no schedule and no live
 * lookup exists to read, so the route the caller gives is the whole of what
 * places the flight. With no route the answer is the statement and an ask
 * for one; `leg` appears only when a leg was sent, as everywhere else.
 */
function statementVerdict(
  cfg: AirlineConfig,
  reader: ScopedReader,
  normalized: string,
  date: string,
  window: FlightDateWindow,
  now: number,
  deps: ResolveDeps
): FlightVerdict {
  const verdict: AnsweredVerdict = {
    kind: "no_model",
    window,
    normalized,
    answer: carrierPrediction(cfg, reader, normalized, {
      route: deps.leg,
      aircraftType: deps.aircraftType,
      date,
      nowMs: now * 1000,
    }),
    fr24Error: false,
  };
  if (deps.unscoped) return { ...verdict, leg: unscopedResolution(deps.unscoped) };
  if (!deps.leg) return verdict;
  return {
    ...verdict,
    leg: {
      origin: deps.leg.origin ?? null,
      destination: deps.leg.destination ?? null,
      // No assignment row is held for any leg of such an airline.
      match: "no_data",
      otherLegs: [],
      answered: null,
      unscopedOutcome: "none",
    },
  };
}

const askedLeg = (leg: LegQuery) =>
  leg.origin && leg.destination
    ? `${leg.origin}→${leg.destination}`
    : leg.origin
      ? `from ${leg.origin}`
      : `to ${leg.destination}`;

/**
 * QR answers per type, so a leg scopes the live legs the verdict is built
 * from; history beyond the published window stays flight-number level.
 */
function resolveQatarLeg(
  reader: ScopedReader,
  normalized: string,
  date: string,
  window: FlightDateWindow,
  now: number,
  deps: ResolveDeps
): FlightVerdict {
  const leg = deps.leg;
  if (!leg) {
    const verdict = resolveQatarVerdict(reader, normalized, date, window, now);
    return deps.unscoped ? { ...verdict, leg: unscopedResolution(deps.unscoped) } : verdict;
  }
  const dateRows = qatarLiveLegs(reader, normalized, date, window);
  const unscoped = resolveQatarVerdict(reader, normalized, date, window, now, dateRows);
  const prevWindow = leg.origin ? flightDateWindow(addDaysISO(date, -1), now) : null;
  const rows = prevWindow
    ? qatarLegsDepartingOn(reader, normalized, date, window, prevWindow)
    : dateRows;
  const dep = (r: QatarLeg) => normalizeAirportCode(r.departure_airport);
  const arr = (r: QatarLeg) => normalizeAirportCode(r.arrival_airport);
  const sel = selectLeg(rows, dep, arr, leg);
  if (sel.match === "ambiguous") return { ...unscoped, leg: unscopedResolution(ambiguousLeg(leg)) };
  const answer =
    sel.match === null && rows.length > 0
      ? qatarNotOnLeg(normalized, date, window, now, askedLeg(leg), rows)
      : resolveQatarVerdict(reader, normalized, date, window, now, sel.items);
  return {
    ...answer,
    leg: legResolution(
      leg,
      rows.length,
      sel,
      otherLegsOf(rows, sel.items, dep, arr, (r) => ({
        departure_time: r.departure_time,
        tail_number: null,
        hasStarlink: r.klass === "yes" ? true : r.klass === "no" ? false : null,
      })),
      verdictOutcome(unscoped)
    ),
  };
}

// ── leg scoping ──────────────────────────────────────────────────────────────
//
// Google Flights (and any client that knows the itinerary) can name the
// traveller's own leg of a multi-leg flight number. Without it, a sibling
// leg's Starlink tail answered "yes" for a leg flown by a different aircraft.
// Everything here is inert when no leg is passed: the no-param answer is the
// same bytes as before leg scoping existed.

export interface LegQuery {
  origin?: string;
  destination?: string;
}

export type UnscopedReason = "invalid_airport" | "same_airport" | "no_timezone" | "ambiguous_leg";

export interface UnscopedLeg {
  reason: UnscopedReason;
  origin: string | null;
  destination: string | null;
}

export type LegParse =
  | { leg: LegQuery; unscoped?: undefined }
  | { leg: undefined; unscoped?: UnscopedLeg };

export type LegMatch = "exact" | "origin" | "unmatched" | "no_data" | "unscoped";
export type LegOutcome = "yes" | "no" | "none";

export interface OtherLeg {
  origin: string;
  destination: string | null;
  departure_time: number | null;
  tail_number: string | null;
  hasStarlink: boolean | null;
}

export interface LegResolution {
  origin: string | null;
  destination: string | null;
  /** From our own rows only — FR24 never changes it, so every host agrees. */
  match: LegMatch;
  reason?: UnscopedReason;
  /**
   * Other legs of this number we hold assignments for. Best-effort: only
   * tracked tails have rows, so this is never a complete itinerary.
   */
  otherLegs: OtherLeg[];
  /** Internal from here down, never serialized. FR24 legs not in otherLegs, for copy only. */
  liveLegs?: OtherLeg[];
  /** An FR24 segment answered the leg: the telemetry `match` (the wire's stays rows-only). */
  segmentMatch?: "exact" | "origin";
  /** That segment, where no row of ours answered the leg, for copy only. */
  liveAnswered?: OtherLeg;
  /** A leg we couldn't find on a through flight (chained recent routes): confidence is low. */
  multiRoute?: boolean;
  /** The one leg whose own departures priced a prediction (soleLeg), where one did. */
  pricedLeg?: { origin: string; destination: string };
  /** Set beside a prediction for a route the number hasn't been seen on for a
   * while: its odds are for the number's other routes, and none of this one's. */
  unseenRoute?: UnseenRoute;
  /** Set beside a prediction for any other route the number has no odds of its
   * own on (pricedOffRoute). */
  offRoute?: boolean;
  /** The (origin, destination) the answer is about. */
  answered: { origin: string | null; destination: string | null } | null;
  /** What the unscoped engine would have said — telemetry only, never serialized. */
  unscopedOutcome: LegOutcome;
}

/** The leg asked for, and the one the answer is about. */
type LegAnswered = Pick<LegResolution, "origin" | "destination" | "answered">;

/**
 * Canonical IATA for a leg endpoint, or null. 4-letter K/P codes are the
 * US/Alaska/Hawaii/Pacific ICAO forms (KSFO, PANC, PHNL, PGUM) and are only
 * mapped when the result is an airport we know, so an arbitrary 4-letter
 * string can't become a real code. A retired code reads as its successor
 * (PBI is DJT), so an ask under either code meets rows stored under either.
 * Request params, our rows and FR24 segments all pass through this, so both
 * sides compare identically.
 */
export function normalizeAirportCode(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(code)) return currentAirportCode(code);
  if (/^[KP][A-Z]{3}$/.test(code) && AIRPORT_TZ[code.slice(1)]) {
    return currentAirportCode(code.slice(1));
  }
  return null;
}

// Reflected back in `leg`; bounded so a caller can't echo arbitrary text.
const echo = (raw: string): string => raw.toUpperCase().slice(0, 4);

/**
 * Lenient by design: bad input never errors. It answers unscoped and says why,
 * because the extension caches a 400 as a settled answer for its full TTL, and
 * a caller that sent stray params before this existed got an answer then.
 */
export function parseLegQuery(origin: string | null, destination: string | null): LegParse {
  const o = origin?.trim() ?? "";
  const d = destination?.trim() ?? "";
  if (!o && !d) return { leg: undefined };

  const no = o ? normalizeAirportCode(o) : null;
  const nd = d ? normalizeAirportCode(d) : null;
  const echoed = {
    origin: o ? (no ?? echo(o)) : null,
    destination: d ? (nd ?? echo(d)) : null,
  };
  if ((o && !no) || (d && !nd)) {
    return { leg: undefined, unscoped: { reason: "invalid_airport", ...echoed } };
  }
  if (no && no === nd) return { leg: undefined, unscoped: { reason: "same_airport", ...echoed } };
  // Origin drives the local-date window; without its zone a scoped answer
  // could be the previous evening's tail labelled as exact. A code we know
  // nothing about at all is unrecognized rather than zone-less.
  if (no && !airportTimezone(no)) {
    const reason = airportCoords(no) ? "no_timezone" : "invalid_airport";
    return { leg: undefined, unscoped: { reason, ...echoed } };
  }
  return {
    leg: { ...(no ? { origin: no } : {}), ...(nd ? { destination: nd } : {}) },
  };
}

/**
 * A surface's deps plus the parsed leg. With no leg asked for it returns
 * `base` itself — the very object (or undefined) passed before leg scoping —
 * so the no-param answer cannot drift.
 */
export function withLeg<T extends ResolveDeps | undefined>(
  base: T,
  parsed: LegParse
): T | ResolveDeps {
  if (parsed.leg) return { ...base, leg: parsed.leg };
  if (parsed.unscoped) return { ...base, unscoped: parsed.unscoped };
  return base;
}

export interface LegSelection<T> {
  items: T[];
  match: "exact" | "origin" | "ambiguous" | null;
}

/**
 * The items belonging to one leg. Getters return normalizeAirportCode output;
 * an item with no departure never matches a requested origin.
 *
 *  - origin then destination narrow the set; a non-empty result spanning one
 *    (dep, arr) pair is "exact".
 *  - origin + destination with no arrival match falls back to the origin's
 *    leg ("origin"): a diversion, a stale arrival code, or a whole-journey
 *    request whose later hops we hold nothing for.
 *  - a whole-journey request like SFO→SAN on SFO→DEN→SAN, where another
 *    item does arrive at the destination, spans legs that can fly different
 *    tails: "ambiguous", never the first hop answered as the whole trip.
 *  - anything spanning several pairs is "ambiguous" and selects nothing,
 *    so legs are never mixed under one label.
 */
export function selectLeg<T>(
  items: readonly T[],
  dep: (t: T) => string | null,
  arr: (t: T) => string | null,
  leg: LegQuery
): LegSelection<T> {
  const pairCount = (xs: T[]) => new Set(xs.map((t) => `${dep(t)}>${arr(t)}`)).size;
  const byOrigin = leg.origin ? items.filter((t) => dep(t) === leg.origin) : [...items];
  const byBoth = leg.destination ? byOrigin.filter((t) => arr(t) === leg.destination) : byOrigin;
  if (byBoth.length > 0) {
    return pairCount(byBoth) > 1
      ? { items: [], match: "ambiguous" }
      : { items: byBoth, match: "exact" };
  }
  if (leg.origin && leg.destination && byOrigin.length > 0) {
    const continues = items.some((t) => arr(t) === leg.destination);
    return continues || pairCount(byOrigin) > 1
      ? { items: [], match: "ambiguous" }
      : { items: byOrigin, match: "origin" };
  }
  return { items: [], match: null };
}

export function ambiguousLeg(leg: LegQuery): UnscopedLeg {
  return {
    reason: "ambiguous_leg",
    origin: leg.origin ?? null,
    destination: leg.destination ?? null,
  };
}

function unscopedResolution(u: UnscopedLeg): LegResolution {
  return {
    origin: u.origin,
    destination: u.destination,
    match: "unscoped",
    reason: u.reason,
    otherLegs: [],
    answered: null,
    unscopedOutcome: "none",
  };
}

function otherLegsOf<T>(
  all: readonly T[],
  selected: readonly T[],
  dep: (t: T) => string | null,
  arr: (t: T) => string | null,
  detail: (t: T) => Omit<OtherLeg, "origin" | "destination">
): OtherLeg[] {
  const key = (t: T) => `${dep(t)}>${arr(t)}`;
  const answered = new Set(selected.map(key));
  const seen = new Set<string>();
  const legs: OtherLeg[] = [];
  // Sorted before the dedupe so a pair with several rows shows its earliest.
  const byDeparture = all
    .map((t) => ({ t, d: detail(t) }))
    .sort((a, b) => (a.d.departure_time ?? 0) - (b.d.departure_time ?? 0));
  for (const { t, d } of byDeparture) {
    const origin = dep(t);
    if (!origin || answered.has(key(t)) || seen.has(key(t))) continue;
    seen.add(key(t));
    legs.push({ origin, destination: arr(t), ...d });
  }
  return inFlyingOrder(legs);
}

function legResolution<T>(
  leg: LegQuery,
  rowCount: number,
  sel: LegSelection<T>,
  otherLegs: OtherLeg[],
  unscopedOutcome: LegOutcome,
  answeredSegment?: FallbackSegment
): LegResolution {
  const match: LegMatch =
    sel.match === "exact" || sel.match === "origin"
      ? sel.match
      : rowCount > 0
        ? "unmatched"
        : "no_data";
  const first = sel.items[0] as
    | { departure_airport?: string | null; arrival_airport?: string | null }
    | undefined;
  return {
    origin: leg.origin ?? null,
    destination: leg.destination ?? null,
    match,
    otherLegs,
    answered: first
      ? {
          origin: normalizeAirportCode(first.departure_airport),
          destination: normalizeAirportCode(first.arrival_airport),
        }
      : answeredSegment
        ? {
            origin: normalizeAirportCode(answeredSegment.origin),
            destination: normalizeAirportCode(answeredSegment.destination),
          }
        : null,
    unscopedOutcome,
  };
}

/** yes/no/none for the answer actually served — the `to` side of the leg-scope effect. */
export function verdictOutcome(verdict: AnsweredVerdict): LegOutcome {
  switch (verdict.kind) {
    case "scheduled":
    case "fr24":
      return "yes";
    case "scheduled_no":
    case "fr24_no":
      return "no";
    case "qatar":
      return verdict.hasStarlink === true ? "yes" : verdict.hasStarlink === false ? "no" : "none";
    default:
      return "none";
  }
}

/** Raw FLIGHT_LEG_SCOPE tag values (normalized by the metrics allowlists). */
export function legScopeTelemetry(verdict: AnsweredVerdict & { leg: LegResolution }): {
  match: LegMatch;
  reason: string;
  effect: string;
} {
  const from = verdict.leg.match === "unscoped" ? "none" : verdict.leg.unscopedOutcome;
  const to = verdict.leg.match === "unscoped" ? "none" : verdictOutcome(verdict);
  const rowsMissed = verdict.leg.match === "unmatched" || verdict.leg.match === "no_data";
  return {
    match: rowsMissed ? (verdict.leg.segmentMatch ?? verdict.leg.match) : verdict.leg.match,
    reason: verdict.leg.reason ?? "none",
    effect: from === to ? "same" : `${from}_to_${to}`,
  };
}

/**
 * FLIGHT_LEG_SCOPE for REST and MCP alike. days_out is the tag that matters:
 * firm corrections only exist where assignment data does (~0-3 days out), so
 * the 4+ day population reads as `same` by design.
 */
export function recordLegScope(
  endpoint: "api_check" | "api_check_any" | "mcp",
  verdict: AnsweredVerdict & { leg?: LegResolution },
  airlineCode: string,
  clientTags: Tags
): void {
  if (!verdict.leg) return;
  const t = legScopeTelemetry({ ...verdict, leg: verdict.leg });
  metrics.increment(COUNTERS.FLIGHT_LEG_SCOPE, {
    endpoint,
    airline: normalizeAirlineTag(airlineCode),
    match: normalizeLegMatch(t.match),
    reason: normalizeLegReason(t.reason),
    effect: normalizeLegEffect(t.effect),
    days_out: bucketDaysOut(verdict.window.daysOut),
    ...clientTags,
  });
}

/** The additive wire fields of a flight listed as cancelled; `{}` for every
 * other. `cancelled` is there only when every leg asked about is, and
 * `possibly_cancelled` in its place when one plane's list alone says so. */
export function cancelledFields(verdict: {
  kind: string;
  legs?: unknown;
  cancelledLegs?: readonly CancelledLeg[];
}): {
  cancelled?: true;
  possibly_cancelled?: true;
  cancelled_legs?: readonly CancelledLeg[];
} {
  if (verdict.kind === "cancelled") {
    const legs = verdict.legs as readonly CancelledLeg[];
    return {
      ...(legs.every((l) => l.confirmed) ? { cancelled: true } : { possibly_cancelled: true }),
      cancelled_legs: legs,
    };
  }
  return verdict.cancelledLegs ? { cancelled_legs: verdict.cancelledLegs } : {};
}

/** The additive `leg` wire field; `{}` when no leg was asked for. */
export function legField(verdict: { leg?: LegResolution }): {
  leg?: {
    origin: string | null;
    destination: string | null;
    match: LegMatch;
    reason?: UnscopedReason;
    otherLegs: OtherLeg[];
    not_seen_since?: string;
    flies_now?: UnseenRoute["flies"];
  };
} {
  const l = verdict.leg;
  if (!l) return {};
  const gone = l.unseenRoute;
  return {
    leg: {
      origin: l.origin,
      destination: l.destination,
      match: l.match,
      ...(l.reason ? { reason: l.reason } : {}),
      otherLegs: l.otherLegs,
      ...(gone ? { not_seen_since: gone.lastSeen, flies_now: gone.flies } : {}),
    },
  };
}

const UNSCOPED_WORDS: Record<UnscopedReason, string> = {
  invalid_airport: "unrecognized airport code",
  same_airport: "origin and destination are the same",
  no_timezone: "no timezone on file for that airport",
  ambiguous_leg: "that matches more than one leg",
};

/** The sentence an answer adds when the leg asked for names no one leg. */
export function unscopedLegNote(normalized: string, reason: UnscopedReason | undefined): string {
  return `Couldn't scope to one leg (${UNSCOPED_WORDS[reason ?? "invalid_airport"]}); this answer covers every leg of ${normalized}.`;
}

const pairLabel = (origin: string | null | undefined, destination: string | null | undefined) =>
  destination ? `${origin ?? "?"} → ${destination}` : `from ${origin ?? "?"}`;

/** "SFO → DEN" for the leg the answer is actually about, which may not be the one asked for. */
export function legLabel(leg: LegAnswered): string {
  return pairLabel(
    leg.answered?.origin ?? leg.origin,
    leg.answered?.destination ?? leg.destination
  );
}

// "SFO → DEN leg", or "leg from SFO" when only the origin was sent.
const requestedLeg = (leg: LegAnswered) =>
  leg.destination
    ? `${pairLabel(leg.origin, leg.destination)} leg`
    : `leg from ${leg.origin ?? "?"}`;

/**
 * The answer is about a different leg than the one requested: an "origin"
 * fallback from our rows or from FR24. Its copy names the answered leg, and
 * it offers no same-day alternatives, which would be for that hop alone.
 */
export function answersOtherLeg(leg: LegAnswered | undefined): boolean {
  return !!leg?.answered && !!leg.destination && leg.answered.destination !== leg.destination;
}

function isScopedMatch(leg: LegResolution | undefined): leg is LegResolution {
  if (leg?.match === "no_data") return leg.answered !== null;
  return leg?.match === "exact" || leg?.match === "origin" || leg?.match === "unmatched";
}

/** "UA540 SFO → DEN" when the answer is about one leg, else just the number. */
export function legSubject(verdict: { normalized: string; leg?: LegResolution }): string {
  return isScopedMatch(verdict.leg)
    ? `${verdict.normalized} ${legLabel(verdict.leg)}`
    : verdict.normalized;
}

/** "UA540 SFO → DEN: " prefix for firm-yes copy; "" when unscoped. */
export function legPrefix(verdict: { normalized: string; leg?: LegResolution }): string {
  return isScopedMatch(verdict.leg) ? `${legSubject(verdict)}: ` : "";
}

// Every leg we see the number flying, in the order they fly.
const flownLegs = (l: LegResolution): OtherLeg[] =>
  inFlyingOrder([...l.otherLegs, ...(l.liveLegs ?? [])]);

// "RDU → ORD → IAH" when the legs connect, else "SFO → DEN, LAX → ORD".
function routeChain(legs: OtherLeg[]): string {
  const connected = legs.every((l, i) => i === 0 || legs[i - 1].destination === l.origin);
  if (connected) return [legs[0].origin, ...legs.map((l) => l.destination ?? "?")].join(" → ");
  return legs.map((l) => pairLabel(l.origin, l.destination)).join(", ");
}

/**
 * An estimate for a leg we can't find on a number we do see flying other legs
 * that day. Its note names those legs, so renderers drop "assignment not yet
 * published", which those very legs contradict.
 */
export function legOffRoute(verdict: AnsweredVerdict & { leg?: LegResolution }): boolean {
  const l = verdict.leg;
  return (
    (verdict.kind === "prediction" || verdict.kind === "no_model") &&
    (l?.match === "unmatched" || l?.match === "no_data") &&
    l.answered === null &&
    flownLegs(l).length > 0
  );
}

const capitalized = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const offRouteOdds = (fn: string) =>
  `these odds go by all ${fn} flights, so they're unsure for this route.`;

/** Under odds for a route that the number has none of its own on (pricedOffRoute). */
export const offRouteNote = (
  fn: string,
  { origin, destination }: { origin: string | null; destination: string | null }
): string =>
  `We don't know yet which planes usually fly ${fn} from ${origin} to ${destination}. ${capitalized(offRouteOdds(fn))}`;

/**
 * The one sentence a leg adds to an answer's copy, or "". A prediction stays
 * at flight-number level, so a leg we hold no row for says so rather than
 * implying the estimate is about that leg.
 */
export function legNote(
  verdict: AnsweredVerdict & { leg?: LegResolution; cancelledLegs?: readonly CancelledLeg[] }
): string {
  return [askedLegNote(verdict), cancelledLegsNote(verdict)].filter(Boolean).join(" ");
}

function askedLegNote(verdict: AnsweredVerdict & { leg?: LegResolution }): string {
  const l = verdict.leg;
  if (!l) return "";
  if (l.match === "unscoped") return unscopedLegNote(verdict.normalized, l.reason);
  if (verdict.kind === "prediction" || verdict.kind === "no_model") {
    const fn = verdict.normalized;
    const unsure = verdict.kind === "prediction" && l.offRoute;
    // A figure one leg's own departures priced is that leg's, not the number's.
    const overall = l.pricedLeg
      ? `this estimate is for its ${pairLabel(l.pricedLeg.origin, l.pricedLeg.destination)} leg.`
      : l.multiRoute
        ? `this estimate is for flight ${fn} overall, a through flight whose legs can fly different aircraft, so it's low confidence for any one leg.`
        : unsure
          ? offRouteOdds(fn)
          : `this estimate is for flight ${fn} overall.`;
    if (legOffRoute(verdict)) {
      return `We have no ${requestedLeg(l)} for ${fn} on this date; we see it flying ${routeChain(flownLegs(l))}. ${capitalized(overall)}`;
    }
    if (l.otherLegs.length > 0) {
      return `Your ${requestedLeg(l)} isn't in our assignment data yet; ${overall}`;
    }
    if (l.multiRoute) return capitalized(overall);
    if (unsure) return offRouteNote(fn, l);
  }
  return otherLegNote(verdict.normalized, l);
}

/** The sentence for an answer about another leg than the one asked for, or "". */
export function otherLegNote(normalized: string, l: LegAnswered): string {
  return answersOtherLeg(l)
    ? `We hold no ${requestedLeg(l)} for ${normalized}; this answer is for its ${legLabel(l)} leg only.`
    : "";
}

/** `base` plus the leg sentence, if any — byte-identical to `base` without a leg. */
export function withLegNote(base: string, verdict: Parameters<typeof legNote>[0]): string {
  const note = legNote(verdict);
  return note ? `${base} ${note}` : base;
}
