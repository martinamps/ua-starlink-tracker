/**
 * ADS-B shadow sweep: every few minutes, ask the community ADS-B aggregators
 * which Starlink-equipped tails are airborne and what callsign they're flying,
 * then compare against the FR24-derived upcoming_flights assignments. The
 * comparison is shadow only — delta metrics in Datadog and rows in
 * adsb_observations. The one thing that does reach serving is the
 * adsb_flight_draws rollup: callsign-derived flight-to-tail departures the
 * predictor counts as unbiased tail draws (PREDICTOR_ADSB_DRAWS).
 */

import type { Database } from "bun:sqlite";
import { slotFlightKey } from "../airlines/flight-number";
import { looksLikeValidTailNumber, operatorStoragePrefixes } from "../airlines/registry";
import {
  type AdsbFlightSighting,
  type AdsbGroundSighting,
  countAdsbFlightDraws,
  countPlacedAdsbFlightDraws,
  placeAdsbFlightDraws,
  pruneAdsbFlightDraws,
  stampCachedRoutesFromDraws,
  upsertAdsbFlightDraws,
} from "../database/adsb-flight-draws";
import {
  getFleetTailsWithStatus,
  getMeta,
  recordAdsbSweep,
  recordAirborneSightings,
  setMeta,
} from "../database/database";
import { scheduleReadRow } from "../database/sql/fragments";
import { DAY_SEC } from "../database/sql/windows";
import {
  COUNTERS,
  DISTRIBUTIONS,
  GAUGES,
  metrics,
  normalizeAirlineTag,
  withSpan,
} from "../observability";
import type { AdsbObservationRecord } from "../types";
import { nearestAirport } from "../utils/airport-geo";
import { type JobHandle, startJob } from "../utils/job-runner";
import { debug, info, error as logError, warn } from "../utils/logger";
import { sleep } from "../utils/sleep";

interface AdsbProvider {
  name: string;
  buildUrl: (regs: string[]) => string;
  /** Measured: the feeds 414 past ~100 regs in one URL. */
  maxRegsPerRequest: number;
  /** Gap between this feed's pages within one sweep. */
  pageGapMs: number;
  /** "fleet": every UA tail. "active": only tails in or near the air, for a
   * feed whose allowance can't carry the whole fleet on every sweep. */
  scope: "fleet" | "active";
  /** Requests a day this feed lets us make, and how its day is counted. */
  dailyRequests?: number;
}

// Failover order. adsb.fi carries nearly every sweep. airplanes.live is not
// asked: it answered 403 to all 55 fallback tries from 2 to 14 Dec, and its
// own terms page refuses this server too, so asking it again was only noise
// in its logs. adsb.lol is the backup.
//
// Stated limits, from each feed's own docs (read 15 Dec 2026):
// - adsb.fi (github.com/adsbfi/opendata): 1 request a second on the public
//   endpoints; 400/401/403/404/429 answers count toward a temporary IP block.
// - adsb.lol (adsb.lol/docs/open-data/api): 500 requests a day per IP without
//   a key, in a fixed 24-hour bucket aligned to the Unix epoch; over quota is
//   429 with Retry-After; "sub-day windows allow bursts above the daily rate".
//   It answered 429 to 48 of 55 tries when we paged the whole fleet at 1.1 s,
//   after about 12 pages. So it gets fewer pages (the tails in or near the
//   air), a slower page gap, a daily cap well under 500, and its Retry-After.
const PROVIDERS: AdsbProvider[] = [
  {
    name: "adsb.fi",
    buildUrl: (regs) => `https://opendata.adsb.fi/api/v2/registration/${regs.join(",")}`,
    maxRegsPerRequest: 100,
    pageGapMs: 1100,
    scope: "fleet",
  },
  {
    name: "adsb.lol",
    buildUrl: (regs) => `https://api.adsb.lol/v2/reg/${regs.join(",")}`,
    maxRegsPerRequest: 100,
    pageGapMs: 5000,
    scope: "active",
    // Under the stated 500. The old unpaced fallback sent it an estimated 300
    // or more on 2 Dec alone (about 26 tries at 12-25 pages each).
    dailyRequests: 300,
  },
];

export const ADSB_PROVIDER_NAMES = PROVIDERS.map((p) => p.name);

// The feeds are free community services: we ask under our own name and
// address, never a browser's, so their operators can see who is asking.
const ADSB_CLIENT_USER_AGENT =
  "ua-starlink-tracker (+https://unitedstarlinktracker.com; https://github.com/martinamps/ua-starlink-tracker)";

export const ADSB_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
/** Per-request ceiling. Failover is serial across the providers and each may
 * page through the fleet, so an unbounded request is what let one slow upstream
 * push a whole sweep past its 5-minute interval. */
const PROVIDER_REQUEST_TIMEOUT_MS = 20_000;

