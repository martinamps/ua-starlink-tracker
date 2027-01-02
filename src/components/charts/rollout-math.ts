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
  PACE_ERROR,
  type ProjectedMonths,
  type TargetProjection,
  openMonth,
} from "../../utils/install-rate";
import { byDay, reachedSince, stoodAtDeadline } from "../target-words";
import { fmt, monthYear, probLabel } from "../ui/format";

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
  const window = stats.months.filter((m) => m.month < openMonth(stats)).slice(-n);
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

/** When the pace reaches a target, said one way on every page: "between Sep
 * 2027 and Jul 2028". */
export function projectedWords({ from, to }: ProjectedMonths): string {
  if (to === null) return `in ${monthYear(from)} at the earliest`;
  return from === to ? `in ${monthYear(from)}` : `between ${monthYear(from)} and ${monthYear(to)}`;
}

/** The condition on projectedWords: "if installs run within 35% of the …
 * pace of about 68 a month". Null when there is no pace. */
export function paceCondition(stats: InstallRateStats): string | null {
  const pace = measuredPaceText(stats);
  return pace && `if installs run within ${probLabel(PACE_ERROR)} of ${pace}`;
}

export type Point = [ms: number, value: number];

export interface Series {
  start: number;
  actual: Point[][];
  imports: Array<{ ms: number; from: number; to: number; installs: number }>;
  now: Point;
}

const listedInAll = (stats: InstallRateStats): number =>
  [...stats.days, ...stats.excludedDays].reduce((n, d) => n + d.installs, 0);

/** The listings come to more than the count: a closed year keeps its aircraft
 * in their months (utils/closed-years.ts), and some have left since. */
export const listingsOutrunCount = (stats: InstallRateStats): boolean =>
  listedInAll(stats) > stats.equipped;

/**
 * Running total by install day. Aircraft already equipped before the first
 * dated install (seed rows) form the starting level. The line ends on the live
 * equipped count: where the listings outrun it, it falls to it after the last
 * listing, as the series holds no day on which an aircraft left. An import day
 * is a jump in the total but not a rate, so it is drawn as its own dashed step
 * instead of as part of the line.
 */
