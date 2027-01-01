import type { Database } from "bun:sqlite";
import {
  AIRLINES,
  COMMUNITY_SOURCE_UPDATED_META,
  enabledAirlines,
  isGuideStale,
  lastUpdatedOwner,
} from "../airlines/registry";
import { FR24_UPCOMING_CAP } from "../api/flightradar24-api";
import { settleCountedDates } from "../database/counted-dates";
import {
  conflictingReadingTails,
  equippedCountsByAirline,
  getFleetGuideTails,
} from "../database/database";
import { type DayCountState, dayCountStates, recordDayCounts } from "../database/day-counts";
import { unitedRefusesUs } from "../database/source-health";
import { scheduleReadRow } from "../database/sql/fragments";
import { DAY_SEC } from "../database/sql/windows";
import { recordYearClose } from "../database/year-close";
import {
  GAUGES,
  metrics,
  normalizeAirlineTag,
  normalizeBrowserDropReason,
} from "../observability/metrics";
import { countZombieChildren } from "../observability/zombies";
import { registerAirport } from "../utils/airport-register";
import { isHandPlacedAirport } from "../utils/airport-tz";
import { checkingBrowserState } from "../utils/checking-browser";
import { type JobHandle, startJob } from "../utils/job-runner";
import { info, error as logError, warn } from "../utils/logger";
import { isAirportCode } from "../utils/outside-text";
import { type ProgressRollup, emitFleetProgressCounts } from "./fleet-progress";

const EMIT_INTERVAL_MS = 5 * 60 * 1000;

function sheetOwnedAirlines(): string[] {
  return enabledAirlines()
    .filter((a) => lastUpdatedOwner(a.code) === "sheet-scrape")
    .map((a) => a.code);
}

// Per-job freshness anchor: the newest timestamp that proves the pipeline
// actually wrote data, grouped by airline. Skips airlines with no rows so an
// airline that has never used a path doesn't emit a forever-stale gauge.
// The fixed-airline QR anchor exists only while QR is enabled — a deliberately
// disabled airline must go quiet, not page forever.
export function buildFreshnessQueries(qrEnabled = AIRLINES.QR.enabled): Record<string, string> {
  const queries: Record<string, string> = {
    // A row our check of an airline's site placed is no write of the updater's.
    flight_updater: `
    SELECT airline, MAX(last_updated) AS ts
    FROM upcoming_flights
    WHERE ${scheduleReadRow()}
    GROUP BY airline`,
    // Any log row counts: the gauge answers "is the verifier checking?", not
    // "is it extracting wifi?". Filtering on has_starlink muted the gauge
    // forever for backends whose checks legitimately log NULL wifi (alaska-json
    // without type-table coverage) — a no-op verifier was invisible. Result
    // quality is the verdict pipeline's concern, not freshness's.
    verifier: `
    SELECT airline, MAX(checked_at) AS ts
    FROM starlink_verification_log
    GROUP BY airline`,
    departures: `
    SELECT airline, MAX(departed_at) AS ts
    FROM departure_log
    GROUP BY airline`,
    // MIN over per-segment maxima: one segment failing to refresh must age the
    // gauge even while the other segments keep writing.
    fleet_progress: `
    SELECT airline, MIN(seg_ts) AS ts FROM (
      SELECT airline, MAX(fetched_at) AS seg_ts
      FROM fleet_progress GROUP BY airline, segment
    ) GROUP BY airline`,
    // faa_registry has no airline column (national registry); attribute to UA.
    faa_registry: `
    SELECT 'UA' AS airline, MAX(last_refreshed) AS ts
    FROM faa_registry`,
    adsb_sweep: `
    SELECT 'UA' AS airline, MAX(swept_at) AS ts
    FROM adsb_sweeps`,
  };
  // The sheet scrape stamps <airline>:lastUpdated only after a roster replace
  // is accepted, so a scrape that runs hourly but refuses every time (the
  // Oct 27–Nov 12 2026 deleted-tab outage) ages this gauge. One row per
  // sheet-owned airline even when the stamp is missing (ts NULL → epoch 0).
  queries.sheet_scrape = sheetOwnedAirlines()
    .map(
      (code) => `
    SELECT '${code}' AS airline,
      (SELECT CAST(strftime('%s', value) AS INTEGER) FROM meta WHERE key = '${code}:lastUpdated') AS ts`
    )
    .join(" UNION ALL");
  // QR writes none of the airline-column tables — only qatar_schedule, whose
  // last_updated is touched solely on successful upserts. Without this gauge
  // a dead ingester is invisible until the prune drains the table (~48h).
  if (qrEnabled) {
    queries.qatar_ingester = `
    SELECT 'QR' AS airline, MAX(last_updated) AS ts
    FROM qatar_schedule`;
  }
  return queries;
}

