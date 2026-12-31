/**
 * The newly-equipped log's rows as day counts, for the "since your last visit"
 * line on the homepage and /fleet (components/since-visit.tsx).
 *
 * The line's number has to be one a reader can count on /newly-equipped, so
 * these are the page's own rows: getRecentInstalls' filter, its row limit and,
 * on the hub, its per-airline cap. A day the page shows only part of (the
 * limit or a cap cut through it) can't be counted exactly, so the counts start
 * at `from`, the day after the newest such day, and a visit before `from` gets
 * no line at all.
 */
import { isRealIsoDate } from "../utils/airport-tz";

/** One airline's install-log rows on one found day (substr(DateFound, 1, 10)). */
export interface InstallDayCount {
  airline: string;
  day: string;
  n: number;
}

export interface InstallDays {
  /** The server's UTC day: the day a browser files its visit under. */
  today: string;
  /** The oldest day counted whole; every day from it to today is. */
  from: string;
  /** Newest first; a day with no rows is absent (its count is 0). */
  days: Array<[string, number]>;
}

/** How far back a returning visit is still counted. */
export const SINCE_VISIT_WINDOW_DAYS = 60;

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/**
 * The days /newly-equipped shows whole, with their counts. `limit` and
 * `perAirlineCap` are the page's own (getRecentInstalls). Keys that name no
 * real day ("unknown") sort first in the page's DateFound DESC and take rows
 * there, so they take them here too; they, and days after today, are never
 * counted. Null when not even today is whole.
 */
export function installDaysOnPage(
  rows: readonly InstallDayCount[],
  opts: { limit: number; perAirlineCap?: number; today: string; windowDays?: number }
): InstallDays | null {
  const { limit, today } = opts;
  const cap =
    opts.perAirlineCap && opts.perAirlineCap > 0 ? opts.perAirlineCap : Number.POSITIVE_INFINITY;
  const desc = (a: { day: string }, b: { day: string }) =>
    a.day < b.day ? 1 : a.day > b.day ? -1 : 0;

  const total = new Map<string, number>();
  const capped = new Map<string, number>();
  const byAirline = new Map<string, InstallDayCount[]>();
  for (const r of rows) {
    if (r.n <= 0) continue;
    total.set(r.day, (total.get(r.day) ?? 0) + r.n);
    byAirline.set(r.airline, [...(byAirline.get(r.airline) ?? []), r]);
  }
  for (const list of byAirline.values()) {
    let kept = 0;
    for (const r of [...list].sort(desc)) {
      const take = Math.max(0, Math.min(r.n, cap - kept));
      kept += take;
      capped.set(r.day, (capped.get(r.day) ?? 0) + take);
    }
  }

  let left = limit;
  let cut: string | null = null;
  const days: Array<[string, number]> = [];
  for (const day of [...total.keys()].sort().reverse()) {
    const shown = Math.min(capped.get(day) ?? 0, left);
    left -= shown;
    if (shown < (total.get(day) ?? 0)) {
      cut = day;
      break;
    }
    if (isRealIsoDate(day) && day <= today) days.push([day, shown]);
  }

  const windowStart = addDays(today, 1 - (opts.windowDays ?? SINCE_VISIT_WINDOW_DAYS));
  const afterCut = cut && isRealIsoDate(cut) ? addDays(cut, 1) : null;
  // A cut on a key that is no day, or after today, leaves nothing whole.
  if (cut && (!afterCut || cut >= today)) return null;
  const from = afterCut && afterCut > windowStart ? afterCut : windowStart;
  return { today, from, days: days.filter(([d]) => d >= from) };
}

/** "2026-12-15:3 2026-12-14:1": the data attribute's spelling. */
export const daysAttr = (days: InstallDays["days"]) => days.map(([d, n]) => `${d}:${n}`).join(" ");
