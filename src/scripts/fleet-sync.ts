/**
 * Fleet Sync Script
 * Syncs United Airlines fleet from FlightRadar24 and spreadsheet to united_fleet table
 */

import type { Database } from "bun:sqlite";
import type { Browser } from "playwright";
import { AIRLINES, type AirlineConfig, enabledAirlines } from "../airlines/registry";
import {
  getMeta,
  initializeDatabase,
  refreshFleetMeta,
  setMeta,
  syncSpreadsheetToFleet,
  upsertFleetAircraft,
} from "../database/database";
import { reportLeavers } from "../database/fleet-standing";
import { fleetRoster } from "../database/roster";
import { recordSourceFailure, recordSourceSuccess } from "../database/source-health";
import { COUNTERS, metrics, normalizeAirlineTag, withSpan } from "../observability";
import {
  type JobClock,
  type JobHandle,
  type JobRunContext,
  type JobStampStore,
  type ResumeVerdict,
  STAMP_SKEW_TOLERANCE_MS,
  bootDelayMs,
  startJob,
  usableStampMs,
} from "../utils/job-runner";
import { info, error as logError, warn } from "../utils/logger";
import { sleep } from "../utils/sleep";
import { launchFR24Browser, scrapeFlightRadar24Fleet } from "./flightradar24-scraper";

export interface RosterSource {
  /** Regional pages carry their configured subfleet; the primary page none. */
  subfleet?: string;
  aircraft: { registration: string; aircraftType: string }[];
}

export interface RosterEntry {
  registration: string;
  aircraftType: string;
  subfleet: string;
  /** Set only for tails sourced from a regional carrier's own roster page.
   * null otherwise, so upsert's COALESCE preserves any existing operated_by —
   * SkyWest-operated AS E175s must not become "Horizon Air" by type. */
  operator: string | null;
}

/** FR24 pages to scrape for an airline: primary livery page first (fleet-sync
 * treats its failure as fatal), then regional-carrier pages. */
export function rosterSources(cfg: AirlineConfig): Array<{ slug: string; subfleet?: string }> {
  if (!cfg.fr24Slug) return [];
  return [
    { slug: cfg.fr24Slug },
    ...(cfg.regionalCarriers ?? []).map((r) => ({ slug: r.fr24Slug, subfleet: r.subfleet })),
  ];
}

/**
 * Dedupe FR24 source pages into one roster. The primary livery page lists
 * regional tails too (as-asa includes Horizon E175s), so tails dedupe by
 * registration — the overlap can't double-count or inflate the minFleetSanity
 * input. A source page's configured subfleet beats the type classifier;
 * operator is asserted only where the source page proves it.
 */
export function buildRoster(cfg: AirlineConfig, sources: RosterSource[]): RosterEntry[] {
  const byTail = new Map<string, RosterEntry>();
  for (const src of sources) {
    for (const a of src.aircraft) {
      if (byTail.has(a.registration)) continue;
      const subfleet = src.subfleet ?? cfg.classifyFleet?.(a.aircraftType) ?? "mainline";
      const operator = src.subfleet
        ? (cfg.regionalCarriers?.find((r) => r.subfleet === src.subfleet)?.name ?? null)
        : null;
      byTail.set(a.registration, {
        registration: a.registration,
        aircraftType: a.aircraftType,
        subfleet,
        operator,
      });
    }
  }
  return [...byTail.values()];
}

export interface FR24SyncResult {
  airline: string;
  success: boolean;
  total: number;
  new: number;
  updated: number;
  rejected: number;
  error?: string;
}

export const FR24_DEADLINE_ERROR = "deadline";

/**
 * Sync fleet from FlightRadar24 to united_fleet table for one airline.
 */
