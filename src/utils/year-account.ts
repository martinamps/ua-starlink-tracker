/**
 * One calendar year of an airline's rollout, plane by plane, for
 * /timeline/{YYYY}. Pure and clock-injected.
 *
 * The year's first frame is the saved list of 1 January (airlines/
 * year-starts.ts), so a plane relisted since still stands on it. Every later
 * plane joins on the day we listed it. While the year runs the planes are
 * today's list, so the last frame is the home page's count. Once it is over
 * they are the copy stored in the year's last minutes (database/
 * year-close.ts), which never moves again; without a copy that closes the
 * year they are today's list read back by listing date, and the page says so.
 */
import {
  aircraftName,
  aircraftVariantName,
  normalizeAircraftType,
} from "../airlines/aircraft-families";
import { type YearStart, yearStartTails } from "../airlines/year-starts";
import type { BodyClass } from "../types";
import { type DayCount, closingCount } from "./day-counts";
import { deadlineEndMs } from "./deadline";

const DAY_MS = 86_400_000;

/** A plane on the list: what the page needs of a starlink_planes row. */
export interface YearPlane {
  tail: string;
  aircraft: string | null;
  regional: boolean;
  /** The day we listed it, YYYY-MM-DD; null for a row with no date. */
  day: string | null;
}

/** A type's place in the fleet: planes with and without Starlink. */
export interface YearFamily {
  family: string;
  body: BodyClass;
  total: number;
}

/** The list and the fleet as they stood when the year closed. */
export interface YearClose {
  /** Unix seconds. */
  recordedAt: number;
  planes: YearPlane[];
  families: YearFamily[];
  /** The fleet the site's own count was set against. */
  fleet: number;
}

/** The planes behind the last frame: today's list, the stored copy of the
 * year's last minutes, or today's list read back to 31 December. */
export type YearBasis = "live" | "closed" | "readback";

/** One lit plane: `at` is the day of the year it lights, 0 for 1 January. */
export interface LitPlane {
  tail: string;
  at: number;
  aircraft: string | null;
}

export interface YearType {
  family: string;
  name: string;
  body: BodyClass;
  /** Planes of the type in the fleet, never fewer than are lit. */
  total: number;
  /** Lit planes on the first frame. */
  atStart: number;
  /** In the order they light. */
  planes: LitPlane[];
}

export interface FleetSplit {
  regional: number;
  mainline: number;
}

export interface YearMonth {
  /** YYYY-MM. */
  month: string;
  added: FleetSplit;
  /** The list at the month's end, or on the last day so far. */
  atEnd: FleetSplit;
  over: boolean;
}

export interface YearFirst {
  /** "777-200", "737 MAX 9". */
  name: string;
  body: BodyClass;
  tail: string;
  at: number;
}

export interface YearAccount {
  year: number;
  basis: YearBasis;
  /** The last frame, as a day of the year: today, or 31 December. */
  last: number;
  /** Days in the year. */
  days: number;
  types: YearType[];
  start: FleetSplit;
  end: FleetSplit;
  /** The fleet the count is out of, as the home page has it; null in a
   * read-back, which only knows a later day's fleet. */
  fleet: number | null;
  /** The count at the year's end or now: the stored one where a read-back
   * draws a different number of planes. */
  count: number;
  /** Planes the last frame lights. */
  drawn: number;
  months: YearMonth[];
  busiest: YearMonth | null;
  /** The first day from which mainline stayed ahead of regional. */
  crossed: number | null;
  /** First of each type that wasn't on the list on 1 January. */
  firsts: YearFirst[];
  /** Planes of 1 January's list that are no longer on it. */
  left: number;
  /** Planes with no listing date, lit on the last frame. */
  undated: number;
  /** Planes of 1 January's list whose listing date is that day or later, by
   * the month of that date, where /install-rate and the tail file count them. */
  relisted: Array<{ month: string; planes: number }>;
  /** Days a source went unread, with what came in on the last of them. */
  gaps: Array<{ from: number; to: number; listed: number }>;
}

