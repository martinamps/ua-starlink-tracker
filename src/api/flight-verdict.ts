/**
 * Shared FR24 tail-lookup fallback for check-flight surfaces.
 *
 * When upcoming_flights has no row for a flight+date (we only track Starlink
 * tails there), this asks FR24 fetchBy=flight for the actual tail registration
 * and resolves a Starlink verdict from our own tables. Used by both
 * /api/check-flight and MCP check_flight so the two surfaces converge.
 */

import { OBSERVED_WIFI_SOURCES } from "../airlines/registry";
import type { AssignmentLogRow } from "../database/assignment-log";
import type { ScopedReader } from "../database/reader";
import { type ShopExitFacts, shopExitFactsOf } from "../database/shop-exit";
import { inLookupWindow, unixNow } from "../database/sql/windows";
import {
  COUNTERS,
  type LookupCaller,
  type LookupShedReason,
  flightAirlineTag,
  metrics,
  normalizeLookupCaller,
  normalizeLookupShedReason,
} from "../observability";
import { icaoToIata, matchesLocalDate } from "../utils/airport-tz";
import { flyingOrder } from "../utils/leg-order";
import { warn } from "../utils/logger";
import { isAirportCode, isRegistration, plainTypeName } from "../utils/outside-text";
import { memoPromise } from "../utils/ttl-cache";
import {
  FR24_QUEUE_SHED_MESSAGE,
  FlightRadar24API,
  type FlightRoute,
  Fr24UnavailableError,
  MIN_REQUEST_INTERVAL,
  dayGapOf,
  lastFr24SlotOwner,
  resetFr24SlotClock,
  setDayGap,
} from "./flightradar24-api";
import type { DayGap } from "./fr24-listing";
import {
  LookupBudget,
  NO_STANDING,
  SHARED_RESERVE,
  currentLookupAsker,
  leavesSharedReserve,
  lookupAllowance,
  queueReachMs,
} from "./lookup-budget";

const fr24 = new FlightRadar24API();
type Assignment = Awaited<ReturnType<FlightRadar24API["getFlightAssignments"]>>;
type AssignmentFetcher = (
  flightNumber: string,
  targetDateUnix: number,
  /** How long this lookup may wait for a queue place (queueReachMs). */
  maxWaitMs: number,
  /** Set for a lookup that first waits its turn (claimFr24SlotInTurn): how long. */
  turnMs?: number
) => Promise<Assignment>;

// Request path: no inline retry, since a throttled FR24 answers again minutes
// later, not after a 30s sleep the caller is stuck waiting on. Likewise no deep
// queue: slots are 2s apart and the bucket admits a burst of 15, so uncapped the
// last of a burst (plus any slots the background jobs hold) waits ~30s — past
// the extension's 10s fetch timeout. Two slots of wait, for three flights asked
// together: the first goes now, the second waits 2s, the third 4s. With one
// slot the third was shed (636 of 3,837 lookups, 18-24 Nov 2026). The wait is
// longer; the slots stay 2s apart, so FR24 is asked no more often. Our
// extension keeps asking three together, and waits its turn instead
// (lookup-budget.ts, EXTENSION_ALLOWANCE).
export const FR24_REQUEST_MAX_QUEUE_MS = 2 * MIN_REQUEST_INTERVAL;
// Wait and fetch together end inside this, so the answer still beats the
// extension's 10s timeout (FETCH_TIMEOUT_MS, chrome-extension/background.js)
// with 1s left for the trip there and back: a lookup that waited the full 4s
// has 5s to fetch (FR24 answers in 2.1s at p99), one that waited nothing
// keeps the usual 8s. An extension lookup that waited its whole turn (6s, then
// 2s for its place) has 1s; FR24 answers at least 98% of the updater's
// lookups within that. tests/flight-verdict-budget.test.ts pins the sums.
export const FR24_REQUEST_DEADLINE_MS = 9000;
const defaultFetcher: AssignmentFetcher = (flightNumber, targetDateUnix, maxWaitMs, turnMs) =>
  fr24.getFlightAssignments(flightNumber, targetDateUnix, {
    maxRetries: 0,
    maxWaitMs,
    turnMs,
    deadlineMs: FR24_REQUEST_DEADLINE_MS,
  });
let fetchAssignments: AssignmentFetcher = defaultFetcher;

// Test seam as a setter (not an injected param) because the cache is already
// module-global: a swapped fetcher must clear it or stale entries leak across.
// null restores the default.
export function setAssignmentFetcher(fetcher: AssignmentFetcher | null): void {
  fetchAssignments = fetcher ?? defaultFetcher;
  assignmentCache.clear();
  resetFr24RequestGuards();
}