export async function syncFleetFromFR24(
  db: Database,
  cfg: AirlineConfig = AIRLINES.UA,
  sharedBrowser?: Browser,
  signal?: AbortSignal
): Promise<FR24SyncResult> {
  const airlineTag = normalizeAirlineTag(cfg.code);
  return withSpan("fleet_sync.fr24", async (span) => {
    span.setTag("airline", airlineTag);
    const result = {
      airline: cfg.code,
      success: false,
      total: 0,
      new: 0,
      updated: 0,
      rejected: 0,
      error: undefined as string | undefined,
    };

    if (!cfg.fr24Slug) {
      result.error = `${cfg.code}: no fr24Slug configured`;
      return result;
    }

    const sources = rosterSources(cfg);

    try {
      const scraped: RosterSource[] = [];
      for (const [i, src] of sources.entries()) {
        if (i > 0) await sleep(5000);
        if (signal?.aborted) {
          result.error = FR24_DEADLINE_ERROR;
          return result;
        }
        info(`Starting FR24 fleet sync for ${cfg.code} (${src.slug})...`);
        const scrapeResult = await scrapeFlightRadar24Fleet(src.slug, sharedBrowser);
        if (!scrapeResult.success) {
          const err = scrapeResult.error || "FR24 scrape failed";
          logError(`FR24 scrape failed (${cfg.code}/${src.slug})`, err);
          if (i === 0) {
            // Only mainline failure is a full-span error — regional gaps are partial.
            span.setTag("error", true);
            result.error = err;
            metrics.increment(COUNTERS.SCRAPER_SYNC, {
              source: "fr24",
              airline: airlineTag,
              status: "error",
            });
            return result;
          }
          result.error = `partial: ${src.slug} ${err}`;
          span.setTag("partial", true);
          continue;
        }
        info(`FR24 returned ${scrapeResult.aircraft.length} aircraft for ${cfg.code}/${src.slug}`);
        scraped.push({ subfleet: src.subfleet, aircraft: scrapeResult.aircraft });
      }

      // Past its deadline the caller has moved on: a late roster would write
      // into united_fleet beside the next airline's run.
      if (signal?.aborted) {
        result.error = FR24_DEADLINE_ERROR;
        return result;
      }

      const allAircraft = buildRoster(cfg, scraped);
      // The floor counts real registrations only: a parser that returns page
      // chrome ("History", type names) must not clear it on volume.
      const validCount = allAircraft.filter((a) => cfg.tailPattern.test(a.registration)).length;

      if (validCount < cfg.minFleetSanity) {
        result.error = `Suspiciously low aircraft count: ${validCount} valid of ${allAircraft.length} (expected ${cfg.minFleetSanity}+)`;
        logError(`FR24 sync aborted (${cfg.code})`, result.error);
        span.setTag("error", true);
        span.setTag("abort_reason", result.error);
        metrics.increment(COUNTERS.SCRAPER_SYNC, {
          source: "fr24",
          airline: airlineTag,
          status: "aborted",
        });
        return result;
      }

      span.setTag("aircraft.count", allAircraft.length);

      const existingTails = new Set(
        (
          db.query("SELECT tail_number FROM united_fleet WHERE airline = ?").all(cfg.code) as {
            tail_number: string;
          }[]
        ).map((r) => r.tail_number)
      );

      const rosterBefore = fleetRoster(db, cfg.code);
      // One transaction for the ~1.6k upserts: one commit, not one per tail.
      const admitted: RosterEntry[] = [];
      db.transaction(() => {
        for (const aircraft of allAircraft) {
          const ok = upsertFleetAircraft(
            db,
            aircraft.registration,
            aircraft.aircraftType,
            "fr24",
            aircraft.subfleet,
            aircraft.operator,
            cfg.code
          );
          if (ok) admitted.push(aircraft);
          else result.rejected++;
        }
      })();
      for (const aircraft of admitted) {
        if (existingTails.has(aircraft.registration)) {
          result.updated++;
        } else {
          result.new++;
          metrics.increment(COUNTERS.PLANES_DISCOVERED, { source: "fr24", airline: airlineTag });
        }
      }

      result.total = admitted.length;
      result.success = true;

      // The roster just changed, so the published totals follow it now, for
      // every airline. /fleet reads the roster live; skipping UA here left
      // its headline behind /fleet until the next hourly scrape.
      // (refreshFleetMeta only stamps lastUpdated for fleet-meta-owned
      // airlines, so UA's stays with the scrape and QR's with the ingester.)
      refreshFleetMeta(db, cfg.code);
      reportLeavers(cfg.code, rosterBefore, fleetRoster(db, cfg.code));

      span.setTag("planes.new", result.new);
      span.setTag("planes.updated", result.updated);
      span.setTag("planes.rejected", result.rejected);
      metrics.increment(COUNTERS.SCRAPER_SYNC, {
        source: "fr24",
        airline: airlineTag,
        status: result.error ? "partial" : "success",
      });

      info(
        `FR24 sync complete (${cfg.code}): ${result.new} new, ${result.updated} updated, ${result.rejected} rejected`
      );
    } catch (err) {
      result.error = err instanceof Error ? err.message : String(err);
      logError(`FR24 sync error (${cfg.code})`, result.error);
      span.setTag("error", true);
      metrics.increment(COUNTERS.SCRAPER_SYNC, {
        source: "fr24",
        airline: airlineTag,
        status: "error",
      });
    }

    return result;
  });
}

/**
 * Sync spreadsheet planes to united_fleet table
 */
export async function syncFromSpreadsheet(db: Database): Promise<{
  success: boolean;
  synced: number;
  error?: string;
}> {
  const result = { success: false, synced: 0, error: undefined as string | undefined };

  try {
    info("Starting spreadsheet sync to united_fleet...");
    result.synced = syncSpreadsheetToFleet(db, "UA");
    result.success = true;
    info(`Spreadsheet sync complete: ${result.synced} new planes added to united_fleet`);
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
    logError("Spreadsheet sync error", result.error);
  }

  return result;
}