export const sum = (s: FleetSplit) => s.regional + s.mainline;

const yearStartMs = (year: number) => Date.UTC(year, 0, 1);

/** The day of the year (0 for 1 January) of a YYYY-MM-DD. */
export const dayIndex = (year: number, day: string) =>
  Math.round((Date.parse(`${day}T00:00:00Z`) - yearStartMs(year)) / DAY_MS);

/** YYYY-MM-DD of a day of the year. */
export const dayAt = (year: number, at: number) =>
  new Date(yearStartMs(year) + at * DAY_MS).toISOString().slice(0, 10);

export const yearOver = (year: number, nowMs: number) => nowMs >= yearStartMs(year + 1);

/** The copy stands for the year's end: written in its last minutes, and
 * holding the very count the site stored for that day. */
export function closesYear(
  close: YearClose | null,
  year: number,
  dayCounts: readonly DayCount[]
): close is YearClose {
  if (!close) return false;
  const day = `${year}-12-31`;
  const own = [{ day, equipped: close.planes.length, recordedAt: close.recordedAt }];
  if (closingCount(own, day) === null) return false;
  const stored = closingCount(dayCounts, day);
  return stored === null || stored === close.planes.length;
}

const bodyFor = (p: YearPlane, families: ReadonlyMap<string, YearFamily>, family: string) =>
  families.get(family)?.body ?? (p.regional ? "regional" : "narrowbody");

