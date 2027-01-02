/**
 * Install Rate Index math — pure and clock-injected so the page's claims are
 * unit-testable. Input is the organic DAILY install series (self-labelling bulk
 * writers already excluded upstream by INSTALL_FILTER); output is the pace and
 * the per-target projection with an honest-abstention verdict when the series
 * is too thin to extrapolate.
 */

import { formatFactDate } from "../airlines/rollout-facts";
import type { RolloutTargetDef } from "../airlines/targets";
import { OUTLOOK_BACKTEST } from "../outlook/pace";
import { type DayCount, closingCount, firstStoredDayAt } from "./day-counts";
import { MONTH_MS, deadlinePassed } from "./deadline";

export interface DailyInstalls {
  /** YYYY-MM-DD */
  day: string;
  installs: number;
}

export interface MonthlyInstalls {
  /** YYYY-MM */
  month: string;
  installs: number;
}

/** `date_passed`: the target's day is over and our stored count was short of
 * it on that day, or we stored none for that day (or the counts disagree, and
 * no count is given for it). It is no judgement of the airline: the count is
 * ours, and only the airline's own later figure can say whether it met its
 * target. */
export type TargetVerdict =
  | "reached"
  | "on_track"
  | "too_close"
  | "behind"
  | "no_data"
  | "date_passed";

/** The months (YYYY-MM) a target is reached in with the pace PACE_ERROR faster
 * and slower; `to` is null where the slower line runs past the horizon. */
export interface ProjectedMonths {
  from: string;
  to: string | null;
}

/** Our count for the end of a target's day, once that day is over. */
export interface DeadlineStanding {
  /**
   * `stored`: the count this site recorded at the end of that day
   * (equipped_by_day): what its pages showed. `read_back`: no row closes that
   * day, and the figure is today's count less the listings dated after it
   * (countOnDay). A read-back also holds every aircraft listed by the day and
   * counted only later, so it can run above what the pages showed and moves
   * afterwards: no sentence may state it as where the count "stood".
   */
  basis: "stored" | "read_back";
  count: number;
  /** How far that was from the target; 0 when it had been met. */
  short: number;
  /** Stored, short on the day and met since: the first day whose stored
   * count held the target's, where every day up to it is stored. Never set
   * on a read-back. */
  reachedOn: string | null;
}

/**
 * The roster ONE target is measured against. Numerator and denominator come
 * from here together, on purpose: Alaska's "half the combined Alaska/Hawaiian
 * fleet" once took its denominator from AS+HA and its numerator from AS alone,
 * and published "107 to go" against a real gap of 65 — a 65% overstatement, on
 * the page whose only job is judging an airline against its promise.
 */
export interface TargetScope {
  equipped: number;
  total: number;
  /** Names the roster when it is wider than the serving tenant ("Alaska and
   * Hawaiian"); null when the target is measured against this tenant alone. */
  label: string | null;
  /** Set when the roster adds a partner known only by aircraft type to
   * aircraft counted on this site: the two parts, each named for what it is
   * (programmePartsText). The page prints these in place of one flat count. */
  parts?: string | null;
  /** Set when the count is the airline's own chart, not the aircraft this
   * site names: the chart counts aircraft no source names by tail. */
  chart?: { per: string; asOf: string };
}

export interface TargetProjection {
  target: RolloutTargetDef;
  /** Absolute count the target resolves to. */
  targetCount: number;
  /** True when targetCount is this tracker's arithmetic (a share of the tracked
   * roster) rather than a figure the airline stated. The page must not
   * attribute a derived count to the cited press release. */
  derived: boolean;
  /** Roster the fraction was taken of; null for a stated absolute count. */
  derivedFrom: number | null;
  /** True when derivedFrom is the airline's own fleet figure, not our roster. */
  derivedFromStated: boolean;
  /** The roster this target's progress is measured over — both halves of it. */
  scope: TargetScope;
  remaining: number;
  verdict: TargetVerdict;
  /** True when the scope's install count exceeds its roster, which is
   * impossible: `equipped` is a live row count and `total` a separately
   * scraped meta value, tied to no common snapshot. Nothing is projected from
   * an impossible pair — a confident "Reached" off mid-reconcile numbers is
   * worse than saying the inputs disagree. */
  rosterDisagrees: boolean;
  /** The months the pace carried forward spans; null when it can't honestly
   * be extrapolated (verdict no_data, or beyond the 4-year noise horizon). */
  projectedMonths: ProjectedMonths | null;
  /** A measured pace (half an aircraft a month or more) puts the target
   * further out than a straight line is carried. False with no such pace:
   * "more than four years out at about 0 a month" is then no finding. */
  beyondHorizon: boolean;
  /** The target's day is over (utils/deadline.ts). */
  over: boolean;
  /** Null until the target's day is over, where the counts disagree, and
   * where the count is not this airline's own dated list (datedRoster).
   * Otherwise every sentence about the target then gives our count for that
   * day on the basis it names, never that the date is still ahead. */
  atDeadline: DeadlineStanding | null;
}