/** The slowest healthy airline takes about 20 s. */
export const FR24_AIRLINE_DEADLINE_MS = 120_000;
const BROWSER_CLOSE_GRACE_MS = 10_000;
const FR24_RETRY_GAP_MS = 30_000;

export interface FullFleetDeps {
  launch?: () => Promise<Browser>;
  syncOne?: (
    db: Database,
    cfg: AirlineConfig,
    browser: Browser,
    signal: AbortSignal
  ) => Promise<FR24SyncResult>;
  airlines?: AirlineConfig[];
  deadlineMs?: number;
  gapMs?: number;
  /** Pause before the retry pass; 0 turns the pass off. */
  retryGapMs?: number;
  spreadsheet?: typeof syncFromSpreadsheet;
  /** Called as each airline's try begins, first pass and retry pass alike. */
  onAttempt?: (cfg: AirlineConfig) => void;
}

function failedSync(cfg: AirlineConfig, err: unknown): FR24SyncResult {
  return {
    airline: cfg.code,
    success: false,
    total: 0,
    new: 0,
    updated: 0,
    rejected: 0,
    error: err instanceof Error ? err.message : String(err),
  };
}

async function closeBrowser(browser: Browser): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    browser.close().catch(() => {}),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, BROWSER_CLOSE_GRACE_MS);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Full fleet sync: FR24 (per enabled airline) + spreadsheet (UA-only)
 *
 * page.evaluate has no timeout, so a hung FR24 page never returns and the
 * browser's ~1.7 GB stays held (24 Nov, Qatar). Each airline races a deadline;
 * when it trips, the browser is closed (which rejects the hung call). Any other
 * failed airline closes it too, so the next airline launches a fresh one.
 *
 * Airlines that failed get one more try, after the others, in a fresh browser.
 * On 3 Dec Hawaiian and Qatar each hung to the deadline while the airline
 * after each passed at once in a fresh browser; without a retry both rosters
 * waited a day.
 */
export async function syncFullFleet(
  db: Database,
  deps: FullFleetDeps = {}
): Promise<{
  fr24: FR24SyncResult[];
  spreadsheet: { success: boolean; synced: number; error?: string };
}> {
  const {
    launch = launchFR24Browser,
    syncOne = syncFleetFromFR24,
    airlines = enabledAirlines(),
    deadlineMs = FR24_AIRLINE_DEADLINE_MS,
    gapMs = 5000,
    retryGapMs = FR24_RETRY_GAP_MS,
    spreadsheet = syncFromSpreadsheet,
    onAttempt,
  } = deps;
  let browser: Browser | null = null;

  const attempt = async (cfg: AirlineConfig): Promise<FR24SyncResult> => {
    try {
      onAttempt?.(cfg);
    } catch (err) {
      logError(`fleet-sync: could not record the start of ${cfg.code}'s try`, err);
    }
    try {
      browser ??= await launch();
    } catch (err) {
      logError(`fleet-sync: FR24 browser launch failed (${cfg.code})`, err);
      return failedSync(cfg, err);
    }

    const abort = new AbortController();
    const run = syncOne(db, cfg, browser, abort.signal).catch((err) => failedSync(cfg, err));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      run,
      new Promise<typeof FR24_DEADLINE_ERROR>((resolve) => {
        timer = setTimeout(() => resolve(FR24_DEADLINE_ERROR), deadlineMs);
      }),
    ]);
    clearTimeout(timer);

    const dropBrowser = async () => {
      const used = browser;
      browser = null;
      if (used) await closeBrowser(used);
    };

    if (outcome !== FR24_DEADLINE_ERROR) {
      // A page step that fails in its own time leaves behind the browser that
      // stalled it; on 3 Dec both hangs were the second page in one browser,
      // and the airlines after them passed only in a fresh one.
      if (!outcome.success) {
        info(`fleet-sync: FR24 ${cfg.code} failed; closing browser before the next airline`);
        await dropBrowser();
      }
      return outcome;
    }

    abort.abort();
    logError(
      `fleet-sync: FR24 ${cfg.code} (${cfg.fr24Slug}) exceeded ${deadlineMs / 1000}s; closing browser`
    );
    metrics.increment(COUNTERS.SCRAPER_SYNC, {
      source: "fr24",
      airline: normalizeAirlineTag(cfg.code),
      status: "timeout",
    });
    await dropBrowser();
    return failedSync(cfg, FR24_DEADLINE_ERROR);
  };

  const tried: Array<{ cfg: AirlineConfig; result: FR24SyncResult }> = [];
  try {
    for (const cfg of airlines) {
      if (!cfg.fr24Slug) continue;
      if (tried.length > 0) await sleep(gapMs);
      tried.push({ cfg, result: await attempt(cfg) });
    }

    const failed = tried.filter((t) => !t.result.success);
    if (retryGapMs > 0 && failed.length > 0) {
      if (browser) {
        await closeBrowser(browser);
        browser = null;
      }
      for (const [i, t] of failed.entries()) {
        await sleep(i === 0 ? retryGapMs : gapMs);
        info(
          `fleet-sync: retrying FR24 ${t.cfg.code} (${t.cfg.fr24Slug}) once in a fresh browser; first try: ${t.result.error}`
        );
        t.result = await attempt(t.cfg);
        if (t.result.success) info(`fleet-sync: FR24 ${t.cfg.code} retry succeeded`);
        else logError(`fleet-sync: FR24 ${t.cfg.code} retry failed`, t.result.error);
      }
    }
  } finally {
    if (browser) await closeBrowser(browser);
  }
  const fr24 = tried.map((t) => t.result);

  // Spreadsheet sync remains UA-only — no other airline has a community sheet.
  const spreadsheetResult = await spreadsheet(db);

  return { fr24, spreadsheet: spreadsheetResult };
}