const ASSIGNMENT_CACHE_TTL = 3600;
const assignmentCache = memoPromise<Assignment>({ ttlSec: ASSIGNMENT_CACHE_TTL, maxEntries: 500 });
// Lookups that wait their turn (LookupAllowance.turnMs) and may be refused after it.
const inTurn = new WeakSet<Promise<Assignment>>();
// During an outage, replay the rejection briefly instead of re-running the
// full retry ladder on every request.
export const ASSIGNMENT_FAILURE_TTL = 60;
// FR24 publishes a tail close to departure, so an empty answer for a flight
// hours away is asked again after a minute; far out, it is kept for longer.
export const ASSIGNMENT_EMPTY_TTL = 600;
export const ASSIGNMENT_EMPTY_NEAR_TTL = 60;
export const ASSIGNMENT_EMPTY_CACHE_MIN_LEAD = 6 * 3600;

export function cachedFlightAssignments(
  flightNumber: string,
  targetDateUnix: number,
  nowSec = unixNow(),
  callerOverride?: LookupCaller
): Promise<Assignment> {
  const key = `${flightNumber}:${Math.floor(targetDateUnix / 86400)}`;
  const now = nowSec;
  // Joining a lookup already under way costs a caller nothing; only a lookup
  // of its own counts against its share.
  const asker = currentLookupAsker();
  const caller = callerOverride ?? asker?.caller ?? "other";
  const shareKey = asker?.key ?? null;
  const allowance = lookupAllowance(caller);
  const cached = assignmentCache.get(key, now);
  if (cached && (allowance.turnMs || !inTurn.has(cached))) return cached;
  // A person goes before the extension's line, so one who joined a lookup in
  // it is not refused with it: they ask for themselves.
  if (cached) {
    return cached.catch((err) => {
      if (!isQueueShed(err)) throw err;
      return cachedFlightAssignments(flightNumber, targetDateUnix, now, callerOverride);
    });
  }

  // Read before the claim: what this caller already holds and has taken,
  // and whether it is held for a refusal, decide how far into the queue this
  // lookup may reach.
  const standing =
    shareKey === null
      ? NO_STANDING
      : {
          ...lookupBudget.standing(shareKey, allowance, now),
          held: lookupBudget.held(shareKey, now, lastFr24SlotOwner() === shareKey),
        };
  if (shareKey !== null && !lookupBudget.take(shareKey, allowance, now)) {
    countShed(flightNumber, "budget", caller);
    return Promise.reject(new Fr24UnavailableError("shed: budget"));
  }
  const maxWaitMs = queueReachMs(
    allowance,
    standing,
    FR24_REQUEST_MAX_QUEUE_MS,
    MIN_REQUEST_INTERVAL
  );
  const settleShare = (asked: boolean) => {
    if (shareKey !== null) lookupBudget.settle(shareKey, { asked });
  };

  const shed = fr24RequestShedReason(now, leavesSharedReserve(standing));
  if (shed) {
    settleShare(false);
    if (shed === "reserve" && shareKey !== null) lookupBudget.refusedAtReserve(shareKey, now);
    const reason = shed === "reserve" ? "bucket" : shed;
    countShed(flightNumber, reason, caller);
    return Promise.reject(new Fr24UnavailableError(`shed: ${reason}`));
  }

  let promise: Promise<Assignment>;
  try {
    const { turnMs } = allowance;
    promise = fetchAssignments(flightNumber, targetDateUnix, maxWaitMs, turnMs).then((raw) => {
      const legs = readableLegs(raw);
      fetchedAt.set(legs, now);
      return legs;
    });
  } catch (err) {
    settleShare(true);
    throw err;
  }
  if (allowance.turnMs) inTurn.add(promise);
  // A failure replays briefly instead of re-running the retry ladder per
  // request. A queue shed never reached FR24, so there is no outage to replay:
  // the next ask may find a free slot. An empty answer near departure is
  // kept for a minute only, since FR24 publishes the tail close to it.
  assignmentCache.set(key, promise, now, (s) => {
    if (!s.ok) return isQueueShed(s.error) ? 0 : ASSIGNMENT_FAILURE_TTL;
    if (s.value.length > 0) return ASSIGNMENT_CACHE_TTL;
    return targetDateUnix - now > ASSIGNMENT_EMPTY_CACHE_MIN_LEAD
      ? ASSIGNMENT_EMPTY_TTL
      : ASSIGNMENT_EMPTY_NEAR_TTL;
  });
  // Counted once FR24 was actually asked: a queue shed refunds its token.
  const countLookup = () =>
    metrics.increment(COUNTERS.FR24_LOOKUP, {
      airline: flightAirlineTag(flightNumber),
    });
  promise.then(
    () => {
      settleShare(true);
      countLookup();
      fr24ThrottleStreak = 0;
    },
    (err) => {
      if (isQueueShed(err)) {
        settleShare(false);
        if (shareKey !== null)
          lookupBudget.refused(
            shareKey,
            now,
            standing.held ? { lastSlotOwner: lastFr24SlotOwner() } : undefined
          );
        refundFr24Token();
        // Requests that joined this promise are not counted: one FR24 slot
        // was refused, and the tag names who asked for it.
        countShed(flightNumber, "queue", caller);
        return;
      }
      settleShare(true);
      countLookup();
      if (isFr24Throttle(err)) openFr24Breaker(now);
      // Logged here — where the failure is PRODUCED — not in the consumer.
      // A rejection is cached for ASSIGNMENT_FAILURE_TTL and replayed to every
      // request in that window, and concurrent requests all await this same
      // promise, so logging at the consumer produced 3-4 identical lines per
      // real failure (observed: three at the same millisecond). This handler
      // runs exactly once per actual fetch.
      warn(`FR24 assignment lookup failed for ${flightNumber}; degrading to prediction path`, err);
    }
  );
  return promise;
}

