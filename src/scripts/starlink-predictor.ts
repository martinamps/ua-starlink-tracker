/**
 * Starlink Probability Predictor
 *
 * Given a flight_number (and optionally route/date), estimate the probability
 * that the scheduled aircraft will have Starlink WiFi.
 *
 * Model (aircraft-type-aware): Starlink is a property of the AIRFRAME and the
 * rollout goes type-by-type, so both subfleets are bimodal mixtures a single
 * express/mainline prior cannot represent (E175/CRJ-550 ~100% vs ERJ-145/
 * CRJ-200 0%; 737NG/A321neo ~20-25% vs 787/777/767/757/MAX 0%). For each
 * flight number:
 *   1. Relabel its historical tail assignments by each tail's CURRENT status
 *      ("does the tail this flight draws have Starlink NOW"), recency-decayed.
 *      "Did it have Starlink when it flew" goes stale mid-retrofit and made
 *      the model predict ~3% on routes that were actually ~20%.
 *   2. Smooth toward the type-mix prior: sum over the aircraft types this
 *      flight has drawn of P(type|flight) * penetration(type).
 * A scope with no census roster falls back to the flight-history + subfleet
 * prior model; `--backtest` / `--cv` below measure both against a holdout.
 *
 * CLI:
 *   bun run src/scripts/starlink-predictor.ts --backtest           # Evaluate accuracy
 *   bun run src/scripts/starlink-predictor.ts --predict=UA4680     # Get probability
 *   bun run src/scripts/starlink-predictor.ts --cv                 # Cross-validate
 */

import { Database } from "bun:sqlite";
import { AHEAD_SHARES, hoursAhead, noShare, yesShare } from "../airlines/ahead-shares";
import { afterCount, aircraftName, normalizeAircraftType } from "../airlines/aircraft-families";
import { type SubfleetOnRoute, subfleetOnRoutes } from "../airlines/announced-subfleets";
import {
  buildAirlineFlightNumberVariants,
  canonicalPermalinkFor,
  inferSubfleet,
  isOperatorsOwnFlight,
  rowFlightNumber,
  slotFlightKey,
} from "../airlines/flight-number";
import { isPartnerNumber, partnerWifiUnknown } from "../airlines/partner-numbers";
import {
  AIRLINES,
  type AirlineConfig,
  COMMUNITY_SOURCE_UPDATED_META,
  GUIDE_MARK_TTL_DAYS,
  type SubfleetDef,
  type WifiPhase,
  airlineHomeUrl,
  isGuideStale,
  isOutsideProgramme,
  programTypeOf,
  publicAirlines,
  rollingLabelOverride,
  siteForAirline,
  uiAccent,
  wifiPhaseFamilies,
} from "../airlines/registry";
import { formatFactDate } from "../airlines/rollout-facts";
import { type StatementAnswer, statementAnswer } from "../airlines/statement-rule";
import {
  type TypeConversion,
  conversionOnFlight,
  conversionsFor,
  onConversionRoute,
} from "../airlines/type-conversions";
import { STORED_SIGHTING_MAX_AGE_SEC } from "../api/flight-verdict";
import { listOnlyOf } from "../api/listed-doubt";
import { type UnseenFlight, unseenLead, unseenRule } from "../components/check-flight/unseen";
import { SURE_FROM } from "../components/ui/format";
import {
  approxShare,
  bandLabel,
  capitalize,
  lowerFirst,
  noStarlinkPlaneSeen,
  zonedClock,
  zonedMinutes,
  zonedWeekday,
} from "../components/ui/format";
import { ADSB_DRAW_MERGE_GAP_SEC, type AdsbFlightDraw } from "../database/adsb-flight-draws";
import type { AirlineTypeCount } from "../database/airline-count";
import {
  ASSIGNMENT_LOG_RETENTION_DAYS,
  type LoggedDepartureRow,
  type SightedAircraft,
  departureLocalDate,
} from "../database/assignment-log";
import {
  type FleetRosterEntry,
  type GuideMark,
  type VerificationObservation as Observation,
  type RouteEntryRow,
  type RouteGraphEdge,
  type StarlinkEdgeRow,
  type SubfleetPenetration,
  type TypeProgress,
  type TypeRuleCount,
  bodyClassOf,
  isUnfinishedType,
} from "../database/database";
import { newestPerDeparture } from "../database/newest-row";
import type { OutsideOperator } from "../database/outside-operators";
import { type ScopedReader, aggregatePenetration, createReaderFactory } from "../database/reader";
import {
  type KeptFlightLeg,
  type PastLeg,
  type RouteFlightLeg,
  outranks,
} from "../database/route-flights";
import { rowEvidence } from "../database/sql/equipped";
import {
  DAY_SEC,
  DEPARTURE_WINDOW_SEC,
  ROUTE_RECENT_DAYS,
  ROUTE_RECENT_SEC,
  TRAILING_WINDOW_DAYS,
  isoDateDaysAgo,
  unixNow,
} from "../database/sql/windows";
import { GAUGES, metrics, normalizeAirlineTag } from "../observability/metrics";
import {
  type PoolAhead,
  daysToProject,
  projectOdds,
  typeInstallChance,
} from "../outlook/odds-ahead";
import { PROJECTION_WINDOW_DAYS } from "../outlook/pace";
import {
  BEFORE_MOVE_DAYS,
  NEW_ROUTE_DAYS,
  type RenumberingRead,
  type SinceMove,
  lastMove,
  leanWeight,
  readRenumbering,
  stillUnsettled,
} from "../outlook/renumbering";
import { scheduleHeld } from "../outlook/schedule-held";
import {
  SETTLED_SEC,
  type Unassigned,
  type UnassignedWhy,
  unassignedNote,
  unassignedOdds,
} from "../outlook/unassigned-odds";
import { unseenFlight } from "../server/unseen-flight";
import type { Flight } from "../types";
import {
  airportCoords,
  airportDistanceMiles,
  clearsUsCustoms,
  detourBoundMiles,
  hubAllowedForTrip,
} from "../utils/airport-geo";
import { airportWithCode } from "../utils/airport-places";
import {
  airportTimezone,
  flightDateWindow,
  icaoToIata,
  localDateISO,
  matchesLocalDate,
  zonedWallTimeSec,
} from "../utils/airport-tz";
import { type Found, bestStates } from "../utils/best-states";
import { seenNearDeparture } from "../utils/ics";
import { info } from "../utils/logger";
import { plainTypeName } from "../utils/outside-text";
import { addDays } from "../utils/sheet-mod-note";
import { memo, perOwner } from "../utils/ttl-cache";
import {
  LEG_MIN_DRAWS,
  LEG_WEIGHTING,
  type LegDraw,
  type LegTrend,
  type LegWeighting,
  type PoolDeparture,
  SWAP_POOL_DAYS,
  SWAP_POOL_WEIGHT,
  departurePools,
  drawWeight,
  legEstimate,
  legTrend,
  numberPoolWeight,
  swapPoolWeight,
  withSwapPool,
} from "./leg-estimate";

// The prediction model is trained exclusively on United verification
// observations — its fleet split and priors are UA-bound by design.
const UA_CFG = AIRLINES.UA;
const uaSubfleet = (fn: string) => inferSubfleet(UA_CFG, fn) as "express" | "mainline" | "unknown";
const uaPrefix = (fn: string) => rowFlightNumber(UA_CFG, fn);

/** A family's swap pool: the share of its body class's recent departures
 * flown on Starlink (withSwapPool). Undefined leaves the family out. */
type PoolOf = (family: string) => number | undefined;

/** A regional draw on a mainline number is a data slip, not a pool it swaps from. */
const MAINLINE_BODIES = new Set(["narrowbody", "widebody"]);

/** Only United mainline odds are pooled: the replay that measured the swaps
 * scored them, and Express (one type per number) sat within 3 points at the top. */
const swapPooled = (scope: string, flightNumber: string) =>
  scope === "UA" && uaSubfleet(flightNumber) === "mainline";

/** Figures the number's own history priced (buildTypeAwarePredict), not a
 * leg's: a dated one leans on its pool by numberPoolWeight. A copy is not one,
 * and leans by swapPoolWeight, as every figure did before. */
const numberPriced = new WeakSet<Prediction>();

/** A dated answer projects installs ahead for United mainline only: Express
 * types are nearly done, and a type with a plane or two left reads one
 * plane's listing as a fast pace (CRJ-550 Express odds then ran above what
 * flew). Express and every other scope keep today's figure at any date. */
export const projectsOnDate = (scope: string, flightNumber: string) =>
  scope === "UA" && uaSubfleet(flightNumber) === "mainline";

/** The pools, and for a date ahead each pooled body class's departures not
 * on Starlink by family (the planes a later install can still turn). */
export interface SwapPools {
  poolOf: PoolOf;
  offBy: (family: string) => ReadonlyMap<string, number> | undefined;
}

/** Pools from ADS-B departures up to `nowSec`, each tail labelled by `tailOf`. */
function adsbPools(
  draws: Iterable<AdsbFlightDraw>,
  tailOf: (tail: string) => { family: string; equipped: boolean } | undefined,
  nowSec: number
): SwapPools {
  const since = nowSec - SWAP_POOL_DAYS * 86400;
  const departures: PoolDeparture[] = [];
  const off = new Map<string, Map<string, number>>();
  for (const d of draws) {
    if (d.first_seen < since || d.first_seen > nowSec) continue;
    const tail = tailOf(d.tail_number);
    // A plane of unknown type is a partner's regional jet far more often than
    // United's own, and bodyClassOf would put it among the narrowbodies.
    if (!tail || tail.family === "unknown") continue;
    const body = bodyClassOf(tail.family);
    departures.push({ t: d.first_seen, body, equipped: tail.equipped });
    if (tail.equipped) continue;
    const byFamily = off.get(body) ?? new Map<string, number>();
    byFamily.set(tail.family, (byFamily.get(tail.family) ?? 0) + 1);
    off.set(body, byFamily);
  }
  const pools = departurePools(departures, nowSec);
  const poolOf: PoolOf = (family) => {
    const body = bodyClassOf(family);
    return MAINLINE_BODIES.has(body) ? pools.get(body) : undefined;
  };
  return {
    poolOf,
    offBy: (family) => (poolOf(family) === undefined ? undefined : off.get(bodyClassOf(family))),
  };
}

/**
 * What a swap-pooled figure's pool adds by a date ahead (PoolAhead in
 * src/outlook/odds-ahead.ts): the pool share and its expected gain over the
 * figure's families, each by its weight as withSwapPool mixes them, and the
 * pool's weight `daysAhead` out (`weightAhead`). Undefined where none of
 * them has a pool, as withSwapPool then leaves the figure alone.
 */
function poolAhead(
  pools: SwapPools,
  families: ReadonlyMap<string, number>,
  chance: ReadonlyMap<string, number>,
  daysAhead: number,
  weightAhead: (daysAhead: number) => number
): PoolAhead | undefined {
  let mix = 0;
  let share = 0;
  let gain = 0;
  for (const [family, w] of families) {
    const pool = pools.poolOf(family);
    if (pool === undefined || w <= 0) continue;
    let offN = 0;
    let offQ = 0;
    for (const [f, n] of pools.offBy(family) ?? []) {
      offN += n;
      offQ += n * (chance.get(f) ?? 0);
    }
    mix += w;
    share += w * pool;
    gain += w * (1 - pool) * (offN > 0 ? offQ / offN : 0);
  }
  return mix > 0
    ? {
        weight: SWAP_POOL_WEIGHT,
        share: share / mix,
        gain: gain / mix,
        ahead: weightAhead(daysAhead),
      }
    : undefined;
}

/**
 * A figure with the installs each of its families is expected to get by a
 * date ahead (`chance`, over `share` of each family fitted then), and, where
 * the figure leaned on a swap pool (`pools`, null where it didn't), the pool's
 * own installs, at the pool's weight for a flight `daysAhead` out
 * (numberPoolWeight for a figure the number's own history priced, else
 * swapPoolWeight): one projection for the served answer and the daily replay.
 */
export function projectedOdds(
  pred: Prediction,
  families: ReadonlyMap<string, number>,
  share: ReadonlyMap<string, number>,
  chance: ReadonlyMap<string, number>,
  pools: SwapPools | null,
  daysAhead: number
): number {
  const pooled = pools && pred.method === "flight_history_smoothed";
  const weightAhead = numberPriced.has(pred) ? numberPoolWeight : swapPoolWeight;
  return projectOdds(
    pred.probability,
    families,
    share,
    chance,
    pooled ? poolAhead(pools, families, chance, daysAhead, weightAhead) : undefined
  );
}

// ============================================================================
// Types
// ============================================================================

type PredictionMethod =
  | "flight_history_smoothed"
  | "fleet_prior_express"
  | "fleet_prior_mainline"
  | "fleet_prior_unknown"
  /** Priced from a confirmed same-day assignment, discounted by the swap rate —
   * not from history or a prior. Route-planner legs only. Additive: these legs
   * previously omitted `method` entirely, so no consumer can be relying on it. */
  | "confirmed_assignment"
  /** An "(any)" positioning leg priced from the pair's logged nonstops
   * (positioningLeg), not the fleet share. Route-planner legs only. */
  | "route_nonstops";

interface Prediction {
  flight_number: string;
  probability: number;
  confidence: "high" | "medium" | "low";
  method: PredictionMethod;
  n_observations: number;
  /** Draws no older than RECENT_OBSERVATION_DAYS — n_observations is all-time. */
  n_recent_observations: number;
  /** Those of n_observations still to leave, on the plane down to fly them.
   * Absent for none: only a route new to its number counts any (drawsSinceMove). */
  n_planned?: number;
  /** The day the airline moved many numbers to other routes, where the odds are
   * for one this number got with it, and rest on its flights since then alone. */
  new_route_since?: string;
}

/** The keys an API answer adds beside n_observations, absent but for such a route. */
export const newRouteFields = ({
  n_planned,
  new_route_since,
}: Pick<Prediction, "n_planned" | "new_route_since">) => ({
  ...(n_planned ? { n_planned } : {}),
  ...(new_route_since ? { new_route_since } : {}),
});

/** Whether the odds are for a route new to its number and too few flights of it
 * have left to stand alone: a page then says how few it knows of. */
export const restsOnFew = (
  p: Pick<Prediction, "n_observations" | "n_planned" | "new_route_since">
): p is typeof p & { new_route_since: string } =>
  !!p.new_route_since && p.n_observations - (p.n_planned ?? 0) < LEG_MIN_DRAWS;

/**
 * Bayesian smoothing (Laplace-style): blend the empirical rate with a prior.
 * With few observations trust the prior; with many, trust the data.
 */
function smoothedRate(
  nStarlink: number,
  nTotal: number,
  prior: number,
  priorStrength: number
): number {
  return (nStarlink + prior * priorStrength) / (nTotal + priorStrength);
}

interface ModelConfig {
  priorStrength: number; // "pseudo-observations" of the smoothing prior (α in Laplace)

  // Smoothing priors: for flights WITH history in the log, smooth toward the
  // log-conditional rate (~77% for express — because the log over-samples
  // Starlink-suspected planes).
  expressSmoothingPrior: number;
  mainlineSmoothingPrior: number;

  // Cold-start priors: for flights WITH NO history. "Not in the log after 12k
  // checks" is itself a negative signal (verifier only checks Starlink-
  // suspected tails): mainline uses the fleet rate as an upper bound, express
  // a constant measured on ADS-B traffic (EXPRESS_COLD_PRIOR_FALLBACK).
  expressColdPrior: number;
  mainlineColdPrior: number;
}

const DEFAULT_CONFIG: ModelConfig = {
  priorStrength: 3, // α=3 found optimal via Brier sweep (marginally beats α=2)
  expressSmoothingPrior: 0.768,
  mainlineSmoothingPrior: 0.004,
  expressColdPrior: 0.15,
  mainlineColdPrior: 0.02,
};

/**
 * Express cold start. A flight number missing from the verification log is
 * structurally an ERJ-145/CRJ-200 flight: the verifier only logs Starlink-
 * suspected tails, and those families are 0% Starlink. On the Aug-29 ADS-B
 * snapshot such flights had Starlink 12.8% of the time, while any blend with
 * the log-conditional rate served ~79%.
 */
const EXPRESS_COLD_PRIOR_FALLBACK = 0.15;

// How fast the flight-number -> tail-draw distribution goes stale. Swept over
// 5/10/20/30/40d half-lives in the rolling backtest; 30d is the Brier optimum.
const ASSIGNMENT_HALF_LIFE_DAYS = 30;

type Confidence = "high" | "medium" | "low";

const confidenceFor = (n: number): Confidence => (n >= 5 ? "high" : n >= 2 ? "medium" : "low");

/** The smallest raw sample each tier admits — what the published label is
 * promising, and the count the age rules are asked about. */
const TIER_MIN_DRAWS: Record<Confidence, number> = { low: 1, medium: 2, high: 5 };

/**
 * Below this share of the smoothed posterior a flight's own history has
 * stopped moving the number: the estimate is (s + α·prior)/(w + α), so once
 * the decayed weight `w` is worth under 5% of that denominator what ships is
 * the family prior wearing a flight number. Expressed against α rather than
 * hardcoded so it tracks a priorStrength re-sweep.
 */
const DEAD_EVIDENCE_SHARE = 0.05;
const deadEvidenceWeight = (priorStrength: number) =>
  (priorStrength * DEAD_EVIDENCE_SHARE) / (1 - DEAD_EVIDENCE_SHARE);

/** One half-life: past it each draw is worth under half a fresh one, which is
 * the point where the label should hedge rather than vouch for the sample. */
const STALE_DECAY = 0.5;

/**
 * Confidence for the decayed model, as a function of the count printed beside
 * it and the AGE of the evidence — never of `count × age`.
 *
 * 1. The count sets the tier — the same tiering the label has always meant.
 * 2. Staleness costs at most one tier. A sample whose draws are each worth
 *    under half a fresh one is hedged to "medium"; it never drops to "low"
 *    while its evidence still moves the number, because "17 observations (low
 *    confidence)" reads as a bug and made the Chrome extension suppress a 98%
 *    call at the point of booking.
 * 3. Dead evidence is dead, asked of the tier's minimum sample rather than the
 *    whole n, so a large stale sample that still moves the number stays medium.
 */
function decayedConfidence(
  decayedWeight: number,
  rawCount: number,
  priorStrength: number
): Confidence {
  const raw = confidenceFor(rawCount);
  if (raw === "low") return "low";
  const freshness = decayedWeight / rawCount;
  if (freshness * TIER_MIN_DRAWS[raw] < deadEvidenceWeight(priorStrength)) return "low";
  return freshness < STALE_DECAY ? "medium" : raw;
}

/** Subfleet cold-start install rate: all we know with no usable history. */
function coldPrior(flightNumber: string, config: ModelConfig): number {
  const fleet = uaSubfleet(flightNumber);
  return fleet === "express"
    ? config.expressColdPrior
    : fleet === "mainline"
      ? config.mainlineColdPrior
      : (config.expressColdPrior + config.mainlineColdPrior) / 2;
}

function coldPrediction(flightNumber: string, config: ModelConfig): Prediction {
  return {
    flight_number: flightNumber,
    probability: coldPrior(flightNumber, config),
    confidence: "low",
    method: `fleet_prior_${uaSubfleet(flightNumber)}` as PredictionMethod,
    n_observations: 0,
    n_recent_observations: 0,
  };
}

/**
 * ADS-B tail draws in the per-flight history (PREDICTOR_ADSB_DRAWS=off opts
 * out). The verification log only holds departures the verifier chose to
 * check, which over-samples Starlink tails: mixed mainline flights read 50-65%
 * when the tails they actually draw are 0-13%. The backtest behind the default
 * is `--backtest --windows=`, scored on ADS-B departures.
 */
const ADSB_DRAWS_DEFAULT: "on" | "off" = "on";
export const adsbDrawsEnabled = (): boolean =>
  (process.env.PREDICTOR_ADSB_DRAWS ?? ADSB_DRAWS_DEFAULT) !== "off";

/** A logged check this close to an ADS-B departure is the same departure. */
const ADSB_LOG_DEDUP_SEC = 12 * 3600;
/** With this many unbiased draws, the log's selection bias costs more than its
 * extra sample is worth, so its draws count half. */
const ADSB_DOMINANT_DRAWS = 5;
const LOG_WEIGHT_UNDER_ADSB = 0.5;
const ADSB_DRAW_WINDOW_DAYS = 90;
export const RECENT_OBSERVATION_DAYS = 30;

type FlightEvidence = {
  mix: Map<string, number>;
  s: number;
  n: number;
  raw: number;
  adsbN: number;
  recent: number;
  /** The newest draw (unix seconds). */
  last: number;
  /** Some draw's tail is on no roster, so its type isn't in `mix`. */
  untyped: boolean;
};

type KeptDraw = { t: number; type: string; starlink: number };

/** A built model: the odds served, and for the replay the figure before the
 * swap pool moved it (the same for a number it leaves alone). */
type PredictModel = {
  predict: (flightNumber: string) => Prediction;
  raw: (flightNumber: string) => number;
  drawn: (flightNumber: string) => Drawn | null;
};

/** What the odds of a number with a history rest on, in brief. */
interface Drawn {
  /** The newest draw (unix seconds). */
  last: number;
  /** The one type every draw was of; null for several, or where one isn't known. */
  only: string | null;
}

/**
 * The type-aware predictor (see the file header). Returns null when the
 * roster is empty, so the caller falls back to the legacy model.
 *
 * `adsbDraws` null is the log-only model. For a flight with ADS-B draws, its
 * log draws also enter the family mix decayed, the way s/n decay: at full
 * weight a January 737-800 draw kept setting the family prior long after the
 * route moved to MAX metal. Only then — decaying the mix of a log-only flight
 * measured worse (ADS-B Brier 0.1280 -> 0.1329 at T=Aug15).
 */
function buildTypeAwarePredict(
  trainObs: Observation[],
  config: ModelConfig,
  roster: FleetRosterEntry[],
  adsbDraws: readonly AdsbFlightDraw[] | null = null,
  scope = "UA"
): PredictModel | null {
  if (roster.length === 0) return null;

  // Newest observation per tail = its point-in-time status; anchoring the
  // decay there keeps backtests honest with no extra plumbing.
  let anchor = 0;
  const tailLatest = new Map<string, { at: number; starlink: number }>();
  for (const obs of trainObs) {
    if (obs.checked_at > anchor) anchor = obs.checked_at;
    if (!obs.tail_number) continue;
    const cur = tailLatest.get(obs.tail_number);
    if (!cur || obs.checked_at >= cur.at) {
      tailLatest.set(obs.tail_number, { at: obs.checked_at, starlink: obs.has_starlink });
    }
  }

  // Types collapse to families so spelling variants of one airframe share a
  // bucket; the roster's verified_wifi (derived from these same log rows, so
  // never fresher) only covers tails the training window never observed.
  const tails = new Map<string, { type: string; starlink: number }>();
  for (const r of roster) {
    tails.set(r.tail_number, {
      type: normalizeAircraftType(r.aircraft_type),
      starlink: tailLatest.get(r.tail_number)?.starlink ?? (r.verified_wifi === "Starlink" ? 1 : 0),
    });
  }

  // Penetration per family, over the whole roster.
  const typePen = new Map<string, { s: number; n: number }>();
  for (const t of tails.values()) {
    const agg = typePen.get(t.type) ?? { s: 0, n: 0 };
    agg.s += t.starlink;
    agg.n += 1;
    typePen.set(t.type, agg);
  }

  // ADS-B runs ahead of the log, so a draw newer than the anchor counts as
  // fresh — never as more than one draw.
  const decay = (t: number) => 0.5 ** (Math.max(0, anchor - t) / 86400 / ASSIGNMENT_HALF_LIFE_DAYS);
  const adsbByFlight = keptAdsbDraws(trainObs, tails, adsbDraws ?? []);
  // Counted back from the newest data of either kind, so that flights over a
  // month old are never "recent" while the other kind has newer ones.
  let newest = anchor;
  for (const d of adsbDraws ?? []) if (d.first_seen > newest) newest = d.first_seen;
  const recentSince = newest - RECENT_OBSERVATION_DAYS * 86400;

  const flights = new Map<string, FlightEvidence>();
  const evidenceFor = (flightNumber: string): FlightEvidence => {
    let f = flights.get(flightNumber);
    if (!f) {
      f = {
        mix: new Map(),
        s: 0,
        n: 0,
        raw: 0,
        adsbN: 0,
        recent: 0,
        last: 0,
        untyped: false,
      };
      flights.set(flightNumber, f);
    }
    return f;
  };

  // Per flight number: the family mix of its tail draws, plus the
  // recency-weighted draws whose tail carries Starlink NOW.
  for (const obs of trainObs) {
    // A tail missing from the roster still has a known current status from
    // the log — only its family is unknown, so it just doesn't feed the mix.
    const tail = tails.get(obs.tail_number);
    const starlink = tail?.starlink ?? tailLatest.get(obs.tail_number)?.starlink;
    if (starlink === undefined) continue;
    const f = evidenceFor(obs.flight_number);
    const adsbCount = adsbByFlight.get(obs.flight_number)?.length ?? 0;
    const w =
      decay(obs.checked_at) * (adsbCount >= ADSB_DOMINANT_DRAWS ? LOG_WEIGHT_UNDER_ADSB : 1);
    if (tail) f.mix.set(tail.type, (f.mix.get(tail.type) ?? 0) + (adsbCount > 0 ? w : 1));
    else f.untyped = true;
    f.last = Math.max(f.last, obs.checked_at);
    f.s += starlink * w;
    f.n += w;
    f.raw += 1;
    if (obs.checked_at >= recentSince) f.recent += 1;
  }

  for (const [flightNumber, draws] of adsbByFlight) {
    const f = evidenceFor(flightNumber);
    for (const d of draws) {
      const w = decay(d.t);
      f.mix.set(d.type, (f.mix.get(d.type) ?? 0) + w);
      f.s += d.starlink * w;
      f.n += w;
      f.adsbN += 1;
      f.last = Math.max(f.last, d.t);
      if (d.t >= recentSince) f.recent += 1;
    }
  }

  // Every departure seen feeds the pool, not only those the log lacks.
  const poolOf =
    scope === "UA" && adsbDraws?.length
      ? adsbPools(
          adsbDraws,
          (tail) => {
            const t = tails.get(tail);
            return t && { family: t.type, equipped: t.starlink === 1 };
          },
          newest
        ).poolOf
      : null;

  // Everything is determined at build time, so predict is a lookup.
  // Confidence reflects the DECAYED evidence weight: six draws from months
  // ago back the number far less than six from this week.
  const predictions = new Map<string, Prediction>();
  const raws = new Map<string, number>();
  for (const [flightNumber, f] of flights) {
    let prior = coldPrior(flightNumber, config);
    let mixWeight = 0;
    let mixStarlink = 0;
    for (const [type, weight] of f.mix) {
      const pen = typePen.get(type);
      mixWeight += weight;
      mixStarlink += weight * (pen ? pen.s / pen.n : 0);
    }
    if (mixWeight > 0) prior = mixStarlink / mixWeight;
    const draws = f.raw + f.adsbN;
    const raw = smoothedRate(f.s, f.n, prior, config.priorStrength);
    raws.set(flightNumber, raw);
    const pred: Prediction = {
      flight_number: flightNumber,
      probability:
        poolOf && swapPooled(scope, flightNumber) ? withSwapPool(raw, f.mix, poolOf) : raw,
      confidence: decayedConfidence(f.n, draws, config.priorStrength),
      method: "flight_history_smoothed",
      n_observations: draws,
      n_recent_observations: f.recent,
    };
    numberPriced.add(pred);
    predictions.set(flightNumber, pred);
  }

  const predict = (flightNumber: string): Prediction =>
    predictions.get(flightNumber) ?? coldPrediction(flightNumber, config);
  return {
    predict,
    raw: (flightNumber) => raws.get(flightNumber) ?? predict(flightNumber).probability,
    drawn: (flightNumber) => {
      const f = flights.get(flightNumber);
      if (!f) return null;
      const [only = null, second] = f.mix.keys();
      return { last: f.last, only: f.untyped || second !== undefined ? null : only };
    },
  };
}

/**
 * ADS-B draws the model may count, per flight number. The roster filter is
 * load-bearing: SkyWest, Republic and Air Wisconsin fly the same callsign
 * numbers for Delta, American and Alaska, and only a United tail makes
 * SKW5xxx mean UA5xxx. A draw the log already holds is dropped so one
 * departure is never counted twice.
 */
function keptAdsbDraws(
  trainObs: readonly Observation[],
  tails: ReadonlyMap<string, { type: string; starlink: number }>,
  adsbDraws: readonly AdsbFlightDraw[]
): Map<string, KeptDraw[]> {
  const kept = new Map<string, KeptDraw[]>();
  if (adsbDraws.length === 0) return kept;
  const logTimes = new Map<string, number[]>();
  for (const obs of trainObs) {
    const key = `${obs.flight_number}|${obs.tail_number}`;
    const list = logTimes.get(key);
    if (list) list.push(obs.checked_at);
    else logTimes.set(key, [obs.checked_at]);
  }
  for (const d of adsbDraws) {
    const tail = tails.get(d.tail_number);
    if (!tail) continue;
    const logged = logTimes.get(`${d.flight_number}|${d.tail_number}`);
    const alreadyLogged = logged?.some(
      (t) => t >= d.first_seen - ADSB_LOG_DEDUP_SEC && t <= d.last_seen + ADSB_LOG_DEDUP_SEC
    );
    if (alreadyLogged) continue;
    const list = kept.get(d.flight_number);
    const draw = { t: d.first_seen, type: tail.type, starlink: tail.starlink };
    if (list) list.push(draw);
    else kept.set(d.flight_number, [draw]);
  }
  return kept;
}

/** The pre-roster model: per-flight-number rate smoothed toward a subfleet prior. */
function buildLegacyPredict(
  trainObs: Observation[],
  config: ModelConfig
): (flightNumber: string) => Prediction {
  const anchor = trainObs.reduce((m, o) => Math.max(m, o.checked_at), 0);
  const recentSince = anchor - RECENT_OBSERVATION_DAYS * 86400;
  const flightStats = new Map<string, { nStarlink: number; n: number; recent: number }>();
  for (const obs of trainObs) {
    const cur = flightStats.get(obs.flight_number) || { nStarlink: 0, n: 0, recent: 0 };
    cur.nStarlink += obs.has_starlink;
    cur.n += 1;
    if (obs.checked_at >= recentSince) cur.recent += 1;
    flightStats.set(obs.flight_number, cur);
  }

  return (flightNumber: string): Prediction => {
    const stats = flightStats.get(flightNumber);
    if (!stats || stats.n === 0) return coldPrediction(flightNumber, config);

    // Has history — smooth toward log-conditional rate (not fleet rate),
    // since the log is biased toward Starlink-suspected planes
    const fleet = uaSubfleet(flightNumber);
    const smoothPrior =
      fleet === "express"
        ? config.expressSmoothingPrior
        : fleet === "mainline"
          ? config.mainlineSmoothingPrior
          : (config.expressSmoothingPrior + config.mainlineSmoothingPrior) / 2;
    return {
      flight_number: flightNumber,
      probability: smoothedRate(stats.nStarlink, stats.n, smoothPrior, config.priorStrength),
      confidence: confidenceFor(stats.n),
      method: "flight_history_smoothed",
      n_observations: stats.n,
      n_recent_observations: stats.recent,
    };
  };
}

/**
 * Build a prediction model from training observations.
 * Returns a predict() function that takes a flight_number and returns probability.
 * `scope` is the reader's airline: only United mainline numbers are swap-pooled.
 */
export function buildModel(
  trainObs: Observation[],
  config: ModelConfig = DEFAULT_CONFIG,
  roster: FleetRosterEntry[] = [],
  adsbDraws: readonly AdsbFlightDraw[] | null = null,
  scope = "UA"
): PredictModel {
  const typeAware = buildTypeAwarePredict(trainObs, config, roster, adsbDraws, scope);
  if (typeAware) return typeAware;
  const predict = buildLegacyPredict(trainObs, config);
  return {
    predict,
    raw: (flightNumber) => predict(flightNumber).probability,
    drawn: () => null,
  };
}

// ============================================================================
// Evaluation
// ============================================================================

interface EvalResult {
  n: number;
  accuracy: number; // threshold=0.5
  brierScore: number; // lower is better, 0=perfect, 0.25=chance
  logLoss: number; // lower is better
  baseRateAccuracy: number; // accuracy if we just predict majority class
  calibration: Array<{ bucket: string; predicted: number; actual: number; n: number }>;
  byMethod: Array<{ method: string; n: number; accuracy: number; brier: number }>;
}

function evaluate(predictions: Array<{ pred: Prediction; actual: number }>): EvalResult {
  const n = predictions.length;
  if (n === 0) {
    return {
      n: 0,
      accuracy: 0,
      brierScore: 0,
      logLoss: 0,
      baseRateAccuracy: 0,
      calibration: [],
      byMethod: [],
    };
  }

  // Accuracy @ 0.5 threshold
  let correct = 0;
  let brierSum = 0;
  let logLossSum = 0;
  let actualPositives = 0;

  for (const { pred, actual } of predictions) {
    const p = pred.probability;
    if ((p >= 0.5 ? 1 : 0) === actual) correct++;
    brierSum += (p - actual) ** 2;
    // Clip for log loss stability
    const pc = Math.min(Math.max(p, 0.001), 0.999);
    logLossSum += actual === 1 ? -Math.log(pc) : -Math.log(1 - pc);
    if (actual === 1) actualPositives++;
  }

  const baseRate = actualPositives / n;
  // Base rate accuracy = always predict majority class
  const baseRateAccuracy = Math.max(baseRate, 1 - baseRate);

  // Calibration: bucket predictions, compare predicted vs actual rate
  const buckets = [
    [0, 0.1],
    [0.1, 0.3],
    [0.3, 0.5],
    [0.5, 0.7],
    [0.7, 0.9],
    [0.9, 1.01],
  ];
  const calibration = buckets.map(([lo, hi]) => {
    const inBucket = predictions.filter((p) => p.pred.probability >= lo && p.pred.probability < hi);
    if (inBucket.length === 0) {
      return { bucket: `[${lo.toFixed(1)},${hi.toFixed(1)})`, predicted: 0, actual: 0, n: 0 };
    }
    const avgPred = inBucket.reduce((s, p) => s + p.pred.probability, 0) / inBucket.length;
    const avgActual = inBucket.reduce((s, p) => s + p.actual, 0) / inBucket.length;
    return {
      bucket: `[${lo.toFixed(1)},${hi.toFixed(1)})`,
      predicted: avgPred,
      actual: avgActual,
      n: inBucket.length,
    };
  });

  // By method
  const methods = [...new Set(predictions.map((p) => p.pred.method))];
  const byMethod = methods.map((m) => {
    const subset = predictions.filter((p) => p.pred.method === m);
    const mCorrect = subset.filter((p) => (p.pred.probability >= 0.5 ? 1 : 0) === p.actual).length;
    const mBrier = subset.reduce((s, p) => s + (p.pred.probability - p.actual) ** 2, 0);
    return {
      method: m,
      n: subset.length,
      accuracy: mCorrect / subset.length,
      brier: mBrier / subset.length,
    };
  });

  return {
    n,
    accuracy: correct / n,
    brierScore: brierSum / n,
    logLoss: logLossSum / n,
    baseRateAccuracy,
    calibration,
    byMethod,
  };
}

// ============================================================================
// Data loading
// ============================================================================

/**
 * Fleet-penetration priors from getFleetStats() — same definition the UI shows,
 * so a user cross-checking a "low" prediction against the homepage % sees the
 * same number. meta.*Starlink is the raw sheet claim (includes verified
 * mismatches) and overcounts.
 */
export function loadFleetPriors(reader: ScopedReader): { express: number; mainline: number } {
  const stats = reader.getFleetStats();
  // Null = hub scope: no per-airline subfleet split exists. Use the
  // cross-airline penetration rate as both priors — a real aggregate, never
  // one airline's stats standing in for the hub's.
  if (stats === null) {
    const rate =
      aggregatePenetration(reader.getPerAirlineStats()).rate ?? DEFAULT_CONFIG.mainlineColdPrior;
    return { express: rate, mainline: rate };
  }
  return {
    express:
      stats.express.total > 0
        ? stats.express.starlink / stats.express.total
        : DEFAULT_CONFIG.expressColdPrior,
    mainline:
      stats.mainline.total > 0
        ? stats.mainline.starlink / stats.mainline.total
        : DEFAULT_CONFIG.mainlineColdPrior,
  };
}

// ============================================================================
// Backtest
// ============================================================================

export function backtest(
  dbPath: string,
  holdoutHours = 48,
  config: ModelConfig = DEFAULT_CONFIG
): EvalResult {
  const db = new Database(dbPath, { readonly: true });
  const reader = createReaderFactory(db)("UA");
  // Anchor to MAX(checked_at), not wall-clock — against frozen snapshots,
  // wall-clock would shrink or erase the holdout window.
  const allObs = reader.getVerificationObservations();
  const anchor =
    allObs.reduce((m, o) => Math.max(m, o.checked_at), 0) || Math.floor(Date.now() / 1000);
  const cutoff = anchor - holdoutHours * 3600;

  const trainObs = allObs.filter((o) => o.checked_at < cutoff);
  const testObs = allObs.filter((o) => o.checked_at >= cutoff);

  const roster = censusRoster(reader);
  const derivedConfig = deriveConfig(reader, trainObs, config, roster);
  const draws = reader.getAdsbFlightDraws(cutoff - ADSB_DRAW_WINDOW_DAYS * 86400);
  const { predict } = buildModel(
    trainObs,
    derivedConfig,
    roster,
    adsbDrawsEnabled() ? draws.filter((d) => d.first_seen < cutoff) : null
  );

  const predictions = testObs.map((obs) => ({
    pred: predict(obs.flight_number),
    actual: obs.has_starlink,
  }));
  const adsbTest = labelAdsbDraws(
    draws.filter((d) => d.first_seen >= cutoff),
    allObs
  );
  const adsbScored = adsbTest.labeled.map(({ draw, actual }) => ({
    pred: predict(draw.flight_number),
    actual,
    subfleet: uaSubfleet(draw.flight_number),
  }));

  db.close();

  const result = evaluate(predictions);

  console.log(`\n=== Backtest: holdout=${holdoutHours}h ===`);
  console.log(`Train: ${trainObs.length} obs | Test: ${testObs.length} obs`);
  // Zero observations used to print "Accuracy: 0.0%" and "Brier score: 0.0000",
  // which look like measurements. Fail loudly instead.
  if (testObs.length === 0 || trainObs.length === 0) {
    console.error(
      "\nNO DATA: the train or test split is empty — nothing was measured. " +
        "Point --db at a populated database.\n"
    );
    process.exit(2);
  }
  console.log(
    `Smoothing priors: express=${derivedConfig.expressSmoothingPrior.toFixed(3)}, mainline=${derivedConfig.mainlineSmoothingPrior.toFixed(3)}`
  );
  console.log(
    `Cold-start priors: express=${derivedConfig.expressColdPrior.toFixed(3)}, mainline=${derivedConfig.mainlineColdPrior.toFixed(3)}`
  );
  console.log(
    `\nAccuracy: ${(result.accuracy * 100).toFixed(1)}% (base rate: ${(result.baseRateAccuracy * 100).toFixed(1)}%)`
  );
  console.log(`Brier score: ${result.brierScore.toFixed(4)} (lower=better, 0.25=chance)`);
  console.log(`Log loss: ${result.logLoss.toFixed(4)}`);

  console.log("\nCalibration (predicted vs actual Starlink rate):");
  for (const c of result.calibration) {
    if (c.n > 0) {
      const bar = "█".repeat(Math.round(c.actual * 20));
      console.log(
        `  ${c.bucket} n=${String(c.n).padStart(4)} pred=${c.predicted.toFixed(3)} actual=${c.actual.toFixed(3)} ${bar}`
      );
    }
  }

  console.log("\nBy prediction method:");
  for (const m of result.byMethod) {
    console.log(
      `  ${m.method.padEnd(30)} n=${String(m.n).padStart(4)} acc=${(m.accuracy * 100).toFixed(1)}% brier=${m.brier.toFixed(4)}`
    );
  }

  console.log(
    `\nADS-B test set (the log is Starlink-biased; this is what flew), ADS-B draws ${adsbDrawsEnabled() ? "on" : "off"}, ${adsbTest.dropped} unlabeled dropped:`
  );
  if (adsbScored.length === 0) console.log("  none — no adsb_flight_draws after the cutoff");
  printWindowArm({
    arm: adsbDrawsEnabled() ? "adsb_draws" : "log_only",
    log: bySubfleet(
      testObs.map((o, i) => ({ ...predictions[i], subfleet: uaSubfleet(o.flight_number) }))
    ),
    adsb: bySubfleet(adsbScored),
    adsbCalibration: evaluate(adsbScored).calibration,
    adsbDropped: adsbTest.dropped,
  });

  return result;
}

// ============================================================================
// ADS-B test set
// ============================================================================
//
// The verification log is a biased test set: it holds the departures the
// verifier chose to check, ~65% Starlink against ~41% in real traffic, so it
// rewards models that over-predict and cannot see cold-prior changes at all.
// ADS-B departures sample what actually flew.

/** Labels may borrow a later check, but only a near one. */
const ADSB_LABEL_LOOKAHEAD_SEC = 7 * 86400;
const BADGE_THRESHOLD = 0.8;

type ScoredDraw = { pred: Prediction; actual: number; subfleet: string };

/**
 * Label each draw by its tail's latest clean check at or before departure,
 * else the earliest within ADSB_LABEL_LOOKAHEAD_SEC after, else drop it —
 * falling back to 0 would bias the set toward negatives.
 */
export function labelAdsbDraws(
  draws: readonly AdsbFlightDraw[],
  observations: readonly Observation[]
): { labeled: Array<{ draw: AdsbFlightDraw; actual: number }>; dropped: number } {
  const byTail = new Map<string, Array<{ at: number; starlink: number }>>();
  for (const o of observations) {
    if (!o.tail_number) continue;
    const list = byTail.get(o.tail_number) ?? [];
    list.push({ at: o.checked_at, starlink: o.has_starlink });
    byTail.set(o.tail_number, list);
  }
  for (const list of byTail.values()) list.sort((a, b) => a.at - b.at);

  const labeled: Array<{ draw: AdsbFlightDraw; actual: number }> = [];
  let dropped = 0;
  for (const draw of draws) {
    const checks = byTail.get(draw.tail_number);
    if (!checks) {
      dropped++;
      continue;
    }
    let lo = 0;
    let hi = checks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (checks[mid].at <= draw.first_seen) lo = mid + 1;
      else hi = mid;
    }
    const before = lo > 0 ? checks[lo - 1] : null;
    const after = lo < checks.length ? checks[lo] : null;
    const label =
      before ?? (after && after.at - draw.first_seen <= ADSB_LABEL_LOOKAHEAD_SEC ? after : null);
    if (!label) {
      dropped++;
      continue;
    }
    labeled.push({ draw, actual: label.starlink });
  }
  return { labeled, dropped };
}

function expectedCalibrationError(scored: ReadonlyArray<{ pred: Prediction; actual: number }>) {
  const bins = Array.from({ length: 10 }, () => ({ p: 0, y: 0, n: 0 }));
  for (const { pred, actual } of scored) {
    const b = bins[Math.min(9, Math.floor(pred.probability * 10))];
    b.p += pred.probability;
    b.y += actual;
    b.n += 1;
  }
  const n = scored.length;
  return n === 0 ? 0 : bins.reduce((e, b) => e + (b.n ? Math.abs(b.p - b.y) : 0), 0) / n;
}

/** The Chrome extension's general badge rule: p ≥ 0.8 and a confidence it will show.
 * One United mainline flight's own odds show from 0.6 there (badgeBar in lib.js); not scored here. */
function badgeStats(scored: readonly ScoredDraw[]) {
  let badged = 0;
  let badgedTrue = 0;
  let positives = 0;
  for (const { pred, actual } of scored) {
    positives += actual;
    if (pred.probability >= BADGE_THRESHOLD && pred.confidence !== "low") {
      badged++;
      badgedTrue += actual;
    }
  }
  return {
    badged,
    precision: badged ? badgedTrue / badged : 0,
    recall: positives ? badgedTrue / positives : 0,
  };
}

export interface SplitMetrics {
  n: number;
  baseRate: number;
  brier: number;
  logLoss: number;
  ece: number;
  badgePrecision: number;
  badgeRecall: number;
  badged: number;
}

function splitMetrics(scored: readonly ScoredDraw[]): SplitMetrics {
  const r = evaluate([...scored]);
  const b = badgeStats(scored);
  return {
    n: r.n,
    baseRate: r.n ? scored.reduce((s, x) => s + x.actual, 0) / r.n : 0,
    brier: r.brierScore,
    logLoss: r.logLoss,
    ece: expectedCalibrationError(scored),
    badgePrecision: b.precision,
    badgeRecall: b.recall,
    badged: b.badged,
  };
}

export interface WindowArmResult {
  arm: "log_only" | "adsb_draws";
  log: Record<"all" | "mainline" | "express", SplitMetrics>;
  adsb: Record<"all" | "mainline" | "express", SplitMetrics>;
  adsbCalibration: EvalResult["calibration"];
  adsbDropped: number;
}

const bySubfleet = (scored: readonly ScoredDraw[]) => ({
  all: splitMetrics(scored),
  mainline: splitMetrics(scored.filter((s) => s.subfleet === "mainline")),
  express: splitMetrics(scored.filter((s) => s.subfleet === "express")),
});

/**
 * Train strictly before `cutoff`, score the next `testDays` on both test
 * sets. `configOverride` lands after deriveConfig, so a caller can replay an
 * older prior against the same split.
 */
export function backtestWindow(
  reader: ScopedReader,
  cutoff: number,
  testDays: number,
  arm: WindowArmResult["arm"],
  configOverride: Partial<ModelConfig> = {}
): WindowArmResult {
  const testEnd = cutoff + testDays * 86400;
  const allObs = reader.getVerificationObservations();
  const trainObs = allObs.filter((o) => o.checked_at < cutoff);
  const allDraws = reader.getAdsbFlightDraws(cutoff - ADSB_DRAW_WINDOW_DAYS * 86400);
  const trainDraws = arm === "adsb_draws" ? allDraws.filter((d) => d.first_seen < cutoff) : null;
  const roster = censusRoster(reader);
  const config = { ...deriveConfig(reader, trainObs, DEFAULT_CONFIG, roster), ...configOverride };
  const { predict } = buildModel(trainObs, config, roster, trainDraws);

  const logScored = allObs
    .filter((o) => o.checked_at >= cutoff && o.checked_at < testEnd)
    .map((o) => ({
      pred: predict(o.flight_number),
      actual: o.has_starlink,
      subfleet: uaSubfleet(o.flight_number),
    }));
  const { labeled, dropped } = labelAdsbDraws(
    allDraws.filter((d) => d.first_seen >= cutoff && d.first_seen < testEnd),
    allObs
  );
  const adsbScored = labeled.map(({ draw, actual }) => ({
    pred: predict(draw.flight_number),
    actual,
    subfleet: uaSubfleet(draw.flight_number),
  }));
  return {
    arm,
    log: bySubfleet(logScored),
    adsb: bySubfleet(adsbScored),
    adsbCalibration: evaluate(adsbScored).calibration,
    adsbDropped: dropped,
  };
}

function printWindowArm(r: WindowArmResult) {
  const row = (set: string, split: string, m: SplitMetrics) =>
    console.log(
      `  ${r.arm.padEnd(10)} ${set.padEnd(4)} ${split.padEnd(8)} n=${String(m.n).padStart(6)} base=${m.baseRate.toFixed(3)} brier=${m.brier.toFixed(4)} logloss=${m.logLoss.toFixed(4)} ece=${m.ece.toFixed(4)} badge(p>=0.8,!low) n=${String(m.badged).padStart(5)} prec=${(m.badgePrecision * 100).toFixed(2)}% recall=${(m.badgeRecall * 100).toFixed(1)}%`
    );
  for (const split of ["all", "mainline", "express"] as const) row("adsb", split, r.adsb[split]);
  for (const split of ["all", "mainline", "express"] as const) row("log", split, r.log[split]);
  console.log(`  ${r.arm} ADS-B calibration (dropped unlabeled: ${r.adsbDropped}):`);
  for (const c of r.adsbCalibration) {
    if (c.n > 0) {
      console.log(
        `    ${c.bucket} n=${String(c.n).padStart(6)} pred=${c.predicted.toFixed(3)} actual=${c.actual.toFixed(3)}`
      );
    }
  }
}

/** Rolling-origin backtest over explicit cutoffs, both arms side by side. */
export function backtestWindows(
  dbPath: string,
  cutoffs: readonly number[],
  testDays = 7
): Array<{ cutoff: number; arms: WindowArmResult[] }> {
  const db = new Database(dbPath, { readonly: true });
  const reader = createReaderFactory(db)("UA");
  const out: Array<{ cutoff: number; arms: WindowArmResult[] }> = [];
  for (const cutoff of cutoffs) {
    console.log(
      `\n=== Window: train < ${new Date(cutoff * 1000).toISOString().slice(0, 10)}, test next ${testDays}d ===`
    );
    const arms = (["log_only", "adsb_draws"] as const).map((arm) =>
      backtestWindow(reader, cutoff, testDays, arm)
    );
    for (const a of arms) printWindowArm(a);
    out.push({ cutoff, arms });
  }
  db.close();
  return out;
}

/**
 * Derive a ModelConfig by computing log-conditional smoothing priors from
 * observations and loading cold-start priors from the meta table.
 * Shared by backtest() and buildProductionModel().
 */
function deriveConfig(
  reader: ScopedReader,
  trainObs: Observation[],
  base: ModelConfig = DEFAULT_CONFIG,
  roster: readonly FleetRosterEntry[] = []
): ModelConfig {
  // Derive smoothing priors from log-conditional rates. Exclude 5-digit flight
  // numbers (ferry/repositioning, ~3.5% of obs, all zero-Starlink) so they don't
  // poison the mainline prior — they're not revenue flights.
  const byFleet = { express: { s: 0, t: 0 }, mainline: { s: 0, t: 0 } };
  for (const obs of trainObs) {
    const numMatch = obs.flight_number.match(/(\d+)$/);
    if (numMatch && numMatch[1].length > 4) continue;
    const f = uaSubfleet(obs.flight_number);
    if (f === "express" || f === "mainline") {
      byFleet[f].s += obs.has_starlink;
      byFleet[f].t += 1;
    }
  }

  const logRate = {
    express:
      byFleet.express.t > 0 ? byFleet.express.s / byFleet.express.t : base.expressSmoothingPrior,
    mainline:
      byFleet.mainline.t > 0
        ? byFleet.mainline.s / byFleet.mainline.t
        : base.mainlineSmoothingPrior,
  };
  const fleetRate = loadFleetPriors(reader);

  return {
    ...base,
    // Express smoothing: log-conditional rate is correct (~0.76). The log
    // over-samples Starlink-suspected planes by design.
    expressSmoothingPrior: logRate.express,
    // Mainline smoothing: use the FLEET rate (~0.018) as a floor. The raw
    // log-conditional rate (~0.001) collapses predictions below the true install
    // rate because mainline planes entering the log were checked early (before
    // they had Starlink). Using fleetRate prevents "0.0005" predictions when
    // actual is "0.015". Backtested: ECE -30% with this change.
    mainlineSmoothingPrior: Math.max(logRate.mainline, fleetRate.mainline),
    // Express cold start: EXPRESS_COLD_PRIOR_FALLBACK was measured on the
    // census (type-aware) model's cold path. Without a census — the hub, or a
    // UA fleet table fleet-sync hasn't filled — the legacy model keeps its
    // blend of the fleet rate and the log-conditional rate.
    expressColdPrior:
      roster.length > 0
        ? EXPRESS_COLD_PRIOR_FALLBACK
        : 0.5 * fleetRate.express + 0.5 * logRate.express,
    mainlineColdPrior: fleetRate.mainline,
  };
}

// ============================================================================
// Cached model for production use (rebuilt at most hourly)
// ============================================================================

// Keyed by reader IDENTITY, not by scope: createReaderFactory hands out one
// frozen reader per (Database, scope), so this is still one model per scope in
// production (a single Database per process) while a reader over a different
// Database — a test fixture, a script's own handle — can never be served a
// model trained on someone else's rows. An hour matches the scrape cadence.
const modelMemo = perOwner<ScopedReader, ReturnType<typeof memo<ProductionModel>>>(() =>
  memo<ProductionModel>({ ttlSec: 3600, maxEntries: 1 })
);

/**
 * The type-aware model needs united_fleet to be a CENSUS, not a sample — a
 * partial roster gives biased per-type penetration. minFleetSanity is the same
 * completeness floor fleet-sync enforces on this table, so the two stay coupled.
 */
function censusRoster(reader: ScopedReader): FleetRosterEntry[] {
  if (reader.scope === "ALL") return [];
  const roster = reader.getOddsRoster();
  return roster.length >= AIRLINES[reader.scope].minFleetSanity ? roster : [];
}

type ProductionModel = Pick<PredictModel, "predict" | "drawn"> & {
  outside: ReadonlyMap<string, OutsideOperator>;
};

function buildProductionModel(reader: ScopedReader): ProductionModel {
  const trainObs = reader.getVerificationObservations();
  const roster = censusRoster(reader);
  const config = deriveConfig(reader, trainObs, DEFAULT_CONFIG, roster);
  const draws = adsbDrawsEnabled()
    ? reader.getAdsbFlightDraws(Math.floor(Date.now() / 1000) - ADSB_DRAW_WINDOW_DAYS * 86400)
    : null;
  const { predict, drawn } = buildModel(trainObs, config, roster, draws, reader.scope);
  const outside = reader.getOutsideOperators();
  return {
    // A history of the number's own, however short, comes before the operator on file.
    predict: (fn) => {
      const pred = predict(fn);
      return pred.n_observations === 0 && outside.has(fn)
        ? { ...pred, probability: 0, confidence: "medium" }
        : pred;
    },
    drawn,
    outside,
  };
}

/**
 * Predict Starlink probability for a flight number.
 * Caches the model per reader for an hour to avoid reloading 12k+ rows per call.
 */
export function predictFlight(reader: ScopedReader, flightNumber: string): Prediction {
  return productionModel(reader).predict(flightNumber);
}

const productionModel = (reader: ScopedReader): ProductionModel =>
  modelMemo(reader)("model", () => buildProductionModel(reader));

/** When the newest departure or check behind the number's own history was made. */
export const newestDraw = (reader: ScopedReader, flightNumber: string): number | null =>
  productionModel(reader).drawn(flightNumber)?.last ?? null;

/**
 * The type outside the Starlink programme that alone flies the number, as far
 * as we know: every plane of its history was one, or, with no history, an
 * operator with nothing else is alone on file (`operator`). Null for any other.
 */
export function outsideType(
  reader: ScopedReader,
  flightNumber: string
): { family: string; operator?: OutsideOperator } | null {
  if (reader.scope === "ALL") return null;
  const { drawn, outside } = productionModel(reader);
  const history = drawn(flightNumber);
  if (history) {
    const { only } = history;
    return only && isOutsideProgramme(reader.scope, only) ? { family: only } : null;
  }
  const operator = outside.get(flightNumber);
  return operator ? { family: operator.family, operator } : null;
}

// ============================================================================
// Route-based prediction
// ============================================================================

/** Common fields across all prediction output shapes. */
type BasePrediction = Pick<
  Prediction,
  | "flight_number"
  | "probability"
  | "confidence"
  | "n_observations"
  | "n_planned"
  | "new_route_since"
  | "method"
>;

export interface RouteFlightPrediction extends BasePrediction {
  route: string; // e.g. "SFO-BOI"
  route_observations: number; // times this flight seen on this specific route
  /**
   * With both ends asked: flies the pair regularly (establishedOnLeg, as the
   * route board reads it); false for a number seen once (a diversion, a
   * one-off), which is listed after the regulars. Absent for a one-ended ask.
   */
  established?: boolean;
}

export interface RoutePrediction {
  origin: string | null;
  destination: string | null;
  flights: RouteFlightPrediction[];
  coverage_note: string;
}

/**
 * Predict Starlink probability for all flight numbers observed on a route.
 *
 * upcoming_flights only contains flights operated by tails in starlink_planes,
 * so with both ends given the pair's logged nonstops on every aircraft (the
 * route board's) are added. One end alone reads upcoming_flights only: a route
 * no Starlink-equipped plane flies returns empty.
 *
 * Use origin alone ("flights from SFO"), destination alone ("flights to EWR"),
 * or both for a specific route.
 */
export function predictRoute(
  reader: ScopedReader,
  origin: string | null,
  destination: string | null
): RoutePrediction {
  const orig = origin?.toUpperCase().trim() || null;
  const dest = destination?.toUpperCase().trim() || null;

  if (!orig && !dest) {
    return {
      origin: orig,
      destination: dest,
      flights: [],
      coverage_note: "No origin or destination specified.",
    };
  }

  const routeFlights = reader.getRouteFlights(orig, dest);

  // Predict each (upcoming_flights stores SKW/OO/UAL/etc, predictor wants UA####)
  // De-dupe by normalized flight number, keeping highest route_obs
  const seen = new Map<string, RouteFlightPrediction>();
  for (const rf of routeFlights) {
    const normalized = uaPrefix(rf.flight_number);
    const existing = seen.get(normalized);
    if (existing && rf.route_obs <= existing.route_observations) continue;

    const pred = predictLegOrFlight(reader, normalized, rf.departure_airport, rf.arrival_airport);
    seen.set(normalized, {
      ...pred,
      route: `${rf.departure_airport}-${rf.arrival_airport}`,
      route_observations: rf.route_obs,
    });
  }

  // upcoming_flights holds only Starlink planes' next two days, so a pair's
  // other nonstops come from the route board's log of every aircraft: without
  // them SFO-EWR read "no direct Starlink flight" over eleven logged nonstops,
  // and EWR-LHR listed one of its four.
  const logged = orig && dest ? loggedDays(loggedNonstopLegs(reader, orig, dest)) : new Map();
  for (const [fn, days] of logged) {
    if (seen.has(fn)) continue;
    seen.set(fn, {
      ...predictLegOrFlight(reader, fn, orig as string, dest as string),
      route: `${orig}-${dest}`,
      route_observations: days,
    });
  }

  if (orig && dest) {
    for (const [fn, f] of seen) {
      f.established = establishedOnLeg(reader, fn, orig, dest, logged.get(fn) ?? 0);
    }
  }
  // Regulars first, then one-offs, as the route board lists them; odds within each.
  const oneOff = (f: RouteFlightPrediction) => (f.established === false ? 1 : 0);
  const flights = [...seen.values()].sort(
    (a, b) => oneOff(a) - oneOff(b) || b.probability - a.probability
  );

  const routeDesc = orig && dest ? `${orig}→${dest}` : orig ? `from ${orig}` : `to ${dest}`;
  const coverage_note =
    flights.length === 0
      ? `Route ${routeDesc} is UNOBSERVED — no Starlink-equipped aircraft has flown it in the observed history. Distinct from "0% observed": unobserved means no data. The fleet-prior baseline applies — mainline is materially lower than express; call get_fleet_stats for the current rates.`
      : logged.size > 0
        ? `Found ${flights.length} nonstop flight number(s) ${routeDesc} in the past week's departures on any aircraft and Starlink planes' coming ones. These probabilities reflect how often each flight number gets a Starlink plane assigned.`
        : `Found ${flights.length} flight number(s) ${routeDesc} operated by Starlink-equipped aircraft in our history. These probabilities reflect how often each flight number gets a Starlink plane assigned.`;

  return { origin: orig, destination: dest, flights, coverage_note };
}

// ============================================================================
// Route comparison (per-airline subfleet penetration on a nonstop)
// ============================================================================

export type RouteCompareKind = "type_rule" | "observed_single" | "observed_mixed" | "no_data";

/**
 * Per-subfleet penetration row. `synthetic` rows come from penetrationOverride
 * (tails counted under the operating carrier's roster) — they carry no
 * equipped/total, so printing counts on one is a type error, not a convention.
 */
export type SubfleetBreakdown = {
  key: string;
  label: string;
  hint?: string;
  pct: number;
} & (
  | { synthetic: true }
  | {
      synthetic: false;
      equipped: number;
      total: number;
      /** Set when the counts are the airline's own chart, not our roster;
       * `ourTotal` where our roster holds more of the type than it counts. */
      chart?: { asOf: string; ourTotal?: true };
    }
);

export interface RouteCompareResult {
  airline: string;
  name: string;
  shortName: string;
  accentColor: string;
  /** uiAccent(brand) — for text and bars on the dark hub page. */
  accentText: string;
  canonicalHost: string;
  routePlannerBase: string | null;
  kind: RouteCompareKind;
  /** Point value (or midpoint of [lo,hi] for observed_mixed) — sort key only,
   * and only where flightsAverage is absent. */
  probability: number;
  lo?: number;
  hi?: number;
  breakdown: SubfleetBreakdown[];
  reason: string;
  /**
   * Set on an observed_mixed pair where flights of one kind alone were seen
   * this week (or, with none this week, ever), the best-equipped: `reason`
   * says whether the other kind was seen earlier or only may fly it, and
   * routeOdds gives the share of the one seen. /api/compare-route leaves it out.
   */
  oneKindSeen?: true;
  /**
   * On a no_data pair with nonstops on record: none was seen this week, nor
   * any of the airline's Starlink planes on it, as `reason` says. The share of
   * a fleet none of whose Starlink planes flies the pair is no odds for it.
   */
  starlinkUnseen?: true;
  /**
   * The average odds of the airline's regular flights on the pair, in the
   * asked direction, and the sentence that says it (compareRouteByFlights).
   * Absent where a type rule answers, or where we know no regular flight.
   */
  flightsAverage?: number;
  flightsSummary?: string;
}

const fmt = (n: number) => n.toLocaleString("en-US");
const shortLabel = (s: string) => s.replace(/\s*Fleet$/i, "").trim();

function brand(cfg: AirlineConfig) {
  const site = siteForAirline(cfg.code, true);
  return {
    airline: cfg.code,
    name: cfg.name,
    shortName: cfg.shortName,
    accentColor: cfg.brand.accentColor,
    accentText: uiAccent(cfg.brand),
    canonicalHost: new URL(airlineHomeUrl(cfg.code)).host,
    // The chips here offer a connection, so null (no chip) where the site has
    // no planner, or one that plans none: Alaska's only lists a pair's nonstops.
    routePlannerBase:
      site?.features.routePlannerPage && cfg.flightHistoryModel
        ? `https://${site.canonicalHost}/route-planner`
        : null,
  };
}

/** Join prose fragments with exactly one terminal period each. */
export function joinSentences(...parts: Array<string | null | undefined | false>): string {
  return parts
    .map((p) => (p || "").trim())
    .filter(Boolean)
    .map((p) => (/[.!?]$/.test(p) ? p : `${p}.`))
    .join(" ");
}

/**
 * Penetration with a sentinel-free shape: synthetic (penetrationOverride)
 * rows have no roster denominator — the tails fly on another carrier's metal
 * (e.g. AS800-999 on Hawaiian A330/A321neo), so equipped/total don't exist
 * and the type forbids printing them.
 */
export type ResolvedPenetration =
  | { synthetic: true; pct: number }
  | {
      synthetic: false;
      equipped: number;
      total: number;
      pct: number;
      /** Set when the counts are the airline's own chart, not our roster;
       * `ourTotal` where our roster holds more of the type than it counts. */
      chart?: { asOf: string; ourTotal?: true };
    };

export function subfleetPenetration(
  pen: Map<string, SubfleetPenetration>,
  sf: SubfleetDef
): ResolvedPenetration | null {
  if (sf.penetrationOverride != null) {
    return { synthetic: true, pct: sf.penetrationOverride };
  }
  const p = pen.get(sf.key);
  return p ? { synthetic: false, ...p } : null;
}

// Below this many rostered tails, penetration is dominated by discovery bias:
// a roster fed only by the equipped-tail discovery pipeline is "100% equipped"
// by construction. Don't quote a number off it.
const MIN_PENETRATION_TOTAL = 5;

export type UnseenNumber = UnseenFlight & { flightNumber: string };

/**
 * Per-flight answer for carriers without a flight-history model
 * (cfg.flightHistoryModel === false). Registry-driven only — the UA-trained
 * predictor is never consulted. Phase-split carriers (families in both
 * confirmed and negative/rolling phases) get the split, never a blended
 * number; otherwise subfleet penetration; otherwise an honest no-model.
 */
export type CarrierPrediction =
  | {
      kind: "penetration";
      sf: SubfleetDef;
      pen: ResolvedPenetration;
      aircraft?: AircraftBasis;
      /** Set where the block's planes all have Starlink and we have no recent
       * record of the number: its lead is said in place of the yes. */
      unseen?: UnseenNumber;
    }
  | { kind: "type_split"; groups: { phase: WifiPhase; families: string[] }[] }
  // partner: the number is one partners fly (partner-numbers.ts), and none of
  // the airline's own planes was seen on it. The reason is the whole answer.
  | { kind: "no_model"; reason: string; aircraft?: AircraftBasis; partner?: true }
  // Community-source carriers (AF). Per programme type, never one blended
  // number: a flight number doesn't pin the type, and the types run from
  // "not started" to nearly done.
  // guideStale: the guide is past GUIDE_MARK_TTL_DAYS, so its non-Starlink
  // marks are history, not status (registry.ts has the policy).
  | {
      kind: "type_progress";
      types: TypeProgress[];
      guideUpdated: string | null;
      guideStale: boolean;
    }
  | {
      kind: "type_rate";
      type: TypeProgress;
      /** equipped/total; 0 for a retiring type; null when `ambiguous`. */
      share: number | null;
      /** A bare family the carrier splits (a plain "Boeing 777"): one row
       * per programme type, and no share. */
      ambiguous?: TypeProgress[];
      types: TypeProgress[];
      guideUpdated: string | null;
      guideStale: boolean;
    }
  // The two below come only from check-flight-core, which knows the
  // assigned tail; carrierPrediction never returns them.
  | {
      kind: "assigned_unconfirmed";
      tail: string;
      aircraftType: string | null;
      programLabel: string;
      /** null = the guide doesn't list this tail yet. */
      mark: GuideMark | null;
      guideUpdated: string | null;
      guideStale: boolean;
    }
  | { kind: "partner_operated"; tail: string }
  // An airline held by one dated statement of its own (cfg.statementRule):
  // the airline's word for the route asked about, never a share or odds.
  | { kind: "statement"; answer: StatementAnswer };

/** One aircraft our own data puts on a flight. */
export interface AircraftSighting {
  tail: string;
  aircraftType: string | null;
  /** Listed as equipped: the flight updater logs these on its own, so a log
   * holding them over-counts their type on the number. */
  equipped: boolean;
}

/**
 * Set on an answer the aircraft decided, where the flight number alone would
 * have said something else: the band's fixed answer withdrawn, or one type's
 * count in place of the band's blend.
 */
export interface AircraftBasis {
  /** "scheduled": the aircraft on the asked date. "logged": every departure
   * of the number the assignment log holds. */
  basis: "scheduled" | "logged";
  /** The one scheduled aircraft; null for a logged basis or several aircraft. */
  tail: string | null;
  aircraftType: string | null;
  /** The answer in prose, without the probability lead. */
  sentence: string;
  /** The one fact of `sentence` that a traveller choosing a day can use, for
   * the flight's undated page, which keeps the whole of it further down. With
   * a probability it is what stands beside the figure; without one it is the
   * whole answer. Absent where `sentence` is as short. No API sends it. */
  brief?: string;
  /** The sentence past the aircraft it names: what the counts say of it.
   * Set where one type's count prices the aircraft. */
  counted?: string;
  /** The airline's own dated count the answer rests on, if any. */
  count: QuotedCount | null;
}

/** A chart line as an answer quotes it: whose count, and of which aircraft. */
export type QuotedCount = AirlineTypeCount & {
  /** The airline's short name ("Alaska"). */
  airline: string;
  /** The type's short name ("787"). */
  aircraft: string;
};

export function typeShare(t: Pick<TypeProgress, "equipped" | "total" | "excluded">): number {
  return t.excluded || t.total === 0 ? 0 : t.equipped / t.total;
}

/** "Boeing 787-10" on a codeshare reaches AF's B787 key through the family
 * fallback, but AF flies only the 787-9, so that row says nothing about it. */
function namesUnflownVariant(cfg: AirlineConfig, aircraftType: string, key: string): boolean {
  const pinned = (cfg.programTypes ?? []).filter(([, k]) => k === key);
  return (
    pinned.length > 0 &&
    !pinned.some(([re]) => re.test(aircraftType)) &&
    /\d{3}-\d/.test(aircraftType)
  );
}

function communityPrediction(
  cfg: AirlineConfig,
  reader: ScopedReader,
  aircraftType: string | null | undefined,
  noModel: CarrierPrediction,
  nowMs: number
): CarrierPrediction {
  // Before the first guide sync every type would read "not started".
  const guideUpdated = reader.getMeta(COMMUNITY_SOURCE_UPDATED_META);
  const types = guideUpdated ? reader.getTypeProgress() : [];
  if (types.length === 0) return noModel;
  const guideStale = isGuideStale(guideUpdated, nowMs);
  if (aircraftType) {
    const { key } = programTypeOf(cfg, aircraftType);
    if (namesUnflownVariant(cfg, aircraftType, key))
      return { kind: "type_progress", types, guideUpdated, guideStale };
    const row = types.find((t) => t.key === key && t.total > 0);
    if (row) {
      return {
        kind: "type_rate",
        type: row,
        share: typeShare(row),
        types,
        guideUpdated,
        guideStale,
      };
    }
    const split = types.filter(
      (t) => !t.excluded && t.key !== key && normalizeAircraftType(t.label) === key
    );
    if (split.length > 1) {
      return {
        kind: "type_rate",
        type: {
          key,
          label: key.replace(/^B(?=\d)/, ""),
          equipped: 0,
          total: 0,
          notInGuide: 0,
          excluded: false,
        },
        share: null,
        ambiguous: split,
        types,
        guideUpdated,
        guideStale,
      };
    }
  }
  return { kind: "type_progress", types, guideUpdated, guideStale };
}

const PHASE_ORDER: readonly WifiPhase[] = ["confirmed", "rolling", "unconfirmed", "negative"];

/**
 * Phase groups when the carrier's family table spans BOTH confirmed and
 * negative/rolling: a flight number (or route, absent a route rule) doesn't
 * pin the family, so any single penetration number would blend "always yes"
 * types with "never" types (HA50 on an A330 ≠ a 717 interisland hop).
 * Null = no table, or the program is phase-uniform.
 */
function phaseSplit(cfg: AirlineConfig): { phase: WifiPhase; families: string[] }[] | null {
  const table = wifiPhaseFamilies(cfg.code);
  if (!table) return null;
  const byPhase = new Map<WifiPhase, string[]>();
  for (const [family, phase] of Object.entries(table)) {
    byPhase.set(phase, [...(byPhase.get(phase) ?? []), family]);
  }
  if (!byPhase.has("confirmed") || !(byPhase.has("negative") || byPhase.has("rolling"))) {
    return null;
  }
  return PHASE_ORDER.filter((p) => byPhase.has(p)).map((p) => ({
    phase: p,
    families: byPhase.get(p) as string[],
  }));
}

export function carrierPrediction(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  ctx: {
    aircraftType?: string | null;
    nowMs?: number;
    /** The aircraft our data puts on the asked date; absent on an undated ask. */
    scheduled?: readonly AircraftSighting[];
    /** The lookup named an aircraft for the asked date that we could not read. */
    unreadAircraft?: boolean;
    /** The traveller's own airports: an airline answered by its statement
     * places a flight by them alone, and a partner's band is held to them. */
    route?: { origin?: string; destination?: string };
    date?: string;
    /** The asked leg: the number's logged departures off it say nothing of it. */
    onLeg?: (departure: string, arrival: string | null) => boolean;
  } = {}
): CarrierPrediction {
  // Reads nothing: no roster or schedule is held for such an airline.
  if (cfg.statementRule) {
    return {
      kind: "statement",
      answer: statementAnswer(
        { name: cfg.name, iata: cfg.iata, statementRule: cfg.statementRule },
        {
          ...ctx.route,
          flightNumber,
          aircraftType: ctx.aircraftType,
          date: ctx.date,
          today: new Date(ctx.nowMs ?? Date.now()).toISOString().slice(0, 10),
        }
      ),
    };
  }
  const noModel: CarrierPrediction = {
    kind: "no_model",
    reason: `No per-flight prediction model exists for ${cfg.name} — Starlink status is determined by aircraft type, not flight-number history. ${cfg.rollout.phaseNote}`,
  };
  // Defensive: a reader scoped to another airline (e.g. a hub caller that
  // skipped resolveCarrier) must never produce that airline's roster counts
  // as this carrier's answer.
  if (reader.scope !== cfg.code) return noModel;

  if (cfg.communitySource) {
    return communityPrediction(cfg, reader, ctx.aircraftType, noModel, ctx.nowMs ?? Date.now());
  }

  const groups = phaseSplit(cfg);
  if (groups) return { kind: "type_split", groups };

  const sf = numberBand(cfg, reader, flightNumber);
  if (!sf && isPartnerNumber(flightNumber)) return partnerAnswer(flightNumber, ctx.scheduled);
  const fixed = sf?.penetrationOverride != null;
  // An aircraft we could not read may be any type. A fixed band's answer
  // presumes the band's own aircraft, so it is withdrawn; a blended band is
  // not narrowed by whatever else was read beside it, and keeps the answer it
  // gives with no aircraft for the day.
  if (sf?.families && ctx.unreadAircraft) {
    if (fixed) return unreadAircraftAnswer(flightNumber, sf);
  } else if (sf?.families) {
    // The aircraft on the asked date, where we know it, speaks for that date;
    // the number's other departures speak only where we don't.
    // One row per leg: a plane that flies every leg of the number is one
    // aircraft, named once, and the answer then names it as the day's plane.
    // A tail's first typed row is kept apart from its first row, so a plane
    // counts as typed when any of its legs types it, whichever leg comes first.
    const rows = (ctx.scheduled ?? []).filter((a) => !a.equipped);
    const unlisted = oncePerTail(rows);
    const scheduled = oncePerTail(typedSightings(rows));
    // A tail we read, don't hold as equipped and can't type is not known to
    // be the band's aircraft, and a fixed band's answer presumes it is.
    if (fixed && scheduled.length < unlisted.length) {
      const typed = new Set(scheduled.map((a) => a.tail));
      return untypedAircraftAnswer(
        flightNumber,
        sf,
        unlisted.filter((a) => !typed.has(a.tail)).map((a) => a.tail)
      );
    }
    const byAircraft =
      scheduled.length > 0
        ? aircraftAnswer(cfg, reader, flightNumber, sf, "scheduled", scheduled)
        : fixed
          ? aircraftAnswer(
              cfg,
              reader,
              flightNumber,
              sf,
              "logged",
              typedSightings(loggedSightings(cfg, reader, flightNumber))
            )
          : null;
    if (byAircraft) return byAircraft;
    if (scheduled.length > 0) return blendOrNoModel(cfg, reader, sf, noModel);
    const offRoute = partnerOffRoute(cfg, reader, flightNumber, sf, ctx);
    if (offRoute) return offRoute;
  }
  // A blended band's number with no aircraft for the day: priced by the types
  // it has flown on the asked leg, each at its share on the airline's chart,
  // as the route board prices the leg. A leg with too few typed departures
  // reads the number's own on every route before the band's share: the
  // aircraft that fly the number say more than every aircraft in the band.
  // Our polls read every flight of the planes they follow: the Starlink
  // planes we list, and for an airline with a roster lap (Alaska) every plane
  // of the band we don't list, once a day. The Starlink departures say how
  // often a Starlink plane flies the number; the types of the rest come from
  // departures picked without regard to the plane, by a lookup or by the
  // roster lap (sightedEstimate).
  if (sf?.families && !fixed) {
    const nowMs = ctx.nowMs ?? Date.now();
    const window = sightedWindow(reader, nowMs);
    const sighted = sightedAircraft(cfg, reader, flightNumber, window);
    const onLeg = sighted.filter(
      (r) => !ctx.onLeg || ctx.onLeg(r.departure_airport, r.arrival_airport)
    );
    const leg = sightedEstimate(cfg, reader, sf, onLeg, window);
    const any =
      !ownEvidence(leg) && ctx.onLeg ? sightedEstimate(cfg, reader, sf, sighted, window) : null;
    // The leg's own departures first, then the number's on any route; the
    // band among the aircraft we don't name only where neither says more.
    const byType = ownEvidence(leg)
      ? sightedAnswer(cfg, flightNumber, sf, leg as SightedEstimate, false)
      : ownEvidence(any)
        ? sightedAnswer(cfg, flightNumber, sf, any as SightedEstimate, true)
        : leg
          ? sightedAnswer(cfg, flightNumber, sf, leg, false)
          : any
            ? sightedAnswer(cfg, flightNumber, sf, any, true)
            : null;
    if (byType) return byType;
  }
  const blend = sf ? blendOrNoModel(cfg, reader, sf, noModel) : noModel;
  // A block's yes answers for a number nobody flies as readily as for a daily one.
  if (blend.kind !== "penetration" || blend.pen.pct < 1) return blend;
  const unseen = unseenFlight(
    cfg,
    reader,
    flightNumber,
    Math.floor((ctx.nowMs ?? Date.now()) / 1000)
  );
  return unseen ? { ...blend, unseen: { ...unseen, flightNumber } } : blend;
}

/**
 * The band a flight number answers by: its block's, or for a number in no band
 * that partners fly or may (AS4618), the band of the airline's own aircraft
 * our records show on it most. Those hold only aircraft of the airline's
 * roster by type, so a look-up that found a partner's plane gives none. A
 * band an operating partner flies is never credited from a sighting: its yes
 * is for the partner's own block and routes.
 */
function numberBand(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string
): SubfleetDef | undefined {
  const block = cfg.subfleets.find((s) => s.match(flightNumber));
  if (block || !isPartnerNumber(flightNumber)) return block;
  const flown = new Map<SubfleetDef, number>();
  for (const r of sightedOn(cfg, reader, flightNumber)) {
    const sf = aircraftSubfleet(cfg, r.aircraft_type);
    if (sf && !sf.flownBy) flown.set(sf, (flown.get(sf) ?? 0) + 1);
  }
  return [...flown].sort((a, b) => b[1] - a[1])[0]?.[0];
}

type PartnerAnswer = Extract<CarrierPrediction, { kind: "no_model" }> & { partner: true };

/** What an ask names beyond the flight number. */
interface PartnerAsk {
  leg?: { origin?: string | null; destination?: string | null };
  /** The aircraft a look-up found for the date, none of them the airline's. */
  found?: readonly AircraftSighting[];
  nowSec?: number;
}

/**
 * The answer in place of an airline's own odds (flightHistoryModel) for a
 * number partners fly, or may. Null for every other number, and where the odds
 * rest on a flight of one of the airline's own planes: they are then its own
 * planes' alone, and partnerOddsNote says so beside them. Without such a flight
 * they would be the fleet's share, "for new mainline flight numbers", on a
 * number that is neither. A look-up that found only others' planes for the day
 * outweighs any history: that flight is a partner's.
 */
export function partnerInPlaceOfOdds(
  reader: ScopedReader,
  flightNumber: string,
  { leg, found = [], nowSec }: PartnerAsk = {}
): PartnerAnswer | null {
  if (reader.scope === "ALL" || !isPartnerNumber(flightNumber)) return null;
  if (!AIRLINES[reader.scope]?.flightHistoryModel) return null;
  if (found.length === 0) {
    const own = predictLegOrFlight(reader, flightNumber, leg?.origin, leg?.destination, nowSec);
    if (own.n_observations > 0) return null;
  }
  return partnerAnswer(flightNumber, found);
}

/** For a partner's number: whose flight it is, after any aircraft a look-up
 * found on the date, which is the partner's own. */
function partnerAnswer(
  flightNumber: string,
  scheduled: readonly AircraftSighting[] = []
): PartnerAnswer {
  const unlisted = oncePerTail(scheduled.filter((a) => !a.equipped));
  const reason = partnerWifiUnknown(flightNumber);
  if (unlisted.length === 0) return { kind: "no_model", reason, partner: true };
  const one = unlisted.length === 1 ? unlisted[0] : null;
  const sentence = joinSentences(
    `${flightNumber} is scheduled on ${unlisted.map((a) => a.tail).join(" and ")}, ${one ? "an aircraft" : "aircraft"} we don't hold as having Starlink`,
    reason
  );
  return {
    kind: "no_model",
    reason: sentence,
    partner: true,
    aircraft: {
      basis: "scheduled",
      tail: one?.tail ?? null,
      aircraftType: plainTypeName(one?.aircraftType),
      sentence,
      count: null,
    },
  };
}

function blendOrNoModel(
  cfg: AirlineConfig,
  reader: ScopedReader,
  sf: SubfleetDef,
  noModel: CarrierPrediction
): CarrierPrediction {
  const unfinished = unfinishedBandShare(reader, sf);
  if (unfinished) return { kind: "penetration", sf, pen: unfinished };
  const pen =
    chartBandShare(cfg, reader, sf) ?? subfleetPenetration(reader.getSubfleetPenetration(), sf);
  if (pen && (pen.synthetic || pen.total >= MIN_PENETRATION_TOTAL)) {
    return { kind: "penetration", sf, pen };
  }
  return noModel;
}

/**
 * A blended band's share on the airline's own chart: the aircraft it counts
 * connected (or the tails we name, where more: chartTypeShare) over the
 * aircraft it counts, across the band's types it has a line for. The chart
 * counts aircraft no source names by tail (Alaska's 737-9 MAXs in Dec 2026),
 * so the tails we name alone would understate the band several times over.
 * Null, leaving the roster's share, without a chart line for any of its types.
 */
function chartBandShare(
  cfg: AirlineConfig,
  reader: ScopedReader,
  sf: SubfleetDef
): ResolvedPenetration | null {
  const lines = bandChartLines(cfg, reader, sf);
  const total = lines.reduce((n, c) => n + c.total, 0);
  if (total <= 0) return null;
  const equipped = lines.reduce((n, c) => n + Math.round(chartTypeShare(c) * c.total), 0);
  const asOf = lines.map((c) => c.asOf).sort()[0];
  return { synthetic: false, equipped, total, pct: equipped / total, chart: { asOf } };
}

/**
 * The share in place of a band's fixed yes, while the airline's own count has
 * planes of its types still to do or our roster holds more than it counts
 * connected (unfinishedRuleTypes). A plane of such a type is only "likely" once
 * it is assigned, so before that no number of the band is a plain yes either.
 */
function unfinishedBandShare(reader: ScopedReader, sf: SubfleetDef): ResolvedPenetration | null {
  if ((sf.penetrationOverride ?? 0) < 1 || !sf.families) return null;
  const counts = reader
    .getTypeRuleCounts()
    .filter((c) => c.chart !== null && sf.families?.includes(c.family));
  if (!counts.some(isUnfinishedType)) return null;
  const sum = (of: (c: TypeRuleCount) => number) => counts.reduce((n, c) => n + of(c), 0);
  const equipped = sum((c) => c.chart?.connected ?? 0);
  const charted = sum((c) => c.chart?.total ?? 0);
  const total = sum((c) => Math.max(c.chart?.total ?? 0, c.roster));
  const asOf = counts.map((c) => c.chart?.asOf ?? "").sort()[0];
  return {
    synthetic: false,
    equipped,
    total,
    pct: equipped / total,
    chart: { asOf, ...(total > charted ? { ourTotal: true as const } : {}) },
  };
}

/** The airline's chart lines for a blended band's types, where it has them. */
function bandChartLines(
  cfg: AirlineConfig,
  reader: ScopedReader,
  sf: SubfleetDef
): AirlineTypeCount[] {
  if (!cfg.officialTracker || !sf.families || sf.penetrationOverride != null) return [];
  return sf.families.flatMap((f) => reader.getAirlineTypeCount(f) ?? []);
}

/**
 * The chart's count among the aircraft we don't name by tail: its connected
 * less the tails we name (none where we name more), of its aircraft less ours.
 * Our polls read every flight of every tail we name, so where a number's
 * Starlink departures are counted already, the rest can only be the others.
 */
function unnamedCount(lines: readonly AirlineTypeCount[]): { connected: number; total: number } {
  return lines.reduce(
    (n, c) => ({
      connected: n.connected + Math.max(c.connected - c.named, 0),
      total: n.total + Math.max(c.total - c.named, 0),
    }),
    { connected: 0, total: 0 }
  );
}

const unnamedShare = (lines: readonly AirlineTypeCount[]): number => {
  const n = unnamedCount(lines);
  return n.total > 0 ? n.connected / n.total : 0;
};

/**
 * The answer is the number's band share: the same figure for every number in
 * the band, from no aircraft of its own. A fixed band (every Hawaiian A330 has
 * Starlink) is one too.
 */
export function isBandShare(answer: CarrierPrediction | null): boolean {
  return answer?.kind === "penetration" && !answer.aircraft;
}

/**
 * For an answer made from the number alone (the predict surfaces, which ask
 * no lookup): did the newest lookup of the flight leave an unread aircraft on
 * `date`, or with no date on any departure still ahead. Local dates run up to
 * a day behind UTC, so "still ahead" starts at yesterday's UTC date.
 */
export function storedUnreadAircraft(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  date: string | null,
  nowMs = Date.now()
): boolean {
  const variants = buildAirlineFlightNumberVariants(cfg, flightNumber);
  if (date) return reader.hasUnreadAircraft(variants, date);
  const from = new Date(nowMs - 86_400_000).toISOString().slice(0, 10);
  return reader.hasUnreadAircraft(variants, from, true);
}

function unreadAircraftAnswer(flightNumber: string, sf: SubfleetDef): CarrierPrediction {
  const hint = sf.flightNumberHint ? ` (${sf.flightNumberHint})` : "";
  const sentence = joinSentences(
    `An aircraft is scheduled on ${flightNumber}, but we could not read which one`,
    `Its number${hint} usually means ${bandLabel(sf.label)} aircraft, and we can't confirm this is one`,
    "Starlink depends on which aircraft flies yours"
  );
  return {
    kind: "no_model",
    reason: sentence,
    aircraft: { basis: "scheduled", tail: null, aircraftType: null, sentence, count: null },
  };
}

function untypedAircraftAnswer(
  flightNumber: string,
  sf: SubfleetDef,
  tails: readonly string[]
): CarrierPrediction {
  const hint = sf.flightNumberHint ? ` (${sf.flightNumberHint})` : "";
  const one = tails.length === 1;
  const sentence = joinSentences(
    `${flightNumber} is scheduled on ${tails.join(" and ")}, ${one ? "an aircraft" : "aircraft"} we don't hold as having Starlink and whose type we don't know`,
    `Its number${hint} usually means ${bandLabel(sf.label)} aircraft, and we can't confirm ${one ? "this is one" : "these are"}`,
    "Starlink depends on which aircraft flies yours"
  );
  return {
    kind: "no_model",
    reason: sentence,
    aircraft: {
      basis: "scheduled",
      tail: one ? tails[0] : null,
      aircraftType: null,
      sentence,
      count: null,
    },
  };
}

/**
 * The number implies a partner's planes only where the partner flies: AS851
 * asked for Lihue-Oakland read "~100%", every Hawaiian Airbus having Starlink,
 * on a pair they don't fly. The answer for a pair the partner's own rule
 * doesn't credit, unless the number itself was seen there on the band's
 * aircraft; null where the band stands.
 */
function partnerOffRoute(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  sf: SubfleetDef,
  ctx: {
    route?: { origin?: string; destination?: string };
    onLeg?: (departure: string, arrival: string | null) => boolean;
    nowMs?: number;
  }
): CarrierPrediction | null {
  const { origin, destination } = ctx.route ?? {};
  if (!sf.flownBy || !origin || !destination) return null;
  if (partnerFlies(sf.flownBy, reader, origin, destination)) return null;
  const window = sightedWindow(reader, ctx.nowMs ?? Date.now());
  const seenThere = sightedAircraft(cfg, reader, flightNumber, window).some(
    (r) =>
      ctx.onLeg?.(r.departure_airport, r.arrival_airport) &&
      aircraftSubfleet(cfg, r.aircraft_type)?.key === sf.key
  );
  if (seenThere) return null;
  const hint = sf.flightNumberHint ? ` (${sf.flightNumberHint})` : "";
  const sentence = joinSentences(
    `${flightNumber}'s number${hint} usually means ${bandLabel(sf.label)} aircraft, and we can't confirm that one flies ${origin}-${destination}`,
    "Starlink depends on which aircraft flies yours"
  );
  return {
    kind: "no_model",
    reason: sentence,
    aircraft: { basis: "logged", tail: null, aircraftType: null, sentence, count: null },
  };
}

/** A fixed band's logged week, read for a stray type only. */
function loggedSightings(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string
): AircraftSighting[] {
  return reader
    .getLoggedAircraft(buildAirlineFlightNumberVariants(cfg, flightNumber))
    .map((r) => ({ tail: r.tail_number, aircraftType: r.aircraft_type, equipped: r.equipped }));
}

type TypedSighting = AircraftSighting & { family: string };

function oncePerTail<T extends AircraftSighting>(sightings: readonly T[]): T[] {
  const seen = new Set<string>();
  return sightings.filter((a) => !seen.has(a.tail) && seen.add(a.tail));
}

/**
 * How far back a number's own departures price it by type. The log keeps a
 * week and the flown record a year; a month gives a number flown once or
 * twice a week its departures, while a number moved to another type stops
 * reading as the old one within weeks.
 */
export const SIGHTED_DAYS = 30;

/** The dates a number's own departures are read over: SIGHTED_DAYS back, or
 * from the first day the store holds, through today (UTC). */
interface SightedWindow {
  from: string;
  today: string;
  days: number;
}

function sightedWindow(reader: ScopedReader, nowMs: number): SightedWindow {
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const today = day(nowMs);
  const back = day(nowMs - (SIGHTED_DAYS - 1) * 86_400_000);
  const oldest = reader.getOldestAssignmentDate();
  const from = oldest && oldest > back ? (oldest < today ? oldest : today) : back;
  const days = Math.round((Date.parse(today) - Date.parse(from)) / 86_400_000) + 1;
  return { from, today, days };
}

/** The number's departures over the window, log and flown record, newest first. */
function sightedAircraft(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  window: SightedWindow
): SightedAircraft[] {
  return reader.getSightedAircraft(
    buildAirlineFlightNumberVariants(cfg, flightNumber),
    window.from
  );
}

/** The number's departures on all we hold: the log's week, the flown year. */
const sightedOn = (cfg: AirlineConfig, reader: ScopedReader, flightNumber: string) =>
  reader.getSightedAircraft(buildAirlineFlightNumberVariants(cfg, flightNumber), "");

/** The aircraft had Starlink when the departure was logged; a row with no
 * flag read takes the tail's standing now. */
const flewStarlink = (r: SightedAircraft) => (r.starlink === null ? r.equipped : r.starlink === 1);

/** What the number's own departures say, and the odds they make. */
interface SightedEstimate {
  window: SightedWindow;
  /** Departures to date flown by a plane with Starlink. */
  starlink: number;
  /** Those of them on a plane that our list alone counts (listOnlyOf). */
  likely: number;
  /** The most departures the window can hold on the legs seen: one a day each. */
  slots: number;
  /** Departures to date we hold, whatever flew them. */
  held: number;
  /** Departures on other aircraft whose type we know, each picked without
   * regard to its plane (unbiasedSighting). */
  others: TypedSighting[];
  /** Their types' chart lines, where they price the rest; else `band`. */
  lines: AirlineTypeCount[] | null;
  band: ResolvedPenetration | null;
  /** The band's chart less the tails we name, where the band prices the rest. */
  bandUnnamed: { connected: number; total: number } | null;
  pct: number;
}

/**
 * A departure that says which types the number flies: one a lookup chose,
 * whatever flew it, or one the roster lap found (rosterPollLap), which polls
 * every plane of the band we don't list alike. A poll of a plane we list is
 * neither: we follow those planes for their Starlink, so their departures
 * would weigh their types over the rest. The lap's tails are memoised per
 * estimate: a number's departures repeat a few tails many times.
 */
function unbiasedSighting(reader: ScopedReader): (r: SightedAircraft) => boolean {
  const lapped = new Map<string, boolean>();
  return (r) => {
    if (r.looked_up) return true;
    let hit = lapped.get(r.tail_number);
    if (hit === undefined) {
      hit = reader.isRosterLapTail(r.tail_number);
      lapped.set(r.tail_number, hit);
    }
    return hit;
  };
}

/**
 * Odds from the number's own departures over the window. Our polls read every
 * flight the Starlink planes we follow fly, so the departures they flew are
 * known in full: k of at most one a day on each leg seen, a share kept below
 * certain (k over slots + 1) and a floor, since a day we hold nothing for may
 * still have been theirs. The rest went to aircraft we don't name, so they are
 * priced among those (unnamedCount): by the types found on the number's other
 * departures (unbiasedSighting: a lookup's, or the roster lap's, which for
 * Alaska's mainline since 10 Dec 2026 is most of them), or with fewer than
 * two of those by the band.
 * With no Starlink departure, the same types alone, or the band among the
 * aircraft we don't name where any departure is held, so a Starlink
 * departure seen can only raise the odds. Null, leaving the band's own
 * answer, with no departure held, or no chart to price by.
 */
function sightedEstimate(
  cfg: AirlineConfig,
  reader: ScopedReader,
  sf: SubfleetDef,
  sighted: readonly SightedAircraft[],
  window: SightedWindow
): SightedEstimate | null {
  if (!cfg.officialTracker) return null;
  const past = sighted.filter((r) => r.dep_date <= window.today);
  const flew = past.filter(flewStarlink);
  const starlink = flew.length;
  const listOnly = listOnlyOf(reader);
  const likely = flew.filter((r) => listOnly(r.airline, r.aircraft_type)).length;
  const legs = new Set(past.map((r) => r.departure_airport)).size || 1;
  const slots = Math.max(window.days * legs, starlink);
  const unbiased = unbiasedSighting(reader);
  const others = typedSightings(
    sighted
      .filter((r) => !flewStarlink(r) && unbiased(r))
      .map((r) => ({ tail: r.tail_number, aircraftType: r.aircraft_type, equipped: r.equipped }))
  );
  const byType = chartDaysShare(
    others.map((a) => a.family),
    (f) => bandTypeLine(reader, sf, f)
  );
  if (starlink === 0 && byType) {
    return {
      window,
      starlink,
      likely,
      slots,
      held: past.length,
      others,
      lines: byType.lines,
      band: null,
      bandUnnamed: null,
      pct: byType.share,
    };
  }
  // A number with no departure held may not have flown in the window: the
  // band's own answer stands for it.
  if (starlink === 0 && past.length === 0) return null;
  const band = byType ? null : chartBandShare(cfg, reader, sf);
  const bandUnnamed = band ? unnamedCount(bandChartLines(cfg, reader, sf)) : null;
  const rest =
    byType?.share ??
    (bandUnnamed ? (bandUnnamed.total > 0 ? bandUnnamed.connected / bandUnnamed.total : 0) : null);
  if (rest === null) return null;
  const flown = starlink / (slots + 1);
  return {
    window,
    starlink,
    likely,
    slots,
    held: past.length,
    others: byType ? others : [],
    lines: byType?.lines ?? null,
    band,
    bandUnnamed,
    pct: flown + (1 - flown) * rest,
  };
}

/** A Starlink departure, or types from two or more departures picked without
 * regard to the plane (unbiasedSighting: a lookup's or the roster lap's): more
 * than the band among the aircraft we don't name, which any held departure
 * gives. */
const ownEvidence = (est: SightedEstimate | null): boolean =>
  !!est && (est.starlink > 0 || est.lines !== null);

/**
 * The route board's odds for one leg: the leg's own estimate, the figure the
 * leg-scoped flight answer prints, so a row and the page it links to agree.
 * Null where the leg alone gives none.
 */
export function sightedLegShare(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  onLeg: (departure: string, arrival: string | null) => boolean,
  nowMs = Date.now()
): { share: number; asOf: string } | null {
  const sf = numberBand(cfg, reader, flightNumber);
  if (!sf?.families || sf.penetrationOverride != null) return null;
  const window = sightedWindow(reader, nowMs);
  const est = sightedEstimate(
    cfg,
    reader,
    sf,
    sightedAircraft(cfg, reader, flightNumber, window).filter((r) =>
      onLeg(r.departure_airport, r.arrival_airport)
    ),
    window
  );
  // Short of that, the flight answer picks between this leg and its other
  // routes; the board reads that answer.
  if (!est || !ownEvidence(est)) return null;
  const asOf =
    est.lines?.[0]?.asOf ?? (est.band && !est.band.synthetic ? est.band.chart?.asOf : null);
  return asOf ? { share: est.pct, asOf } : null;
}

/** A Starlink plane on one of the number's flown departures: a fact of that
 * day, which our own polls of the plane may have found, and no odds. */
export interface StarlinkFlown {
  tail: string;
  /** The plane's airline: an operating partner's (Hawaiian, on Alaska's
   * AS800-999) has no page on the marketing airline's site. */
  airline: string;
  aircraftType: string | null;
  flightNumber: string;
  /** The departure's local date. */
  depDate: string;
  /** Our list alone counts the plane (listOnlyOf). */
  likely?: true;
}

/**
 * The newest departure of the number, over SIGHTED_DAYS, that a plane we
 * held as Starlink when it was logged has already flown. For an airline
 * priced by its chart only: a flight-history model reads its own checks.
 */
export function starlinkFlown(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  opts: {
    nowMs?: number;
    onLeg?: (departure: string, arrival: string | null) => boolean;
  } = {}
): StarlinkFlown | null {
  if (!cfg.officialTracker || cfg.flightHistoryModel || reader.scope !== cfg.code) return null;
  const nowMs = opts.nowMs ?? Date.now();
  const hit = sightedAircraft(cfg, reader, flightNumber, sightedWindow(reader, nowMs)).find(
    (r) =>
      r.starlink === 1 &&
      r.departure_time !== null &&
      r.departure_time * 1000 <= nowMs &&
      (!opts.onLeg || opts.onLeg(r.departure_airport, r.arrival_airport))
  );
  return hit
    ? {
        tail: hit.tail_number,
        airline: hit.airline,
        aircraftType: plainTypeName(hit.aircraft_type),
        flightNumber,
        depDate: hit.dep_date,
        ...(listOnlyOf(reader)(hit.airline, hit.aircraft_type) ? { likely: true as const } : {}),
      }
    : null;
}

/** A type string the normalizer can't place says nothing about the aircraft. */
function typedSightings(sightings: readonly AircraftSighting[]): TypedSighting[] {
  return sightings
    .map((a) => ({ ...a, family: normalizeAircraftType(a.aircraftType) }))
    .filter((a) => a.family !== "unknown" && a.family !== "other");
}

// The log holds departures still to come beside flown ones, and only some of
// its tails have a type we know; the wording claims neither more.
const KNOWN_DEPARTURES = "departures whose aircraft type we know";

// One logged departure on a type is a swap as easily as a habit.
const MIN_LOGGED_FOR_TYPE = 2;

/**
 * A type's share on the airline's chart: its connected aircraft, or the tails
 * we name of it where we name more. The chart is refreshed monthly and our
 * list daily, so a tail found since the chart's date still counts.
 */
export function chartTypeShare(c: Pick<AirlineTypeCount, "connected" | "named" | "total">): number {
  return Math.min(Math.max(c.connected, c.named), c.total) / c.total;
}

/**
 * One of a blended band's types as its aircraft price: the chart's line, or
 * for a band type the chart leaves out and we name none of (Alaska's
 * 737-700s), none of its listed aircraft. A type outside the band keeps only
 * a chart line: the band's rollout says nothing of it.
 */
function bandTypeLine(
  reader: ScopedReader,
  sf: SubfleetDef,
  family: string
): AirlineTypeCount | null {
  return (
    reader.getAirlineTypeCount(family) ??
    (sf.families?.includes(family) ? reader.getLeftOutType(family) : null)
  );
}

/** A line the airline counts, for a surface to quote as its: never one the
 * chart leaves out. */
const airlineLine = <T extends AirlineTypeCount>(c: T | null): T | null =>
  c && !c.leftOut ? c : null;

/**
 * Odds by aircraft type for departures whose types we know (unknown and other
 * left out by the caller) on aircraft we don't name: each departure weighs its
 * type's share among those (unnamedCount), since our polls read every flight
 * of the tails we do, which sightedEstimate counts on their own. Null,
 * leaving the band's own answer, for fewer than two such departures or a type
 * the chart doesn't count. The route board prices a leg with this and the
 * flight answer its number, so a board row and the flight page it links to
 * print one figure.
 */
function chartDaysShare(
  families: readonly string[],
  typeLine: (family: string) => AirlineTypeCount | null
): { share: number; lines: AirlineTypeCount[] } | null {
  if (families.length < MIN_LOGGED_FOR_TYPE) return null;
  const lines = new Map<string, AirlineTypeCount>();
  let sum = 0;
  for (const family of families) {
    const line = lines.get(family) ?? typeLine(family);
    if (!line) return null;
    lines.set(family, line);
    sum += unnamedShare([line]);
  }
  return { share: sum / families.length, lines: [...lines.values()] };
}

const article = (label: string) => (/^[AE]/.test(label) ? "an" : "a");

function chartCountClause(cfg: AirlineConfig, c: AirlineTypeCount): string {
  const name = afterCount(plural(aircraftName(c.family)));
  if (c.leftOut) {
    return `${cfg.shortName}'s own chart (${formatFactDate(c.asOf)}) has no line for the ${aircraftName(c.family)}, and we hold none of ${cfg.shortName}'s ${c.total} ${name} as having Starlink`;
  }
  const share =
    c.connected <= 0
      ? `none of its ${c.total} ${name}`
      : c.connected >= c.total
        ? `all ${c.total} of its ${plural(aircraftName(c.family))}`
        : `${c.connected} of its ${c.total} ${name}`;
  return `${cfg.shortName}'s own chart (${formatFactDate(c.asOf)}) counts ${share} as connected`;
}

/** chartCountClause for a reader who has just been told the type. */
function briefCount(cfg: AirlineConfig, c: AirlineTypeCount): string {
  if (c.leftOut) return `we know of none of ${cfg.shortName}'s with Starlink`;
  if (c.connected >= c.total) {
    return `${cfg.shortName} says all ${c.total} of them have Starlink, but we haven't confirmed each plane`;
  }
  const n = c.connected <= 0 ? "none of those" : `${c.connected} of its ${c.total}`;
  return `${cfg.shortName} says ${n} had Starlink on ${formatFactDate(c.asOf)}`;
}

/** The tails we name beside the chart's line, or null when we name none.
 * The chart can trail our list, so "of them" is said only when it doesn't. */
function namedClause(c: AirlineTypeCount, tail: string | null): string | null {
  if (c.named <= 0) return null;
  const name = afterCount(plural(aircraftName(c.family)));
  const said =
    c.named > c.connected
      ? `We name ${c.named} ${name} by tail, more than that chart counts`
      : `We name ${c.named} of them by tail`;
  return tail ? `${said}, and ${tail}` : said;
}

/** "not the Hawaiian-operated A330/A321neo aircraft its number (AS800-999) usually means". */
function overruledClause(sf: SubfleetDef): string {
  const hint = sf.flightNumberHint ? ` (${sf.flightNumberHint})` : "";
  return `not the ${bandLabel(sf.label)} aircraft its number${hint} usually means`;
}

/**
 * The answer for a flight whose aircraft we know, or null where the flight
 * number's own answer stands: no usable sighting, or every aircraft is one of
 * the band's types and no single type's count applies.
 *
 * The aircraft can withdraw a band's fixed answer and can narrow a blended
 * band to one type's count. It never grants a fixed yes the number did not
 * already give: a tail is a yes only by being listed, which is settled before
 * this is reached. A blended band's logged departures go to sightedAnswer
 * instead, so a "logged" basis here is always a fixed band's.
 */
function aircraftAnswer(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  sf: SubfleetDef,
  basis: AircraftBasis["basis"],
  typed: readonly TypedSighting[]
): CarrierPrediction | null {
  if (typed.length === 0) return null;
  const inBand = (family: string) => sf.families?.includes(family) ?? false;
  const fixed = sf.penetrationOverride != null;
  const strays = typed.filter((a) => !inBand(a.family));
  if (fixed ? strays.length === 0 : strays.length > 0) return null;

  const flown = (family: string) => typed.filter((a) => a.family === family).length;
  const families = [...new Set(typed.map((a) => a.family))].sort((a, b) => flown(b) - flown(a));
  const label = (family: string) =>
    aircraftName(typed.find((a) => a.family === family)?.aircraftType ?? family);
  const scheduled = basis === "scheduled";
  const one = typed.length === 1 && scheduled ? typed[0] : null;
  if (!fixed && families.length > 1) return null;
  const base = {
    basis,
    tail: one?.tail ?? null,
    aircraftType: plainTypeName(one?.aircraftType),
  };

  if (families.length > 1) {
    const tails = (f: string) => typed.filter((a) => a.family === f).map((a) => a.tail);
    const parts = families.map((f) =>
      scheduled ? `${tails(f).join(", ")} (${label(f)})` : `the ${label(f)} on ${flown(f)}`
    );
    const notes = families.flatMap((f) => familyClause(cfg, reader, f) ?? []);
    const sentence = joinSentences(
      scheduled
        ? `${flightNumber} is scheduled on more than one aircraft type: ${parts.join(" and ")}`
        : `${flightNumber} is on more than one aircraft type across the ${typed.length} ${KNOWN_DEPARTURES}: ${parts.join(" and ")}`,
      ...notes.map(capitalize),
      "Starlink depends on which aircraft flies yours"
    );
    const brief = scheduled
      ? {}
      : {
          brief:
            "We have seen it on more than one type of plane, so Starlink depends on which one flies yours.",
        };
    return {
      kind: "no_model",
      reason: sentence,
      aircraft: { ...base, sentence, ...brief, count: null },
    };
  }

  const family = families[0];
  const home = cfg.subfleets.find(
    (s) => s.penetrationOverride == null && s.families?.includes(family)
  );
  const aLabel = `${article(label(family))} ${label(family)}`;
  const who = one
    ? `scheduled on ${one.tail}, ${aLabel}`
    : scheduled
      ? `scheduled on ${typed.map((a) => a.tail).join(" and ")}, each ${aLabel}`
      : typed.length === 1
        ? `${aLabel} is on the one departure whose aircraft type we know`
        : `the ${label(family)} is on ${typed.length === 2 ? "both" : `all ${typed.length}`} ${KNOWN_DEPARTURES}`;
  const subject = strays.length > 0 ? `${who}, ${overruledClause(sf)}` : who;

  const line = home ? bandTypeLine(reader, home, family) : null;
  const count: QuotedCount | null = line
    ? { ...line, airline: cfg.shortName, aircraft: aircraftName(family) }
    : null;
  const seenOn = `We have seen it on ${typed.length === 1 ? aLabel : plural(label(family))}`;
  if (home && count) {
    const chart = chartCountClause(cfg, count);
    // A stray type on a fixed band's number: for a type we name tails of, the
    // answer turns on which tail flies, and the log can't say how often a
    // named one does (the flight updater logs those on its own, other tails
    // only when someone looked the flight up). So the band keeps no number.
    // A line the chart marks complete leaves nothing to depend on which tail
    // flies: it falls through to the complete-line answer below.
    if (!scheduled && count.named > 0 && count.connected < count.total) {
      const sentence = joinSentences(
        capitalize(subject),
        chart,
        namedClause(count, null),
        "Starlink depends on which aircraft flies yours"
      );
      const brief = joinSentences(
        seenOn,
        `${capitalize(briefCount(cfg, count))}, so it depends on which one flies yours`
      );
      return { kind: "no_model", reason: sentence, aircraft: { ...base, sentence, brief, count } };
    }
    // A chart is the airline's count, never our yes for a flight: a line it
    // marks complete is quoted under its name and date, with no number a
    // client could badge.
    if (count.connected >= count.total) {
      const sentence = joinSentences(
        capitalize(subject),
        chart,
        `That is ${cfg.shortName}'s count, not ours: we have not confirmed ${one ? `${one.tail} ourselves` : "these aircraft tail by tail"}`
      );
      const brief = scheduled
        ? {}
        : { brief: joinSentences(seenOn, capitalize(briefCount(cfg, count))) };
      return {
        kind: "no_model",
        reason: sentence,
        aircraft: { ...base, sentence, ...brief, count },
      };
    }
    // An aircraft we don't name can only be among the connected aircraft the
    // chart counts beyond the ones we do.
    const unnamed = count.total - count.named;
    const pct = unnamed > 0 ? Math.max(0, count.connected - count.named) / unnamed : 0;
    const named = scheduled
      ? namedClause(count, one ? `${one.tail} is not one` : "these are not among them")
      : null;
    const counted = joinSentences(chart, named);
    const sentence = joinSentences(capitalize(subject), counted);
    return {
      kind: "penetration",
      sf: home,
      pen: { synthetic: false, equipped: count.connected, total: count.total, pct },
      aircraft: {
        ...base,
        sentence,
        ...(scheduled ? {} : { brief: joinSentences(`${seenOn}, and ${briefCount(cfg, count)}`) }),
        counted,
        count: airlineLine(count),
      },
    };
  }
  if (!fixed) return null;

  // No chart to quote, but the reason the log draws no share still holds for
  // a type we name tails of: the answer turns on which tail flies, so the
  // home band's blend would say more than we know.
  const named = home && !scheduled ? reader.getNamedOfType(family) : 0;
  if (named > 0) {
    const sentence = joinSentences(
      capitalize(subject),
      `We name ${named} ${afterCount(plural(aircraftName(family)))} by tail`,
      "Starlink depends on which aircraft flies yours"
    );
    return { kind: "no_model", reason: sentence, aircraft: { ...base, sentence, count: null } };
  }

  const pen = home ? subfleetPenetration(reader.getSubfleetPenetration(), home) : null;
  if (home && pen && !pen.synthetic && pen.total >= MIN_PENETRATION_TOTAL) {
    const sentence = joinSentences(
      capitalize(subject),
      `${pen.equipped} of ${pen.total} ${bandLabel(home.label)} aircraft have Starlink`
    );
    return { kind: "penetration", sf: home, pen, aircraft: { ...base, sentence, count: null } };
  }
  const sentence = joinSentences(
    capitalize(subject),
    capitalize(familyClause(cfg, reader, family) ?? "we have no Starlink count for that aircraft")
  );
  return { kind: "no_model", reason: sentence, aircraft: { ...base, sentence, count: null } };
}

/**
 * A blended band's answer from the number's own departures (sightedEstimate):
 * how many a Starlink plane flew, then the types found on the rest,
 * each at its chart share, or the band's chart share for the rest. Dated from
 * the window's first day, so a pattern read weeks ago says so.
 */
function sightedAnswer(
  cfg: AirlineConfig,
  flightNumber: string,
  sf: SubfleetDef,
  est: SightedEstimate,
  anyRoute: boolean
): CarrierPrediction {
  const typed = est.others;
  const flown = (family: string) => typed.filter((a) => a.family === family).length;
  const lines = [...(est.lines ?? [])].sort((a, b) => flown(b.family) - flown(a.family));
  const label = (family: string) =>
    aircraftName(typed.find((a) => a.family === family)?.aircraftType ?? family);
  const strays = typed.some((a) => !sf.families?.includes(a.family));
  const counts = lines.map((c) => ({
    ...c,
    airline: cfg.shortName,
    aircraft: aircraftName(c.family),
  }));
  const one = counts.length === 1 ? counts[0] : null;
  const since = formatFactDate(est.window.from);
  const where = anyRoute ? ", on any of its routes" : "";
  const k = est.starlink;
  // Where our list alone counts the planes, the count says so, as the page does of each.
  const sure = est.likely === k ? "likely " : "";
  const some = est.likely > 0 && est.likely < k ? `, ${est.likely} of them likely` : "";

  const inWindow =
    est.window.days === 1
      ? `on ${since}${where}`
      : `in the ${est.window.days} days since ${since}${where}`;
  const flewIt =
    k > 0
      ? `${k === 1 ? "a plane" : "planes"} ${sure ? `that likely ${k === 1 ? "has" : "have"}` : "with"} Starlink flew ${k} of its departures ${inWindow}${some}`
      : est.band
        ? est.held === 1
          ? `the one departure we hold for it ${inWindow} was not on a plane we name by tail`
          : `none of the ${est.held} departures we hold for it ${inWindow} was on a plane we name by tail`
        : null;
  const looked =
    k > 0
      ? "other departures in that time whose aircraft type we know"
      : `departures since ${since}${where} whose aircraft type we know`;
  const split = lines.map((c) => `the ${label(c.family)} on ${flown(c.family)}`).join(" and ");
  const types =
    typed.length === 0
      ? null
      : one
        ? `the ${label(one.family)} is on ${typed.length === 2 ? "both" : `all ${typed.length}`} ${looked}`
        : k > 0
          ? `of the ${typed.length} ${looked}, ${split}`
          : `${flightNumber} is on more than one aircraft type across the ${typed.length} ${looked}: ${split}`;
  const subject = [flewIt, types].filter((x): x is string => !!x).join("; ");
  const leaves = (n: { connected: number; total: number }) =>
    `that leaves ${n.connected > 0 ? n.connected : "none"} connected among the ${n.total} we don't name`;
  const band =
    est.band && !est.band.synthetic
      ? `${k > 0 ? "For the rest, " : ""}${cfg.shortName}'s own chart (${formatFactDate(est.band.chart?.asOf ?? est.window.today)}) counts ${est.band.equipped} of its ${est.band.total} ${bandLabel(sf.label)} aircraft as connected${est.bandUnnamed && est.bandUnnamed.total < est.band.total ? `; ${leaves(est.bandUnnamed)} by tail` : ""}`
      : null;
  const charts = counts.map((c) => capitalize(chartCountClause(cfg, c)));
  // The departures our named tails flew are k, so the rest is priced without
  // them; with k = 0, none of them flew it.
  const ours = counts.some((c) => c.named > 0);
  const named = one
    ? [
        namedClause(one, null),
        k === 0 && one.named > 0 ? "None of them flew it in that time" : null,
        one.named > 0 ? capitalize(leaves(unnamedCount([one]))) : null,
      ]
    : [
        ...counts
          .filter((c) => c.named > 0)
          .map(
            (c) =>
              `Of its ${plural(aircraftName(c.family))}, we name ${c.named} by tail; ${leaves(unnamedCount([c]))}`
          ),
        k === 0 && ours ? "None of the ones we name flew it in that time" : null,
      ];
  const base = {
    basis: "logged" as const,
    tail: null,
    aircraftType: null,
    count: k === 0 ? airlineLine(one) : null,
  };

  // Every aircraft of these types counted as connected is no yes for a flight
  // either (aircraftAnswer): the chart is the airline's count, and a list of
  // ours that names them all can still miss a swap. So no number.
  if (est.pct >= 1) {
    const chartOnly = k === 0 && counts.every((c) => c.connected >= c.total);
    const sentence = joinSentences(
      capitalize(strays ? `${subject}, ${overruledClause(sf)}` : subject),
      ...charts,
      ...(chartOnly
        ? []
        : counts.filter((c) => c.named > c.connected).map((c) => namedClause(c, null))),
      chartOnly
        ? `That is ${cfg.shortName}'s count, not ours: we have not confirmed these aircraft tail by tail`
        : "We have not confirmed which aircraft flies yours"
    );
    const all = counts.map((c) => plural(c.aircraft)).join(" and ");
    const brief =
      counts.length > 0 && counts.every((c) => c.connected >= c.total)
        ? {
            brief: `${cfg.shortName} says all of its ${all} have Starlink, but we haven't confirmed each plane.`,
          }
        : {};
    return { kind: "no_model", reason: sentence, aircraft: { ...base, sentence, ...brief } };
  }
  const sentence = joinSentences(
    capitalize(strays ? `${subject}, ${overruledClause(sf)}` : subject),
    ...charts,
    ...named,
    band,
    k > 0 || est.band
      ? "Starlink depends on which aircraft flies yours"
      : one
        ? null
        : ours
          ? "Each of those departures counts at its type's share among the aircraft we don't name"
          : "Each of those departures counts at its type's share"
  );
  const pen =
    k > 0
      ? { synthetic: false as const, equipped: k, total: est.slots, pct: est.pct }
      : est.bandUnnamed
        ? {
            synthetic: false as const,
            equipped: est.bandUnnamed.connected,
            total: est.bandUnnamed.total,
            pct: est.pct,
          }
        : {
            synthetic: false as const,
            equipped: unnamedCount(counts).connected,
            total: unnamedCount(counts).total,
            pct: est.pct,
          };
  const lately = `${est.window.days === 1 ? `On ${since}` : `In the last ${est.window.days} days`}${where}`;
  const brief =
    k > 0
      ? `${lately}, ${k} of its departures ${sure}had a plane with Starlink${some}.`
      : one?.named === 0
        ? `We have seen it on ${plural(label(one.family))}, and ${briefCount(cfg, one)}.`
        : // The rest of the odds are the connected planes that we don't name.
          `${lately}, we haven't seen it on a plane with Starlink${est.pct > 0 ? ", but we don't know every plane that has it" : ""}.`;
  return { kind: "penetration", sf, pen, aircraft: { ...base, sentence, brief } };
}

/** What we can say of one family on its own: its band's fixed answer, or the
 * airline's count for it. */
function familyClause(cfg: AirlineConfig, reader: ScopedReader, family: string): string | null {
  const band = cfg.subfleets.find(
    (s) => s.penetrationOverride != null && s.families?.includes(family)
  );
  if (band) {
    const name = `${bandLabel(band.label)} aircraft`;
    return (band.penetrationOverride ?? 0) >= 1
      ? `every ${name} has Starlink`
      : `${name} don't have Starlink`;
  }
  const count = reader.getAirlineTypeCount(family);
  return count ? chartCountClause(cfg, count) : null;
}

/** The number is a partner's, so the reason is the whole answer (partnerAnswer). */
export const isPartnerAnswer = (answer: CarrierPrediction): answer is PartnerAnswer =>
  answer.kind === "no_model" && answer.partner === true;

/** The answer names the aircraft scheduled on the asked date. */
export function namesScheduledAircraft(answer: CarrierPrediction): boolean {
  return (
    (answer.kind === "penetration" || answer.kind === "no_model") &&
    answer.aircraft?.basis === "scheduled"
  );
}

/** A named tail is a tail-level answer, not a per-type one; an airline's own
 * statement is neither. */
export function noModelConfidence(answer: CarrierPrediction): "tail" | "type" | "statement" {
  if (answer.kind === "statement") return "statement";
  return answer.kind === "assigned_unconfirmed" || answer.kind === "partner_operated"
    ? "tail"
    : "type";
}

/** One outcome/confidence mapping for registry-driven carrier answers — REST,
 * MCP, and verdictTelemetry all tag through here. */
export function carrierPredictionTelemetry(answer: CarrierPrediction | RouteCompareResult | null): {
  outcome: "predicted" | "no_data";
  confidence: "low" | "none";
} {
  // A statement that doesn't cover the flight is no answer for it.
  const informative =
    answer !== null &&
    answer.kind !== "no_model" &&
    !(answer.kind === "statement" && answer.answer.outcome !== "likely");
  return informative
    ? { outcome: "predicted", confidence: "low" }
    : { outcome: "no_data", confidence: "none" };
}

const PHASE_LABEL: Record<WifiPhase, string> = {
  confirmed: "Starlink (rollout complete)",
  rolling: "mid-installation",
  unconfirmed: "not confirmed either way",
  negative: "no Starlink",
};

function guideRef(cfg: AirlineConfig, guideUpdated: string | null) {
  return {
    label: cfg.communitySource?.label ?? "community fleet guide",
    date: guideUpdated ? formatFactDate(guideUpdated.slice(0, 10)) : null,
  };
}

/** What replaces an expired non-Starlink mark: the guide's age and the
 * airline's own dated fleet target. */
function staleGuideNote(cfg: AirlineConfig): string {
  const target = cfg.communitySource?.fleetTarget;
  const age = `That guide is over ${GUIDE_MARK_TTL_DAYS} days old and installs continue`;
  return target
    ? `${age}; ${target.text} (${target.source.label}, ${formatFactDate(target.asOf)})`
    : age;
}

const plural = (label: string) => (/\d$|[A-Z]$/.test(label) ? `${label}s` : label);

/** "At least: 777-300ER 34 of 43, …; not started on 787-9, …; A318/A330 retiring".
 * A stale guide can only say none were listed, not that none have started. */
function typeProgressSummary(types: readonly TypeProgress[], stale: boolean): string {
  const live = types.filter((t) => !t.excluded && t.total > 0);
  const done = live.filter((t) => t.equipped === t.total).map((t) => `${t.label} all ${t.total}`);
  const going = live
    .filter((t) => t.equipped > 0 && t.equipped < t.total)
    .map((t) => `${t.label} ${t.equipped} of ${t.total}`);
  const idle = live.filter((t) => t.equipped === 0).map((t) => t.label);
  const excluded = types.filter((t) => t.excluded);
  const excludedClause =
    excluded.length === 0
      ? null
      : excluded[0].exclusionReason === "not_in_programme"
        ? `${excluded.map((t) => t.label).join("/")} not in the programme`
        : `${excluded.map((t) => t.label).join("/")} retiring`;
  return [
    done.length + going.length > 0 ? `At least: ${[...done, ...going].join(", ")}` : null,
    idle.length > 0 ? `${stale ? "none listed on" : "not started on"} ${idle.join(", ")}` : null,
    excludedClause,
  ]
    .filter(Boolean)
    .join("; ");
}

function describeTypeRate(
  cfg: AirlineConfig,
  answer: Extract<CarrierPrediction, { kind: "type_rate" }>
): string {
  const g = guideRef(cfg, answer.guideUpdated);
  const cite = `(${g.label}${g.date ? `, updated ${g.date}` : ""})`;
  if (answer.ambiguous) {
    const rows = answer.ambiguous.map(
      (t) => `the ${t.label} (${t.equipped > 0 ? `${t.equipped} of ${t.total}` : "none yet"})`
    );
    return joinSentences(
      `${cfg.name} flies ${answer.ambiguous.length === 2 ? "two" : answer.ambiguous.length} ${answer.type.label} types: ${rows.join(" and ")}`,
      "Check the exact variant on your booking"
    );
  }
  const t = answer.type;
  const name = plural(t.label);
  if (t.excluded) {
    const note = cfg.programExclusions?.note;
    return joinSentences(
      `${cfg.name}'s ${name} are not in the Starlink programme${note ? ` — ${note.toLowerCase()}` : ""}`
    );
  }
  const stale = answer.guideStale ? staleGuideNote(cfg) : null;
  if (t.equipped === 0) {
    return joinSentences(
      answer.guideStale
        ? `No ${cfg.name} ${t.label} was listed with Starlink ${cite}`
        : `No ${cfg.name} ${t.label} is listed with Starlink yet ${cite}`,
      stale
    );
  }
  if (t.equipped === t.total) {
    return joinSentences(`All ${t.total} ${cfg.name} ${name} have Starlink ${cite}`);
  }
  return joinSentences(
    `At least ${t.equipped} of ${t.total} ${cfg.name} ${name} have Starlink ${cite}`,
    stale,
    "The aircraft is assigned about two days before departure"
  );
}

function describeAssigned(
  cfg: AirlineConfig,
  answer: Extract<CarrierPrediction, { kind: "assigned_unconfirmed" }>
): string {
  const on = `Scheduled on ${answer.tail}${answer.programLabel ? ` (${answer.programLabel})` : ""}`;
  const g = guideRef(cfg, answer.guideUpdated);
  const guide = `the ${g.label}${g.date ? ` updated ${g.date}` : ""}`;
  if (answer.mark === "starlink") {
    return joinSentences(`${on}; listed with Starlink in ${guide}, not yet verified`);
  }
  const stale = answer.guideStale ? staleGuideNote(cfg) : null;
  if (answer.mark === null) return joinSentences(`${on}; not yet listed in ${guide}`, stale);
  if (stale) return joinSentences(`${on}; not on the Starlink list in ${guide}`, stale);
  const has = answer.mark === "legacy" ? "it has legacy WiFi" : "no WiFi listed";
  return joinSentences(`${on}; not on the Starlink list in ${guide} — ${has}`);
}

/** One-sentence prose for a CarrierPrediction — keeps REST and MCP wording identical.
 * `date` marks a dated lookup, which must not be told to pick a date. */
export function describeCarrierPrediction(
  cfg: AirlineConfig,
  answer: CarrierPrediction,
  opts: { date?: string | null } = {}
): string {
  if (answer.kind === "no_model") return answer.reason;
  if (answer.kind === "statement") return answer.answer.sentence;
  if (answer.kind === "type_progress") {
    const g = guideRef(cfg, answer.guideUpdated);
    return joinSentences(
      `On ${cfg.name}-operated flights, Starlink depends on the aircraft type. ${typeProgressSummary(answer.types, answer.guideStale)}`,
      `Per-aircraft status from the ${g.label}${g.date ? ` (updated ${g.date})` : ""}`
    );
  }
  if (answer.kind === "type_rate") return describeTypeRate(cfg, answer);
  if (answer.kind === "assigned_unconfirmed") return describeAssigned(cfg, answer);
  if (answer.kind === "partner_operated") {
    return joinSentences(
      `Operated by another airline (${answer.tail}) — ${cfg.name} fleet data doesn't apply to this flight`
    );
  }
  if (answer.kind === "type_split") {
    const rolling = rollingLabelOverride(cfg.code) ?? PHASE_LABEL.rolling;
    const parts = answer.groups.map(
      (g) => `${g.families.join("/")}: ${g.phase === "rolling" ? rolling : PHASE_LABEL[g.phase]}`
    );
    return joinSentences(
      `Starlink on ${cfg.name} is determined by aircraft type — ${parts.join("; ")}`,
      opts.date
        ? `No aircraft schedule is on file for this flight on ${opts.date} yet; aircraft are assigned about two days before departure`
        : "Check a specific flight and date to see which aircraft type is scheduled"
    );
  }
  const { sf, pen } = answer;
  if (answer.unseen) {
    const { flightNumber } = answer.unseen;
    return joinSentences(
      unseenLead(flightNumber, answer.unseen, unixNow()),
      unseenRule(answer.unseen)
    );
  }
  // The fleet page's percent for the same counts: a share, rounded down.
  const lead = `${approxShare(pen.pct)} Starlink probability`;
  if (answer.aircraft) {
    const said = answer.aircraft.sentence;
    return `${lead}: ${lowerFirst(said)}`;
  }
  // bandLabel drops the label's parentheses, so the hint is the only parenthetical.
  const band = `${bandLabel(sf.label)} aircraft${sf.flightNumberHint ? ` (${sf.flightNumberHint})` : ""}`;
  // A band that settles the answer gets no airline-wide rollout note: a
  // Hawaiian A330 flight has nothing to do with Alaska's 737s.
  if (pen.synthetic) {
    if (pen.pct >= 1) return joinSentences(`Yes: every ${band} has Starlink`);
    if (pen.pct <= 0) return joinSentences(`${lead}: ${band} don't have Starlink`);
    return joinSentences(`${lead}: ${band}`);
  }
  if (pen.chart) {
    const chart = `${lead}: ${cfg.shortName}'s own chart (${formatFactDate(pen.chart.asOf)}) counts`;
    return joinSentences(
      pen.chart.ourTotal
        ? `${chart} ${pen.equipped} ${band} as connected, and we hold ${pen.total}`
        : `${chart} ${pen.equipped} of the ${pen.total} ${band} as connected`,
      // The note calls a fixed band done (unfinishedBandShare).
      sf.penetrationOverride == null ? cfg.rollout.phaseNote : null
    );
  }
  return joinSentences(
    `${lead}: ${pen.equipped} of ${pen.total} ${band} have Starlink`,
    cfg.rollout.phaseNote
  );
}

/**
 * Per-subfleet install rates — the breakdown block compareRoute serves per
 * airline and the hub /compare pages render directly. A band the airline's
 * own chart counts reads the chart's share, as the flight answer's band does
 * (chartBandShare); the rest read the full roster. Empty when the roster
 * holds no penetration data for the carrier.
 */
export function subfleetBreakdown(cfg: AirlineConfig, reader: ScopedReader): SubfleetBreakdown[] {
  const penMap = reader.getSubfleetPenetration();
  if (penMap.size === 0) return [];
  return cfg.subfleets.map((sf) => {
    const p = chartBandShare(cfg, reader, sf) ??
      subfleetPenetration(penMap, sf) ?? {
        synthetic: false as const,
        equipped: 0,
        total: 0,
        pct: 0,
      };
    return { key: sf.key, label: sf.label, hint: sf.flightNumberHint, ...p };
  });
}

/**
 * The band an aircraft type belongs to: by the types each band lists, where
 * the airline lists them (Alaska, whose numbers partner metal also flies), else
 * by the classifier that sorts the roster into the bands the rates count.
 */
function aircraftSubfleet(
  cfg: AirlineConfig,
  aircraftType: string | null
): SubfleetDef | undefined {
  if (!aircraftType) return undefined;
  if (cfg.subfleets.some((sf) => sf.families)) {
    const family = normalizeAircraftType(aircraftType);
    return cfg.subfleets.find((sf) => sf.families?.includes(family));
  }
  const key = cfg.classifyFleet?.(aircraftType);
  return cfg.subfleets.find((sf) => sf.key === key);
}

/**
 * The marketing numbers a pair's route board lists, one way round: each
 * logged on it this week or in the live schedule (with its legs), and each
 * the route cache trusts (getRouteFlightNumbers' history rule) and sighted
 * within ROUTE_RECENT_DAYS of the airline's newest observation (with its
 * sighting count). The route board and the route compare both read the pair
 * through here, so the compare never prices a number the board doesn't list.
 */
export function routeBoardFlights(
  reader: ScopedReader,
  origin: string,
  destination: string,
  nowSec = unixNow()
): { legsByFlight: Map<string, RouteFlightLeg[]>; sightings: Map<string, number> } {
  const legsByFlight = new Map<string, RouteFlightLeg[]>();
  for (const l of reader.getRouteFlightLegs(origin, destination, nowSec)) {
    const list = legsByFlight.get(l.flight_number);
    if (list) list.push(l);
    else legsByFlight.set(l.flight_number, [l]);
  }
  const anchor = reader.getObservationAnchor() || nowSec;
  const lastSeen = reader.getRouteFlightLastSeen(origin, destination);
  const sightings = new Map<string, number>();
  for (const f of reader.getRouteFlightNumbers(origin, destination).flightNumbers) {
    if (f.scheduled === 1 || anchor - (lastSeen.get(f.flight_number) ?? 0) <= ROUTE_RECENT_SEC) {
      sightings.set(f.flight_number, f.times);
    }
  }
  return { legsByFlight, sightings };
}

/**
 * The bands seen flying a nonstop pair, either way round, from the numbers
 * its route board lists. A number speaks by the band most of its placed
 * departures on this pair flew (the log's week and the flown record's year),
 * so one swap doesn't add a band; by its number band only where no departure
 * is placed. United's UA3907, a 3000-range number, flew SFO-HNL on a 737 MAX
 * 8, and its band alone priced the pair 36-77% with no regional jet on it.
 * A number the board leaves out adds nothing: SFO-EWR and DEN-HNL read
 * 37-78% from regional-range numbers the route cache held from before the
 * week, on pairs no regional jet can fly. A band an operating partner flies
 * also needs the partner's own route rule to say yes (typeRuleAnswer).
 */
export function observedSubfleets(
  cfg: AirlineConfig,
  reader: ScopedReader,
  origin: string,
  destination: string,
  nowSec = unixNow()
): Set<string> {
  const numbers = boardNumbers(reader, origin, destination, nowSec);
  return bandsFlying(cfg, reader, origin, destination, numbers);
}

/** Every number the route board lists on a pair, either way round. */
function boardNumbers(
  reader: ScopedReader,
  origin: string,
  destination: string,
  nowSec: number
): Set<string> {
  const numbers = new Set<string>();
  for (const [o, d] of [
    [origin, destination],
    [destination, origin],
  ]) {
    const { legsByFlight, sightings } = routeBoardFlights(reader, o, d, nowSec);
    for (const fn of [...legsByFlight.keys(), ...sightings.keys()]) numbers.add(fn);
  }
  return numbers;
}

/** Every number on record for a pair, either way round and of any age. */
function recordNumbers(reader: ScopedReader, origin: string, destination: string): Set<string> {
  const numbers = new Set<string>();
  for (const [o, d] of [
    [origin, destination],
    [destination, origin],
  ]) {
    for (const f of reader.getRouteFlightNumbers(o, d).flightNumbers) numbers.add(f.flight_number);
    for (const fn of reader.getFlownRouteNumbers(o, d)) numbers.add(fn);
  }
  return numbers;
}

/**
 * Whether a band this week's board doesn't show was seen flying the pair
 * earlier. Each number costs a read of its year, so this week's, already
 * read, are left out, and the first that flew the band ends it.
 */
function seenEarlier(
  cfg: AirlineConfig,
  reader: ScopedReader,
  origin: string,
  destination: string,
  band: string
): boolean {
  const week = boardNumbers(reader, origin, destination, unixNow());
  for (const fn of recordNumbers(reader, origin, destination)) {
    if (!week.has(fn) && bandsFlying(cfg, reader, origin, destination, [fn]).has(band)) return true;
  }
  return false;
}

/**
 * The bands that fly a nonstop pair, and whether anyone was seen flying it
 * this week. The route board's week decides when it lists the pair. When it
 * doesn't (Newark-Nantucket in December, out of season), the pair is read
 * from every number it holds on record either way round: the route cache's,
 * of any age, under the board's history rule, and the flown record's year,
 * which alone holds a nonstop only lookups have seen (Los Angeles-London).
 * So a summer-only Express route still reads as
 * Express rather than as the mainline share its absence would suggest. Empty
 * when the pair has no nonstop on record.
 */
export function pairSubfleets(
  cfg: AirlineConfig,
  reader: ScopedReader,
  origin: string,
  destination: string,
  nowSec = unixNow()
): { seen: Set<string>; thisWeek: boolean } {
  const week = observedSubfleets(cfg, reader, origin, destination, nowSec);
  if (week.size > 0) return { seen: week, thisWeek: true };
  const numbers = recordNumbers(reader, origin, destination);
  return { seen: bandsFlying(cfg, reader, origin, destination, numbers), thisWeek: false };
}

function bandsFlying(
  cfg: AirlineConfig,
  reader: ScopedReader,
  origin: string,
  destination: string,
  numbers: Iterable<string>
): Set<string> {
  const onPair = (a: string, b: string | null) =>
    (a === origin && b === destination) || (a === destination && b === origin);
  // The partner's rule decides its band here as it decides the partner's own
  // line: Lihue-Oakland read "Hawaiian-operated 100%" on Alaska's line from old
  // AS800s, and Honolulu-Kahului from one-off Airbus flights (AS9922).
  const flies = new Map<string, boolean>();
  const credited = ({ flownBy }: SubfleetDef): boolean => {
    if (!flownBy) return true;
    const known = flies.get(flownBy) ?? partnerFlies(flownBy, reader, origin, destination);
    flies.set(flownBy, known);
    return known;
  };
  const seen = new Set<string>();
  const add = (sf: SubfleetDef | undefined) => {
    if (sf && credited(sf)) seen.add(sf.key);
  };
  for (const fn of numbers) {
    const flown = new Map<SubfleetDef, number>();
    for (const r of sightedOn(cfg, reader, fn)) {
      const sf = onPair(r.departure_airport, r.arrival_airport)
        ? aircraftSubfleet(cfg, r.aircraft_type)
        : undefined;
      if (sf) flown.set(sf, (flown.get(sf) ?? 0) + 1);
    }
    const most = Math.max(0, ...flown.values());
    if (most === 0) add(numberBand(cfg, reader, fn));
    for (const [sf, n] of flown) if (n === most) add(sf);
  }
  return seen;
}

/**
 * A pair with a route page, and none of the airline's Starlink planes on it
 * this week, either way round. Those are the planes we follow, so their
 * absence over a week is news; a plane without Starlink shows only when
 * someone looks its flight up, so an empty board alone says nothing of whether
 * the route flies (Washington-Albany, seen by none, flew several times a day
 * in October 2026). Either way round because a route flown one way is flown
 * back, and many are held one way only. Not said of a pair held only from
 * ferries, charters or diversions (leftOutOfRouteCensus): nobody can book
 * Tampa-Milwaukee, and "may still fly it" would say otherwise. Asked only of an
 * airline whose flights we log plane by plane (United), and not once the feed
 * itself has been quiet for a day.
 */
export function starlinkUnseenOnPair(
  reader: ScopedReader,
  origin: string,
  destination: string,
  nowSec = unixNow()
): boolean {
  if (reader.scope === "ALL" || !AIRLINES[reader.scope]?.flightHistoryModel) return false;
  if (nowSec - reader.getObservationAnchor() > DAY_SEC) return false;
  if (!reader.routeHasData(origin, destination) && !reader.routeHasData(destination, origin)) {
    return false;
  }
  if (reader.leftOutOfRouteCensus(origin, destination, nowSec)) return false;
  const from = isoDateDaysAgo(ROUTE_RECENT_DAYS, nowSec);
  return (
    reader.getStarlinkPairDates(origin, destination, from, nowSec).length === 0 &&
    !reader.starlinkDrawOnPair(origin, destination, nowSec - ROUTE_RECENT_SEC)
  );
}

/** Said after a route answer whose pair has records, none of them this week. */
const UNSEEN_THIS_WEEK = " · no flight seen this week";

/** Days a Starlink plane must be seen on a pair before the type rule says yes
 * there: a diversion or a one-off swap is one day. */
const TYPE_RULE_MIN_DAYS = 2;

/**
 * The airline's type rule for a pair (Hawaiian's), null where it says nothing.
 * The rule knows only the two airports, so a yes also needs the airline's
 * Starlink planes seen on the pair, either way round: Kona-Seattle read
 * Hawaiian 100% while only Alaska's 737s flew it. A week unseen (a gap in our
 * reads, a pause between seasons) keeps the yes and says so; a pair unseen for
 * TRAILING_WINDOW_DAYS loses it until its flights are scheduled again. Both
 * run back from the airline's newest observation, so a stalled feed ages
 * nothing out. A no needs no sighting: we don't poll the 717s it rests on.
 */
function typeRuleAnswer(
  cfg: AirlineConfig,
  reader: ScopedReader,
  o: string,
  d: string
): RouteCompareResult | null {
  const rule = cfg.routeTypeRule?.(o, d);
  if (!rule) return null;
  let reason = rule.reason;
  if (rule.probability > 0) {
    const nowSec = unixNow();
    const anchor = reader.getObservationAnchor() || nowSec;
    const from = isoDateDaysAgo(TRAILING_WINDOW_DAYS, anchor);
    const days = reader.getStarlinkPairDates(o, d, from, nowSec);
    if (days.length < TYPE_RULE_MIN_DAYS) return null;
    if (days[days.length - 1] < isoDateDaysAgo(ROUTE_RECENT_DAYS, anchor)) {
      reason += UNSEEN_THIS_WEEK;
    }
  }
  return {
    ...brand(cfg),
    kind: "type_rule",
    probability: rule.probability,
    breakdown: [],
    reason,
  };
}

/** Does an operating partner's own rule say yes for the pair? */
function partnerFlies(
  code: string,
  reader: ScopedReader,
  origin: string,
  destination: string
): boolean {
  const partner = AIRLINES[code];
  const own = reader.partnerReader(partner.code);
  return (typeRuleAnswer(partner, own, origin, destination)?.probability ?? 0) > 0;
}

/**
 * One airline's Starlink odds on a NONSTOP O-D pair.
 *
 * Reports the install rate across the subfleet(s) the carrier flies nonstop
 * on this route — equipped tails ÷ all tails in that subfleet, from the full
 * fleet roster. NOT a best-case-routing optimizer (the previous planItinerary
 * approach returned 97% for UA SFO-AUS via OMA, which nobody books).
 * A pair with no nonstop on record reads no_data: the subfleets we never see
 * on it can't be inferred from that absence, since nothing says it is flown.
 * Returns null when the roster has no penetration data for the carrier.
 */
export function compareRouteForAirline(
  cfg: AirlineConfig,
  reader: ScopedReader,
  origin: string,
  destination: string
): RouteCompareResult | null {
  const o = origin.toUpperCase().trim();
  const d = destination.toUpperCase().trim();
  // A community-source carrier's route doesn't pin the aircraft type any more
  // than its flight number does; any route number would be a blend.
  if (cfg.communitySource) {
    return {
      ...brand(cfg),
      kind: "no_data",
      probability: -1,
      breakdown: [],
      reason: "Depends on aircraft type",
    };
  }
  // flight_routes has no airline column, so the prefix glob would attribute
  // shared-regional rows (OO/SKW for SkyWest, ENY/PDT etc.) to UA. flight_routes
  // is written via rowFlightNumber → marketing IATA, so iata+icao is enough.
  const prefixes = [cfg.iata, cfg.icao];

  // ---- 1. Type-deterministic carriers (HA today) ----
  if (cfg.routeTypeRule) {
    const answer = typeRuleAnswer(cfg, reader, o, d);
    if (answer && (answer.probability > 0 || reader.airlineServesAirports(prefixes, o, d))) {
      return answer;
    }
    // Symmetry: HA renders no_data on a pair it isn't seen on instead of vanishing.
    return { ...brand(cfg), kind: "no_data", probability: -1, breakdown: [], reason: "" };
  }

  // ---- 2. Unbiased per-subfleet penetration from full roster ----
  const penArr = subfleetBreakdown(cfg, reader);
  if (penArr.length === 0) return null;
  const maxPct = Math.max(...penArr.map((p) => p.pct));
  const defOf = (key: string) => cfg.subfleets.find((s) => s.key === key);
  // A route-scoped subfleet (HA 717 interisland) is only credited where it is
  // observed — never as the "lowest sibling" of an unrelated route.
  const inferable = penArr.filter((p) => !defOf(p.key)?.routeScoped);

  // ---- 3. Which subfleet(s) fly this nonstop? ----
  const { seen, thisWeek } = pairSubfleets(cfg, reader, o, d);
  const dated = (reason: string) => (thisWeek ? reason : reason + UNSEEN_THIS_WEEK);

  let result: RouteCompareResult;
  if (!thisWeek && starlinkUnseenOnPair(reader, o, d)) {
    result = {
      ...brand(cfg),
      kind: "no_data",
      probability: -1,
      breakdown: [],
      reason: noStarlinkPlaneSeen(cfg.shortName),
      starlinkUnseen: true,
    };
  } else if (seen.size === 1) {
    const sf = penArr.find((p) => seen.has(p.key))!;
    // We can prove the high-pen subfleet flies the route, but NOT that the
    // low-pen one doesn't (it's invisible to us). When the seen subfleet is
    // the high one and a low-pen (<50%) sibling exists, show the honest
    // range — otherwise SEA-ANC reads "AS 100%" when it's mostly 737s at 0%.
    const lowSibling = inferable.find((p) => p.key !== sf.key && p.pct < 0.5);
    if (sf.pct === maxPct && lowSibling) {
      const bd = [sf, lowSibling].sort((a, b) => b.pct - a.pct);
      // A week without the other kind proves little: United's planes without
      // Starlink are seen only when someone looks their flight up. So say it
      // is this week's flights, and whether older records hold the other kind.
      const seenHere = `${shortLabel(sf.label)} on the flights seen here`;
      const heldBefore = thisWeek && seenEarlier(cfg, reader, o, d, lowSibling.key);
      result = {
        ...brand(cfg),
        kind: "observed_mixed",
        probability: (sf.pct + lowSibling.pct) / 2,
        lo: lowSibling.pct,
        hi: sf.pct,
        breakdown: bd,
        oneKindSeen: true,
        reason: `${thisWeek ? `${seenHere} this week` : dated(seenHere)}. ${shortLabel(lowSibling.label)}, ${heldBefore ? "seen here earlier" : "if it flies this route too"}: ${approxShare(lowSibling.pct)}`,
      };
    } else {
      result = {
        ...brand(cfg),
        kind: "observed_single",
        probability: sf.pct,
        breakdown: [sf],
        reason: dated(
          sf.synthetic
            ? `${shortLabel(sf.label)} on this route — ${defOf(sf.key)?.overrideReason ?? "Starlink-equipped fleet"}`
            : `${shortLabel(sf.label)} on this route — ${fmt(sf.equipped)} of ${fmt(sf.total)} equipped`
        ),
      };
    }
  } else if (seen.size >= 2) {
    // Do NOT frequency-weight by observed FN count: the observation set is
    // Starlink-biased toward the high-penetration subfleet, so weighting
    // would systematically overstate. Show the honest range + the rule.
    const bd = penArr.filter((p) => seen.has(p.key)).sort((a, b) => b.pct - a.pct);
    const lo = Math.min(...bd.map((b) => b.pct));
    const hi = Math.max(...bd.map((b) => b.pct));
    result = {
      ...brand(cfg),
      kind: "observed_mixed",
      probability: (lo + hi) / 2,
      lo,
      hi,
      breakdown: bd,
      reason: dated("Depends on flight number"),
    };
  } else {
    // Always render every public airline so the panel is symmetric — a
    // missing carrier reads as inconsistent ("why is AS shown but UA
    // isn't on the same route?"). no_data is honest about the gap.
    result = {
      ...brand(cfg),
      kind: "no_data",
      probability: -1,
      breakdown: [],
      reason: "No route data yet",
    };
  }

  // ---- 5. Invariant guard ----
  // No non-rule result may exceed this airline's best-equipped subfleet rate.
  // This is the bug class we're fixing (UA SFO-AUS at 97% > 64% express ceiling).
  const top = result.hi ?? result.probability;
  if (result.kind !== "no_data" && top > maxPct + 1e-6) {
    throw new Error(
      `compareRoute invariant: ${cfg.code} ${o}-${d} = ${top.toFixed(3)} > ceiling ${maxPct.toFixed(3)}`
    );
  }
  return result;
}

/** Per-airline Starlink odds for a NONSTOP O-D pair across all public carriers. Hub-only. */
export function compareRoute(
  getReader: (code: string) => ScopedReader,
  origin: string,
  destination: string
): RouteCompareResult[] {
  const out: RouteCompareResult[] = [];
  for (const cfg of publicAirlines()) {
    const r = compareRouteForAirline(cfg, getReader(cfg.code), origin, destination);
    if (r) out.push(r);
  }

  // Every-carrier-no_data ⇒ garbage route ⇒ empty (the panel's empty-state copy
  // covers it). If ANY carrier has data, or no Starlink plane on a pair it has
  // flown, keep the no_data rows for symmetry.
  if (out.every((r) => r.kind === "no_data" && !r.starlinkUnseen)) return [];

  return rankCompared(out);
}

/**
 * Best first, no_data last: by the average of the airline's flights, else the
 * middle of its range. Never by the range's upper end: one Alaska E175 among
 * 537 flights put Alaska (100%) above United on Los Angeles-Seattle.
 */
export function rankCompared(results: RouteCompareResult[]): RouteCompareResult[] {
  const rank = (r: RouteCompareResult) => (r.kind !== "no_data" ? 2 : r.starlinkUnseen ? 1 : 0);
  const share = (r: RouteCompareResult) => r.flightsAverage ?? r.probability;
  return [...results].sort((a, b) => rank(b) - rank(a) || share(b) - share(a));
}

/**
 * Route answer for carriers without a flight-history model. The type rule's
 * yes needs the pair seen flown, as in compareRoute (typeRuleAnswer); its no
 * (interisland 717s) answers without compareRoute's serves-both-airports gate,
 * since the equipment class decides it wherever the carrier flies. Null =
 * nothing better than "no model" to say.
 */
export function carrierRouteAnswer(
  cfg: AirlineConfig,
  reader: ScopedReader,
  origin: string,
  destination: string
): RouteCompareResult | null {
  const o = origin.toUpperCase().trim();
  const d = destination.toUpperCase().trim();
  if (cfg.routeTypeRule) return typeRuleAnswer(cfg, reader, o, d);
  // A split-phase carrier without a route rule (QR): the route doesn't pin
  // the family either, so a roster-penetration number would be the same
  // dishonest blend the predict path refuses — say no-model instead.
  if (phaseSplit(cfg) || cfg.communitySource) return null;
  const r = compareRouteForAirline(cfg, reader, o, d);
  return r && r.kind !== "no_data" ? r : null;
}

// ============================================================================
// Itinerary planning (multi-stop graph search)
// ============================================================================

export const MIN_LEG_PROBABILITY = 0.3;

// Probability for confirmed near-term Starlink assignments (same-day in
// upcoming_flights, verified-Starlink tail) of the airlines whose assignments
// nobody has followed to departure. United's have been, by type and hours
// ahead (yesShare): counting every swap as a loss is what made its regional
// planes read as less sure than mainline ones here, when what a regional swap
// brings nearly always has Starlink too. A plane known to have none takes its
// chance of a swap from these where nothing better is known (noShare).
// Discount = observed aircraft-swap rate
// from our own verification log ('Aircraft mismatch' errors).
//
// Re-measured from verification.check{result:aircraft_mismatch} by fleet:
//   30d  express 381/4,233 = 9.00%   mainline 261/5,235 = 4.99%
//   90d  express 971/12,178 = 7.97%  mainline 760/13,685 = 5.56%
// Corroborated by adsb_shadow.observations at 8.4% overall.
//
// The old mainline value (0.65, from an assumed ~35% swap rate) was ~30 points
// too low and had the ordering backwards — mainline now swaps LESS than
// express. It sits between MIN_LEG_PROBABILITY and the 0.7 strong-direct gate,
// so it was materially changing which itineraries got shown.
const CONFIRMED_PROB = {
  express: 0.9, // 1 - ~9% observed swap rate
  mainline: 0.95, // 1 - ~5% observed swap rate
};

export type ItineraryLeg = BasePrediction & {
  route: string;
  duration_hours: number | null;
  // True if this leg comes from a confirmed near-term Starlink assignment in
  // upcoming_flights (not historical prediction). Render differently.
  confirmed?: boolean;
  // duration_hours was backfilled by routeHours() rather than observed on this flight.
  duration_estimated?: boolean;
  /** Usual local departure at the leg's origin ("8:15 AM"), when one is on record. */
  typical_departure?: string;
  /** Usual local arrival at the leg's destination, from the departure plus duration. */
  typical_arrival?: string;
  /** Days from the local date it leaves on to the one it lands on: 1 for a
   * night flight, -1 over the date line. Absent when they are the same date. */
  arrival_day_offset?: number;
  /** Origin-local date the leg flies on, given a searched date: a later leg can be the next day. */
  date?: string;
  /**
   * What the times rest on, in the route board's words: "usual" once the
   * flight was seen on USUAL_TIME_DAYS days, else its "next" scheduled
   * departure or the one "last_seen".
   */
  time_basis?: TimeBasis;
  /** Local days the flight was seen on this pair, the timed leg's evidence. */
  days_seen?: number;
  /** Seen flying on the weekday of `date` (true), or never while our records would
   * show it (false, legWeekdays); absent undated, or where they can't tell. */
  runs_on_date?: boolean;
  /**
   * True: a plane is down to fly the flight on `date`, and the times are that
   * day's. False: the Starlink planes' schedule is in for the hours it leaves
   * in (scheduleHeld), and none is down to fly it. Absent undated, on hours not
   * in yet, and on a leg that isn't offered for its Starlink odds.
   */
  seen_on_date?: boolean;
  /** The flight's usual odds, where `probability` is lower because no Starlink
   * plane is down to fly it on `date` (oddsWithoutPlane), or one known to have
   * none is (swapOdds). */
  usual_probability?: number;
  /** Beside usual_probability: why the odds are lower, in a sentence. */
  odds_note?: string;
};

export type TimeBasis = "usual" | "next" | "last_seen";

/** Logged days a departure time needs before the board or the planner calls it usual. */
export const USUAL_TIME_DAYS = 3;

export interface Itinerary {
  via: string[]; // connection hub(s) in order, empty for direct
  legs: ItineraryLeg[];
  joint_probability: number; // P(all legs have Starlink) = product of leg probs
  at_least_one_probability: number; // P(at least one leg has Starlink)
  coverage: "full" | "partial"; // "full"=all legs in Starlink graph, "partial"=positioning leg needed
  // Time-aware metrics — these are what users actually care about for trade-off decisions.
  // A "92% Starlink" 2-hour leg after a 5-hour no-Starlink leg is ~1.8h of Starlink out of 7h flying.
  total_flight_hours: number | null; // null if any leg duration unknown
  // Σ(leg_probability × leg_duration), without a leg on a plane known to have no
  // Starlink; null if any duration unknown
  expected_starlink_hours: number | null;
  // coverage_ratio = expected_starlink_hours / total_flight_hours. This is the
  // ranking metric: maximizing raw eSL hours pathologically prefers 10h 3-stop
  // routes over a 1h 92% direct. Coverage ratio treats them fairly.
  coverage_ratio: number | null;
  /**
   * "same_day": every leg has a usual time and each connection leaves at least
   * connectionMinutes after the previous leg usually lands. "unknown": a
   * leg has no time on record (or is an any-flight positioning leg), so the
   * connection could not be checked.
   */
  schedule?: "same_day" | "unknown";
  /** Minutes on the ground at each stop, in order; null where unknown. */
  connection_minutes?: Array<number | null>;
  /** First usual departure to last usual arrival, layovers included; null if any part is unknown. */
  elapsed_hours?: number | null;
}

/** One flight number on one pair, before its odds are dated. */
interface EdgeOption {
  /** flight|dep|arr with the flight as its departure slot (slotFlightKey), keying confirmed assignments. */
  slot: string;
  /** The number as the odds were asked for it (the airline's spelling). */
  flight: string;
  /** History-only prediction (flight_number is the UA spelling). */
  hist: Prediction;
  /** What the pair's options are listed by: `hist`, or on a dated search its
   * odds on the searched day (legOddsOnDate). */
  odds: number;
  route: string;
  departure: string;
  arrival: string;
  duration_hours: number | null;
  /** Usual departure, minutes after local midnight at the origin; null when unknown. */
  minutes: number | null;
  /** Local days the flight was seen on the pair (logged, plus its scheduled one). */
  days: number;
  /** Weekdays ("Sat") of those days. */
  weekdays: ReadonlySet<string>;
  /** The scheduled departure the time is read from (unix); null when unknown. */
  newest: number | null;
  /** Its departure on each local day on record for the pair. */
  onDay: ReadonlyMap<string, LoggedDeparture> | undefined;
}

/** One pair's flights with somewhere to go to: the airport, and its options, best odds first. */
type Onward = [airport: string, options: readonly EdgeOption[]];

/**
 * Every flight number on each pair, best odds first. A connection has to pick
 * the flight that leaves after the previous one lands, not the best number on
 * the pair; keeping one edge per pair is what showed itineraries whose second
 * flight had left before the first one landed.
 *
 * A pair is priced when it is first asked for, since a trip weighs only the
 * pairs on its way: of some 2,000, a domestic trip asks for a few hundred.
 */
interface RouteGraph {
  /** The pair's options, or undefined when none clears the odds floor. */
  options(from: string, to: string): readonly EdgeOption[] | undefined;
  /** The airports `wanted` lets through with flights from `from`, in the order
   * the schedule names their first option. */
  onwardFrom(from: string, wanted: (to: string) => boolean): Onward[];
  /** The same for flights to `to`: each airport they leave from, in the order
   * the schedule names its first option to anywhere. */
  inboundTo(to: string, wanted: (from: string) => boolean): Onward[];
}

/** The verified Starlink plane down to fly a leg. */
interface ConfirmedPlane {
  fleet: "express" | "mainline";
  aircraft: string | null;
  departs: number;
  /** When its row was read. */
  readAt: number;
}

/** A plane known to have no Starlink, and the usual odds of the leg it is down to fly. */
interface WithoutStarlink {
  tail: string;
  usual: number;
  /** The community sheet lists it with Starlink and our checks don't confirm it. */
  unconfirmed: boolean;
}

/**
 * The odds of a flight whose plane is known to have no Starlink: how often one
 * like it gives way to a plane with it, and never better than the flight's
 * usual odds, which count such swaps too.
 */
function swapOdds(
  reader: ScopedReader,
  flight: string,
  usual: number,
  no: StoredNoLeg,
  nowSec: number
): number {
  const share =
    reader.scope === AHEAD_SHARES.airline
      ? noShare(no.aircraft_type, (no.departure_time - nowSec) / 3600)
      : null;
  return share === null
    ? (1 - CONFIRMED_PROB[scopeBand(reader, flight)]) * usual
    : Math.min(share, usual);
}

/** One day's departures on Starlink planes, keyed flight|dep|arr. */
interface DayPlanes {
  /** Confirmed legs (starlinkPlanesOn). */
  verified: Map<string, ConfirmedPlane>;
  /** Every departure a listed plane is down to fly, verified or not. */
  planned: ReadonlySet<string>;
}

/**
 * Same-day departures whose newest row is on a VERIFIED-Starlink tail
 * (verified_wifi = 'Starlink', not NULL — spreadsheet-listed-but-unverified
 * planes don't get the confirmed tier), keyed flight|dep|arr. Newest per
 * departure as the flight check reads it: after a swap the old tail's row
 * lingers until that tail is read again, and it must not confirm the leg.
 * Only valid for a date our upcoming_flights snapshot covers; outside it the
 * map is simply empty. The flight is its slot key: one departure is stored as
 * SKW5771 on one row and OO5771 on another, and the graph's option for it may
 * come from either.
 */
function starlinkPlanesOn(reader: ScopedReader, date: string): DayPlanes {
  const out = new Map<string, ConfirmedPlane>();
  const planned = new Set<string>();
  const window = flightDateWindow(date);
  if (!window) return { verified: out, planned };
  // Match rows on the departure airport's LOCAL date over the widened bounds,
  // same as check-flight core — a strict UTC day window drops verified evening
  // departures (SFO 6pm = 01:00Z next day) and seeds the wrong day's tail.
  const rows = scheduledRows(reader).filter(
    (r) => r.departure_time >= window.queryStart && r.departure_time < window.queryEnd
  );
  const onDate = rows.filter((r) =>
    r.localDate === null ? onLocalDate(date, window, r.row) : r.localDate === date
  );
  // Only a verified row on the date can confirm, so only its departure time's
  // rows are weighed by the newest-row rule.
  const confirmable = new Set<ScheduledRow>();
  const times = new Set<number>();
  for (const r of onDate) {
    planned.add(r.edge);
    if (rowEvidence(r.row) !== "verified") continue;
    confirmable.add(r);
    times.add(r.departure_time);
  }
  const rivals = rows.filter((r) => times.has(r.departure_time));
  for (const r of newestPerDeparture(rivals, (k) => `${k.slot}|${k.departure_time}`)) {
    if (confirmable.has(r)) out.set(r.edge, confirmedPlane(r.row));
  }
  confirmSightings(reader, date, window, onDate, out);
  return { verified: out, planned };
}

/** A schedule row on a listed plane, with what the planner keys it by. */
interface ScheduledRow {
  row: StarlinkEdgeRow;
  slot: string;
  /** Its edgeKey. */
  edge: string;
  /** The day it leaves at its airport; null for an airport without a zone. */
  localDate: string | null;
  departure_time: number;
  last_updated: number;
}

/** The whole schedule on listed planes, some days of it, keyed once until a
 * write for every date that is asked for: a trip reads two. */
const scheduledRows = (reader: ScopedReader): readonly ScheduledRow[] =>
  reader.untilWrite("scheduledRows", () =>
    reader.getStarlinkEdgeRows().map((row) => {
      const slot = slotFlightKey(row.flight_number, reader.scope) ?? row.flight_number;
      const zone = airportTimezone(row.departure_airport);
      return {
        row,
        slot,
        edge: edgeKey(slot, row.departure_airport, row.arrival_airport),
        localDate: zone ? departureClock(row.departure_time, zone).date : null,
        departure_time: row.departure_time,
        last_updated: row.last_updated,
      };
    })
  );

const confirmedPlane = (
  row: Pick<StarlinkEdgeRow, "fleet" | "aircraft_type" | "departure_time" | "last_updated">
): ConfirmedPlane => ({
  fleet: row.fleet === "mainline" ? "mainline" : "express",
  aircraft: row.aircraft_type,
  departs: row.departure_time,
  readAt: row.last_updated,
});

/** The flight's digits as a number (SKW05406 → 5406), or -1 with none. */
function flightDigits(fn: string): number {
  let n = 0;
  let scale = 1;
  let i = fn.length - 1;
  for (; i >= 0; i--) {
    const c = fn.charCodeAt(i) - 48;
    if (c < 0 || c > 9) break;
    n += c * scale;
    scale *= 10;
  }
  return i === fn.length - 1 ? -1 : n;
}

/**
 * A listed tail an earlier lookup logged on the flight, newer than our last
 * read of that tail's schedule, answers the flight check as the schedule row
 * it stands in for (getListedSightings), so it confirms the leg here too.
 * Only on the flight check's terms: a leg the schedule holds a plane for on
 * the date answers from the schedule, not the log, and of the sightings left
 * the newest per departure decides, across spellings, so a later swap off the
 * tail (another aircraft logged, or a lookup that withdrew it) wins.
 */
function confirmSightings(
  reader: ScopedReader,
  date: string,
  window: NonNullable<ReturnType<typeof flightDateWindow>>,
  /** The schedule's rows on the date. */
  scheduledOn: readonly ScheduledRow[],
  out: Map<string, ConfirmedPlane>
): void {
  const slotOf = (fn: string) => slotFlightKey(fn, reader.scope) ?? fn;
  const departureOf = (slot: string, airport: string) => `${slot}|${icaoToIata(airport)}`;
  const scheduled = new Set(scheduledOn.map((r) => departureOf(r.slot, r.row.departure_airport)));
  const open = reader
    .getListedSightingsBetween(
      window.queryStart,
      window.queryEnd,
      (r) =>
        onLocalDate(date, window, r) &&
        !scheduled.has(departureOf(slotOf(r.flight_number), r.departure_airport))
    )
    .map((row) => ({
      row,
      slot: slotOf(row.flight_number),
      departure_time: row.departure_time,
      last_updated: row.last_updated,
    }));
  let logged: Map<string, LoggedDepartureRow[]> | undefined;
  const loggedOn = () => {
    if (!logged) {
      logged = new Map();
      for (const r of reader.getLoggedDepartures(date)) {
        const key = `${r.flight_number}|${r.departure_airport}`;
        const rows = logged.get(key);
        if (rows) rows.push(r);
        else logged.set(key, [r]);
      }
    }
    return logged;
  };
  for (const { row, slot } of newestPerDeparture(
    open,
    (k) => `${k.slot}|${k.row.departure_airport}`
  )) {
    if (rowEvidence(row) !== "verified") continue;
    if (!newestOnDeparture(reader, date, row, loggedOn)) continue;
    out.set(edgeKey(slot, row.departure_airport, row.arrival_airport), confirmedPlane(row));
  }
}

/**
 * Whether the sighting's tail is still the newest logged on its departure
 * under any of the flight's spellings. The whole-day read can only rule out a
 * rival under the sighting's own spelling, and a tail read's row is never a
 * sighting: a lookup logs AS3442, while a tail read keeps SkyWest-for-Alaska
 * as SKW3442, so a newer tail there must still outrank the older sighting.
 *
 * The day's log is read once (`logged`, by spelling and departure airport,
 * newest first) rather than once per sighting. Two tails tied on both stamps
 * have no order of their own, so a tie asks getLoggedAircraft, whose order
 * decided it before.
 */
function newestOnDeparture(
  reader: ScopedReader,
  date: string,
  row: Pick<Flight, "airline" | "flight_number" | "departure_airport" | "tail_number">,
  logged: () => ReadonlyMap<string, readonly LoggedDepartureRow[]>
): boolean {
  const cfg = AIRLINES[row.airline];
  const digits = flightDigits(row.flight_number);
  const variants =
    cfg && digits >= 0
      ? buildAirlineFlightNumberVariants(cfg, `${cfg.iata}${digits}`)
      : [row.flight_number];
  let newest: LoggedDepartureRow | undefined;
  let tied = false;
  for (const v of variants) {
    for (const r of logged().get(`${v}|${row.departure_airport}`) ?? []) {
      if (
        !newest ||
        r.last_seen > newest.last_seen ||
        (r.last_seen === newest.last_seen && r.first_seen > newest.first_seen)
      ) {
        newest = r;
        tied = false;
      } else if (
        r.last_seen === newest.last_seen &&
        r.first_seen === newest.first_seen &&
        r.tail_number !== newest.tail_number
      ) {
        tied = true;
      }
    }
  }
  if (tied) {
    const first = reader
      .getLoggedAircraft(variants, date)
      .find((a) => a.departure_airport === row.departure_airport);
    return !first || first.tail_number === row.tail_number;
  }
  return !newest || newest.tail_number === row.tail_number;
}

const edgeKey = (slot: string, dep: string, arr: string) => `${slot}|${dep}|${arr}`;
/** The flight of an edgeKey. */
const slotFlightOf = (key: string) => key.slice(0, key.indexOf("|"));

const slotEdgeKey = (reader: ScopedReader, flight: string, dep: string, arr: string) =>
  edgeKey(slotFlightKey(flight, reader.scope) ?? flight, dep, arr);

const nextIsoDate = (date: string) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

// The graph asks for a weekday and a local clock on every edge of every plan,
// thousands a call; through Intl that was most of #275's added time. Both are
// pure in their inputs, so each is worked out once.
const weekdayNames = new Map<string, string>();
const weekdayOf = (date: string): string => {
  let name = weekdayNames.get(date);
  if (name === undefined) {
    if (weekdayNames.size >= 4096) weekdayNames.clear();
    name = zonedWeekday(Date.parse(`${date}T12:00:00Z`) / 1000, "UTC");
    weekdayNames.set(date, name);
  }
  return name;
};

const localDates = new Map<string, string>();
/**
 * matchesLocalDate, with each departure's local date at its airport worked
 * out once: the confirmed tier asks it of every row of a two-day window, twice
 * a dated plan.
 */
function onLocalDate(
  date: string,
  window: { start: number; end: number },
  r: { departure_airport: string; departure_time: number }
): boolean {
  const zone = airportTimezone(r.departure_airport);
  if (!zone) {
    return matchesLocalDate(date, r.departure_airport, r.departure_time, window.start, window.end);
  }
  const key = `${zone}|${r.departure_time}`;
  let local = localDates.get(key);
  if (local === undefined) {
    if (localDates.size >= 100_000) localDates.clear();
    local = localDateISO(r.departure_time, zone);
    localDates.set(key, local);
  }
  return local === date;
}

const departureClocks = new Map<string, { date: string; minutes: number }>();
/** The local date and minutes after midnight of a departure at its airport. */
function departureClock(sec: number, zone: string): { date: string; minutes: number } {
  const key = `${zone}|${sec}`;
  let clock = departureClocks.get(key);
  if (clock === undefined) {
    if (departureClocks.size >= 100_000) departureClocks.clear();
    clock = { date: localDateISO(sec, zone), minutes: zonedMinutes(sec, zone) };
    departureClocks.set(key, clock);
  }
  return clock;
}

/**
 * A pure function's answers, kept under three keys and dropped whole at `cap`.
 * The search lays every option of every edge on the clock from every state
 * that reaches its airport, and a hub's states share their landing times and
 * days: through Intl each lay was three to six formats, most of a long plan's
 * time. Nested maps, not a joined key: building the key string was a third of
 * what the lookup saved.
 *
 * `cap` counts answers, and an answer under a middle key of its own costs an
 * inner map, some 480 bytes: 100,000 instants held 45 MB. The caps below hold
 * the four maps to about 22 MB at the very worst. One plan asks for under
 * 3,000 of each, and a day of undated plans on a stand-in twice United's size
 * for under 10,000, so a drop is rare and costs only the working out.
 */
export function pureMemo<A, B, C, V>(cap: number): (a: A, b: B, c: C, compute: () => V) => V {
  const held = new Map<A, Map<B, Map<C, V>>>();
  let size = 0;
  return (a, b, c, compute) => {
    let byB = held.get(a);
    if (!byB) {
      byB = new Map();
      held.set(a, byB);
    }
    let byC = byB.get(b);
    if (!byC) {
      byC = new Map();
      byB.set(b, byC);
    }
    let value = byC.get(c);
    if (value === undefined) {
      value = compute();
      // At the cap everything goes, this answer included: the next ask keeps it.
      if (size >= cap) {
        held.clear();
        size = 0;
      } else {
        byC.set(c, value);
        size++;
      }
    }
    return value;
  };
}

const CLOCK_MEMO_CAP = 15_000;

const wallTimes = pureMemo<string, string, number, number>(CLOCK_MEMO_CAP);
/** zonedWallTimeSec, worked out once per zone, date and minute. */
const wallTimeSec = (date: string, minutes: number, zone: string): number =>
  wallTimes(zone, date, minutes, () => zonedWallTimeSec(date, minutes, zone));

const zoneDates = pureMemo<string, number, 0, string>(CLOCK_MEMO_CAP);
/** localDateISO, worked out once per zone and instant. */
export const zoneDate = (sec: number, zone: string): string =>
  zoneDates(zone, sec, 0, () => localDateISO(sec, zone));

const zoneClocks = pureMemo<string, number, 0, string>(CLOCK_MEMO_CAP);
/** zonedClock, worked out once per zone and instant. */
const zoneClock = (sec: number, zone: string | undefined): string =>
  zoneClocks(zone ?? "", sec, 0, () => zonedClock(sec, zone));

const nextDays = pureMemo<string, 0, 0, string>(512);
/** nextIsoDate, worked out once per date. */
const dayAfter = (date: string): string => nextDays(date, 0, 0, () => nextIsoDate(date));

// The log holds a week; its grouped scan runs some tens of ms at United's size,
// and a usual time or a weekday doesn't move within minutes.
const sightingMemo = perOwner<ScopedReader, ReturnType<typeof memo<Map<string, Set<string>>>>>(() =>
  memo<Map<string, Set<string>>>({ ttlSec: 600, maxEntries: 1 })
);

/** Logged local days per flight|dep|arr, the flight keyed as departure slots key it. */
function sightingDays(reader: ScopedReader): Map<string, Set<string>> {
  return sightingMemo(reader)("days", () => loadSightingDays(reader));
}

function loadSightingDays(reader: ScopedReader): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const r of reader.getRouteGraphSightings()) {
    const key = slotEdgeKey(reader, r.flight_number, r.departure_airport, r.arrival_airport);
    const days = out.get(key);
    if (days) days.add(r.dep_date);
    else out.set(key, new Set([r.dep_date]));
  }
  return out;
}

/**
 * Build the Starlink route adjacency graph: for each airport, every flight
 * number to each reachable destination that clears the odds floor on some day
 * the trip can fly.
 *
 * Probability comes from TWO sources, in priority order:
 *  1. CONFIRMED assignment: if the flight is on a verified-Starlink tail on
 *     the day the leg flies, in our current upcoming_flights snapshot.
 *  2. Historical prediction: predictFlight() from the verification log.
 *
 * Without (1), a flight like UA1358 ORD→MIA (0% history, but literally on a
 * Starlink plane tomorrow) gets filtered out and the planner says "no path."
 * Without a searched date, (1) is skipped: today's tail assignment has no
 * bearing on an undated trip. With one, (2) is the leg's odds on each day the
 * trip can fly it (`onDate`, the dated flight page's figure), and the floor
 * and the pair's order read those.
 */
function buildRouteGraph(
  reader: ScopedReader,
  minLegProb: number,
  planesOn: (date: string) => DayPlanes,
  searchedDate: string | null,
  onDate: DatedOdds
): RouteGraph {
  const rows = reader.getRouteGraphEdges();
  const logged = sightingDays(reader);
  const departures = loggedSchedule(reader).pairs;
  // A later leg can fly the day after the searched one (a red-eye, a late
  // connection), so a flight confirmed on either day is worth keeping.
  const seedDays = searchedDate ? [searchedDate, nextIsoDate(searchedDate)] : [];

  const optionOf = (r: RouteGraphEdge): EdgeOption | null => {
    const dep = r.departure_airport;
    const arr = r.arrival_airport;
    const key = slotEdgeKey(reader, r.flight_number, dep, arr);
    const flight = uaPrefix(r.flight_number);
    const hist = predictLegOrFlight(reader, flight, dep, arr);
    const onDays = seedDays.map((d) => onDate(hist, flight, dep, arr, d).probability);
    const confirmedSomeDay = seedDays.some((d) => planesOn(d).verified.has(key));
    const best = onDays.length > 0 ? Math.max(...onDays) : hist.probability;
    if (best < minLegProb && !confirmedSomeDay) return null;

    const zone = airportTimezone(dep);
    const clock = zone && r.departure_time ? departureClock(r.departure_time, zone) : null;
    const seen = logged.get(key);
    const scheduledDay = clock && !seen?.has(clock.date) ? clock.date : null;
    const weekdays = new Set<string>();
    for (const day of seen ?? []) weekdays.add(weekdayOf(day));
    if (scheduledDay) weekdays.add(weekdayOf(scheduledDay));
    return {
      slot: key,
      flight,
      hist,
      odds: onDays[0] ?? hist.probability,
      route: `${dep}-${arr}`,
      departure: dep,
      arrival: arr,
      duration_hours: r.avg_duration_sec > 0 ? r.avg_duration_sec / 3600 : null,
      minutes: clock ? clock.minutes : null,
      days: (seen?.size ?? 0) + (scheduledDay ? 1 : 0),
      weekdays,
      newest: r.departure_time,
      onDay: departures.get(`${dep}-${arr}`)?.departures.get(slotFlightOf(key)),
    };
  };

  /** A pair's rows by their place in the schedule's read, priced on the first ask. */
  interface Pair {
    rows: { place: number; row: RouteGraphEdge }[];
    priced?: { options: EdgeOption[]; first: number };
  }
  const pairs = new Map<string, Map<string, Pair>>();
  rows.forEach((row, place) => {
    const { departure_airport: dep, arrival_airport: arr } = row;
    // A row whose origin equals its destination is bad upstream data; letting
    // it into the graph is what let the planner emit self-loop legs.
    if (!dep || !arr || dep === arr) return;
    let onward = pairs.get(dep);
    if (!onward) {
      onward = new Map();
      pairs.set(dep, onward);
    }
    const pair = onward.get(arr);
    if (pair) pair.rows.push({ place, row });
    else onward.set(arr, { rows: [{ place, row }] });
  });
  const priced = (pair: Pair) => {
    if (!pair.priced) {
      const options: EdgeOption[] = [];
      let first = Number.POSITIVE_INFINITY;
      for (const { place, row } of pair.rows) {
        const option = optionOf(row);
        if (!option) continue;
        options.push(option);
        first = Math.min(first, place);
      }
      options.sort((a, b) => b.odds - a.odds);
      pair.priced = { options, first };
    }
    return pair.priced;
  };
  /** The place of an airport's first option to anywhere. */
  const firstFrom = (from: string): number => {
    let first = Number.POSITIVE_INFINITY;
    for (const pair of pairs.get(from)?.values() ?? []) {
      if (pair.rows[0].place > first) break;
      first = Math.min(first, priced(pair).first);
    }
    return first;
  };
  const inOrder = (found: { place: number; onward: Onward }[]) =>
    found.sort((a, b) => a.place - b.place).map((f) => f.onward);
  return {
    options(from, to) {
      const pair = pairs.get(from)?.get(to);
      const options = pair && priced(pair).options;
      return options?.length ? options : undefined;
    },
    onwardFrom(from, wanted) {
      const found: { place: number; onward: Onward }[] = [];
      for (const [to, pair] of pairs.get(from) ?? []) {
        if (!wanted(to)) continue;
        const { options, first } = priced(pair);
        if (options.length > 0) found.push({ place: first, onward: [to, options] });
      }
      return inOrder(found);
    },
    inboundTo(to, wanted) {
      const found: { place: number; onward: Onward }[] = [];
      for (const [from, onward] of pairs) {
        const pair = onward.get(to);
        if (!pair || !wanted(from)) continue;
        const { options } = priced(pair);
        if (options.length > 0) found.push({ place: firstFrom(from), onward: [from, options] });
      }
      return inOrder(found);
    },
  };
}

/**
 * A leg's odds for a flight on `date` (planRoute's legOddsOnDate, memoized):
 * `hist` itself where the date projects nothing.
 */
type DatedOdds = (
  hist: Prediction,
  flight: string,
  origin: string,
  destination: string,
  date: string
) => Prediction;

/** An option's odds on the day it flies, whether its plane that day is a
 * verified Starlink one, and whether it is cancelled that day. `floor` as LegOnDay takes it. */
type DayOdds = (
  option: EdgeOption,
  date: string | null,
  floor: number
) => LegDayOdds<BasePrediction> & { confirmed: boolean; cancelled?: true };

/**
 * The confirmed tier: the MAX of the odds and the swap-adjusted confirmed
 * figure (a flight with 100% history shouldn't drop to 90% just because it's
 * also in the snapshot).
 */
function confirmedOdds<P extends BasePrediction>(
  scope: ScopedReader["scope"],
  pred: P,
  { fleet, aircraft, departs, readAt }: ConfirmedPlane,
  nowSec: number
): P | BasePrediction {
  const lasts =
    scope === AHEAD_SHARES.airline
      ? yesShare(
          aircraft,
          hoursAhead({ departure_time: departs, last_updated: readAt }, nowSec),
          fleet
        )
      : CONFIRMED_PROB[fleet];
  return pred.probability < lasts || (scope === AHEAD_SHARES.airline && lasts < SURE_FROM)
    ? {
        flight_number: pred.flight_number,
        probability: lasts,
        confidence: "high",
        method: "confirmed_assignment",
        n_observations: 1,
      }
    : pred;
}

/** The flight and clock of an option, before anything is asked of its odds. */
type TimedOption = Omit<EdgeOption, "hist" | "odds">;

/** An option laid on the clock. */
interface LegSlot {
  depart: number;
  arrive: number | null;
  /** Local date at the origin. */
  date: string;
  /** seen_on_date, before the leg's odds are known. */
  seen?: boolean;
  /** The flight was ever logged for the day, by a plane since taken off or not. */
  logged: boolean;
  /** Block time of that day's own departure, when it is on record. */
  hours?: number;
}

/**
 * The option's odds on the day it flies (`dayOdds`). Null when below the
 * floor: a flight with no Starlink plane yet is held to it by its usual odds,
 * so its trip is still offered, at the lower ones, where nothing is surer.
 * Null too for a flight that is cancelled that day.
 */
function datedLeg(
  option: EdgeOption,
  date: string | null,
  dayOdds: DayOdds,
  minLegProb: number
): ItineraryLeg | null {
  const { pred, confirmed, unassigned, without, cancelled } = dayOdds(option, date, minLegProb);
  if (cancelled) return null;
  // A plane known to have no Starlink is no Starlink leg, however often such planes change.
  if (without && minLegProb > 0) return null;
  if ((unassigned?.usual ?? pred.probability) < minLegProb) return null;
  return {
    ...pred,
    route: option.route,
    duration_hours: option.duration_hours,
    confirmed,
    ...(unassigned
      ? {
          usual_probability: unassigned.usual,
          odds_note: unassignedNote(unassigned, UA_CFG.shortName),
        }
      : without
        ? {
            usual_probability: without.usual,
            odds_note: `The plane assigned to it now, ${without.tail}, ${without.unconfirmed ? "is not confirmed to have Starlink" : "has no Starlink"}, so the trip's Starlink hours leave this flight out. Planes can still be swapped.`,
          }
        : {}),
  };
}

/** `without`: the index of a leg on a plane known to have no Starlink. Its odds
 * are those of a swap nobody has announced, so it adds no Starlink hours. */
function computeItinerary(
  legs: ItineraryLeg[],
  coverage: "full" | "partial",
  without?: number
): Itinerary {
  const joint = legs.reduce((p, l) => p * l.probability, 1);
  const atLeastOne = 1 - legs.reduce((p, l) => p * (1 - l.probability), 1);
  const via = legs.slice(0, -1).map((l) => l.route.split("-")[1]);

  const allDurationsKnown = legs.every((l) => l.duration_hours !== null);
  const totalHours = allDurationsKnown
    ? legs.reduce((s, l) => s + (l.duration_hours as number), 0)
    : null;
  const expectedStarlinkHours = allDurationsKnown
    ? legs.reduce(
        (s, l, i) => (i === without ? s : s + l.probability * (l.duration_hours as number)),
        0
      )
    : null;
  const coverageRatio =
    totalHours !== null && expectedStarlinkHours !== null && totalHours > 0
      ? expectedStarlinkHours / totalHours
      : null;

  return {
    via,
    legs,
    joint_probability: joint,
    at_least_one_probability: atLeastOne,
    coverage,
    total_flight_hours: totalHours,
    expected_starlink_hours: expectedStarlinkHours,
    coverage_ratio: coverageRatio,
  };
}

/**
 * A leg we have no Starlink data for, priced at the scope's live mainline
 * penetration (loadFleetPriors). No default on purpose: the fallback constant
 * (0.02) is ~10x below the live rate and silently priced every partial
 * itinerary's positioning leg while callers passed nothing.
 */
function makePositioningLeg(route: string, probability: number): ItineraryLeg {
  return {
    flight_number: "(any)",
    route,
    probability,
    confidence: "low",
    method: "fleet_prior_mainline",
    n_observations: 0,
    duration_hours: null,
  };
}

/**
 * An "(any)" leg flies one of the pair's nonstops, so it is priced from them:
 * each logged nonstop (the regular ones, else every logged one, as
 * bestNonstop picks) at its own odds, weighted by the days it was logged, the
 * departures a traveller connecting there picks from. Not the best of them:
 * the leg names no flight. The fleet share stands in only for a pair with
 * nothing logged (the hub, an airline without the flight-history model). It
 * used to stand in for every pair: ORD→LHR "~36%" while its nonstops ran
 * 3-9%, so a connection through ORD read 46% of the trip on Starlink.
 */
function positioningLeg(
  reader: ScopedReader,
  origin: string,
  destination: string,
  prior: number
): ItineraryLeg {
  const route = `${origin}-${destination}`;
  const days = loggedDays(loggedNonstopLegs(reader, origin, destination));
  const regular = [...days].filter(([fn, n]) =>
    establishedOnLeg(reader, fn, origin, destination, n)
  );
  const pool = regular.length > 0 ? regular : [...days];
  if (pool.length === 0) return makePositioningLeg(route, prior);
  let weight = 0;
  let sum = 0;
  let observations = 0;
  let planned = 0;
  for (const [fn, n] of pool) {
    const pred = predictLegOrFlight(reader, fn, origin, destination);
    weight += n;
    sum += n * pred.probability;
    observations += pred.n_observations;
    planned += pred.n_planned ?? 0;
  }
  return {
    ...makePositioningLeg(route, sum / weight),
    method: "route_nonstops",
    n_observations: observations,
    ...newRouteFields({ n_planned: planned }),
  };
}

/**
 * Find the best Starlink-maximizing itineraries from origin to destination.
 *
 * Multi-stop graph search over edges where a Starlink plane has flown or is
 * currently confirmed. Ranked by COVERAGE RATIO (expected Starlink hours /
 * total hours) — not raw hours, which would pathologically prefer 10-hour
 * 3-stops over 1-hour 92% directs.
 *
 * Guarantees: a direct flight in the graph is ALWAYS returned as option #1.
 * Partial-coverage baselines (positioning + Starlink leg in either direction)
 * are included when no strong direct exists.
 *
 * Every connection is gated on a geographic detour bound (airport-geo). The
 * coverage-ratio ranking is blind to geography and happily proposed OGG->SFO
 * via San Antonio; when no on-the-way routing exists, nothing IS the answer.
 *
 * A connection is offered only when every airport on it has coordinates, so
 * the bound was computed rather than skipped. The flight feed hands us a new
 * code days before anyone places it, and the gates used to pass what they
 * could not check: DEN->EWR and EWR->LHR were offered by way of St. Kitts,
 * with "?" for the hours. A trip that itself starts or ends at such a code
 * keeps its nonstops, which need no geography.
 */
export function planItinerary(
  reader: ScopedReader,
  origin: string,
  destination: string,
  options: PlanOptions = {}
): Itinerary[] {
  return planRoute(reader, origin, destination, options).itineraries;
}

export interface PlanOptions {
  maxItineraries?: number;
  minLegProbability?: number;
  maxStops?: number;
  targetDateUnix?: number;
  /** Time budget + 2-stop gain rule; defaults to ENFORCE_ITINERARY_TIME_BUDGET. */
  enforceTimeBudget?: boolean;
  /**
   * The dated flight check's own read of a verified no (check-flight-core's
   * plannerStoredNo). Without it a dated plan never reads a leg's plane as
   * one without Starlink.
   */
  storedNo?: StoredNoOn;
}

/**
 * The planes a dated flight check reads on a number that day with no lookup
 * made, each with whether it has Starlink (check-flight-core's
 * plannerStoredNo), or null where it reads none. `hasStarlink` is false only
 * for a plane verified without Starlink. The planner sits below the check, so
 * the check's layer passes its rule in rather than the planner re-deriving it.
 */
export type StoredNoOn = (
  flightNumber: string,
  date: string,
  nowSec: number
) => readonly StoredNoLeg[] | null;

export interface StoredNoLeg {
  tail_number: string;
  aircraft_type: string | null;
  departure_time: number;
  origin: string;
  destination: string;
  hasStarlink: boolean | null;
}

/**
 * Why a plan came back empty, so a page can say so instead of showing nothing:
 * "over_budget" — connections exist but all take too long against the nonstop;
 * "departed" — the searched day is today, and flights that would start a trip
 * were due to leave by now (a late one may still be there);
 * "no_same_day" — Starlink flights reach `hubs`, but none flies on within
 * MAX_CONNECTION_HOURS of landing; "no_route" — no Starlink legs join the pair;
 * "unplaced_airport" — the trip starts or ends at `airports`, which have no
 * coordinates yet, so no connection can be held to the detour bound and no
 * nonstop with Starlink odds flies the pair; "nonstop_better" — the pair's
 * regular nonstop `flight_number` beat a connection on flying time and
 * Starlink share, and every other connection fell to the time or stop gates.
 */
export type EmptyPlanReason =
  | { kind: "over_budget"; budget_hours: number; nonstop_hours: number | null }
  /** `customs`: at one of them the trip clears US customs, which takes longer. */
  | { kind: "no_same_day"; hubs: string[]; customs?: true }
  | { kind: "departed" }
  | { kind: "no_route"; max_stops: number }
  | { kind: "unplaced_airport"; airports: string[] }
  | {
      kind: "nonstop_better";
      flight_number: string;
      nonstop_hours: number;
      /** Some connection fell to the time or stop gates instead, and may carry
       * a larger Starlink share than the nonstop. */
      others_gated: boolean;
    };

/**
 * Has coordinates, from the hand table or the register under it, so the
 * detour bound and the country gate can weigh it.
 */
const isPlaced = (code: string): boolean => airportCoords(code) !== undefined;

/**
 * The ends of a trip that have no coordinates yet. A trip with any gets its
 * nonstops and no connection, so an answer built on the planner must say that
 * connections went unchecked, never that none exists.
 */
export function unplacedTripEnds(origin: string, destination: string): string[] {
  return [origin, destination].map((code) => code.toUpperCase().trim()).filter((c) => !isPlaced(c));
}

/**
 * Why a trip with an unplaced end lists no connection, for an answer that
 * would otherwise read as "none exists": ORD to St. Kitts by way of Newark is
 * a real routing the planner leaves out, not one it failed to find.
 */
export function unplacedTripNote(airports: string[]): string {
  const names = airports.map(airportWithCode).join(" and ");
  return `connections were not checked, because ${names} ${airports.length === 1 ? "is" : "are"} not in our airport tables yet and none can be held to how far out of the way it goes. One may exist; only nonstops are covered here`;
}

export interface PlannedRoute {
  itineraries: Itinerary[];
  empty: EmptyPlanReason | null;
  /** The nonstop the plan measured every connection against (routeBaseline),
   * so a caller that prints it reads it once, not again. */
  baseline: RouteBaseline | null;
}

/** Trips on every leg offered when none of them is known to fly. */
const UNSURE_ITINERARIES = 3;

/**
 * planItinerary, with the reason when nothing is offered.
 *
 * Only trips that stand on known flights are offered. Left out are a leg whose
 * day's schedule says its plane won't have Starlink or that it doesn't fly
 * (`offSchedule`), and a trip completed by a flight nobody can name. When
 * nothing else is left, the plan is made again with them, and each such leg
 * says what isn't known: `seen_on_date` false, or no flight number ("(any)").
 * A flight whose number has left the route (`leftSinceListed`) goes first of
 * them, and comes back before the others do.
 */
export function planRoute(
  reader: ScopedReader,
  origin: string,
  destination: string,
  options: PlanOptions = {}
): PlannedRoute {
  const nothing = (plan: PlannedRoute) =>
    plan.itineraries.length === 0 && plan.empty?.kind !== "nonstop_better";
  let { left, ...plan } = searchRoute(reader, origin, destination, options, "kept");
  if (nothing(plan) && left.moved)
    ({ left, ...plan } = searchRoute(reader, origin, destination, options, "known"));
  // Empty too, it knows of the trips left out, so its reason is the truer one.
  if (nothing(plan) && left.unsure) {
    const few = Math.min(options.maxItineraries ?? UNSURE_ITINERARIES, UNSURE_ITINERARIES);
    const more = { ...options, maxItineraries: few };
    ({ left, ...plan } = searchRoute(reader, origin, destination, more, "unsure"));
  }
  return plan;
}

/** The flights a search takes: those "known" to fly by all we hold but a move of
 * numbers, of them only the ones that "kept" their route (leftSinceListed), or any. */
type Taken = "kept" | "known" | "unsure";
/** Whether a search left flights out for their number's move, or as not known to fly. */
type LeftOut = { moved: boolean; unsure: boolean };

interface SearchState {
  airport: string;
  legs: ItineraryLeg[];
  joint: number;
  flown: number | null;
  /** Usual landing of the last leg (unix); null when unknown or before the first leg. */
  landed: number | null;
  departed: number | null;
  waits: Array<number | null>;
  /** Every leg so far has a usual time and connects. */
  timed: boolean;
}

function searchRoute(
  reader: ScopedReader,
  origin: string,
  destination: string,
  options: PlanOptions,
  taken: Taken
): PlannedRoute & { left: LeftOut } {
  /** Offer trips with a leg that isn't known to fly, too. */
  const unsure = taken === "unsure";
  const orig = origin.toUpperCase().trim();
  const dest = destination.toUpperCase().trim();
  const maxStopsAsked = Math.min(options.maxStops ?? 2, 3);
  if (orig === dest) {
    return {
      itineraries: [],
      empty: { kind: "no_route", max_stops: maxStopsAsked },
      baseline: routeBaseline(reader, orig, dest),
      left: { moved: false, unsure: false },
    };
  }

  const enforceBudget = options.enforceTimeBudget ?? ENFORCE_ITINERARY_TIME_BUDGET;
  const maxItineraries = options.maxItineraries ?? 10;
  const minLegProb = options.minLegProbability ?? MIN_LEG_PROBABILITY;
  const nowSec = Math.floor(Date.now() / 1000);

  // An airport without coordinates can't be held to the detour bound or the
  // domestic-hub gate, so it is never a hub, and a trip that starts or ends
  // at one is answered with its nonstops alone.
  const unplaced = unplacedTripEnds(orig, dest);
  const maxStops = unplaced.length === 0 ? maxStopsAsked : 0;

  // Detour gate. With every airport of a connection placed, neither the bound
  // nor a path total is ever null where a connection is weighed; the null
  // branches below serve the nonstop of an unplaced trip.
  const directMiles = airportDistanceMiles(orig, dest);
  const bound = directMiles !== null ? detourBoundMiles(directMiles) : null;
  const pathMiles = (flown: number | null, from: string, to: string): number | null => {
    const leg = airportDistanceMiles(from, to);
    return flown === null || leg === null ? null : flown + leg;
  };
  // A*-admissible: flown + straight-line remainder never understates the
  // finished path, so exceeding the bound here can't drop a valid option.
  const exceedsBound = (flown: number | null, at: string): boolean => {
    if (bound === null || flown === null) return false;
    const remaining = airportDistanceMiles(at, dest);
    return remaining !== null && flown + remaining > bound;
  };

  // targetDateUnix is noon UTC of the traveler's date (flightDateWindow.mid),
  // so its UTC date IS the queried date.
  const searchedDate =
    options.targetDateUnix !== undefined
      ? new Date(options.targetDateUnix * 1000).toISOString().slice(0, 10)
      : null;
  const planesMemo = new Map<string, DayPlanes>();
  const planesOn = (date: string) => {
    let m = planesMemo.get(date);
    if (!m) {
      m = reader.untilWrite(`planesOn:${date}`, () => starlinkPlanesOn(reader, date));
      planesMemo.set(date, m);
    }
    return m;
  };
  const cancelledMemo = new Map<string, ReadonlySet<string>>();
  const cancelledOn = (slotFlight: string, from: string, date: string): boolean => {
    let day = cancelledMemo.get(date);
    if (!day) {
      day = new Set(
        reader
          .getCancelledOn(date)
          .map(
            (c) =>
              `${slotFlightKey(c.flight_number, reader.scope) ?? c.flight_number}|${c.departure_airport}`
          )
      );
      cancelledMemo.set(date, day);
    }
    return day.has(`${slotFlight}|${from}`);
  };
  // A dated search prices each leg as its dated flight page does: with the
  // installs expected by the day it flies (legOddsOnDate), and by its plane
  // that day where we hold one (legOnDay).
  const daysOutMemo = new Map<string, number>();
  const daysOutOf = (date: string): number => {
    let d = daysOutMemo.get(date);
    if (d === undefined) {
      d = flightDateWindow(date, nowSec)?.daysOut ?? 0;
      daysOutMemo.set(date, d);
    }
    return d;
  };
  const projections: DateProjections = new Map();
  type DatedMemo = Map<string, Prediction>;
  /** Odds on a date, kept in `into`; those that `priced` holds are taken from it. */
  const datedOddsIn =
    (into: DatedMemo, priced?: ReadonlyMap<string, Prediction>): DatedOdds =>
    (hist, flight, from, to, date) => {
      const daysOut = daysOutOf(date);
      const days = daysToProject(daysOut);
      if (days === 0) return hist;
      const key = `${flight}|${from}|${to}|${days}`;
      let pred = priced?.get(key) ?? into.get(key);
      if (!pred) {
        pred = legOddsOnDate(reader, hist, flight, from, to, daysOut, nowSec, projections);
        into.set(key, pred);
      }
      return pred;
    };
  const storedNoMemo = new Map<string, readonly StoredNoLeg[] | null>();
  const unconfirmedMemo = new Map<string, boolean>();
  const unconfirmed = (tail: string): boolean => {
    let held = unconfirmedMemo.get(tail);
    if (held === undefined) {
      held = reader.getUnconfirmedListing(tail, nowSec) !== null;
      unconfirmedMemo.set(tail, held);
    }
    return held;
  };
  // Every leg of a dated plan, the nonstop and each connection's, is read the
  // way the dated flight check scoped to that leg reads it, so the planner
  // never offers a leg at its usual odds on a day its own check says no.
  const legOnDay: LegOnDay = (slotFlight, flight, hist, from, to, date, floor) => {
    const pred = datedOdds(hist, flight, from, to, date);
    const plane = planesOn(date).verified.get(edgeKey(slotFlight, from, to));
    if (plane) {
      const sure = confirmedOdds(reader.scope, pred, plane, nowSec);
      // The plane, not the route's history, answers for a leg it is down for.
      return {
        pred:
          sure === pred && pricedOffRoute(reader, flight, from, to, nowSec)
            ? { ...pred, confidence: predictFlight(reader, flight).confidence }
            : sure,
        basis: "starlink",
      };
    }
    if (floor !== undefined && pred.probability < floor) return { pred, basis: null };
    // A no only where the flight check for that number and day answers one on
    // this leg: every plane it reads there verified without Starlink. A plane
    // whose Wi-Fi was never verified keeps the usual odds.
    const key = `${flight}|${date}`;
    if (!storedNoMemo.has(key))
      storedNoMemo.set(key, options.storedNo?.(flight, date, nowSec) ?? null);
    const onLeg = (storedNoMemo.get(key) ?? []).filter(
      (s) => icaoToIata(s.origin) === from && icaoToIata(s.destination) === to
    );
    const no = onLeg.every((s) => s.hasStarlink === false) ? onLeg[0] : undefined;
    if (no) {
      return {
        pred: { ...pred, probability: swapOdds(reader, flight, pred.probability, no, nowSec) },
        basis: "no_starlink",
        without: {
          tail: no.tail_number,
          usual: pred.probability,
          unconfirmed: unconfirmed(no.tail_number),
        },
      };
    }
    const day = oddsWithoutPlane(
      reader,
      pred,
      flight,
      [{ origin: from, destination: to }],
      date,
      nowSec,
      planesOn(date).planned
    );
    if (day.unassigned) return { ...day, basis: "unassigned" };
    // An Express figure counts no installs: only a move of numbers changes it.
    const counted = pred !== hist && projectsOnDate(reader.scope, pred.flight_number);
    return { pred, basis: counted ? "projected" : null };
  };
  const nonstopOnDay: NonstopOnDay = (slotFlight, flight, hist, date) =>
    legOnDay(slotFlight, flight, hist, orig, dest, date);
  const dayOdds: DayOdds = (option, date, floor) => {
    if (!date) return { pred: option.hist, confirmed: false };
    if (cancelledOn(slotFlightOf(option.slot), option.departure, date)) {
      return { pred: option.hist, confirmed: false, cancelled: true };
    }
    const day = legOnDay(
      slotFlightOf(option.slot),
      option.flight,
      option.hist,
      option.departure,
      option.arrival,
      date,
      floor
    );
    return {
      pred: day.pred,
      confirmed: day.basis === "starlink",
      ...(day.unassigned ? { unassigned: day.unassigned } : {}),
      ...(day.without ? { without: day.without } : {}),
    };
  };
  // The same for every trip on the date, and most of a search's time. The odds
  // it prices are read by every search; the ones a search adds are its own.
  const { graph, priced } = reader.untilWrite(
    `routeGraph:${searchedDate}:${searchedDate && daysOutOf(searchedDate)}:${minLegProb}`,
    () => {
      const priced: DatedMemo = new Map();
      const onDate = datedOddsIn(priced);
      return { graph: buildRouteGraph(reader, minLegProb, planesOn, searchedDate, onDate), priced };
    }
  );
  const datedOdds = datedOddsIn(new Map(), priced);
  // Usual times are clock times; an undated search lays them on today.
  const clockDate = searchedDate ?? new Date().toISOString().slice(0, 10);
  const itineraries: Itinerary[] = [];
  const positioningPrior = reader.untilWrite("fleetPriors", () => loadFleetPriors(reader)).mainline;

  const hoursMemo = new Map<string, number | null>();
  const pairHours = (a: string, b: string): number | null => {
    const key = `${a}-${b}`;
    if (!hoursMemo.has(key)) hoursMemo.set(key, baselineHours(reader, a, b));
    return hoursMemo.get(key) ?? null;
  };
  const withDuration = (leg: ItineraryLeg): ItineraryLeg => {
    if (leg.duration_hours !== null) return leg;
    const [a, b] = leg.route.split("-");
    const h = pairHours(a, b);
    return h === null ? leg : { ...leg, duration_hours: h, duration_estimated: true };
  };
  const build = (legs: ItineraryLeg[], coverage: "full" | "partial", without?: number) =>
    computeItinerary(legs.map(withDuration), coverage, without);
  // Before the baseline, which calls odds "projected" when they aren't the very
  // ones it brought (legOnDay): a nonstop on the schedule has the graph's.
  graph.options(orig, dest);
  const baseline = routeBaseline(
    reader,
    orig,
    dest,
    searchedDate
      ? {
          date: searchedDate,
          odds: nonstopOnDay,
          cancelled: (flight) =>
            cancelledOn(slotFlightKey(flight, reader.scope) ?? flight, orig, searchedDate),
          left: (flight) => {
            if (searchedDate !== zoneDate(nowSec, airportTimezone(orig) ?? "UTC")) return false;
            const departs = departureOn(reader, flight, orig, dest, searchedDate);
            return departs !== null && departs <= nowSec;
          },
        }
      : undefined
  );
  // One that has left can't be taken: connections are weighed among themselves.
  const hasNonstop =
    baseline !== null && baseline.duration_source !== "great_circle" && !baseline.departed;
  // A sparse history (charter, diversion, seasonal or new route) is a nonstop
  // that may not run: its budget holds while some connection fits it, and
  // yields to the fastest connection instead of emptying the result.
  const firmNonstop =
    hasNonstop &&
    (baseline.duration_source === "schedule" || baseline.duration_source === "route_history");
  // Without a United nonstop every option connects, so the great-circle
  // estimate is unreachable; measure against the fastest connection instead.
  let budgetHours: number | null = hasNonstop ? itineraryHourBudget(baseline.duration_hours) : null;
  const budgetFromFastest = (options: Itinerary[]) => {
    const timed = options.filter((it) => it.total_flight_hours !== null).map(elapsedHours);
    if (timed.length > 0) budgetHours = itineraryHourBudget(Math.min(...timed));
  };
  const withinBudget = (it: Itinerary): boolean =>
    !enforceBudget ||
    it.via.length === 0 ||
    budgetHours === null ||
    it.total_flight_hours === null ||
    fitsHourBudget(it, budgetHours);
  const hubAllowed = (hub: string) => isPlaced(hub) && hubAllowedForTrip(orig, dest, hub);

  const loggedOn = loggedSchedule(reader).pairs;
  const originZone = airportTimezone(orig);
  const today = zoneDate(nowSec, originZone ?? "UTC");
  // What a schedule lacks, and what has left, says something of a trip still to
  // fly: a search for a day gone by is left as it is.
  const held = (depart: number) =>
    searchedDate !== null && searchedDate >= today && heldAround(reader, depart);
  const left: LeftOut = { moved: false, unsure: false };
  // A flight that would start the trip today has left already.
  let startsGone = false;
  /**
   * Lay an option on the clock: at that day's own times where they are on
   * record, else at its usual ones. The first leg leaves on the searched day;
   * a later one at its first departure at least
   * `minutes` (connectionMinutes) after the previous leg lands, and no more than
   * MAX_CONNECTION_HOURS after: past that the trip waits overnight, which
   * nobody booking a connection means. Null when the option can't connect.
   */
  const schedule = (
    option: TimedOption,
    after: { landed: number; minutes: number } | null
  ): LegSlot | null => {
    const zone = airportTimezone(option.departure);
    const usual = option.minutes;
    if (!zone || usual === null) return null;
    const departOn = (date: string) =>
      ownOn(option, date)?.departure_time ?? wallTimeSec(date, usual, zone);
    let depart: number;
    if (after === null) {
      depart = departOn(clockDate);
    } else {
      const ready = after.landed + after.minutes * 60;
      const day = zoneDate(ready, zone);
      depart = departOn(day);
      if (depart < ready) depart = departOn(dayAfter(day));
      if (depart - after.landed > MAX_CONNECTION_HOURS * 3600) return null;
    }
    // Every state that reaches the airport asks, and gets one of a few departures.
    let slots = slotMemo.get(option);
    if (!slots) {
      slots = new Map();
      slotMemo.set(option, slots);
    }
    let slot = slots.get(depart);
    if (!slot) {
      slot = slotAt(option, depart, zoneDate(depart, zone));
      slots.set(depart, slot);
    }
    return slot;
  };
  const slotMemo = new Map<TimedOption, Map<number, LegSlot>>();
  const ownOn = (option: TimedOption, date: string) =>
    searchedDate ? option.onDay?.get(date) : undefined;
  const slotAt = (option: TimedOption, depart: number, date: string): LegSlot => {
    const own = ownOn(option, date);
    const block = own?.arrival_time ? own.arrival_time - own.departure_time : 0;
    const ownHours = block >= MIN_BLOCK_SEC && block <= MAX_BLOCK_SEC ? block / 3600 : undefined;
    const hours = ownHours ?? option.duration_hours ?? pairHours(option.departure, option.arrival);
    // The log keeps the row of a Starlink plane since taken off the flight. One
    // that has left, or that another plane was found on, stands.
    const seen =
      searchedDate !== null &&
      (planesOn(date).planned.has(option.slot) ||
        planesOn(date).verified.has(option.slot) ||
        (own !== undefined && (!own.equipped || own.departure_time <= nowSec)));
    return {
      depart,
      arrive: hours === null ? null : depart + hours * 3600,
      date,
      ...(seen || held(depart) ? { seen } : {}),
      logged: own !== undefined,
      ...(ownHours !== undefined ? { hours: ownHours } : {}),
    };
  };

  /**
   * No Starlink plane is down for the flight at hours whose schedule is in,
   * so it can't be offered for its Starlink. Measured on eleven reads of our
   * schedule, 17-24 Dec 2026, by whether a later read gave the flight a
   * Starlink plane before it left: 15% of the mainline flights never logged for
   * the day (704 of 4,630) and 13% of the Express ones (184 of 1,421). The two
   * mean different things. Mainline mostly flies, on another plane. Express
   * mostly doesn't run that day: of 22 that did and usually have Starlink, 19
   * had it. A flight logged for the day whose plane was taken off since is
   * likelier to get another: 79% on Express and 40% on mainline, but 14% (39
   * of 277) within SETTLED_SEC.
   */
  const offSchedule = (option: TimedOption, slot: LegSlot): boolean =>
    slot.seen === false &&
    (!slot.logged ||
      (scopeBand(reader, option.flight) === "mainline" && slot.depart - nowSec < SETTLED_SEC));
  /** Has the flight left? Notes that one has. Asked of a search for today. */
  const hasLeft = (slot: LegSlot): boolean => {
    if (searchedDate !== today || slot.depart > nowSec) return false;
    startsGone = true;
    return true;
  };
  /** Is the leg left out of this search? Notes why. */
  const leaveOut = (option: TimedOption, slot: LegSlot): boolean => {
    if (hasLeft(slot)) return true;
    if (unsure || !offSchedule(option, slot)) return false;
    left.unsure = true;
    return true;
  };

  /** Seen flying on the date's weekday, never while we would have seen it, or unknown. */
  const runsOn = (o: TimedOption, date: string): boolean | undefined => {
    const day = weekdayOf(date);
    return (
      o.weekdays.has(day) ||
      legWeekdays(reader, slotFlightOf(o.slot), o.departure, o.arrival, nowSec).get(day)
    );
  };

  /** runsOn, for a dated search and a flight with days on record. */
  const runsInSearch = (option: TimedOption, slot: LegSlot): boolean | undefined =>
    searchedDate && option.days > 0 ? runsOn(option, slot.date) : undefined;

  const timedLeg = (leg: ItineraryLeg, option: TimedOption, slot: LegSlot | null): ItineraryLeg => {
    if (!slot) return leg;
    const [from, to] = leg.route.split("-");
    const toZone = airportTimezone(to);
    const basis: TimeBasis =
      option.days >= USUAL_TIME_DAYS
        ? "usual"
        : option.newest !== null && option.newest > nowSec
          ? "next"
          : "last_seen";
    const runs = runsInSearch(option, slot);
    const landsOn = slot.arrive !== null && toZone ? zoneDate(slot.arrive, toZone) : slot.date;
    const daysOn = (Date.parse(landsOn) - Date.parse(slot.date)) / 86_400_000;
    return {
      ...leg,
      ...(slot.hours !== undefined ? { duration_hours: slot.hours } : {}),
      typical_departure: zoneClock(slot.depart, airportTimezone(from)),
      ...(slot.arrive !== null && toZone
        ? { typical_arrival: zoneClock(slot.arrive, toZone) }
        : {}),
      ...(daysOn !== 0 ? { arrival_day_offset: daysOn } : {}),
      ...(searchedDate ? { date: slot.date } : {}),
      time_basis: basis,
      days_seen: option.days,
      ...(runs !== undefined ? { runs_on_date: runs } : {}),
      ...(slot.seen !== undefined ? { seen_on_date: slot.seen } : {}),
    };
  };

  /** Is the flight left out because its number has left the route? Notes it. */
  const hasMoved = ({ flight, route }: TimedOption, date: string | null): boolean => {
    if (taken !== "kept" || !leftSinceListed(reader, flight, route, date, nowSec)) return false;
    left.moved = true;
    return true;
  };

  const legMemo = new Map<EdgeOption, Map<string | null, ItineraryLeg | null>>();
  /** The option as a leg on `date` (datedLeg), worked out once. */
  const legOn = (option: EdgeOption, date: string | null): ItineraryLeg | null => {
    let days = legMemo.get(option);
    if (!days) {
      days = new Map();
      legMemo.set(option, days);
    }
    let leg = days.get(date);
    if (leg === undefined) {
      leg = datedLeg(option, date, dayOdds, minLegProb);
      if (leg && hasMoved(option, date)) leg = null;
      days.set(date, leg);
    }
    return leg;
  };

  /**
   * The legs a state can take to `next`. From the origin, every flight number
   * (the trip can start at any hour). After a timed leg, the best odds among
   * flights that connect; failing that, the best untimed flight, marked
   * unchecked; failing that, none: the pair has no same-day connection.
   * After an untimed leg, the best odds as before, unchecked.
   */
  type Step = { leg: ItineraryLeg; slot: LegSlot | null };
  const stepsTo = (options: readonly EdgeOption[], state: SearchState, minutes: number): Step[] => {
    const untimed = function* () {
      for (const o of options) {
        if (o.minutes !== null && airportTimezone(o.departure)) continue;
        const leg = legOn(o, searchedDate);
        if (leg) yield { leg, slot: null };
      }
    };
    if (state.legs.length === 0) {
      const timed: Step[] = [];
      for (const option of options) {
        const slot = schedule(option, null);
        if (!slot || leaveOut(option, slot)) continue;
        const leg = legOn(option, searchedDate ? slot.date : null);
        if (leg) timed.push({ leg: timedLeg(leg, option, slot), slot });
      }
      return [...timed, ...untimed()];
    }
    if (state.landed === null) {
      for (const option of options) {
        const leg = legOn(option, searchedDate);
        if (leg) return [{ leg, slot: null }];
      }
      return [];
    }
    // A flight seen on the day, then one seen on its weekday, beats better
    // odds on one that may not run; then the wait counts as rankScore's.
    const after = { landed: state.landed, minutes };
    let best: { rank: number[]; leg: ItineraryLeg; option: EdgeOption; slot: LegSlot } | null =
      null;
    for (const option of options) {
      const slot = schedule(option, after);
      if (!slot || leaveOut(option, slot)) continue;
      const leg = legOn(option, searchedDate ? slot.date : null);
      if (!leg) continue;
      const wait = slot.depart - state.landed;
      const rank = [
        slot.seen === false ? 1 : 0,
        offWeekday(runsInSearch(option, slot)),
        -(leg.probability - (HOUR_PENALTY * wait) / 3600),
        slot.depart,
      ];
      if (!best || ranksBefore(rank, best.rank)) best = { rank, leg, option, slot };
    }
    if (best) return [{ leg: timedLeg(best.leg, best.option, best.slot), slot: best.slot }];
    for (const step of untimed()) return [step];
    return [];
  };

  // --- BFS up to maxStops+1 legs ---
  let frontier: SearchState[] = [
    {
      airport: orig,
      legs: [],
      joint: 1,
      flown: 0,
      landed: null,
      departed: null,
      waits: [],
      timed: true,
    },
  ];
  // Every timing of a path (one per first-leg flight), until the budget is
  // known: the best odds can sit on a timing whose layover runs over it.
  const variantsByPath = new Map<string, Itinerary[]>();
  // Hubs a timed leg reached whose flights on to the destination, or to an
  // airport one flight short of it, all leave too early or too late: the
  // reason when no connection is left.
  const missedHubs = new Set<string>();
  let missedCustoms = false;
  // A connection that is known to work beats better odds on one that may not;
  // a nonstop has nothing to connect, so its best odds win.
  const better = (a: Itinerary, b: Itinerary): boolean => {
    if (a.via.length > 0 && a.schedule !== b.schedule) return a.schedule === "same_day";
    const unseenA = unseenLegs(a);
    const unseenB = unseenLegs(b);
    if (unseenA !== unseenB) return unseenA < unseenB;
    const offA = a.legs.reduce((n, l) => n + offWeekday(l.runs_on_date), 0);
    const offB = b.legs.reduce((n, l) => n + offWeekday(l.runs_on_date), 0);
    if (offA !== offB) return offA < offB;
    const scoreA = a.via.length > 0 ? rankScore(a) : null;
    const scoreB = b.via.length > 0 ? rankScore(b) : null;
    if (scoreA !== null && scoreB !== null && Math.abs(scoreA - scoreB) > 1e-9) {
      return scoreA > scoreB;
    }
    if (Math.abs(a.joint_probability - b.joint_probability) > 1e-9) {
      return a.joint_probability > b.joint_probability;
    }
    return (
      (a.elapsed_hours ?? Number.POSITIVE_INFINITY) < (b.elapsed_hours ?? Number.POSITIVE_INFINITY)
    );
  };

  const milesToGo = new Map<string, number | null>();
  const toDest = (at: string): number | null => {
    let miles = milesToGo.get(at);
    if (miles === undefined) {
      miles = airportDistanceMiles(at, dest);
      milesToGo.set(at, miles);
    }
    return miles;
  };
  // Where a flight from an airport can take the trip on. No state gets there on
  // fewer miles than the straight line, so what that rules out no state can use
  // (the slack is for rounding: each state's own miles decide below).
  const onwardMemo = new Map<string, { to: string; miles: number | null; options: Onward[1] }[]>();
  /** `last`: only flights to the destination, for a trip with no stop left. */
  const onwardOf = (from: string, last: boolean) => {
    const key = `${from}|${last}`;
    let held = onwardMemo.get(key);
    if (!held) {
      const straight = pathMiles(0, orig, from);
      const miles = new Map<string, number | null>();
      const wanted = (to: string): boolean => {
        if (to === orig || (to !== dest && (last || !hubAllowed(to)))) return false;
        const leg = airportDistanceMiles(from, to);
        miles.set(to, leg);
        const left = toDest(to);
        if (bound === null || straight === null || leg === null || left === null) return true;
        return straight + leg + left <= bound + 1;
      };
      held = graph
        .onwardFrom(from, wanted)
        .map(([to, options]) => ({ to, miles: miles.get(to) ?? null, options }));
      onwardMemo.set(key, held);
    }
    return held;
  };

  const oddsAtMost = (option: EdgeOption, date: string | null): number => {
    if (date === null) return option.hist.probability;
    if (date !== searchedDate && date !== dayAfter(searchedDate as string)) return 1;
    const { hist, flight, departure, arrival } = option;
    const pred = datedOdds(hist, flight, departure, arrival, date);
    const plane = planesOn(date).verified.get(option.slot);
    return plane
      ? Math.max(pred.probability, confirmedOdds(reader.scope, pred, plane, nowSec).probability)
      : pred.probability;
  };
  const bestOddsMemo = new Map<readonly EdgeOption[], Map<string, number>>();
  /** No leg on one of `options`, after a landing at `landed`, has better odds:
   * whatever is known of a flight's plane that day only lowers them, but for a
   * Starlink plane down to fly it. */
  const bestOdds = (
    options: readonly EdgeOption[],
    landed: number | null,
    minutes: number
  ): number => {
    const zone = airportTimezone(options[0].departure);
    const days =
      landed === null || !zone || searchedDate === null
        ? [searchedDate]
        : [
            zoneDate(landed + minutes * 60, zone),
            zoneDate(landed + MAX_CONNECTION_HOURS * 3600, zone),
          ];
    let held = bestOddsMemo.get(options);
    if (!held) {
      held = new Map();
      bestOddsMemo.set(options, held);
    }
    const key = days.join("|");
    let best = held.get(key);
    if (best === undefined) {
      const known = options.flatMap((o) =>
        [...new Set(o.minutes === null ? [searchedDate] : days)].map((day) => oddsAtMost(o, day))
      );
      best = Math.max(...known);
      held.set(key, best);
    }
    return best;
  };

  for (let depth = 0; depth <= maxStops; depth++) {
    // States in the order they were found. One that can't finish the trip is
    // here only for the place it takes under FRONTIER_LIMIT (bestStates).
    const found: Found<SearchState>[] = [];
    // A search for today notes any flight that would have started the trip and
    // has left, so it goes through all of them.
    const prune = depth > 0 || searchedDate !== today;
    const last = prune && depth === maxStops;
    for (const state of frontier) {
      const first = state.legs.length === 0;
      const from = state.legs.at(-1)?.route.split("-")[0] ?? null;
      const minutes = connectionMinutes(from, state.airport);

      const flyTo = (nextAirport: string, options: Onward[1], flown: number | null) => {
        const steps = stepsTo(options, state, minutes);
        if (
          steps.length === 0 &&
          state.landed !== null &&
          (nextAirport === dest || (depth < maxStops && graph.options(nextAirport, dest)))
        ) {
          missedHubs.add(state.airport);
          missedCustoms ||= minutes === CUSTOMS_CONNECTION_MINUTES;
        }
        return steps.map(
          ({ leg, slot }): SearchState => ({
            airport: nextAirport,
            legs: [...state.legs, leg],
            joint: state.joint * leg.probability,
            flown,
            landed: slot?.arrive ?? null,
            departed: first ? (slot?.depart ?? null) : state.departed,
            waits: first
              ? []
              : [
                  ...state.waits,
                  slot && state.landed !== null
                    ? Math.round((slot.depart - state.landed) / 60)
                    : null,
                ],
            timed: state.timed && slot !== null && slot.arrive !== null,
          })
        );
      };

      for (const { to: nextAirport, miles, options } of onwardOf(state.airport, last)) {
        if (state.legs.some((l) => l.route.split("-")[1] === nextAirport)) continue;
        const flown = state.flown === null || miles === null ? null : state.flown + miles;
        const left = toDest(nextAirport);
        if (bound !== null && flown !== null && left !== null && flown + left > bound) continue;

        if (nextAirport !== dest) {
          if (depth === maxStops) {
            flyTo(nextAirport, options, flown);
            continue;
          }
          const fly = () => flyTo(nextAirport, options, flown);
          const deadEnd = depth === maxStops - 1 && !graph.options(nextAirport, dest);
          found.push(
            prune && deadEnd
              ? {
                  states: fly,
                  atMost: first ? options.length : 1,
                  joint: () => state.joint * (first ? 1 : bestOdds(options, state.landed, minutes)),
                }
              : fly()
          );
          continue;
        }
        for (const next of flyTo(dest, options, flown)) {
          const pathKey = next.legs.map((l) => l.route).join("|");
          const it: Itinerary = {
            ...build(next.legs, "full"),
            schedule: next.timed ? "same_day" : "unknown",
            connection_minutes: next.waits,
            elapsed_hours:
              next.timed && next.departed !== null && next.landed !== null
                ? (next.landed - next.departed) / 3600
                : null,
          };
          const held = variantsByPath.get(pathKey);
          if (held) held.push(it);
          else variantsByPath.set(pathKey, [it]);
        }
      }
    }
    frontier = bestStates(found, FRONTIER_LIMIT);
  }
  const connections = [...variantsByPath.values()].flat().filter((it) => it.via.length > 0);
  if (!hasNonstop || (!firmNonstop && !connections.some(withinBudget))) {
    budgetFromFastest(connections);
  }
  const fulls = [...variantsByPath.values()].map((variants) => {
    const fitting = variants.filter(withinBudget);
    const pool = fitting.length > 0 ? fitting : variants;
    return pool.reduce((best, it) => (better(it, best) ? it : best));
  });
  itineraries.push(...fulls.filter(withinBudget));

  // --- Partial-coverage baselines (both directions) ---
  // Only when maxStops > 0 (respect user's "direct only" intent) and when
  // we don't already have a strong direct (≥70% joint) — extra options
  // are noise when a 92% direct exists.
  const directIt = fulls.find((it) => it.via.length === 0);
  let overBudget = connections.some((it) => !withinBudget(it));
  const showPartials = maxStops > 0 && (!directIt || directIt.joint_probability < 0.7);

  if (showPartials) {
    const partialLimit = itineraries.length === 0 ? maxItineraries : 3;
    /** `known`: the other leg's flight and the trip it makes; null when none is known. */
    type PartialCandidate = {
      starlinkLeg: ItineraryLeg;
      hub: string;
      direction: "in" | "out";
      known: KnownFlight | null;
    };
    const candidates: PartialCandidate[] = [];

    // A partial synthesizes orig->hub->dest, so the hub must be on the way AND
    // its other leg must be a route the carrier actually flies
    // (null = no census for this scope = can't validate = never rejects).
    const hubOnPath = (hub: string) => !exceedsBound(pathMiles(0, orig, hub), hub);
    const served = reader.getServedRoutePairs();
    const isServed = (a: string, b: string) => served === null || served.has(`${a}-${b}`);

    type KnownFlight = {
      option: TimedOption;
      slot: LegSlot;
      waitMinutes: number;
      hours: number | null;
    };
    const cfg = AIRLINES[reader.scope];
    const marketed = cfg ? canonicalPermalinkFor(cfg) : null;
    /** The regular flights logged on a pair on any plane, with their times. */
    const loggedFlights = (from: string, to: string): TimedOption[] => {
      const pair = loggedOn.get(`${from}-${to}`);
      const zone = airportTimezone(from);
      if (!pair || !zone) return [];
      return [...pair.departures].flatMap(([flight, onDay]) => {
        if (!marketed?.test(flight)) return [];
        if (!establishedOnLeg(reader, flight, from, to, onDay.size)) return [];
        const newest = Math.max(...[...onDay.values()].map((d) => d.departure_time));
        return [
          {
            slot: edgeKey(flight, from, to),
            flight,
            route: `${from}-${to}`,
            departure: from,
            arrival: to,
            duration_hours: pair.blockSec === null ? null : pair.blockSec / 3600,
            minutes: departureClock(newest, zone).minutes,
            days: onDay.size,
            weekdays: new Set([...onDay.keys()].map(weekdayOf)),
            newest,
            onDay,
          },
        ];
      });
    };
    const leftToday = (o: TimedOption) => {
      const slot = schedule(o, null);
      return slot !== null && hasLeft(slot);
    };
    const otherOdds = (o: TimedOption) =>
      predictLegOrFlight(reader, o.flight, o.departure, o.arrival);
    // The surest flight, then the shortest wait: on record for the day, else
    // seen on its weekday.
    const sureness = (k: KnownFlight) =>
      k.slot.seen === true ? 1 : -offWeekday(runsOn(k.option, k.slot.date));
    const surer = (a: KnownFlight, b: KnownFlight | null) =>
      b === null ||
      sureness(a) > sureness(b) ||
      (sureness(a) === sureness(b) && a.waitMinutes < b.waitMinutes);

    // The Starlink leg is its pair's best odds on the searched day among the
    // flights a known one connects with; with none, its best odds alone.
    const partialVia = (
      hub: string,
      direction: "in" | "out",
      options: readonly EdgeOption[]
    ): PartialCandidate | null => {
      const others = direction === "in" ? loggedFlights(orig, hub) : loggedFlights(hub, dest);
      let alone: PartialCandidate | null = null;
      // A pair whose flights have left today is no "any flight" to look for.
      const minutes = connectionMinutes(orig, hub);
      const othersLeft = direction === "in" && others.some((o) => leftToday(o));
      for (const option of options) {
        const start = schedule(option, null);
        const lone = start && leaveOut(option, start) ? null : legOn(option, searchedDate);
        if (lone) {
          alone ??= { starlinkLeg: timedLeg(lone, option, start), hub, direction, known: null };
        }
        let best: { known: KnownFlight; starlinkLeg: ItineraryLeg } | null = null;
        for (const other of others) {
          const first = direction === "in" ? schedule(other, null) : start;
          if (!first || first.arrive === null || hasLeft(first)) continue;
          const second = schedule(direction === "in" ? option : other, {
            landed: first.arrive,
            minutes,
          });
          if (!second) continue;
          const slot = direction === "in" ? second : first;
          if (leaveOut(option, slot)) continue;
          const otherSlot = direction === "in" ? first : second;
          if (
            searchedDate &&
            cancelledOn(slotFlightOf(other.slot), other.departure, otherSlot.date)
          )
            continue;
          if (hasMoved(other, searchedDate ? otherSlot.date : null)) continue;
          // A mainline flight off the schedule still flies, on another plane, and
          // says so; an Express one that should have Starlink mostly doesn't.
          if (
            scopeBand(reader, other.flight) === "express" &&
            otherOdds(other).probability >= minLegProb &&
            leaveOut(other, otherSlot)
          )
            continue;
          const known: KnownFlight = {
            option: other,
            slot: otherSlot,
            waitMinutes: Math.round((second.depart - first.arrive) / 60),
            hours: second.arrive === null ? null : (second.arrive - first.depart) / 3600,
          };
          if (!surer(known, best?.known ?? null)) continue;
          const leg = legOn(option, searchedDate ? slot.date : null);
          if (leg) best = { known, starlinkLeg: timedLeg(leg, option, slot) };
        }
        if (best) return { ...best, hub, direction };
      }
      return othersLeft ? null : alone;
    };
    const connected = new Set(fulls.filter((it) => it.via.length === 1).map((it) => it.via[0]));
    const canConnect = (hub: string) => hubOnPath(hub) && hubAllowed(hub) && !connected.has(hub);
    // Direction "in": another flight orig→hub, then Starlink hub→dest
    for (const [hub, options] of graph.inboundTo(
      dest,
      (hub) => hub !== orig && isServed(orig, hub) && canConnect(hub)
    )) {
      const candidate = partialVia(hub, "in", options);
      if (candidate) candidates.push(candidate);
    }
    // Direction "out": Starlink orig→hub, then another flight hub→dest
    for (const [hub, options] of graph.onwardFrom(
      orig,
      (hub) => hub !== dest && isServed(hub, dest) && canConnect(hub)
    )) {
      const candidate = partialVia(hub, "out", options);
      if (candidate) candidates.push(candidate);
    }

    // Prefer longer Starlink legs (more hours) at similar probability
    candidates.sort((a, b) => {
      const aH = (a.starlinkLeg.duration_hours ?? 0) * a.starlinkLeg.probability;
      const bH = (b.starlinkLeg.duration_hours ?? 0) * b.starlinkLeg.probability;
      return bH - aH;
    });

    const partialOf = (
      c: PartialCandidate,
      otherLeg: ItineraryLeg,
      without = false
    ): Itinerary => ({
      ...build(
        c.direction === "in" ? [otherLeg, c.starlinkLeg] : [c.starlinkLeg, otherLeg],
        "partial",
        without ? (c.direction === "in" ? 0 : 1) : undefined
      ),
      schedule: c.known && c.known.hours !== null ? "same_day" : "unknown",
      connection_minutes: [c.known?.waitMinutes ?? null],
      elapsed_hours: c.known?.hours ?? null,
    });
    const otherRoute = (c: PartialCandidate): [string, string] =>
      c.direction === "in" ? [orig, c.hub] : [c.hub, dest];
    // With a named flight at its own odds that day, else the pair's nonstops.
    const pricedPartial = (c: PartialCandidate): Itinerary => {
      if (!c.known) return partialOf(c, positioningLeg(reader, ...otherRoute(c), positioningPrior));
      const { option, slot } = c.known;
      const hist = otherOdds(option);
      const priced = { ...option, hist, odds: hist.probability };
      const date = searchedDate ? slot.date : null;
      const leg = datedLeg(priced, date, dayOdds, 0)!;
      const { seen_on_date, ...timed } = timedLeg(leg, option, slot);
      // Planes we don't follow aren't on the schedule we hold, so a flight that
      // seldom has Starlink is not missing from it.
      const usual = leg.usual_probability ?? leg.probability;
      return partialOf(
        c,
        seen_on_date === undefined || (!seen_on_date && usual < minLegProb)
          ? timed
          : { ...timed, seen_on_date },
        dayOdds(priced, date, 0).without !== undefined
      );
    };
    const offered = candidates.filter((c) => {
      if (c.known || unsure) return true;
      left.unsure = true;
      return false;
    });
    const partials = offered.map((c) =>
      partialOf(c, {
        ...makePositioningLeg(otherRoute(c).join("-"), positioningPrior),
        duration_hours: c.known?.slot.hours ?? c.known?.option.duration_hours ?? null,
      })
    );
    const partialsEmptied = itineraries.length === 0 && !partials.some(withinBudget);
    if (!firmNonstop && (budgetHours === null || partialsEmptied)) budgetFromFastest(partials);
    // Which partials are kept reads their hours alone, so only those kept are
    // priced from their own flights: a query and a few predictions each.
    itineraries.push(
      ...offered
        .filter((_, i) => withinBudget(partials[i]))
        .slice(0, partialLimit)
        .map(pricedPartial)
    );
    if (partials.some((it) => !withinBudget(it))) overBudget = true;
  }

  // A 2-stop has to buy real Starlink time over the simpler options (the
  // nonstop baseline included, when one has been seen), not just a marginally better ratio.
  // One whose number has left the route is no trip to hold the others against.
  const nonstopLeft =
    !!baseline?.flight_number &&
    leftSinceListed(reader, baseline.flight_number, baseline.route, searchedDate, nowSec) !== null;
  const simplerBest = Math.max(
    hasNonstop && !nonstopLeft ? baseline.expected_starlink_hours : 0,
    ...itineraries.filter((it) => it.via.length <= 1).map((it) => it.expected_starlink_hours ?? 0)
  );
  const worthTheStops = (it: Itinerary) =>
    it.via.length < 2 ||
    (it.expected_starlink_hours ?? 0) >= simplerBest + MULTI_STOP_MIN_GAIN_HOURS;
  // A connection the nonstop beats on flying time and on Starlink share is
  // never the better trip. The nonstop is often missing from the graph (its
  // number isn't on the Starlink-plane schedule this week), so nothing else
  // would list it first: LAX-ORD read "Nonstop baseline ~100%" above a 24%
  // one-stop via SFO.
  const bookableNonstop =
    firmNonstop &&
    !nonstopLeft &&
    baseline.established === true &&
    baseline.n_observations > 0 &&
    baseline.on_date?.basis !== "no_starlink"
      ? baseline
      : null;
  const nonstopBeats = (it: Itinerary): boolean =>
    bookableNonstop !== null &&
    it.via.length > 0 &&
    it.total_flight_hours !== null &&
    it.coverage_ratio !== null &&
    bookableNonstop.duration_hours <= it.total_flight_hours &&
    bookableNonstop.probability >= it.coverage_ratio;
  const beaten = enforceBudget && itineraries.some(nonstopBeats);
  const kept = enforceBudget
    ? itineraries.filter((it) => worthTheStops(it) && !nonstopBeats(it))
    : itineraries;

  kept.sort(compareItineraries);

  // Guarantee: direct flight (if in graph) is always in results, regardless of
  // ratio rank. It's what users expect as the "baseline" option.
  const fullSorted = kept.filter((it) => it.coverage === "full");
  const partialSorted = kept.filter((it) => it.coverage === "partial");
  const direct = fullSorted.find((it) => it.via.length === 0);
  const nonDirect = fullSorted.filter((it) => it.via.length > 0);

  const connecting = [
    ...nonDirect.slice(0, direct ? maxItineraries - 1 : maxItineraries),
    ...partialSorted.slice(0, 3),
  ].sort(compareItineraries);
  const result = direct ? [direct, ...connecting] : connecting;
  if (result.length > 0) return { itineraries: result, empty: null, baseline, left };
  const empty: EmptyPlanReason =
    unplaced.length > 0 && maxStopsAsked > 0
      ? { kind: "unplaced_airport", airports: unplaced }
      : beaten && bookableNonstop?.flight_number
        ? {
            kind: "nonstop_better",
            flight_number: bookableNonstop.flight_number,
            nonstop_hours: bookableNonstop.duration_hours,
            others_gated: overBudget || itineraries.some((it) => !nonstopBeats(it)),
          }
        : startsGone
          ? { kind: "departed" }
          : overBudget && budgetHours !== null
            ? {
                kind: "over_budget",
                budget_hours: budgetHours,
                nonstop_hours: hasNonstop ? baseline.duration_hours : null,
              }
            : missedHubs.size > 0
              ? {
                  kind: "no_same_day",
                  hubs: [...missedHubs].sort(),
                  ...(missedCustoms ? { customs: true as const } : {}),
                }
              : { kind: "no_route", max_stops: maxStops };
  return { itineraries: [], empty, baseline, left };
}

/** How often the server calls warmPlanner. */
export const PLANNER_WARM_INTERVAL_SEC = 270;
// An entry is rebuilt on the last tick before it would expire, with half a
// minute to spare for a late timer: the 10-minute one every second tick, the
// 15-minute one every third.
const WARM_WITHIN_SEC = PLANNER_WARM_INTERVAL_SEC + 30;
/** Edges priced between yields: about 5 ms on a stand-in twice United's size. */
const WARM_BATCH = 200;

/**
 * Rebuilds what a plan reads from memory, before it expires: the hourly model
 * and fleet, the leg index with the airline's last move, every graph edge priced
 * and its weekdays read, and the logged days.
 * Each expired under a visitor's request, which then scanned the log and
 * priced some thousands of legs before it planned anything: about 0.3 s on
 * top of the plan for over half of people's calls, as few as they are.
 * Reads our database only. Yields between steps (`pause`), so a request waits
 * for one scan or one batch at most. Each entry is as fresh as a request
 * would have made it: rebuilt within its own lifetime, never served past it.
 */
export async function warmPlanner(
  reader: ScopedReader,
  pause: () => Promise<void>
): Promise<{ rebuilt: string[]; priced: number }> {
  const rebuilt: string[] = [];
  if (reader.scope === "ALL") return { rebuilt, priced: 0 };
  const step = async (name: string, did: boolean) => {
    if (!did) return;
    rebuilt.push(name);
    await pause();
  };
  await step(
    "model",
    modelMemo(reader).warm("model", () => buildProductionModel(reader), WARM_WITHIN_SEC)
  );
  await step(
    "fleet",
    legFleetMemo(reader).warm("fleet", () => buildLegFleet(reader), WARM_WITHIN_SEC)
  );
  if (await warmLegIndex(reader, pause)) rebuilt.push("legs");
  await step(
    "days",
    sightingMemo(reader).warm("days", () => loadSightingDays(reader), WARM_WITHIN_SEC)
  );
  // The index starts with no leg priced; the graph asks for every edge's odds.
  let priced = 0;
  if (rebuilt.includes("legs")) {
    for (const r of reader.getRouteGraphEdges()) {
      if (!r.departure_airport || !r.arrival_airport) continue;
      const [from, to] = [r.departure_airport, r.arrival_airport];
      predictLegOrFlight(reader, uaPrefix(r.flight_number), from, to);
      legWeekdays(
        reader,
        slotFlightKey(r.flight_number, reader.scope) ?? r.flight_number,
        from,
        to
      );
      if (++priced % WARM_BATCH === 0) await pause();
    }
  }
  return { rebuilt, priced };
}

/**
 * The same for an airline whose moves are read but whose odds go by the plane
 * type: of what warmPlanner reads, its lists and flight pages use the leg index
 * and the last move alone.
 */
export async function warmMoves(
  reader: ScopedReader,
  pause: () => Promise<void>
): Promise<{ rebuilt: string[]; priced: number }> {
  const did = readsMoves(reader) && (await warmLegIndex(reader, pause));
  return { rebuilt: did ? ["legs"] : [], priced: 0 };
}

/**
 * Rebuilds the leg index before it expires, with the airline's last move read
 * into it. The new index takes the old one's place once both are there: a
 * request that comes between the two is answered from the old one, whole. With
 * no old one, as after a start, the new one serves at once. Pauses after its
 * last step too: another airline's pass may follow.
 */
async function warmLegIndex(reader: ScopedReader, pause: () => Promise<void>): Promise<boolean> {
  const kept = legIndexMemo(reader);
  const due = kept.due("index", WARM_WITHIN_SEC);
  const index = due ? buildLegIndex(reader) : legIndex(reader);
  let rebuilt = due && kept.warm("index", () => index, 0);
  if (due) await pause();
  // An index that a request built has its move read only if that request asked.
  const unread = !!index.renumbering && index.pricedMove === undefined;
  if (unread) {
    const nowSec = unixNow();
    const left = legsLeftLog(reader, nowSec);
    await pause();
    index.pricedMove = moveAmong(reader, index, left, nowSec);
  }
  if (due && !rebuilt) rebuilt = kept.warm("index", () => index, WARM_WITHIN_SEC);
  if (unread) await pause();
  return rebuilt;
}

/** The page's and the MCP tool's sentence for an empty plan. */
export function emptyPlanMessage(why: EmptyPlanReason, destination: string): string {
  const hours = (h: number) => `${h.toFixed(1)} hours`;
  switch (why.kind) {
    case "over_budget":
      return why.nonstop_hours !== null
        ? `Every connection with Starlink odds takes far longer than the ${hours(why.nonstop_hours)} nonstop (over ${hours(why.budget_hours)} of flying and stops, or a long wait), so none is listed. The nonstop is the quicker trip.`
        : `Every connection with Starlink odds runs over ${hours(why.budget_hours)} of flying and stops, or waits long between flights, so none is listed.`;
    case "departed":
      return "No trip with Starlink odds still leaves today: flights that would start one were due to leave already. Try a later date.";
    case "no_same_day": {
      const customs = why.customs
        ? ` (at least ${CUSTOMS_CONNECTION_MINUTES} minutes where you clear US customs)`
        : "";
      return `Flights with Starlink odds reach ${why.hubs.join(", ")}, but none flies on to ${destination} between 1 and ${MAX_CONNECTION_HOURS} hours after landing${customs}, so there is no same-day connection.`;
    }
    case "no_route": {
      const odds = `Starlink odds of ${Math.round(MIN_LEG_PROBABILITY * 100)}% or more`;
      return why.max_stops === 0
        ? `No nonstop with ${odds} flies between these airports.`
        : `No flights with ${odds} connect these airports within ${why.max_stops} stop${why.max_stops === 1 ? "" : "s"}.`;
    }
    case "nonstop_better":
      return `The ${why.flight_number} nonstop is the better trip: it flies in about ${hours(why.nonstop_hours)}, and each connection with Starlink odds takes longer${why.others_gated ? ": those near its time for a smaller share of Starlink, the rest for too little Starlink to be worth the extra time and stops" : " for a smaller share of Starlink"}, so none is listed.`;
    case "unplaced_airport": {
      const odds = `Starlink odds of ${Math.round(MIN_LEG_PROBABILITY * 100)}% or more`;
      return `${why.airports.join(" and ")} ${why.airports.length === 1 ? "is" : "are"} not in our airport tables yet, so a connection can't be checked for how far out of the way it goes and none is listed. No nonstop with ${odds} flies between these airports.`;
    }
  }
}

/** 0 for a leg seen flying on the weekday it would fly, 1 where our records
 * can't tell, 2 for one that would have been seen. */
const offWeekday = (runs: boolean | undefined): number => (runs === undefined ? 1 : runs ? 0 : 2);
/** Is `a` lower than `b` at the first place they differ? */
const ranksBefore = (a: readonly number[], b: readonly number[]): boolean => {
  const i = a.findIndex((n, at) => n !== b[at]);
  return i >= 0 && a[i] < b[i];
};
/** 1 when the leg's day is in and the flight isn't on it. */
const unseen = (leg: ItineraryLeg): number => (leg.seen_on_date === false ? 1 : 0);
const unseenLegs = (it: Itinerary): number => it.legs.reduce((n, l) => n + unseen(l), 0);

/**
 * Time budget for connections relative to the nonstop. Ratio-only ranking
 * recommended SFO→EWR as 9–10h 2-stops (via Halifax, Nantucket) against a
 * 5.7h nonstop, and IAH→CLE at 2x the trip time. Flip to false to restore
 * pure coverage-ratio ranking with no time/stop gates.
 */
export const ENFORCE_ITINERARY_TIME_BUDGET = true;
const BUDGET_FACTOR = 1.5;
const BUDGET_SLACK_HOURS = 2.5;
// Minimum connection time per stop when the legs' times are unknown;
// total_flight_hours is airborne time only.
const LAYOVER_HOURS = 1.0;
// How far past the budget a timed connection's real waits may take it, a stop.
const WAIT_SLACK_HOURS = 2;
// A connection must leave this long after the previous leg usually lands.
// Times are usual ones, not today's schedule, so this is United's domestic
// minimum (~45 min at its hubs) with room for a late first leg.
const MIN_CONNECTION_MINUTES = 60;
// After a flight from abroad: passport control, customs, the bags dropped again
// and security. The airports' standard minimum for it is 90 minutes at Newark,
// Dulles, O'Hare, Houston and Denver, 105 at San Francisco and 120 at Los
// Angeles (OAG's figures, read 28 Dec 2026); United's own is not published,
// and flyers report 75 to 90. Everyone landing clears, also on the way abroad.
const CUSTOMS_CONNECTION_MINUTES = 90;
/** The least time to change planes at `hub` for a flight that came from `from`. */
const connectionMinutes = (from: string | null, hub: string): number =>
  from !== null && clearsUsCustoms(from, hub) ? CUSTOMS_CONNECTION_MINUTES : MIN_CONNECTION_MINUTES;
// Longer than this on the ground is an overnight stay, not a connection.
const MAX_CONNECTION_HOURS = 6;
// Search states kept per depth; the first leg now branches on every flight
// number, so the cap is wider than the one state per pair it once held.
const FRONTIER_LIMIT = 600;
const MULTI_STOP_MIN_GAIN_HOURS = 1.0;
const STOP_PENALTY = 0.04;
// Width of one ranking band: options whose scores share a band count as tied.
const SCORE_BAND = 0.02;
// What an hour of the trip, door to door, counts for against Starlink share. At
// half of it, twenty of 957 plans led with a trip over three hours longer than
// before the shares by type, for the same odds that every leg has Starlink.
const HOUR_PENALTY = 0.04;

/**
 * Rank score: coverage ratio minus a penalty per stop and per hour of the
 * trip. The ratio treats a 1h 92% direct and a 10h 90% multi-stop as equal
 * quality; the stop penalty keeps a 96% 2-stop from outranking a 94% 1-stop,
 * and the hour penalty keeps a trip that takes nine hours longer for 7 more
 * points of Starlink (DEN-OGG by way of Newark) from being shown first.
 */
const rankScore = (it: Itinerary) =>
  it.coverage_ratio === null
    ? null
    : it.coverage_ratio - STOP_PENALTY * it.via.length - HOUR_PENALTY * tripHours(it);

/** Door to door; without times, at the longest waits a timed trip is allowed. */
const tripHours = (it: Itinerary): number =>
  it.elapsed_hours ?? elapsedHours(it) + WAIT_SLACK_HOURS * it.via.length;

// The epsilon absorbs float error: 0.06 / 0.02 is 2.9999999999999996.
function scoreBand(it: Itinerary): number | null {
  const score = rankScore(it);
  return score === null ? null : Math.floor(score / SCORE_BAND + 1e-9);
}

const itineraryKey = (it: Itinerary) =>
  `${it.coverage} ${it.legs.map((leg) => `${leg.route}:${leg.flight_number}`).join(" ")}`;

/**
 * The planner's final order. Trips whose every leg is on its day's schedule or
 * on a day not in yet, then full coverage, then score band, then fewer
 * legs, then the shorter trip door to door, then more expected Starlink hours,
 * then the exact score, then the legs themselves. Every step is a key of the
 * itinerary alone, so this is a total order: two options rank the same way
 * whatever else was weighed. It replaces a pairwise "within 0.02 is tied" test,
 * which is not transitive: with three near-equal options, which one came third
 * depended on the rest of the pool. Two options more than one band apart keep
 * the order their scores give.
 */
export function compareItineraries(a: Itinerary, b: Itinerary): number {
  const unseenDiff = unseenLegs(a) - unseenLegs(b);
  if (unseenDiff !== 0) return unseenDiff;

  if (a.coverage !== b.coverage) return a.coverage === "full" ? -1 : 1;

  const aB = scoreBand(a);
  const bB = scoreBand(b);
  if (aB !== bB) {
    if (aB === null) return 1;
    if (bB === null) return -1;
    return bB - aB;
  }

  if (a.legs.length !== b.legs.length) return a.legs.length - b.legs.length;

  // Near-equal odds: the shorter trip door to door, before the one with more
  // hours in the air. A trip whose times aren't on record comes after.
  const aT = a.elapsed_hours ?? Number.POSITIVE_INFINITY;
  const bT = b.elapsed_hours ?? Number.POSITIVE_INFINITY;
  if (aT !== bT) return aT < bT ? -1 : 1;

  const aE = a.expected_starlink_hours ?? 0;
  const bE = b.expected_starlink_hours ?? 0;
  if (aE !== bE) return bE - aE;

  const aR = rankScore(a) ?? Number.NEGATIVE_INFINITY;
  const bR = rankScore(b) ?? Number.NEGATIVE_INFINITY;
  if (aR !== bR) return bR > aR ? 1 : -1;

  const aK = itineraryKey(a);
  const bK = itineraryKey(b);
  return aK < bK ? -1 : aK > bK ? 1 : 0;
}

// Block-time estimate when no flight has been observed on a pair: cruise at
// ~480 mph plus taxi/climb overhead.
const CRUISE_MPH = 480;
const BLOCK_OVERHEAD_HOURS = 0.5;
// flight_routes also records charters, diversions and ferry hops (UA3302
// BGR-IND, UA3898 LGA-MCO: 2 sightings each), but real seasonal, long-haul
// and new nonstops look just as thin (UA2624 EWR-SMF: 7 over 15 days, UA506
// FCO-SFO: 8). Below this a pair is "sparse_history": still a nonstop, but
// one whose budget may yield to the fastest connection.
const MIN_NONSTOP_SIGHTINGS = 10;

/** Max elapsed hours (flying + layovers) an itinerary may take, given the nonstop's duration. */
export function itineraryHourBudget(baselineHours: number): number {
  return Math.max(BUDGET_FACTOR * baselineHours, baselineHours + BUDGET_SLACK_HOURS);
}

/** Door to door at the legs' usual times; else flying time plus a minimum connection per stop. */
export function elapsedHours(it: Itinerary): number {
  if (typeof it.elapsed_hours === "number") return it.elapsed_hours;
  return flyingWithStops(it);
}

const flyingWithStops = (it: Itinerary) =>
  (it.total_flight_hours ?? 0) + LAYOVER_HOURS * it.via.length;

/**
 * One yardstick for every connection: flying time plus LAYOVER_HOURS a stop
 * within the budget, timed or not. Counting a timed connection's real wait
 * against a budget that an untimed one meets with a flat hour dropped good
 * flyable trips for unchecked ones (MSY-SFO via IAH at 64%, 2h 46m to
 * connect, for a 35% DEN one). The real wait is capped apart: door to door
 * may run WAIT_SLACK_HOURS a stop past the budget, no more.
 */
export function fitsHourBudget(it: Itinerary, budgetHours: number): boolean {
  if (flyingWithStops(it) > budgetHours + 1e-9) return false;
  if (typeof it.elapsed_hours !== "number") return true;
  return it.elapsed_hours <= budgetHours + WAIT_SLACK_HOURS * it.via.length + 1e-9;
}

/**
 * Nonstop block time between two airports: an observed direct flight, else
 * the flight_routes history for the pair, else great-circle / cruise speed.
 * Null only when neither the data nor the coordinate table knows the pair.
 */
export function baselineHours(
  reader: ScopedReader,
  origin: string,
  destination: string
): number | null {
  return routeHours(reader, origin, destination)?.hours ?? null;
}

type DurationSource = "schedule" | "route_history" | "sparse_history" | "great_circle";

/**
 * The pair's logged nonstops on every aircraft, Starlink or not: the departures
 * the route board lists (a week back, the live schedule ahead). upcoming_flights
 * holds only Starlink planes' next two days, so a nonstop no Starlink plane is
 * flying this week (SFO-EWR, SFO-NRT) is absent there and present here. Empty
 * for the hub and for an airline without the flight-history model.
 */
function loggedNonstopLegs(
  reader: ScopedReader,
  origin: string,
  destination: string
): RouteFlightLeg[] {
  if (reader.scope === "ALL" || !AIRLINES[reader.scope]?.flightHistoryModel) return [];
  // A partner's flight that a look-up logged has no odds to rank a trip by.
  return reader
    .getRouteFlightLegs(origin, destination, Math.floor(Date.now() / 1000))
    .filter(
      (l) => !partnerInPlaceOfOdds(reader, l.flight_number, { leg: { origin, destination } })
    );
}

/** Local days each logged number flew the pair: two or more is a regular nonstop. */
function loggedDays(legs: readonly RouteFlightLeg[]): Map<string, number> {
  const days = new Map<string, Set<string>>();
  for (const l of legs) {
    const set = days.get(l.flight_number) ?? new Set<string>();
    set.add(l.dep_date);
    days.set(l.flight_number, set);
  }
  return new Map([...days].map(([fn, set]) => [fn, set.size]));
}

/** A pair's logged departures on every aircraft, as one nonstop. */
interface LoggedPair {
  /** Median block time of one departure per number and local day; null when none logged an arrival. */
  blockSec: number | null;
  /** Some number departed on two or more local days: the route board's regular nonstop. */
  regular: boolean;
  /** Local days each number departed on the pair. */
  days: Map<string, number>;
  /** Each number's departure on each of those days. */
  departures: Map<string, Map<string, LoggedDeparture>>;
}

type LoggedDeparture = Pick<
  RouteFlightLeg,
  "departure_time" | "arrival_time" | "equipped" | "settled_negative" | "last_seen" | "withdrawn"
>;

interface LoggedSchedule {
  pairs: Map<string, LoggedPair>;
  /** Every departure a Starlink plane was logged on, in order (scheduleHeld). */
  starlinkDepartures: readonly number[];
  /** When those planes' schedules were last read. */
  readAt: number;
}

/**
 * The schedule was last read at its READS_IN_STEP-th newest sighting: polls
 * make that many in a few minutes, while the odd lookup of one flight, which
 * goes on when the polls have stopped, doesn't pass for a read of them all.
 */
const READS_IN_STEP = 50;

// No scheduled passenger leg is shorter or longer than this (database.ts holds the same bounds).
export const MIN_BLOCK_SEC = 15 * 60;
export const MAX_BLOCK_SEC = 20 * 3600;

const NO_SCHEDULE: LoggedSchedule = { pairs: new Map(), starlinkDepartures: [], readAt: 0 };

/**
 * Every pair in the assignment log, from the leg index (rebuilt at most every
 * 15 minutes), so the planner can time each leg it prices without a query.
 */
function loggedSchedule(reader: ScopedReader): LoggedSchedule {
  const cfg = reader.scope === "ALL" ? undefined : AIRLINES[reader.scope];
  if (!cfg?.flightHistoryModel) return NO_SCHEDULE;
  const index = legIndex(reader);
  if (index.schedule) return index.schedule;
  const perDay = new Map<string, RouteFlightLeg>();
  // One departure is one, however many Starlink planes were logged on it.
  const starlink = new Map<string, number>();
  const reads: number[] = [];
  for (const list of index.legs.values()) {
    for (const l of list) {
      const k = `${pairOf(l)}|${l.flight_number}|${l.dep_date}`;
      if (l.equipped) {
        starlink.set(k, l.departure_time);
        reads.push(l.last_seen);
      }
      const prev = perDay.get(k);
      if (!prev || l.last_seen > prev.last_seen) perDay.set(k, l);
    }
  }
  type PairSoFar = { blocks: number[]; departures: LoggedPair["departures"] };
  const acc = new Map<string, PairSoFar>();
  for (const l of perDay.values()) {
    // An operator's own flight (SKW644) is no nonstop that anybody can book.
    if (isOperatorsOwnFlight(cfg, l.flight_number)) continue;
    const pair = pairOf(l);
    const a: PairSoFar = acc.get(pair) ?? { blocks: [], departures: new Map() };
    const byDate = a.departures.get(l.flight_number) ?? new Map<string, LoggedDeparture>();
    byDate.set(l.dep_date, l);
    a.departures.set(l.flight_number, byDate);
    const block = l.arrival_time !== null ? l.arrival_time - l.departure_time : 0;
    if (block >= MIN_BLOCK_SEC && block <= MAX_BLOCK_SEC) a.blocks.push(block);
    acc.set(pair, a);
  }
  const pairs = new Map<string, LoggedPair>();
  for (const [pair, a] of acc) {
    const sorted = a.blocks.sort((x, y) => x - y);
    const days = new Map([...a.departures].map(([fn, byDate]) => [fn, byDate.size]));
    pairs.set(pair, {
      blockSec: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null,
      regular: [...days.values()].some((n) => n >= 2),
      days,
      departures: a.departures,
    });
  }
  index.schedule = {
    pairs,
    starlinkDepartures: [...starlink.values()].sort((a, b) => a - b),
    readAt: reads.sort((a, b) => b - a)[READS_IN_STEP - 1] ?? 0,
  };
  return index.schedule;
}

function loggedPair(reader: ScopedReader, origin: string, destination: string): LoggedPair | null {
  return loggedSchedule(reader).pairs.get(`${origin}-${destination}`) ?? null;
}

/** When a flight leaves the leg on `date`: the log's own time for that day, else
 * its newest departure's clock. Null when the log never held it there. */
function departureOn(
  reader: ScopedReader,
  flightNumber: string,
  origin: string,
  destination: string,
  date: string
): number | null {
  const slot = slotFlightKey(flightNumber, reader.scope) ?? flightNumber;
  const onDay = loggedPair(reader, origin, destination)?.departures.get(slot);
  const zone = airportTimezone(origin);
  if (!onDay || !zone) return null;
  const own = onDay.get(date);
  if (own) return own.departure_time;
  const newest = Math.max(...[...onDay.values()].map((d) => d.departure_time));
  return wallTimeSec(date, departureClock(newest, zone).minutes, zone);
}

/** Is the Starlink planes' schedule in for the hours around `departs` (scheduleHeld)? */
function heldAround(reader: ScopedReader, departs: number): boolean {
  const { starlinkDepartures, readAt } = loggedSchedule(reader);
  return scheduleHeld(starlinkDepartures, readAt, departs);
}

/** A leg's odds, and why they are lower than its usual ones where they are. */
export interface LegDayOdds<P extends BasePrediction> {
  pred: P;
  unassigned?: Unassigned;
  /** The plane down to fly it is known to have no Starlink. */
  without?: WithoutStarlink;
}

interface Leg {
  origin: string;
  destination: string;
}

/**
 * `pred` for a flight on `date`, lowered where no Starlink plane is down to fly
 * it (src/outlook/unassigned-odds.ts). The one place that decides it: the
 * dated flight page, the route boards, the planner and the assistants' tools
 * all read it here, before a live lookup and after one that names no plane.
 *
 * `legs` are the ones the odds are for (askedLegs). A number that flies several
 * is priced on them together, so it is lowered only when none of them has a
 * Starlink plane, and by the least that any of them calls for.
 *
 * United mainline alone: nothing of the kind was found on Express, and no
 * other airline was measured.
 */
export function oddsWithoutPlane<P extends BasePrediction>(
  reader: ScopedReader,
  pred: P,
  flightNumber: string,
  legs: readonly Leg[],
  date: string,
  nowSec = Math.floor(Date.now() / 1000),
  /** The date's Starlink departures (DayPlanes.planned), from a caller that holds them. */
  planned?: ReadonlySet<string>
): LegDayOdds<P> {
  let day: LegDayOdds<P> = { pred };
  if (reader.scope !== "UA" || uaSubfleet(flightNumber) !== "mainline") return day;
  for (const leg of legs) {
    const without = legWithoutPlane(reader, flightNumber, leg, date, nowSec, planned);
    if (!without) return { pred };
    const unassigned: Unassigned = {
      why: without.why,
      usual: pred.probability,
      tracked: pred.n_observations,
    };
    const probability = unassignedOdds(unassigned, without.lead);
    if (probability === null) return { pred };
    if (!day.unassigned || probability > day.pred.probability)
      day = { pred: { ...pred, probability }, unassigned };
  }
  return day;
}

/**
 * A plane without Starlink that storedTailSightings no longer answers "No" by:
 * taken off the flight, or seen too long ago. The flight is then no likelier to
 * have Starlink than one nobody looked up. Of 68 flights we had answered "No",
 * and saw no Starlink plane on later (24-28 Dec 2026), nine flew with it: the
 * lowered odds expected eight, the usual ones about 29.
 */
const isDroppedNo = (d: LoggedDeparture, nowSec: number): boolean =>
  !d.equipped &&
  d.settled_negative &&
  (d.withdrawn || nowSec - d.last_seen > STORED_SIGHTING_MAX_AGE_SEC);

/**
 * Whether a leg has no Starlink plane down for it on `date`, why, and the time
 * from our last read to its departure. Null wherever the schedule can't tell:
 * a departure whose hours we haven't read (heldAround), a flight with no time
 * on record for the leg, a day that is over, one another plane was found on
 * (until isDroppedNo), and one still on the log with a Starlink plane, whose
 * missing schedule row may be a short read.
 */
function legWithoutPlane(
  reader: ScopedReader,
  flightNumber: string,
  { origin, destination }: Leg,
  date: string,
  nowSec: number,
  planned: ReadonlySet<string> | undefined
): { why: UnassignedWhy; lead: number } | null {
  const slot = slotFlightKey(flightNumber, reader.scope) ?? flightNumber;
  const own = loggedPair(reader, origin, destination)?.departures.get(slot)?.get(date);
  if (own && !(own.equipped && own.withdrawn) && !isDroppedNo(own, nowSec)) return null;
  const departs = departureOn(reader, flightNumber, origin, destination, date);
  if (departs === null || !heldAround(reader, departs)) return null;
  // Listed times only: on a stormy day one flight in four leaves over an hour
  // late, and its odds must not climb back at the minute it was due out. A day
  // gone by is the flown record's to tell.
  if (date < zoneDate(nowSec, airportTimezone(origin) ?? "UTC")) return null;
  const isPlanned = planned
    ? planned.has(edgeKey(slot, origin, destination))
    : starlinkPlanePlanned(reader, flightNumber, origin, destination, date);
  if (isPlanned) return null;
  // Also where a plane without Starlink was seen on it since.
  const hadStarlink = legIndex(reader)
    .legs.get(slot)
    ?.some((l) => l.equipped && l.dep_date === date && pairOf(l) === `${origin}-${destination}`);
  return {
    why: hadStarlink ? "removed" : "never",
    lead: departs - loggedSchedule(reader).readAt,
  };
}

/** Does a Starlink plane's schedule, or a lookup since it was read, hold the leg on `date`? */
function starlinkPlanePlanned(
  reader: ScopedReader,
  flightNumber: string,
  origin: string,
  destination: string,
  date: string
): boolean {
  const window = flightDateWindow(date);
  if (!window) return false;
  const variants = buildAirlineFlightNumberVariants(UA_CFG, flightNumber);
  const onLeg = (r: {
    departure_airport: string;
    arrival_airport: string;
    departure_time: number;
  }) =>
    icaoToIata(r.departure_airport) === origin &&
    icaoToIata(r.arrival_airport) === destination &&
    onLocalDate(date, window, r);
  return (
    reader.getFlightAssignments(variants, window.queryStart, window.queryEnd).some(onLeg) ||
    reader.getListedSightings(variants, window.queryStart, window.queryEnd).some(onLeg)
  );
}

/**
 * A pair's nonstop block time. The assignment log comes first: it holds every
 * aircraft's departures, so a nonstop no Starlink plane flies this week
 * (SFO-NRT, UA837) is timed from its own flights, where upcoming_flights
 * (Starlink planes' next two days) and the lookup cache had nothing and the
 * planner read "No United nonstop" over a straight-line estimate. The log's
 * median over one departure a day also outweighs upcoming_flights' average
 * of whichever one number it grouped first.
 */
function routeHours(
  reader: ScopedReader,
  origin: string,
  destination: string
): { hours: number; source: DurationSource } | null {
  const logged = loggedPair(reader, origin, destination);
  if (logged?.regular && logged.blockSec !== null) {
    return { hours: logged.blockSec / 3600, source: "schedule" };
  }
  const stored = storedRouteHours(reader, origin, destination);
  if (!logged) return stored;
  // Logged on one day this week: an occasional nonstop (a diversion, a new or
  // seasonal route), unless the stored history says the pair is firm or a
  // number flies it regularly by its leg history, as the route board reads it
  // (establishedOnLeg: a daily long-haul the log caught once, DEN-FRA UA182).
  const firm =
    logged.regular ||
    stored?.source === "schedule" ||
    stored?.source === "route_history" ||
    [...logged.days].some(([fn, n]) => establishedOnLeg(reader, fn, origin, destination, n));
  const source: DurationSource = firm ? "schedule" : "sparse_history";
  if (logged.blockSec !== null) return { hours: logged.blockSec / 3600, source };
  return (
    stored && {
      hours: stored.hours,
      source: stored.source === "great_circle" ? source : stored.source,
    }
  );
}

/** The pair's block time from Starlink planes' schedule and the lookup cache, else great-circle. */
function storedRouteHours(
  reader: ScopedReader,
  origin: string,
  destination: string
): { hours: number; source: DurationSource } | null {
  const edge = reader.getDirectRouteEdge(origin, destination);
  if (edge && edge.dur_sec > 0) return { hours: edge.dur_sec / 3600, source: "schedule" };
  // getRouteFlightNumbers is single-airline only; the hub reader throws on it.
  if (reader.scope !== "ALL") {
    const { flightNumbers, durationSec } = reader.getRouteFlightNumbers(origin, destination);
    const sightings = flightNumbers.reduce((n, f) => n + f.times, 0);
    const source = sightings >= MIN_NONSTOP_SIGHTINGS ? "route_history" : "sparse_history";
    if (durationSec && durationSec > 0) return { hours: durationSec / 3600, source };
    const estimate = greatCircleHours(origin, destination);
    if (flightNumbers.length > 0 && estimate !== null) {
      return { hours: estimate, source: "sparse_history" };
    }
  }
  const estimate = greatCircleHours(origin, destination);
  return estimate === null ? null : { hours: estimate, source: "great_circle" };
}

function greatCircleHours(origin: string, destination: string): number | null {
  const miles = airportDistanceMiles(origin, destination);
  return miles === null ? null : miles / CRUISE_MPH + BLOCK_OVERHEAD_HOURS;
}

/** What a dated plan's nonstop reads beside its logged days (RouteBaseline.on_date). */
type NonstopDayBasis = "starlink" | "no_starlink" | "unassigned" | "projected";

/**
 * A leg's odds on one day, as its dated flight page scoped to the leg reads
 * them: with a verified Starlink plane assigned, the confirmed tier; where the
 * flight check answers that day's plane on the leg as verified without
 * Starlink (StoredNoOn), only the chance of a swap onto one (swapOdds), which
 * on most types sits under the leg floor, so the plan drops the leg as it drops
 * such a nonstop; else its logged odds with the installs expected by
 * then, lowered where no Starlink plane is down to fly it (oddsWithoutPlane).
 * `slotFlight` is the number as departure slots key it. A leg under `floor`
 * with no Starlink plane assigned is dropped whatever its plane, so its plane
 * is not read: its odds come back as they are, with no basis.
 */
type LegOnDay = (
  slotFlight: string,
  flight: string,
  hist: Prediction,
  from: string,
  to: string,
  date: string,
  floor?: number
) => LegDayOdds<BasePrediction> & { basis: NonstopDayBasis | null };

/** LegOnDay for the trip's own nonstop. */
type NonstopOnDay = (
  slotFlight: string,
  flight: string,
  hist: Prediction,
  date: string
) => ReturnType<LegOnDay>;

/** A number's band for the swap rate: Express swaps more than mainline. */
function scopeBand(reader: ScopedReader, flight: string): "express" | "mainline" {
  const cfg = reader.scope === "ALL" ? undefined : AIRLINES[reader.scope];
  return cfg && inferSubfleet(cfg, flight) === "express" ? "express" : "mainline";
}

export interface RouteBaseline {
  route: string;
  /** The best nonstop logged on the pair (bestNonstop), when one is on record. */
  flight_number: string | null;
  /**
   * `flight_number` flies the pair regularly (establishedOnLeg, as the route
   * board reads it); false for a number seen once,
   * which the route board lists last as "seen once". Null with no
   * flight_number.
   */
  established: boolean | null;
  probability: number;
  /** Departures behind `probability`; 0 when it is a fleet share (the nonstop
   * has no history, or none is on record), which prints rounded down. */
  n_observations: number;
  duration_hours: number;
  /**
   * "great_circle" = no United nonstop has ever been observed this way; the
   * duration is a distance estimate. "sparse_history" = a nonstop has been
   * seen only occasionally and may not operate on a given date.
   */
  duration_source: DurationSource;
  /**
   * A nonstop is on record, this way or back, none was seen this way this
   * week, and no Starlink plane of the airline either way (starlinkUnseenOnPair).
   * `probability` is then the mainline fleet's share, no odds of this nonstop,
   * and every surface gives noStarlinkPlaneSeen in its place.
   */
  starlink_unseen?: true;
  /** 0 on a plane known to have no Starlink, as for such a leg of a trip. */
  expected_starlink_hours: number;
  /** On a search for today: every nonstop on record was due to leave by now, so
   * this one is no trip to take. While one is still to leave, the best of
   * those is the baseline. Absent otherwise. */
  departed?: true;
  /**
   * On a dated plan, what `probability` reads for that day besides the logged
   * days: "starlink", a verified Starlink plane is assigned; "no_starlink",
   * the flight check reads `tail` on it, verified without Starlink;
   * "unassigned", no Starlink plane is down to fly it, for the reason `note`
   * gives; "projected", the installs expected by then. Absent undated, and
   * where the day changes nothing. `unconfirmed` beside "no_starlink": the
   * community sheet lists `tail` with Starlink, and our checks don't confirm it.
   */
  on_date?: {
    date: string;
    basis: NonstopDayBasis;
    tail?: string;
    note?: string;
    unconfirmed?: true;
  };
}

/**
 * The nonstop a connection has to beat: the pair's best regular nonstop, by
 * the same leg odds the route board prints. Candidates are the numbers that fly
 * the pair regularly (establishedOnLeg; any logged one when none does) and the
 * Starlink plane's flight in the next two days. That flight alone was the
 * baseline before, which on SFO-EWR (no Starlink plane on it this week) fell
 * to the mainline fleet share, ~35%, against nonstops logged at 0-6%, and on
 * LAX-ORD named a 51% flight beside a 94% one.
 */
function bestNonstop(
  reader: ScopedReader,
  origin: string,
  destination: string,
  day?: BaselineDay
): BestNonstop | null {
  const days = loggedDays(loggedNonstopLegs(reader, origin, destination));
  // One whose number has left the route leads only where all have.
  const hasMoved = (fn: string) =>
    leftSinceListed(reader, fn, `${origin}-${destination}`, day?.date ?? null) !== null;
  const kept = [...days].filter(([fn]) => !hasMoved(fn));
  const flying = kept.length > 0 ? kept : [...days];
  const regular = flying.filter(([fn, n]) => establishedOnLeg(reader, fn, origin, destination, n));
  const candidates = new Set((regular.length > 0 ? regular : flying).map(([fn]) => fn));
  const edge = reader.getDirectRouteEdge(origin, destination);
  const next = edge && uaPrefix(edge.flight_number);
  if (next && (candidates.size === 0 || !hasMoved(next))) candidates.add(next);
  for (const fn of candidates) if (day?.cancelled(fn)) candidates.delete(fn);
  let best: (BestNonstop & { weight: number }) | null = null;
  const toLeave = day ? [...candidates].filter((fn) => !day.left(fn)) : [];
  const departed = day !== undefined && candidates.size > 0 && toLeave.length === 0;
  for (const fn of toLeave.length > 0 ? toLeave : candidates) {
    const logged = predictLegOrFlight(reader, fn, origin, destination);
    const onDay = day
      ? day.odds(slotFlightKey(fn, reader.scope) ?? fn, fn, logged, day.date)
      : null;
    const pred = onDay?.pred ?? logged;
    // A plane known to have no Starlink today leads no flight that often has it.
    const weight = pred.probability * (onDay?.without ? MIN_LEG_PROBABILITY : 1);
    if (
      !best ||
      weight > best.weight ||
      (weight === best.weight && pred.n_observations > best.pred.n_observations)
    ) {
      best = {
        weight,
        flightNumber: fn,
        pred,
        established: establishedOnLeg(reader, fn, origin, destination, days.get(fn) ?? 0),
        departed,
        onDay: onDay?.basis
          ? {
              basis: onDay.basis,
              ...(onDay.without ? { tail: onDay.without.tail } : {}),
              ...(onDay.without?.unconfirmed ? { unconfirmed: true as const } : {}),
              ...(onDay.unassigned
                ? { note: unassignedNote(onDay.unassigned, UA_CFG.shortName) }
                : {}),
            }
          : null,
      };
    }
  }
  return best;
}

/** A dated plan's day, for the nonstop it measures connections against. */
interface BaselineDay {
  date: string;
  odds: NonstopOnDay;
  /** Was the flight due to leave the pair's origin on `date` by now? */
  left: (flightNumber: string) => boolean;
  /** Is the flight listed as cancelled on `date`? */
  cancelled: (flightNumber: string) => boolean;
}

interface BestNonstop {
  flightNumber: string;
  pred: BasePrediction;
  established: boolean;
  departed: boolean;
  onDay: Omit<NonNullable<RouteBaseline["on_date"]>, "date"> | null;
}

/**
 * Does a number fly the pair regularly? Logged departing it on two or more
 * local days this week, or flown it often enough for a leg history of its own
 * (LEG_MIN_DRAWS departures). On a pair logged on one day that history counts
 * ADS-B sightings only once one on another day was seen on the ground at an
 * end of the pair and no more landed elsewhere, or, where none was seen on
 * the ground anywhere, the route cache has held the pair for weeks
 * (legSightings). So a one-off whose number's everyday leg the log missed or a
 * diversion on its oldest day stays "seen once", while a daily flight the log
 * caught once reads regular, whether the feed saw it land (DEN-FRA UA182),
 * only leave (DEN-PVR UA2010) or neither (IAH-XPL UA518).
 * It goes on reading so once that day has left the log's week (pastLeg).
 * The route board, route answers and the planner's baseline all ask here.
 */
export function establishedOnLeg(
  reader: ScopedReader,
  flightNumber: string,
  origin: string,
  destination: string,
  daysLogged: number,
  nowSec?: number
): boolean {
  if (daysLogged >= 2) return true;
  if (reader.scope === "ALL" || !AIRLINES[reader.scope]?.flightHistoryModel) return false;
  return predictLeg(reader, flightNumber, origin, destination, nowSec)?.basis === "leg_history";
}

/**
 * The nonstop a connection has to beat. Null when the pair has no known
 * duration. With `day` (a dated plan), each candidate is weighed by its odds
 * that day, as its dated flight page reads them, and the best of those leads.
 */
export function routeBaseline(
  reader: ScopedReader,
  origin: string,
  destination: string,
  day?: BaselineDay
): RouteBaseline | null {
  const o = origin.toUpperCase().trim();
  const d = destination.toUpperCase().trim();
  const duration = routeHours(reader, o, d);
  if (duration === null) return null;
  const best = bestNonstop(reader, o, d, day);
  const flightNumber = best?.flightNumber ?? null;
  const pred = best?.pred ?? null;
  const probability = pred ? pred.probability : mainlineFleetRate(reader);
  // routeHours counts the log's days, the board also the live schedule's: a
  // nonstop the board calls regular is never an occasional one here.
  const source: DurationSource =
    best?.established && duration.source === "sparse_history" ? "schedule" : duration.source;
  const starlinkUnseen = best === null && starlinkUnseenOnPair(reader, o, d);
  return {
    route: `${o}-${d}`,
    flight_number: flightNumber,
    established: best ? best.established : null,
    probability,
    n_observations: pred ? pred.n_observations : 0,
    duration_hours: duration.hours,
    duration_source: source,
    expected_starlink_hours:
      best?.onDay?.basis === "no_starlink" ? 0 : probability * duration.hours,
    ...(starlinkUnseen ? { starlink_unseen: true as const } : {}),
    ...(best?.departed ? { departed: true } : {}),
    ...(day && best?.onDay ? { on_date: { date: day.date, ...best.onDay } } : {}),
  };
}

// Unobserved nonstops are almost always mainline; the live mainline install
// rate, not the 0.02 fallback constant (7.8x low against ~0.157). The hub has
// no subfleet split, so it gets the cross-airline aggregate from the priors.
function mainlineFleetRate(reader: ScopedReader): number {
  return loadFleetPriors(reader).mainline;
}

// ============================================================================
// Per-leg prediction
// ============================================================================

/** An ADS-B sighting this close to a leg's scheduled departure (time of day) is that leg. */
const ADSB_LEG_MATCH_SEC = 2 * 3600;
const LEG_DUPLICATE_SEC = 12 * 3600;
/** A landed sighting shorter than this share of a leg's time in the air flew another leg. */
const ADSB_MIN_AIRBORNE_SHARE = 0.6;
/** A logged block runs gate to gate; this much of it can be taxiing and the
 * schedule's padding, which no sighting sees. On 14 Dec nineteen short hops
 * into and out of San Francisco, Denver, Chicago and Newark spent 34-56
 * minutes of their blocks on the ground (Reno-San Francisco UA1954: up 50 of
 * 88 minutes), and the sweep's five-minute steps trim up to ten more. */
const ADSB_BLOCK_GROUND_SEC = 60 * 60;
const minAirborne = (blockSec: number) =>
  ADSB_MIN_AIRBORNE_SHARE * Math.max(0, blockSec - ADSB_BLOCK_GROUND_SEC);
/** Nor did one longer than this share of it plus ADSB_MAX_AIRBORNE_SLACK_SEC:
 * SRQ-TPA's half hour at the hour the number's 90-minute leg leaves. */
const ADSB_MAX_AIRBORNE_SHARE = 1.25;
const ADSB_MAX_AIRBORNE_SLACK_SEC = 20 * 60;
const maxAirborne = (blockSec: number) =>
  ADSB_MAX_AIRBORNE_SHARE * blockSec + ADSB_MAX_AIRBORNE_SLACK_SEC;
/** The least a through flight spends on the ground between its two legs. */
const THROUGH_TURN_MIN_SEC = 30 * 60;
const WEEK_SEC = 7 * 86400;
/** Departures of its week a number must miss before a leg reads stopped
 * (legStoppedAt). A daily flight can skip three days and go on: of 960 numbers
 * on 273 United boards read on 22 Dec 2026, three weeks back, three missed
 * would have marked about seven such flights, four about one. */
const STOPPED_MIN_MISSED = 4;
/** A departure counts as missed half a day late, once a delayed one has flown. */
const STOPPED_SETTLE_SEC = 12 * 3600;
/** A number last seen on one of these days, local to the origin, is likelier
 * on a Christmas break than gone. In the US on-time records of six winters
 * (2019, and 2021 to 2025) 433 United numbers last flew a leg on one and then
 * missed four departures: 241 were back within two weeks. After any other day
 * 1 in 37 was. */
const CHRISTMAS_BREAK_FROM = "12-21";
const CHRISTMAS_BREAK_TO = "12-25";
/** The sweep was working at an hour if it saw at least this share of the
 * departures it saw a week before; a holiday's thinner schedule still passes. */
const SWEEP_UP_SHARE = 0.5;
const SWEEP_SPAN_HOURS = 6;
/** How far back a leg's weekdays are read (legWeekdays), and the misses that make one missing. */
const WEEKDAY_WINDOW_DAYS = 42;
const WEEKDAY_MIN_MISSED = 3;
const inNewYearWeek = (date: string): boolean =>
  date.slice(5) >= "12-28" || date.slice(5) <= "01-03";
/** The sweep sees a leg well at this share of its departures: three misses in a
 * row are then a 1 in 125 chance. */
const WEEKDAY_SEEN_SHARE = 0.8;
/** At these odds of Starlink the log, which follows those planes, holds nearly every departure. */
const WEEKDAY_LOGGED_SHARE = 0.95;
/** Unseen this long, a sighting has landed and its airborne time is final. */
const ADSB_LANDED_SEC = 30 * 60;
/** A leg the route cache first and last held this far apart flew on more than
 * one occasion: one flight sits in a plane's schedule for about two days. */
const CACHE_RECURRING_SPAN_SEC = 7 * 86400;
/** And held this lately: a number moved to another route keeps its old legs
 * (UA1106 still holds Chicago-Kalispell from September, Houston-Monterrey from June). */
const CACHE_RECURRING_FRESH_SEC = 14 * 86400;
/** A pair logged on one day keeps its sightings only if one, on another day,
 * flew this lately: the draws reach back 90 days, past a schedule change
 * (Houston-Dallas UA4065 flew the pair on 30 Sep and 21-23 Oct, then on
 * Saturdays from 5 Dec: 5 Dec vouches for 12 Dec, October would not). */
const ONE_DAY_RECENT_SEC = 14 * 86400;
/** How long a leg's hour must have stood empty between a route the number left
 * and the cache's first stamp of the leg, for that route to explain its older
 * sightings (oldRouteTest). */
const OLD_ROUTE_QUIET_SEC = 14 * 86400;

export interface LegPrediction extends Prediction {
  /** "leg_history" when the leg's own draws carry the number, else the share of
   * its types (on a route new to its number, with the few draws it has). */
  basis: "leg_history" | "leg_type_share";
  /** Aircraft it drew on this leg, most frequent first (display names). */
  aircraft: string[];
  /** Effective sample size of the recency-weighted draws. */
  n_effective: number;
  /** The last two weeks running well above or below the window. */
  trend: LegTrend;
}

type LegTail = {
  family: string;
  type: string;
  equipped: boolean;
  /** "mainline" or "express" by the airline's classifyFleet; null otherwise. */
  fleet: LegClass;
};
type LegClass = "mainline" | "express" | null;

interface LegFleet {
  tails: Map<string, LegTail>;
  familyShare: Map<string, number>;
  /** The flight number's band, "mainline" or "express"; null where the
   * airline has no such split. */
  band: (flightNumber: string) => LegClass;
}

const legClass = (key: string | undefined): LegClass =>
  key === "mainline" || key === "express" ? key : null;

/** Roster tails with their family and equipped status (the one equipped
 * definition), and each family's equipped share. Rebuilt at most hourly. */
interface LegIndex {
  legs: Map<string, RouteFlightLeg[]>;
  adsb: Map<string, AdsbFlightDraw[]>;
  /** Answers already priced from this build, so every surface reads one number. */
  answers: Map<string, LegPrediction | null>;
  draws: Map<string, LegDraw[] | null>;
  /** loggedSchedule, built on first ask from `legs`. */
  schedule: LoggedSchedule | null;
  /** Mainline swap pools from `adsb`, and the moment they were read at. */
  pools: { at: number; pools: SwapPools } | null;
  /** The day many of the airline's numbers moved to other routes, read once a
   * build; null for an airline it isn't read for (readsMoves). */
  renumbering: RenumberingRead | null;
  /** moveToPrice, read on first ask. */
  pricedMove?: PricedMove | null;
  /** newPairs, by number. */
  newPairs?: Map<string, ReadonlySet<string>>;
  /** The coming legs whose plane was swapped off (supersededFutureLegs), as
   * planeOnLeg names them, read on first ask. */
  swappedOff?: Set<string>;
  /** The pairs the route cache held for the number before a day, by its first
   * stamp, and lately then or since, by its last: `restamped` where that one is
   * of the day or later. Absent in the odds replay, which reads no move. */
  heldBefore?: (flightNumber: string, day: string) => Array<{ pair: string; restamped: boolean }>;
  /** The last week's share of sightings on Starlink planes, by number band
   * (recentShare), built on first ask. */
  recentShares?: Map<LegClass, number>;
  /** Departures in `adsb` by hour (sweepUp), built on first ask. */
  hourly?: Map<number, number>;
  /** legWeekdays, by leg. */
  weekdays: Map<string, ReadonlyMap<string, boolean>>;
  /** The route cache's legs of a number, their durations by origin: a through
   * flight's next leg the week's log may not hold. Absent in the odds replay,
   * which can't read the cache as it stood then, as is `recurs`. */
  onward?: (flightNumber: string) => Map<string, number[]>;
  /** Has the route cache held this pair for the number on more than one
   * occasion, lately, and no other leg of it out of that airport? */
  recurs?: (flightNumber: string, pair: string, nowSec: number) => boolean;
  /** Did a sighting of the number fly a route it has since left, not this
   * pair? Null where the cache can't tell (oldRouteTest). Absent in the odds
   * replay, like `onward` and `recurs`. */
  oldRoute?: (
    flightNumber: string,
    pair: string,
    nowSec: number,
    seenAt: readonly number[]
  ) => ((s: OldRouteSighting) => boolean) | null;
  /** The pairs the route cache saw the number on in the board's week. */
  seenPairs?: (flightNumber: string) => string[];
  /** The number's newest departure on such a pair that has left the log's week. */
  past?: (flightNumber: string, pair: string) => RouteFlightLeg | null;
}

/** Every logged leg and ADS-B draw, by flight number, so the planner can price
 * thousands of edges without a query each. Rebuilt at most every 15 minutes;
 * the board, scoped check-flight and the planner all read the same build. */
const legIndexMemo = perOwner<ScopedReader, ReturnType<typeof memo<LegIndex>>>(() =>
  memo<LegIndex>({ ttlSec: 900, maxEntries: 1 })
);

/** A sighting as oldRouteTest weighs it: when it left, where the sweep saw it
 * on the ground, and, once landed, how long it flew. */
export interface OldRouteSighting {
  t: number;
  origin: string | null;
  destination: string | null;
  airborne: number | null;
}

/**
 * A schedule change moves a number to new routes at the hours it flew the old
 * ones. Sightings carry no route, only an hour, so the old route's would count
 * on the new leg at that hour: on 15 Dec Newark-Jacksonville UA3509, flown on
 * Saturdays since 5 Dec, counted 40 sightings, 38 of them from before 25 Oct,
 * five a week, when the number flew Chicago-Ottawa and Bangor-Chicago, both
 * last held by the route cache on 24 Oct.
 *
 * A sighting is the old route's when the route cache had not yet held the pair
 * for the number, while it held another of the number's pairs that it has
 * since stopped holding, and the sighting fits that route: seen on the ground
 * only at its airports, if at all, and once landed, up at least as long as its
 * floor (minAirborne). The cache takes a pair from polls of planes with
 * Starlink, two days before they fly it, so a flight of the pair on such a
 * plane is never older than its first stamp; one on a plane without it can be,
 * and where the old route's length fits too, it is dropped with them. Only the
 * pair's first stamp and the old route's span are read, and the route cache's
 * ADS-B re-stamp moves only a last stamp, of a pair the number was seen flying.
 *
 * And the hour must have gone quiet when the old route ended: no sighting at
 * it (`seenAt`, the number's sightings within ADSB_LEG_MATCH_SEC of the
 * pair's clock) from then until the cache first held the pair, OLD_ROUTE_QUIET_SEC
 * or more. UA3509's went quiet from 24 Oct to December. Where the number kept
 * flying at that hour after the old route's last stamp, the old route wasn't
 * all it flew then, and nothing is dropped: six of the short hops measured on
 * 14 Dec (BOS-EWR UA1352, ATW-ORD UA4757, MKE-ORD UA5559, SBP-SFO UA6019,
 * BTV-EWR UA4526, COS-DEN UA4677) belong to numbers that left a route on 29-30
 * Nov, and were seen at their hour every week before and after it.
 * Null when the cache never held the pair, or left no such route behind.
 */
export function oldRouteTest(
  rows: readonly RouteEntryRow[],
  pair: string,
  nowSec: number,
  seenAt: readonly number[]
): ((s: OldRouteSighting) => boolean) | null {
  const [origin, destination] = pair.split("-");
  const here = rows.find((r) => r.origin === origin && r.destination === destination);
  // A stamp ahead of now is corrupt, not fresh (the test snapshot's UA100).
  if (!here || here.first_seen_at > nowSec) return null;
  const left = rows.filter((r) => {
    if (r.origin === origin && r.destination === destination) return false;
    if (r.last_seen_at >= nowSec - CACHE_RECURRING_FRESH_SEC) return false;
    const ended = r.last_seen_at + DEPARTURE_WINDOW_SEC;
    return (
      here.first_seen_at - ended >= OLD_ROUTE_QUIET_SEC &&
      !seenAt.some((t) => t > ended && t < here.first_seen_at)
    );
  });
  if (left.length === 0) return null;
  return (s) =>
    s.t < here.first_seen_at &&
    left.some(
      (r) =>
        s.t >= r.first_seen_at &&
        s.t <= r.last_seen_at + DEPARTURE_WINDOW_SEC &&
        (!s.origin || s.origin === r.origin) &&
        (!s.destination || s.destination === r.destination) &&
        (s.airborne === null || !r.duration_sec || s.airborne >= minAirborne(r.duration_sec))
    );
}

function legIndex(reader: ScopedReader): LegIndex {
  return legIndexMemo(reader)("index", () => buildLegIndex(reader));
}

/** Without a partner's planes under numbers of ours: no flights for our odds to rest on. */
function ownLegs<L extends PastLeg & { equipped?: boolean }>(
  reader: ScopedReader,
  legs: readonly L[]
): L[] {
  const own = legFleet(reader).tails;
  return legs.filter(
    (l) => l.equipped || !isPartnerNumber(l.flight_number) || own.has(l.tail_number)
  );
}

function legsByNumber<L extends PastLeg>(legs: readonly L[]): Map<string, L[]> {
  const byNumber = new Map<string, L[]>();
  for (const l of legs) {
    const list = byNumber.get(l.flight_number);
    if (list) list.push(l);
    else byNumber.set(l.flight_number, [l]);
  }
  return byNumber;
}

function buildLegIndex(reader: ScopedReader): LegIndex {
  const legs = legsByNumber(ownLegs(reader, reader.getAllFlightLegs()));
  const since = Math.floor(Date.now() / 1000) - ADSB_DRAW_WINDOW_DAYS * 86400;
  const adsb = new Map<string, AdsbFlightDraw[]>();
  if (adsbDrawsEnabled()) {
    for (const d of reader.getAdsbFlightDraws(since)) {
      const list = adsb.get(d.flight_number);
      if (list) list.push(d);
      else adsb.set(d.flight_number, [d]);
    }
  }
  const cached = new Map<string, RouteEntryRow[]>();
  const cachedLegs = (flightNumber: string) => {
    let rows = cached.get(flightNumber);
    if (!rows) {
      rows = reader.getCachedFlightRoutes(flightNumber, since);
      cached.set(flightNumber, rows);
    }
    return rows;
  };
  const routes = new Map<string, Map<string, number[]>>();
  const onward = (flightNumber: string) => {
    let byOrigin = routes.get(flightNumber);
    if (!byOrigin) {
      byOrigin = new Map();
      for (const r of cachedLegs(flightNumber)) {
        if (r.duration_sec)
          byOrigin.set(r.origin, [...(byOrigin.get(r.origin) ?? []), r.duration_sec]);
      }
      routes.set(flightNumber, byOrigin);
    }
    return byOrigin;
  };
  const recurs = (flightNumber: string, pair: string, nowSec: number) => {
    // A stamp ahead of now is corrupt, not fresh (the test snapshot's UA100).
    const fresh = cachedLegs(flightNumber).filter(
      (r) =>
        r.last_seen_at >= nowSec - CACHE_RECURRING_FRESH_SEC && r.last_seen_at <= nowSec + 86400
    );
    const [origin, destination] = pair.split("-");
    const here = fresh.find((r) => r.origin === origin && r.destination === destination);
    return (
      !!here &&
      here.last_seen_at - here.first_seen_at >= CACHE_RECURRING_SPAN_SEC &&
      !fresh.some((r) => r.origin === origin && r.destination !== destination)
    );
  };
  const oldRoute = (
    flightNumber: string,
    pair: string,
    nowSec: number,
    seenAt: readonly number[]
  ) => oldRouteTest(cachedLegs(flightNumber), pair, nowSec, seenAt);
  // The cache takes a pair about two days before it is first flown.
  const heldBefore = (flightNumber: string, day: string) => {
    const at = Date.parse(`${day}T00:00:00Z`) / 1000;
    return cachedLegs(flightNumber)
      .filter(
        (r) =>
          r.first_seen_at < at - 3 * DAY_SEC && r.last_seen_at >= at - CACHE_RECURRING_FRESH_SEC
      )
      .map((r) => ({ pair: `${r.origin}-${r.destination}`, restamped: r.last_seen_at >= at }));
  };
  const recent = (reader.getObservationAnchor() || unixNow()) - ROUTE_RECENT_SEC;
  const pastFrom = isoDateDaysAgo(ADSB_DRAW_WINDOW_DAYS);
  return {
    legs,
    adsb,
    answers: new Map(),
    draws: new Map(),
    schedule: null,
    pools: null,
    renumbering: legsRenumbering(reader, legs),
    weekdays: new Map(),
    onward,
    recurs,
    oldRoute,
    newPairs: new Map(),
    heldBefore,
    ...pastLegs(cachedLegs, recent, (fn, o, d) => reader.getPastFlightLeg(fn, o, d, pastFrom)),
  };
}

/** What pastLeg and flownPairs read, for the live index and the odds replay
 * alike: the pairs `cached` has a number on since `recent`, and its `newest`
 * departure on one of those from before the log's week. */
function pastLegs(
  cached: (flightNumber: string) => readonly RouteEntryRow[],
  recent: number,
  newest: (flightNumber: string, origin: string, destination: string) => RouteFlightLeg | null
): Required<Pick<LegIndex, "seenPairs" | "past">> {
  const seenPairs = (flightNumber: string) =>
    cached(flightNumber)
      .filter((r) => r.last_seen_at >= recent)
      .map((r) => `${r.origin}-${r.destination}`);
  const pasts = new Map<string, RouteFlightLeg | null>();
  const past = (flightNumber: string, pair: string) => {
    const key = `${flightNumber}|${pair}`;
    let leg = pasts.get(key);
    if (leg === undefined) {
      const [o, d] = pair.split("-");
      leg = seenPairs(flightNumber).includes(pair) ? newest(flightNumber, o, d) : null;
      pasts.set(key, leg);
    }
    return leg;
  };
  return { seenPairs, past };
}

/**
 * The airlines whose log is read for a day of renumbering, and whose numbers
 * are then followed to their new routes. Each one's moves were counted on the
 * government's files, and its log holds enough of a day to judge one. Of
 * Alaska's eleven from November 2025 to October 2026 the test finds nine, all
 * but the two smallest, and no day that wasn't one. Hawaiian isn't here: its
 * own log is thin, and its numbers hardly move.
 *
 * `manyStops`: until the day of the move is over, a number seen since only on
 * routes it had before hasn't left its others. AS65 makes four stops on its
 * way to Anchorage, and the log can hold the first legs alone. Around seven
 * of Alaska's moves, 20 of 39 such flights still flew. Of United's it was 17 of
 * 250, around two.
 */
const RENUMBERED_AIRLINES: ReadonlyMap<string, { manyStops: boolean }> = new Map([
  ["UA", { manyStops: false }],
  ["AS", { manyStops: true }],
]);
const readsMoves = (reader: ScopedReader): boolean => RENUMBERED_AIRLINES.has(reader.scope);
/** The day last logged, by airline. */
const loggedRenumbering = new Map<string, string | null>();

/** The legs a day of renumbering is judged by: without the bands a partner
 * flies. Hawaiian's numbers stay on their routes when Alaska's move, and
 * counted with them two of those nine moves read as ordinary days. */
function movableLegs<L extends { flight_number: string }>(
  reader: ScopedReader,
  legs: readonly L[]
): readonly L[] {
  const bands = AIRLINES[reader.scope].subfleets.filter((sf) => sf.flownBy || sf.routeScoped);
  if (bands.length === 0) return legs;
  return legs.filter((l) => !bands.some((sf) => sf.match(l.flight_number)));
}

/** readRenumbering over a fresh build's legs, with what it found gauged each
 * build and logged when it changes. */
function legsRenumbering(
  reader: ScopedReader,
  legs: ReadonlyMap<string, readonly RouteFlightLeg[]>
): RenumberingRead | null {
  if (!readsMoves(reader)) return null;
  const read = readRenumbering(movableLegs(reader, [...legs.values()].flat()));
  const tags = { airline: normalizeAirlineTag(reader.scope) };
  metrics.gauge(GAUGES.RENUMBERING_JUDGED_DAYS, read.judged, tags);
  if (read.kept !== null) metrics.gauge(GAUGES.RENUMBERING_KEPT_SHARE, read.kept, tags);
  if (read.day) {
    const since = (unixNow() - Date.parse(`${read.day}T00:00:00Z`) / 1000) / DAY_SEC;
    metrics.gauge(GAUGES.RENUMBERING_DAYS_SINCE, Math.floor(since), tags);
  }
  if (read.day !== loggedRenumbering.get(reader.scope)) {
    loggedRenumbering.set(reader.scope, read.day);
    info(
      `renumbering ${reader.scope} day=${read.day ?? "none"} kept=${read.kept?.toFixed(3) ?? "n/a"} judged=${read.judged}`
    );
  }
  return read;
}

/** Sightings of a band in a week before its share of them says anything. */
const RECENT_SHARE_MIN = 300;

/** The share of the last week's sightings of the number's band, mainline or
 * Express, on planes with Starlink; null where too few were seen. */
function recentShare(reader: ScopedReader, band: LegClass, nowSec: number): number | null {
  const index = legIndex(reader);
  if (!index.recentShares) {
    const fleet = legFleet(reader);
    const seen = new Map<LegClass, { on: number; n: number }>();
    for (const [fn, draws] of index.adsb) {
      const of = fleet.band(fn);
      const tally = seen.get(of) ?? { on: 0, n: 0 };
      seen.set(of, tally);
      for (const d of draws) {
        const tail = fleet.tails.get(d.tail_number);
        if (!tail || d.first_seen > nowSec || d.first_seen < nowSec - WEEK_SEC) continue;
        tally.n += 1;
        if (tail.equipped) tally.on += 1;
      }
    }
    index.recentShares = new Map(
      [...seen].filter(([, t]) => t.n >= RECENT_SHARE_MIN).map(([b, t]) => [b, t.on / t.n])
    );
  }
  return index.recentShares.get(band) ?? null;
}

/** A sighting that names no origin counts as flown on a date from this many
 * hours into it, UTC: midnight in Honolulu, the last of the airline's cities. */
export const DAY_BEGUN_EVERYWHERE_SEC = 10 * 3600;

/** Whether a sighting's airports, each where it names one, are a route's. */
const seenOnRoute = (d: Pick<AdsbFlightDraw, "origin" | "destination">, pair: string): boolean => {
  const [origin, destination] = pair.split("-");
  return (!d.origin || d.origin === origin) && (!d.destination || d.destination === destination);
};

/** The number's sightings by now that name an airport. */
const placedSightings = (index: LegIndex, flightNumber: string, nowSec: number): AdsbFlightDraw[] =>
  (index.adsb.get(flightNumber) ?? []).filter(
    (d) => d.first_seen <= nowSec && (d.origin || d.destination)
  );

/** Whether a sighting since `sinceSec` fits `pair` by the airports it names, and
 * none of the number's `others`: as of a plane that left Boston, on a number whose
 * flights on to Houston are never seen landing there. */
export const seenAtEndOf = (
  reader: ScopedReader,
  flightNumber: string,
  pair: string,
  others: readonly Leg[],
  sinceSec: number,
  nowSec: number
): boolean =>
  placedSightings(legIndex(reader), flightNumber, nowSec).some(
    (d) =>
      d.first_seen >= sinceSec &&
      seenOnRoute(d, pair) &&
      !others.some((o) => seenOnRoute(d, pairOfLeg(o)))
  );

/** Whether a sighting that names an airport left on `day` or later. */
const flewSince = (d: AdsbFlightDraw, day: string): boolean =>
  d.origin
    ? departureLocalDate(d.origin, d.first_seen) >= day
    : d.first_seen >= Date.parse(`${day}T00:00:00Z`) / 1000 + DAY_BEGUN_EVERYWHERE_SEC;

/**
 * The day the airline moved many numbers to other routes, and what we hold of
 * this one since, for a flight on `date`: its odds may be for a route it has
 * left. Null without such a day, for a date before it, once a logged flight
 * of the number has left since, and for a number that kept its route: down to
 * fly it again, or seen since at an airport of it.
 */
export function renumberedSince(
  reader: ScopedReader,
  flightNumber: string,
  date: string,
  nowSec: number = unixNow()
): { day: string; since: SinceMove } | null {
  const day = numbersMoved(reader, date, nowSec);
  if (!day) return null;
  const index = legIndex(reader);
  const legs = (index.legs.get(flightNumber) ?? []).filter((l) => !l.withdrawn);
  const after = legs.filter((l) => l.dep_date >= day);
  if (after.some((l) => l.departure_time <= nowSec)) return null;
  const old = new Set(legs.filter((l) => l.dep_date < day).map(pairOf));
  const placed = placedSightings(index, flightNumber, nowSec);
  if (after.length > 0) {
    // One that skipped the log's week, as a Saturday flight can, is known by
    // its older sightings.
    const had = (pair: string) =>
      old.size > 0
        ? old.has(pair)
        : placed.some(
            (d) => d.origin && d.destination && !flewSince(d, day) && seenOnRoute(d, pair)
          );
    const moved = after.filter((l) => !had(pairOf(l)));
    if (moved.length === 0) return null;
    // A look-up logs whatever flies the number. A new route on a plane without
    // Starlink speaks against it, as a sighting there does.
    return { day, since: moved.some((l) => l.equipped) ? "planned" : "seen" };
  }
  const seen = placed.filter((d) => flewSince(d, day));
  if (seen.some((d) => [...old].some((pair) => seenOnRoute(d, pair)))) return null;
  return { day, since: seen.length > 0 && old.size > 0 ? "seen" : "unknown" };
}

/** The day the airline moved many numbers to other routes, for a flight on
 * `date`: null without one, before it, and once it is some days past. */
export function numbersMoved(reader: ScopedReader, date: string, nowSec: number): string | null {
  if (!readsMoves(reader)) return null;
  const day = legIndex(reader).renumbering?.day;
  return day && date >= day && stillUnsettled(day, nowSec) ? day : null;
}

/**
 * That day, for a flight listed on `pair` for `date` that we know there only
 * from before it: no plane was down for the number on that route since, and no
 * sighting fits it. Null for any other. Unlike renumberedSince it asks about
 * the route: a number that has flown another one since is settled, and a trip
 * that lists it on its old one is not.
 */
export function movedSinceListed(
  reader: ScopedReader,
  flightNumber: string,
  pair: string,
  date: string,
  nowSec: number
): string | null {
  const day = numbersMoved(reader, date, nowSec);
  if (!day) return null;
  const index = legIndex(reader);
  const known =
    index.legs
      .get(flightNumber)
      ?.some((l) => !l.withdrawn && l.dep_date >= day && pairOf(l) === pair) ||
    placedSightings(index, flightNumber, nowSec).some(
      (d) => flewSince(d, day) && seenOnRoute(d, pair)
    );
  return known ? null : day;
}

/**
 * The same day, where such a flight has left its route by `date` (null: today):
 * the number was seen since the move, or is down to fly, on another route. One
 * that connects with this one says so only once the day of the move is over:
 * until then the two can be one through flight, whose other half we have yet to
 * see. Silence proves nothing, as the records miss flights that go on.
 *
 * Counted against the government's files over fourteen moves: 99 in 100 of the
 * listed flights this is true of didn't fly the route on the date, asked from
 * the day of the move on, and 96 asked two days before it (90 at the weakest
 * move). Of those with no word of them it was 47 to 84, by the day asked. Over
 * four moves of 2026, with another route that connects: 50 to 67 asked before
 * the day of the move, 77 on it, 96 a day later and 99 from then on.
 *
 * It holds for as long as numbers are priced on their flights since the last
 * move (moveToPrice), past the days numbersMoved does.
 */
export function leftSinceListed(
  reader: ScopedReader,
  flightNumber: string,
  pair: string,
  date: string | null,
  nowSec: number = unixNow()
): string | null {
  const by = date ?? departureLocalDate(pairLeg(pair).origin, nowSec);
  const last = moveToPrice(reader, nowSec);
  // The next move can give it back a route the last one took, so from its day on
  // the number is asked about as any other.
  if (last && !nextMove(reader, last.day, by, nowSec)) {
    const fresh = newPairs(reader, flightNumber, nowSec);
    const left =
      fresh.size > 0
        ? by >= last.day && !fresh.has(pair)
        : onlyBefore(reader, flightNumber, pair, by, last, nowSec);
    const flown = [...fresh].map(pairLeg);
    return left && fliesElsewhere(reader, flightNumber, pair, last.day, flown, nowSec)
      ? last.day
      : null;
  }
  const day = movedSinceListed(reader, flightNumber, pair, by, nowSec);
  return day && fliesElsewhere(reader, flightNumber, pair, day, [], nowSec) ? day : null;
}

/** Whether `day` is over where a leg leaves from. */
const dayOver = (origin: string, day: string, nowSec: number): boolean =>
  departureLocalDate(origin, nowSec - DAY_SEC) >= day;

/** Whether we have word of the number on `pair` from `day` on that names no
 * route of its own: a plane that was down for it and was taken off again, or a
 * sighting at no airport that the pair's odds and list count as its flight. */
function heardOnPair(
  reader: ScopedReader,
  flightNumber: string,
  pair: string,
  day: string,
  legs: readonly RouteFlightLeg[],
  nowSec: number
): boolean {
  if (legs.some((l) => l.withdrawn && l.dep_date >= day && pairOf(l) === pair)) return true;
  const { origin, destination } = pairLeg(pair);
  return (predictLegDraws(reader, flightNumber, origin, destination, nowSec) ?? []).some(
    (d) => departureLocalDate(origin, d.t) >= day
  );
}

/** Whether the number is known from `day` on, or on one of the `more` legs, on
 * another route than `pair`, and holds no plane for the pair. One that connects
 * with it counts once `day` is over and nothing was heard of the pair since:
 * the records often miss at which airports a daily flight was, Houston's above
 * all. A plane that turned back landed where it left, which is no route. Where
 * numbers make many stops, a route the number had before waits for that too. */
function fliesElsewhere(
  reader: ScopedReader,
  flightNumber: string,
  pair: string,
  day: string,
  more: readonly Leg[],
  nowSec: number
): boolean {
  const { origin, destination } = pairLeg(pair);
  const legs = legIndex(reader).legs.get(flightNumber) ?? [];
  const elsewhere = [...more, ...routesSince(reader, flightNumber, day, legs, nowSec)];
  const placed = elsewhere.some((r) => r.origin && r.destination && r.origin !== r.destination);
  const connects = elsewhere.some((r) => r.destination === origin || r.origin === destination);
  if (!placed) return false;
  if (RENUMBERED_AIRLINES.get(reader.scope)?.manyStops && !dayOver(origin, day, nowSec)) {
    const had = new Set(legs.filter((l) => l.dep_date < day).map(pairOf));
    if (placedPairs(elsewhere).every((p) => had.has(p))) return false;
  }
  if (
    connects &&
    (!dayOver(origin, day, nowSec) || heardOnPair(reader, flightNumber, pair, day, legs, nowSec))
  )
    return false;
  // The live schedule can hold a plane for it here that the log hasn't yet.
  return !scheduledDays(reader, flightNumber, pair).some((d) => d >= day);
}

/** The dates the live schedule has a listed plane down to fly the leg. */
function scheduledDays(reader: ScopedReader, flightNumber: string, pair: string): string[] {
  const { origin, destination } = pairLeg(pair);
  const edge = slotEdgeKey(reader, flightNumber, origin, destination);
  return scheduledRows(reader).flatMap((r) => (r.edge === edge && r.localDate ? r.localDate : []));
}

/** How far ahead a leg's weekdays say anything (fliesInstead). */
const INSTEAD_DAYS_AHEAD = 14;

/**
 * Whether the number flies another route in place of this one on the weekday of
 * `date`: UA1012 flies Newark-Atlanta, but San Francisco-Albuquerque on
 * Saturdays. True where, on the last such weekday, we saw it on another of its
 * routes, one that doesn't connect with this one and that it never flew on the
 * same day, and it flew this one neither then nor a week earlier, nor today
 * where that is such a weekday too. That it wasn't seen here proves nothing by itself, as the records miss flights: the
 * other route does. A number that switched for good looks the same for its
 * first week, so it must also have flown this route in the week before that
 * day, or the other one since it was back on this one.
 *
 * For United alone, whose flights it was counted on. Silent across its moves of
 * many numbers, for a flight the log or the live schedule holds on this route,
 * and past INSTEAD_DAYS_AHEAD. It never takes all the legs of a
 * number: the one flown instead was flown on that weekday.
 *
 * Counted against the government's files, asked on ten days of November 2025 to
 * October 2026 for the week ahead: of 8,135 legs this is true of, 44 were flown
 * on the date. From Thanksgiving to mid-January it was 2 in 100, and past two
 * weeks ahead 4 to 6.
 */
export function fliesInstead(
  reader: ScopedReader,
  flightNumber: string,
  pair: string,
  date: string,
  nowSec: number = unixNow()
): boolean {
  if (reader.scope !== "UA") return false;
  const leg = pairLeg(pair);
  const today = departureLocalDate(leg.origin, nowSec);
  if (date > addDays(today, INSTEAD_DAYS_AHEAD)) return false;
  let last = addDays(date, -7);
  while (last >= today) last = addDays(last, -7);
  const weekBefore = addDays(last, -7);
  const moved = (day: string) => last < day !== date < day;
  if (movesInForce(reader, nowSec).some((m) => moved(m.day))) return false;
  const flown = daysOnLeg(reader, flightNumber, pair, nowSec);
  if (flown.length === 0) return false;
  if ([weekBefore, last, addDays(last, 7)].some((day) => flown.includes(day))) return false;
  if (plannedDays(reader, flightNumber, pair, nowSec).includes(date)) return false;
  const flewBefore = flown.some((day) => day > weekBefore && day < last);
  const back = flown.filter((day) => day > last).sort()[0];
  return legsFlownNow(reader, flightNumber, nowSec).some((other) => {
    if (pairOfLeg(other) === pair || connects(other, leg)) return false;
    const elsewhere = daysOnLeg(reader, flightNumber, pairOfLeg(other), nowSec);
    if (!elsewhere.includes(last) || elsewhere.some((day) => flown.includes(day))) return false;
    if (flewBefore) return true;
    const later = [...elsewhere, ...plannedDays(reader, flightNumber, pairOfLeg(other), nowSec)];
    return !!back && later.some((day) => day > back);
  });
}

/** Whether the number is off a leg on `date`: it has left it by then with the
 * airline's move of many numbers, or flies another route in its place on that
 * weekday. What no answer for the date names as a leg of it. */
export const offLegOn = (
  reader: ScopedReader,
  flightNumber: string,
  pair: string,
  date: string,
  nowSec: number = unixNow()
): boolean =>
  leftSinceListed(reader, flightNumber, pair, date, nowSec) !== null ||
  fliesInstead(reader, flightNumber, pair, date, nowSec);

/** Whether one leg leaves from where the other lands. */
const connects = (a: Leg, b: Leg): boolean =>
  a.destination === b.origin || b.destination === a.origin;

/** The local days the number left on a leg by now (departuresOnLeg). */
function daysOnLeg(
  reader: ScopedReader,
  flightNumber: string,
  pair: string,
  nowSec: number
): string[] {
  const { origin, destination } = pairLeg(pair);
  const draws = predictLegDraws(reader, flightNumber, origin, destination, nowSec) ?? [];
  const left = departuresOnLeg(legIndex(reader), draws, flightNumber, pair, nowSec);
  return left.map((t) => departureLocalDate(origin, t));
}

/** The local days the number is to fly a leg, by the log, also where the plane
 * was since taken off it, or by the live schedule. */
export const plannedDays = (
  reader: ScopedReader,
  flightNumber: string,
  pair: string,
  nowSec: number
): string[] => [
  ...(legIndex(reader).legs.get(flightNumber) ?? [])
    .filter((l) => l.departure_time > nowSec && pairOf(l) === pair)
    .map((l) => l.dep_date),
  ...scheduledDays(reader, flightNumber, pair),
];

/** The routes the number is known on from `day` on: those of `legs`, flown or
 * to come, and of its placed sightings, some of which name one end alone. */
const routesSince = (
  reader: ScopedReader,
  flightNumber: string,
  day: string,
  legs: ReadonlyArray<PastLeg | RouteFlightLeg>,
  nowSec: number
): Array<Pick<AdsbFlightDraw, "origin" | "destination">> => [
  ...legs
    .filter((l) => !l.withdrawn && l.dep_date >= day)
    .map((l) => ({ origin: l.departure_airport, destination: l.arrival_airport })),
  ...placedSightings(legIndex(reader), flightNumber, nowSec).filter((d) => flewSince(d, day)),
];

/** A move whose numbers are priced on their flights since. */
interface PricedMove {
  day: string;
  /** The legs since BEFORE_MOVE_DAYS before it that have left the log's week, by number. */
  past: ReadonlyMap<string, PastLeg[]>;
}

/**
 * The move the numbers it gave to other routes are priced from (newPairs), for
 * NEW_ROUTE_DAYS. The log's week shows one for four days only (numbersMoved),
 * so this reads the legs that have left the log too: nothing more is stored for
 * it, and a restart forgets nothing.
 */
function moveToPrice(reader: ScopedReader, nowSec: number): PricedMove | null {
  if (!readsMoves(reader)) return null;
  const index = legIndex(reader);
  if (!index.renumbering) return null;
  if (index.pricedMove === undefined) {
    index.pricedMove = moveAmong(reader, index, legsLeftLog(reader, nowSec), nowSec);
  }
  return index.pricedMove;
}

/** The legs that have left the log's week, as far back as a priced move needs. */
const legsLeftLog = (reader: ScopedReader, nowSec: number): readonly PastLeg[] =>
  ownLegs(
    reader,
    reader.getPastFlightLegs(isoDateDaysAgo(NEW_ROUTE_DAYS + BEFORE_MOVE_DAYS, nowSec))
  );

function moveAmong(
  reader: ScopedReader,
  index: LegIndex,
  left: readonly PastLeg[],
  nowSec: number
): PricedMove | null {
  const logged = [...left, ...[...index.legs.values()].flat()];
  const day = lastMove(movableLegs(reader, logged), nowSec);
  const since = day && isoDateDaysAgo(BEFORE_MOVE_DAYS, Date.parse(`${day}T00:00:00Z`) / 1000);
  return since ? { day, past: legsByNumber(left.filter((l) => l.dep_date >= since)) } : null;
}

/** The number's legs from the week before the move on. */
const legsAroundMove = (
  index: LegIndex,
  { past }: PricedMove,
  flightNumber: string
): Array<PastLeg | RouteFlightLeg> => [
  ...(past.get(flightNumber) ?? []),
  ...(index.legs.get(flightNumber) ?? []),
];

/**
 * The airline's moves that the routes of a flight are read by, oldest first:
 * the last one, for as long as its numbers are priced on their flights since
 * (moveToPrice), and one that the log sees coming (nextMove).
 */
function movesInForce(reader: ScopedReader, nowSec: number): PricedMove[] {
  const last = moveToPrice(reader, nowSec);
  const coming = last
    ? nextMove(reader, last.day, "9999-12-31", nowSec)
    : numbersMoved(reader, "9999-12-31", nowSec);
  return [...(last ? [last] : []), ...(coming ? [{ day: coming, past: new Map() }] : [])];
}

/** Whether we know the number on `pair` only from before the move, for a flight
 * on `date` (null: today) that is on or after its day. */
function onlyBefore(
  reader: ScopedReader,
  flightNumber: string,
  pair: string,
  date: string | null,
  move: PricedMove,
  nowSec: number
): boolean {
  if ((date ?? departureLocalDate(pairLeg(pair).origin, nowSec)) < move.day) return false;
  const legs = legsAroundMove(legIndex(reader), move, flightNumber);
  return !routesSince(reader, flightNumber, move.day, legs, nowSec).some((r) =>
    seenOnRoute(r, pair)
  );
}

/** onlyBefore, for any move in force. movedSinceListed, which the plans and
 * lists ask, holds for the first days of a move. */
export const onlyKnownBeforeMove = (
  reader: ScopedReader,
  flightNumber: string,
  pair: string,
  date: string | null,
  nowSec: number
): boolean =>
  movesInForce(reader, nowSec).some((m) => onlyBefore(reader, flightNumber, pair, date, m, nowSec));

/**
 * The pairs a number flies on `date` (null: today), of the ones `held` for it,
 * with the airline's moves of many numbers minded (movesInForce); as they came
 * without one. The route cache holds a pair for a week after the number last
 * flew it, and takes one two days before it first does.
 * - Before the day of a move: without those it is known on only since.
 * - From that day on: the ones its odds are for, where all are new to it
 *   (newLegs); else without those it has left (as leftSinceListed says it).
 * Where none of them is left, the ones we know it on for that side of the day.
 * Then, move or none, without those it flies another in place of on that
 * weekday (fliesInstead). Where only those are held, the ones it flies then.
 */
export function pairsOnDate(
  reader: ScopedReader,
  flightNumber: string,
  held: readonly string[],
  date: string | null,
  nowSec: number = unixNow()
): string[] {
  const flown = movesInForce(reader, nowSec).reduce(
    (pairs, move) => pairsAround(reader, flightNumber, pairs, date, move, nowSec),
    [...held]
  );
  if (!date) return flown;
  const flying = (pairs: string[]) =>
    pairs.filter((pair) => !fliesInstead(reader, flightNumber, pair, date, nowSec));
  const flies = flying(flown);
  if (flies.length > 0 || flown.length === 0) return flies;
  const known = flying(legsFlownNow(reader, flightNumber, nowSec, date).map(pairOfLeg));
  return known.length > 0 ? known : flown;
}

function pairsAround(
  reader: ScopedReader,
  flightNumber: string,
  held: string[],
  date: string | null,
  move: PricedMove,
  nowSec: number
): string[] {
  const { day } = move;
  const ahead = date !== null && date < day;
  const priced = !ahead && move === moveToPrice(reader, nowSec);
  const fresh = priced ? newLegs(reader, flightNumber, [], nowSec).map(pairOfLeg) : [];
  if (fresh.length > 0) {
    const flown = held.filter((pair) => fresh.includes(pair));
    // Beside one held for the week, a route flown only on the day of the move,
    // as some are, isn't one the number still flies.
    const around = legsAroundMove(legIndex(reader), move, flightNumber);
    const lately = isoDateDaysAgo(7, nowSec);
    const known = placedPairs(routesSince(reader, flightNumber, lately, around, nowSec));
    const more = fresh.filter((pair) => !flown.includes(pair));
    return [...flown, ...(flown.length > 0 ? more.filter((pair) => known.includes(pair)) : more)];
  }
  const legs = legsAroundMove(legIndex(reader), move, flightNumber);
  const since = placedPairs(routesSince(reader, flightNumber, day, legs, nowSec));
  const had = pairsHad(reader, flightNumber, move, nowSec);
  const early = (pair: string) => (date ?? departureLocalDate(pairLeg(pair).origin, nowSec)) < day;
  const kept = held.filter((pair) =>
    early(pair)
      ? had.size === 0 || had.has(pair) || !since.includes(pair)
      : !onlyBefore(reader, flightNumber, pair, date, move, nowSec) ||
        !fliesElsewhere(reader, flightNumber, pair, day, since.map(pairLeg), nowSec)
  );
  if (kept.length > 0) return kept;
  const flies = [...(ahead || held.some(early) ? had : new Set(since))];
  return flies.length > 0 ? flies : held;
}

const NO_PAIRS: ReadonlySet<string> = new Set();

/** The pairs `draws` name both ends of. A plane that turned back landed where it
 * left, which is no route. */
const placedPairs = (
  draws: ReadonlyArray<Pick<AdsbFlightDraw, "origin" | "destination">>
): string[] =>
  draws
    .filter((d) => d.origin && d.destination && d.origin !== d.destination)
    .map((d) => `${d.origin}-${d.destination}`);

/** The pairs a number had in the weeks before the move: logged, sighted at both
 * ends, or held by the route cache. */
function pairsHad(
  reader: ScopedReader,
  flightNumber: string,
  move: PricedMove,
  nowSec: number
): ReadonlySet<string> {
  const index = legIndex(reader);
  const { day } = move;
  const lately = Date.parse(`${day}T00:00:00Z`) / 1000 - CACHE_RECURRING_FRESH_SEC;
  const before = placedSightings(index, flightNumber, nowSec).filter(
    (d) => d.first_seen >= lately && !flewSince(d, day)
  );
  const flown = new Set([
    ...legsAroundMove(index, move, flightNumber)
      .filter((l) => !l.withdrawn && l.dep_date < day)
      .map(pairOf),
    ...placedPairs(before),
  ]);
  // A pair flown in an older timetable, left and given back by the move reads
  // in the cache like one never left: its first stamp is old, and the last one
  // is overwritten once the number flies it again. So where we know what the
  // number flew just before the move, such a pair was one of them only if a
  // sighting from then fits it and none of those.
  const held = (index.heldBefore?.(flightNumber, day) ?? []).filter(
    ({ pair, restamped }) =>
      !restamped ||
      flown.size === 0 ||
      before.some((d) => seenOnRoute(d, pair) && ![...flown].some((other) => seenOnRoute(d, other)))
  );
  return new Set([...flown, ...held.map((h) => h.pair)]);
}

/** pairsHad, for a flight on a `date` before the airline's last move of many
 * numbers (moveToPrice). Null for any other flight, and for a number we know no
 * earlier route of. Until a move has begun, the odds are still the old routes'. */
function pairsBeforeMove(
  reader: ScopedReader,
  flightNumber: string,
  date: string | null | undefined,
  nowSec: number
): ReadonlySet<string> | null {
  const move = date ? moveToPrice(reader, nowSec) : null;
  if (!move || !date || date >= move.day) return null;
  const had = pairsHad(reader, flightNumber, move, nowSec);
  return had.size > 0 ? had : null;
}

const pairOfLeg = (l: Leg) => `${l.origin}-${l.destination}`;

const planeOnLeg = (
  l: Pick<RouteFlightLeg, "tail_number" | "departure_airport" | "departure_time">
) => `${l.tail_number}|${l.departure_airport}|${l.departure_time}`;

/** The number's logged departures from the move's day on, flown or to come: one per
 * pair and local date, the plane seen on it last, without those whose plane
 * was taken off since. */
function legsSinceMove(
  reader: ScopedReader,
  flightNumber: string,
  move: PricedMove,
  nowSec: number
): Array<PastLeg | RouteFlightLeg> {
  const index = legIndex(reader);
  index.swappedOff ??= new Set(reader.getSupersededFutureLegs(nowSec).map(planeOnLeg));
  const { swappedOff } = index;
  const standing = legsAroundMove(index, move, flightNumber).filter(
    (l) => l.dep_date >= move.day && !swappedOff.has(planeOnLeg(l))
  );
  return legSchedule(standing).perDay.filter((l) => !l.withdrawn);
}

/**
 * The pairs new to a number since the airline's move of many of them: flown
 * since, planned, or sighted at both ends, and none it had in the weeks
 * before. Empty for a number we know no earlier route of, for one that still
 * flies, or is down to fly, a route it had, and once the move is
 * NEW_ROUTE_DAYS past.
 */
function newPairs(reader: ScopedReader, flightNumber: string, nowSec: number): ReadonlySet<string> {
  const move = moveToPrice(reader, nowSec);
  if (!move) return NO_PAIRS;
  const index = legIndex(reader);
  if (!index.newPairs) return NO_PAIRS;
  const { day } = move;
  const known = index.newPairs.get(flightNumber);
  if (known) return known;
  const logged = legsSinceMove(reader, flightNumber, move, nowSec);
  const since = placedSightings(index, flightNumber, nowSec).filter((d) => flewSince(d, day));
  const had = pairsHad(reader, flightNumber, move, nowSec);
  const flies = [...new Set([...logged.map(pairOf), ...placedPairs(since)])];
  const fresh = flies.filter(
    (pair) => !had.has(pair) && departureLocalDate(pair.split("-")[0], nowSec) >= day
  );
  const kept =
    flies.some((pair) => had.has(pair)) ||
    since.some(
      (d) =>
        [...had].some((pair) => seenOnRoute(d, pair)) && !fresh.some((pair) => seenOnRoute(d, pair))
    );
  const pairs = had.size === 0 || kept ? NO_PAIRS : new Set(fresh);
  index.newPairs.set(flightNumber, pairs);
  return pairs;
}

/**
 * What the odds of a route new to its number rest on (newPairs): its flights
 * since the move on any of `pairs`, oldest first, one per departure. Those
 * that have left, logged or sighted; and those still to leave with a plane
 * down to fly them, `planned`, which tell the most in the first days: the
 * plane of tomorrow's flight is likelier of next week's type than any plane
 * of the old route. A sighting has no clock to match, as in legSightings: it
 * counts where its airports leave no other new pair. Null for pairs that
 * aren't all new.
 */
function drawsSinceMove(
  reader: ScopedReader,
  flightNumber: string,
  pairs: readonly string[],
  nowSec: number
): LegDraw[] | null {
  const index = legIndex(reader);
  const fleet = legFleet(reader);
  const fresh = newPairs(reader, flightNumber, nowSec);
  const move = moveToPrice(reader, nowSec);
  if (!move || pairs.length === 0 || !pairs.every((pair) => fresh.has(pair))) return null;
  const { day } = move;
  const draws: LegDraw[] = legsSinceMove(reader, flightNumber, move, nowSec)
    .filter((l) => pairs.includes(pairOf(l)))
    .map((l) => ({
      ...loggedDraw(fleet, l),
      ...(l.departure_time > nowSec ? { planned: true as const } : {}),
    }));
  const band = fleet.band(flightNumber);
  for (const d of index.adsb.get(flightNumber) ?? []) {
    const tail = fleet.tails.get(d.tail_number);
    if (!tail || (band && tail.fleet && tail.fleet !== band)) continue;
    if (d.first_seen > nowSec || !flewSince(d, day)) continue;
    const fits = [...fresh].filter((pair) => seenOnRoute(d, pair));
    if (fits.length === 0 || !fits.every((pair) => pairs.includes(pair))) continue;
    const seen: LegDraw = {
      t: d.first_seen,
      tail: d.tail_number,
      equipped: tail.equipped,
      family: tail.family,
      type: tail.type,
      source: "adsb",
    };
    const same = draws.find(
      (x) => x.tail === seen.tail && Math.abs(x.t - seen.t) < LEG_DUPLICATE_SEC
    );
    // The plane seen flying beats the one logged for that departure, as in legDrawsAndSightings.
    const logged = draws.findIndex(
      (x) => x.source === "log" && !x.planned && Math.abs(x.t - seen.t) <= ADSB_LEG_MATCH_SEC
    );
    if (same) same.assigned = undefined;
    else if (logged !== -1) draws[logged] = seen;
    else draws.push(seen);
  }
  return draws.length > 0 ? oncePerDeparture(draws.sort((a, b) => a.t - b.t)) : null;
}

/** The airline's next move, for a number priced since the last one, `last`, and
 * a flight on `date`: null while the log shows none begun by then. Once a move
 * begins it is the last one itself (lastMove), so a later day that has come is
 * the second day of that one, not a move of its own. */
function nextMove(reader: ScopedReader, last: string, date: string, nowSec: number): string | null {
  const day = numbersMoved(reader, date, nowSec);
  return day && day > last && day > isoDateDaysAgo(0, nowSec) ? day : null;
}

/** Whether `pred` rests on the number's flights since a move, and still does
 * by `date`: with the next move, their route is one it may have left. */
export function pricedSinceMove(
  reader: ScopedReader,
  pred: Pick<Prediction, "new_route_since">,
  date: string,
  nowSec: number
): boolean {
  const last = pred.new_route_since;
  return !!last && !nextMove(reader, last, date, nowSec);
}

/** `pred` for a flight `daysOut` days ahead, leaned to its band's average
 * where the number may have moved to another route by then (renumberedSince). */
function leanedAfterMove(
  reader: ScopedReader,
  pred: Prediction,
  daysOut: number,
  nowSec: number
): Prediction {
  if (daysToProject(daysOut) === 0 || pred.n_observations === 0) return pred;
  const date = isoDateDaysAgo(-daysOut, nowSec);
  if (pricedSinceMove(reader, pred, date, nowSec)) return pred;
  const moved = renumberedSince(reader, pred.flight_number, date, nowSec);
  if (!moved) return pred;
  const band = legFleet(reader).band(pred.flight_number);
  const average = band && recentShare(reader, band, nowSec);
  if (!band || average === null) return pred;
  const weight = leanWeight(moved.since, average > pred.probability);
  if (weight === 0) return pred;
  return { ...pred, probability: pred.probability + weight * (average - pred.probability) };
}

/**
 * The number's newest departure on a pair the log's week holds none of, from
 * the days before it, where the route cache still saw it fly the pair this
 * week. The log follows Starlink planes, so a daily flight on others is in it
 * only for days somebody looked it up. The last such day leaves at midnight
 * UTC, and its odds went with it, every sighting they rest on still held: on
 * 31 Dec 2026 SFO-EWR UA1149 fell from 20% to "Not enough history" on its
 * route page. The sightings need only the leg's hour and length, which that
 * departure gives. legSightings asks as much of them as of a pair logged on
 * one day, a recent one included.
 */
function pastLeg(
  index: LegIndex,
  flightNumber: string,
  pair: string,
  nowSec: number
): RouteFlightLeg | null {
  const logged = index.legs.get(flightNumber) ?? [];
  if (logged.some((l) => l.departure_time <= nowSec && pairOf(l) === pair)) return null;
  return index.past?.(flightNumber, pair) ?? null;
}

/** The number's schedule for asks about one pair: the log's week, and pastLeg. */
function scheduleFor(
  index: LegIndex,
  flightNumber: string,
  pair: string,
  nowSec: number
): LegSchedule {
  const past = pastLeg(index, flightNumber, pair, nowSec);
  return legSchedule([...(index.legs.get(flightNumber) ?? []), ...(past ? [past] : [])]);
}

/** The swap pools a United mainline leg is priced against, from the same
 * build's ADS-B departures; read again past an hour from the last read. */
function legPools(reader: ScopedReader, nowSec: number): SwapPools {
  const index = legIndex(reader);
  if (index.pools && Math.abs(index.pools.at - nowSec) < 3600) return index.pools.pools;
  const fleet = legFleet(reader);
  const pools = adsbPools([...index.adsb.values()].flat(), (t) => fleet.tails.get(t), nowSec);
  index.pools = { at: nowSec, pools };
  return pools;
}

const legFleetMemo = perOwner<ScopedReader, ReturnType<typeof memo<LegFleet>>>(() =>
  memo<LegFleet>({ ttlSec: 3600, maxEntries: 1 })
);

function legFleet(reader: ScopedReader): LegFleet {
  return legFleetMemo(reader)("fleet", () => buildLegFleet(reader));
}

function buildLegFleet(reader: ScopedReader): LegFleet {
  const equipped = new Set(reader.getStarlinkPlanes().map((p) => p.TailNumber));
  const cfg = reader.scope === "ALL" ? undefined : AIRLINES[reader.scope];
  // Only an airline that splits its numbers into mainline and Express bands
  // can say a plane is on the wrong one.
  const split =
    !!cfg?.classifyFleet &&
    ["mainline", "express"].every((k) => cfg.subfleets.some((sf) => sf.key === k));
  const tails = new Map<string, LegTail>();
  const agg = new Map<string, { s: number; n: number }>();
  for (const r of reader.getOddsRoster()) {
    const family = normalizeAircraftType(r.aircraft_type);
    const on = equipped.has(r.tail_number);
    const fleet = split ? legClass(cfg?.classifyFleet?.(r.aircraft_type)) : null;
    tails.set(r.tail_number, { family, type: r.aircraft_type, equipped: on, fleet });
    const a = agg.get(family) ?? { s: 0, n: 0 };
    a.s += on ? 1 : 0;
    a.n += 1;
    agg.set(family, a);
  }
  const familyShare = new Map([...agg].map(([f, a]) => [f, a.s / a.n] as const));
  const band = (fn: string): LegClass =>
    split ? legClass(cfg?.subfleets.find((sf) => sf.match(fn))?.key) : null;
  return { tails, familyShare, band };
}

const secOfDay = (t: number) => ((t % 86400) + 86400) % 86400;
const clockDistance = (a: number, b: number) => {
  const d = Math.abs(a - b);
  return Math.min(d, 86400 - d);
};

/**
 * Starlink odds for one leg of a flight number. The number's history mixes
 * its legs (UA1922 flies a 757 SFO-ORD and an A321neo ORD-IAD), so this keeps
 * only draws on the asked pair: logged departures there, plus ADS-B sightings
 * whose time of day matches that leg's schedule and no other leg's. With
 * enough draws the leg's own rate, weighted toward recent ones and smoothed
 * toward its types' share (leg-estimate.ts); with fewer, the share itself.
 * Null when neither the log's week nor pastLeg has a departure on it.
 */
export function predictLeg(
  reader: ScopedReader,
  flightNumber: string,
  origin: string,
  destination: string,
  nowSec = Math.floor(Date.now() / 1000)
): LegPrediction | null {
  if (reader.scope === "ALL") return null;
  const index = legIndex(reader);
  const key = `${flightNumber}|${origin}|${destination}`;
  const cached = index.answers.get(key);
  if (cached !== undefined) return cached;
  const answer = computeLeg(reader, flightNumber, origin, destination, nowSec);
  index.answers.set(key, answer);
  return answer;
}

type PairOf = { departure_airport: string; arrival_airport: string };
const pairOf = (l: PairOf) => `${l.departure_airport}-${l.arrival_airport}`;

const pairLeg = (pair: string): Leg => {
  const [origin, destination] = pair.split("-");
  return { origin, destination };
};

/** An ADS-B departure matched to one leg. `exact`: final, the only leg its
 * clock and airborne time fit, so it may stand in for that departure's log row. */
type LegSighting = LegDraw & { exact: boolean };

interface LegSchedule<L extends PastLeg = RouteFlightLeg> {
  /** Each pair's scheduled time of day: its newest logged departure. */
  clock: Map<string, number>;
  /** Each pair's median logged block time, when the log has arrivals. */
  block: Map<string, number>;
  /** One logged departure per pair and local day, the tail seen last. */
  perDay: L[];
}

function legSchedule<L extends PastLeg>(legs: readonly L[]): LegSchedule<L> {
  const latest = new Map<string, L>();
  for (const l of legs) {
    const k = `${pairOf(l)}|${l.dep_date}`;
    const prev = latest.get(k);
    if (!prev || outranks(l, prev)) latest.set(k, l);
  }
  const perDay = [...latest.values()].sort((a, b) => a.departure_time - b.departure_time);
  const clock = new Map<string, number>();
  const blocks = new Map<string, number[]>();
  for (const l of perDay) {
    clock.set(pairOf(l), secOfDay(l.departure_time));
    if (l.arrival_time !== null && l.arrival_time > l.departure_time) {
      const list = blocks.get(pairOf(l)) ?? [];
      list.push(l.arrival_time - l.departure_time);
      blocks.set(pairOf(l), list);
    }
  }
  const block = new Map(
    [...blocks].map(([k, v]) => [k, v.sort((a, b) => a - b)[Math.floor(v.length / 2)]] as const)
  );
  return { clock, block, perDay };
}

/**
 * ADS-B departures of the number that fit this leg, oldest first, one per
 * departure. A sighting fits a pair when it left within ADSB_LEG_MATCH_SEC of
 * that pair's clock, flew a plane of the number's band (a 777 seen as UA3907
 * is a charter or a positioning flight, not the Express leg logged at that
 * hour), was on the ground at the pair's airports where the sweep saw it
 * there, and, once landed, stayed airborne about as long as the pair takes:
 * UA2278's 55-minute SAN-SFO hop at SFO-ORD's hour is not SFO-ORD, nor is a
 * 90-minute flight at the hour of SRQ-TPA's half hour. The nearest clock
 * wins; a tie goes to the pair logged on more days, else to none (a diversion
 * leaves at its regular leg's hour). A sighting from before the route cache
 * held the pair for the number, while it held a route the number has since
 * left, flew that route (oldRouteTest).
 *
 * A pair logged on one day may be a one-off: a diversion, a charter, or the
 * one odd day of a number whose everyday leg the week's log never caught, which
 * the clock alone would credit with every sighting at that hour. Its sightings
 * count only once one on another day was seen on the ground at an end of the
 * pair that fits it alone, and no more of them at that hour were seen at
 * airports no logged leg of the number flies, nor landing elsewhere than
 * landing there. Leaving the origin is enough: the feed rarely sees fields
 * like Puerto Vallarta on the ground, so Denver's daily flight there is seen
 * leaving Denver and never landing. But a plane seen leaving Chicago at the
 * hour of the number's daily San Francisco flight can't say that the day it
 * went to Oakland was more than a diversion.
 *
 * Where no sighting at that hour was seen on the ground at all, placement
 * can't speak: the feed loses planes a few hundred feet above Houston, so
 * Houston-Palmerola and -Bogotá are never seen at either end. There the route
 * cache confirms instead, when it has held the pair for the number a week or
 * more apart, lately, and neither it nor the log knows another leg of the
 * number out of that airport: a one-off sits in a plane's schedule for about
 * two days. Either way one sighting, on another day, must be recent: a
 * number's old route keeps its sightings, and its cache rows, long after a
 * schedule change moved it, and one flight back on it refreshes both.
 *
 * A through flight's draw runs on over its next leg under the same number. A
 * leg the log holds leaving the destination while the plane was still seen
 * excuses its length; with none logged there, a leg the route cache knows
 * (UA1954 Reno-San Francisco, then Pittsburgh, until late November; Columbus
 * since, on another plane) does for a draw no logged leg's length fits, if it is
 * long enough for both legs and a turn, and no longer than the hop, the
 * draws' merge gap and that leg together: a 90-minute flight at SRQ-TPA's
 * hour is not SRQ-TPA and a leg out of Tampa.
 */
function legSightings(
  index: LegIndex,
  fleet: LegFleet,
  schedule: LegSchedule,
  flightNumber: string,
  target: string,
  nowSec: number,
  tally?: SightingTally,
  onOneDay?: (pair: OneDayPair) => void
): LegSighting[] {
  const targetClock = schedule.clock.get(target);
  if (targetClock === undefined) return [];
  const since = nowSec - ADSB_DRAW_WINDOW_DAYS * 86400;
  const raw = (index.adsb.get(flightNumber) ?? [])
    .filter((d) => d.first_seen >= since && d.first_seen <= nowSec)
    .sort((a, b) => a.first_seen - b.first_seen || a.tail_number.localeCompare(b.tail_number));
  const departed = schedule.perDay.filter((l) => l.departure_time <= nowSec);
  const days = new Map<string, number>();
  for (const l of departed) days.set(pairOf(l), (days.get(pairOf(l)) ?? 0) + 1);
  const loggedHere = departed.filter((l) => pairOf(l) === target).map((l) => l.departure_time);
  const [origin, destination] = target.split("-");
  // A through flight's draw runs on over its next leg under the same number:
  // one leaving the leg's destination while the plane was still being seen.
  const leaving = new Map<string, number[]>();
  for (const [p, clock] of schedule.clock) {
    const from = p.split("-")[0];
    leaving.set(from, [...(leaving.get(from) ?? []), clock]);
  }
  const band = fleet.band(flightNumber);
  const oldRoute =
    index.oldRoute?.(
      flightNumber,
      target,
      nowSec,
      raw
        .filter((d) => clockDistance(secOfDay(d.first_seen), targetClock) <= ADSB_LEG_MATCH_SEC)
        .map((d) => d.first_seen)
    ) ?? null;
  const dropped = { old_route: 0, wrong_class: 0, wrong_length: 0, wrong_airport: 0, tie: 0 };
  const count = (k: keyof SightingTally, n = 1) => {
    if (tally) tally[k] += n;
    if (k in dropped) dropped[k as keyof typeof dropped] += n;
  };
  const out: LegSighting[] = [];
  let seenHere = 0;
  let seenElsewhere = 0;
  let landedHere = 0;
  let landedElsewhere = 0;
  // Sightings that could be the leg, on another day, seen on the ground anywhere.
  let placed = 0;
  // Sightings the pair takes, on another day, within ONE_DAY_RECENT_SEC.
  let recent = 0;
  for (const d of raw) {
    const tail = fleet.tails.get(d.tail_number);
    if (!tail) continue;
    const sod = secOfDay(d.first_seen);
    if (clockDistance(sod, targetClock) > ADSB_LEG_MATCH_SEC) continue;
    const landed = nowSec - d.last_seen >= ADSB_LANDED_SEC;
    const airborne = d.last_seen - d.first_seen;
    if (
      oldRoute?.({
        t: d.first_seen,
        origin: d.origin ?? null,
        destination: d.destination ?? null,
        airborne: landed ? airborne : null,
      })
    ) {
      count("old_route");
      continue;
    }
    if (band && tail.fleet && tail.fleet !== band) {
      count("wrong_class");
      continue;
    }
    const firstLeg = (d.landed_at ?? d.last_seen) - d.first_seen;
    const timedBy = (cached: boolean) =>
      [...schedule.clock].filter(([pair, clock]) => {
        if (clockDistance(sod, clock) > ADSB_LEG_MATCH_SEC) return false;
        const block = schedule.block.get(pair);
        if (!landed || block === undefined) return true;
        if (airborne < minAirborne(block)) return false;
        if (firstLeg <= maxAirborne(block)) return true;
        if (d.landed_at) return false;
        const to = pair.split("-")[1];
        const logged = leaving.get(to);
        if (logged) return logged.some((clock) => (clock - sod + 86400) % 86400 <= airborne);
        return (
          cached &&
          (index.onward?.(flightNumber).get(to) ?? []).some(
            (sec) =>
              airborne >= ADSB_MIN_AIRBORNE_SHARE * (block + sec) + THROUGH_TURN_MIN_SEC &&
              airborne <= maxAirborne(block) + ADSB_DRAW_MERGE_GAP_SEC + maxAirborne(sec)
          )
        );
      });
    // The cache knows no clock, so it speaks only for a draw no logged leg fits.
    let timed = timedBy(false);
    if (timed.length === 0) timed = timedBy(true);
    if (!timed.some(([p]) => p === target)) {
      count("wrong_length");
      continue;
    }
    const ownDay = loggedHere.some((t) => Math.abs(t - d.first_seen) < LEG_DUPLICATE_SEC);
    if (!ownDay && (d.origin || d.destination)) placed++;
    const onItsAirports = ([pair]: [string, number]) => {
      const [o, dest] = pair.split("-");
      return (!d.origin || d.origin === o) && (!d.destination || d.destination === dest);
    };
    const fits = timed.filter(onItsAirports);
    if (!fits.some(([p]) => p === target)) {
      count("wrong_airport");
      // On the ground at an airport no logged leg of the number at that hour
      // flies from or to: the number's everyday leg the log never caught.
      if (fits.length === 0) {
        seenElsewhere++;
        if (d.destination && d.destination !== destination) landedElsewhere++;
      }
      continue;
    }
    const nearest = Math.min(...fits.map(([, clock]) => clockDistance(sod, clock)));
    const tied = fits.filter(([, clock]) => clockDistance(sod, clock) === nearest);
    const most = Math.max(...tied.map(([p]) => days.get(p) ?? 0));
    const top = tied.filter(([p]) => (days.get(p) ?? 0) === most);
    if (top.length !== 1) {
      if (top.some(([p]) => p === target)) count("tie");
      continue;
    }
    if (top[0][0] !== target) continue;
    if (out.some((x) => Math.abs(x.t - d.first_seen) < LEG_DUPLICATE_SEC)) continue;
    // Alone by clock and airports, not length: a through flight whose next leg
    // nothing knows runs too long for its first, which can't hand its sightings
    // to a diversion beside it.
    const alone =
      [...schedule.clock].filter(
        (entry) => clockDistance(sod, entry[1]) <= ADSB_LEG_MATCH_SEC && onItsAirports(entry)
      ).length === 1;
    if (alone && !ownDay) {
      if (d.origin || d.destination) seenHere++;
      if (d.destination) landedHere++;
    }
    if (!ownDay && d.first_seen >= nowSec - ONE_DAY_RECENT_SEC) recent++;
    out.push({
      t: d.first_seen,
      tail: d.tail_number,
      family: tail.family,
      type: tail.type,
      equipped: tail.equipped,
      source: "adsb",
      exact: landed && fits.length === 1 && schedule.block.has(target),
    });
  }
  if ((days.get(target) ?? 0) < 2) {
    // The route cache's own check sees only cached legs; a leg of the number
    // out of the same airport that only the log holds can be the one the
    // sightings flew. A sighting fits any leg within ADSB_LEG_MATCH_SEC, so a
    // leg up to twice that off shares some (its late departures go to the
    // nearer clock). One five hours off can't.
    const twinOut = [...schedule.clock].some(
      ([p, clock]) =>
        p !== target &&
        p.startsWith(`${origin}-`) &&
        clockDistance(clock, targetClock) <= 2 * ADSB_LEG_MATCH_SEC
    );
    const confirmed =
      recent > 0 &&
      (seenHere > 0
        ? seenHere >= seenElsewhere && landedHere >= landedElsewhere
        : placed === 0 && !twinOut && (index.recurs?.(flightNumber, target, nowSec) ?? false));
    onOneDay?.({
      flight_number: flightNumber,
      pair: target,
      sightings: out.length,
      by: confirmed ? (seenHere > 0 ? "placement" : "cache") : null,
      seen_here: seenHere,
      seen_elsewhere: seenElsewhere,
      landed_here: landedHere,
      landed_elsewhere: landedElsewhere,
      placed,
      recent,
      ...dropped,
    });
    if (!confirmed) {
      count("one_day_unconfirmed", out.length);
      return [];
    }
  }
  count("credited", out.length);
  return out;
}

/** What the gate made of one pair logged on one day (legSightings): its
 * sightings at that hour and the counts that decided. */
export interface OneDayPair {
  flight_number: string;
  pair: string;
  /** Sightings the pair would take, credited or not. */
  sightings: number;
  /** What confirmed it, or null: it read "seen once". */
  by: "placement" | "cache" | null;
  seen_here: number;
  seen_elsewhere: number;
  landed_here: number;
  landed_elsewhere: number;
  placed: number;
  /** Of `sightings`, those on another day within ONE_DAY_RECENT_SEC. */
  recent: number;
  old_route: number;
  wrong_class: number;
  wrong_length: number;
  wrong_airport: number;
  tie: number;
}

/**
 * Every logged leg's sightings by what became of them (legSightings), summed:
 * a daily gauge, so the matching shows its work without the production
 * database. A sighting at the hour of two legs counts once for each. With
 * `oneDay`, each pair logged on one day and what its gate made of it.
 */
export function sightingTally(
  reader: ScopedReader,
  nowSec = Math.floor(Date.now() / 1000),
  oneDay?: OneDayPair[]
): SightingTally {
  const steps = sightingTallySteps(reader, nowSec, oneDay);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** Flight numbers tallied between two yields of sightingTallySteps. */
const TALLIED_PER_STEP = 250;

/** sightingTally in steps, for a caller that pauses between them. */
export function* sightingTallySteps(
  reader: ScopedReader,
  nowSec = Math.floor(Date.now() / 1000),
  oneDay?: OneDayPair[]
): Generator<void, SightingTally> {
  const tally: SightingTally = {
    credited: 0,
    old_route: 0,
    wrong_class: 0,
    wrong_length: 0,
    wrong_airport: 0,
    tie: 0,
    one_day_unconfirmed: 0,
  };
  if (reader.scope === "ALL") return tally;
  yield;
  const index = legIndex(reader);
  yield;
  const fleet = legFleet(reader);
  let tallied = 0;
  for (const [fn, legs] of index.legs) {
    if (!index.adsb.has(fn)) continue;
    if (tallied++ % TALLIED_PER_STEP === 0) yield;
    const schedule = legSchedule(legs);
    const pairs = new Set(
      schedule.perDay.filter((l) => l.departure_time <= nowSec).map((l) => pairOf(l))
    );
    for (const pair of pairs)
      legSightings(index, fleet, schedule, fn, pair, nowSec, tally, (p) => oneDay?.push(p));
  }
  return tally;
}

/** What became of the number's sightings at a leg's hour, one count each;
 * one nearer another leg's hour counts for none. */
export interface SightingTally {
  credited: number;
  /** Flown, by the route cache, on a route the number has since left, before
   * it held this pair (oldRouteTest). */
  old_route: number;
  /** A mainline plane on an Express number, or the reverse. */
  wrong_class: number;
  /** Too short or too long in the air for the leg. */
  wrong_length: number;
  /** Seen on the ground at another airport than the leg's. */
  wrong_airport: number;
  /** Equally near the clocks of two legs logged on as many days. */
  tie: number;
  /** On a leg logged on one day, none of them seen on the ground at either end
   * on another day, or more of them at that hour seen at other airports. */
  one_day_unconfirmed: number;
}

/** A logged departure as a draw. */
function loggedDraw(fleet: LegFleet, l: PastLeg | RouteFlightLeg): LegDraw {
  const known = fleet.tails.get(l.tail_number);
  const { equipped = !!known?.equipped, aircraft_type = null }: Partial<RouteFlightLeg> = l;
  return {
    t: l.departure_time,
    tail: l.tail_number,
    equipped,
    family: known?.family ?? normalizeAircraftType(aircraft_type),
    type: known?.type ?? aircraft_type ?? "",
    source: "log",
    ...(seenNearDeparture({ ...l, withdrawn_at: null }) ? {} : { assigned: true as const }),
  };
}

/**
 * One leg's draws: its logged departures and the ADS-B departures that fit it
 * (legSightings). Null when the leg wasn't logged as departed in the log's
 * week, nor before it (pastLeg) with enough sightings for a history.
 */
function computeLegDraws(
  index: LegIndex,
  fleet: LegFleet,
  flightNumber: string,
  origin: string,
  destination: string,
  nowSec: number
): LegDraw[] | null {
  return (
    legDrawsAndSightings(index, fleet, flightNumber, origin, destination, nowSec)?.draws ?? null
  );
}

function legDrawsAndSightings(
  index: LegIndex,
  fleet: LegFleet,
  flightNumber: string,
  origin: string,
  destination: string,
  nowSec: number
): { draws: LegDraw[]; sightings: LegSighting[] } | null {
  const target = `${origin}-${destination}`;
  const schedule = scheduleFor(index, flightNumber, target, nowSec);
  // Departed legs only: a coming assignment is the answer, not history.
  const onLeg = schedule.perDay.filter((l) => pairOf(l) === target && l.departure_time <= nowSec);
  if (onLeg.length === 0) return null;

  // A plane taken off the leg flew no draw of it, though the leg still stands.
  const draws: LegDraw[] = onLeg.filter((l) => !l.withdrawn).map((l) => loggedDraw(fleet, l));

  const sightings = legSightings(index, fleet, schedule, flightNumber, target, nowSec);
  for (const s of sightings) {
    const near = draws.findIndex((x) => Math.abs(x.t - s.t) < LEG_DUPLICATE_SEC);
    const { exact, ...seen } = s;
    if (near === -1) draws.push(seen);
    else if (draws[near].tail === s.tail) draws[near].assigned = undefined;
    // The plane seen flying beats the one logged for that same departure (the
    // log can keep a pre-swap tail), but only on an unambiguous match.
    else if (
      exact &&
      draws[near].source === "log" &&
      draws[near].tail !== s.tail &&
      Math.abs(draws[near].t - s.t) <= ADSB_LEG_MATCH_SEC
    ) {
      draws[near] = seen;
    }
  }
  // One plane from before the log's week says little of the next.
  if (draws.length < LEG_MIN_DRAWS && pastLeg(index, flightNumber, target, nowSec)) return null;
  return { draws: draws.sort((a, b) => a.t - b.t), sightings };
}

/**
 * The draws predictLeg priced this leg from, oldest first, from the same
 * build; null when the leg was never logged. The board's history reads these
 * so the chart and the number can't disagree.
 */
export function predictLegDraws(
  reader: ScopedReader,
  flightNumber: string,
  origin: string,
  destination: string,
  nowSec = Math.floor(Date.now() / 1000)
): LegDraw[] | null {
  if (reader.scope === "ALL") return null;
  const index = legIndex(reader);
  const key = `${flightNumber}|${origin}|${destination}`;
  const cached = index.draws.get(key);
  if (cached !== undefined) return cached;
  const draws = computeLegDraws(index, legFleet(reader), flightNumber, origin, destination, nowSec);
  index.draws.set(key, draws);
  return draws;
}

/** Was the sweep working around `t`, against the same hours a week before? It
 * wasn't if it saw nothing, though the week before may be as empty. */
function sweepUp(index: LegIndex, t: number): boolean {
  if (!index.hourly) {
    index.hourly = new Map();
    for (const draws of index.adsb.values())
      for (const d of draws) {
        const h = Math.floor(d.first_seen / 3600);
        index.hourly.set(h, (index.hourly.get(h) ?? 0) + 1);
      }
  }
  const around = (sec: number) => {
    const h = Math.floor(sec / 3600);
    let n = 0;
    for (let i = -SWEEP_SPAN_HOURS; i <= SWEEP_SPAN_HOURS; i++) n += index.hourly?.get(h + i) ?? 0;
    return n;
  };
  const n = around(t);
  return n > 0 && n >= SWEEP_UP_SHARE * around(t - WEEK_SEC);
}

/**
 * Has the number been seen, at a time `when` passes, on a flight that may be
 * this leg at another hour? A sighting is matched to a leg by its clock, so a
 * leg moved by three hours reads as gone. Any sighting speaks for the leg unless its
 * airports or its length rule that out, or another logged leg explains it. So
 * does a draw that landed at the leg's origin and flew on: the leg is now the
 * second half of a through flight.
 */
function maybeRetimed(
  index: LegIndex,
  flightNumber: string,
  target: string,
  when: (t: number) => boolean,
  nowSec: number
): boolean {
  const schedule = scheduleFor(index, flightNumber, target, nowSec);
  const block = schedule.block.get(target);
  const [origin] = target.split("-");
  const onItsAirports = (d: AdsbFlightDraw, pair: string) => {
    const [from, to] = pair.split("-");
    return (!d.origin || d.origin === from) && (!d.destination || d.destination === to);
  };
  return (index.adsb.get(flightNumber) ?? []).some((d) => {
    if (d.first_seen > nowSec || !when(d.first_seen)) return false;
    if (d.landed_at && d.destination === origin)
      return d.last_seen - d.landed_at >= THROUGH_TURN_MIN_SEC;
    if (!onItsAirports(d, target)) return false;
    if (block !== undefined && nowSec - d.last_seen >= ADSB_LANDED_SEC) {
      if (d.last_seen - d.first_seen < minAirborne(block)) return false;
      if ((d.landed_at ?? d.last_seen) - d.first_seen > maxAirborne(block)) return false;
    }
    const sod = secOfDay(d.first_seen);
    return ![...schedule.clock].some(
      ([pair, clock]) =>
        pair !== target && clockDistance(sod, clock) <= ADSB_LEG_MATCH_SEC && onItsAirports(d, pair)
    );
  });
}

/** When the number left on a leg: its draws, and later departures whose plane
 * was taken off, which are no draws, and still ones we held. */
const departuresOnLeg = (
  index: LegIndex,
  draws: readonly LegDraw[],
  flightNumber: string,
  pair: string,
  nowSec: number
): number[] => [
  ...draws.map((d) => d.t),
  ...(index.legs.get(flightNumber) ?? [])
    .filter((l) => l.withdrawn && l.departure_time <= nowSec && pairOf(l) === pair)
    .map((l) => l.departure_time),
];

/** When a number that has left a leg by `date` with the airline's move of many
 * of them (leftSinceListed) last flew it before the day of the move, and that
 * day. legStoppedAt can't tell before a week of misses. */
export function legLeftAt(
  reader: ScopedReader,
  flightNumber: string,
  origin: string,
  destination: string,
  date: string | null,
  nowSec: number
): { last: number; day: string } | null {
  const pair = `${origin}-${destination}`;
  const day = leftSinceListed(reader, flightNumber, pair, date, nowSec);
  if (!day) return null;
  const index = legIndex(reader);
  const draws = predictLegDraws(reader, flightNumber, origin, destination, nowSec) ?? [];
  const seen = placedSightings(index, flightNumber, nowSec).filter((d) => seenOnRoute(d, pair));
  const flown = [
    ...departuresOnLeg(index, draws, flightNumber, pair, nowSec),
    ...seen.map((d) => d.first_seen),
  ].filter((t) => departureLocalDate(origin, t) < day);
  return flown.length > 0 ? { last: Math.max(...flown), day } : null;
}

/**
 * When a number that no longer flies a leg last flew it, or null while it goes
 * on. The log keeps a leg for a week after its last departure, so for days
 * after a change of timetable a board lists numbers that have gone.
 *
 * A number is gone once it has missed four departures that the ADS-B sweep
 * saw it make in the week to its last one, each at the same hour a week later.
 * Weekday by weekday, so a Saturday flight, or one that flies Monday to
 * Wednesday, is never late on the days it doesn't fly, which a plain count of
 * days since would get wrong. Only the sweep's own sightings set what to
 * expect: it covers every plane, where the log follows the Starlink ones, so a
 * leg the sweep can't see (out of Manila) is never called gone for a run of
 * planes the log doesn't follow. An hour when the sweep was down counts for
 * nothing. The caller has checked that no departure is scheduled.
 *
 * `mayReturn`: it may only be pausing, so a board says when it was last seen,
 * not that it has gone, and the number's own page keeps the leg. That is a last
 * departure in Christmas week, or one after two days off that the number flew a
 * week earlier. The latter may be the first of a flight cut to a day a week:
 * UA2362 ORD-CHS flew daily to Wed 16 Dec 2026, then on Sat 19 and Sat 26, and
 * read as gone in between.
 */
export function legStoppedAt(
  reader: ScopedReader,
  flightNumber: string,
  origin: string,
  destination: string,
  nowSec = Math.floor(Date.now() / 1000)
): { last: number; mayReturn: boolean } | null {
  const draws = predictLegDraws(reader, flightNumber, origin, destination, nowSec);
  if (!draws) return null;
  const index = legIndex(reader);
  const target = `${origin}-${destination}`;
  const last = Math.max(0, ...departuresOnLeg(index, draws, flightNumber, target, nowSec));
  const missed = draws.filter(
    (d) =>
      d.source === "adsb" &&
      d.t > last - WEEK_SEC + LEG_DUPLICATE_SEC &&
      d.t + WEEK_SEC + STOPPED_SETTLE_SEC <= nowSec &&
      sweepUp(index, d.t + WEEK_SEC)
  );
  if (missed.length < STOPPED_MIN_MISSED) return null;
  const lastDay = departureLocalDate(origin, last).slice(5);
  const inBreak = lastDay >= CHRISTMAS_BREAK_FROM && lastDay <= CHRISTMAS_BREAK_TO;
  const flewBeforeLast = (weeks: number) => {
    const end = last - weeks * WEEK_SEC - LEG_DUPLICATE_SEC;
    return draws.some((d) => d.t < end && d.t > end - 2 * DAY_SEC);
  };
  const thinned = !flewBeforeLast(0) && flewBeforeLast(1);
  const since = last + LEG_DUPLICATE_SEC;
  if (maybeRetimed(index, flightNumber, target, (t) => t > since, nowSec)) return null;
  return { last, mayReturn: inBreak || thinned };
}

/**
 * Was a leg last flown before the day the airline moved many numbers to other
 * routes, with that day now over where it leaves from? On 26 and 28 September
 * and 28 October 2026, rebuilt from the government's files, 124 of 128 such
 * legs weren't flown in the week after. A Saturday flight that goes on reads so
 * too, until it is seen again.
 */
export function unseenSinceMove(
  reader: ScopedReader,
  origin: string,
  last: number,
  nowSec: number
): boolean {
  const day = legIndex(reader).renumbering?.day;
  return !!day && departureLocalDate(origin, last) < day && dayOver(origin, day, nowSec);
}

const NO_WEEKDAYS: ReadonlyMap<string, boolean> = new Map();

/**
 * The weekdays ("Tue") a number was seen flying a leg on in the last six weeks
 * (true), and those it was not though our records would show it (false). A
 * weekday they can't settle is absent.
 *
 * The log's week can say yes, but not no: it follows the Starlink planes, so on
 * 27 Dec 2026 it lacked the Tuesday of twelve flights that flew on Tuesday the
 * 22nd. The ADS-B sweep covers every plane, but not every place. So a missing
 * weekday counts only where the sweep sees nearly every departure on the days
 * the leg does fly, or where nearly every plane that flies it is one the log
 * follows; and only after three misses since the leg was last seen on it, or
 * first seen at all. So many misses also end a yes: UA635 flew IAD-CLE most
 * days in November, and only on Saturdays in December. New Year's week adds no
 * miss, because it empties the weekdays that Christmas week did. A sighting
 * that may be the leg at another hour leaves the weekday open.
 */
export function legWeekdays(
  reader: ScopedReader,
  flightNumber: string,
  origin: string,
  destination: string,
  nowSec = Math.floor(Date.now() / 1000)
): ReadonlyMap<string, boolean> {
  if (reader.scope === "ALL" || !AIRLINES[reader.scope]?.flightHistoryModel) return NO_WEEKDAYS;
  const index = legIndex(reader);
  const key = `${flightNumber}|${origin}|${destination}`;
  let held = index.weekdays.get(key);
  if (!held) {
    held = computeLegWeekdays(reader, index, flightNumber, origin, destination, nowSec);
    index.weekdays.set(key, held);
  }
  return held;
}

function computeLegWeekdays(
  reader: ScopedReader,
  index: LegIndex,
  flightNumber: string,
  origin: string,
  destination: string,
  nowSec: number
): ReadonlyMap<string, boolean> {
  const target = `${origin}-${destination}`;
  const zone = airportTimezone(origin);
  const schedule = scheduleFor(index, flightNumber, target, nowSec);
  const clock = schedule.clock.get(target);
  if (!zone || clock === undefined) return NO_WEEKDAYS;
  const out = new Map<string, boolean>();
  for (const l of index.legs.get(flightNumber) ?? [])
    if (pairOf(l) === target) out.set(weekdayOf(l.dep_date), true);
  // Counted back in days from the leg's newest hour of departure, so a late
  // flight seen after midnight keeps the day it was due.
  const newest = nowSec - ((secOfDay(nowSec) - clock + 86400) % 86400);
  const seen = new Set(
    legSightings(index, legFleet(reader), schedule, flightNumber, target, nowSec)
      .map((s) => Math.round((newest - s.t) / 86400))
      .filter((day) => day < WEEKDAY_WINDOW_DAYS)
  );
  if (seen.size === 0) return out;
  const today = Date.parse(`${localDateISO(newest, zone)}T12:00:00Z`) / 1000;
  // `last` and `missed`: days ago it was last seen on the weekday, and misses since.
  const week = Array.from({ length: 7 }, () => ({
    seen: 0,
    due: 0,
    last: WEEKDAY_WINDOW_DAYS,
    missed: 0,
  }));
  for (let day = Math.max(...seen); day >= 0; day--) {
    const t = newest - day * 86400;
    const d = week[day % 7];
    if (seen.has(day)) {
      d.seen++;
      d.last = day;
      d.missed = 0;
    } else if (t + STOPPED_SETTLE_SEC > nowSec || !sweepUp(index, t)) continue;
    else if (!inNewYearWeek(isoDateDaysAgo(day, today))) d.missed++;
    d.due++;
  }
  const flown = week.filter((d) => d.seen >= 2 && d.missed < WEEKDAY_MIN_MISSED);
  const sum = (of: "seen" | "due") => flown.reduce((n, d) => n + d[of], 0);
  const telling =
    (flown.length > 0 && sum("seen") >= WEEKDAY_SEEN_SHARE * sum("due")) ||
    (predictLeg(reader, flightNumber, origin, destination, nowSec)?.probability ?? 0) >=
      WEEKDAY_LOGGED_SHARE;
  for (const [day, d] of week.entries()) {
    const name = weekdayOf(isoDateDaysAgo(day, today));
    if (d.missed < WEEKDAY_MIN_MISSED) {
      if (d.seen > 0) out.set(name, true);
      continue;
    }
    const since = newest - d.last * 86400 + LEG_DUPLICATE_SEC;
    const elsewhen = (t: number) => t > since && weekdayOf(localDateISO(t, zone)) === name;
    if (!out.has(name) && telling && !maybeRetimed(index, flightNumber, target, elsewhen, nowSec))
      out.set(name, false);
  }
  return out;
}

function computeLeg(
  reader: ScopedReader,
  flightNumber: string,
  origin: string,
  destination: string,
  nowSec: number
): LegPrediction | null {
  const fleet = legFleet(reader);
  const since = newRoutePrediction(reader, flightNumber, [`${origin}-${destination}`], nowSec);
  if (since) return since;
  // Not through predictLegDraws: the planner prices thousands of legs, and
  // only the board needs their draws kept.
  const draws = computeLegDraws(legIndex(reader), fleet, flightNumber, origin, destination, nowSec);
  return draws
    ? legFromDraws(fleet, draws, flightNumber, nowSec, legPoolsFor(reader, flightNumber, nowSec))
    : null;
}

/** Odds from drawsSinceMove; null where the pairs aren't all new to the number. */
function newRoutePrediction(
  reader: ScopedReader,
  flightNumber: string,
  pairs: readonly string[],
  nowSec: number
): LegPrediction | null {
  const fleet = legFleet(reader);
  const draws = drawsSinceMove(reader, flightNumber, pairs, nowSec);
  const day = moveToPrice(reader, nowSec)?.day;
  if (!draws || !day) return null;
  const pools = legPoolsFor(reader, flightNumber, nowSec);
  const average = recentShare(reader, fleet.band(flightNumber), nowSec);
  const { leg } = pricedLeg(fleet, draws, flightNumber, nowSec, pools, average);
  const planned = draws.filter((d) => d.planned).length;
  return leg && { ...leg, ...(planned ? { n_planned: planned } : {}), new_route_since: day };
}

const legPoolsFor = (reader: ScopedReader, flightNumber: string, nowSec: number): PoolOf | null =>
  swapPooled(reader.scope, flightNumber) ? legPools(reader, nowSec).poolOf : null;

function legFromDraws(
  fleet: LegFleet,
  draws: LegDraw[],
  flightNumber: string,
  nowSec: number,
  poolOf: PoolOf | null = null
): LegPrediction | null {
  return pricedLeg(fleet, draws, flightNumber, nowSec, poolOf).leg;
}

/** A leg's answer, and the figure its draws gave before the swap pool. */
function pricedLeg(
  fleet: LegFleet,
  draws: LegDraw[],
  flightNumber: string,
  nowSec: number,
  poolOf: PoolOf | null,
  /** legEstimate's, for a route new to its number. */
  average?: number | null
): { leg: LegPrediction | null; raw: number | null } {
  const est = legEstimate(draws, (f) => fleet.familyShare.get(f), nowSec, LEG_WEIGHTING, average);
  if (est.probability === null) return { leg: null, raw: null };

  const since = nowSec - LEG_WEIGHTING.windowDays * 86400;
  const byType = new Map<string, number>();
  const families = new Map<string, number>();
  for (const d of draws) {
    if (d.t < since) continue;
    const w = drawWeight(nowSec - d.t, LEG_WEIGHTING);
    if (d.t <= nowSec || d.planned) families.set(d.family, (families.get(d.family) ?? 0) + w);
    if (!d.type) continue;
    const name = aircraftName(d.type);
    byType.set(name, (byType.get(name) ?? 0) + w);
  }
  const recentSince = nowSec - RECENT_OBSERVATION_DAYS * 86400;
  const leg: LegPrediction = {
    flight_number: flightNumber,
    probability: poolOf ? withSwapPool(est.probability, families, poolOf) : est.probability,
    confidence: est.enough ? confidenceFor(est.effective) : "low",
    method: "flight_history_smoothed",
    n_observations: est.count,
    n_recent_observations: draws.filter((d) => d.t >= recentSince).length,
    basis: est.enough ? "leg_history" : "leg_type_share",
    n_effective: est.effective,
    trend: est.enough ? legTrend(draws, nowSec) : null,
    aircraft: [...byType]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([name]) => name),
  };
  return { leg, raw: est.probability };
}

/** The pairs ("ORD-IAD") a flight number departed on in the leg window: the
 * log's week, or for a number it holds no departure of, those it was seen
 * flying that week with a history of their own (pastLeg). */
export function flownPairs(
  reader: ScopedReader,
  flightNumber: string,
  nowSec = Math.floor(Date.now() / 1000)
): string[] {
  if (reader.scope === "ALL") return [];
  return pairsFlown(
    legIndex(reader),
    flightNumber,
    nowSec,
    (o, d) => predictLeg(reader, flightNumber, o, d, nowSec) !== null
  );
}

/** flownPairs on an index, whose own `priced` says if a leg has a history. */
function pairsFlown(
  index: LegIndex,
  flightNumber: string,
  nowSec: number,
  priced: (origin: string, destination: string) => boolean
): string[] {
  const logged = departedPairs(index.legs.get(flightNumber) ?? [], nowSec);
  if (logged.length > 0) return logged;
  return (index.seenPairs?.(flightNumber) ?? []).filter((pair) => {
    const [o, d] = pair.split("-");
    return priced(o, d);
  });
}

/** The pairs among `legs` departed in the leg window up to `nowSec`. */
function departedPairs(legs: readonly RouteFlightLeg[], nowSec: number): string[] {
  const since = nowSec - LEG_WEIGHTING.windowDays * 86400;
  const pairs = new Set<string>();
  for (const l of legs) {
    if (l.departure_time <= nowSec && l.departure_time >= since) pairs.add(pairOf(l));
  }
  return [...pairs];
}

/**
 * The legs a flight number flies now: the pairs it departed on in the
 * assignment log, which keeps about a week, so a number that changed route
 * reads only its new one. One pair for most numbers, two or three for a
 * through flight; none for a number not flown that week.
 *
 * With `before` (pairsBeforeMove), the ones of those it had by then, or where
 * the log's week holds only new ones, the older ones that have odds.
 */
function currentLegs(
  reader: ScopedReader,
  flightNumber: string,
  nowSec?: number,
  before?: ReadonlySet<string> | null
): Array<{ origin: string; destination: string }> {
  let pairs = flownPairs(reader, flightNumber, nowSec);
  if (before) {
    pairs = pairs.filter((pair) => before.has(pair));
    if (pairs.length === 0)
      pairs = [...before].filter((pair) => {
        const [origin, destination] = pair.split("-");
        return predictLeg(reader, flightNumber, origin, destination, nowSec) !== null;
      });
  }
  return pairs.map((p) => {
    const [origin, destination] = p.split("-");
    return { origin, destination };
  });
}

/**
 * currentLegs without the ones a page must not offer beside the number's
 * others. The log keeps a leg for a week, so with no departure of it planned
 * it also holds:
 * - a leg the number has stopped flying for good (legStoppedAt), or that
 *   another one took the place of: it was last flown before the other's first
 *   departure, and the two don't connect;
 * - a diversion or another one-off: logged on one day, with no history of its
 *   own (establishedOnLeg), from or to an airport of a leg that has one. A leg
 *   the log caught once that shares no end with another stays: it is how the
 *   log holds the long-haul half of a number (UA143 DEN-NRT).
 * Nor a leg the number has left with the airline's move of many of them
 * (leftSinceListed), which the plans and the route's list say too: that may
 * leave none, where only sightings hold the new one.
 * In the order they left on the last day it holds them all: nothing else says
 * which half of an out-and-back number (ORD-DEN-ORD) is flown first.
 * For a flight on a `date` before that move, the ones it flew until then.
 */
export function legsFlownNow(
  reader: ScopedReader,
  flightNumber: string,
  nowSec = Math.floor(Date.now() / 1000),
  date?: string | null
): Leg[] {
  const before = pairsBeforeMove(reader, flightNumber, date, nowSec);
  const current = currentLegs(reader, flightNumber, nowSec, before).filter(
    (l) => before || !leftSinceListed(reader, flightNumber, pairOfLeg(l), null, nowSec)
  );
  if (current.length < 2) return current;
  const rows = legIndex(reader).legs.get(flightNumber) ?? [];
  const planned = new Set(
    rows.filter((r) => r.departure_time > nowSec && !r.withdrawn).map((r) => pairOf(r))
  );
  const legs = current.map((leg) => {
    const { origin, destination } = leg;
    const flown = rows.filter(
      (r) => r.departure_time <= nowSec && pairOf(r) === `${origin}-${destination}`
    );
    const times = [
      ...flown.map((r) => r.departure_time),
      ...(predictLegDraws(reader, flightNumber, origin, destination, nowSec) ?? []).map((d) => d.t),
    ];
    const days = new Map(flown.map((r) => [r.dep_date, r.departure_time]));
    return {
      leg,
      days,
      planned: planned.has(`${origin}-${destination}`),
      first: Math.min(...times),
      last: Math.max(...times),
      regular: establishedOnLeg(reader, flightNumber, origin, destination, days.size, nowSec),
    };
  });
  const shareEnd = (a: Leg, b: Leg) => a.origin === b.origin || a.destination === b.destination;
  const flying = legs.filter(
    (l) =>
      l.planned ||
      (legStoppedAt(reader, flightNumber, l.leg.origin, l.leg.destination, nowSec)?.mayReturn !==
        false &&
        !legs.some(
          (o) =>
            o !== l &&
            o.regular &&
            ((l.last < o.first && !connects(l.leg, o.leg)) ||
              (!l.regular && shareEnd(l.leg, o.leg)))
        ))
  );
  const lastDay = [...(flying[0]?.days.keys() ?? [])]
    .filter((day) => flying.every((l) => l.days.has(day)))
    .sort()
    .pop();
  if (lastDay) flying.sort((a, b) => (a.days.get(lastDay) ?? 0) - (b.days.get(lastDay) ?? 0));
  return flying.map((l) => l.leg);
}

/** newPairs as legs: those of `flown` in its order, then the others. */
function newLegs(
  reader: ScopedReader,
  flightNumber: string,
  flown: readonly Leg[],
  nowSec = unixNow()
): Leg[] {
  if (reader.scope === "ALL") return [];
  const pairs = new Set(newPairs(reader, flightNumber, nowSec));
  // Seen there only on a plane its odds don't count, such as a big jet ferried
  // under an Express number, it keeps the odds of the route it had.
  if (!drawsSinceMove(reader, flightNumber, [...pairs], nowSec)) return [];
  const held = flown.filter((l) => pairs.delete(`${l.origin}-${l.destination}`));
  return [...held, ...[...pairs].map(pairLeg)];
}

/**
 * The legs an ask is priced on. Both ends name their pair. No end, the legs
 * the number flies now, those its page names (legsFlownNow). One end, those of
 * them it starts or ends: UA123 asked from LHR is its LHR-EWR leg, the same
 * flight the bare page prices, not the number's whole history. An end none of
 * them has narrows nothing, so the ask reads as the bare page does.
 *
 * A leg the number has left counts only where nothing else is held, or where
 * the end asked is that leg's alone. Beside the new one it made the figure one
 * for neither: replayed over fourteen moves of October 2025 to October 2026
 * against the government's files, the new leg's own odds were the nearer to
 * what flew in every one (Brier 0.099 against 0.123), also with one or two
 * departures on it, where they are the share of its aircraft type.
 *
 * Where all we know of the number since such a move is on routes new to it,
 * those come first (newPairs): one of them may only be planned yet, or seen,
 * and an old one beside them can stay on the page, as the two connect
 * (leftSinceListed). It is flown again on 1 to 9 dates in 100.
 *
 * A flight on a `date` before the move is on one of the old routes, also when
 * asked about after it (pairsBeforeMove). Past the log's week we may hold no
 * odds of those: it then has no legs here, and gets the number's own odds.
 *
 * For a `date`, without the legs it flies another route in place of on that
 * weekday (fliesInstead), unless the end asked is only theirs.
 */
export function askedLegs(
  reader: ScopedReader,
  flightNumber: string,
  origin: string | null | undefined,
  destination: string | null | undefined,
  nowSec = unixNow(),
  date?: string | null
): Array<{ origin: string; destination: string }> {
  if (origin && destination) return [{ origin, destination }];
  const before = pairsBeforeMove(reader, flightNumber, date, nowSec);
  const flown = legsFlownNow(reader, flightNumber, nowSec, date);
  const held = currentLegs(reader, flightNumber, nowSec, before);
  const since = before ? [] : newLegs(reader, flightNumber, flown, nowSec);
  const onEnd = (legs: Leg[]) =>
    legs.filter(
      (l) => (!origin || l.origin === origin) && (!destination || l.destination === destination)
    );
  const legs =
    [onEnd(since), onEnd(flown), onEnd(held), since, flown].find((some) => some.length > 0) ?? held;
  if (!date) return legs;
  const flies = legs.filter((l) => !fliesInstead(reader, flightNumber, pairOfLeg(l), date, nowSec));
  return flies.length > 0 ? flies : legs;
}

/**
 * The one leg an ask is priced on (askedLegs), where every end it names is
 * that leg's: both ends; one end only one leg the number flies now starts or
 * ends; no end, a number that flies one pair now. Null otherwise: a through
 * flight, or an end that narrowed nothing.
 */
export function soleLeg(
  reader: ScopedReader,
  flightNumber: string,
  origin: string | null | undefined,
  destination: string | null | undefined,
  nowSec?: number,
  date?: string | null
): { origin: string; destination: string } | null {
  const legs = askedLegs(reader, flightNumber, origin, destination, nowSec, date);
  if (legs.length !== 1) return null;
  const [leg] = legs;
  const onLeg =
    (!origin || leg.origin === origin) && (!destination || leg.destination === destination);
  return onLeg ? leg : null;
}

/** Whether the log's week also holds a leg the number no longer flies, beside
 * those it does. */
function hasLeftOneOfItsLegs(reader: ScopedReader, flightNumber: string, nowSec: number): boolean {
  const flown = legsFlownNow(reader, flightNumber, nowSec).length;
  return flown > 0 && flown < currentLegs(reader, flightNumber, nowSec).length;
}

/**
 * Odds from a set of legs a number flies. One leg is priced as predictLeg
 * prices it. Several (a through flight) are priced from their departures
 * together, the same weighting over the planes the number flies this week,
 * rather than from its checks, which reach back to routes it has left. Null,
 * so the number's own history answers as before, when there is no leg, or
 * the legs together hold too few departures to stand alone. Priced from them
 * all the same: a partner's number without checks, and a number that has left
 * a route, whose history is of that one (over the moves askedLegs names, Brier
 * 0.098 from the few, 0.153 from the history).
 */
function legsPrediction(
  reader: ScopedReader,
  flightNumber: string,
  legs: ReadonlyArray<{ origin: string; destination: string }>,
  nowSec = Math.floor(Date.now() / 1000)
): LegPrediction | null {
  if (legs.length === 1)
    return predictLeg(reader, flightNumber, legs[0].origin, legs[0].destination, nowSec);
  if (legs.length === 0) return null;
  const index = legIndex(reader);
  const pairs = legs.map((l) => `${l.origin}-${l.destination}`);
  const key = `${flightNumber}|*|${pairs.join("|")}`;
  const cached = index.answers.get(key);
  if (cached !== undefined) return cached;
  const since = newRoutePrediction(reader, flightNumber, pairs, nowSec);
  if (since) {
    index.answers.set(key, since);
    return since;
  }
  const draws = pooledLegDraws(index, legFleet(reader), flightNumber, legs, nowSec);
  const pooled = draws
    ? legFromDraws(
        legFleet(reader),
        draws,
        flightNumber,
        nowSec,
        legPoolsFor(reader, flightNumber, nowSec)
      )
    : null;
  // A charter's number flies another route each time, and has no checks to
  // fall back on: its few departures together are all its odds can rest on.
  const alone =
    (isPartnerNumber(flightNumber) && predictFlight(reader, flightNumber).n_observations === 0) ||
    hasLeftOneOfItsLegs(reader, flightNumber, nowSec);
  const answer = pooled?.basis === "leg_history" || alone ? pooled : null;
  index.answers.set(key, answer);
  return answer;
}

/**
 * The draws of all the legs a number flies, one per departure. A through
 * flight's plane flies every leg of one departure, so each of its legs logs
 * the same draw: counted per leg, 7 departures would read as 14 and two would
 * meet the floor. A departure is the plane and the hour it left, kept at its
 * first leg: the same plane on the number again within LEG_DUPLICATE_SEC is
 * the same departure, also past local midnight (a red-eye HNL-SFO whose SFO-EWR
 * leg leaves the next day). One leg's draws pass as they are.
 */
function pooledLegDraws(
  index: LegIndex,
  fleet: LegFleet,
  flightNumber: string,
  legs: ReadonlyArray<{ origin: string; destination: string }>,
  nowSec: number
): LegDraw[] | null {
  const draws = legs
    .flatMap(
      (l) => computeLegDraws(index, fleet, flightNumber, l.origin, l.destination, nowSec) ?? []
    )
    .sort((a, b) => a.t - b.t);
  if (draws.length === 0) return null;
  return legs.length === 1 ? draws : oncePerDeparture(draws);
}

/** Draws, oldest first, with a through flight's plane counted at its first leg alone. */
function oncePerDeparture(draws: readonly LegDraw[]): LegDraw[] {
  const last = new Map<string, number>();
  const out: LegDraw[] = [];
  for (const d of draws) {
    const prev = last.get(d.tail);
    last.set(d.tail, d.t);
    // Chained leg to leg, so an island-hopper's last leg, 12 hours after its
    // first, is still the same departure.
    if (prev !== undefined && d.t - prev < LEG_DUPLICATE_SEC) continue;
    out.push(d);
  }
  return out;
}

/**
 * A flight's odds, the one figure every surface prints for it: the legs the
 * ask names (askedLegs) priced together (legsPrediction), so a page asked
 * from one end reads the bare page's figure unless that end narrows the
 * flight to other legs; else, and for a leg never logged, the number's own
 * history.
 * The flight page (dated and undated), /api/predict-flight, the planner's
 * edges and baseline, predict_route and MCP predict_flight all ask here.
 * A United mainline number's own history on a route it has no odds of its own
 * on is graded low (pricedOffRoute).
 * `date`: the flight's, where the ask names one (askedLegs).
 */
export function predictLegOrFlight(
  reader: ScopedReader,
  flightNumber: string,
  origin?: string | null,
  destination?: string | null,
  nowSec?: number,
  date?: string | null
): Prediction {
  const leg = oddsLeg(reader, flightNumber, origin, destination, nowSec, date);
  if (leg) return legAsPrediction(leg);
  const pred = predictFlight(reader, flightNumber);
  if (!origin || !destination || !unsureOffRoute(reader.scope, flightNumber)) return pred;
  const unsure: Prediction = { ...pred, confidence: "low" };
  // For a date ahead, the figure still leans as the number's own does.
  if (numberPriced.has(pred)) numberPriced.add(unsure);
  return unsure;
}

/** Whether a number's odds from its other routes are unsure on one it has none
 * of its own on. Replayed over three of United's number changes, 40 in 100 such
 * mainline flights had Starlink where those odds said 60% or more, and 70 in
 * 100 on a route with odds of its own. Express held up at 83 on a new route. */
const unsureOffRoute = (scope: string, flightNumber: string) =>
  scope === "UA" && uaSubfleet(flightNumber) === "mainline";

/** Whether predictLegOrFlight prices this route by the number's other ones, and
 * so grades it low: every surface that gives the figure then says why. */
export const pricedOffRoute = (
  reader: ScopedReader,
  flightNumber: string,
  origin: string | null | undefined,
  destination: string | null | undefined,
  nowSec?: number
): boolean =>
  !!origin &&
  !!destination &&
  unsureOffRoute(reader.scope, flightNumber) &&
  !oddsLeg(reader, flightNumber, origin, destination, nowSec);

/**
 * The leg answer predictLegOrFlight's figure is, with what graded it (its
 * recency-weighted sample, n_effective); null when the number's own history
 * priced it, graded by its age instead (decayedConfidence).
 */
export function oddsLeg(
  reader: ScopedReader,
  flightNumber: string,
  origin?: string | null,
  destination?: string | null,
  nowSec?: number,
  date?: string | null
): LegPrediction | null {
  const legs = askedLegs(reader, flightNumber, origin, destination, nowSec, date);
  return legsPrediction(reader, flightNumber, legs, nowSec);
}

/**
 * The aircraft families behind predictLegOrFlight's figure, by weight: the
 * draws of the leg or legs that priced it, else the number's (numberFamilies).
 */
export function oddsFamilies(
  reader: ScopedReader,
  flightNumber: string,
  origin?: string | null,
  destination?: string | null,
  nowSec = Math.floor(Date.now() / 1000),
  /** What a plane is summed under, where not its family. */
  labelOf?: DrawLabel,
  date?: string | null
): Map<string, number> {
  if (reader.scope === "ALL") return new Map();
  const legs = askedLegs(reader, flightNumber, origin, destination, nowSec, date);
  if (!legsPrediction(reader, flightNumber, legs, nowSec)) {
    return numberFamilies(reader, flightNumber, nowSec, labelOf);
  }
  const pairs = legs.map((l) => `${l.origin}-${l.destination}`);
  const draws =
    drawsSinceMove(reader, flightNumber, pairs, nowSec) ??
    (legs.length === 1
      ? predictLegDraws(reader, flightNumber, legs[0].origin, legs[0].destination, nowSec)
      : pooledLegDraws(legIndex(reader), legFleet(reader), flightNumber, legs, nowSec));
  return legDrawFamilies(draws ?? [], nowSec, labelOf);
}

type DrawLabel = (tail: string, family: string) => string;

/**
 * The type conversion that leaves a flight's odds unknowable
 * (type-conversions.ts): a pair the airline named for its new type, asked on
 * or after its first flight, with the old type behind most of the odds. The
 * legs are the asked one, else those the number flies now; `families`
 * defaults to oddsFamilies' for the same ask. `day` is the asked date, null
 * for an undated ask.
 */
export function oddsConversion(
  reader: ScopedReader,
  flightNumber: string,
  origin: string | null | undefined,
  destination: string | null | undefined,
  day: string | null,
  nowSec = Math.floor(Date.now() / 1000),
  families?: ReadonlyMap<string, number>
): TypeConversion | null {
  if (reader.scope === "ALL") return null;
  const convs = conversionsFor(reader.scope);
  if (convs.length === 0) return null;
  const legs = askedLegs(reader, flightNumber, origin, destination, nowSec, day);
  if (!convs.some((c) => legs.some((l) => onConversionRoute(c, l.origin, l.destination)))) {
    return null;
  }
  return conversionOnFlight(
    reader.scope,
    legs,
    families ?? oddsFamilies(reader, flightNumber, origin, destination, nowSec, undefined, day),
    day,
    new Date(nowSec * 1000).toISOString().slice(0, 10)
  );
}

/** What usualPlane counts: its departures on the leg in this many days. */
export const USUAL_PLANE_DAYS = 28;
/** The fewest of them that say what it usually gets. */
const USUAL_PLANE_MIN = 4;
/** "Nearly always": the share of them on types without Starlink. */
const USUAL_PLANE_SHARE = 0.85;
/** Past this many days ahead it says nothing: at 45, a quarter of the flights
 * it spoke for had Starlink. */
const USUAL_PLANE_MAX_DAYS = 30;
/** And past this many, that the plane can change by then: a change of flight
 * numbers shows in our records only about two days before it. */
const USUAL_PLANE_SURE_DAYS = 2;

/** The plane a leg nearly always gets, where none of its type has Starlink. */
export interface UsualFamilies {
  /** Those types, the one seen most first. */
  families: string[];
  /** Departures counted, and those of them on these types. */
  seen: number;
  without: number;
  /** Counted from this day on alone, when the airline changed its flight numbers. */
  since?: string;
  /** The date is far enough ahead for the plane to change by then. */
  mayChange?: true;
}

/**
 * Whether a leg nearly always gets a type of which no United plane has
 * Starlink, for a page to say "Unlikely" in place of the odds. Those are
 * pulled toward the average of the planes that could stand in, and read "about
 * 23%" for a flight whose last eight planes were seven 757s and a 737-900.
 *
 * Counted against the government's files for October 2026 and the winter
 * before, with today's Starlink planes: of the flights it speaks for, 2 in 100
 * had Starlink two days ahead, 5 at three days, 7 a week, 11 two weeks and 19 a
 * month ahead. In the first week of new flight numbers 7 had it two days ahead
 * and 20 further out, so from three days on the page says that the plane can
 * change. It counts nothing from before the last such change, is silent from
 * the day of one still to come, and null for a number off the leg by `date`
 * (null: no date asked).
 */
export function usualPlaneWithout(
  reader: ScopedReader,
  flightNumber: string,
  origin: string,
  destination: string,
  date: string | null,
  nowSec = Math.floor(Date.now() / 1000)
): UsualFamilies | null {
  if (reader.scope !== "UA") return null;
  const pair = `${origin}-${destination}`;
  const today = departureLocalDate(origin, nowSec);
  const ahead = date ? (Date.parse(date) - Date.parse(today)) / 86_400_000 : 0;
  if (ahead > USUAL_PLANE_MAX_DAYS) return null;
  const coming = numbersMoved(reader, date ?? today, nowSec);
  if (coming && coming > today) return null;
  if (onlyKnownBeforeMove(reader, flightNumber, pair, date, nowSec)) return null;
  if (leftSinceListed(reader, flightNumber, pair, date, nowSec)) return null;
  if (date && fliesInstead(reader, flightNumber, pair, date, nowSec)) return null;
  const since = moveToPrice(reader, nowSec)?.day;
  const { familyShare } = legFleet(reader);
  const from = nowSec - USUAL_PLANE_DAYS * 86400;
  const seen = planesSeenOnLeg(reader, flightNumber, pair, nowSec).filter(
    (d) => d.t >= from && (!since || departureLocalDate(origin, d.t) >= since)
  );
  const counts = new Map<string, number>();
  for (const { family } of seen) {
    if (familyShare.get(family) === 0) counts.set(family, (counts.get(family) ?? 0) + 1);
  }
  const without = [...counts.values()].reduce((a, b) => a + b, 0);
  if (seen.length < USUAL_PLANE_MIN || without < USUAL_PLANE_SHARE * seen.length) return null;
  return {
    families: [...counts]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([family]) => family),
    seen: seen.length,
    without,
    ...(since && since > isoDateDaysAgo(USUAL_PLANE_DAYS, nowSec) ? { since } : {}),
    ...(ahead > USUAL_PLANE_SURE_DAYS ? { mayChange: true } : {}),
  };
}

/** The planes seen flying a leg: those its odds count, or, where the log holds
 * no flight of it, the number's sightings whose airports fit it and none of the
 * number's other legs. */
function planesSeenOnLeg(
  reader: ScopedReader,
  flightNumber: string,
  pair: string,
  nowSec: number
): Array<{ t: number; family: string }> {
  const { origin, destination } = pairLeg(pair);
  const own =
    drawsSinceMove(reader, flightNumber, [pair], nowSec) ??
    predictLegDraws(reader, flightNumber, origin, destination, nowSec);
  if (own) return own.filter((d) => d.t <= nowSec && !d.planned);
  const index = legIndex(reader);
  const fleet = legFleet(reader);
  const band = fleet.band(flightNumber);
  const others = [
    ...(index.legs.get(flightNumber) ?? []).map(pairOf),
    ...(index.seenPairs?.(flightNumber) ?? []),
  ].filter((other) => other !== pair);
  return placedSightings(index, flightNumber, nowSec).flatMap((d) => {
    const plane = fleet.tails.get(d.tail_number);
    const onIt = seenOnRoute(d, pair) && !others.some((other) => seenOnRoute(d, other));
    return plane && onIt && !(band && plane.fleet && plane.fleet !== band)
      ? [{ t: d.first_seen, family: plane.family }]
      : [];
  });
}

/** A flight's odds no longer rest "mostly" on other planes at or above this weight share. */
const SUBFLEET_DRAW_SHARE = 0.5;
/** Nor are they "too low" while planes without Starlink carry less than this one. */
const UNEQUIPPED_DRAW_SHARE = 0.1;

/**
 * The subfleet the airline announced with Starlink (announced-subfleets.ts)
 * that flies a leg the ask is priced on, by `day` (null for an undated ask),
 * where the odds still rest mostly on other planes: the figure is then too low
 * for a flight one of its planes flies, and the surfaces that print it say so
 * beside it. Null once the subfleet carries half the weight behind the
 * number's own odds, or planes with Starlink nearly all of it; for a pair the
 * number doesn't fly, though it flew others this week; and from the `seenFrom`
 * day while none of the subfleet's planes was seen on the leg in the week the
 * log keeps. A figure is never changed here.
 */
export function oddsSubfleet(
  reader: ScopedReader,
  flightNumber: string,
  origin: string | null | undefined,
  destination: string | null | undefined,
  day: string | null,
  nowSec = Math.floor(Date.now() / 1000)
): SubfleetOnRoute | null {
  if (reader.scope === "ALL") return null;
  const legs = askedLegs(reader, flightNumber, origin, destination, nowSec, day);
  const on = subfleetOnRoutes(reader.scope, legs, day, (from) => departureLocalDate(from, nowSec));
  if (!on) return null;
  const before = pairsBeforeMove(reader, flightNumber, day, nowSec);
  const flown = currentLegs(reader, flightNumber, nowSec, before);
  const flies = (l: { origin: string; destination: string }) =>
    l.origin === on.origin && l.destination === on.destination;
  if (flown.length > 0 && !flown.some(flies)) return null;
  const { sub } = on;
  const listed = new Set(reader.getSubfleetTails(sub.code));
  // A tail of the type only: the sheet's code alone could name another type's row.
  const inSubfleet = (tail: string, family: string) => family === sub.family && listed.has(tail);
  const { tails } = legFleet(reader);
  if (on.today >= sub.onRoutes.seenFrom) {
    const seen = reader
      .getRouteFlightLegs(on.origin, on.destination, nowSec)
      .some(
        (l) =>
          !l.withdrawn &&
          inSubfleet(
            l.tail_number,
            tails.get(l.tail_number)?.family ?? normalizeAircraftType(l.aircraft_type)
          )
      );
    if (!seen) return null;
  }
  const label = (tail: string, family: string) =>
    inSubfleet(tail, family) ? "subfleet" : tails.get(tail)?.equipped ? "equipped" : "unequipped";
  const weights = oddsFamilies(reader, flightNumber, origin, destination, nowSec, label, day);
  const all = [...weights.values()].reduce((sum, w) => sum + w, 0);
  if (all === 0) return on;
  const share = (label: string) => (weights.get(label) ?? 0) / all;
  return share("subfleet") >= SUBFLEET_DRAW_SHARE || share("unequipped") < UNEQUIPPED_DRAW_SHARE
    ? null
    : on;
}

/** The families behind predictFlight's figure: the number's ADS-B draws.
 * Empty for a number priced from none, whose figure no install moves. */
export function numberFamilies(
  reader: ScopedReader,
  flightNumber: string,
  nowSec = Math.floor(Date.now() / 1000),
  labelOf?: DrawLabel
): Map<string, number> {
  if (reader.scope === "ALL") return new Map();
  const { tails } = legFleet(reader);
  return adsbDrawFamilies(
    legIndex(reader).adsb.get(flightNumber) ?? [],
    (tail) => {
      const family = tails.get(tail)?.family;
      return family && labelOf ? labelOf(tail, family) : family;
    },
    nowSec
  );
}

/** A leg's draws in its weighting window, summed by family at their weight at `at`. */
function legDrawFamilies(
  draws: readonly LegDraw[],
  at: number,
  labelOf?: DrawLabel
): Map<string, number> {
  const families = new Map<string, number>();
  for (const d of draws) {
    if ((d.t > at && !d.planned) || d.t < at - LEG_WEIGHTING.windowDays * 86400) continue;
    const w = drawWeight(at - d.t, LEG_WEIGHTING);
    const label = labelOf ? labelOf(d.tail, d.family) : d.family;
    families.set(label, (families.get(label) ?? 0) + w);
  }
  return families;
}

/** A number's ADS-B draws in the window before `at`, summed by family at the
 * number model's decay. */
function adsbDrawFamilies(
  draws: readonly AdsbFlightDraw[],
  familyOf: (tail: string) => string | undefined,
  at: number
): Map<string, number> {
  const since = at - ADSB_DRAW_WINDOW_DAYS * 86400;
  const families = new Map<string, number>();
  for (const d of draws) {
    const family = familyOf(d.tail_number);
    if (!family || d.first_seen >= at || d.first_seen < since) continue;
    const w = 0.5 ** (Math.max(0, at - d.first_seen) / 86400 / ASSIGNMENT_HALF_LIFE_DAYS);
    families.set(family, (families.get(family) ?? 0) + w);
  }
  return families;
}

/**
 * The figure a dated ask is served: `pred`, priced on today's fleet, with the
 * installs each type behind it (`families`, from oddsFamilies or
 * numberFamilies) is expected to get by the flight's day added at its recent
 * pace (src/outlook/odds-ahead.ts), counted to at most
 * PROJECTION_HORIZON_DAYS. A United mainline figure leaned on its swap pool
 * projects that part on the pool's own body class, and more than a week out
 * leans on the pool more (projectedOdds, swapPoolWeight); one priced from the
 * number's own history leans on it less a few days out (numberPoolWeight). A
 * flight today or tomorrow, a figure priced from no draw, a United Express
 * number, and any other scope keep `pred` itself (projectsOnDate). Then, in
 * the days around a move of many numbers to other routes, a number that may be
 * one of them is leaned to the average (leanedAfterMove), Express too. Only
 * the probability moves.
 */
export function oddsOnDate(
  reader: ScopedReader,
  pred: Prediction,
  families: ReadonlyMap<string, number>,
  daysOut: number,
  nowSec = Math.floor(Date.now() / 1000),
  projections?: DateProjections
): Prediction {
  const projected = projectedOnDate(reader, pred, families, daysOut, nowSec, projections);
  return leanedAfterMove(reader, projected, daysOut, nowSec);
}

function projectedOnDate(
  reader: ScopedReader,
  pred: Prediction,
  families: ReadonlyMap<string, number>,
  daysOut: number,
  nowSec: number,
  projections?: DateProjections
): Prediction {
  const days = daysToProject(daysOut);
  if (days === 0 || families.size === 0 || !projectsOnDate(reader.scope, pred.flight_number)) {
    return pred;
  }
  let project = projections?.get(days);
  if (project === undefined) {
    project = dateProjection(reader, days, nowSec);
    projections?.set(days, project);
  }
  if (!project) return pred;
  const probability = project(pred, families);
  return probability === pred.probability ? pred : { ...pred, probability };
}

/** A figure projected `days` ahead (projectedOdds), from reads made once for that day count. */
type DateProjection = (pred: Prediction, families: ReadonlyMap<string, number>) => number;

/** Projections by day count, for a caller that dates many legs at once (a
 * dated plan): the outlook's reads are made once a day count, not once a leg.
 * Null where the scope has no outlook. */
type DateProjections = Map<number, DateProjection | null>;

function dateProjection(reader: ScopedReader, days: number, nowSec: number): DateProjection | null {
  const outlook = reader.getRolloutOutlook();
  if (!outlook) return null;
  const chance = typeInstallChance(
    outlook.families.map((t) => ({
      family: t.family,
      total: t.total,
      equipped: t.equipped,
      recent: t.pace.find((w) => w.days === PROJECTION_WINDOW_DAYS)?.installs ?? 0,
    })),
    days
  );
  const share = new Map(outlook.families.map((t) => [t.family, t.share] as const));
  return (pred, families) => {
    const pools = swapPooled(reader.scope, pred.flight_number) ? legPools(reader, nowSec) : null;
    return projectedOdds(pred, families, share, chance, pools, days);
  };
}

/**
 * One leg's odds (predictLegOrFlight with both ends) for a flight `daysOut`
 * days ahead, as the dated flight page scoped to that leg prints them
 * (onItsDate in src/api/check-flight-core.ts): the route board, the planner
 * and the itinerary tool read it, so a dated search tells the page's story.
 * The families are read only where the date projects anything.
 */
export function legOddsOnDate<P extends Prediction>(
  reader: ScopedReader,
  pred: P,
  flightNumber: string,
  origin: string,
  destination: string,
  daysOut: number,
  nowSec = Math.floor(Date.now() / 1000),
  projections?: DateProjections
): P {
  if (daysToProject(daysOut) === 0) return pred;
  const families = projectsOnDate(reader.scope, pred.flight_number)
    ? oddsFamilies(reader, flightNumber, origin, destination, nowSec)
    : new Map<string, number>();
  return oddsOnDate(reader, pred, families, daysOut, nowSec, projections) as P;
}

/** A leg answer in the per-number Prediction shape every surface publishes. */
export function legAsPrediction(leg: LegPrediction): Prediction {
  const {
    basis: _basis,
    aircraft: _aircraft,
    n_effective: _effective,
    trend: _trend,
    ...pred
  } = leg;
  return pred;
}

export type { Prediction };

// ============================================================================
// Unscoped odds replayed as of a past moment (src/scripts/odds-calibration.ts)
// ============================================================================

export interface ReplayedOdds {
  pred: Prediction;
  /** Aircraft families of the draws the figure was priced from, by weight. */
  families: Map<string, number>;
  /** Which model priced it: the number's sole leg, its several current legs
   * pooled (a through flight), the number's own history, or its subfleet's
   * cold prior with no history at all. */
  path: "leg" | "pooled_legs" | "number" | "cold";
  /** The figure before the swap pool moved it: the replay scores both. */
  raw: number;
  /** The swap pools then, for a United mainline number; null otherwise. */
  pools: SwapPools | null;
  /**
   * On the number path, the number's own departures priced the way a leg's
   * are (numberAsLegDraws through pricedLeg): the leg weighting over every
   * departure the sweep saw it fly, on any route, with no United.com check
   * among them, and that figure before the swap pool. Scored beside the
   * served figure, never served. Null on the other paths, and where fewer
   * than LEG_MIN_DRAWS departures carry it. `families` are its draws' by
   * weight, as the pool mixed them, so the replay can project it like a dated
   * answer.
   */
  asLeg: { probability: number; raw: number; families: Map<string, number> } | null;
}

export interface OddsReplay {
  /**
   * What predictLegOrFlight(reader, number) would have printed at `asOf`,
   * from checks and ADS-B draws made before then and the legs the assignment
   * log held then. `equippedAt` says whether a tail had Starlink at `asOf`;
   * without it each tail keeps its status now, so a replay at now prices what
   * the pages print. Except for a number that left a route in the log's week:
   * the replay counts that route's departures too, and the pages don't
   * (askedLegs). Nor does it price a number on its flights since a move alone,
   * as they do for NEW_ROUTE_DAYS (newRoutePrediction).
   */
  at(asOf: number, equippedAt?: (tail: string) => boolean): (flightNumber: string) => ReplayedOdds;
  /** Whether the kept log reaches back over the whole week the log held at
   * `asOf`, so the legs an ask read can be rebuilt. True when it keeps nothing. */
  rebuilds(asOf: number): boolean;
  /** The first local date (YYYY-MM-DD) the kept log holds whole, from the
   * earliest ask's week on; null when it keeps nothing then. */
  keptFrom: string | null;
  /** The pairs a number departed on in the week the log held at `asOf`. */
  loggedPairs(flightNumber: string, asOf: number): number;
}

/**
 * The kept log starts on its first day with at least this share of the median
 * day's rows: the first day the log moved to flown_assignments is whole, and a
 * stray row before it (a late lookup of an old flight) starts nothing.
 */
const KEPT_START_MIN_SHARE = 0.5;

/** The first local date the kept log holds whole, or null when it holds nothing. */
function keptStart(legs: readonly KeptFlightLeg[]): string | null {
  const rows = new Map<string, number>();
  for (const l of legs) rows.set(l.dep_date, (rows.get(l.dep_date) ?? 0) + 1);
  const counts = [...rows.values()].sort((a, b) => a - b);
  if (counts.length === 0) return null;
  const median = counts[Math.floor(counts.length / 2)];
  return (
    [...rows]
      .filter(([, n]) => n >= KEPT_START_MIN_SHARE * median)
      .map(([day]) => day)
      .sort()[0] ?? null
  );
}

/**
 * The legs the assignment log held at `asOf`, by number: rows it had first
 * seen by then, of the local dates the prune kept then (its retention, back
 * from asOf's UTC date, as pruneAssignmentLog counts it). Coming departures
 * it held then are in: they set a leg's clock, as they do live.
 */
function logAsOf(legs: readonly KeptFlightLeg[], asOf: number): Map<string, RouteFlightLeg[]> {
  const from = isoDateDaysAgo(ASSIGNMENT_LOG_RETENTION_DAYS, asOf);
  const byNumber = new Map<string, RouteFlightLeg[]>();
  for (const l of legs) {
    if (l.first_seen > asOf || l.dep_date < from) continue;
    const list = byNumber.get(l.flight_number);
    if (list) list.push(l);
    else byNumber.set(l.flight_number, [l]);
  }
  return byNumber;
}

/**
 * A number's own ADS-B departures before `asOf` (oldest first) as one leg's
 * draws, on any route: one per departure (the same plane within
 * LEG_DUPLICATE_SEC is one, as pooledLegDraws keeps a through flight's), a
 * plane of the number's band only, in the leg window. The replay's candidate
 * for a number with no leg: the leg weighting, and no United.com check, which
 * over-samples Starlink planes.
 */
function numberAsLegDraws(
  draws: readonly AdsbFlightDraw[],
  fleet: LegFleet,
  flightNumber: string,
  asOf: number
): LegDraw[] {
  const since = asOf - LEG_WEIGHTING.windowDays * 86400;
  const band = fleet.band(flightNumber);
  const last = new Map<string, number>();
  const out: LegDraw[] = [];
  for (const d of draws) {
    if (d.first_seen >= asOf || d.first_seen < since) continue;
    const tail = fleet.tails.get(d.tail_number);
    if (!tail || (band && tail.fleet && tail.fleet !== band)) continue;
    const prev = last.get(d.tail_number);
    last.set(d.tail_number, d.first_seen);
    if (prev !== undefined && d.first_seen - prev < LEG_DUPLICATE_SEC) continue;
    out.push({
      t: d.first_seen,
      tail: d.tail_number,
      equipped: tail.equipped,
      family: tail.family,
      type: tail.type,
      source: "adsb",
    });
  }
  return out;
}

/**
 * Loads once what every replay reads. Which legs a number flies, and at what
 * clock, come from the assignment log as it stood at each ask (logAsOf): the
 * week it held then, rebuilt from its own rows and those moved to
 * flown_assignments. The log is filled by polling Starlink-listed planes, so
 * a number with no leg in a week is one no Starlink plane flew that week:
 * legs read from the week before the run, as before, put a departure on the
 * number path for what flew after its ask. The draws on a leg come from
 * before the ask alone. ADS-B draws older than their 90-day retention are
 * gone, so a replay far back prices from fewer. `since` is the earliest ask:
 * the kept log is read from its week on.
 *
 * A number with no leg in that week takes one from before it, as the pages do
 * (pastLeg). The route cache keeps only when it first and last held a pair, so
 * a pair first held by the ask and last held since the week before it counts
 * as seen in that week, though the cache may have skipped it.
 */
export function oddsReplay(
  reader: ScopedReader,
  now: number,
  since = now - ADSB_DRAW_WINDOW_DAYS * 86400
): OddsReplay {
  const allObs = reader.getVerificationObservations();
  const census = censusRoster(reader);
  const familyOf = new Map(
    census.map((r) => [r.tail_number, normalizeAircraftType(r.aircraft_type)])
  );
  const adsb = adsbDrawsEnabled()
    ? reader.getAdsbFlightDraws(now - 2 * ADSB_DRAW_WINDOW_DAYS * 86400)
    : null;
  const adsbByFlight = new Map<string, AdsbFlightDraw[]>();
  for (const d of adsb ?? []) {
    const list = adsbByFlight.get(d.flight_number);
    if (list) list.push(d);
    else adsbByFlight.set(d.flight_number, [d]);
  }
  for (const list of adsbByFlight.values()) list.sort((a, b) => a.first_seen - b.first_seen);
  const starlinkNow = census.filter((r) => r.verified_wifi === "Starlink").length;
  const fleetNow = legFleet(reader);
  const kept =
    reader.scope === "ALL"
      ? []
      : reader.getKeptFlightLegs(isoDateDaysAgo(ASSIGNMENT_LOG_RETENTION_DAYS + 1, since));
  const keptFrom = keptStart(kept);
  const logs = new Map<number, Map<string, RouteFlightLeg[]>>();
  const logAt = (asOf: number) => {
    let log = logs.get(asOf);
    if (!log) {
      log = logAsOf(kept, asOf);
      logs.set(asOf, log);
    }
    return log;
  };
  // Asked of the numbers no week's log held, a query each for the whole replay.
  const once = <T>(read: (key: string) => T) => {
    const held = new Map<string, T>();
    return (key: string): T => {
      let value = held.get(key);
      if (value === undefined) {
        value = read(key);
        held.set(key, value);
      }
      return value;
    };
  };
  const cachedRoutes = once((fn) => reader.getCachedFlightRoutes(fn, since - ROUTE_RECENT_SEC));
  const pastFrom = isoDateDaysAgo(ADSB_DRAW_WINDOW_DAYS, since);
  const keptOn = once((leg) => {
    const [fn, o, d] = leg.split("|");
    return reader.getKeptLegsOn(fn, o, d, pastFrom);
  });

  return {
    keptFrom,
    rebuilds: (asOf) =>
      keptFrom === null || isoDateDaysAgo(ASSIGNMENT_LOG_RETENTION_DAYS, asOf) >= keptFrom,
    loggedPairs: (flightNumber, asOf) =>
      departedPairs(logAt(asOf).get(flightNumber) ?? [], asOf).length,
    at(asOf, equippedAt) {
      const trainObs = allObs.filter((o) => o.checked_at < asOf);
      const roster = equippedAt
        ? census.map((r) => ({
            ...r,
            verified_wifi: equippedAt(r.tail_number) ? "Starlink" : null,
          }))
        : census;
      const config = deriveConfig(reader, trainObs, DEFAULT_CONFIG, roster);
      // The fleet's own rate is read as it stands; scale it to the tails then.
      if (equippedAt && starlinkNow > 0) {
        const then = roster.filter((r) => r.verified_wifi === "Starlink").length;
        config.mainlineColdPrior *= then / starlinkNow;
      }
      const since = asOf - ADSB_DRAW_WINDOW_DAYS * 86400;
      const trainDraws = adsb?.filter((d) => d.first_seen < asOf && d.first_seen >= since) ?? null;
      const { predict, raw } = buildModel(trainObs, config, roster, trainDraws, reader.scope);
      const fleet = equippedAt ? legFleetAsOf(fleetNow, equippedAt) : fleetNow;
      let legPoolsThen: SwapPools | null = null;
      const poolsThen = () => {
        legPoolsThen ??= adsbPools(trainDraws ?? [], (t) => fleet.tails.get(t), asOf);
        return legPoolsThen;
      };
      const logThen = logAt(asOf);
      const indexThen: LegIndex = {
        legs: logThen,
        adsb: adsbByFlight,
        answers: new Map(),
        draws: new Map(),
        schedule: null,
        renumbering: null,
        pools: null,
        weekdays: new Map(),
        ...pastLegs(
          (fn) => cachedRoutes(fn).filter((r) => r.first_seen_at <= asOf),
          asOf - ROUTE_RECENT_SEC,
          (fn, o, d) =>
            keptOn(`${fn}|${o}|${d}`).find(
              (l) =>
                l.first_seen <= asOf &&
                l.dep_date < isoDateDaysAgo(ASSIGNMENT_LOG_RETENTION_DAYS, asOf) &&
                l.dep_date >= isoDateDaysAgo(ADSB_DRAW_WINDOW_DAYS, asOf)
            ) ?? null
        ),
      };

      return (flightNumber) => {
        const pools = swapPooled(reader.scope, flightNumber) ? poolsThen() : null;
        const legs = pairsFlown(
          indexThen,
          flightNumber,
          asOf,
          (o, d) => computeLegDraws(indexThen, fleet, flightNumber, o, d, asOf) !== null
        ).map((pair) => {
          const [origin, destination] = pair.split("-");
          return { origin, destination };
        });
        const legDraws = legs.length
          ? pooledLegDraws(indexThen, fleet, flightNumber, legs, asOf)
              ?.filter((d) => d.t < asOf)
              .map((d) => (equippedAt ? { ...d, equipped: equippedAt(d.tail) } : d))
          : undefined;
        const priced = legDraws?.length
          ? pricedLeg(fleet, legDraws, flightNumber, asOf, pools?.poolOf ?? null)
          : null;
        // As legsPrediction: several legs answer only from enough departures.
        const leg =
          priced?.leg && (legs.length === 1 || priced.leg.basis === "leg_history")
            ? priced.leg
            : null;
        if (leg && legDraws) {
          return {
            pred: legAsPrediction(leg),
            families: legDrawFamilies(legDraws, asOf),
            path: legs.length === 1 ? "leg" : "pooled_legs",
            raw: priced?.raw ?? leg.probability,
            pools,
            asLeg: null,
          };
        }
        const pred = predict(flightNumber);
        const path = pred.method === "flight_history_smoothed" ? "number" : "cold";
        const ownDraws =
          path === "number"
            ? numberAsLegDraws(adsbByFlight.get(flightNumber) ?? [], fleet, flightNumber, asOf)
            : [];
        const own =
          path === "number"
            ? pricedLeg(fleet, ownDraws, flightNumber, asOf, pools?.poolOf ?? null)
            : null;
        return {
          pred,
          families: adsbDrawFamilies(
            adsbByFlight.get(flightNumber) ?? [],
            (tail) => familyOf.get(tail),
            asOf
          ),
          path,
          raw: raw(flightNumber),
          pools,
          asLeg:
            own?.leg?.basis === "leg_history" && own.raw !== null
              ? {
                  probability: own.leg.probability,
                  raw: own.raw,
                  families: legDrawFamilies(ownDraws, asOf),
                }
              : null,
        };
      };
    },
  };
}

function legFleetAsOf(fleet: LegFleet, equippedAt: (tail: string) => boolean): LegFleet {
  const tails = new Map<string, LegTail>();
  const agg = new Map<string, { s: number; n: number }>();
  for (const [tail, t] of fleet.tails) {
    const on = equippedAt(tail);
    tails.set(tail, { ...t, equipped: on });
    const a = agg.get(t.family) ?? { s: 0, n: 0 };
    a.s += on ? 1 : 0;
    a.n += 1;
    agg.set(t.family, a);
  }
  return {
    tails,
    familyShare: new Map([...agg].map(([f, a]) => [f, a.s / a.n] as const)),
    band: fleet.band,
  };
}

// ============================================================================
// Per-leg weighting backtest
// ============================================================================

type LegArm = { name: string; predict: (train: LegDraw[], at: number) => number | null };

/**
 * Scores per-leg weightings on held-out departures: every ADS-B departure
 * matched to a leg in the test window (one per departure, whether or not it
 * also became a draw; the log over-samples Starlink tails), each priced from
 * the leg's draws that departed before its local day began. Legs are matched
 * once on the full build, so the matching knows the current schedule; labels
 * never leak. "Trend legs" are the ones legTrend flags as of the window start.
 * The interval is a by-leg bootstrap of the Brier gap, chosen minus previous.
 */
function legBacktest(dbPath: string, testDays: number, until: number | null): void {
  const db = new Database(dbPath, { readonly: true });
  const reader = createReaderFactory(db)("UA");
  const index = legIndex(reader);
  const fleet = legFleet(reader);
  const share = (f: string) => fleet.familyShare.get(f);
  let anchor = 0;
  for (const list of index.adsb.values())
    for (const d of list) anchor = Math.max(anchor, d.first_seen);
  const testTo = until ?? anchor + 1;
  const testFrom = testTo - testDays * 86400;

  const weighted = (halfLifeDays: number | null, windowDays: number, priorStrength: number) => ({
    halfLifeDays,
    windowDays,
    priorStrength,
  });
  const est = (w: LegWeighting) => (train: LegDraw[], at: number) =>
    legEstimate(train, share, at, w).probability;
  const arms: LegArm[] = [
    { name: "equal-weight 60d, α=3", predict: est(weighted(null, 60, 3)) },
    { name: "half-life 30d, α=3 (before #155)", predict: est(weighted(30, 90, 3)) },
    { name: "half-life 7d, α=3 (#155)", predict: est(weighted(7, 90, 3)) },
    { name: "half-life 30d, α=8", predict: est(weighted(30, 90, 8)) },
    ...[7, 10, 14, 21].map((h) => ({
      name: `half-life ${h}d, α=8`,
      predict: est(weighted(h, 90, 8)),
    })),
    {
      name: "last 14d, else 60d, α=8",
      predict: (train, at) => {
        const recent = train.filter((d) => d.t >= at - 14 * 86400);
        return recent.length >= LEG_MIN_DRAWS
          ? legEstimate(recent, share, at, weighted(null, 14, 8)).probability
          : legEstimate(train, share, at, weighted(null, 60, 8)).probability;
      },
    },
  ];
  const chosen = arms.findIndex(
    (a) => a.name === `half-life ${LEG_WEIGHTING.halfLifeDays}d, α=${LEG_WEIGHTING.priorStrength}`
  );
  const previous = 1;

  type Rec = { leg: string; y: number; p: number[]; trend: boolean };
  const recs: Rec[] = [];
  let legs = 0;
  for (const [fn, list] of index.legs) {
    const pairs = new Set(list.map((l) => `${l.departure_airport}|${l.arrival_airport}`));
    for (const pair of pairs) {
      const [o, d] = pair.split("|");
      const built = legDrawsAndSightings(index, fleet, fn, o, d, anchor);
      if (!built) continue;
      const targets = built.sightings.filter((x) => x.t >= testFrom && x.t < testTo);
      if (targets.length === 0) continue;
      legs++;
      const trend =
        legTrend(
          built.draws.filter((x) => x.t < testFrom),
          testFrom
        ) !== null;
      for (const target of targets) {
        const dayStart = target.t - secOfDay(target.t);
        const train = built.draws.filter((x) => x.t < dayStart);
        const p = arms.map((arm) => arm.predict(train, target.t));
        if (p.some((x) => x === null)) continue;
        recs.push({ leg: `${fn}|${pair}`, y: target.equipped ? 1 : 0, p: p as number[], trend });
      }
    }
  }
  db.close();

  const score = (rs: readonly Rec[], i: number) => {
    let brier = 0;
    let logLoss = 0;
    for (const r of rs) {
      const q = Math.min(1 - 1e-4, Math.max(1e-4, r.p[i]));
      brier += (r.p[i] - r.y) ** 2;
      logLoss -= r.y * Math.log(q) + (1 - r.y) * Math.log(1 - q);
    }
    return { brier: brier / rs.length, logLoss: logLoss / rs.length };
  };
  const trendRecs = recs.filter((r) => r.trend);
  console.log(
    `Per-leg backtest: ${legs} legs, ${recs.length} ADS-B departures ${new Date(testFrom * 1000).toISOString().slice(0, 10)}..${new Date(testTo * 1000).toISOString().slice(0, 10)}\n`
  );
  console.log(`| Arm | Brier | Log-loss | Brier, trend legs (n=${trendRecs.length}) | Log-loss |`);
  console.log("|---|---|---|---|---|");
  arms.forEach((arm, i) => {
    const a = score(recs, i);
    const b = score(trendRecs, i);
    const f = (x: number) => (Number.isFinite(x) ? x.toFixed(4) : "–");
    console.log(
      `| ${arm.name} | ${f(a.brier)} | ${f(a.logLoss)} | ${f(b.brier)} | ${f(b.logLoss)} |`
    );
  });

  // By-leg bootstrap, fixed seed so reruns print the same interval.
  const byLeg = new Map<string, { d: number; n: number }>();
  for (const r of recs) {
    const e = byLeg.get(r.leg) ?? { d: 0, n: 0 };
    e.d += (r.p[chosen] - r.y) ** 2 - (r.p[previous] - r.y) ** 2;
    e.n++;
    byLeg.set(r.leg, e);
  }
  const groups = [...byLeg.values()];
  let seed = 1;
  const rand = () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
  const gaps: number[] = [];
  for (let b = 0; b < 1000; b++) {
    let d = 0;
    let n = 0;
    for (let k = 0; k < groups.length; k++) {
      const g = groups[Math.floor(rand() * groups.length)];
      d += g.d;
      n += g.n;
    }
    gaps.push(d / n);
  }
  gaps.sort((a, b) => a - b);
  console.log(
    `\nBrier ${arms[chosen].name} minus ${arms[previous].name}: ${(score(recs, chosen).brier - score(recs, previous).brier).toFixed(4)} [95% ${gaps[25].toFixed(4)}, ${gaps[974].toFixed(4)}]`
  );
}

// ============================================================================
// CLI
// ============================================================================

if (import.meta.main) {
  const args = process.argv.slice(2);

  const dbArg = args.find((a) => a.startsWith("--db="));
  const dbPath = dbArg ? dbArg.split("=")[1] : "./plane-data.sqlite";

  const windowsArg = args.find((a) => a.startsWith("--windows="));
  if (args.includes("--leg-backtest")) {
    const daysArg = args.find((a) => a.startsWith("--test-days="));
    const untilArg = args.find((a) => a.startsWith("--until="));
    legBacktest(
      dbPath,
      daysArg ? Number.parseInt(daysArg.split("=")[1], 10) : 14,
      untilArg ? Math.floor(Date.parse(`${untilArg.split("=")[1]}T00:00:00Z`) / 1000) : null
    );
  } else if (args.includes("--backtest") && windowsArg) {
    const cutoffs = windowsArg
      .split("=")[1]
      .split(",")
      .map((d) => Math.floor(Date.parse(`${d.trim()}T00:00:00Z`) / 1000));
    if (cutoffs.some((c) => !Number.isFinite(c))) {
      console.error("--windows takes comma-separated YYYY-MM-DD cutoffs");
      process.exit(2);
    }
    const daysArg = args.find((a) => a.startsWith("--test-days="));
    backtestWindows(dbPath, cutoffs, daysArg ? Number.parseInt(daysArg.split("=")[1], 10) : 7);
  } else if (args.includes("--backtest")) {
    const hoursArg = args.find((a) => a.startsWith("--holdout="));
    const hours = hoursArg ? Number.parseInt(hoursArg.split("=")[1], 10) : 48;
    backtest(dbPath, hours);
  } else if (args.some((a) => a.startsWith("--predict="))) {
    const flightArg = args.find((a) => a.startsWith("--predict="))!;
    const flightNumber = flightArg.split("=")[1];
    const db = new Database(dbPath, { readonly: true });
    const pred = predictFlight(createReaderFactory(db)("UA"), flightNumber);
    db.close();
    console.log(JSON.stringify(pred, null, 2));
  } else if (args.includes("--sweep")) {
    console.log("=== Hyperparameter Sweep ===\n");
    const priorStrengths = [0.5, 1, 2, 3, 5];
    for (const ps of priorStrengths) {
      const r = backtest(dbPath, 48, { ...DEFAULT_CONFIG, priorStrength: ps });
      console.log(
        `priorStrength=${ps} → acc=${(r.accuracy * 100).toFixed(1)}% brier=${r.brierScore.toFixed(4)} logloss=${r.logLoss.toFixed(4)}`
      );
    }
  } else if (args.includes("--cv")) {
    console.log("=== Cross-Validation Across Holdout Windows ===\n");
    for (const h of [24, 48, 72, 96, 120, 168]) {
      const r = backtest(dbPath, h);
      console.log(
        `holdout=${String(h).padStart(3)}h → n=${String(r.n).padStart(4)} acc=${(r.accuracy * 100).toFixed(1)}% brier=${r.brierScore.toFixed(4)}`
      );
    }
  } else {
    console.log("Usage:");
    console.log("  --backtest [--holdout=48] [--db=path]   Evaluate model accuracy");
    console.log(
      "  --backtest --windows=2026-08-15,2026-08-22 [--test-days=7] [--db=path]  Rolling-origin, log vs ADS-B arms"
    );
    console.log("  --cv [--db=path]                        Cross-validate across 24-168h holdouts");
    console.log(
      "  --leg-backtest [--test-days=14] [--until=YYYY-MM-DD] [--db=path]  Per-leg weighting arms on held-out ADS-B draws"
    );
    console.log("  --predict=UA4680 [--db=path]            Predict one flight");
    console.log("  --sweep [--db=path]                     Hyperparameter search (priorStrength)");
  }
}
