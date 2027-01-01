/**
 * The day an airline moves many of its flight numbers to other routes.
 *
 * About once a month United's new timetable gives a quarter to half of its
 * numbers to other routes. Our odds for a number come from what it flew before,
 * so for some days they may be about a route it has left. The assignment log
 * shows the day itself: normally about 99 in 100 of a day's flights are on a
 * route their number had in the days before, and on the first day of a new
 * timetable 50 to 80 are. The log holds a day about two days ahead.
 *
 * Measured on the government's on-time files for October 2025 to January 2026
 * and June to October 2026, with the days before a day held as the log would
 * have held them: nine such days, the weakest at 78 to 80%, and no other day
 * under 85%, Thanksgiving, Christmas and New Year included.
 *
 * Alaska moves its numbers alike, 15% to 46% of them about once a month. On its
 * files for 16 November 2025 to 28 October 2026 the same test finds nine of its
 * eleven moves and no other day. The two it misses were at 84 to 87%.
 *
 * Pure: the caller brings the log's legs and the clock.
 */
import { monthDay } from "../components/ui/format";
import { isoDateDaysAgo } from "../database/sql/windows";
import { orList } from "../utils/airport-aliases";
import { airportCityWithCode } from "../utils/airport-places";

/** A day with a smaller share of its legs on routes their numbers had is a move.
 * Between the weakest move, whose share wavers around 80% from build to build,
 * and the lowest other day: nearer to either, one would come and go. */
const MOVED_BELOW = 0.83;
/** The least legs, of numbers known from the days before, a day is judged by. */
const MIN_LEGS = 300;
/** A day is judged against this many days right before it. After one day alone
 * the Friday after Thanksgiving and 5 July read as moves (77% and 79%). */
const HISTORY_DAYS = 3;
/** Each of those days must hold this share of the judged day's legs. With half
 * of them missing, as after a gap in our reads, quiet days read as low as 72%. */
const HISTORY_FULL = 0.75;

export interface LoggedRoute {
  flight_number: string;
  departure_airport: string;
  arrival_airport: string;
  dep_date: string;
}

/** What the log says of moves: the day, and the share it was read from. */
export interface RenumberingRead {
  /** The first local date (YYYY-MM-DD) flown on the new routes; null for none. */
  day: string | null;
  /** The smallest share of a judged day's legs on routes their numbers had; null where no day could be judged. */
  kept: number | null;
  /** Days the log held enough to judge. */
  judged: number;
}

const dayBefore = (date: string, days: number): string =>
  isoDateDaysAgo(days, Date.parse(`${date}T00:00:00Z`) / 1000);

/** Each day the legs hold enough to judge, oldest first, with the share of its
 * legs on routes their numbers had in the days before. */
function judgedDays(legs: Iterable<LoggedRoute>): Array<{ date: string; share: number }> {
  const days = new Map<string, Map<string, Set<string>>>();
  for (const l of legs) {
    let day = days.get(l.dep_date);
    if (!day) {
      day = new Map();
      days.set(l.dep_date, day);
    }
    let routes = day.get(l.flight_number);
    if (!routes) {
      routes = new Set();
      day.set(l.flight_number, routes);
    }
    routes.add(`${l.departure_airport}-${l.arrival_airport}`);
  }
  const size = (day: Map<string, Set<string>> | undefined) =>
    [...(day?.values() ?? [])].reduce((sum, routes) => sum + routes.size, 0);
  const judged: Array<{ date: string; share: number }> = [];
  for (const [date, numbers] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
    const before = Array.from({ length: HISTORY_DAYS }, (_, i) => days.get(dayBefore(date, i + 1)));
    if (before.some((day) => size(day) < HISTORY_FULL * size(numbers))) continue;
    let known = 0;
    let kept = 0;
    for (const [number, routes] of numbers) {
      const had = before.flatMap((day) => [...(day?.get(number) ?? [])]);
      if (had.length === 0) continue;
      known += routes.size;
      kept += [...routes].filter((r) => had.includes(r)).length;
    }
    if (known < MIN_LEGS) continue;
    judged.push({ date, share: kept / known });
  }
  return judged;
}