export interface InstallRateStats {
  equipped: number;
  total: number;
  /** This tenant's own equipped count exceeds its own roster — see
   * TargetProjection.rosterDisagrees. The headline sentence must not publish a
   * percentage (the fixture served "102 of 6 … (1700%)") when this is true. */
  rosterDisagrees: boolean;
  /** Zero-filled from the first organic month through the current month. */
  months: MonthlyInstalls[];
  /** The organic daily series after mass-write days are dropped, oldest first —
   * what a cumulative chart draws, at day resolution. */
  days: DailyInstalls[];
  /** The clock these stats were computed against; the current month in
   * `months` is partial as of this instant. */
  asOfMs: number;
  /** The last day the list or the count grew (YYYY-MM-DD), once no aircraft
   * has joined for a while; null while they keep joining. */
  quietSince: string | null;
  /** Average installs/month over the last complete months (up to PACE_WINDOW);
   * null when fewer than MIN_COMPLETE_MONTHS complete months exist, or where
   * the dated listings are only part of the count (datedRoster). */
  paceMonthly: number | null;
  /** How many complete months paceMonthly actually averaged. The page states
   * this in prose, so it has to be measured rather than assumed to be
   * PACE_WINDOW — a tenant at MIN_COMPLETE_MONTHS has only two. */
  paceWindowMonths: number;
  /** Set when paceMonthly is read off the airline's own charts (ownChart),
   * not off the months we named aircraft in: whose charts, and the two
   * chart dates it was measured between. `months` stays our own listings. */
  paceBasis: (ChartPace & { per: string }) | null;
  /** The airline's own chart the targets are measured on (ownChart), for
   * the headline to state beside our own count; null without one. */
  chartCount: { per: string; connected: number; total: number; asOf: string } | null;
  projections: TargetProjection[];
  /** Same-day mass writes dropped before charting and pacing — surfaced so the
   * page can say it excluded them instead of silently disagreeing with itself. */
  excludedDays: DailyInstalls[];
  /** Mass-write days kept as late listings (lateListingDays): in `days` and
   * `months` like any other day, named so the page can say why one day holds
   * so many. */
  lateDays: DailyInstalls[];
}

/** Complete months averaged for the current pace. */
const PACE_WINDOW = 3;
/** Below this much history a pace is an anecdote, not a rate. */
const MIN_COMPLETE_MONTHS = 2;
/** A straight line further out than this is noise, not a projection. */
const MAX_PROJECTION_MONTHS = 48;
/**
 * How far either way the pace is carried to a target. One month and a firm
 * verdict said more than the pace knows: on the first of each month from July
 * 2026 to January 2027 the finish month ran from Nov 2029 to Dec 2027, and on
 * 1 January 2027 "on track" hung on 68 a month against 67 needed, where 17
 * more aircraft on the fleet list or a week without installs made it "behind".
 * United's installs of June to December 2026 came in 28 to 33% from this pace
 * over the next one to three months, on average.
 */
export const PACE_ERROR = OUTLOOK_BACKTEST.fleetRelativeError;

/**
 * A single calendar day can hold at most this many organic installs before we
 * treat it as an import rather than a rollout. Absolute floor AND a multiple of
 * the busiest ordinary day, so the rule scales with the programme instead of
 * flagging a genuinely busy week once installs accelerate.
 *
 * Calibrated on the real UA series (207 organic days): the day-count histogram
 * runs 1,2,3…13,16 and then jumps straight to 121 — a Google-Sheets tab import
 * (sheet_gid '13', 2025-12-03) that INSTALL_FILTER cannot see because a numeric
 * tab id doesn't look like a seed. 16 stays; 121 goes.
 */
const MASS_DAY_MIN = 20;
const MASS_DAY_MULTIPLE = 4;
/** Percentile of the other days the multiple is taken of — the busy end of
 * normal, not the median, so a lumpy-but-real day is never mistaken for one. */
const MASS_DAY_PERCENTILE = 0.9;

