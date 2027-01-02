/**
 * A finished month of one airline's rollout, from stored rows only: the
 * planes the install log dates inside the month, what they were, which kinds
 * were new to the list, the month's pace against the airline's stated
 * targets, and where the planes were first seen flying. Pure and
 * clock-injected, so every sentence on /timeline/{YYYY-MM} is unit-testable.
 *
 * Dates are as stored (DateFound): the day a plane joined our list, which can
 * be before or after the day its antenna went on. A month is read in UTC, the
 * clock DateFound is written on. A month of a year that is over reads the copy
 * stored at the year's close, as the year's own page does (closed-years.ts).
 */

import {
  aircraftName,
  aircraftVariantName,
  normalizeAircraftType,
} from "../airlines/aircraft-families";
import type { TimelineMilestone } from "../airlines/rollout-facts";
import type { RolloutTargetDef } from "../airlines/targets";
import type { FirstFlight, RecentInstall } from "../types";
import type { DayCount } from "./day-counts";
import {
  type DailyInstalls,
  type DeadlineStanding,
  excludeMassWriteDays,
  lateListingDays,
  standingOn,
} from "./install-rate";

/** The account starts here: the first month the team set out to write up.
 * Earlier months' dates carry a one-day import of 121 tails (Dec 3, 2025)
 * and thinner discovery, so they are left to /install-rate's bars. */
export const FIRST_ACCOUNT_MONTH = "2026-11";

/**
 * Below this many listings a month has too little to say: the page still
 * answers (the rows are true) but carries noindex, and nothing links to it or
 * lists it in the sitemap. A thin "account" of three planes is exactly the
 * kind of page that ranks for a month name and tells the reader nothing.
 */
export const MIN_ACCOUNT_LISTINGS = 10;

/** First-flight airports shown by name; the rest are summed. */
const AIRPORTS_SHOWN = 6;

const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

export const isMonthKey = (s: string): boolean => MONTH_RE.test(s);

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}