/** A leg that named an aircraft we could not read, kept by departure alone. */
interface UnreadLeg {
  origin: string;
  departure_time: number;
}
const unreadLegs = new WeakMap<Assignment, UnreadLeg[]>();
/** When each cached answer was asked for: what it says was true then, not when it is replayed. */
const fetchedAt = new WeakMap<Assignment, number>();
const unreadCounts = new WeakMap<FallbackSegment[], number>();
// The lookup's own answer behind a set of segments: the legs with no tail yet
// too, which the segments leave out and a route is still read from.
const answerBehind = new WeakMap<FallbackSegment[], Assignment>();

/** What the lookup answered for these segments, so the ask that holds them need not read it again. */
export function lookupAnswerBehind(
  segments: FallbackSegment[] | null | undefined
): Assignment | undefined {
  return segments ? answerBehind.get(segments) : undefined;
}

/** The segments but those `off` names, with what the lookup said beside them. */
export function withoutSegments(
  segments: FallbackSegment[],
  off: (s: FallbackSegment) => boolean
): FallbackSegment[] {
  const kept = segments.filter((s) => !off(s));
  unreadCounts.set(kept, unreadCounts.get(segments) ?? 0);
  const answer = answerBehind.get(segments);
  if (answer) answerBehind.set(kept, answer);
  return kept;
}

/**
 * The days the lookup behind these segments lists the number on, before and
 * after the date asked, where its list passes that date and holds no flight on
 * it. Undefined for every other lookup: one that failed, came back empty or
 * stopped short says nothing of the kind.
 */
export function lookupDayGap(segments: FallbackSegment[] | null | undefined): DayGap | undefined {
  const answer = lookupAnswerBehind(segments);
  return answer && dayGapOf(answer);
}

const trimmed = (text: string | null | undefined): string | null =>
  typeof text === "string" ? text.trim() : null;

/**
 * The lookup's strings are an outside service's text, and every reader of the
 * cache prints some of them, so they are checked once here: trimmed, then a
 * leg whose airports aren't shaped like airports is dropped, and a tail that
 * isn't shaped like one is blanked. A leg that named an aircraft and lost it
 * either way is remembered: the flight has an aircraft we know nothing about,
 * which is not the same as no aircraft named yet.
 */
function readableLegs(raw: Assignment): Assignment {
  const legs: Assignment = [];
  const unread: UnreadLeg[] = [];
  for (const a of raw) {
    const tail = trimmed(a.tail_number);
    const origin = trimmed(a.origin);
    const destination = trimmed(a.destination);
    const route = isAirportCode(origin) && isAirportCode(destination);
    const named = isRegistration(tail);
    if (tail && !(named && route)) {
      unread.push({
        origin: isAirportCode(origin) ? origin : "",
        departure_time: a.departure_time,
      });
    }
    if (!route) continue;
    legs.push({
      ...a,
      origin,
      destination,
      tail_number: named ? tail : null,
      aircraft_model: trimmed(a.aircraft_model),
    });
  }
  unreadLegs.set(legs, unread);
  setDayGap(legs, dayGapOf(raw));
  return legs;
}

/**
 * How many aircraft the lookup named for that date and we could not read: a
 * tail or airport that failed its shape check, or a type name that did on a
 * tail whose type we don't hold ourselves. Callers must not answer such a
 * flight as if its aircraft were the one its number usually means.
 */
export function unreadAircraft(segments: FallbackSegment[] | null | undefined): number {
  return (segments && unreadCounts.get(segments)) || 0;
}