/** The month arithmetic below throws on anything else, and a day that sorts
 * ahead of the real ones would open the series. */
export const isCalendarDay = (day: unknown): day is string =>
  typeof day === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  !Number.isNaN(Date.parse(`${day}T00:00:00Z`));

const monthOf = (ms: number): string => new Date(ms).toISOString().slice(0, 7);

/** The first month the list does not cover in full, which no pace may
 * average: the current one, or the one it went quiet in. */
export function openMonth(s: { asOfMs: number; quietSince: string | null }): string {
  return s.quietSince?.slice(0, 7) ?? monthOf(s.asOfMs);
}

function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

/** Percentile of `sorted` with the element at `removeAt` taken out. Excluding
 * the day under test matters most at tiny series sizes: a tenant whose entire
 * organic history is one 90-tail import would otherwise set its own threshold
 * and pass. */
function percentileExcluding(sorted: number[], removeAt: number, p: number): number {
  const n = sorted.length - 1;
  if (n <= 0) return 0;
  const i = Math.min(n - 1, Math.floor(p * (n - 1)));
  return i < removeAt ? sorted[i] : sorted[i + 1];
}

/**
 * Split the daily series into real installs and same-day mass writes.
 *
 * This is the honesty guard behind the page's own footnote: INSTALL_FILTER only
 * excludes bulk writers that name themselves (`*_seed`, `type_deterministic`,
 * `flyertalk_*`). A sheet-tab import carries an ordinary gid, so the only
 * evidence it leaves is its shape — one day holding more installs than the
 * programme could physically perform.
 */
export function excludeMassWriteDays(daily: DailyInstalls[]): {
  kept: DailyInstalls[];
  excluded: DailyInstalls[];
} {
  if (daily.length === 0) return { kept: [], excluded: [] };
  const sorted = daily.map((d) => d.installs).sort((a, b) => a - b);
  const firstIndex = new Map<number, number>();
  sorted.forEach((v, i) => {
    if (!firstIndex.has(v)) firstIndex.set(v, i);
  });

  const kept: DailyInstalls[] = [];
  const excluded: DailyInstalls[] = [];
  for (const d of daily) {
    const busyNormal = percentileExcluding(
      sorted,
      firstIndex.get(d.installs) as number,
      MASS_DAY_PERCENTILE
    );
    const threshold = Math.max(MASS_DAY_MIN, MASS_DAY_MULTIPLE * busyNormal);
    if (d.installs >= threshold) excluded.push(d);
    else kept.push(d);
  }
  return { kept, excluded };
}

/**
 * Of the mass-write days, the late listings: a day holding no more than an
 * average month of the PACE_WINDOW months before it. Listings are dated by the
 * day we list them, so a stretch of slow sheet reads arrives as one catch-up
 * day of installs from the weeks before; 17 Nov 2026 held 22 (sheet install
 * dates 27 Oct to 17 Nov), the first good sheet read after none from 27 Oct
 * (a tab deleted upstream failed every read until #171 went live). Counted in the month listed, it moves installs by weeks, which the
 * three-month pace absorbs; left out, the pace lost all 22. An import loads
 * months of history at once and outweighs a month several times over:
 * 2025-12-03's 121 against ~23 a month before it. A day with no month before it
 * has nothing to be weighed against and stays an import.
 */
export function lateListingDays(
  excluded: DailyInstalls[],
  kept: DailyInstalls[]
): { late: DailyInstalls[]; imports: DailyInstalls[] } {
  const byMonth = new Map<string, number>();
  for (const d of kept) {
    const m = d.day.slice(0, 7);
    byMonth.set(m, (byMonth.get(m) ?? 0) + d.installs);
  }
  const late: DailyInstalls[] = [];
  const imports: DailyInstalls[] = [];
  for (const d of excluded) {
    const month = d.day.slice(0, 7);
    let before = 0;
    for (let n = 1; n <= PACE_WINDOW; n++) before += byMonth.get(addMonths(month, -n)) ?? 0;
    const monthBefore = before / PACE_WINDOW;
    if (monthBefore > 0 && d.installs <= monthBefore) late.push(d);
    else imports.push(d);
  }
  return { late, imports };
}

/**
 * A count for the end of `day` read back from today's list: today's count
 * less every listing dated after that day. The pace chart draws the same
 * line. It is not the count the site showed that day: a tail taken off the
 * list since is not in it, one listed late is counted from the day we listed
 * it, and one listed by the day and counted only later is in it. Stated only
 * where no count was stored for the day, and then worded as a read-back.
 */