export function buildYearAccount(o: {
  year: number;
  nowMs: number;
  start: YearStart;
  planes: readonly YearPlane[];
  families: readonly YearFamily[];
  /** The home page's fleet total today. */
  fleet: number;
  close: YearClose | null;
  dayCounts: readonly DayCount[];
  /** A family's name on this site's pages. */
  nameOf?: (family: string) => string;
}): YearAccount {
  const { year, nowMs } = o;
  const over = yearOver(year, nowMs);
  const days = dayIndex(year, `${year}-12-31`) + 1;
  const last = over ? days - 1 : Math.floor((nowMs - yearStartMs(year)) / DAY_MS);
  const close = over && closesYear(o.close, year, o.dayCounts) ? o.close : null;
  const basis: YearBasis = close ? "closed" : over ? "readback" : "live";
  const nameOf = o.nameOf ?? aircraftName;

  const onStart = new Set(yearStartTails(o.start));
  const familyOf = new Map((close?.families ?? o.families).map((f) => [f.family, f]));
  const lit: Array<LitPlane & { family: string; body: BodyClass }> = [];
  let undated = 0;
  const relisted = new Map<string, number>();
  for (const p of close?.planes ?? o.planes) {
    const listed = p.day === null ? null : dayIndex(year, p.day);
    const first = onStart.has(p.tail);
    // A read-back can't place a plane with no date in the year or after it.
    if (!first && basis === "readback" && (listed === null || listed > last)) continue;
    if (!first && listed === null) undated++;
    if (first && p.day !== null && listed !== null && listed >= 0 && listed <= last) {
      const month = p.day.slice(0, 7);
      relisted.set(month, (relisted.get(month) ?? 0) + 1);
    }
    const family = normalizeAircraftType(p.aircraft);
    lit.push({
      tail: p.tail,
      aircraft: p.aircraft,
      at: first ? 0 : Math.min(last, Math.max(0, listed ?? last)),
      family,
      body: bodyFor(p, familyOf, family),
    });
  }
  lit.sort((a, b) => a.at - b.at || a.tail.localeCompare(b.tail));

  const types = new Map<string, YearType>();
  const typeOf = (family: string, body: BodyClass) => {
    const had = types.get(family);
    if (had) return had;
    const name = family === "unknown" || family === "other" ? "Type not known" : nameOf(family);
    const t: YearType = { family, name, body, total: 0, atStart: 0, planes: [] };
    types.set(family, t);
    return t;
  };
  for (const p of lit) {
    const t = typeOf(p.family, p.body);
    t.planes.push({ tail: p.tail, at: p.at, aircraft: p.aircraft });
    if (p.at === 0) t.atStart++;
  }
  for (const f of familyOf.values()) typeOf(f.family, f.body).total = f.total;
  for (const t of types.values()) t.total = Math.max(t.total, t.planes.length);

  const perDay: FleetSplit[] = Array.from({ length: last + 1 }, () => ({
    regional: 0,
    mainline: 0,
  }));
  for (const p of lit) {
    (perDay[p.at] as FleetSplit)[p.body === "regional" ? "regional" : "mainline"]++;
  }
  const running: FleetSplit = { regional: 0, mainline: 0 };
  const atDay = perDay.map((d) => {
    running.regional += d.regional;
    running.mainline += d.mainline;
    return { ...running };
  });
  const start = atDay[0] as FleetSplit;
  const end = atDay[last] as FleetSplit;

  const months: YearMonth[] = [];
  for (let m = 0; m < 12; m++) {
    const from = dayIndex(year, new Date(Date.UTC(year, m, 1)).toISOString().slice(0, 10));
    if (from > last) break;
    const monthEnd = Date.UTC(year, m + 1, 1);
    const to = Math.min(last, Math.round((monthEnd - yearStartMs(year)) / DAY_MS) - 1);
    const added: FleetSplit = { regional: 0, mainline: 0 };
    // 1 January's frame is what the year began with, not a day's listings.
    for (let d = Math.max(1, from); d <= to; d++) {
      added.regional += (perDay[d] as FleetSplit).regional;
      added.mainline += (perDay[d] as FleetSplit).mainline;
    }
    months.push({
      month: dayAt(year, from).slice(0, 7),
      added,
      atEnd: atDay[to] as FleetSplit,
      over: nowMs >= monthEnd,
    });
  }
  const busiest = months.reduce<YearMonth | null>(
    (top, m) => (sum(m.added) > (top ? sum(top.added) : 0) ? m : top),
    null
  );

  let crossed: number | null = null;
  if (end.mainline > end.regional && start.mainline <= start.regional) {
    crossed = last;
    while (crossed > 0) {
      const before = atDay[crossed - 1] as FleetSplit;
      if (before.mainline <= before.regional) break;
      crossed--;
    }
  }

  const firsts: YearFirst[] = [...types.values()]
    .filter((t) => t.atStart === 0 && t.planes.length > 0)
    .map((t) => {
      const p = t.planes[0] as LitPlane;
      return {
        name: aircraftVariantName(p.aircraft) ?? t.name,
        body: t.body,
        tail: p.tail,
        at: p.at,
      };
    })
    .sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));

  const listed = new Set(lit.map((p) => p.tail));
  const closing = over ? closingCount(o.dayCounts, `${year}-12-31`) : null;
  return {
    year,
    basis,
    last,
    days,
    types: [...types.values()].filter((t) => t.total > 0),
    start,
    end,
    fleet: basis === "readback" ? null : (close?.fleet ?? o.fleet),
    count: closing ?? lit.length,
    drawn: lit.length,
    months,
    busiest,
    crossed,
    firsts,
    left: [...onStart].filter((t) => !listed.has(t)).length,
    undated,
    relisted: [...relisted]
      .map(([month, planes]) => ({ month, planes }))
      .sort((a, b) => a.month.localeCompare(b.month)),
    gaps: o.start.gaps
      .map((g) => ({ from: dayIndex(year, g.from), to: dayIndex(year, g.to) }))
      .filter((g) => g.from <= last)
      .map((g) => ({
        ...g,
        listed: g.to <= last ? sum(perDay[g.to] as FleetSplit) : 0,
      })),
  };
}

/** The day the copy is written on, and when its writing starts: the window a
 * stored count has to fall in to stand for its day's end. */
export const yearCloseWindow = (year: number, windowSec: number) => {
  const end = deadlineEndMs(`${year}-12-31`);
  return { from: end - windowSec * 1000, end };
};
