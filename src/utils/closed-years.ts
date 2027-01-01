/**
 * The listing days of years that are over, as the copies stored at their close
 * hold them (database/year-close.ts). The year page draws its year from that
 * copy for good, while today's list goes on changing under the year's dates: a
 * plane dated in it can join the count after the close, and one that was in it
 * can leave. So whatever counts planes by month or day reads a closed year
 * here, and a plane that missed a close is counted from the next 1 January,
 * the first day it can have joined. Its own stored date is left as it is.
 */
import { type DailyInstalls, isCalendarDay } from "./install-rate";
import type { YearPlane } from "./year-account";

/** A year that is over, whose copy stands for its end (closesYear). */
export interface ClosedYear {
  year: number;
  planes: readonly YearPlane[];
  tails: ReadonlySet<string>;
}

type Dated = Pick<YearPlane, "tail" | "day">;

const endOf = (c: ClosedYear) => `${c.year}-12-31`;

/** The year a plane is dated in, or the last one after it, that closed without
 * the plane; null for a plane no closed year misses. */
export function missedClose(p: Dated, closed: readonly ClosedYear[]): number | null {
  let missed: number | null = null;
  let { day } = p;
  for (const c of closed) {
    if (day === null || day > endOf(c) || c.tails.has(p.tail)) continue;
    missed = c.year;
    day = `${c.year + 1}-01-01`;
  }
  return missed;
}

/** The day a plane is counted from: its own date, or 1 January after the close
 * it missed. `closed` is oldest first. */
export function countedDay(p: Dated, closed: readonly ClosedYear[]): string | null {
  const missed = missedClose(p, closed);
  return missed === null ? p.day : `${missed + 1}-01-01`;
}

/** When each plane of today's list joined (unix seconds), a closed year's planes
 * by its copy whatever later date a relisting left them: what a replay lights
 * them by, so a year that is over plays as it was told. */
export function joinedAt(
  listed: ReadonlyMap<string, number | null>,
  closed: readonly ClosedYear[]
): Map<string, number | null> {
  const told = new Map<string, string>();
  for (const c of closed) {
    for (const p of c.planes) if (p.day !== null && !told.has(p.tail)) told.set(p.tail, p.day);
  }
  return new Map(
    [...listed].map(([tail, at]) => {
      if (at === null) return [tail, at];
      const day = new Date(at * 1000).toISOString().slice(0, 10);
      const joined = told.get(tail) ?? countedDay({ tail, day }, closed) ?? day;
      return [tail, joined === day ? at : Date.parse(`${joined}T00:00:00Z`) / 1000];
    })
  );
}

/** The planes that came in the closed year at `i`, each on the day it is
 * counted from. The first copy also holds every plane from before its year. */
export function planesOfClosed(closed: readonly ClosedYear[], i: number): YearPlane[] {
  const before = closed.slice(0, i);
  const last = before.at(-1);
  return (closed[i]?.planes ?? [])
    .map((p) => ({ ...p, day: countedDay(p, before) }))
    .filter((p) => !last || (p.day !== null && p.day > endOf(last)));
}

/**
 * `daily`, today's list by listing day, with the closed years' days as their
 * copies hold them. `planes` is today's list, plane by plane.
 */
export function dailyAsClosed(
  daily: readonly DailyInstalls[],
  planes: readonly YearPlane[],
  closed: readonly ClosedYear[]
): DailyInstalls[] {
  const last = closed.at(-1);
  if (!last) return [...daily];
  const end = endOf(last);
  const days = new Map(daily.filter((d) => d.day > end).map((d) => [d.day, d.installs]));
  const late = planes.filter((p) => missedClose(p, closed) === last.year);
  for (const p of [...closed.flatMap((_, i) => planesOfClosed(closed, i)), ...late]) {
    const day = countedDay(p, closed);
    if (isCalendarDay(day)) days.set(day, (days.get(day) ?? 0) + 1);
  }
  return [...days]
    .map(([day, installs]) => ({ day, installs }))
    .sort((a, b) => a.day.localeCompare(b.day));
}