export const FRESHNESS_QUERIES = buildFreshnessQueries();

// Which airlines each job's query can report on: GROUP BY queries cover the
// airlines whose pipelines write that table; fixed-airline queries name their
// owner. tests/jobs.test.ts asserts every enabled airline appears somewhere
// here, so a new airline without a freshness anchor fails loudly.
export function buildFreshnessCoverage(
  qrEnabled = AIRLINES.QR.enabled
): Record<string, readonly string[]> {
  const coverage: Record<string, readonly string[]> = {
    flight_updater: ["UA", "HA", "AS", "AF"],
    verifier: ["UA", "HA", "AS"],
    departures: ["UA", "HA", "AS"],
    // UA: the community progress sheets; AS: Alaska's newsroom tracker
    // (alaska-tracker.ts), fetched daily so fetched_at ages only on failure.
    fleet_progress: ["UA", "AS"],
    faa_registry: ["UA"],
    adsb_sweep: ["UA"],
    sheet_scrape: sheetOwnedAirlines(),
  };
  if (qrEnabled) coverage.qatar_ingester = ["QR"];
  return coverage;
}

export const FRESHNESS_COVERAGE = buildFreshnessCoverage();

// Tables sampled by the row-count gauge. flight_routes and the qatar_* tables
// have no airline column — those report under airline:all.
const ROW_COUNT_TABLES: Array<{ table: string; hasAirline: boolean }> = [
  { table: "upcoming_flights", hasAirline: true },
  { table: "starlink_verification_log", hasAirline: true },
  { table: "departure_log", hasAirline: true },
  { table: "equipped_by_day", hasAirline: true },
  { table: "flight_routes", hasAirline: false },
  { table: "qatar_schedule", hasAirline: false },
  { table: "qatar_equipment_history", hasAirline: false },
  { table: "qatar_fetch_coverage", hasAirline: false },
];

function emitRowCounts(db: Database): void {
  for (const { table, hasAirline } of ROW_COUNT_TABLES) {
    try {
      if (hasAirline) {
        const rows = db
          .query(`SELECT airline, COUNT(*) AS cnt FROM ${table} GROUP BY airline`)
          .all() as Array<{ airline: string; cnt: number }>;
        for (const row of rows) {
          metrics.gauge(GAUGES.DB_TABLE_ROWS, row.cnt, {
            table,
            airline: normalizeAirlineTag(row.airline),
          });
        }
      } else {
        const row = db.query(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt: number };
        metrics.gauge(GAUGES.DB_TABLE_ROWS, row.cnt, { table, airline: "all" });
      }
    } catch (err) {
      logError(`Row count query failed for table=${table}`, err);
    }
  }
}

