/**
 * Qatar Airways schedule + equipment ingester.
 *
 * Polls QR's flight-status API on 128 curated route directions, for every date
 * Qatar has published (~7 days ahead). Each hour it asks only for the pages
 * that are due, soonest departures most often (qatar-read-plan.ts). Each
 * successful fetch writes:
 *   - qatar_schedule: the scheduled equipment per flight + date;
 *   - qatar_equipment_history: one row per leg per operating day, kept 60
 *     days, which answers dates beyond the window from observed types;
 *   - qatar_fetch_coverage: that (route, date) was read, so an in-window
 *     "no rows" can be trusted as "doesn't operate that day".
 * The check-flight surfaces read only these tables — we never proxy live
 * calls per the CLAUDE.md upstream-citizenship rule.
 *
 * A read takes a minute or two, and a deploy inside it stops it part way. Its
 * list of calls and its place in it are therefore stored, and each call is
 * taken there before it is made (meta QR:qatarReadProgress); a new process
 * that finds the place short of the end and quiet makes the remaining calls. A
 * call is taken once, by one process: the whole read never asks a route and
 * date twice, however often it is cut.
 * A read that has lain cut too long is left to the next scheduled run
 * instead (RESUME_MAX_BEHIND_MS): finished late, its calls would land beside
 * the next whole read's.
 * While a deploy has two processes running, the hour can come due in both;
 * the second follows the first's read instead of starting its own, and
 * finishes it if the first is stopped.
 *
 * Why route-pull and not flight-number sweep:
 *   - QR1xx–QR15xx is sparsely populated; sweeping numbers would waste 80% of
 *     calls on FS_NOT_FOUND.
 *   - One by-route call returns every daily frequency on that route in one
 *     shot — far better signal-per-request.
 *   - Top routes give us coverage for the questions users actually ask.
 *
 * CLI:
 *   bun src/scripts/qatar-schedule-ingester.ts            # one-shot ingest
 *   bun src/scripts/qatar-schedule-ingester.ts --routes   # print route list
 */

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { AIRLINES } from "../airlines/registry";
import {
  type QatarFlight,
  type RouteCall,
  dohDateISO,
  fetchByRoute,
  isQatarFreighterEquipment,
  qatarEquipmentToWifi,
} from "../api/qatar-status";
import { addDaysISO } from "../api/qatar-verdict";
import {
  countQatarForwardSchedule,
  getMeta,
  getQatarFetchCoverage,
  initializeDatabase,
  markQatarHistoryStale,
  metaJobStamps,
  pruneQatarEquipmentHistory,
  pruneQatarFetchCoverage,
  pruneQatarScheduleBefore,
  pruneQatarScheduleGlobalBefore,
  recordQatarFetchCoverage,
  setMeta,
  stampLastUpdated,
  upsertQatarEquipmentHistory,
  upsertQatarSchedule,
} from "../database/database";
import {
  type RobotsFetcher,
  fetchRobotsTxt,
  mayAskSite,
  readerStatus,
  recordAnswer,
  recordRefusal,
  recordSilentRun,
} from "../database/reader-hold";
import { recordSourceFailure, recordSourceSuccess } from "../database/source-health";
import { COUNTERS, metrics, normalizeAirlineTag, withSpan } from "../observability";
import { airportLocalDate } from "../utils/airport-tz";
import {
  type JobClock,
  type JobHandle,
  type JobRunContext,
  type ResumeVerdict,
  STAMP_SKEW_TOLERANCE_MS,
  startJob,
} from "../utils/job-runner";
import { info, error as logError, warn } from "../utils/logger";
import { SiteRefusedError } from "../utils/site-refusal";
import { sleep } from "../utils/sleep";
import {
  MAX_CALLS_PER_READ,
  type QatarMisses,
  type QatarPage,
  directionOfPage,
  legsByPage,
  planQatarRead,
  qatarPageKey,
} from "./qatar-read-plan";

const INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const STARTUP_DELAY_MS = 45_000; // stagger after server boot
const PER_ROUTE_DELAY_MS = 400; // ~1.5/s — well under any plausible limit
const HISTORY_KEEP_DAYS = 60;
const COVERAGE_KEEP_DAYS = 10;
// qatar_schedule rows older than this can only be off-pair leftovers the
// route-scoped prune never matches.
const SCHEDULE_GLOBAL_PRUNE_SEC = 48 * 3600;
// Stop early when the upstream is down: each null costs ~18s of retries, and
// a full read's outage would run into the next hour's. A healthy
// run with a clustered regional error streak must NOT trip it.
const BREAKER_NULL_STREAK = 15;
// The same for calls that got no answer at all, once others were answered: the
// site has stopped answering us partway. An error message is an answer, so a
// regional error of any length doesn't count here.
const BREAKER_SILENT_STREAK = 20;
// After this many unanswered calls in a row each further one is made once, and
// where the last read broke off, this one ends.
const RETRY_UNTIL_SILENT_STREAK = 3;
// And the same for a site that drops requests here and there: once this many
// got no answer, retries included, a read ends at the next page that fails, and
// the pages it didn't reach are due in the next one. So the more a site drops,
// the less it is asked: about 60 requests an hour where half are lost. A good
// read loses under ten.
const LOST_PER_READ = 30;
// Such a read counts as broken off if more than this share of it was lost.
// Below it the site is overloaded rather than turning us away: we go on, slower.
const BROKEN_OFF_LOST_SHARE = 0.5;
// And if more than this share of its pages failed, once it asked for so many:
// there an error message is as good as silence. The site is turning us down.
const BREAKER_MIN_ATTEMPTS = 60;
const BREAKER_FAILURE_RATIO = 0.5;
// Stop too when the site answers, but empty: this many pages that had a flight
// to come, and not one flight in the whole read so far.
const BREAKER_EMPTY_STREAK = 15;
// A short read can be all pages with no flight that day; only a longer one
// that brings none says the source is blocked or reshaped.
const JUDGE_EMPTY_MIN_CALLS = 30;
const READ_PROGRESS_META = "qatarReadProgress";
/** The pages asked in vain since they were last read (QatarMisses). */
const MISSES_META = "qatarPageMisses";
// A live read takes its next call within one fetch and its retries (3 × 5 s
// timeouts + 2 × 1.5 s backoff) plus the pacing delay. Quiet for longer than
// that, the process that was reading is gone.
const READ_QUIET_MS = 30_000;
const RESUME_RECHECK_MS = 15_000;
// A read is under five minutes; one resumed later than this could still be
// running when the next hourly read is due, and make it skip.
const RESUME_MIN_LEAD_MS = 10 * 60_000;
// How far behind a cut read may be when a new process's boot takes it up: the
// time it has lain between one run's last call and the next run's takeover,
// added up over every cut. Each call still to make comes that much later than
// its turn, and so that much nearer the next whole read, which the stamp keeps
// on the hour: a rolling hour then holds a whole read and what a read asks in
// that time. Uncapped that reached a second whole read (a crash at the read's
// start, back ten minutes on). The read's age is no
// measure of it: taken up at any age past one read's length, the remainder
// lands whole in the next read's hour. A deploy costs under READ_QUIET_MS +
// RESUME_RECHECK_MS, the new process being up and asking; a restart with
// nothing running costs its gap and STARTUP_DELAY_MS. Their sum lets either
// through, and holds what rides on an hour's calls to 225 at the pacing
// floor, about 120 at the usual pace, for a read the runner began (one begun
// by hand keeps no hour). A read further behind is left to the next scheduled
// run: a whole read, or of a read begun under JOIN_MAX_AGE_MS before it, the
// rest. A scheduled run's takeover is counted like a boot's, though a run
// that joins late has just set the hour anew: the count may then leave a read
// it could have finished, never finish one it should have left.
const RESUME_MAX_BEHIND_MS = STARTUP_DELAY_MS + READ_QUIET_MS + RESUME_RECHECK_MS;
// A scheduled run that meets another process's unfinished read joins it only
// if it began this recently. In a deploy the two starts are seconds apart.
const JOIN_MAX_AGE_MS = INTERVAL_MS / 2;
// A resumed read takes no call this close to the end of its hour: slowed by
// timeouts it would otherwise run into the next whole read and make it skip.
// Longer than one fetch with its retries.
const RESUME_STOP_BEFORE_HOUR_MS = 60_000;

/**
 * High-traffic QR routes. Each direction is a separate API call. Curated for
 * (a) US/EU long-haul where users care most, (b) coverage of every passenger
 * subfleet (B777, A350, B787, B788), (c) major Middle East / Asia / Africa.
 *
 * What each one is asked, and how often, is qatar-read-plan.ts's. A refusal
 * ends the read at once, and the site is then left alone
 * (database/reader-hold.ts).
 */
export const ROUTES: Array<[string, string]> = [
  // North America
  ["DOH", "JFK"],
  ["JFK", "DOH"],
  ["DOH", "ORD"],
  ["ORD", "DOH"],
  ["DOH", "IAD"],
  ["IAD", "DOH"],
  ["DOH", "DFW"],
  ["DFW", "DOH"],
  ["DOH", "LAX"],
  ["LAX", "DOH"],
  ["DOH", "SEA"],
  ["SEA", "DOH"],
  ["DOH", "BOS"],
  ["BOS", "DOH"],
  ["DOH", "MIA"],
  ["MIA", "DOH"],
  ["DOH", "ATL"],
  ["ATL", "DOH"],
  ["DOH", "PHL"],
  ["PHL", "DOH"],
  ["DOH", "YYZ"],
  ["YYZ", "DOH"],
  ["DOH", "YUL"],
  ["YUL", "DOH"],
  // Europe — UK/Ireland
  ["DOH", "LHR"],
  ["LHR", "DOH"],
  ["DOH", "MAN"],
  ["MAN", "DOH"],
  ["DOH", "EDI"],
  ["EDI", "DOH"],
  ["DOH", "DUB"],
  ["DUB", "DOH"],
  // Europe — continent
  ["DOH", "CDG"],
  ["CDG", "DOH"],
  ["DOH", "FRA"],
  ["FRA", "DOH"],
  ["DOH", "MUC"],
  ["MUC", "DOH"],
  ["DOH", "AMS"],
  ["AMS", "DOH"],
  ["DOH", "MAD"],
  ["MAD", "DOH"],
  ["DOH", "BCN"],
  ["BCN", "DOH"],
  ["DOH", "FCO"],
  ["FCO", "DOH"],
  ["DOH", "MXP"],
  ["MXP", "DOH"],
  ["DOH", "ZRH"],
  ["ZRH", "DOH"],
  ["DOH", "VIE"],
  ["VIE", "DOH"],
  ["DOH", "CPH"],
  ["CPH", "DOH"],
  ["DOH", "ARN"],
  ["ARN", "DOH"],
  ["DOH", "OSL"],
  ["OSL", "DOH"],
  ["DOH", "WAW"],
  ["WAW", "DOH"],
  ["DOH", "IST"],
  ["IST", "DOH"],
  // Asia
  ["DOH", "SIN"],
  ["SIN", "DOH"],
  ["DOH", "BKK"],
  ["BKK", "DOH"],
  ["DOH", "HKG"],
  ["HKG", "DOH"],
  ["DOH", "PVG"],
  ["PVG", "DOH"],
  ["DOH", "PEK"],
  ["PEK", "DOH"],
  ["DOH", "ICN"],
  ["ICN", "DOH"],
  ["DOH", "NRT"],
  ["NRT", "DOH"],
  ["DOH", "HND"],
  ["HND", "DOH"],
  ["DOH", "KUL"],
  ["KUL", "DOH"],
  ["DOH", "CGK"],
  ["CGK", "DOH"],
  ["DOH", "MNL"],
  ["MNL", "DOH"],
  ["DOH", "DEL"],
  ["DEL", "DOH"],
  ["DOH", "BOM"],
  ["BOM", "DOH"],
  ["DOH", "BLR"],
  ["BLR", "DOH"],
  ["DOH", "MAA"],
  ["MAA", "DOH"],
  ["DOH", "CCU"],
  ["CCU", "DOH"],
  ["DOH", "HYD"],
  ["HYD", "DOH"],
  ["DOH", "CMB"],
  ["CMB", "DOH"],
  ["DOH", "DAC"],
  ["DAC", "DOH"],
  // Australia
  ["DOH", "SYD"],
  ["SYD", "DOH"],
  ["DOH", "MEL"],
  ["MEL", "DOH"],
  ["DOH", "PER"],
  ["PER", "DOH"],
  ["DOH", "BNE"],
  ["BNE", "DOH"],
  ["DOH", "AKL"],
  ["AKL", "DOH"],
  // Middle East / Africa
  ["DOH", "RUH"],
  ["RUH", "DOH"],
  ["DOH", "JED"],
  ["JED", "DOH"],
  ["DOH", "MCT"],
  ["MCT", "DOH"],
  ["DOH", "CAI"],
  ["CAI", "DOH"],
  ["DOH", "JNB"],
  ["JNB", "DOH"],
  ["DOH", "CPT"],
  ["CPT", "DOH"],
  ["DOH", "NBO"],
  ["NBO", "DOH"],
  // South America
  ["DOH", "GRU"],
  ["GRU", "DOH"],
  ["DOH", "EZE"],
  ["EZE", "DOH"],
];