export function countOnDay(equippedNow: number, daily: DailyInstalls[], day: string): number {
  const after = daily.reduce((n, d) => (d.day > day ? n + d.installs : n), 0);
  return Math.max(0, equippedNow - after);
}

/**
 * Our count for the end of a target's day, for a day that is over: the
 * stored count where a row closes that day, with the first stored day that
 * held the target where it has been met since; a read-back from today's list
 * where none does. One reading for the pace page, the timeline, the month
 * account, the home answer and the type pages.
 */
export function standingOn(opts: {
  equippedNow: number;
  daily: DailyInstalls[];
  deadline: string;
  targetCount: number;
  /** The airline's stored days (equipped_by_day). */
  dayCounts?: readonly DayCount[];
}): DeadlineStanding {
  const { equippedNow, deadline, targetCount } = opts;
  const rows = opts.dayCounts ?? [];
  const stored = closingCount(rows, deadline);
  if (stored !== null) {
    const short = Math.max(0, targetCount - stored);
    return {
      basis: "stored",
      count: stored,
      short,
      reachedOn:
        short > 0 && equippedNow >= targetCount
          ? firstStoredDayAt(rows, deadline, targetCount)
          : null,
    };
  }
  const dated = opts.daily.filter((d) => isCalendarDay(d.day));
  const count = countOnDay(equippedNow, dated, deadline);
  return {
    basis: "read_back",
    count,
    short: Math.max(0, targetCount - count),
    reachedOn: null,
  };
}

/** Roll a daily series up to calendar months. */
export function monthsFromDays(daily: DailyInstalls[]): MonthlyInstalls[] {
  const byMonth = new Map<string, number>();
  for (const d of daily) {
    const m = d.day.slice(0, 7);
    byMonth.set(m, (byMonth.get(m) ?? 0) + d.installs);
  }
  return [...byMonth.entries()]
    .map(([month, installs]) => ({ month, installs }))
    .sort((a, b) => a.month.localeCompare(b.month));
}

/** Fill gaps so zero-install months are visible instead of silently skipped. */
export function zeroFillMonths(monthly: MonthlyInstalls[], nowMs: number): MonthlyInstalls[] {
  if (monthly.length === 0) return [];
  const byMonth = new Map(monthly.map((m) => [m.month, m.installs]));
  const first = [...byMonth.keys()].sort()[0];
  const out: MonthlyInstalls[] = [];
  const last = monthOf(nowMs);
  for (let m = first; m <= last; m = addMonths(m, 1)) {
    out.push({ month: m, installs: byMonth.get(m) ?? 0 });
    if (out.length > 600) break; // corrupt input guard, not a real limit
  }
  return out;
}

/** The airline's own count rising between two of its dated charts. */
export interface ChartPace {
  /** Aircraft a month, to one decimal. */
  monthly: number;
  /** The two chart dates, YYYY-MM-DD. */
  from: string;
  to: string;
}

const AVG_MONTH_DAYS = 30.44;
/** The slowest pace carried forward to a target: below half an aircraft a
 * month a target is not called. */
export const MIN_PROJECTED_PACE = 0.5;

/** Two charts closer than this say more about the day each was read than a
 * pace: Alaska refreshes its chart monthly. */
const MIN_CHART_GAP_DAYS = 28;

/**
 * A pace from the airline's own dated charts (oldest first): its count on the
 * newest chart against the oldest one inside the pace window before it, a
 * month at a time, over the types both charts have a line for, so a line one
 * chart lacks is no install. Null with fewer than two such charts, or two too
 * close to measure. The count is the chart's, the aircraft no source names
 * included, so it is no count of ours and is said as the airline's.
 */
export function chartPace(
  charts: ReadonlyArray<{
    asOf: string;
    types: ReadonlyArray<{ family: string; connected: number }>;
  }>
): ChartPace | null {
  const newest = charts.at(-1);
  if (!newest || !isCalendarDay(newest.asOf)) return null;
  const toMs = Date.parse(`${newest.asOf}T00:00:00Z`);
  const days = (c: { asOf: string }) => (toMs - Date.parse(`${c.asOf}T00:00:00Z`)) / 86_400_000;
  const from = charts.find(
    (c) =>
      isCalendarDay(c.asOf) &&
      days(c) >= MIN_CHART_GAP_DAYS &&
      days(c) <= PACE_WINDOW * AVG_MONTH_DAYS + MIN_CHART_GAP_DAYS
  );
  if (!from) return null;
  const then = new Map(from.types.map((t) => [t.family, t.connected]));
  const rise = newest.types.reduce(
    (n, t) => (then.has(t.family) ? n + t.connected - (then.get(t.family) ?? 0) : n),
    0
  );
  const monthly = (rise / days(from)) * AVG_MONTH_DAYS;
  return { monthly: Math.round(Math.max(monthly, 0) * 10) / 10, from: from.asOf, to: newest.asOf };
}

