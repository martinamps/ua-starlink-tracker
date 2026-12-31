/**
 * The bounds an airline's own chart must sit inside before it is stored, and
 * before it may stand in a headline.
 *
 * The chart is a page we scrape. One bad parse, or one odd edit on the
 * airline's side, would otherwise print a false count as the site's lead
 * figure: a cell reading 930 for 93 once made the title "988 of 1,215", and a
 * chart dated 2099 led with that date. Nothing here knows a count: the chart is
 * held against the calendar and against the fleet list in the database.
 */

import {
  COUNTERS,
  metrics,
  normalizeAirlineTag,
  normalizeChartRejectReason,
} from "../observability";
import { warn } from "../utils/logger";

/** No airline flies a thousand of one type: a longer cell is a misprint. */
export const CHART_MAX_CELL = 999;

/** A chart refreshed monthly that reads a year old carries a misprinted year,
 * not a late refresh: it is refused at the parse. */
export const CHART_MAX_STORE_AGE_DAYS = 366;

/** Three missed monthly refreshes. Past that the chart no longer describes a
 * rollout that moves every week, so it leaves the headline. */
export const CHART_MAX_HEADLINE_AGE_DAYS = 92;

/**
 * The most connected aircraft a chart may add in 31 days, all types together.
 * Alaska's charts added 4 from 25 Sep to 26 Oct 2026 and 20 in the 36 days to
 * 1 Dec, 17 in 31 days at the fastest; this is over twice that. The 79 of the
 * 737-900s, whose two cells swapped would call the type complete, are past it
 * until a chart is two months newer than the stored one.
 */
export const CHART_MAX_MONTHLY_GAIN = 40;

/**
 * How far a type's fleet size on the chart may sit from the fleet list's:
 * 3 aircraft, or 5% of the type where that is more (5 for 93 E175s). On
 * 2026-11-25 the two lists differed by one 787 and agreed exactly on the other
 * seven types, so this leaves room for a month of retirements and none for a
 * slipped digit. Aircraft that joined the list since the chart's date are
 * allowed for apart (chartRosterProblem): four of one type can come in a month.
 */
export function typeSizeTolerance(listed: number): number {
  return Math.max(3, Math.ceil(listed * 0.05));
}

/**
 * How many listed aircraft may belong to types the chart leaves out: 5, or 5%
 * of the list where that is more. Alaska's chart leaves out the 737-700s (11
 * of 390 that day, under 3%); a chart missing a whole row of a type it should
 * carry (59 737-800s) is a half-read chart with a false total.
 */
export function leftOutTolerance(listed: number): number {
  return Math.max(5, Math.ceil(listed * 0.05));
}

export type ChartRejectReason =
  | "date_invalid"
  | "date_future"
  | "date_old"
  | "date_backwards"
  | "count_invalid"
  | "type_unknown"
  | "type_twice"
  | "type_size"
  | "types_left_out"
  | "connected_jump";

export interface ChartProblem {
  reason: ChartRejectReason;
  detail: string;
}

/** Raised by the parse for a chart that is readable and impossible. */
export class ChartRejected extends Error {
  constructor(readonly problem: ChartProblem) {
    super(`chart rejected (${problem.reason}): ${problem.detail}`);
  }
}

export function utcDay(ms = Date.now()): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** YYYY-MM-DD that names a day on the calendar: "2026-02-31" does not. */
export function isCalendarDay(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const t = Date.parse(`${iso}T00:00:00Z`);
  return Number.isFinite(t) && utcDay(t) === iso;
}

/**
 * A chart date is a real day, not after `today` and not older than
 * `maxAgeDays`. No slack for time zones: the airline's local day is never
 * ahead of the UTC day by more than hours it has not published in yet.
 */
export function chartDateProblem(
  asOf: string,
  today: string,
  maxAgeDays: number
): ChartProblem | null {
  if (!isCalendarDay(asOf)) return { reason: "date_invalid", detail: JSON.stringify(asOf) };
  if (asOf > today) return { reason: "date_future", detail: `${asOf} is after ${today}` };
  const age = Math.round((Date.parse(today) - Date.parse(asOf)) / 86400_000);
  return age > maxAgeDays
    ? { reason: "date_old", detail: `${asOf} is ${age} days before ${today}` }
    : null;
}

export interface ChartTypeSize {
  family: string;
  connected: number;
  total: number;
}

const isCount = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= CHART_MAX_CELL * 2;

/** Every count is a whole number in range and no type connects more than it has. */
export function chartCountProblem(types: readonly ChartTypeSize[]): ChartProblem | null {
  const bad = types.find(
    (t) => !isCount(t.connected) || !isCount(t.total) || t.connected > t.total
  );
  return bad
    ? { reason: "count_invalid", detail: `${bad.family} ${bad.connected} of ${bad.total}` }
    : null;
}

/**
 * The chart against the fleet list, type by type and in all. A type on the
 * chart must be near the listed size of that type, and the listed aircraft of
 * types the chart leaves out must be few.
 *
 * `joined` is how many of `listed` the list first saw on the chart's date or
 * later. The chart may count any number of those, from none to all, so a type
 * is held to the range between its size without them and its size with them.
 * They still count among the types left out: a missing row is no delivery.
 *
 * That trusts the dates, and a fleet list built again from nothing dates every
 * aircraft that day, which would let any low figure through. So where more
 * than a few of the whole list are that new (leftOutTolerance), the dates say
 * nothing about deliveries and each type is held to its full listed size.
 */