/** Last calendar day of a YYYY-MM month, YYYY-MM-DD. */
export function lastDayOf(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

const monthOf = (ms: number): string => new Date(ms).toISOString().slice(0, 7);

/** Months from FIRST_ACCOUNT_MONTH through the last one that has ended (UTC),
 * oldest first. The month in progress is never one: its account isn't written
 * until it is over. */
export function finishedMonths(nowMs: number): string[] {
  const current = monthOf(nowMs);
  const out: string[] = [];
  for (let m = FIRST_ACCOUNT_MONTH; m < current; m = addMonths(m, 1)) {
    out.push(m);
    if (out.length > 600) break;
  }
  return out;
}

export function isFinishedMonth(month: string, nowMs: number): boolean {
  return isMonthKey(month) && month >= FIRST_ACCOUNT_MONTH && month < monthOf(nowMs);
}

/** Inclusive count of calendar months from `from` to `to` (YYYY-MM). */
function monthsInclusive(from: string, to: string): number {
  const [fy, fm] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  return (ty - fy) * 12 + (tm - fm) + 1;
}

const isRealDay = (day: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(day) && new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);

/** A plane on the equipped list, as getStarlinkPlanes returns it. */
export interface ListedPlane {
  TailNumber: string;
  Aircraft: string | null;
  DateFound: string | null;
}

export interface MonthFirst {
  /** "777-300ER", "787-9", "A321": the kind that joined the list this month. */
  name: string;
  tail: string;
  day: string;
  /** Planes of that kind listed this month, the first included. */
  count: number;
}

export interface MonthTypeRow {
  name: string;
  listed: number;
  /** Planes of this family on the list at the month's end, by listing date. */
  onListAtEnd: number;
}

export interface MonthPace {
  target: RolloutTargetDef;
  targetCount: number;
  /** The count is ours (a share of the fleet list), not the airline's figure. */
  derived: boolean;
  /** Our fleet list the derived count was taken of; null for a stated count. */
  derivedFrom: number | null;
  /** Calendar months from this one through the deadline's, this one included. */
  monthsLeft: number;
  /** Per month from the month's first day to meet the target; null once met. */
  neededPerMonth: number | null;
  /** Still to go at the month's end; 0 once met. */
  remainingAtEnd: number;
  /** The target's day falls inside this month. An account is written only
   * once its month has ended, so that day is over on every page that shows
   * it: the row gives a result, not a rate still needed. */
  over: boolean;
  /** Our count for that day, by the install pace page's own reading
   * (standingOn: stored, or a read-back said as one); null while the day is
   * ahead of the month, and where the count adds aircraft the listings never
   * dated. */
  atDeadline: DeadlineStanding | null;
  /** Still to go today; 0 once met. */
  remaining: number;
}

export interface MonthAccount {
  month: string;
  fromDay: string;
  toDay: string;
  listings: RecentInstall[];
  /** The month's year, where the figures are of our count as that year closed;
   * null where they are of today's. */
  closedYear: number | null;
  /** Of the listings, those no longer in our count. */
  left: string[];
  /** Planes that missed the close of the year they were listed in: left out of a
   * closed month, taken in by the month after the close on its first day. */
  late: string[];
  /** Of the listings, those our own check has read Starlink on (tier verified). */
  verified: number;
  /** Listings whose type is not yet known. */
  untyped: number;
  byType: MonthTypeRow[];
  firsts: MonthFirst[];
  /** Days inside the month that hold one batch of listings arriving at once. */
  batchDays: DailyInstalls[];
  /** Of the batch days, the late listings /install-rate counts in this month
   * (lateListingDays); the others it leaves out as an import. */
  lateDays: DailyInstalls[];
  previous: { month: string; listed: number } | null;
  /** Dated planes on the list before the month began, and at its end. */
  onListAtStart: number;
  onListAtEnd: number;
  pace: MonthPace[];
  /** Departure airports of the month's planes' first observed Starlink flights. */
  firstFlightAirports: Array<{ code: string; count: number }>;
  /** First flights at airports past AIRPORTS_SHOWN. */
  firstFlightOther: number;
  firstFlightsKnown: number;
  milestones: TimelineMilestone[];
  /** Enough listed to be worth reading (MIN_ACCOUNT_LISTINGS). */
  indexable: boolean;
}

const day10 = (s: string | null | undefined): string => (s ?? "").slice(0, 10);

/** The kinds of aircraft whose first listing falls inside the month: a family
 * new to the list, or a 777/787 variant the strings name (aircraftVariantName)
 * when its family was already there. Earliest listing of all dated planes,
 * whatever wrote them, so an imported tail still counts as "already there". */
export function monthFirsts(planes: readonly ListedPlane[], fromDay: string, toDay: string) {
  type Seen = { day: string; tail: string; inMonth: number };
  const families = new Map<string, Seen>();
  const variants = new Map<string, Seen & { family: string }>();
  const note = <T extends Seen>(map: Map<string, T>, key: string, day: string, extra: T) => {
    const was = map.get(key);
    const inMonth = (was?.inMonth ?? 0) + (day >= fromDay && day <= toDay ? 1 : 0);
    if (!was || day < was.day || (day === was.day && extra.tail < was.tail)) {
      map.set(key, { ...extra, inMonth });
    } else {
      was.inMonth = inMonth;
    }
  };
  for (const p of planes) {
    const day = day10(p.DateFound);
    if (!isRealDay(day) || day > toDay) continue;
    const family = normalizeAircraftType(p.Aircraft);
    if (family === "other" || family === "unknown") continue;
    note(families, family, day, { day, tail: p.TailNumber, inMonth: 0 });
    const variant = aircraftVariantName(p.Aircraft);
    if (variant) note(variants, variant, day, { day, tail: p.TailNumber, inMonth: 0, family });
  }
  const firsts: MonthFirst[] = [];
  const newFamilies = new Set<string>();
  for (const [family, s] of families) {
    if (s.day < fromDay) continue;
    newFamilies.add(family);
    firsts.push({ name: aircraftName(family), tail: s.tail, day: s.day, count: s.inMonth });
  }
  for (const [name, s] of variants) {
    if (s.day < fromDay || newFamilies.has(s.family)) continue;
    firsts.push({ name, tail: s.tail, day: s.day, count: s.inMonth });
  }
  return firsts.sort((a, b) => a.day.localeCompare(b.day) || a.name.localeCompare(b.name));
}

export function computeMonthAccount(opts: {
  month: string;
  listings: RecentInstall[];
  /** Every plane the figures are counted from: today's list, or the copy of a
   * closed year. */
  planes: readonly ListedPlane[];
  closedYear?: number | null;
  left?: string[];
  late?: string[];
  /** Today's count, where `planes` is not today's list. */
  equippedNow?: number;
  /** getDailyInstalls: the same rows as `listings`, by day, for every month. */
  daily: DailyInstalls[];
  targets: RolloutTargetDef[];
  /** Today's fleet list (programmeRoster's count), for a target stated as a share. */
  rosterTotal: number;
  /** False where the count adds aircraft whose listings are not in `daily`
   * (a partner known by type): no count is then read back for a target's day. */
  datedRoster?: boolean;
  /** The airline's stored count for each day (equipped_by_day). */
  dayCounts?: readonly DayCount[];
  firstFlights: FirstFlight[];
  milestones: readonly TimelineMilestone[];
}): MonthAccount {
  const { month, listings, planes } = opts;
  const equippedNow = opts.equippedNow ?? planes.length;
  const fromDay = `${month}-01`;
  const toDay = lastDayOf(month);
  const dayBefore = lastDayOf(addMonths(month, -1));

  const dated = planes
    .map((p) => ({ ...p, day: day10(p.DateFound) }))
    .filter((p) => isRealDay(p.day));
  const onListAtStart = dated.filter((p) => p.day <= dayBefore).length;
  const onListAtEnd = dated.filter((p) => p.day <= toDay).length;

  const families = new Map<string, { name: string; listed: number }>();
  let untyped = 0;
  for (const l of listings) {
    const family = normalizeAircraftType(l.Aircraft);
    if (family === "unknown" || family === "other") {
      if (family === "unknown") untyped++;
      else {
        const name = aircraftName(l.Aircraft);
        const row = families.get(`other:${name}`) ?? { name, listed: 0 };
        row.listed++;
        families.set(`other:${name}`, row);
      }
      continue;
    }
    const row = families.get(family) ?? { name: aircraftName(family), listed: 0 };
    row.listed++;
    families.set(family, row);
  }
  const familyAtEnd = new Map<string, number>();
  for (const p of dated) {
    if (p.day > toDay) continue;
    const family = normalizeAircraftType(p.Aircraft);
    const key = family === "other" ? `other:${aircraftName(p.Aircraft)}` : family;
    familyAtEnd.set(key, (familyAtEnd.get(key) ?? 0) + 1);
  }
  const byType: MonthTypeRow[] = [...families.entries()]
    .map(([key, r]) => ({ name: r.name, listed: r.listed, onListAtEnd: familyAtEnd.get(key) ?? 0 }))
    .sort((a, b) => b.listed - a.listed || a.name.localeCompare(b.name));

  const split = excludeMassWriteDays(opts.daily);
  const inMonth = (d: DailyInstalls) => d.day >= fromDay && d.day <= toDay;
  const batchDays = split.excluded.filter(inMonth);
  const lateDays = lateListingDays(split.excluded, split.kept).late.filter(inMonth);

  const prevMonth = addMonths(month, -1);
  const prevListed = opts.daily
    .filter((d) => d.day.startsWith(prevMonth))
    .reduce((n, d) => n + d.installs, 0);
  const firstDaily = opts.daily[0]?.day;
  const previous =
    firstDaily && firstDaily.slice(0, 7) <= prevMonth
      ? { month: prevMonth, listed: prevListed }
      : null;

  const pace: MonthPace[] = opts.targets
    .filter((t) => t.deadline.slice(0, 7) >= month && !t.fractionSpans)
    .map((target) => {
      const derived = target.count === undefined;
      const base = target.statedFleet?.count ?? opts.rosterTotal;
      const targetCount = target.count ?? Math.ceil((target.fractionOfTracked ?? 1) * base);
      const monthsLeft = monthsInclusive(month, target.deadline.slice(0, 7));
      const toGo = targetCount - onListAtStart;
      const over = target.deadline <= toDay;
      return {
        over,
        atDeadline:
          over && opts.datedRoster !== false
            ? standingOn({
                equippedNow,
                daily: opts.daily,
                deadline: target.deadline,
                targetCount,
                dayCounts: opts.dayCounts,
              })
            : null,
        remaining: Math.max(0, targetCount - equippedNow),
        target,
        targetCount,
        derived,
        derivedFrom: derived ? base : null,
        monthsLeft,
        neededPerMonth: toGo > 0 ? Math.ceil(toGo / monthsLeft) : null,
        remainingAtEnd: Math.max(0, targetCount - onListAtEnd),
      };
    })
    .filter((p) => p.targetCount > 0);

  const tails = new Set(listings.map((l) => l.TailNumber));
  const flown = opts.firstFlights.filter((f) => tails.has(f.tail_number));
  const byAirport = new Map<string, number>();
  for (const f of flown) byAirport.set(f.origin, (byAirport.get(f.origin) ?? 0) + 1);
  const airports = [...byAirport.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
  const shown = airports.slice(0, AIRPORTS_SHOWN).filter((a) => a.count > 1);

  return {
    month,
    fromDay,
    toDay,
    listings,
    closedYear: opts.closedYear ?? null,
    left: opts.left ?? [],
    late: opts.late ?? [],
    verified: listings.filter((l) => l.tier === "verified").length,
    untyped,
    byType,
    firsts: monthFirsts(planes, fromDay, toDay),
    batchDays,
    lateDays,
    previous,
    onListAtStart,
    onListAtEnd,
    pace,
    firstFlightAirports: shown,
    firstFlightOther: flown.length - shown.reduce((n, a) => n + a.count, 0),
    firstFlightsKnown: flown.length,
    milestones: opts.milestones.filter((m) => m.date.startsWith(month)),
    indexable: listings.length >= MIN_ACCOUNT_LISTINGS,
  };
}
