/**
 * Which of Qatar's flight-status pages an hourly read asks for.
 *
 * A page is one route direction on one date. How soon it is read again follows
 * the time left to its next departure, because that is when people look a
 * flight up and when a change of aircraft matters:
 *   - a flight still to leave: after a third of the time left, between 2 and
 *     12 hours (12 h old at most when it leaves in two days, 4 h at half a
 *     day, 2 h in the last six hours);
 *   - every flight left: once more, two hours after the last one, for what
 *     really flew; again only while Qatar shows one as not yet departed;
 *   - no flight that day: every 12 hours, in case one is added;
 *   - asked in vain: an hour later, then two, four and so on up to its own
 *     pace, and no page of its direction as a read's first. Pages that fail
 *     every time are the most overdue: a few would head every read and end it
 *     there.
 * A direction that has given nothing for three hours is asked for one page at a
 * time, each after a third of the time it has been failing, twelve hours at
 * most: two questions a day in the end, where one that answers takes about 23.
 * So the more of the site fails, the less it is asked, and the directions that
 * answer are read as ever.
 * A flight that has gone from its page still sets the pace: if Qatar's site
 * answered empty by mistake, the page is put right as soon as another.
 * Reading every page of today and tomorrow each hour, as this did until
 * December 2026, asked 9,216 times a day, for about eight changes a day
 * between a type with Starlink and one without.
 *
 * Everything here comes from the database. A visitor's lookup never puts a
 * page on the list: most requests are robots', and Qatar would get their load.
 */

import type { Database } from "bun:sqlite";
import { addDaysISO, isFinalQatarStatus } from "../api/qatar-verdict";
import { type QatarPageLeg, getQatarFetchCoverage, getQatarPageLegs } from "../database/database";
import { airportLocalDate } from "../utils/airport-tz";

const HOUR_SEC = 3600;
/** The most one read asks for, so the most a day can hold is 24 times this:
 * half of what it was. An ordinary day stays well under it; it spreads the
 * pages that come due together (a new date, the hours after an outage). */
export const MAX_CALLS_PER_READ = 192;
const LEAD_SHARE = 1 / 3;
const MIN_INTERVAL_SEC = 2 * HOUR_SEC;
const MAX_INTERVAL_SEC = 12 * HOUR_SEC;
const AFTER_DEPARTURE_SEC = 2 * HOUR_SEC;
const NOT_DEPARTED_INTERVAL_SEC = 6 * HOUR_SEC;
const GIVE_UP_AFTER_SEC = 24 * HOUR_SEC;
/** Of the time a direction has been failing, how long it is left alone. */
const REST_SHARE = 1 / 3;
// Reads start on the hour, and a page's place in one moves by minutes: without
// this a page due every two hours would be a minute short, and wait for three.
const SLACK_SEC = HOUR_SEC / 4;
// Qatar publishes through UTC today +6. Asked before, the page is half empty.
const FIRST_DAY = -1;
const LAST_DAY = 6;

export interface QatarPage {
  origin: string;
  destination: string;
  date: string;
}

export const qatarPageKey = (p: QatarPage) => `${p.origin}-${p.destination}-${p.date}`;
/** "DOH-JFK" of "DOH-JFK-2026-12-01". */
export const directionOfPage = (key: string) => key.slice(0, -"-YYYY-MM-DD".length);

interface Due {
  /** Epoch seconds. */
  at: number;
  /** How often such a page is read: lateness counts in these. */
  every: number;
}

/** How often a page has been asked in vain since it was last read, and when. */
export interface QatarMiss {
  /** Epoch seconds. */
  at: number;
  times: number;
}
/** By page key. */
export type QatarMisses = Readonly<Record<string, QatarMiss>>;

/** When a page is to be read next, or null when there is nothing more to
 * learn from it. */
export function qatarPageDue(
  page: QatarPage,
  fetchedAt: number | null,
  legs: readonly QatarPageLeg[],
  nowSec: number
): Due | null {
  if (fetchedAt === null || legs.length === 0) {
    // Qatar files a page under the origin's own date.
    const originToday = airportLocalDate(page.origin, nowSec);
    if (originToday !== null && originToday > page.date) return null;
    if (fetchedAt === null) return { at: 0, every: MAX_INTERVAL_SEC };
    return { at: fetchedAt + MAX_INTERVAL_SEC, every: MAX_INTERVAL_SEC };
  }
  const departures = legs.map((l) => l.departure_time);
  const next = Math.min(...departures.filter((t) => t > nowSec));
  if (Number.isFinite(next)) {
    const every = Math.min(
      MAX_INTERVAL_SEC,
      Math.max(MIN_INTERVAL_SEC, (next - nowSec) * LEAD_SHARE)
    );
    return { at: fetchedAt + every, every };
  }
  const last = Math.max(...departures);
  const every = NOT_DEPARTED_INTERVAL_SEC;
  if (fetchedAt < last + AFTER_DEPARTURE_SEC) return { at: last + AFTER_DEPARTURE_SEC, every };
  if (nowSec >= last + GIVE_UP_AFTER_SEC) return null;
  if (legs.every((l) => isFinalQatarStatus(l.flight_status))) return null;
  return { at: fetchedAt + every, every };
}