// Request-path FR24 guards, separate from the background updater's own
// breaker. Scripted enumeration (173 sequential flight numbers in 30 min on
// 2026-09-06) got FR24 throttling the shared session and stalled the updater;
// a shed request degrades to the prediction path exactly like an FR24 outage.
export const FR24_REQUEST_BUCKET_PER_MIN = 15;
export const FR24_BREAKER_BASE_SEC = 5 * 60;
export const FR24_BREAKER_MAX_SEC = 30 * 60;

let fr24Tokens = FR24_REQUEST_BUCKET_PER_MIN;
let fr24TokensAt = 0;
let fr24ThrottledUntil = 0;
let fr24ThrottleStreak = 0;
const lookupBudget = new LookupBudget();

function countShed(
  flightNumber: string,
  reason: LookupShedReason,
  caller: LookupCaller,
  type: "assignments" | "routes" = "assignments"
): void {
  metrics.increment(COUNTERS.VENDOR_REQUEST, {
    vendor: "fr24",
    type,
    status: "shed",
    reason: normalizeLookupShedReason(reason),
    caller: normalizeLookupCaller(caller),
    airline: flightAirlineTag(flightNumber),
  });
}

// The slot clock too: a stand-in that claimed slots on a faked clock left it
// years ahead, and every real lookup after it was shed unseen as "queue".
function resetFr24RequestGuards(): void {
  resetFr24SlotClock();
  fr24Tokens = FR24_REQUEST_BUCKET_PER_MIN;
  fr24TokensAt = 0;
  fr24ThrottledUntil = 0;
  fr24ThrottleStreak = 0;
  lookupBudget.clear();
}

// "reserve": tokens were left, all of them kept for callers arriving
// (SHARED_RESERVE). Read and counted as the bucket's refusal.
function fr24RequestShedReason(
  nowSec: number,
  leavesReserve: boolean
): "breaker" | "bucket" | "reserve" | null {
  if (nowSec < fr24ThrottledUntil) return "breaker";
  const elapsed = Math.max(0, nowSec - fr24TokensAt);
  fr24Tokens = Math.min(
    FR24_REQUEST_BUCKET_PER_MIN,
    fr24Tokens + (elapsed * FR24_REQUEST_BUCKET_PER_MIN) / 60
  );
  // Never backwards: a caller holding an older reading (one that awaited a
  // lookup first) would otherwise hand the next caller the same refill twice.
  fr24TokensAt = Math.max(fr24TokensAt, nowSec);
  if (fr24Tokens < 1) return "bucket";
  if (leavesReserve && fr24Tokens < 1 + SHARED_RESERVE) return "reserve";
  fr24Tokens -= 1;
  return null;
}

// A queue shed never reached FR24, so it must not drain the budget that
// later misses need.
function refundFr24Token(): void {
  fr24Tokens = Math.min(FR24_REQUEST_BUCKET_PER_MIN, fr24Tokens + 1);
}

function isQueueShed(err: unknown): boolean {
  return err instanceof Error && err.message === FR24_QUEUE_SHED_MESSAGE;
}

// FR24 throttles a busy session with bare 400s as well as 402/429.
function isFr24Throttle(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /(?:^|\D)(400|402|429)$/.test(message);
}

function openFr24Breaker(nowSec: number): void {
  // Concurrent lookups already in flight when the first throttle lands are one
  // throttle event, not N consecutive ones escalating the backoff.
  if (nowSec < fr24ThrottledUntil) return;
  const backoff = Math.min(FR24_BREAKER_MAX_SEC, FR24_BREAKER_BASE_SEC * 2 ** fr24ThrottleStreak);
  fr24ThrottleStreak++;
  fr24ThrottledUntil = Math.max(fr24ThrottledUntil, nowSec + backoff);
  warn(`FR24 throttled the request path; shedding live lookups for ${backoff / 60} min`);
}

type RouteFetcher = (
  flightNumber: string,
  targetDateUnix?: number,
  /** How long this lookup may wait for a queue place. */
  maxWaitMs?: number
) => Promise<FlightRoute[]>;
const defaultRouteFetcher: RouteFetcher = (
  flightNumber,
  targetDateUnix,
  maxWaitMs = FR24_REQUEST_MAX_QUEUE_MS
) =>
  fr24.getFlightRoutes(flightNumber, targetDateUnix, {
    maxWaitMs,
    deadlineMs: FR24_REQUEST_DEADLINE_MS,
  });
let fetchRoutes: RouteFetcher = defaultRouteFetcher;

/** Test seam; null restores the default. Resets the shared guards like setAssignmentFetcher. */
export function setRouteFetcher(fetcher: RouteFetcher | null): void {
  fetchRoutes = fetcher ?? defaultRouteFetcher;
  resetFr24RequestGuards();
}