/** The first day in the log on which many numbers fly routes new to them. */
export function readRenumbering(legs: Iterable<LoggedRoute>): RenumberingRead {
  const judged = judgedDays(legs);
  return {
    day: judged.find((d) => d.share < MOVED_BELOW)?.date ?? null,
    kept: judged.length > 0 ? Math.min(...judged.map((d) => d.share)) : null,
    judged: judged.length,
  };
}

/** Days after a move that a number it gave to another route is still priced on
 * its flights since then. The usual rules never catch up: they go on counting
 * sightings of the old route at the hour of the new one. Replayed over past
 * moves, their squared error was 25% to 37% higher on each day tried, 5 to 28. */
export const NEW_ROUTE_DAYS = 28;
/** Days before a move in which a route flown is one its number had. */
export const BEFORE_MOVE_DAYS = 7;

/**
 * The newest move of the last NEW_ROUTE_DAYS that has begun, from legs that reach
 * BEFORE_MOVE_DAYS further back; null for none. The day after a move can still
 * read as one (12 August 2026, at 81%): days so close are one move, and its
 * first is the day.
 */
export function lastMove(legs: Iterable<LoggedRoute>, nowSec: number): string | null {
  let day: string | null = null;
  let low: string | null = null;
  const today = isoDateDaysAgo(0, nowSec);
  for (const { date, share } of judgedDays(legs)) {
    if (share >= MOVED_BELOW || date > today) continue;
    if (!low || low < dayBefore(date, HISTORY_DAYS)) day = date;
    low = date;
  }
  return day && day >= isoDateDaysAgo(NEW_ROUTE_DAYS, nowSec) ? day : null;
}

/** Days after the day that its numbers are still treated as unsettled. Most
 * have flown again by then, and the log's week can't show the day for longer
 * (HISTORY_DAYS before it). */
const UNSETTLED_DAYS = 4;

/** Whether numbers not flown since the move of `day` are still unsettled. */
export const stillUnsettled = (day: string, nowSec: number): boolean =>
  isoDateDaysAgo(UNSETTLED_DAYS, nowSec) <= day;

/**
 * What we hold of a number that hasn't flown a logged flight since the move:
 * - "planned": a Starlink plane is down to fly it on a route it didn't have before;
 * - "seen": on such a route we hold only planes without Starlink, or a sighting
 *   since put it at airports none of its old routes has;
 * - "unknown": neither, nor anything that shows it kept its route.
 */
export type SinceMove = "planned" | "seen" | "unknown";

/**
 * How far the odds of such a number lean to the average of its band, for a
 * flight two or more days ahead. The log holds the flights a Starlink plane is
 * down for, and few others. So one down for a new route speaks for Starlink,
 * and the odds lean mostly up to the average. No word of the number, or only
 * planes without Starlink there, speaks against, and they only lean down to it.
 *
 * Fitted on the logs of four moves of 2026, rebuilt from the government's
 * files: 178,000 odds for flights in the week after them. The best weights,
 * move by move and band by band: 0.9 to 1 up and 0.1 to 0.5 down for a new
 * route, 0 to 0.1 up and 0.8 to 1 down for silence. Held back from those,
 * because the rebuilt logs are cleaner than ours.
 */
export function leanWeight(since: SinceMove, up: boolean): number {
  if (since === "planned") return up ? 0.8 : 0.2;
  return up ? 0 : 0.7;
}

/**
 * The sentence under a dated page's odds for such a number. `begun`: the day
 * has come where most of the airline's flights leave.
 */
export function renumberedNote(
  { day, since }: { day: string; since: SinceMove },
  flightNumber: string,
  airline: string,
  begun: boolean,
  nowSec: number
): string {
  const moves = begun ? "moved" : "is moving";
  const ours =
    since === "unknown"
      ? `we don't know yet whether ${flightNumber} is one of them`
      : `${flightNumber} looks like one of them`;
  return `${airline} ${moves} many flight numbers to other routes on ${monthDay(day, nowSec)}, and ${ours}. These odds may be for its old route.`;
}

/**
 * The sentence under the odds of a number on its new route, while they rest on
 * fewer flights there than odds of its own take. `flights` counts all the odds
 * weigh: those that have left since the move, and the `planned` ones to come.
 * `uncounted`: there are more of them than that, so the sentence gives no number.
 * `legs`: the routes they are on, or none where that is every one the number has
 * flown since. The page may not list them yet.
 */