const FLEET_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const FLEET_SYNC_MIN_DELAY_MS = 5 * 60 * 1000;
const FLEET_SYNC_META_KEY = "fleetSyncStartedAt";
const FLEET_SYNC_RUN_META_KEY = "fleetSyncRun";
// A live run touches its record as each airline's try begins. The longest
// gap between two touches: a browser launch (Playwright's 30 s), one
// airline's deadline, two browser closes and the retry pass's pause, 200 s
// in all. Quiet for longer than this, the process that ran it is gone.
const FLEET_SYNC_QUIET_MS = 5 * 60_000;
const FLEET_SYNC_RESUME_RECHECK_MS = 60_000;
// A cut run is retried only this soon after it began, so the retry keeps to
// its own day and stays at least 18 h from the next day's run.
export const FLEET_SYNC_RESUME_MAX_AGE_MS = 6 * 60 * 60_000;
const FLEET_SYNC_RESUME_MIN_LEAD_MS = 60 * 60_000;
// A scheduled run that finds the day's run begun more recently than this
// leaves it be: a process that booted just before the run came due (its
// first tick fixed from the stamp it read then) would otherwise pull again
// minutes after the old process did.
const FLEET_SYNC_MIN_GAP_MS = FLEET_SYNC_INTERVAL_MS - 10 * 60_000;
// An airline a run failed to pull gets one more try this long after the run
// ended. The in-run retry, 30 s after the pass, failed both times it was
// needed (Qatar 7 Dec, Alaska 8 Dec): a minute on, the trouble was still there,
// and the roster waited a day.
export const FLEET_SYNC_LATE_RETRY_GAP_MS = 2 * 60 * 60_000;
// Not tried later than this after the run began: it keeps half a day clear of
// the next day's run. A cut run's retry ends within ~6 h, so its late try fits.
const FLEET_SYNC_LATE_RETRY_MAX_AGE_MS = 12 * 60 * 60_000;
const FLEET_SYNC_LATE_RETRY_RECHECK_MS = 10 * 60_000;

/** Delay the boot run until 24h after the last one. Every deploy (the daily OG
 * refresh included) re-ran the full FR24 scrape 5 min after boot: 14 runs in
 * 9.5 days, 3 on 2026-09-20. A missing, unparseable or future stamp runs promptly. */
export function fleetSyncInitialDelayMs(lastStartedAt: string | null, nowMs = Date.now()): number {
  const last = lastStartedAt ? Date.parse(lastStartedAt) : null;
  return bootDelayMs(FLEET_SYNC_MIN_DELAY_MS, last, FLEET_SYNC_INTERVAL_MS, nowMs);
}

/** The state of the run the start stamp names. `resumed` is spent before a
 * retry makes its first call, so a retry the process dies in is not tried
 * again. */
interface FleetSyncRun {
  startedAt: number;
  touchedAt: number;
  finished: boolean;
  resumed: boolean;
  /** Written as the run ends by itself: when, and the airlines whose roster
   * it could not pull, which are owed one late try. */
  endedAt?: number;
  failed?: string[];
  /** That late try is spent, before its first call, as `resumed` is. */
  lateRetried?: boolean;
}