/**
 * The route lookup's airports are the same outside text as the tail lookup's,
 * printed in MCP's table of other flights and stored in flight_routes, so they
 * get readableLegs' check: trimmed, and a route without two airport codes
 * dropped. Trimming can make two routes one; the first, the earliest, stays.
 */
function readableRoutes(raw: FlightRoute[]): FlightRoute[] {
  const seen = new Set<string>();
  const out: FlightRoute[] = [];
  for (const r of raw) {
    const origin = trimmed(r.origin);
    const destination = trimmed(r.destination);
    if (!isAirportCode(origin) || !isAirportCode(destination)) continue;
    const key = `${origin}-${destination}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...r, origin, destination });
  }
  return out;
}

/**
 * MCP's route lookup by flight number, behind the same request-path guards as
 * the tail lookup: the caller's own share, the shared bucket, the breaker and
 * a bounded queue wait. It once called FR24 with none of them, so a tool
 * walking flight numbers reached the vendor past every limit the tail lookup
 * keeps. null = a guard said no and FR24 was not asked; the caller answers
 * from stored routes. An FR24 failure is [] (asked, nothing usable).
 */
export async function guardedFlightRoutes(
  flightNumber: string,
  targetDateUnix: number | undefined,
  nowSec = unixNow()
): Promise<FlightRoute[] | null> {
  const asker = currentLookupAsker();
  const caller = asker?.caller ?? "other";
  const shareKey = asker?.key ?? null;
  // The whole queue, as before, unless its address is held for a refusal;
  // read before the claim. What it has taken decides only whether it leaves
  // the shared bucket's reserve.
  const held =
    shareKey !== null && lookupBudget.held(shareKey, nowSec, lastFr24SlotOwner() === shareKey);
  const maxWaitMs = queueReachMs(
    lookupAllowance(caller),
    { ...NO_STANDING, held },
    FR24_REQUEST_MAX_QUEUE_MS,
    MIN_REQUEST_INTERVAL
  );
  const leavesReserve =
    shareKey !== null &&
    leavesSharedReserve({
      ...lookupBudget.standing(shareKey, lookupAllowance(caller), nowSec),
      held,
    });
  if (shareKey !== null && !lookupBudget.take(shareKey, lookupAllowance(caller), nowSec)) {
    countShed(flightNumber, "budget", caller, "routes");
    return null;
  }
  const settleShare = (asked: boolean) => {
    if (shareKey !== null) lookupBudget.settle(shareKey, { asked });
  };

  const shed = fr24RequestShedReason(nowSec, leavesReserve);
  if (shed) {
    settleShare(false);
    if (shed === "reserve" && shareKey !== null) lookupBudget.refusedAtReserve(shareKey, nowSec);
    countShed(flightNumber, shed === "reserve" ? "bucket" : shed, caller, "routes");
    return null;
  }

  try {
    const routes = readableRoutes(await fetchRoutes(flightNumber, targetDateUnix, maxWaitMs));
    settleShare(true);
    fr24ThrottleStreak = 0;
    return routes;
  } catch (err) {
    if (isQueueShed(err)) {
      settleShare(false);
      if (shareKey !== null)
        lookupBudget.refused(
          shareKey,
          nowSec,
          held ? { lastSlotOwner: lastFr24SlotOwner() } : undefined
        );
      refundFr24Token();
      countShed(flightNumber, "queue", caller, "routes");
      return null;
    }
    settleShare(true);
    // Read after the fetch: the breaker runs from when FR24 refused, not from
    // when the lookup began up to a deadline earlier.
    if (isFr24Throttle(err)) openFr24Breaker(unixNow());
    warn(`FR24 route lookup failed for ${flightNumber}; answering from stored routes`, err);
    return [];
  }
}

export type SegmentConfidence = "verified" | "spreadsheet" | "disputed" | "negative" | "unknown";

export interface FallbackSegment {
  tail_number: string;
  aircraft_model: string | null;
  origin: string;
  destination: string;
  departure_time: number;
  arrival_time: number;
  hasStarlink: boolean | null;
  confidence: SegmentConfidence;
  verified_wifi?: string | null;
  verified_at?: number | null;
  operated_by?: string | null;
  fleet_type?: string | null;
  /** A first-read count that waits for its next read (database/first-read.ts). */
  first_read_at?: number | null;
  /** Since when the community sheet lists an unverified plane (listedSinceSql). */
  listed_since?: number | null;
  /** The exit a shop-exit count stands on (sql/equipped.ts, evidence 7). */
  shop_exit?: ShopExitFacts | null;
}

/**
 * Resolve a Starlink verdict for one FR24-reported tail using our own tables.
 * No network — pure DB lookup. Exported separately so it can be tested without
 * hitting FR24.
 */
export function resolveTailVerdict(
  scope: ScopedReader,
  tail: string,
  nowSec = unixNow(),
  /** False for a replay of a logged sighting: reading a page must not move a
   * tail up the queue of checks against the airline's own site. */
  requeue = true
): TailVerdict {
  // The tail was found on one of the scope's flights, so it may be an
  // operating partner's: a listed Hawaiian A330 on an Alaska number.
  const reader: ScopedReader["assignedTails"] = requeue
    ? scope.assignedTails
    : { ...scope.assignedTails, bumpDiscoveryPriority: () => {} };
  const sp = reader.getStarlinkPlaneByTail(tail);

  if (sp) {
    const base = { aircraft_model: sp.Aircraft, operated_by: sp.OperatedBy, fleet_type: sp.fleet };
    // "verified" is reserved for actually-observed wifi evidence. Type-derived
    // sources (alaska-json/qatar equipment inference) may still settle the
    // verdict, but at the spreadsheet/'likely' tier — a type rule must never
    // wear the same label as a united.com-observed banner.
    const observed = reader.computeWifiConsensus(tail, {
      sources: OBSERVED_WIFI_SOURCES,
      asSwept: true,
    });
    if (observed.verdict === "Starlink") {
      return { hasStarlink: true, confidence: "verified", ...base };
    }
    // The one ranking's evidence 7: a shop exit outranks a reading of another
    // provider, and is never "verified".
    const exit = shopExitFactsOf(sp);
    if (exit) return { hasStarlink: true, confidence: "spreadsheet", shop_exit: exit, ...base };
    const consensus =
      observed.verdict !== null ? observed : reader.computeWifiConsensus(tail, { asSwept: true });
    if (consensus.verdict === "Starlink") {
      return { hasStarlink: true, confidence: "spreadsheet", ...base };
    }
    if (consensus.verdict !== null) {
      return { hasStarlink: false, confidence: "disputed", ...base };
    }
    // Consensus unsettled: a settled negative in united_fleet (the verifier's
    // direct observation) outranks the spreadsheet listing.
    const uf = reader.getFleetEntryByTail(tail);
    if (uf?.starlink_status === "negative") {
      return negativeTailVerdict(reader, tail, uf, nowSec, "disputed", base);
    }
    // The settle that stands, as the count and the plane's own page read it.
    if (sp.verified === 1) return { hasStarlink: true, confidence: "verified", ...base };
    // A listing that doesn't count yet says nothing of the plane either way.
    if (sp.held === 1) return { hasStarlink: null, confidence: "unknown", ...base };
    return {
      hasStarlink: true,
      confidence: "spreadsheet",
      first_read_at: uf?.first_read_counted_at ?? null,
      listed_since: sp.listed_since,
      ...base,
    };
  }

  const uf = reader.getFleetEntryByTail(tail);

  if (uf?.starlink_status === "confirmed") {
    // Same tier rule as the sp branch above: alaska-verifier writes
    // type-derived 'confirmed' (registry typeDeterministicWifi), so without
    // observed-wifi evidence this is a type rule, not a united.com banner.
    const observed = reader.computeWifiConsensus(tail, { sources: OBSERVED_WIFI_SOURCES });
    return {
      hasStarlink: true,
      confidence: observed.verdict === "Starlink" ? "verified" : "spreadsheet",
    };
  }
  if (uf?.starlink_status === "negative") {
    return negativeTailVerdict(reader, tail, uf, nowSec, "negative");
  }
  reader.bumpDiscoveryPriority(tail);
  return { hasStarlink: null, confidence: "unknown" };
}

interface TailVerdict {
  hasStarlink: boolean | null;
  confidence: SegmentConfidence;
  aircraft_model?: string | null;
  operated_by?: string | null;
  fleet_type?: string | null;
  verified_wifi?: string | null;
  verified_at?: number | null;
  first_read_at?: number | null;
  listed_since?: number | null;
  shop_exit?: ShopExitFacts | null;
}

/** Shared united_fleet-negative verdict: re-queue stale settles for discovery. */
function negativeTailVerdict(
  reader: ScopedReader["assignedTails"],
  tail: string,
  uf: { verified_wifi: string | null; verified_at: number | null },
  nowSec: number,
  confidence: SegmentConfidence,
  base: Partial<TailVerdict> = {}
): TailVerdict {
  const stale = uf.verified_at && nowSec - uf.verified_at > 7 * 86400;
  if (stale) reader.bumpDiscoveryPriority(tail);
  return {
    hasStarlink: false,
    confidence,
    verified_wifi: uf.verified_wifi,
    verified_at: uf.verified_at,
    ...base,
  };
}

/**
 * How long a logged sighting is read back as the aircraft on its departure.
 * Search engines and assistants keep a page as sent, and few dates are looked
 * up twice in an hour: read back for the lookup cache's hour only, a page
 * went on saying "we don't have the aircraft assignment yet" while the log,
 * and the calendar feed reading it, named the plane. A day keeps the plane
 * FR24 last named, printed with the time it was seen. A swap onto a listed
 * plane reaches the schedule, which answers first, and a reader with a
 * browser gets a lookup of their own: the page's script re-asks whenever its
 * answer is a read-back.
 */
export const STORED_SIGHTING_MAX_AGE_SEC = 24 * 3600;

const storedAsOf = new WeakMap<FallbackSegment[], number>();

/** When the oldest sighting behind a stored answer was made; undefined for a live lookup's. */
export function storedSightingAsOf(segments: FallbackSegment[] | null | undefined) {
  return segments ? storedAsOf.get(segments) : undefined;
}

/**
 * What an earlier lookup found on the flight that date, read back from the
 * assignment log for an answer that may make no lookup of its own (a page's
 * first paint). It names only aircraft the flight updater does not track: a
 * tracked tail is answered from the schedule, so here the schedule is passed
 * in as `scheduled`, and a tracked tail it no longer holds has moved off.
 *
 * All or nothing. Each departure the log holds for the date must end in a
 * sighting that still counts: the newest tail logged on it, not withdrawn by a
 * later lookup, seen within STORED_SIGHTING_MAX_AGE_SEC, with both its times.
 * One departure that fails, an aircraft the last lookup could not read, or a
 * tail that would answer yes, and the answer is null: the caller says what it
 * said before this existed. A yes from a tail the updater does not track has
 * nothing to correct it between lookups, so it is never replayed.
 *
 * But a leg that left with a listed plane (leftOnListed) is why the schedule
 * dropped it. That yes stands on its own, however long ago the plane was last
 * read, and the date's other legs are told beside it.
 */
export function storedTailSightings(
  reader: ScopedReader,
  variants: readonly string[],
  date: string,
  startOfDay: number,
  endOfDay: number,
  scheduled: ReadonlySet<string>,
  nowSec = unixNow(),
  dayLog: () => readonly AssignmentLogRow[] = () => reader.getAssignmentHistory(variants, date)
): FallbackSegment[] | null {
  if (!inLookupWindow(startOfDay, endOfDay, nowSec)) return null;
  const history = dayLog();
  if (history.length === 0 || reader.hasUnreadAircraft(variants, date)) return null;

  const newest = new Map<string, (typeof history)[number]>();
  for (const r of history) {
    const key = icaoToIata(r.departure_airport);
    const cur = newest.get(key);
    if (
      !cur ||
      r.last_seen > cur.last_seen ||
      (r.last_seen === cur.last_seen && r.first_seen > cur.first_seen)
    ) {
      newest.set(key, r);
    }
  }

  const segments: FallbackSegment[] = [];
  let asOf = nowSec;
  let open = false;
  let flewWithStarlink = false;
  for (const [departure, r] of newest) {
    const listed = reader.assignedTails.getStarlinkPlaneByTail(r.tail_number) !== null;
    if (listed && scheduled.has(storedSightingKey(departure, r.tail_number))) continue;
    if (
      r.withdrawn_at ||
      r.departure_time === null ||
      r.arrival_time === null ||
      !r.arrival_airport ||
      (!r.departed_at && nowSec - r.last_seen > STORED_SIGHTING_MAX_AGE_SEC)
    ) {
      open = true;
      continue;
    }
    const v = resolveTailVerdict(reader, r.tail_number, nowSec, false);
    if (listed ? !leftOnListed(r, v.hasStarlink) : v.hasStarlink === true) {
      open = true;
      continue;
    }
    if (v.hasStarlink === true) flewWithStarlink = true;
    segments.push({
      tail_number: r.tail_number,
      aircraft_model:
        v.aircraft_model ||
        reader.assignedTails.getFleetEntryByTail(r.tail_number)?.aircraft_type ||
        null,
      origin: r.departure_airport,
      destination: r.arrival_airport,
      departure_time: r.departure_time,
      arrival_time: r.arrival_time,
      hasStarlink: v.hasStarlink,
      confidence: v.confidence,
      verified_wifi: v.verified_wifi,
      verified_at: v.verified_at,
      operated_by: v.operated_by,
      fleet_type: v.fleet_type,
      ...(v.hasStarlink === true
        ? { first_read_at: v.first_read_at, listed_since: v.listed_since, shop_exit: v.shop_exit }
        : {}),
    });
    asOf = Math.min(asOf, Math.max(r.last_seen, r.departed_at ?? 0));
  }
  if (segments.length === 0 || (open && !flewWithStarlink)) return null;
  segments.sort(flyingOrder);
  storedAsOf.set(segments, asOf);
  return segments;
}

/**
 * Did the leg leave on this listed plane, which is why the schedule dropped it?
 * Only where we knew then what we say now: a plane fitted since turns no flight
 * it flew into a yes.
 */
const leftOnListed = (
  r: { departed_at?: number | null; starlink: number | null },
  hasStarlink: boolean | null
): boolean => Boolean(r.departed_at) && r.starlink !== null && (r.starlink === 1) === hasStarlink;

/** A departure and the tail on it, spelled one way for the log and the schedule. */
export const storedSightingKey = (departureAirport: string, tail: string) =>
  `${icaoToIata(departureAirport)}|${tail}`;

/**
 * FR24 reverse-lookup fallback. Returns null when the date is outside FR24's
 * useful window (~24h past to ~3d future), [] when in-window but FR24 found no
 * tail-assigned legs on the queried local date, otherwise one FallbackSegment
 * per leg. Legs are matched on the origin airport's local date, falling back
 * to the [startOfDay, endOfDay) UTC window for unmapped airports.
 *
 * Throws when FR24 itself is unavailable — callers must degrade to the
 * prediction path, not a confident no.
 */
export async function lookupFlightTailVerdict(
  reader: ScopedReader,
  normalizedFlightNumber: string,
  date: string,
  startOfDay: number,
  endOfDay: number,
  nowSec = unixNow(),
  caller?: LookupCaller
): Promise<FallbackSegment[] | null> {
  if (!inLookupWindow(startOfDay, endOfDay, nowSec)) return null;

  const assignments = await cachedFlightAssignments(
    normalizedFlightNumber,
    startOfDay + 43200,
    nowSec,
    caller
  );
  const segments: FallbackSegment[] = [];
  const onDate = (a: UnreadLeg) =>
    matchesLocalDate(date, a.origin, a.departure_time, startOfDay, endOfDay);
  let unread = (unreadLegs.get(assignments) ?? []).filter(onDate).length;
  const untyped = new Set<Assignment[number]>();

  for (const a of assignments) {
    // readableLegs has checked the airports, and blanked a tail that isn't one.
    if (!a.tail_number || !onDate(a)) continue;

    const v = resolveTailVerdict(reader, a.tail_number, nowSec);
    const aircraftModel = v.aircraft_model || plainTypeName(a.aircraft_model);
    // The type name was there and unprintable. Our own fleet list's type
    // for the tail stands in for it downstream; with neither, the aircraft
    // is one we can't place.
    const ownType = () => reader.assignedTails.getFleetEntryByTail(a.tail_number ?? "");
    if (!aircraftModel && a.aircraft_model && !ownType()?.aircraft_type) {
      unread++;
      untyped.add(a);
    }
    segments.push({
      tail_number: a.tail_number,
      aircraft_model: aircraftModel,
      origin: a.origin,
      destination: a.destination,
      departure_time: a.departure_time,
      arrival_time: a.arrival_time,
      hasStarlink: v.hasStarlink,
      confidence: v.confidence,
      verified_wifi: v.verified_wifi,
      verified_at: v.verified_at,
      operated_by: v.operated_by,
      fleet_type: v.fleet_type,
      ...(v.first_read_at ? { first_read_at: v.first_read_at } : {}),
      ...(v.listed_since != null ? { listed_since: v.listed_since } : {}),
      ...(v.shop_exit ? { shop_exit: v.shop_exit } : {}),
    });
  }

  // The log goes by when the lookup was fetched: replayed from the cache, it
  // must not outrank what a newer lookup of another date has since logged.
  const asOf = fetchedAt.get(assignments) ?? nowSec;
  reader.noteLookupCancellations(normalizedFlightNumber, assignments, asOf);
  // Before the log: a tail the lookup still names is seen again just below.
  reader.withdrawUnreturnedSightings(
    normalizedFlightNumber,
    [
      ...assignments,
      ...(unreadLegs.get(assignments) ?? []).map((u) => ({ ...u, tail_number: null })),
    ],
    asOf
  );
  reader.noteUnreadAircraft(
    normalizedFlightNumber,
    [
      // An untyped leg is marked too: the stored answers (predict, the hub)
      // would otherwise read its logged tail as the band's own aircraft.
      ...assignments.map((a) => ({ ...a, unread: untyped.has(a) })),
      ...(unreadLegs.get(assignments) ?? []).map((u) => ({ ...u, unread: true })),
    ],
    asOf
  );
  // The flag is read from the tables now, whenever the lookup was fetched.
  if (segments.length > 0) {
    reader.logResolvedAssignments(normalizedFlightNumber, segments, asOf, nowSec);
  }
  reader.noteLeftDepartures(normalizedFlightNumber, assignments);
  unreadCounts.set(segments, unread);
  answerBehind.set(segments, assignments);
  return segments;
}