export function cumulativeSeries(stats: InstallRateStats): Series | null {
  const events = [
    ...stats.days.map((d) => ({ ...d, imported: false })),
    ...stats.excludedDays.map((d) => ({ ...d, imported: true })),
  ].sort((a, b) => a.day.localeCompare(b.day));
  if (events.length === 0) return null;
  let value = Math.max(0, stats.equipped - listedInAll(stats));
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
  const now: Point = [nowMs, stats.equipped];
  actual[actual.length - 1].push(now);
  return { start, actual, imports, now };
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
  /** What the months of the targets rest on (paceCondition). */
  condition: string | null;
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
  const [nowMs] = series.now;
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
      ...series.actual.flat().map(([, value]) => value),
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
    condition: pace !== null ? paceCondition(stats) : null,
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

/** What a marker on the cumulative chart stands for: our count now, the
 * airline's own chart count, or a stated target. */
export type PlotLabelKind = "now" | "chart" | "target";

export interface PlotLabel {
  kind: PlotLabelKind;
  ms: number;
  value: number;
  /** What follows the count: "now", "by Dec 2026". */
  words: string;
}

// The chart's own sizes, in rem so that they follow the reader's text size.
/** The plot at its lowest (h-56) and highest (sm:h-72). */
const PLOT_LOW = 14;
const PLOT_HIGH = 18;
/** The axis numbers left of the plot and the sliver right of it (ml-11 mr-1). */
const PLOT_MARGINS = 3;
/** A line of text-xs, and the air between two of them. */
const LABEL_LINE = 1;
const LABEL_AIR = 0.1;
/** Half a marker (h-3) with its air, and a label's lift over its own marker. */
const MARKER_HALF = 0.45;
const LABEL_LIFT = 0.5;
/** Lifted further than this, a label sits nearer another marker than its own. */
const MAX_LIFT = 1.7;
/** A milestone's tick on the axis (h-2.5), with air. */
const MILESTONE_TICK = 0.75;
/** Between a label's end and the middle of its marker (right-2). */
const LABEL_END = 0.5;
/** A character of text-xs, a little over what the site's font draws. */
const LABEL_CHAR = 0.44;
/** "2027" in text-xs, with air. */
const YEAR_ROOM = 2.4;
const COUNT_AIR = 0.15;

/** Every marker the chart names: where the count stands, then the targets. */
export function plotLabels({ series, chartNow, targets }: ChartModel): PlotLabel[] {
  const [ms, value] = series.now;
  const now: PlotLabel = { kind: "now", ms, value, words: chartNow ? "in our count" : "now" };
  const chart: PlotLabel[] = chartNow
    ? [
        {
          kind: "chart",
          ms: chartNow.point[0],
          value: chartNow.point[1],
          words: `on ${chartNow.per}'s chart`,
        },
      ]
    : [];
  return [
    now,
    ...chart,
    ...targets.map(
      ({ p, ms }): PlotLabel => ({
        kind: "target",
        ms,
        value: p.targetCount,
        words: byDay(p.target, monthYear(monthKey(ms))),
      })
    ),
  ];
}

/** A label with its place: the percent of the plot's height under it. */
export interface PlacedLabel extends PlotLabel {
  bottomPct: number;
  /** Written under its marker, where our own line may come by. */
  under?: true;
}

/**
 * Where each label sits. A label ends beside its marker and starts just above
 * it; where another label or a marker to its left is in the way, it steps up
 * until it is clear. Lower counts are placed first, so the labels keep the
 * order of their counts. Where that takes one too far from its marker, our own
 * count is written under its dot, if it is the lowest, and leaves the room
 * above to the others.
 *
 * Worked out on the plot at its lowest: the percentages spread on a taller
 * one, so labels that are clear there are clear on both. `headroom` is what
 * the highest label needs above the plot, in rem. `strays` says that so many
 * markers stand together that a label can't stay by its own.
 */
export function placePlotLabels(
  labels: readonly PlotLabel[],
  yPct: ChartModel["yPct"]
): { placed: PlacedLabel[]; headroom: number; strays: boolean } {
  const height = (l: PlotLabel) => ((100 - yPct(l.value)) / 100) * PLOT_LOW;
  const order = [...labels].sort((a, b) => a.value - b.value || a.ms - b.ms);
  const place = (under: PlotLabel | null) => {
    const bottoms = new Map<PlotLabel, number>();
    for (const l of order) {
      if (l === under) {
        bottoms.set(l, height(l) - LABEL_LIFT - LABEL_LINE);
        continue;
      }
      const taken = [
        ...[...bottoms.values()].map((b) => [b - LABEL_AIR, b + LABEL_LINE + LABEL_AIR]),
        ...labels
          .filter((o) => o !== l && o.ms <= l.ms)
          .map((o) => [height(o) - MARKER_HALF, height(o) + MARKER_HALF]),
      ].sort((a, b) => a[0] - b[0]);
      let bottom = height(l) + LABEL_LIFT;
      for (const [from, to] of taken) {
        if (bottom < to && from < bottom + LABEL_LINE) bottom = to;
      }
      bottoms.set(l, bottom);
    }
    const bottomOf = (l: PlotLabel) => bottoms.get(l) ?? 0;
    const highest = Math.max(0, ...labels.map(bottomOf)) / PLOT_LOW;
    return {
      placed: labels.map(
        (l): PlacedLabel => ({
          ...l,
          bottomPct: (bottomOf(l) / PLOT_LOW) * 100,
          ...(l === under && { under: true }),
        })
      ),
      headroom: Math.max(
        0,
        ...[PLOT_LOW, PLOT_HIGH].map((plot) => (highest - 1) * plot + LABEL_LINE)
      ),
      strays: labels.some((l) => bottomOf(l) - height(l) > MAX_LIFT),
    };
  };
  const above = place(null);
  const [lowest] = order;
  if (!above.strays || lowest.kind !== "now") return above;
  const room = height(lowest) - LABEL_LIFT - LABEL_LINE >= MILESTONE_TICK;
  const under = room ? place(lowest) : above;
  return under.strays ? above : under;
}

/** The last day on which our line still ran below the top of a label written
 * under its end, or the chart's first day. */
function lineClearsFrom(
  label: PlacedLabel,
  { series, yPct }: Pick<ChartModel, "series" | "yPct">
): number {
  const top = label.bottomPct + ((LABEL_LINE + LABEL_AIR) / PLOT_LOW) * 100;
  const points = series.actual.flat();
  const next = points.findIndex(([, v]) => 100 - yPct(v) >= top);
  if (next <= 0) return points[0][0];
  const [[fromMs, from], [toMs, to]] = [points[next - 1], points[next]];
  const [low, high] = [100 - yPct(from), 100 - yPct(to)];
  return fromMs + ((top - low) / (high - low)) * (toMs - fromMs);
}

/** The least chart width, in rem, at which every label fits between the axis
 * and its own marker, and one under its marker is clear of the line too. */
export function labelsNeed(
  labels: readonly (PlotLabel | PlacedLabel)[],
  model: Pick<ChartModel, "series" | "xPct" | "yPct">
): number {
  const { xPct } = model;
  const need = labels.map((l) => {
    const chars = fmt(l.value).length + 1 + l.words.length;
    const from = "under" in l && l.under ? xPct(lineClearsFrom(l, model)) : 0;
    return (chars * LABEL_CHAR + LABEL_END) / ((xPct(l.ms) - from) / 100);
  });
  return Math.max(0, ...need) + PLOT_MARGINS;
}

/** The least chart width, in rem, at which each year is written: the last
 * always, then every other year, and all of them once neighbours are clear. */
export function yearsNeed({ years, xPct }: Pick<ChartModel, "years" | "xPct">): number[] {
  return years.map((ms, i) => {
    const fromLast = years.length - 1 - i;
    if (fromLast === 0) return 0;
    // The widest stride (1, 2, 4, …) that still lands on this year.
    const stride = fromLast & -fromLast;
    return YEAR_ROOM / ((xPct(years[i + stride]) - xPct(ms)) / 100) + PLOT_MARGINS;
  });
}

/** The least width, in rem, at which every month's count fits over its bar. */
export function monthCountsNeed(counts: readonly number[]): number {
  const widest = Math.max(0, ...counts.map((n) => fmt(n).length));
  return counts.length * (widest * LABEL_CHAR + COUNT_AIR);
}

/** One day of late listings, said as what it is: listed on one day, installed
 * over the weeks before, counted in the month listed like every listing. */
export function lateListingSentence(d: { day: string; installs: number }): string {
  return `${fmt(d.installs)} aircraft were listed late, all on ${formatFactDate(d.day)}: installs from the weeks before that reached our list together, counted in the month we listed them.`;
}

/** The chart's spoken summary: the line, any import, and each target with the
 * months the measured pace would reach it in, said as a condition. */
export function chartDescription(
  model: ChartModel,
  airlineName: string,
  /** Where the now-figure adds a by-type partner's aircraft to the airline's
   * own: what it counts, and its two parts (programmePartsText). */
  combined?: { noun: string; parts: string } | null
): string {
  const { series, paceText, condition, targets, chartNow } = model;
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
      p.remaining > 0 && p.projectedMonths && condition !== null
        ? [
            `${p.target.ownResult ? `our count reaches ${fmt(p.targetCount)}` : `${fmt(p.targetCount)} reached`} ${projectedWords(p.projectedMonths)}.`,
          ]
        : []
    ),
    ...open.map(
      ({ p }) =>
        `${fmt(p.targetCount)} ${byDay(p.target, formatFactDate(p.target.deadline), "targeted by")}${
          p.verdict === "reached"
            ? ", reached"
            : p.projectedMonths && condition !== null
              ? `, reached ${projectedWords(p.projectedMonths)}`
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
      // The airline's own figure first, in the words the page gives it.
      if (p.target.ownResult) {
        const met = reachedSince(p);
        return `${was}: ${stoodAtDeadline(p, airlineName)}${met ? `; ${met}` : ""}.`;
      }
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
    condition !== null && (conditional.length > 0 || targets.length === 0)
      ? `${condition.replace(/^i/, "I")}:`
      : "",
    ...conditional,
  ]
    .filter(Boolean)
    .join(" ");
}