function readStampMs(db: Database): number | null {
  const v = getMeta(db, FLEET_SYNC_META_KEY, "ALL");
  const ms = v ? Date.parse(v) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

function readRun(db: Database): FleetSyncRun | null {
  const raw = getMeta(db, FLEET_SYNC_RUN_META_KEY, "ALL");
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as FleetSyncRun;
    if (
      !Number.isFinite(r?.startedAt) ||
      !Number.isFinite(r.touchedAt) ||
      typeof r.finished !== "boolean" ||
      typeof r.resumed !== "boolean"
    ) {
      return null;
    }
    // A record from before the late try, or one with a malformed late part,
    // owes no late try.
    const late =
      Number.isFinite(r.endedAt) &&
      Array.isArray(r.failed) &&
      r.failed.every((c) => typeof c === "string") &&
      (r.lateRetried === undefined || typeof r.lateRetried === "boolean");
    if (!late) {
      const { endedAt: _e, failed: _f, lateRetried: _l, ...rest } = r;
      return rest;
    }
    return r;
  } catch {
    return null;
  }
}

function writeRun(db: Database, run: FleetSyncRun): void {
  setMeta(db, FLEET_SYNC_RUN_META_KEY, JSON.stringify(run), "ALL");
}

/** Changes the record only while it is still the run that began at
 * `startedAt`; false when it is not. */
function changeRun(
  db: Database,
  startedAt: number,
  change: (run: FleetSyncRun) => FleetSyncRun
): boolean {
  return db
    .transaction(() => {
      const run = readRun(db);
      if (!run || run.startedAt !== startedAt) return false;
      writeRun(db, change(run));
      return true;
    })
    .immediate();
}

/** Opens a run: stores its start stamp, in the meta key the scheduler has
 * always used (so a deploy of this doesn't run the sync again), and a fresh
 * record, in one transaction, so the two never name different runs. Its
 * start as stored, or null, writing nothing, when a run began under
 * FLEET_SYNC_MIN_GAP_MS before.
 * IMMEDIATE takes the write lock before the read: two processes due in the
 * same instant open one run between them. */
function openRun(db: Database, ms: number): number | null {
  return db
    .transaction(() => {
      const prev = usableStampMs(readStampMs(db), ms);
      if (prev !== null && ms - prev < FLEET_SYNC_MIN_GAP_MS) return null;
      // The stamp is stored to the millisecond: the record must match it.
      const at = new Date(ms);
      setMeta(db, FLEET_SYNC_META_KEY, at.toISOString(), "ALL");
      writeRun(db, {
        startedAt: at.getTime(),
        touchedAt: at.getTime(),
        finished: false,
        resumed: false,
      });
      return at.getTime();
    })
    .immediate();
}

/** The scheduler's stamp store; `opened` hears the start of each run this
 * process opened, once its transaction has committed. */
function fleetSyncStamps(db: Database, opened: (ms: number) => void): JobStampStore {
  return {
    read: () => readStampMs(db),
    write: (_name, ms) => {
      const start = openRun(db, ms);
      if (start !== null) opened(start);
    },
  };
}

/** The run this process opened for its tick, while the record is still that
 * run's. A record another process opened is never this tick's, however close
 * its stamp: a deploy's two processes would both pull it. */
function ownRun(db: Database, opened: number | null): number | null {
  if (opened === null || readStampMs(db) !== opened) return null;
  const run = readRun(db);
  if (!run || run.startedAt !== opened || run.finished || run.resumed) return null;
  return opened;
}

/**
 * Whether the last run was cut by a restart and may be tried again now.
 *
 * The start stamp alone can't tell a run a deploy cut from one that crashed
 * its process (the browser holds ~1.7 GB), and a crash-looping deploy must
 * not pull the fleet source at every restart. So the run's record says
 * whether it ended by itself, failed or not ("finished"), and whether it was
 * already tried again once ("resumed"). A cut run is tried again once, whole:
 * on a day with no cut the source sees the day's one run, and at most one
 * more after a cut. A record from before this field, or of another run,
 * answers "none".
 */
export function fleetSyncCut(db: Database, nowMs: number = Date.now()): ResumeVerdict {
  const stamp = readStampMs(db);
  const run = readRun(db);
  if (stamp === null || !run || run.startedAt !== stamp) return "none";
  if (run.finished || run.resumed) return "none";
  if (Math.max(run.startedAt, run.touchedAt) > nowMs + STAMP_SKEW_TOLERANCE_MS) return "none";
  if (nowMs - run.startedAt > FLEET_SYNC_RESUME_MAX_AGE_MS) return "none";
  // In a deploy the old process may still be at it: two pulls at once would
  // be one more than the day allows.
  if (nowMs - run.touchedAt < FLEET_SYNC_QUIET_MS) return "wait";
  return "resume";
}

/** Spends the cut run's one retry, if it is still due: its start, or null.
 * The check and the mark are one IMMEDIATE transaction, so of two processes
 * asking in the same instant the second waits for the lock and then finds
 * the retry spent. */