export function chartRosterProblem(
  types: readonly ChartTypeSize[],
  listed: ReadonlyMap<string, { total: number }>,
  joined: ReadonlyMap<string, { total: number }> = new Map()
): ChartProblem | null {
  const sum = (m: ReadonlyMap<string, { total: number }>) =>
    [...m.values()].reduce((n, o) => n + o.total, 0);
  const all = sum(listed);
  const datesHold = sum(joined) <= leftOutTolerance(all);
  for (const t of types) {
    const ours = listed.get(t.family)?.total ?? 0;
    const newer = datesHold ? (joined.get(t.family)?.total ?? 0) : 0;
    const before = ours - newer;
    if (t.total > ours + typeSizeTolerance(ours) || t.total < before - typeSizeTolerance(before)) {
      return {
        reason: "type_size",
        detail: `${t.family}: chart ${t.total}, fleet list ${ours}${newer > 0 ? ` (${newer} since the chart's date)` : ""}`,
      };
    }
  }
  const charted = new Set(types.map((t) => t.family));
  let leftOut = 0;
  for (const [family, o] of listed) {
    if (!charted.has(family)) leftOut += o.total;
  }
  return leftOut > leftOutTolerance(all)
    ? {
        reason: "types_left_out",
        detail: `${leftOut} of ${all} listed aircraft are of types off the chart`,
      }
    : null;
}

/**
 * A newly read chart against the good one it would replace, dated `storedAsOf`.
 * It may carry the same date (a correction made in place) or a later one,
 * however late it was published, and may not gain more connected aircraft than
 * the days between the two dates allow (CHART_MAX_MONTHLY_GAIN, a whole
 * month's worth at least). `counted` is the most of each type counted so far
 * (airline-count.ts). Gains are added type by type, so a fall in one type
 * hides no jump in another. A fall alone passes: it names no aircraft.
 */
export function chartSuccessionProblem(
  storedAsOf: string,
  counted: ReadonlyMap<string, number>,
  next: { asOf: string; types: readonly ChartTypeSize[] }
): ChartProblem | null {
  if (next.asOf < storedAsOf) {
    return {
      reason: "date_backwards",
      detail: `dated ${next.asOf}, before the stored chart's ${storedAsOf}`,
    };
  }
  const days = Math.round((Date.parse(next.asOf) - Date.parse(storedAsOf)) / 86400_000);
  const limit = Math.floor((CHART_MAX_MONTHLY_GAIN * Math.max(days, 31)) / 31);
  const gains = next.types
    .map((t) => ({ family: t.family, n: t.connected - (counted.get(t.family) ?? 0) }))
    .filter((g) => g.n > 0);
  const gained = gains.reduce((sum, g) => sum + g.n, 0);
  return gained > limit
    ? {
        reason: "connected_jump",
        detail: `${gained} more connected than counted before (${gains.map((g) => `${g.family} +${g.n}`).join(", ")}), over the limit of ${limit} for ${days} days since the stored chart's ${storedAsOf}`,
      }
    : null;
}

/**
 * A type the stored chart counts connected aircraft of, with no row on the
 * next one while our fleet list still holds more of it than a row's tolerance.
 * leftOutTolerance is for types no chart has counted: 20 aircraft of 390, room
 * enough for the 18 A321neos, all connected, to leave the count unseen once the
 * 737-700s have a row of their own.
 */
export function chartLostTypeProblem(
  stored: readonly ChartTypeSize[],
  next: readonly ChartTypeSize[],
  listed: ReadonlyMap<string, { total: number }>
): ChartProblem | null {
  const ours = (family: string) => listed.get(family)?.total ?? 0;
  const lost = stored.filter(
    (t) =>
      t.connected > 0 &&
      ours(t.family) > typeSizeTolerance(0) &&
      !next.some((n) => n.family === t.family)
  );
  return lost.length > 0
    ? {
        reason: "types_left_out",
        detail: `no row for ${lost.map((t) => `${t.family} (stored chart ${t.connected} of ${t.total}, fleet list ${ours(t.family)})`).join(", ")}`,
      }
    : null;
}

const HOUR_MS = 3600_000;
const lastReported = new Map<string, number>();

/**
 * Count and log a chart that failed its bounds. The read path runs on every
 * page view, so one failure reports once an hour there, not once a request.
 * "store" is the daily job keeping the good chart it holds instead of this one.
 * "settle" is the daily job declining to name a complete type's tails from a
 * chart refused at "sync": it counts when that chart called any type complete.
 */
export function reportChartRejected(
  airline: string,
  stage: "parse" | "store" | "sync" | "settle" | "read",
  problem: ChartProblem,
  now = Date.now()
): void {
  const key = `${airline}:${stage}:${problem.reason}`;
  if (stage === "read" && now - (lastReported.get(key) ?? 0) < HOUR_MS) return;
  lastReported.set(key, now);
  metrics.increment(COUNTERS.CHART_REJECTED, {
    airline: normalizeAirlineTag(airline),
    stage,
    reason: normalizeChartRejectReason(problem.reason),
  });
  warn(`chart bounds: ${airline} chart refused at ${stage} (${problem.reason}): ${problem.detail}`);
}