export interface AdsbAircraft {
  tail: string;
  hex: string | null;
  callsign: string | null;
  airborne: boolean;
  /** The transponder's own ground state (alt_baro "ground"). Narrower than
   * !airborne, which also covers a target that sent no altitude at all. */
  onGround?: boolean;
  gs: number | null;
  lat: number | null;
  lon: number | null;
  aircraftType: string | null;
}

export interface AdsbSweepStats {
  provider: string;
  requests: number;
  latencyMs: number;
  /** Tails the answering feed was asked about: the whole fleet, or for a
   * backup with scope "active", only the tails in or near the air. */
  tailsQueried: number;
}

/** A feed's own refusal, with how long it asked us to wait, if it said. */
class ProviderHttpError extends Error {
  constructor(
    provider: string,
    readonly status: number,
    readonly retryAfterSec: number | null
  ) {
    super(`${provider} HTTP ${status}`);
  }
}

// All three HTTP-date forms open with a day name. Date.parse alone is too
// lenient: it reads "-1" or "2" as dates in 2001, which came out as no wait.
const HTTP_DATE_RE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? /;

/** Retry-After as seconds from now: delta-seconds or an HTTP date. Null when
 * absent or malformed, so the caller rests the feed its default time. */
export function parseRetryAfter(header: string | null, nowMs: number): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  if (!HTTP_DATE_RE.test(trimmed)) return null;
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