/** Marks the runs of this process: one of them still holding the stored read
 * is a run the job runner abandoned, not another process at work. */
const PROCESS_ID = randomUUID();

/**
 * One read's place, shared by every process on the database: its calls in
 * order, of which `next` have been taken. The calls are stored because they
 * are chosen by the clock and by what is on record, so a resume would
 * otherwise choose others.
 */
interface ReadProgress {
  /** The run that may take calls, as "<process>/<run>"; a resume replaces it. */
  owner: string;
  startedAt: number;
  /** When a call was last taken, epoch ms. */
  touchedAt: number;
  /** "DOH-JFK-2026-12-01" */
  calls: string[];
  next: number;
  ok: number;
  failed: number;
  /** The run that owned it ended it itself, whole or by the breaker. */
  done: boolean;
  /** How long it has lain cut before each takeover, in all. Absent from a
   * read stored by the release before this field. */
  behindMs?: number;
}

const CALL_KEY = /^[A-Z]{3}-[A-Z]{3}-\d{4}-\d{2}-\d{2}$/;

function pageOfCall(key: string): QatarPage {
  return { origin: key.slice(0, 3), destination: key.slice(4, 7), date: key.slice(8) };
}

function readProgress(db: Database): ReadProgress | null {
  const raw = getMeta(db, READ_PROGRESS_META, "QR");
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<ReadProgress>;
    const numbers = [p.startedAt, p.touchedAt, p.next, p.ok, p.failed];
    if (
      typeof p.owner !== "string" ||
      typeof p.done !== "boolean" ||
      !Array.isArray(p.calls) ||
      p.calls.length === 0 ||
      !p.calls.every((c) => typeof c === "string" && CALL_KEY.test(c)) ||
      !numbers.every((n) => typeof n === "number" && Number.isFinite(n)) ||
      (p.behindMs !== undefined &&
        !(typeof p.behindMs === "number" && Number.isFinite(p.behindMs) && p.behindMs >= 0))
    ) {
      return null;
    }
    return p as ReadProgress;
  } catch {
    return null;
  }
}

function writeProgress(db: Database, p: ReadProgress): void {
  setMeta(db, READ_PROGRESS_META, JSON.stringify(p), "QR");
}

/** Without those too old for the plan, which asks for nothing before yesterday. */
function pageMisses(db: Database, atSec: number): QatarMisses {
  const yesterday = addDaysISO(new Date(atSec * 1000).toISOString().slice(0, 10), -1);
  try {
    const misses = JSON.parse(getMeta(db, MISSES_META, "QR") ?? "{}") as QatarMisses | null;
    return Object.fromEntries(
      Object.entries(misses ?? {}).filter(([page]) => pageOfCall(page).date >= yesterday)
    );
  } catch {
    return {};
  }
}

/** Notes that a page was asked in vain, or that it was read. */
function notePage(db: Database, page: string, atSec: number, read: boolean): void {
  db.transaction(() => {
    const { [page]: before, ...others } = pageMisses(db, atSec);
    if (read && !before) return;
    const misses = read
      ? others
      : { ...others, [page]: { at: atSec, times: (before?.times ?? 0) + 1 } };
    setMeta(db, MISSES_META, JSON.stringify(misses), "QR");
  }).immediate();
}

/** Applies `change` to the stored read if `owner` still holds it. Read and
 * write are one immediate transaction, so two processes on the same file can
 * never both pass: that is what keeps a call from being made twice. */
