/**
 * The listing days of years that are over, as the copies stored at their close
 * hold them (database/year-close.ts). The year page draws its year from that
 * copy for good, while today's list goes on changing under the year's dates: a
 * plane dated in it can join the count after the close, and one that was in it
 * can leave. So whatever counts planes by month or day reads a closed year
 * here, and a plane that missed a close is counted from the next 1 January,
 * the first day it can have joined. One that a copy holds stays on its day
 * there, whatever date a later relisting gives it, so no plane comes twice.
 * Its own stored date is left as it is.
 */
import { type DailyInstalls, isCalendarDay } from "./install-rate";
import type { YearPlane } from "./year-account";

/** A year that is over, whose copy stands for its end (closesYear). */
export interface ClosedYear {
  year: number;
  planes: readonly YearPlane[];
  /** Each plane's day in the copy, by tail. */
  days: ReadonlyMap<string, string | null>;
}

type Dated = Pick<YearPlane, "tail" | "day">;

const endOf = (c: ClosedYear) => `${c.year}-12-31`;

/** The year a plane is dated in, or the last one after it, that closed without
 * the plane; null for a plane no closed year misses. */
export function missedClose(p: Dated, closed: readonly ClosedYear[]): number | null {
  let missed: number | null = null;
  let { day } = p;
  for (const c of closed) {
    if (day === null || day > endOf(c) || c.days.has(p.tail)) continue;
    missed = c.year;
    day = `${c.year + 1}-01-01`;
  }
  return missed;
}

/** The day a plane is counted from: its date in the first copy that holds it,
 * else its own, or 1 January after the last close it missed before that.
 * `closed` is oldest first. */
export function countedDay(p: Dated, closed: readonly ClosedYear[]): string | null {
  const first = closed.findIndex((c) => c.days.has(p.tail));
  const day = closed[first]?.days.get(p.tail) ?? p.day;
  const missed = missedClose({ tail: p.tail, day }, first < 0 ? closed : closed.slice(0, first));
  return missed === null ? day : `${missed + 1}-01-01`;
}

/** When each plane of today's list joined (unix seconds), a closed year's planes
 * by its copy whatever later date a relisting left them: what a replay lights
 * them by, so a year that is over plays as it was told. */
export function joinedAt(
  listed: ReadonlyMap<string, number | null>,
  closed: readonly ClosedYear[]
): Map<string, number | null> {
  return new Map(
    [...listed].map(([tail, at]) => {
      if (at === null) return [tail, at];
      const day = new Date(at * 1000).toISOString().slice(0, 10);
      const joined = countedDay({ tail, day }, closed) ?? day;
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
 * Planes by the day they are counted from: the closed years' from their
 * copies, then those of `planes`, today's list, that came after them.
 */
export function dailyAsClosed(
  planes: readonly YearPlane[],
  closed: readonly ClosedYear[]
): DailyInstalls[] {
  const last = closed.at(-1);
  const since = planes
    .map((p) => ({ ...p, day: countedDay(p, closed) }))
    .filter((p) => !last || (p.day !== null && p.day > endOf(last)));
  const days = new Map<string, number>();
  for (const { day } of [...closed.flatMap((_, i) => planesOfClosed(closed, i)), ...since]) {
    if (isCalendarDay(day)) days.set(day, (days.get(day) ?? 0) + 1);
  }
  return [...days]
    .map(([day, installs]) => ({ day, installs }))
    .sort((a, b) => a.day.localeCompare(b.day));
}