export function spendFleetSyncRetry(db: Database, nowMs: number = Date.now()): number | null {
  return db
    .transaction(() => {
      if (fleetSyncCut(db, nowMs) !== "resume") return null;
      const run = readRun(db);
      if (!run) return null;
      writeRun(db, { ...run, resumed: true, touchedAt: nowMs });
      return run.startedAt;
    })
    .immediate();
}

/**
 * When to look next for the late try of the stamp's run, or null when it
 * owes none and never will. A finished run with failed airlines owes it from
 * endedAt + FLEET_SYNC_LATE_RETRY_GAP_MS; an unfinished one (still running,
 * or cut and awaiting its retry) may yet end with failures, so it is looked
 * at again until it is too old.
 */
function lateRetryLookAt(db: Database, nowMs: number): number | null {
  const stamp = readStampMs(db);
  const run = readRun(db);
  if (stamp === null || !run || run.startedAt !== stamp) return null;
  if (run.startedAt > nowMs + STAMP_SKEW_TOLERANCE_MS) return null;
  const expires = run.startedAt + FLEET_SYNC_LATE_RETRY_MAX_AGE_MS;
  if (nowMs > expires) return null;
  if (!run.finished) {
    const at = Math.max(
      run.startedAt + FLEET_SYNC_LATE_RETRY_GAP_MS,
      nowMs + FLEET_SYNC_LATE_RETRY_RECHECK_MS
    );
    return at <= expires ? at : null;
  }
  if (run.lateRetried || !run.failed?.length || run.endedAt === undefined) return null;
  const due = run.endedAt + FLEET_SYNC_LATE_RETRY_GAP_MS;
  return due <= expires ? due : null;
}

/** Spends the late try of the stamp's run, if it is due now: the run's start
 * and the airlines owed it, or null. One IMMEDIATE transaction, as
 * spendFleetSyncRetry: of two processes asking at once, one gets it. */
export function spendFleetSyncLateRetry(
  db: Database,
  nowMs: number = Date.now()
): { startedAt: number; airlines: string[] } | null {
  return db
    .transaction(() => {
      const at = lateRetryLookAt(db, nowMs);
      const run = readRun(db);
      if (at === null || at > nowMs || !run?.finished || !run.failed?.length) return null;
      writeRun(db, { ...run, lateRetried: true, touchedAt: nowMs });
      return { startedAt: run.startedAt, airlines: run.failed };
    })
    .immediate();
}

const skipSpreadsheet: typeof syncFromSpreadsheet = async () => ({ success: true, synced: 0 });

export interface FleetSyncJobOptions {
  clock?: JobClock;
  sync?: typeof syncFullFleet;
}