function changeOwnRead(
  db: Database,
  owner: string,
  change: (p: ReadProgress) => ReadProgress | null
): boolean {
  return db
    .transaction(() => {
      const p = readProgress(db);
      if (!p || p.owner !== owner || p.done) return false;
      const changed = change(p);
      if (!changed) return false;
      writeProgress(db, changed);
      return true;
    })
    .immediate();
}

function cutVerdict(p: ReadProgress | null, nowMs: number): ResumeVerdict {
  if (!p || p.done) return "none";
  // Past the hour the next whole read is due or running; calls made now would
  // repeat routes inside its hour.
  if (nowMs - p.startedAt >= INTERVAL_MS) return "none";
  // Written while the clock ran ahead: it would read as "just touched" until
  // real time caught up, and hold every later run back to wait for it.
  if (Math.max(p.startedAt, p.touchedAt) > nowMs + STAMP_SKEW_TOLERANCE_MS) return "none";
  if (nowMs - p.touchedAt < READ_QUIET_MS) return "wait";
  return "resume";
}

/** What the read's `behindMs` becomes if it is taken over at `nowMs`. */
function behindIfTakenUp(p: ReadProgress, nowMs: number): number {
  return (p.behindMs ?? 0) + Math.max(0, nowMs - p.touchedAt);
}

function resumableVerdict(p: ReadProgress | null, nowMs: number): ResumeVerdict {
  const verdict = cutVerdict(p, nowMs);
  if (verdict !== "resume" || !p) return verdict;
  return behindIfTakenUp(p, nowMs) > RESUME_MAX_BEHIND_MS ? "none" : "resume";
}

/** Whether the stored read was cut by a restart and can be finished now. */
export function qatarReadCut(db: Database, nowMs: number = Date.now()): ResumeVerdict {
  return cutVerdict(readProgress(db), nowMs);
}

/** The same for a booting process (JobOptions.resume), which finishes a cut
 * read between two scheduled runs: not one further behind than
 * RESUME_MAX_BEHIND_MS. A scheduled run that joins a read is an hour from the
 * next and goes by qatarReadCut alone. */
export function qatarReadResumable(db: Database, nowMs: number = Date.now()): ResumeVerdict {
  return resumableVerdict(readProgress(db), nowMs);
}

/** YYYY-MM-DD in DOH local time (UTC+3, no DST) for an epoch-ms instant. */
function dohDateFromMs(ms: number): string {
  return dohDateISO(Math.floor(ms / 1000));
}

const stripZeros = (fn: string) => fn.replace(/^0+/, "") || "0";

/**
 * A by-route response lists every flight on the pair, including other
 * carriers' legs and codeshares marketed under another number; only QR's own
 * operated flight belongs in QR answers. Freighters are not bookable.
 */
function isOwnPassengerFlight(f: QatarFlight): boolean {
  if (!f.flightNumber || !f.scheduledDeparture) return false;
  if (f.carrier && f.carrier.toUpperCase() !== "QR") return false;
  if (f.mktFlightNumber && stripZeros(f.mktFlightNumber) !== stripZeros(f.flightNumber)) {
    return false;
  }
  return !isQatarFreighterEquipment(f.equipmentCode);
}

function flightToRow(f: QatarFlight, scheduledDate: string, nowSec: number) {
  const verdict = qatarEquipmentToWifi(f.equipmentCode);
  return {
    flight_number: `QR${stripZeros(f.flightNumber)}`,
    scheduled_date: scheduledDate,
    departure_airport: f.departureAirport,
    arrival_airport: f.arrivalAirport,
    departure_time: f.scheduledDeparture,
    arrival_time: f.scheduledArrival,
    equipment_code: f.equipmentCode,
    wifi_verdict: verdict,
    flight_status: f.flightStatus,
    last_updated: nowSec,
  };
}

/** Departure-airport local date; unmapped airports fall back to UTC. */
function serviceDate(departureAirport: string, departureSec: number): string {
  return (
    airportLocalDate(departureAirport, departureSec) ??
    new Date(departureSec * 1000).toISOString().slice(0, 10)
  );
}

interface IngestStats {
  routes_attempted: number;
  routes_failed: number;
  flights_upserted: number;
  history_upserted: number;
  history_staled: number;
  /** Current forward schedule by stored verdict, not this run's tally. */
  by_verdict: { Starlink: number; Rolling: number; None: number };
  pruned: number;
  /** Pages due when the read began; more than it asks when they pile up. */
  pages_due: number;
  breaker_tripped: boolean;
  /** Qatar's site, or its robots.txt, refused this run, which ended it there. */
  refused: boolean;
  /** Calls already taken when this run took the read over; null on a run that
   * started the read. routes_attempted and routes_failed count the whole read. */
  resumed_at: number | null;
  /** "yielded": the read is another run's (a resume found nothing to finish,
   * or a successor took this run's read over); nothing more was written.
   * "held": the reader is held, or its site's robots.txt bars it now, and no
   * call was made (database/reader-hold.ts); nothing was written.
   * "idle": no page was due, and nothing was asked or written. */
  outcome: "success" | "partial" | "error" | "abandoned" | "yielded" | "held" | "idle";
}

export interface IngestOptions {
  /** A fixed instant for every date and stamp; tests. */
  now?: number;
  /** The moving clock when `now` is unset; defaults to Date.now. */
  clock?: () => number;
  /** Inter-fetch pacing; tests pass 0. */
  delayMs?: number;
  /** How a run waits on another process's read; defaults to sleep. */
  wait?: (ms: number) => Promise<void>;
  /** Stands for the process in a test that plays two on one database. */
  processId?: string;
  /** How the site's robots.txt is read; a stand-in for the site has none. */
  fetchRobots?: RobotsFetcher | null;
}