// Namespaced meta lastUpdated as epoch seconds. Deliberately not getMeta():
// its bare-key fallback would leak UA's legacy stamp into other airlines.
function metaLastUpdatedEpoch(db: Database, airline: string): number | null {
  const row = db.query("SELECT value FROM meta WHERE key = ?").get(`${airline}:lastUpdated`) as {
    value: string;
  } | null;
  if (!row?.value) return null;
  const ms = Date.parse(row.value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

export function emitDataFreshness(db: Database, queries = FRESHNESS_QUERIES): void {
  const now = Math.floor(Date.now() / 1000);
  for (const [job, sql] of Object.entries(queries)) {
    try {
      const rows = db.query(sql).all() as Array<{ airline: string; ts: number | null }>;
      for (const row of rows) {
        let ts = row.ts;
        if (ts == null) {
          // GROUP BY queries skip airlines with no rows. Fixed-airline queries
          // return a null MAX on an empty table — the maximally stale state must
          // still emit so the monitor can fire (epoch 0 / meta-stamp fallback).
          if (job === "qatar_ingester") ts = metaLastUpdatedEpoch(db, row.airline) ?? 0;
          else if (job === "faa_registry" || job === "adsb_sweep" || job === "sheet_scrape") ts = 0;
          else continue;
        }
        // One check a day is the pace we chose while united.com refuses us, so
        // the age then counts from when the next check is due: 0 until that
        // moment, and rising like any other pipeline's if the check is late.
        const daily = job === "verifier" && row.airline === "UA" && unitedRefusesUs(db);
        const ageSec = Math.max(0, now - ts - (daily ? DAY_SEC : 0));
        // dataset mirrors job: DD monitors/dashboards group this gauge by
        // dataset, which read N/A while only job was emitted. job stays so
        // existing series and queries keep working.
        metrics.gauge(GAUGES.DATA_FRESHNESS_SECONDS, ageSec, {
          job,
          dataset: job,
          airline: normalizeAirlineTag(row.airline),
        });
      }
    } catch (err) {
      logError(`Freshness query failed for job=${job}`, err);
    }
  }
  emitRowCounts(db);
  emitCappedFutureShare(db);
  emitUnplacedAirports(db);
  emitConsensusHealth(db);
  emitDayCounts(db);
  emitStoredFleetProgress(db);
  emitCommunityGuides(db);
  emitZombies();
  emitCheckingBrowser();
}

function emitCheckingBrowser(): void {
  try {
    const { state, reason } = checkingBrowserState();
    metrics.gauge(GAUGES.CHECKING_BROWSER_DROPPED, state === "dropped" ? 1 : 0, {
      state,
      reason: normalizeBrowserDropReason(reason),
      airline: "all",
    });
  } catch (err) {
    logError("Checking browser state failed", err);
  }
}

function emitZombies(): void {
  if (process.platform !== "linux") return;
  try {
    metrics.gauge(GAUGES.PROCESS_ZOMBIES, countZombieChildren(), { airline: "all" });
  } catch (err) {
    logError("Zombie count failed", err);
  }
}

export type CommunityGuideTailState =
  | "starlink_listed"
  | "not_starlink_current"
  | "not_starlink_expired"
  | "not_in_guide";

export interface CommunityGuideState {
  airline: string;
  ageSec: number;
  stale: boolean;
  tails: Record<CommunityGuideTailState, number>;
}

/** Per community-source airline with a stored guide: its age and how many
 * roster tails each answer state covers under the aging policy. */
export function communityGuideStates(db: Database, nowMs = Date.now()): CommunityGuideState[] {
  const out: CommunityGuideState[] = [];
  for (const cfg of enabledAirlines().filter((a) => a.communitySource)) {
    // Namespaced only: getMeta's bare-key fallback could age another airline.
    const row = db
      .query("SELECT value FROM meta WHERE key = ?")
      .get(`${cfg.code}:${COMMUNITY_SOURCE_UPDATED_META}`) as { value: string } | null;
    const updatedMs = row ? Date.parse(row.value) : Number.NaN;
    if (!row || Number.isNaN(updatedMs)) continue;
    const stale = isGuideStale(row.value, nowMs);
    const tails: Record<CommunityGuideTailState, number> = {
      starlink_listed: 0,
      not_starlink_current: 0,
      not_starlink_expired: 0,
      not_in_guide: 0,
    };
    for (const t of getFleetGuideTails(db, cfg.code)) {
      if (!t.inRoster) continue;
      if (t.mark === "starlink") tails.starlink_listed++;
      else if (t.mark === null) tails.not_in_guide++;
      else if (stale) tails.not_starlink_expired++;
      else tails.not_starlink_current++;
    }
    out.push({
      airline: cfg.code,
      ageSec: Math.max(0, Math.floor((nowMs - updatedMs) / 1000)),
      stale,
      tails,
    });
  }
  return out;
}

function emitCommunityGuides(db: Database): void {
  try {
    for (const g of communityGuideStates(db)) {
      const airline = normalizeAirlineTag(g.airline);
      metrics.gauge(GAUGES.COMMUNITY_GUIDE_AGE_SECONDS, g.ageSec, {
        airline,
        stale: String(g.stale),
      });
      for (const [state, n] of Object.entries(g.tails)) {
        metrics.gauge(GAUGES.COMMUNITY_GUIDE_TAILS, n, { airline, state });
      }
    }
  } catch (err) {
    logError("Community-guide gauge failed", err);
  }
}

const hhmm = (sec: number) => new Date(sec * 1000).toISOString().slice(11, 19);

/**
 * The log line for yesterday's stored rows, or null where every airline's
 * closed its day. It names each airline whose row the pages cannot state,
 * with its last write, so a missed evening is read in the log the morning
 * after rather than on a passed target's page.
 */
export function unclosedDayLine(states: readonly DayCountState[]): string | null {
  const open = states.filter((s) => !s.yesterdayClosed);
  if (open.length === 0) return null;
  const said = open.map((s) =>
    s.yesterdayWrittenAt === null
      ? `${s.airline} (no row)`
      : `${s.airline} (last write ${hhmm(s.yesterdayWrittenAt)} UTC)`
  );
  return `No count stored in the last half hour of ${open[0].yesterday} UTC for: ${said.join(", ")}. Pages will say that day was not stored.`;
}

let lastDayLogged = "";

function emitDayCounts(db: Database, nowMs = Date.now()): void {
  try {
    const states = dayCountStates(db, nowMs);
    const epochAge = Math.floor(nowMs / 1000);
    for (const s of states) {
      const airline = normalizeAirlineTag(s.airline);
      metrics.gauge(GAUGES.DAY_COUNT_AGE_SECONDS, s.ageSec ?? epochAge, { airline });
      metrics.gauge(GAUGES.DAY_COUNT_YESTERDAY_CLOSED, s.yesterdayClosed ? 1 : 0, { airline });
      if (s.daysBehind !== null) {
        metrics.gauge(GAUGES.DAY_COUNT_DAYS_BEHIND, s.daysBehind, { airline });
      }
      if (s.equipped !== null) metrics.gauge(GAUGES.DAY_COUNT_EQUIPPED, s.equipped, { airline });
    }
    // Once a process a day: the day before is settled from its first run on.
    const yesterday = states[0]?.yesterday;
    if (!yesterday || yesterday === lastDayLogged) return;
    lastDayLogged = yesterday;
    const line = unclosedDayLine(states);
    if (line) warn(line);
    else info(`Every airline's count for ${yesterday} was stored in the day's last half hour UTC`);
  } catch (err) {
    logError("Stored day-count gauges failed", err);
  }
}

function emitStoredFleetProgress(db: Database): void {
  try {
    const rows = db
      .query(
        `SELECT airline, segment, total, starlink_complete, in_mod, verification_needed
         FROM fleet_progress WHERE type_code = 'Totals'`
      )
      .all() as Array<ProgressRollup & { airline: string }>;
    for (const row of rows) emitFleetProgressCounts(row.airline, [row]);
  } catch (err) {
    logError("Fleet-progress re-emit failed", err);
  }
}

/** Past any overnight park, so a tail refreshed at the gate for its first
 * morning departure doesn't count. A 1h threshold swung AS 0→64% every night
 * (Datadog 2026-09-20); simulated refreshes at every ground moment in the
 * 2026-08-29 schedules flag 4.4% of UA at 12h vs 70% at 1h. */
export const CAPPED_FUTURE_GAP_SEC = 12 * 3600;

/** Per airline: share of tails sitting exactly at the row cap whose first row
 * departs more than an overnight park after their refresh. 34% of UA tails
 * (193/561) before the nearest-first cap fix (prod snapshot 2026-08-29); a rise
 * means the cap is dropping near-term legs again. */
export function cappedFutureShareByAirline(
  db: Database,
  cap = FR24_UPCOMING_CAP
): Array<{ airline: string; share: number }> {
  return db
    .query(
      `SELECT airline, AVG(CASE WHEN n = ? AND first_dep > refreshed + ${CAPPED_FUTURE_GAP_SEC} THEN 1.0 ELSE 0 END) AS share
       FROM (
         SELECT airline, tail_number, COUNT(*) AS n, MIN(departure_time) AS first_dep,
                MAX(last_updated) AS refreshed
         FROM upcoming_flights WHERE ${scheduleReadRow()} GROUP BY airline, tail_number
       ) GROUP BY airline`
    )
    .all(cap) as Array<{ airline: string; share: number }>;
}

/** Headline and feed-disagreement gauges: a settle burst moves both. */
function emitConsensusHealth(db: Database): void {
  try {
    for (const { airline, equipped } of equippedCountsByAirline(db)) {
      metrics.gauge(GAUGES.FLEET_EQUIPPED, equipped, { airline: normalizeAirlineTag(airline) });
    }
    for (const { airline, tails } of conflictingReadingTails(db)) {
      metrics.gauge(GAUGES.CONSENSUS_CONFLICTING_TAILS, tails, {
        airline: normalizeAirlineTag(airline),
      });
    }
  } catch (err) {
    logError("Consensus health gauges failed", err);
  }
}

function emitCappedFutureShare(db: Database): void {
  try {
    for (const row of cappedFutureShareByAirline(db)) {
      metrics.gauge(GAUGES.UPCOMING_CAPPED_FUTURE_SHARE, row.share, {
        airline: normalizeAirlineTag(row.airline),
      });
    }
  } catch (err) {
    logError("Capped-future-share query failed", err);
  }
}

/**
 * airline -> the codes its upcoming flights carry that no hand table holds:
 * nobody has checked them, so their pages stay out of search
 * (isHandPlacedAirport). The register under the hand tables
 * (airport-register.ts) names and times most of them meanwhile; that does
 * not take a code off this list, or nobody would be told to place it.
 */
export function unplacedAirportsByAirline(db: Database): Map<string, string[]> {
  const rows = db
    .query(
      `SELECT airline, UPPER(departure_airport) AS code FROM upcoming_flights
       UNION
       SELECT airline, UPPER(arrival_airport) AS code FROM upcoming_flights`
    )
    .all() as Array<{ airline: string; code: string | null }>;
  const byAirline = new Map<string, string[]>();
  for (const { airline, code } of rows) {
    const codes = byAirline.get(airline) ?? [];
    byAirline.set(airline, codes);
    if (code && !isHandPlacedAirport(code)) codes.push(code);
  }
  for (const codes of byAirline.values()) codes.sort();
  return byAirline;
}

/**
 * The two log lines' lists, from unplacedAirportsByAirline: codes neither
 * the hand tables nor the register holds (bare code, UTC), and codes only
 * the register places (named and timed, unchecked). "" for an empty list.
 * The feed's own text, so only what has the shape of a code is named.
 */
export function unplacedAirportLines(byAirline: ReadonlyMap<string, readonly string[]>): {
  unknown: string;
  registerOnly: string;
} {
  const unknown: string[] = [];
  const registerOnly: string[] = [];
  for (const [airline, codes] of byAirline) {
    const fromRegister = codes.filter((c) => isAirportCode(c) && registerAirport(c));
    const neither = codes.filter((c) => !fromRegister.includes(c));
    const shown = neither.filter(isAirportCode);
    if (neither.length > 0) {
      unknown.push(
        `${airline}: ${shown.join(" ")}${shown.length < neither.length ? " (+ malformed)" : ""}`
      );
    }
    if (fromRegister.length > 0) registerOnly.push(`${airline}: ${fromRegister.join(" ")}`);
  }
  return { unknown: unknown.join("; "), registerOnly: registerOnly.join("; ") };
}

let lastUnknownLogged = "";
let lastRegisterOnlyLogged = "";

function emitUnplacedAirports(db: Database): void {
  try {
    const byAirline = unplacedAirportsByAirline(db);
    for (const [airline, codes] of byAirline) {
      metrics.gauge(GAUGES.UPCOMING_UNPLACED_AIRPORTS, codes.length, {
        airline: normalizeAirlineTag(airline),
      });
    }
    const { unknown, registerOnly } = unplacedAirportLines(byAirline);
    if (unknown !== lastUnknownLogged) {
      lastUnknownLogged = unknown;
      info(
        unknown
          ? `Airport codes no table holds, in upcoming flights: ${unknown}`
          : "Every upcoming flight's airports are in the tables"
      );
    }
    if (registerOnly !== lastRegisterOnlyLogged) {
      lastRegisterOnlyLogged = registerOnly;
      info(
        registerOnly
          ? `Airport codes only the register places, in upcoming flights (name unchecked, pages noindex until placed by hand): ${registerOnly}`
          : "No upcoming flight's airport is placed by the register alone"
      );
    }
  } catch (err) {
    logError("Unplaced-airports query failed", err);
  }
}

export function startFreshnessEmitter(db: Database): JobHandle {
  info(`Starting data freshness emitter (every ${EMIT_INTERVAL_MS / 60000} min)`);
  return startJob({
    name: "data_freshness",
    intervalMs: EMIT_INTERVAL_MS,
    initialDelayMs: 0,
    run: () => {
      // First, so the copy stored below holds the dates planes joined on.
      try {
        settleCountedDates(db);
      } catch (err) {
        logError("Dating the planes that joined the count failed", err);
      }
      // The day's count is stored on this job's five-minute beat, so the row
      // left at midnight UTC is within minutes of the day's end. Apart from
      // the gauges: neither failing stops the other.
      try {
        recordDayCounts(db);
      } catch (err) {
        logError("Storing the day's counts failed", err);
      }
      // Apart from the count, so a year page's copy can never cost it.
      try {
        recordYearClose(db);
      } catch (err) {
        logError("Storing the year's closing list failed", err);
      }
      emitDataFreshness(db);
    },
  });
}