export function newRouteNote(
  day: string,
  flights: number,
  planned: number,
  legs: ReadonlyArray<{ origin: string; destination: string }>,
  flightNumber: string,
  airline: string,
  nowSec: number,
  uncounted = false
): string {
  const known = uncounted ? "flights" : flights === 1 ? "one flight" : `${flights} flights`;
  const toCome =
    planned === 0
      ? ""
      : planned === flights
        ? ", still to come"
        : uncounted
          ? ""
          : `, ${planned} of them still to come`;
  const on =
    legs.length > 0 ? ` ${orList(legs.map((l) => `from ${l.origin} to ${l.destination}`))}` : "";
  return `${airline} moved many flight numbers to other routes on ${monthDay(day, nowSec)}, and ${flightNumber} looks like one of them. These odds rest on the ${known}${on} we know of since then${toCome}.`;
}

/**
 * The line above a plan that lists flights we know only from before the move.
 * It stands there in place of what else is said of a day whose schedule isn't
 * in, so it says what to do too. The airline announces no such day: the line
 * says who saw it.
 */
export function movedPlanNote(
  { shortName, verifySite }: { shortName: string; verifySite: string },
  day: string,
  begun: boolean,
  nowSec: number
): string {
  const changes = begun ? "changed" : "is changing";
  return `Our records show that ${shortName} ${changes} the routes of many flight numbers on ${monthDay(day, nowSec)}, so some flights here may not fly the route shown. Check yours on ${verifySite} before you book.`;
}

/** Days from a move on that a page names the number now on a route another left. */
export const NEW_NUMBER_DAYS = 14;
/** It leaves this close to the old one's usual time, by the clock there. */
const SAME_TIME_MIN = 15;
/** And nobody else this close to either could be meant. */
const RIVAL_MIN = 3 * 60;

const minutesApart = (a: number, b: number): number => {
  const d = Math.abs(a - b) % 1440;
  return Math.min(d, 1440 - d);
};

/** A number's departures on a route by local date, in minutes past midnight there. */
export type RouteTimes = ReadonlyMap<string, number>;

/**
 * The number that leaves on `date` at about the time the old one did before a
 * move, for a route the old one has left: the only number new to the route in
 * RIVAL_MIN of it, with no other gone from there that could have become it.
 * `before` are the old number's departures in the week before the move, `fresh`
 * those since of each number new to the route, and `gone` those before of every
 * other number not heard of there since. Null for none, or more than one.
 *
 * The airline says nowhere which number became which, so this was weighed on
 * the government's files over 13 moves of United, with only the flights our log
 * would have held. Of flights that kept their number, asked as if they hadn't,
 * 997 in 1,000 got their own. Chance fills a slot too: by a harsh count of that,
 * from numbers whose own flight went to another hour, 96 in 100 are right, and
 * as many on 11 earlier moves that had no part in choosing these limits. With
 * half an hour for both it was 84. Alaska's moves did worse, so it isn't asked
 * there.
 */
export function newNumberAt(
  date: string,
  before: RouteTimes,
  fresh: ReadonlyMap<string, RouteTimes>,
  gone: Iterable<RouteTimes>
): string | null {
  // One day's flight may have been an odd one; two or more give a usual time.
  if (before.size < 2) return null;
  const usual = middle(before);
  const near = [...fresh].filter(([, times]) =>
    [...times.values()].some((t) => minutesApart(t, usual) <= RIVAL_MIN)
  );
  if (near.length !== 1) return null;
  const [[number, times]] = near;
  const leaves = times.get(date);
  if (leaves === undefined || minutesApart(leaves, usual) > SAME_TIME_MIN) return null;
  for (const other of gone) if (minutesApart(middle(other), leaves) <= RIVAL_MIN) return null;
  return number;
}

const middle = (times: RouteTimes): number =>
  [...times.values()].sort((a, b) => a - b)[Math.floor(times.size / 2)];

/** What follows that number's link on the old one's page: what we see it fly,
 * and never what the airline did with a booking. */
export function newNumberNote(
  { origin, destination, day }: { origin: string; destination: string; day: string },
  flightNumber: string,
  date: string,
  nowSec: number
): string {
  const from = airportCityWithCode(origin);
  const to = airportCityWithCode(destination);
  return `leaves ${from} for ${to} on ${monthDay(date, nowSec)}, at about the time ${flightNumber} did before ${monthDay(day, nowSec)}.`;
}