async function queryProvider(
  provider: AdsbProvider,
  tails: string[],
  fetcher: typeof fetch,
  pause: (ms: number) => Promise<void>,
  onRequest: () => void
): Promise<{ aircraft: AdsbAircraft[]; requests: number }> {
  const aircraft: AdsbAircraft[] = [];
  let requests = 0;
  for (let i = 0; i < tails.length; i += provider.maxRegsPerRequest) {
    if (i > 0) await pause(provider.pageGapMs);
    const chunk = tails.slice(i, i + provider.maxRegsPerRequest);
    // Counted before the answer: a request that times out still spent the allowance.
    onRequest();
    requests++;
    const res = await fetcher(provider.buildUrl(chunk), {
      headers: { "User-Agent": ADSB_CLIENT_USER_AGENT, Accept: "application/json" },
      // Without this a hung upstream parked the whole sweep. Failover is serial,
      // so one unresponsive provider could push a sweep past its own interval
      // and then past the 15-minute job watchdog.
      signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new ProviderHttpError(
        provider.name,
        res.status,
        parseRetryAfter(res.headers.get("Retry-After"), Date.now())
      );
    }
    const json = (await res.json()) as { ac?: any[] };
    for (const ac of json.ac ?? []) {
      const tail = typeof ac.r === "string" ? ac.r.trim().toUpperCase() : "";
      if (!tail) continue;
      aircraft.push({
        tail,
        hex: ac.hex ?? null,
        callsign: typeof ac.flight === "string" && ac.flight.trim() ? ac.flight.trim() : null,
        // alt_geom fallback: MLAT/degraded targets can be airborne without alt_baro.
        airborne: ac.alt_baro === "ground" ? false : ac.alt_baro != null || ac.alt_geom != null,
        onGround: ac.alt_baro === "ground",
        gs: typeof ac.gs === "number" ? ac.gs : null,
        lat: typeof ac.lat === "number" ? ac.lat : null,
        lon: typeof ac.lon === "number" ? ac.lon : null,
        aircraftType: typeof ac.t === "string" ? ac.t : null,
      });
    }
  }
  return { aircraft, requests };
}

/** What the sweep remembers about one feed between sweeps and restarts. */
export interface ProviderState {
  /** Unix seconds before which the feed is not asked. */
  restUntil: number;
  /** Failed sweeps in a row on this feed. */
  failures: number;
  /** The feed's own day (floor(unix / 86400)) and requests spent in it. */
  day: number;
  used: number;
}

export interface ProviderLedger {
  read(provider: string): ProviderState;
  write(provider: string, state: ProviderState): void;
  /** Read, change and write back as one step. A sweep the job runner gave up
   * on can still be paging when the next one starts; each writing back the
   * copy it read at its start lost the other's requests from the day's count. */
  update(provider: string, change: (state: ProviderState) => void): void;
}

const FRESH_STATE: ProviderState = { restUntil: 0, failures: 0, day: 0, used: 0 };

export function memoryLedger(): ProviderLedger {
  const states = new Map<string, ProviderState>();
  const read = (provider: string) => ({ ...(states.get(provider) ?? FRESH_STATE) });
  const write = (provider: string, state: ProviderState) => void states.set(provider, { ...state });
  return {
    read,
    write,
    update(provider, change) {
      const state = read(provider);
      change(state);
      write(provider, state);
    },
  };
}

/** Kept in meta: the server restarts many times a day, and a rest or a day's
 * count that a restart forgot would send a feed the requests it asked us not to. */
export function metaLedger(db: Database): ProviderLedger {
  const key = (provider: string) => `adsbProvider:${provider}`;
  const ledger: ProviderLedger = {
    read(provider) {
      const raw = getMeta(db, key(provider), "UA");
      if (!raw) return { ...FRESH_STATE };
      try {
        const parsed = JSON.parse(raw) as Partial<ProviderState>;
        const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
        return {
          restUntil: num(parsed.restUntil),
          failures: num(parsed.failures),
          day: num(parsed.day),
          used: num(parsed.used),
        };
      } catch {
        return { ...FRESH_STATE };
      }
    },
    write: (provider, state) => setMeta(db, key(provider), JSON.stringify(state), "UA"),
    update(provider, change) {
      db.transaction(() => {
        const state = ledger.read(provider);
        change(state);
        ledger.write(provider, state);
      }).immediate();
    },
  };
  return ledger;
}

/** One request spent, in the feed's day as of now. */
function spendRequest(state: ProviderState, nowSec: number) {
  const day = Math.floor(nowSec / DAY_SEC);
  if (state.day !== day) {
    state.day = day;
    state.used = 0;
  }
  state.used++;
}

// A feed that fails this many sweeps in a row rests for 30 minutes, so an
// outage isn't asked every 5 minutes. Per feed, not per sweep: the old
// whole-sweep pause also stopped the backup that would have covered it.
const PROVIDER_OUTAGE_FAILURES = 3;
const PROVIDER_OUTAGE_REST_SEC = 30 * 60;
/** A 429 with no Retry-After rests the feed this long. */
const PROVIDER_DEFAULT_RETRY_SEC = 30 * 60;
/** Longer than adsb.lol's whole day bucket: past this a Retry-After is a fault. */
const PROVIDER_MAX_RETRY_SEC = 25 * 3600;

export interface AdsbSweepOptions {
  /** The tails in or near the air, for a feed with scope "active". */
  activeTails?: () => string[];
  ledger?: ProviderLedger;
  nowMs?: () => number;
  pause?: (ms: number) => Promise<void>;
}

/** Every feed was resting or over its day's allowance: nothing was asked. */
export class AdsbSweepSkipped extends Error {}

/** One full sweep with provider failover. */
export async function sweepAdsbProviders(
  tails: string[],
  fetcher: typeof fetch = fetch,
  airlineTag = "unmapped",
  opts: AdsbSweepOptions = {}
): Promise<{ aircraft: AdsbAircraft[]; stats: AdsbSweepStats }> {
  const ledger = opts.ledger ?? memoryLedger();
  const nowMs = opts.nowMs ?? Date.now;
  const pause = opts.pause ?? sleep;
  let lastErr: unknown = null;
  let asked = 0;
  // Timed around the whole failover, not around the winning provider. The old
  // placement reported only the successful attempt, so a sweep that burned two
  // provider timeouts before succeeding reported the last leg's few seconds —
  // p95 read 22.9s while the real sweep span was 319.8s, past its own interval.
  // A span is read on the monotonic clock: the wall clock can step mid-sweep.
  const started = performance.now();
  for (const provider of PROVIDERS) {
    const state = ledger.read(provider.name);
    const nowSec = Math.floor(nowMs() / 1000);
    if (state.restUntil > nowSec) {
      debug(`adsb-sweep: ${provider.name} resting for ${state.restUntil - nowSec}s more`);
      continue;
    }
    let ask = tails;
    if (provider.scope === "active" && opts.activeTails) {
      ask = opts.activeTails();
      // Nothing in or near the air by the schedule or the last sweeps. The
      // whole fleet in its place was about 17 pages of a 300-a-day allowance.
      if (ask.length === 0) {
        debug(`adsb-sweep: no tails in or near the air; ${provider.name} not asked`);
        continue;
      }
    }
    if (provider.dailyRequests !== undefined) {
      const used = state.day === Math.floor(nowSec / DAY_SEC) ? state.used : 0;
      const pages = Math.ceil(ask.length / provider.maxRegsPerRequest);
      if (used + pages > provider.dailyRequests) {
        debug(
          `adsb-sweep: ${provider.name} has ${provider.dailyRequests - used} requests left today, a sweep needs ${pages}`
        );
        continue;
      }
    }
    asked++;
    try {
      const { aircraft, requests } = await queryProvider(provider, ask, fetcher, pause, () =>
        ledger.update(provider.name, (s) => spendRequest(s, Math.floor(nowMs() / 1000)))
      );
      ledger.update(provider.name, (s) => {
        s.failures = 0;
      });
      return {
        aircraft,
        stats: {
          provider: provider.name,
          requests,
          latencyMs: Math.round(performance.now() - started),
          tailsQueried: ask.length,
        },
      };
    } catch (err) {
      lastErr = err;
      ledger.update(provider.name, (s) =>
        restAfterFailure(provider.name, s, err, Math.floor(nowMs() / 1000))
      );
      // Per-provider failures previously emitted only a warn, so the metric a
      // monitor watches (vendor.request{vendor:adsb,status:error}) fired only on
      // a total blackout — ~1,470 real failures/day read as zero.
      metrics.increment(COUNTERS.VENDOR_REQUEST, {
        vendor: "adsb",
        type: "provider",
        status: "error",
        provider: provider.name,
        airline: airlineTag,
      });
      warn(`adsb-sweep: ${provider.name} failed, trying next provider`, err);
    }
  }
  if (asked === 0) throw new AdsbSweepSkipped("every ADS-B provider is resting");
  throw new Error(`all ADS-B providers failed: ${lastErr}`);
}

function restAfterFailure(name: string, state: ProviderState, err: unknown, nowSec: number) {
  const askedToWait =
    err instanceof ProviderHttpError &&
    (err.status === 429 || (err.status === 503 && err.retryAfterSec !== null));
  if (askedToWait) {
    const wait = Math.min(err.retryAfterSec ?? PROVIDER_DEFAULT_RETRY_SEC, PROVIDER_MAX_RETRY_SEC);
    state.restUntil = nowSec + wait;
    state.failures = 0;
    // The feed's own number is the only view of its sub-day windows.
    info(`adsb-sweep: ${name} asked us to wait, resting ${wait}s`, {
      status: err.status,
      retryAfter: err.retryAfterSec,
    });
    return;
  }
  state.failures++;
  if (state.failures >= PROVIDER_OUTAGE_FAILURES) {
    state.restUntil = nowSec + PROVIDER_OUTAGE_REST_SEC;
    state.failures = 0;
    warn(
      `adsb-sweep: ${name} failed ${PROVIDER_OUTAGE_FAILURES} sweeps in a row, resting 30 minutes`
    );
  }
}

// Callsign ICAO prefix → how upcoming_flights codes that operator's rows. The
// pairing matters: SKW#### must never match a marketing UA#### that shares the number.
const OPERATOR_DB_PREFIXES = operatorStoragePrefixes("UA");
const UA_CALLSIGN_RE = new RegExp(`^(${Object.keys(OPERATOR_DB_PREFIXES).join("|")})(\\d+)$`);

export function deriveCallsignFlight(
  callsign: string | null
): { prefix: string; num: number } | null {
  const m = callsign?.match(UA_CALLSIGN_RE);
  return m ? { prefix: m[1], num: Number(m[2]) } : null;
}

export function callsignMatchesAssignment(
  callsign: string | null,
  assignedFlight: string
): boolean {
  const derived = deriveCallsignFlight(callsign);
  if (!derived) return false;
  const assigned = assignedFlight.toUpperCase();
  // Prefix-by-prefix instead of a letters/digits regex split: IATA codes with a
  // digit (G7, C5) would otherwise be unsplittable from the flight number.
  return (OPERATOR_DB_PREFIXES[derived.prefix] ?? []).some((prefix) => {
    if (!assigned.startsWith(prefix)) return false;
    const rest = assigned.slice(prefix.length);
    return /^\d+$/.test(rest) && Number(rest) === derived.num;
  });
}

export type ShadowResult =
  | "match"
  | "mismatch"
  | "no_assignment"
  | "no_callsign"
  | "non_revenue"
  | "low_speed";

// ≥8000 idents are ferry/maintenance/repo across UA + Express operators.
const NON_REVENUE_MIN_NUM = 8000;
// FMS may still show the previous leg's ident through taxi/climb-out.
const MIN_IDENT_GROUND_SPEED_KT = 120;

export function classifyObservation(
  aircraft: AdsbAircraft,
  assignedFlights: string[]
): { result: ShadowResult; assignedFlight: string | null } {
  if (aircraft.gs != null && aircraft.gs < MIN_IDENT_GROUND_SPEED_KT) {
    return { result: "low_speed", assignedFlight: null };
  }
  const derived = deriveCallsignFlight(aircraft.callsign ?? null);
  if (!derived) {
    return { result: "no_callsign", assignedFlight: assignedFlights[0] ?? null };
  }
  if (derived.num >= NON_REVENUE_MIN_NUM) {
    return { result: "non_revenue", assignedFlight: null };
  }
  if (assignedFlights.length === 0) {
    return { result: "no_assignment", assignedFlight: null };
  }
  const hit = assignedFlights.find((f) => callsignMatchesAssignment(aircraft.callsign, f));
  return hit
    ? { result: "match", assignedFlight: hit }
    : { result: "mismatch", assignedFlight: assignedFlights[0] };
}

// 1h lookahead (was 4h) — tighter than rotation-slip noise but still covers
// scheduled-vs-actual departure lag from FR24's stale rows.
const ASSIGNMENT_LOOKAHEAD_SEC = 3600;
const ASSIGNMENT_ARRIVAL_GRACE_SEC = 3600;

export interface AdsbShadowResult {
  outcome: "success" | "error" | "skipped";
  observed: number;
  airborne: number;
  counts: Record<ShadowResult, number>;
}

/** Half an hour either side of a scheduled flight, so a backup sweep still
 * sees the plane on the ground at each end: those sightings place a draw's
 * airports, and they count only within 30 minutes of it. */
const ACTIVE_SCHEDULE_PAD_SEC = 30 * 60;
const ACTIVE_RECENT_AIRBORNE_SEC = 30 * 60;

/** Tails in or near the air: flying or within 30 minutes of a scheduled
 * flight, or seen airborne in the last 30 minutes (which catches flights the
 * schedule lacks). The sweep saw at most 690 United jets airborne at once
 * in the week to 15 Dec, so this is well under the fleet's ~17 pages. */
export function activeSweepTails(db: Database, fleet: readonly string[], now: number): string[] {
  const rows = db
    .query(
      `SELECT tail_number FROM upcoming_flights
        WHERE airline = 'UA' AND departure_time <= ? AND arrival_time >= ?
       UNION
       SELECT tail_number FROM adsb_observations
        WHERE observed_at >= ? AND airborne = 1`
    )
    .all(
      now + ACTIVE_SCHEDULE_PAD_SEC,
      now - ACTIVE_SCHEDULE_PAD_SEC,
      now - ACTIVE_RECENT_AIRBORNE_SEC
    ) as {
    tail_number: string;
  }[];
  const active = new Set(rows.map((r) => r.tail_number));
  return fleet.filter((t) => active.has(t));
}

export async function runAdsbSweepShadow(
  db: Database,
  fetcher: typeof fetch = fetch,
  opts: Pick<AdsbSweepOptions, "nowMs" | "pause"> = {}
): Promise<AdsbShadowResult> {
  return withSpan(
    "scraper.adsb_sweep",
    async (span): Promise<AdsbShadowResult> => {
      span.setTag("job.type", "background");
      const airlineTag = normalizeAirlineTag("UA");
      const counts: Record<ShadowResult, number> = {
        match: 0,
        mismatch: 0,
        no_assignment: 0,
        no_callsign: 0,
        non_revenue: 0,
        low_speed: 0,
      };
      // Full UA fleet — Starlink-only is blind to wrong-yes tail swaps.
      const tails = getFleetTailsWithStatus(db, "UA")
        .map((r) => r.tail_number)
        .filter((t) => looksLikeValidTailNumber(t));
      if (tails.length === 0) {
        return { outcome: "success", observed: 0, airborne: 0, counts };
      }

      // The vendor call gets its own try/catch so a later DB failure can't be
      // double-counted as a vendor error.
      let swept: Awaited<ReturnType<typeof sweepAdsbProviders>>;
      try {
        swept = await sweepAdsbProviders(tails, fetcher, airlineTag, {
          ...opts,
          ledger: metaLedger(db),
          activeTails: () =>
            activeSweepTails(db, tails, Math.floor((opts.nowMs ?? Date.now)() / 1000)),
        });
      } catch (err) {
        if (err instanceof AdsbSweepSkipped) {
          // Nothing was asked: no vendor error, as the old whole-sweep pause.
          debug("adsb-shadow sweep skipped: every provider is resting");
          return { outcome: "skipped", observed: 0, airborne: 0, counts };
        }
        logError("adsb-shadow sweep failed", err);
        metrics.increment(COUNTERS.VENDOR_REQUEST, {
          vendor: "adsb",
          type: "sweep",
          status: "error",
          airline: airlineTag,
        });
        span.setTag("error", true);
        return { outcome: "error", observed: 0, airborne: 0, counts };
      }

      try {
        const { aircraft, stats } = swept;
        metrics.increment(COUNTERS.VENDOR_REQUEST, {
          vendor: "adsb",
          type: "sweep",
          status: "success",
          airline: airlineTag,
        });
        metrics.distribution(DISTRIBUTIONS.VENDOR_DURATION_MS, stats.latencyMs, {
          vendor: "adsb",
          type: "sweep",
          status: "success",
          airline: airlineTag,
        });

        const now = Math.floor(Date.now() / 1000);
        // One window query for the whole sweep, keyed by tail (closest departure first).
        const assignmentsByTail = new Map<string, string[]>();
        const assignmentRows = db
          .query(
            `SELECT tail_number, flight_number FROM upcoming_flights
             WHERE departure_time <= ? AND arrival_time >= ? AND airline = 'UA'
             ORDER BY ABS(departure_time - ?) ASC`
          )
          .all(now + ASSIGNMENT_LOOKAHEAD_SEC, now - ASSIGNMENT_ARRIVAL_GRACE_SEC, now) as Array<{
          tail_number: string;
          flight_number: string;
        }>;
        for (const row of assignmentRows) {
          const list = assignmentsByTail.get(row.tail_number) ?? [];
          list.push(row.flight_number);
          assignmentsByTail.set(row.tail_number, list);
        }

        const observations: Array<Omit<AdsbObservationRecord, "id">> = [];
        for (const ac of aircraft) {
          let result: ShadowResult | null = null;
          let assignedFlight: string | null = null;
          if (ac.airborne) {
            const assigned = assignmentsByTail.get(ac.tail) ?? [];
            const classified = classifyObservation(ac, assigned);
            result = classified.result;
            assignedFlight = classified.assignedFlight;
            counts[result]++;
            if (result === "mismatch") {
              // debug: this re-fired every sweep for the same aircraft (top
              // offender 43x/week) and was 11% of all log volume. The count is
              // already carried by adsb_shadow.observations{result:mismatch},
              // and the per-aircraft detail is written to adsb_observations.
              debug(
                `adsb-shadow: ${ac.tail} flying ${ac.callsign} but upcoming_flights says ${assignedFlight}`
              );
            }
          }
          observations.push({
            observed_at: now,
            tail_number: ac.tail,
            callsign: ac.callsign,
            hex: ac.hex,
            airborne: ac.airborne ? 1 : 0,
            ground_speed: ac.gs,
            lat: ac.lat,
            lon: ac.lon,
            aircraft_type: ac.aircraftType,
            provider: stats.provider,
            shadow_result: result,
            assigned_flight: assignedFlight,
            ground_airport: groundAirport(ac),
          });
        }

        const airborne = aircraft.filter((a) => a.airborne).length;
        recordAdsbSweep(
          db,
          {
            swept_at: now,
            provider: stats.provider,
            requests: stats.requests,
            latency_ms: stats.latencyMs,
            tails_queried: stats.tailsQueried,
            observed: aircraft.length,
            airborne,
            matched: counts.match,
            mismatched: counts.mismatch,
            no_assignment: counts.no_assignment,
            no_callsign: counts.no_callsign,
            non_revenue: counts.non_revenue,
            low_speed: counts.low_speed,
          },
          observations
        );
        const stamped = recordFlightDraws(db, observations, now, airlineTag);

        const returned = recordAirborneSightings(
          db,
          "UA",
          observations.filter((o) => o.airborne === 1).map((o) => o.tail_number),
          now,
          ADSB_SWEEP_INTERVAL_MS / 1000
        );
        if (returned.length > 0) {
          info("adsb-shadow: airborne after a ground gap, discovery re-check pulled forward", {
            tails: returned,
          });
        }

        for (const [result, value] of Object.entries(counts)) {
          metrics.gauge(GAUGES.ADSB_SHADOW_OBSERVATIONS, value, { result, airline: airlineTag });
        }
        metrics.gauge(GAUGES.ADSB_SHADOW_OBSERVATIONS, airborne, {
          result: "airborne_total",
          airline: airlineTag,
        });
        emitShadowKpis(db, observations, airlineTag);

        span.setTag("observed", aircraft.length);
        span.setTag("airborne", airborne);
        span.setTag("mismatches", counts.mismatch);
        // A pair is stamped 20 minutes or more after touchdown, when the plane
        // may be on the ground, so a sweep that stamped logs with none airborne.
        if (airborne > 0 || (stamped ?? 0) > 0) {
          info(
            `adsb-shadow sweep: ${airborne} airborne of ${aircraft.length} seen — ` +
              `${counts.match} match, ${counts.mismatch} mismatch, ${counts.no_assignment} no assignment; ` +
              `${stamped ?? "?"} route pairs re-stamped`
          );
        }
        return { outcome: "success", observed: aircraft.length, airborne, counts };
      } catch (err) {
        // Classification/DB-side failure — the vendor call already succeeded.
        logError("adsb-shadow classification/write failed", err);
        span.setTag("error", true);
        return { outcome: "error", observed: swept.aircraft.length, airborne: 0, counts };
      }
    },
    { "job.type": "background" }
  );
}

export interface ShadowKpis {
  accuracy: number | null;
  blindShare: number | null;
}

/** accuracy over answered legs; blind share over tails the updater tracks,
 * since a tail with no upcoming_flights rows at all can never match. */
export function computeShadowKpis(
  observations: ReadonlyArray<Pick<AdsbObservationRecord, "tail_number" | "shadow_result">>,
  trackedTails: ReadonlySet<string>
): ShadowKpis {
  let match = 0;
  let mismatch = 0;
  let trackedJudged = 0;
  let trackedBlind = 0;
  for (const o of observations) {
    const r = o.shadow_result;
    if (r !== "match" && r !== "mismatch" && r !== "no_assignment") continue;
    if (r === "match") match++;
    if (r === "mismatch") mismatch++;
    if (!trackedTails.has(o.tail_number)) continue;
    trackedJudged++;
    if (r === "no_assignment") trackedBlind++;
  }
  return {
    accuracy: match + mismatch > 0 ? match / (match + mismatch) : null,
    blindShare: trackedJudged > 0 ? trackedBlind / trackedJudged : null,
  };
}

function emitShadowKpis(
  db: Database,
  observations: ReadonlyArray<Pick<AdsbObservationRecord, "tail_number" | "shadow_result">>,
  airlineTag: string
): void {
  const tracked = new Set(
    (
      db
        .query(
          `SELECT DISTINCT tail_number FROM upcoming_flights
            WHERE airline = 'UA' AND ${scheduleReadRow()}`
        )
        .all() as {
        tail_number: string;
      }[]
    ).map((r) => r.tail_number)
  );
  const { accuracy, blindShare } = computeShadowKpis(observations, tracked);
  if (accuracy !== null) {
    metrics.gauge(GAUGES.ADSB_SHADOW_ACCURACY, accuracy, { airline: airlineTag });
  }
  if (blindShare !== null) {
    metrics.gauge(GAUGES.ADSB_SHADOW_BLIND_SHARE, blindShare, { airline: airlineTag });
  }
}

export function startAdsbSweepJob(db: Database): JobHandle {
  return startJob({
    name: "adsb_sweep",
    intervalMs: ADSB_SWEEP_INTERVAL_MS,
    initialDelayMs: 2 * 60 * 1000,
    // A sweep now has a bounded worst case: each provider's paging, each
    // request capped at PROVIDER_REQUEST_TIMEOUT_MS. The default 15-minute
    // watchdog fired twice in 24h and abandons without aborting, leaving an
    // orphaned run writing alongside its successor — the exact overlap the
    // runner exists to prevent. Sized above the real worst case, not the
    // observed p95, so it only trips on a genuine hang.
    stuckTimeoutMs: 8 * 60 * 1000,
    run: async () => {
      await backfillAdsbFlightDraws(db);
      // Outage pauses are per feed now (sweepAdsbProviders), so a sweep that
      // the backup can carry still runs while the primary rests.
      await runAdsbSweepShadow(db);
    },
  });
}

// UCA's callsign number matched the marketing number on only 22% of logged
// departures (every other operator 49-69%), so its idents are not a flight
// number we can attribute a draw to.
const DRAW_EXCLUDED_PREFIXES = new Set(["UCA"]);

type SightingSource = Pick<
  AdsbObservationRecord,
  "observed_at" | "tail_number" | "callsign" | "airborne" | "ground_speed"
>;

/** The marketing flight a sighting is evidence for, or null when the callsign
 * cannot name one. Same speed and non-revenue rules as classifyObservation. */
export function flightSightingFromObservation(o: SightingSource): AdsbFlightSighting | null {
  if (!o.airborne) return null;
  if (o.ground_speed != null && o.ground_speed < MIN_IDENT_GROUND_SPEED_KT) return null;
  const derived = deriveCallsignFlight(o.callsign);
  if (!derived || DRAW_EXCLUDED_PREFIXES.has(derived.prefix)) return null;
  if (derived.num <= 0 || derived.num >= NON_REVENUE_MIN_NUM) return null;
  const flight = `UA${derived.num}`;
  // An operator's own flight (SKW644) is no draw of the United flight with its digits.
  if (slotFlightKey(`${derived.prefix}${derived.num}`, "UA") !== flight) return null;
  return {
    flight_number: flight,
    tail_number: o.tail_number,
    observed_at: o.observed_at,
  };
}

function toSightings(rows: readonly SightingSource[]): AdsbFlightSighting[] {
  const out: AdsbFlightSighting[] = [];
  for (const r of rows) {
    const s = flightSightingFromObservation(r);
    if (s) out.push(s);
  }
  return out;
}

/** An airport's reference point to its farthest runway end or gate is under
 * four miles at the largest fields in the network (DEN, DFW). Where two
 * fields sit closer than that (SAN and NZY, SEA and BFI) the nearer wins. */
const GROUND_AIRPORT_RADIUS_MI = 4;
/** Above a fast landing roll, a "ground" report is a transponder fault. */
const GROUND_MAX_SPEED_KT = 150;

/** The airport an aircraft is on the ground at, or null when it is not on the
 * ground by its own report, has no position, or is at no airport we know. */
export function groundAirport(
  ac: Pick<AdsbAircraft, "onGround" | "gs" | "lat" | "lon">
): string | null {
  if (!ac.onGround || ac.lat == null || ac.lon == null) return null;
  if (ac.gs != null && ac.gs > GROUND_MAX_SPEED_KT) return null;
  return nearestAirport(ac.lat, ac.lon, GROUND_AIRPORT_RADIUS_MI);
}

/** Draws that began this long ago have landed, or never will be seen to. */
const PLACED_GAUGE_SETTLE_SEC = 6 * 3600;

/** Best-effort: the rollup is predictor input, never a reason to lose a sweep.
 * Returns how many route-cache pairs the sweep re-stamped, or null when the
 * rollup failed before the stamp ran. */
function recordFlightDraws(
  db: Database,
  observations: ReadonlyArray<SightingSource & Pick<AdsbObservationRecord, "ground_airport">>,
  now: number,
  airlineTag: string
): number | null {
  let stamped: number | null = null;
  try {
    upsertAdsbFlightDraws(db, toSightings(observations));
    const ground: AdsbGroundSighting[] = [];
    for (const o of observations) {
      if (o.ground_airport) {
        ground.push({
          tail_number: o.tail_number,
          airport: o.ground_airport,
          observed_at: o.observed_at,
        });
      }
    }
    placeAdsbFlightDraws(db, now, ground);
    stamped = stampCachedRoutesFromDraws(db, now);
    // 0 is sent too: a stall in the stamp reads as zeros, not as no data.
    metrics.gauge(GAUGES.ADSB_DRAWS_ROUTES_STAMPED, stamped, { airline: airlineTag });
    pruneAdsbFlightDraws(db, now);
    // A day of settled draws by which ends were seen on the ground: the only
    // view of the placement rate from outside the production database.
    const placed = countPlacedAdsbFlightDraws(
      db,
      now - PLACED_GAUGE_SETTLE_SEC - DAY_SEC,
      now - PLACED_GAUGE_SETTLE_SEC
    );
    for (const [ends, value] of Object.entries(placed)) {
      metrics.gauge(GAUGES.ADSB_DRAWS_PLACED, value, { ends, airline: airlineTag });
    }
  } catch (err) {
    logError("adsb-sweep: flight-draw rollup failed", err);
  }
  return stamped;
}

const BACKFILL_META_KEY = "adsbFlightDrawsBackfill";
const BACKFILL_CHUNK_ROWS = 50_000;
/** Per job tick. Each chunk is synchronous SQLite, so the budget plus a yield
 * between chunks keeps the backfill from holding the event loop for longer
 * than one chunk at a time. */
const BACKFILL_BUDGET_MS = 3_000;

type BackfillState = { cursor: number; highWater: number } | "done";

function readBackfillState(db: Database): BackfillState | null {
  const raw = getMeta(db, BACKFILL_META_KEY, "UA");
  if (!raw) return null;
  if (raw === "done") return "done";
  try {
    const parsed = JSON.parse(raw) as { cursor: number; highWater: number };
    return Number.isFinite(parsed.cursor) && Number.isFinite(parsed.highWater) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * One-time rollup of the adsb_observations history that predates the live
 * upsert. Starts only while the rollup is empty, stops at the id high-water
 * mark captured at start (later rows arrive through the live sweep), and
 * resumes across ticks and restarts from a cursor in meta. Runs from the
 * sweep job, never from a request.
 */
export async function backfillAdsbFlightDraws(
  db: Database,
  opts: { budgetMs?: number; chunkRows?: number } = {}
): Promise<"done" | "partial" | "skipped"> {
  const budgetMs = opts.budgetMs ?? BACKFILL_BUDGET_MS;
  const chunkRows = opts.chunkRows ?? BACKFILL_CHUNK_ROWS;
  try {
    let state = readBackfillState(db);
    if (state === "done") return "skipped";
    if (state === null) {
      if (countAdsbFlightDraws(db) > 0) {
        setMeta(db, BACKFILL_META_KEY, "done", "UA");
        return "skipped";
      }
      const hw = db.query("SELECT MAX(id) AS id FROM adsb_observations").get() as {
        id: number | null;
      };
      state = { cursor: 0, highWater: hw.id ?? 0 };
      info(`adsb-draws backfill: starting over observations up to id ${state.highWater}`);
    }
    const started = performance.now();
    const chunk = db.query(
      `SELECT id, observed_at, tail_number, callsign, airborne, ground_speed
       FROM adsb_observations WHERE id > ? AND id <= ? AND airborne = 1
       ORDER BY id LIMIT ?`
    );
    while (performance.now() - started < budgetMs) {
      const rows = chunk.all(state.cursor, state.highWater, chunkRows) as Array<
        SightingSource & { id: number }
      >;
      if (rows.length === 0) {
        setMeta(db, BACKFILL_META_KEY, "done", "UA");
        info("adsb-draws backfill: complete");
        return "done";
      }
      upsertAdsbFlightDraws(db, toSightings(rows));
      state = { cursor: rows[rows.length - 1].id, highWater: state.highWater };
      setMeta(db, BACKFILL_META_KEY, JSON.stringify(state), "UA");
      await sleep(0);
    }
    return "partial";
  } catch (err) {
    logError("adsb-draws backfill failed", err);
    return "partial";
  }
}