export async function ingestQatarSchedule(
  db: Database,
  fetchRoute: typeof fetchByRoute = fetchByRoute,
  ctx?: JobRunContext,
  opts: IngestOptions = {}
): Promise<IngestStats> {
  const clockMs = opts.clock ?? Date.now;
  const liveMs = () => opts.now ?? clockMs();
  const liveSec = () => Math.floor(liveMs() / 1000);
  const delayMs = opts.delayMs ?? PER_ROUTE_DELAY_MS;

  const stats: IngestStats = {
    routes_attempted: 0,
    routes_failed: 0,
    flights_upserted: 0,
    history_upserted: 0,
    history_staled: 0,
    by_verdict: { Starlink: 0, Rolling: 0, None: 0 },
    pruned: 0,
    pages_due: 0,
    breaker_tripped: false,
    refused: false,
    resumed_at: null,
    outcome: "success",
  };

  const { fetchRobots = fetchRoute === fetchByRoute ? fetchRobotsTxt : null } = opts;
  const leave = await mayAskSite(db, "qatar_schedule", fetchRobots, liveMs());
  if (leave !== "ask") {
    stats.refused = leave === "refused";
    stats.outcome = "held";
    return stats;
  }
  const { state, silentRuns } = readerStatus(db, "qatar_schedule");
  let held = state !== "reading";
  // The day's one try after a refusal, or the read after one that went
  // unanswered: it goes on only if its first call, made once, is answered.
  let trying = held || silentRuns > 0;
  const silentStreakMax = silentRuns > 0 ? RETRY_UNTIL_SILENT_STREAK : BREAKER_SILENT_STREAK;

  const processId = opts.processId ?? PROCESS_ID;
  const runId = `${processId}/${randomUUID()}`;
  const wait = opts.wait ?? sleep;
  const resuming = ctx?.resuming === true;

  // One decision, in one immediate transaction so that two processes can't
  // both make it: start this hour's read, finish one another process was cut
  // in, wait on one another process is still making, or leave it alone. While
  // a deploy has two processes running the hour comes due in both, and the
  // second must not start a second read.
  const enter = (followed: boolean) =>
    db
      .transaction(
        (): { read: ReadProgress; at: number; resumed: boolean } | "follow" | "leave" | "idle" => {
          const at = liveMs();
          const stored = readProgress(db);
          const verdict = resuming ? resumableVerdict(stored, at) : cutVerdict(stored, at);
          // A scheduled run joins only another process's read (one this process
          // still holds is a run the runner abandoned) and only a young one:
          // last hour's cut read is a few ms short of an hour old when the run
          // that replaces it comes due.
          const joinable =
            stored !== null &&
            (resuming ||
              (!stored.owner.startsWith(`${processId}/`) &&
                at - stored.startedAt < JOIN_MAX_AGE_MS));
          if (joinable && verdict === "wait") return "follow";
          if (joinable && verdict === "resume") {
            const mine = {
              ...stored,
              owner: runId,
              touchedAt: at,
              behindMs: behindIfTakenUp(stored, at),
            };
            writeProgress(db, mine);
            return { read: mine, at, resumed: true };
          }
          // The read it came for, or waited on, is closed, past its hour or
          // too far behind.
          if (resuming || followed) return "leave";
          const plan = planQatarRead(
            db,
            ROUTES,
            Math.floor(at / 1000),
            pageMisses(db, Math.floor(at / 1000))
          );
          stats.pages_due = plan.due;
          if (plan.due === 0) return "idle";
          // A fresh read replaces whatever is stored: a run still holding the
          // old record yields at its next call.
          const fresh: ReadProgress = {
            owner: runId,
            startedAt: at,
            touchedAt: at,
            calls: plan.pages.map(qatarPageKey),
            next: 0,
            ok: 0,
            failed: 0,
            done: false,
            behindMs: 0,
          };
          writeProgress(db, fresh);
          return { read: fresh, at, resumed: false };
        }
      )
      .immediate();

  let entered = enter(false);
  if (entered === "follow") {
    info("qatar-schedule-ingester: another process is reading; following its read");
  }
  while (entered === "follow") {
    await wait(RESUME_RECHECK_MS);
    if (ctx && !ctx.isCurrent()) {
      stats.outcome = "abandoned";
      return stats;
    }
    // Refused while this run waited: its unfinished read is not ours to go on with.
    if (!held && readerStatus(db, "qatar_schedule").state !== "reading") {
      stats.outcome = "held";
      return stats;
    }
    entered = enter(true);
  }
  if (entered === "leave" || entered === "idle") {
    stats.outcome = entered === "idle" ? "idle" : "yielded";
    return stats;
  }
  const read = entered.read;
  const now = entered.at;
  const nowSec = Math.floor(now / 1000);
  if (entered.resumed) {
    stats.resumed_at = read.next;
    stats.pages_due = read.calls.length;
  }
  const calls = read.calls.map(pageOfCall);
  const totalCalls = calls.length;
  let ok = read.ok;
  stats.routes_attempted = read.next;
  stats.routes_failed = read.failed;

  const fetchedRoutes = new Map<string, [string, string]>();
  if (stats.resumed_at !== null) {
    // The prune below is scoped to routes this read fetched; the ones read
    // before the cut are known only by their coverage rows.
    const readSince = Math.floor(read.startedAt / 1000);
    const covered = getQatarFetchCoverage(db, calls, [...new Set(calls.map((c) => c.date))]);
    for (const page of calls.slice(0, read.next)) {
      if ((covered.get(qatarPageKey(page)) ?? 0) < readSince) continue;
      fetchedRoutes.set(`${page.origin}-${page.destination}`, [page.origin, page.destination]);
    }
  }
  // A read that was going well before a restart cut it isn't on trial.
  if (entered.resumed && read.ok > 0) trying = held;
  let nullStreak = 0;
  let silentStreak = 0;
  // Requests this run made, and those of them that got no answer.
  let requests = 0;
  let lost = 0;
  // The site stopped answering, or turned most of it down, and the read ended there.
  let brokenOff = false;
  let answeredAt: number | null = null;
  // Pages with a flight still to come when this run began.
  const haveFlights = new Set<string>();
  for (const [key, legs] of legsByPage(db, [...new Set(calls.map((c) => c.date))])) {
    if (legs.some((l) => l.departure_time > nowSec)) haveFlights.add(key);
  }
  let emptied = 0;
  // The route directions with a page that was last asked in vain.
  const failing = new Set(Object.keys(pageMisses(db, nowSec)).map(directionOfPage));
  // The runner's next run can be due before the read's own hour ends, when
  // the read was started by something that writes no job stamp (the CLI).
  const resumeEnds = Math.min(
    read.startedAt + INTERVAL_MS,
    ctx?.nextRunAt ?? Number.POSITIVE_INFINITY
  );

  for (let call = read.next; call < totalCalls; call++) {
    const { origin, destination, date } = calls[call];
    if (stats.resumed_at !== null && liveMs() >= resumeEnds - RESUME_STOP_BEFORE_HOUR_MS) {
      warn(
        `qatar-schedule-ingester: the resumed read's hour is ending at call ${call} of ${totalCalls}; leaving the rest to the next whole read`
      );
      break;
    }
    // Abandoned during the pacing delay: the successor already holds the
    // stored read, so say which of the two this is before asking for a call.
    if (ctx && !ctx.isCurrent()) {
      logError("qatar-schedule-ingester: run was abandoned between calls; no further calls");
      stats.outcome = "abandoned";
      return stats;
    }
    // Taken before it is made: a call cut in flight may have reached Qatar,
    // so a resume starts after it rather than risk asking it again.
    if (
      !changeOwnRead(db, runId, (p) =>
        p.next === call ? { ...p, next: call + 1, touchedAt: liveMs() } : null
      )
    ) {
      info(
        `qatar-schedule-ingester: another run took this read over at call ${call} of ${totalCalls}; stopping`
      );
      stats.outcome = "yielded";
      return stats;
    }
    stats.routes_attempted++;
    const fetchStartSec = liveSec();
    let flights: QatarFlight[] | null = null;
    let refusal: SiteRefusedError | null = null;
    const askedAt = liveMs();
    const direction = directionOfPage(read.calls[call]);
    const knownToFail = failing.has(direction);
    const sent: RouteCall = {
      once: trying || silentStreak >= RETRY_UNTIL_SILENT_STREAK || knownToFail,
      answered: false,
      retries: 0,
    };
    try {
      flights = await fetchRoute(origin, destination, date, undefined, sent);
    } catch (err) {
      if (!(err instanceof SiteRefusedError)) throw err;
      refusal = err;
      // Before the abandoned check: a refusal counts whoever's run it met.
      recordRefusal(db, "qatar_schedule", err, liveMs(), askedAt);
    }
    // Past its first failure a direction says nothing more about the site while
    // others are answered: it ends no read and counts towards no pause. A site
    // that falls silent is still found out by the directions that were fine, and
    // the plan leaves one that goes on failing ever longer alone.
    const itsOwnFault = knownToFail && ok > 0;
    if (!itsOwnFault) {
      requests += 1 + sent.retries;
      lost += sent.retries + (sent.answered || flights !== null ? 0 : 1);
    }
    // A run the job runner has abandoned (stuck escape) settles its fetches
    // late — its upserts/prune/stamp would regress the successor's schedule
    // under a fresh lastUpdated. Log and discard before any further write.
    if (ctx && !ctx.isCurrent()) {
      logError(
        "qatar-schedule-ingester: run was abandoned mid-fetch; discarding results, no writes"
      );
      stats.outcome = "abandoned";
      return stats;
    }
    if (flights === null) {
      stats.routes_failed++;
      if (!itsOwnFault) {
        nullStreak++;
        silentStreak = sent.answered ? 0 : silentStreak + 1;
      }
      changeOwnRead(db, runId, (p) => ({ ...p, failed: p.failed + 1 }));
      if (refusal) {
        stats.refused = true;
        break;
      }
      notePage(db, read.calls[call], fetchStartSec, false);
      failing.add(direction);
      if (itsOwnFault) {
        if (delayMs > 0) await sleep(delayMs);
        continue;
      }
      if (trying && !sent.answered) {
        warn("qatar-schedule-ingester: this read's one try was not answered; no further calls");
        brokenOff = true;
        break;
      }
      const mostFailed =
        stats.routes_attempted >= BREAKER_MIN_ATTEMPTS &&
        stats.routes_failed / stats.routes_attempted > BREAKER_FAILURE_RATIO;
      if (
        (nullStreak >= BREAKER_NULL_STREAK && ok === 0) ||
        silentStreak >= silentStreakMax ||
        lost >= LOST_PER_READ ||
        mostFailed
      ) {
        stats.breaker_tripped = true;
        brokenOff =
          mostFailed ||
          silentStreak >= silentStreakMax ||
          (!sent.answered && lost / requests > BROKEN_OFF_LOST_SHARE);
        warn(
          `qatar-schedule-ingester: breaker tripped after ${stats.routes_failed}/${stats.routes_attempted} failed fetches; stopping this run`
        );
        break;
      }
      continue;
    }
    nullStreak = 0;
    silentStreak = 0;
    answeredAt = askedAt;
    if (held) recordAnswer(db, "qatar_schedule", askedAt, liveMs(), false);
    held = false;
    trying = false;
    ok++;
    fetchedRoutes.set(`${origin}-${destination}`, [origin, destination]);
    const writeSec = liveSec();
    const tx = db.transaction(() => {
      for (const f of flights) {
        if (!isOwnPassengerFlight(f)) continue;
        const row = flightToRow(f, date, writeSec);
        upsertQatarSchedule(db, row);
        stats.flights_upserted++;
        if (!f.departureAirport || f.scheduledDeparture === null) continue;
        upsertQatarEquipmentHistory(
          db,
          {
            flight_number: row.flight_number,
            departure_airport: f.departureAirport,
            service_date: serviceDate(f.departureAirport, f.scheduledDeparture),
            arrival_airport: f.arrivalAirport,
            departure_time: f.scheduledDeparture,
            arrival_time: f.scheduledArrival,
            equipment_code: f.equipmentCode,
            flight_status: f.flightStatus,
            fetch_origin: origin,
            fetch_destination: destination,
            fetch_date: date,
          },
          writeSec
        );
        stats.history_upserted++;
      }
      stats.history_staled += markQatarHistoryStale(
        db,
        origin,
        destination,
        date,
        fetchStartSec,
        writeSec
      );
      recordQatarFetchCoverage(db, origin, destination, date, writeSec);
      notePage(db, read.calls[call], writeSec, true);
      changeOwnRead(db, runId, (p) => ({ ...p, ok: p.ok + 1 }));
    });
    tx();
    if (flights.length === 0 && haveFlights.has(read.calls[call])) emptied++;
    if (emptied >= BREAKER_EMPTY_STREAK && stats.flights_upserted === 0) {
      stats.breaker_tripped = true;
      warn(
        `qatar-schedule-ingester: breaker tripped after ${emptied} pages that had flights came back empty; stopping this run`
      );
      break;
    }
    if (delayMs > 0) await sleep(delayMs);
  }

  // A call a restart cut in flight is neither ok nor failed: the read that
  // lost it is partial, and one whose every answered call failed is an error.
  stats.outcome =
    ok === 0 ? "error" : stats.routes_failed === 0 && ok === totalCalls ? "success" : "partial";

  // Final gate before the destructive phase — abandonment can also land
  // during the inter-route delays after the last fetch resolved.
  if (ctx && !ctx.isCurrent()) {
    logError("qatar-schedule-ingester: run was abandoned; skipping prune + meta stamp");
    stats.outcome = "abandoned";
    return stats;
  }

  // Only a read the site answered to its end clears the count of silent ones:
  // one that answers a few calls and then drops the rest is turning us away.
  if (!stats.refused) {
    if (ok === 0 || brokenOff) recordSilentRun(db, "qatar_schedule", liveMs());
    else if (answeredAt !== null) recordAnswer(db, "qatar_schedule", answeredAt, liveMs());
  }

  // Total fetch failure = an outage, not an observation: no prune (would
  // drain the table) and no lastUpdated stamp (would mask staleness).
  if (stats.outcome === "error") {
    // Ended, so a restart doesn't resume an outage's read call by call.
    changeOwnRead(db, runId, (p) => ({ ...p, done: true }));
    logError(
      `qatar-schedule-ingester: all ${stats.routes_attempted} route fetches failed; leaving qatar_schedule and meta untouched`
    );
    return stats;
  }

  // One transaction with the read's own "done": cut before it, a resume finds
  // every call taken and only closes the read; cut after it, nothing resumes.
  const closed = db
    .transaction(() => {
      if (!changeOwnRead(db, runId, (p) => ({ ...p, done: true }))) return false;

      // Drop schedule rows whose departure has passed by >2h, but only on
      // routes this read fetched — a failing route keeps its stale rows
      // instead of draining toward empty during a partial outage.
      stats.pruned = pruneQatarScheduleBefore(db, nowSec - 7200, [...fetchedRoutes.values()]);
      stats.pruned += pruneQatarScheduleGlobalBefore(db, nowSec - SCHEDULE_GLOBAL_PRUNE_SEC);
      const today = dohDateFromMs(now);
      pruneQatarEquipmentHistory(db, addDaysISO(today, -HISTORY_KEEP_DAYS));
      pruneQatarFetchCoverage(db, addDaysISO(today, -COVERAGE_KEEP_DAYS));

      stampLastUpdated(db, "QR", "schedule-ingester");
      // Meaning: the current forward schedule, recomputed from the table so
      // the numbers don't swing with which pages this run happened to fetch.
      const forward = countQatarForwardSchedule(db, nowSec);
      stats.by_verdict = {
        Starlink: forward.Starlink,
        Rolling: forward.Rolling,
        None: forward.None,
      };
      setMeta(db, "scheduleFlights", forward.total, "QR");
      setMeta(db, "scheduleStarlink", forward.Starlink, "QR");
      setMeta(db, "scheduleRolling", forward.Rolling, "QR");
      setMeta(db, "scheduleNone", forward.None, "QR");
      return true;
    })
    .immediate();
  if (!closed) {
    info("qatar-schedule-ingester: another run took this read over before it closed; stopping");
    stats.outcome = "yielded";
  }

  return stats;
}