type DatedCounts = ReadonlyArray<{
  asOf: string;
  types: ReadonlyArray<{ family: string; connected: number }>;
}>;

/**
 * The airline's own pace: from the charts this site kept (chartPace), or,
 * where none of those sits far enough before the newest, from the chart facts
 * typed before it. The site began keeping Alaska's charts with the one of Dec
 * 1, 2026, so its charts of Sep 25 and Oct 26 exist only as typed facts; read
 * from the kept record alone, the pace was empty.
 */
export function ownChartPace(kept: DatedCounts, typed: DatedCounts): ChartPace | null {
  const measured = chartPace(kept);
  const newest = kept.at(-1);
  if (measured || !newest) return measured;
  return chartPace([...typed.filter((t) => t.asOf < newest.asOf), newest]);
}

export function computeInstallRate(opts: {
  daily: DailyInstalls[];
  equipped: number;
  total: number;
  targets: RolloutTargetDef[];
  /** Roster a target is measured against, BOTH halves of it. Falls back to this
   * tenant's own (equipped, total) — a target that spans several tenants
   * (AS+HA) resolves against their summed rosters, never one tenant's, and
   * never against a denominator from one set and a numerator from another. */
  scopeFor?: (target: RolloutTargetDef) => TargetScope;
  /** False where `equipped` counts aircraft whose listings are not in `daily`
   * (Alaska's count adds Hawaiian's, known by type): no count can then be
   * read back for a past day, and none is given. The months in `daily` then
   * hold part of the installs, so they are no pace of the airline's either:
   * with its chart over three months old, Alaska's page read "installing
   * about 0 aircraft a month". */
  datedRoster?: boolean;
  /** The airline's stored count for each day (equipped_by_day), the same
   * count as `equipped`: what a passed target's day is stated from. */
  dayCounts?: readonly DayCount[];
  /** The airline's own chart, where it leads the aircraft we name
   * (leadCount): every target is then measured on the chart's count over the
   * chart's fleet, and the pace is the chart's own rise (chartPace). The
   * headline's `equipped`/`total` and the monthly series stay ours. */
  ownChart?: {
    per: string;
    connected: number;
    total: number;
    asOf: string;
    pace: ChartPace | null;
  } | null;
  /** The last day the list or the count grew, once it has gone quiet
   * (getListQuietSince). */
  quietSince?: string | null;
  nowMs: number;
}): InstallRateStats {
  const { equipped, total, targets, nowMs } = opts;
  const own = opts.ownChart ?? null;
  const dated = opts.daily.filter((d) => isCalendarDay(d.day));
  const split = excludeMassWriteDays(dated);
  const { late, imports } = lateListingDays(split.excluded, split.kept);
  const kept = [...split.kept, ...late];
  const months = zeroFillMonths(monthsFromDays(kept), nowMs);

  const quietSince = opts.quietSince ?? null;
  const complete = months.filter((m) => m.month < openMonth({ asOfMs: nowMs, quietSince }));
  const window = complete.slice(-PACE_WINDOW);
  const paceMonthly = own
    ? (own.pace?.monthly ?? null)
    : opts.datedRoster !== false && complete.length >= MIN_COMPLETE_MONTHS
      ? Math.round((window.reduce((s, m) => s + m.installs, 0) / window.length) * 10) / 10
      : null;
  const chartScope: TargetScope | null = own
    ? {
        equipped: own.connected,
        total: own.total,
        label: `${own.per}'s own chart of ${formatFactDate(own.asOf)}`,
        chart: { per: own.per, asOf: own.asOf },
      }
    : null;

  const projections: TargetProjection[] = targets.map((target) => {
    const scope = chartScope ?? opts.scopeFor?.(target) ?? { equipped, total, label: null };
    const derived = target.count === undefined;
    const base = target.statedFleet?.count ?? Math.max(scope.total, 0);
    const targetCount = target.count ?? Math.ceil((target.fractionOfTracked ?? 1) * base);
    const derivedFrom = derived ? base : null;
    const derivedFromStated = derived && target.statedFleet !== undefined;
    const rosterDisagrees = scope.equipped > scope.total;
    const remaining = Math.max(0, targetCount - scope.equipped);
    const scoped = {
      target,
      targetCount,
      derived,
      derivedFrom,
      derivedFromStated,
      scope,
      remaining,
      rosterDisagrees,
    };
    // Once the target's day is over, our count for it: the stored one, or a
    // read-back where none was stored. In a read-back every dated listing
    // counts, an import day too: the chart's line includes them.
    const over = deadlinePassed(target.deadline, nowMs);
    const ownCount = opts.datedRoster !== false && !target.fractionSpans && !own;
    const atDeadline =
      over && ownCount && !rosterDisagrees
        ? standingOn({
            equippedNow: scope.equipped,
            daily: dated,
            deadline: target.deadline,
            targetCount,
            dayCounts: opts.dayCounts,
          })
        : null;
    const common = { ...scoped, over, atDeadline, beyondHorizon: false };
    // Impossible inputs project nothing. `equipped` is a live row count and
    // `total` a separately scraped meta value; mid-reconcile they can disagree,
    // and a fixture roster of 6 with 102 installs rendered a confident
    // "Reached — already there" that then travelled into third-party READMEs
    // via /badge.svg. Say the inputs disagree instead.
    if (rosterDisagrees) {
      return { ...common, verdict: over ? "date_passed" : "no_data", projectedMonths: null };
    }
    // A passed date is never "behind pace" or "on track", and a target met
    // only after its day is never a bare "reached": the verdict is where the
    // stored count stood that day. A read-back is no such count, and never
    // makes a target "reached" by its day. The month the pace reaches it is
    // still carried. With no count for the day, only today's count says which.
    const metByDay = atDeadline
      ? atDeadline.basis === "stored" && atDeadline.short === 0
      : remaining === 0;
    const passed: TargetVerdict | null = over ? (metByDay ? "reached" : "date_passed") : null;
    if (remaining === 0) {
      return { ...common, verdict: passed ?? "reached", projectedMonths: null };
    }
    // Honest abstention: no rate below half an aircraft a month, or with under
    // two complete months of organic history.
    if (paceMonthly === null || paceMonthly < MIN_PROJECTED_PACE) {
      return { ...common, verdict: passed ?? "no_data", projectedMonths: null };
    }
    const monthsLeft = remaining / paceMonthly;
    if (monthsLeft > MAX_PROJECTION_MONTHS) {
      return { ...common, beyondHorizon: true, verdict: passed ?? "behind", projectedMonths: null };
    }
    // Counted from today, in the mean months the chart's dashed line and the
    // rate a target needs are counted in, so one page can't give two answers.
    // Whole months added to the current one ran up to a month late: with 12
    // months to go it called a pace above the needed rate "behind".
    const fastest = monthsLeft / (1 + PACE_ERROR);
    const slowest = monthsLeft / (1 - PACE_ERROR);
    const late = (months: number) => deadlinePassed(target.deadline, nowMs + months * MONTH_MS);
    const verdict: TargetVerdict =
      passed ?? (late(fastest) ? "behind" : late(slowest) ? "too_close" : "on_track");
    return {
      ...common,
      verdict,
      projectedMonths: {
        from: monthOf(nowMs + fastest * MONTH_MS),
        to: slowest > MAX_PROJECTION_MONTHS ? null : monthOf(nowMs + slowest * MONTH_MS),
      },
    };
  });

  return {
    equipped,
    total,
    rosterDisagrees: equipped > total,
    months,
    days: [...kept].sort((a, b) => a.day.localeCompare(b.day)),
    asOfMs: nowMs,
    quietSince,
    paceMonthly,
    paceWindowMonths: paceMonthly === null || own ? 0 : window.length,
    paceBasis: own?.pace ? { ...own.pace, per: own.per } : null,
    chartCount: own
      ? { per: own.per, connected: own.connected, total: own.total, asOf: own.asOf }
      : null,
    projections,
    excludedDays: imports,
    lateDays: [...late].sort((a, b) => a.day.localeCompare(b.day)),
  };
}

/**
 * Does this tenant have enough observed history for an Install Rate Index?
 *
 * The page's title asks "will they hit the target"; without any dated organic
 * install month there is no pace to answer with, and the body degrades to a
 * stat line plus "too early to call" — a soft 404. Sitemap, llms.txt and the
 * handler all consult this, so an advertised URL always serves.
 */
export function hasInstallRateContent(stats: InstallRateStats): boolean {
  return stats.months.length > 0;
}