/** Daily FR24 roster sync keeping united_fleet populated. */
export function startFleetSync(db: Database, opts: FleetSyncJobOptions = {}): JobHandle {
  const clock = opts.clock;
  const nowMs = () => (clock ? clock.now() : Date.now());
  const sync = opts.sync ?? syncFullFleet;

  // Set when the server stops the job. A run that returns after that, in the
  // shutdown's drain, may have lost its browser to the shutdown: only a
  // whole success then counts as ended by itself.
  let stopping = false;
  const pause = (ms: number) =>
    clock ? new Promise<void>((r) => clock.setTimeout(r, ms)) : sleep(ms);
  const later = (fn: () => void, ms: number) =>
    clock ? clock.setTimeout(fn, ms) : setTimeout(fn, ms);
  const cancel = (t: ReturnType<typeof setTimeout>) =>
    clock ? clock.clearTimeout(t) : clearTimeout(t);

  /** Logs each airline's result and feeds the roster's source health. */
  const report = (span: { setTag(k: string, v: unknown): unknown }, results: FR24SyncResult[]) => {
    for (const r of results) {
      span.setTag(`fr24.${r.airline}.success`, r.success ? 1 : 0);
      span.setTag(`fr24.${r.airline}.total`, r.total);
      span.setTag(`fr24.${r.airline}.new`, r.new);
      // success with an error set = a regional roster was missing.
      if (r.success && !r.error) recordSourceSuccess(db, "fleet_roster", r.airline);
      else recordSourceFailure(db, "fleet_roster", r.airline, r.success ? "partial" : "error");
      if (r.success) {
        info(
          `Scheduled fleet sync (${r.airline}): ${r.total} aircraft (${r.new} new, ${r.updated} updated)`
        );
      } else {
        logError(`Scheduled FR24 sync failed (${r.airline})`, r.error);
      }
    }
  };

  // The start of the run this process's scheduler last opened, until its
  // tick's run takes it.
  let opened: number | null = null;

  /** For a tick with no run of its own: waits out a run another process may
   * still be at, then retries it once if it was cut. */
  const retryIfCut = async (): Promise<number | null> => {
    // Long enough for a deploy's old process to finish or fall quiet.
    const until = nowMs() + FLEET_SYNC_QUIET_MS + 30 * 60_000;
    while (!stopping && fleetSyncCut(db, nowMs()) === "wait" && nowMs() < until) {
      await pause(FLEET_SYNC_RESUME_RECHECK_MS);
    }
    if (stopping) return null;
    const stamp = spendFleetSyncRetry(db, nowMs());
    if (stamp === null) {
      info(
        "Fleet sync: the day's run is not this tick's (begun under a day ago, or its stamp was refused) and needs no retry; not pulling"
      );
    }
    return stamp;
  };

  const runSync = async (ctx: JobRunContext) => {
    // Every call below is made only once the record says whose run it is:
    // a scheduled run's start written by this process's own scheduler (as
    // before, the guard against a crash-looping deploy), or a retry's one
    // chance spent.
    const mine = opened;
    opened = null;
    let startedAt: number | null;
    try {
      if (ctx.resuming) {
        startedAt = spendFleetSyncRetry(db, nowMs());
      } else {
        startedAt = ownRun(db, mine);
        // The day's run was opened by another process, or the database
        // refused the stamp: no run of this tick's own, but the other one
        // may have been cut.
        if (startedAt === null) startedAt = await retryIfCut();
      }
    } catch (err) {
      logError("Fleet sync: could not record the run's start; skipping it", err);
      return;
    }
    if (startedAt === null) return;
    const resumed = ctx.resuming === true || readRun(db)?.resumed === true;
    const run = startedAt;
    const touch = () => {
      changeRun(db, run, (r) => ({ ...r, touchedAt: nowMs() }));
    };
    let whole = false;
    let failed: string[] = [];
    try {
      await withSpan(
        "fleet_sync.run",
        async (span) => {
          span.setTag("job.type", "background");
          span.setTag("resumed", resumed);

          info(
            resumed
              ? "Trying again, once, the FR24 fleet sync a restart cut..."
              : "Starting scheduled FR24 fleet sync..."
          );
          const result = await sync(db, { onAttempt: touch });
          whole = result.fr24.every((r) => r.success && !r.error);
          failed = result.fr24.filter((r) => !r.success).map((r) => r.airline);
          report(span, result.fr24);

          if (result.spreadsheet.success) {
            info(`Spreadsheet sync: ${result.spreadsheet.synced} new planes added to fleet`);
          }
        },
        { "job.type": "background" }
      );
    } catch (err) {
      logError("Scheduled fleet sync error", err);
    }
    if (stopping && !whole) {
      warn(
        "Fleet sync: the run ended short while the server stopped; leaving it to be tried again"
      );
      return;
    }
    // Reached only by a run that ended by itself, failed or not: a failing
    // sync is not tried again whole at the next restart; its failed airlines
    // are owed one late try instead. A cut process never gets here.
    try {
      const at = nowMs();
      changeRun(db, run, (r) => ({ ...r, finished: true, touchedAt: at, endedAt: at, failed }));
    } catch (err) {
      logError("Fleet sync: could not record the run's end", err);
    }
  };

  /** The one late try of a run's failed airlines: only those, one page try
   * each (no in-run retry), no spreadsheet. Spent before its first call, so a
   * restart in it loses it rather than pulling again. */
  const runLateRetry = async (startedAt: number, codes: string[]) => {
    const airlines = enabledAirlines().filter((a) => a.fr24Slug && codes.includes(a.code));
    if (airlines.length === 0) return;
    const touch = () => {
      changeRun(db, startedAt, (r) => ({ ...r, touchedAt: nowMs() }));
    };
    try {
      await withSpan(
        "fleet_sync.late_retry",
        async (span) => {
          span.setTag("job.type", "background");
          info(
            `Fleet sync: late retry of FR24 ${airlines.map((a) => a.code).join(", ")}, once, ${FLEET_SYNC_LATE_RETRY_GAP_MS / 3_600_000} h after the run that failed it`
          );
          const result = await sync(db, {
            airlines,
            retryGapMs: 0,
            spreadsheet: skipSpreadsheet,
            onAttempt: touch,
          });
          report(span, result.fr24);
        },
        { "job.type": "background" }
      );
    } catch (err) {
      logError("Fleet sync: late retry error", err);
    }
  };

  let lateTimer: ReturnType<typeof setTimeout> | null = null;
  /** Sets this process's one timer for the late try's next look, if one can
   * come. Called at boot and after every tick, so a process that booted
   * before another process's run ended still takes up its late try. */
  const armLateRetry = (minDelayMs = 0) => {
    if (stopping) return;
    let at: number | null;
    try {
      at = lateRetryLookAt(db, nowMs());
    } catch (err) {
      logError("Fleet sync: could not read whether a late retry is owed", err);
      return;
    }
    if (lateTimer !== null) cancel(lateTimer);
    lateTimer = null;
    if (at === null) return;
    lateTimer = later(() => void lookLate(), Math.max(minDelayMs, at - nowMs()));
  };
  const lookLate = async () => {
    lateTimer = null;
    if (stopping) return;
    let spent: { startedAt: number; airlines: string[] } | null;
    try {
      spent = spendFleetSyncLateRetry(db, nowMs());
    } catch (err) {
      logError("Fleet sync: could not record the late retry's start; skipping it", err);
      return;
    }
    if (spent === null) return armLateRetry();
    await runLateRetry(spent.startedAt, spent.airlines);
  };

  let lastStartedAt: string | null = null;
  try {
    lastStartedAt = getMeta(db, FLEET_SYNC_META_KEY, "ALL");
  } catch (err) {
    logError("Fleet sync: could not read last-run stamp; running on the boot schedule", err);
  }

  // With `stamps` the daily interval counts from the first run. Without it,
  // it counted from boot, beside a first run held back to 24 h after the
  // last: a process up a day ran the sync twice, the second at the hour of
  // its boot.
  const handle = startJob({
    name: "fleet_sync",
    intervalMs: FLEET_SYNC_INTERVAL_MS,
    initialDelayMs: FLEET_SYNC_MIN_DELAY_MS,
    stamps: fleetSyncStamps(db, (ms) => {
      opened = ms;
    }),
    clock,
    resume: {
      check: () => {
        const at = nowMs();
        const verdict = fleetSyncCut(db, at);
        if (verdict === "none") {
          const run = readRun(db);
          if (run && !run.finished && run.resumed && run.startedAt === readStampMs(db)) {
            warn(
              "Fleet sync: the last run was cut and already tried again once; leaving it to the next day's run"
            );
          }
        }
        return verdict;
      },
      recheckMs: FLEET_SYNC_RESUME_RECHECK_MS,
      minLeadMs: FLEET_SYNC_RESUME_MIN_LEAD_MS,
    },
    run: async (ctx) => {
      try {
        await runSync(ctx);
      } finally {
        armLateRetry();
      }
    },
  });
  armLateRetry(FLEET_SYNC_MIN_DELAY_MS);

  const initialDelayMs = fleetSyncInitialDelayMs(lastStartedAt, nowMs());
  info(
    `Fleet sync scheduled (every ${FLEET_SYNC_INTERVAL_MS / 1000 / 3600}h, first run in ${Math.round(initialDelayMs / 1000 / 60)}min)`
  );
  return {
    tick: () => handle.tick(),
    stop: () => {
      stopping = true;
      if (lateTimer !== null) cancel(lateTimer);
      lateTimer = null;
      handle.stop();
    },
  };
}

