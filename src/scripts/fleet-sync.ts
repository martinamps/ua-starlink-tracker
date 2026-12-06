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
// The scheduler stamps a run in the same tick that starts it.
const FLEET_SYNC_OPEN_SLACK_MS = 60_000;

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

/** The start stamp, kept in the meta key the scheduler has always used, so
 * a deploy of this doesn't run the sync again. Each start also opens the
 * run's record, in the same transaction, so the two never name different
 * runs. A start under FLEET_SYNC_MIN_GAP_MS after the stored one writes
 * nothing, and its run then finds no record opened for it. */
function fleetSyncStamps(db: Database): JobStampStore {
  return {
    read: () => readStampMs(db),
    write: (_name, ms) =>
      db.transaction(() => {
        const prev = usableStampMs(readStampMs(db), ms);
        if (prev !== null && ms - prev < FLEET_SYNC_MIN_GAP_MS) return;
        // The stamp is stored to the millisecond: the record must match it.
        const at = new Date(ms);
        setMeta(db, FLEET_SYNC_META_KEY, at.toISOString(), "ALL");
        writeRun(db, {
          startedAt: at.getTime(),
          touchedAt: at.getTime(),
          finished: false,
          resumed: false,
        });
      })(),
  };
}

/** Whether the stored record was opened for a scheduled run starting now. */
function openedForThisRun(db: Database, nowMs: number): number | null {
  const stamp = readStampMs(db);
  const run = readRun(db);
  if (stamp === null || !run || run.startedAt !== stamp) return null;
  if (run.finished || run.resumed) return null;
  if (Math.abs(nowMs - stamp) > FLEET_SYNC_OPEN_SLACK_MS) return null;
  return stamp;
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

  /** Spends the cut run's one retry, if it is still due; its start, or null. */
  const spendRetry = (): number | null => {
    const at = nowMs();
    const stamp = readStampMs(db);
    if (stamp === null || fleetSyncCut(db, at) !== "resume") return null;
    return changeRun(db, stamp, (r) => ({ ...r, resumed: true, touchedAt: at })) ? stamp : null;
  };

  /** For a tick with no run of its own: waits out a run another process may
   * still be at, then retries it once if it was cut. */
  const retryIfCut = async (): Promise<number | null> => {
    // Long enough for a deploy's old process to finish or fall quiet.
    const until = nowMs() + FLEET_SYNC_QUIET_MS + 30 * 60_000;
    while (!stopping && fleetSyncCut(db, nowMs()) === "wait" && nowMs() < until) {
      await pause(FLEET_SYNC_RESUME_RECHECK_MS);
    }
    if (stopping) return null;
    const stamp = spendRetry();
    if (stamp === null) {
      info(
        "Fleet sync: the day's run is not this tick's (begun under a day ago, or its stamp was refused) and needs no retry; not pulling"
      );
    }
    return stamp;
  };

  const runSync = async (ctx: JobRunContext) => {
    // Every call below is made only once the record says whose run it is:
    // a scheduled run's start written by the scheduler (as before, the guard
    // against a crash-looping deploy), or a retry's one chance spent.
    let startedAt: number | null;
    try {
      if (ctx.resuming) {
        startedAt = spendRetry();
      } else {
        startedAt = openedForThisRun(db, nowMs());
        // The day's run was begun by another process since this one booted,
        // or the database refused the stamp: no run of this tick's own, but
        // the other one may have been cut.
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

          for (const r of result.fr24) {
            span.setTag(`fr24.${r.airline}.success`, r.success ? 1 : 0);
            span.setTag(`fr24.${r.airline}.total`, r.total);
            span.setTag(`fr24.${r.airline}.new`, r.new);
            // success with an error set = a regional roster was missing.
            if (r.success && !r.error) recordSourceSuccess(db, "fleet_roster", r.airline);
            else
              recordSourceFailure(db, "fleet_roster", r.airline, r.success ? "partial" : "error");
            if (r.success) {
              info(
                `Scheduled fleet sync (${r.airline}): ${r.total} aircraft (${r.new} new, ${r.updated} updated)`
              );
            } else {
              logError(`Scheduled FR24 sync failed (${r.airline})`, r.error);
            }
          }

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
    // sync is not tried again at the next restart. A cut process never gets
    // here.
    try {
      changeRun(db, run, (r) => ({ ...r, finished: true, touchedAt: nowMs() }));
    } catch (err) {
      logError("Fleet sync: could not record the run's end", err);
    }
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
    stamps: fleetSyncStamps(db),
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
    run: runSync,
  });

  const initialDelayMs = fleetSyncInitialDelayMs(lastStartedAt, nowMs());
  info(
    `Fleet sync scheduled (every ${FLEET_SYNC_INTERVAL_MS / 1000 / 3600}h, first run in ${Math.round(initialDelayMs / 1000 / 60)}min)`
  );
  return {
    tick: () => handle.tick(),
    stop: () => {
      stopping = true;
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