/** "DOH-JFK-2026-12-01", as qatarPageKey writes it, to the legs seen there. */
export function legsByPage(db: Database, dates: readonly string[]): Map<string, QatarPageLeg[]> {
  const legsOf = new Map<string, QatarPageLeg[]>();
  for (const leg of getQatarPageLegs(db, dates)) {
    const key = qatarPageKey({
      origin: leg.fetch_origin,
      destination: leg.fetch_destination,
      date: leg.fetch_date,
    });
    const legs = legsOf.get(key);
    if (legs) legs.push(leg);
    else legsOf.set(key, [leg]);
  }
  return legsOf;
}

interface DuePage {
  page: QatarPage;
  failing: boolean;
  /** Epoch seconds; 0 for a page that didn't fail when last asked. */
  missedAt: number;
  soon: number;
  late: number;
}

const byUrgency = (a: DuePage, b: DuePage) => b.soon - a.soon || b.late - a.late;
/** Not the page that just failed: it may be alone in that, and the direction
 * would then never be found well. */
const longestSinceMissed = (a: DuePage, b: DuePage) => a.missedAt - b.missedAt || byUrgency(a, b);

const latestByDirection = (pages: Iterable<[page: string, at: number]>) => {
  const latest = new Map<string, number>();
  for (const [page, at] of pages) {
    const direction = directionOfPage(page);
    latest.set(direction, Math.max(at, latest.get(direction) ?? 0));
  }
  return latest;
};

/** The directions that have been failing for a while, and when each is to be
 * asked again: epoch seconds. One with no answer on record has for long. */
function restingDirections(
  misses: QatarMisses,
  coverage: ReadonlyMap<string, number>
): Map<string, number> {
  const readAt = latestByDirection(coverage);
  const missedAt = latestByDirection(Object.entries(misses).map(([page, { at }]) => [page, at]));
  const until = new Map<string, number>();
  for (const [direction, at] of missedAt) {
    const rest = (at - (readAt.get(direction) ?? 0)) * REST_SHARE;
    // Less than the hour between two reads is no rest.
    if (rest >= HOUR_SEC) until.set(direction, at + Math.min(MAX_INTERVAL_SEC, rest));
  }
  return until;
}

/** The pages due now, the most overdue first and the coming day and a half's
 * ahead of the rest; and how many there were before MAX_CALLS_PER_READ. */
export function planQatarRead(
  db: Database,
  routes: ReadonlyArray<readonly [string, string]>,
  nowSec: number,
  misses: QatarMisses = {}
): { pages: QatarPage[]; due: number } {
  const today = new Date(nowSec * 1000).toISOString().slice(0, 10);
  const dates: string[] = [];
  for (let d = FIRST_DAY; d <= LAST_DAY; d++) dates.push(addDaysISO(today, d));

  const pairs = routes.map(([origin, destination]) => ({ origin, destination }));
  const coverage = getQatarFetchCoverage(db, pairs, dates);
  const legsOf = legsByPage(db, dates);
  const failing = new Set(Object.keys(misses).map(directionOfPage));
  const resting = restingDirections(misses, coverage);

  const due: DuePage[] = [];
  /** Of each direction whose rest is over, the page that finds out how it is. */
  const probes = new Map<string, DuePage>();
  for (const date of dates) {
    for (const { origin, destination } of pairs) {
      const page = { origin, destination, date };
      const key = qatarPageKey(page);
      const next = qatarPageDue(page, coverage.get(key) ?? null, legsOf.get(key) ?? [], nowSec);
      if (!next) continue;
      const miss = misses[key];
      const again = miss ? miss.at + Math.min(next.every, HOUR_SEC * 2 ** (miss.times - 1)) : 0;
      const direction = directionOfPage(key);
      const restsUntil = resting.get(direction) ?? 0;
      if (Math.max(next.at, again, restsUntil) - SLACK_SEC > nowSec) continue;
      const entry: DuePage = {
        page,
        failing: failing.has(direction),
        missedAt: miss?.at ?? 0,
        soon: Number(next.every < MAX_INTERVAL_SEC),
        late: (nowSec - next.at) / next.every,
      };
      if (!restsUntil) {
        due.push(entry);
        continue;
      }
      const probe = probes.get(direction);
      if (!probe || longestSinceMissed(entry, probe) < 0) probes.set(direction, entry);
    }
  }
  due.push(...probes.values());
  // A new date brings 128 pages at once, for flights a week away: they go
  // behind the flights of the next day and a half, ahead of the rest.
  due.sort(byUrgency);
  // Where the last read went unanswered, this one stands or falls by its first.
  const first = due.findIndex((d) => !d.failing);
  if (first > 0) due.unshift(...due.splice(first, 1));
  return { pages: due.slice(0, MAX_CALLS_PER_READ).map((d) => d.page), due: due.length };
}