/** Stand-ins for a test that replays restarts on one database. */
export interface IngesterDeps {
  clock?: JobClock;
  fetchRoute?: typeof fetchByRoute;
  delayMs?: number;
  processId?: string;
  fetchRobots?: RobotsFetcher;
}

export function startQatarScheduleIngester(
  db: Database,
  deps: IngesterDeps = {}
): JobHandle | undefined {
  const jobClock = deps.clock;
  const nowMs = jobClock ? () => jobClock.now() : Date.now;
  if (!AIRLINES.QR.enabled) {
    info("qatar-schedule-ingester: QR disabled in registry; not starting");
    return undefined;
  }
  info(
    `qatar-schedule-ingester: starting (${INTERVAL_MS / 60_000}min interval, ${ROUTES.length} routes, up to ${MAX_CALLS_PER_READ} pages a read, +${STARTUP_DELAY_MS / 1000}s startup delay)`
  );
  const tick = (ctx: JobRunContext) =>
    withSpan(
      "qatar_schedule.ingest",
      async (span) => {
        span.setTag("airline", normalizeAirlineTag("QR"));
        try {
          const stats = await ingestQatarSchedule(db, deps.fetchRoute, ctx, {
            clock: nowMs,
            delayMs: deps.delayMs,
            processId: deps.processId,
            fetchRobots: deps.fetchRobots,
            wait: jobClock
              ? (ms) => new Promise<void>((r) => void jobClock.setTimeout(r, ms))
              : undefined,
          });
          if (stats.outcome === "yielded") {
            info("qatar-schedule-ingester: the read is another run's; nothing more to do here");
            return;
          }
          if (stats.outcome === "held") {
            span.setTag("held", true);
            if (stats.refused) recordSourceFailure(db, "qatar_schedule", "QR", "blocked");
            info("qatar-schedule-ingester: the reader is held (reader-hold); not asking now");
            return;
          }
          if (stats.outcome === "idle") {
            info("qatar-schedule-ingester: no page is due; nothing asked");
            return;
          }
          span.setTag("resumed", stats.resumed_at !== null);
          span.setTag("flights_upserted", stats.flights_upserted);
          span.setTag("routes_failed", stats.routes_failed);
          span.setTag("pruned", stats.pruned);
          span.setTag("history_upserted", stats.history_upserted);
          span.setTag("history_staled", stats.history_staled);
          span.setTag("pages_due", stats.pages_due);
          span.setTag("breaker_tripped", stats.breaker_tripped);
          span.setTag("refused", stats.refused);
          // A partial run still refreshed most routes, so it counts. Every
          // route answering with no flights at all does not: that is a
          // blocked or reshaped response parsing to nothing.
          if (stats.outcome === "error") {
            if (!stats.refused) recordSourceFailure(db, "qatar_schedule", "QR", "error");
          } else if (stats.outcome !== "abandoned") {
            if (stats.flights_upserted > 0) recordSourceSuccess(db, "qatar_schedule", "QR");
            // A resume counts only its own remainder's flights; a short one
            // with none says nothing about the source.
            else if (
              stats.resumed_at === null &&
              !stats.refused &&
              (stats.breaker_tripped ||
                stats.routes_attempted - stats.routes_failed >= JUDGE_EMPTY_MIN_CALLS)
            ) {
              recordSourceFailure(db, "qatar_schedule", "QR", "empty");
            }
          }
          if (stats.refused) recordSourceFailure(db, "qatar_schedule", "QR", "blocked");
          metrics.increment(COUNTERS.VENDOR_REQUEST, {
            vendor: "qatar",
            type: "ingest_run",
            status: stats.outcome,
            airline: normalizeAirlineTag("QR"),
          });
          const resumed =
            stats.resumed_at === null
              ? ""
              : `finished a read a restart cut at call ${stats.resumed_at} of ${stats.pages_due}: `;
          info(
            `qatar-schedule-ingester: ${resumed}upserted ${stats.flights_upserted} flights, ` +
              `${stats.history_upserted} history legs (${stats.history_staled} staled); ` +
              `forward schedule ${stats.by_verdict.Starlink} Starlink / ${stats.by_verdict.Rolling} Rolling / ` +
              `${stats.by_verdict.None} None; ${stats.routes_failed}/${stats.routes_attempted} route fetches failed${stats.breaker_tripped ? " (breaker tripped)" : ""}${stats.refused ? " (refused by the site, read ended)" : ""}, ${stats.pages_due} due; pruned ${stats.pruned}`
          );
        } catch (e) {
          span.setTag("error", true);
          logError("qatar-schedule-ingester tick failed", e);
        }
      },
      { "job.type": "background" }
    );
  return startJob({
    name: "qatar_schedule_ingester",
    stamps: metaJobStamps(db),
    intervalMs: INTERVAL_MS,
    initialDelayMs: STARTUP_DELAY_MS,
    clock: jobClock,
    resume: {
      check: () => {
        const at = nowMs();
        const verdict = qatarReadResumable(db, at);
        if (verdict === "none" && qatarReadCut(db, at) === "resume") {
          warn(
            "qatar-schedule-ingester: the cut read has lain too long to finish; leaving it to the next whole read"
          );
        }
        return verdict;
      },
      recheckMs: RESUME_RECHECK_MS,
      minLeadMs: RESUME_MIN_LEAD_MS,
    },
    // A degraded run (the breaker still allows about half its fetches to time
    // out) can take most of the hour — don't declare it stuck until it misses
    // two ticks.
    stuckTimeoutMs: 2 * INTERVAL_MS,
    run: tick,
  });
}

if (import.meta.main) {
  if (process.argv.includes("--routes")) {
    console.log(`${ROUTES.length} routes:`);
    for (const [o, d] of ROUTES) console.log(`  ${o}-${d}`);
    process.exit(0);
  }
  const db = initializeDatabase();
  ingestQatarSchedule(db)
    .then((s) => {
      console.log(JSON.stringify(s, null, 2));
      db.close();
    })
    .catch((e) => {
      logError("qatar-schedule-ingester CLI failed", e);
      db.close();
      process.exit(1);
    });
}
