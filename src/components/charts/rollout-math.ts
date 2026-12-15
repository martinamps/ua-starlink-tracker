/**
 * The pure half of the rollout charts: the cumulative series, required paces,
 * the pace window's wording, and the scales CumulativeInstallsChart draws on.
 * No JSX, so tests and copy can use the same numbers the chart plots.
 */
import { type TimelineMilestone, formatFactDate } from "../../airlines/rollout-facts";
import { MONTH_MS, inLastMonth, monthsToDeadline } from "../../utils/deadline";
import {
  type InstallRateStats,
  MIN_PROJECTED_PACE,
  type TargetProjection,
} from "../../utils/install-rate";
import { byDay } from "../target-words";
import { fmt, monthYear } from "../ui/format";

const DAY_MS = 86_400_000;

/** Noon UTC of an ISO day; a month-precision date lands mid-month. */
export function isoMs(iso: string): number {
  const day = iso.length === 7 ? `${iso}-15` : iso.slice(0, 10);
  return Date.parse(`${day}T12:00:00Z`);
}

function monthStartMs(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

export const monthKey = (ms: number) => new Date(ms).toISOString().slice(0, 7);

/** Installs a month needed from now to meet a target by the end of its
 * deadline's day; null once it is met, past due, in its last month (no
 * monthly rate over a fraction of a month: closingTargets) or the inputs
 * disagree. */
export function requiredMonthlyPace(p: TargetProjection, nowMs: number): number | null {
  if (p.verdict === "reached" || p.rosterDisagrees || p.remaining <= 0) return null;
  const months = monthsToDeadline(p.target.deadline, nowMs);
  return months === null ? null : p.remaining / months;
}

/** Open targets with under a month to run, nearest first: said as a count to
 * go by the date, never as a rate a month. */
export function closingTargets(stats: InstallRateStats): TargetProjection[] {
  return stats.projections
    .filter(
      (p) => !p.rosterDisagrees && p.remaining > 0 && inLastMonth(p.target.deadline, stats.asOfMs)
    )
    .sort((a, b) => a.target.deadline.localeCompare(b.target.deadline));
}

/** The nearest open target with its required pace — what a headline compares
 * the observed pace against. */
export function nearestPaceGap(
  stats: InstallRateStats
): { target: TargetProjection; needed: number; actual: number } | null {
  if (stats.paceMonthly === null) return null;
  for (const p of [...stats.projections].sort((a, b) =>
    a.target.deadline.localeCompare(b.target.deadline)
  )) {
    const needed = requiredMonthlyPace(p, stats.asOfMs);
    if (needed !== null) return { target: p, needed, actual: stats.paceMonthly };
  }
  return null;
}

/** "Jun–Aug 2026": the full months paceMonthly was averaged over; "" when none. */
export function paceWindowSpan(stats: InstallRateStats): string {
  const basis = stats.paceBasis;
  if (basis) return `${formatFactDate(basis.from)}–${formatFactDate(basis.to)}`;
  const n = stats.paceWindowMonths;
  const current = monthKey(stats.asOfMs);
  const window = stats.months.filter((m) => m.month < current).slice(-n);
  if (n === 0 || window.length === 0) return "";
  const short = (m: string) =>
    new Date(isoMs(`${m}-15`)).toLocaleDateString("en-US", { month: "short", timeZone: "UTC" });
  const first = window[0].month;
  const last = window[window.length - 1].month;
  return first === last
    ? monthYear(last)
    : first.slice(0, 4) === last.slice(0, 4)
      ? `${short(first)}–${short(last)} ${last.slice(0, 4)}`
      : `${monthYear(first)}–${monthYear(last)}`;
}

/** "the last three full months (Jun–Aug 2026)" — the window paceMonthly was
 * actually averaged over, measured rather than assumed. */
export function paceWindowText(stats: InstallRateStats): string {
  const basis = stats.paceBasis;
  if (basis) {
    return `${basis.per}'s own charts of ${formatFactDate(basis.from)} and ${formatFactDate(basis.to)}`;
  }
  const span = paceWindowSpan(stats);
  if (!span) return "";
  const n = stats.paceWindowMonths;
  const word = ["zero", "one", "two", "three", "four", "five", "six"][n] ?? String(n);
  return n === 1 ? `the last full month (${span})` : `the last ${word} full months (${span})`;
}

/** "the Aug–Oct 2026 pace of about 40 a month": the measured pace named with
 * the months it was measured over. Any month this site derives from the pace
 * is that pace carried forward, and has to say so: no finish date of ours has
 * been checked against past installs (the outlook backtest never saw a type
 * finish). Null when there is no pace. */
export function measuredPaceText(stats: InstallRateStats): string | null {
  if (stats.paceMonthly === null) return null;
  if (stats.paceBasis) {
    return `the pace of about ${fmt(stats.paceMonthly)} a month between ${paceWindowText(stats)}`;
  }
  const span = paceWindowSpan(stats);
  return `the ${span ? `${span} ` : ""}pace of about ${fmt(stats.paceMonthly)} a month`;
}

export type Point = [ms: number, value: number];

export interface Series {
  start: number;
  actual: Point[][];
  imports: Array<{ ms: number; from: number; to: number; installs: number }>;
  now: Point;
}

/**
 * Running total by install day. Aircraft already equipped before the first
 * dated install (seed rows) form the starting level, so the line ends on the
 * live equipped count. An import day is a jump in the total but not a rate, so
 * it is drawn as its own dashed step instead of as part of the line.
 */
export function cumulativeSeries(stats: InstallRateStats): Series | null {
  const events = [
    ...stats.days.map((d) => ({ ...d, imported: false })),
    ...stats.excludedDays.map((d) => ({ ...d, imported: true })),
  ].sort((a, b) => a.day.localeCompare(b.day));
  if (events.length === 0) return null;
  const dated = events.reduce((s, e) => s + e.installs, 0);
  let value = Math.max(0, stats.equipped - dated);
  const start = monthStartMs(isoMs(events[0].day));
  const actual: Point[][] = [[[start, value]]];
  const imports: Series["imports"] = [];
  for (const e of events) {
    const ms = isoMs(e.day);
    const current = actual[actual.length - 1];
    if (e.imported) {
      current.push([ms, value]);
      imports.push({ ms, from: value, to: value + e.installs, installs: e.installs });
      value += e.installs;
      actual.push([[ms, value]]);
    } else {
      value += e.installs;
      current.push([ms, value]);
    }
  }
  const nowMs = Math.max(stats.asOfMs, isoMs(events[events.length - 1].day));
  actual[actual.length - 1].push([nowMs, value]);
  return { start, actual, imports, now: [nowMs, value] };
}

function niceMax(max: number): number {
  for (const step of [10, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000]) {
    if ((max * 1.08) / step <= 5) return Math.ceil((max * 1.08) / step) * step;
  }
  return Math.ceil(max * 1.08);
}

function niceStep(yMax: number): number {
  for (const step of [5, 10, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000]) {
    if (yMax / step <= 5) return step;
  }
  return yMax / 4;
}

export interface ChartTarget {
  p: TargetProjection;
  ms: number;
}

/** Everything the cumulative chart positions: its time and value ranges as
 * percent scales, gridlines, year ticks, targets, milestones and projection. */
export interface ChartModel {
  series: Series;
  pace: number | null;
  /** The pace in words, with its window; null when no pace is drawn. */
  paceText: string | null;
  targets: ChartTarget[];
  /** The airline's own chart count (stats.chartCount), drawn at now: the
   * count the targets are measured on, so the pace is carried from it and
   * stops at the chart's fleet size. Null without one. */
  chartNow: { point: Point; per: string; asOf: string; total: number } | null;
  projection: Point[] | null;
  gridValues: number[];
  years: number[];
  halfYears: number[];
  milestones: Array<{ m: TimelineMilestone; ms: number }>;
  /** Days of late listings, drawn in the line on the day listed. */
  lateDays: InstallRateStats["lateDays"];
  xPct: (ms: number) => number;
  yPct: (v: number) => number;
}

export function chartModel(
  stats: InstallRateStats,
  milestones: TimelineMilestone[] = []
): ChartModel | null {
  const series = cumulativeSeries(stats);
  if (!series || stats.months.length < 2) return null;
  const [nowMs, nowValue] = series.now;
  const pace =
    stats.paceMonthly !== null && stats.paceMonthly >= MIN_PROJECTED_PACE
      ? stats.paceMonthly
      : null;

  const targets = stats.rosterDisagrees
    ? []
    : stats.projections
        .filter((p) => !p.rosterDisagrees)
        .map((p) => ({ p, ms: isoMs(p.target.deadline) }))
        .filter((t) => t.ms > series.start);
  const end = Math.max(nowMs + 45 * DAY_MS, ...targets.map((t) => t.ms + 25 * DAY_MS));
  // Where the targets are measured on the airline's chart, the pace runs
  // from the chart's count up to its fleet size, as the targets' months do;
  // from our own line it crossed each target months after the month given.
  const own = stats.chartCount && !stats.rosterDisagrees ? stats.chartCount : null;
  const chartNow: ChartModel["chartNow"] = own
    ? { point: [nowMs, own.connected], per: own.per, asOf: own.asOf, total: own.total }
    : null;
  const [fromMs, fromValue] = chartNow?.point ?? series.now;
  const ceiling = own ? own.total : stats.rosterDisagrees ? Number.POSITIVE_INFINITY : stats.total;

  let projection: Point[] | null = null;
  if (pace !== null && fromValue < ceiling) {
    const endValue = fromValue + pace * ((end - fromMs) / MONTH_MS);
    projection =
      endValue <= ceiling
        ? [
            [fromMs, fromValue],
            [end, endValue],
          ]
        : [
            [fromMs, fromValue],
            [fromMs + ((ceiling - fromValue) / pace) * MONTH_MS, ceiling],
          ];
  }

  const yMax = niceMax(
    Math.max(
      nowValue,
      chartNow?.point[1] ?? 0,
      ...targets.map((t) => t.p.targetCount),
      projection?.[1][1] ?? 0,
      1
    )
  );
  const step = niceStep(yMax);
  const gridValues: number[] = [];
  for (let v = 0; v <= yMax + 0.001; v += step) gridValues.push(v);

  const years: number[] = [];
  const halfYears: number[] = [];
  for (
    let y = new Date(series.start).getUTCFullYear();
    y <= new Date(end).getUTCFullYear() + 1;
    y++
  ) {
    const jan = Date.UTC(y, 0, 1);
    const jul = Date.UTC(y, 6, 1);
    if (jan > series.start && jan < end) years.push(jan);
    if (jul > series.start && jul < end) halfYears.push(jul);
  }

  return {
    series,
    pace,
    paceText: pace !== null ? measuredPaceText(stats) : null,
    targets,
    chartNow,
    projection,
    gridValues,
    years,
    halfYears,
    milestones: milestones
      .map((m) => ({ m, ms: isoMs(m.date) }))
      .filter((x) => x.ms >= series.start && x.ms <= end),
    lateDays: stats.lateDays,
    xPct: (ms) => ((ms - series.start) / (end - series.start)) * 100,
    yPct: (v) => 100 - (v / yMax) * 100,
  };
}

/** One day of late listings, said as what it is: listed on one day, installed
 * over the weeks before, counted in the month listed like every listing. */
export function lateListingSentence(d: { day: string; installs: number }): string {
  return `${fmt(d.installs)} aircraft were listed late, all on ${formatFactDate(d.day)}: installs from the weeks before that reached our list together, counted in the month we listed them.`;
}

/** The chart's spoken summary: the line, any import, and each target with the
 * month the measured pace would reach it, said as a condition. */
export function chartDescription(
  model: ChartModel,
  airlineName: string,
  /** Where the now-figure adds a by-type partner's aircraft to the airline's
   * own: what it counts, and its two parts (programmePartsText). */
  combined?: { noun: string; parts: string } | null
): string {
  const { series, paceText, targets, chartNow } = model;
  const [nowMs, nowValue] = series.now;
  // By the date, not by whether we hold a count for it: a programme count
  // (Alaska's) has none, and its passed target was still read out as "201
  // targeted by Dec 31, 2026" after the if, as though the date were ahead.
  const passed = targets.filter(({ p }) => p.over);
  const open = targets.filter(({ p }) => !p.over);
  // What rests on the pace holding: a date ahead, or a count still short of a
  // target whose day is over.
  const conditional = [
    ...passed.flatMap(({ p }) =>
      p.remaining > 0 && p.projectedMonth && paceText !== null
        ? [`${fmt(p.targetCount)} reached around ${monthYear(p.projectedMonth)}.`]
        : []
    ),
    ...open.map(
      ({ p }) =>
        `${fmt(p.targetCount)} ${byDay(p.target, formatFactDate(p.target.deadline), "targeted by")}${
          p.verdict === "reached"
            ? ", reached"
            : p.projectedMonth && paceText !== null
              ? `, reached around ${monthYear(p.projectedMonth)}`
              : ""
        }.`
    ),
  ];
  return [
    `${combined ? combined.noun : `${airlineName} aircraft`} with Starlink since ${monthYear(monthKey(series.start))}: ${fmt(nowValue)} as of ${monthYear(monthKey(nowMs))}.`,
    combined ? `That is ${combined.parts}.` : "",
    chartNow
      ? `${chartNow.per}'s own chart of ${formatFactDate(chartNow.asOf)} counts ${fmt(chartNow.point[1])} of ${fmt(chartNow.total)}; the targets${paceText !== null ? " and the pace" : ""} start from it.`
      : "",
    ...series.imports.map(
      (i) =>
        `${fmt(i.installs)} aircraft were added by a one-day data import on ${formatFactDate(new Date(i.ms).toISOString().slice(0, 10))}.`
    ),
    ...model.lateDays.map((d) => lateListingSentence(d)),
    // A target whose day is over is no condition on the pace: our count for
    // that day, said before the "if".
    ...passed.map(({ p }) => {
      const at = p.atDeadline;
      const was = `${fmt(p.targetCount)} was ${byDay(p.target, formatFactDate(p.target.deadline), "targeted by")}`;
      // No count of ours for that day: the date alone, and whether it is met now.
      if (!at) return `${was}${p.remaining === 0 ? "; our count has reached it" : ""}.`;
      const short = at.short > 0 ? `, ${fmt(at.short)} short` : "";
      const since = at.short > 0 && p.remaining === 0;
      // No stored count: the read-back, said as one (target-words.ts).
      if (at.basis !== "stored") {
        return `${was}: we stored no count for that day; read back from today's list by listing date, it comes to ${fmt(at.count)}${short}${since ? "; today's count has reached it" : ""}.`;
      }
      return `${was}: our count stood at ${fmt(at.count)} that day${short}${
        since
          ? at.reachedOn
            ? `, and reached it on ${formatFactDate(at.reachedOn)}`
            : ", and has reached it since"
          : ""
      }.`;
    }),
    paceText !== null && (conditional.length > 0 || targets.length === 0)
      ? `If ${paceText} holds:`
      : "",
    ...conditional,
  ]
    .filter(Boolean)
    .join(" ");
}