// CLI usage
if (import.meta.main) {
  const args = process.argv.slice(2);
  const mode = args[0] || "full";

  console.log(`Fleet sync mode: ${mode}\n`);
  const db = initializeDatabase();

  if (mode === "fr24") {
    syncFleetFromFR24(db)
      .then((result) => {
        console.log("\n=== FR24 Sync Results ===");
        console.log(`Success: ${result.success}`);
        console.log(`Total aircraft: ${result.total}`);
        console.log(`New: ${result.new}`);
        console.log(`Updated: ${result.updated}`);
        if (result.error) console.log(`Error: ${result.error}`);
      })
      .catch((err) => {
        console.error("FR24 sync failed:", err);
        process.exit(1);
      });
  } else if (mode === "spreadsheet") {
    syncFromSpreadsheet(db)
      .then((result) => {
        console.log("\n=== Spreadsheet Sync Results ===");
        console.log(`Success: ${result.success}`);
        console.log(`Synced: ${result.synced}`);
        if (result.error) console.log(`Error: ${result.error}`);
      })
      .catch((err) => {
        console.error("Spreadsheet sync failed:", err);
        process.exit(1);
      });
  } else {
    syncFullFleet(db)
      .then((result) => {
        console.log("\n=== Full Fleet Sync Results ===");
        for (const r of result.fr24) {
          console.log(`\nFR24 (${r.airline}):`);
          console.log(`  Success: ${r.success}`);
          console.log(`  Total: ${r.total}`);
          console.log(`  New: ${r.new}`);
          console.log(`  Updated: ${r.updated}`);
          if (r.error) console.log(`  Error: ${r.error}`);
        }
        console.log("\nSpreadsheet:");
        console.log(`  Success: ${result.spreadsheet.success}`);
        console.log(`  Synced: ${result.spreadsheet.synced}`);
        if (result.spreadsheet.error) console.log(`  Error: ${result.spreadsheet.error}`);
      })
      .catch((err) => {
        console.error("Full fleet sync failed:", err);
        process.exit(1);
      });
  }
}
