/**
 * Departures a flight number is expected to make before the one the undated
 * page opens with, for which we hold no answer.
 *
 * Our rows are tilted toward a number's Starlink days: the schedule holds the
 * planes we follow, and any other plane only once someone looked the date up.
 * So "the soonest departure we hold" is often tomorrow's Starlink plane while
 * today's flight, on a plane we do not follow, is still at the gate. Nothing
 * stored names that flight. What is stored is the clock time the number keeps
 * on the days we do hold it, and a number that leaves an airport at 9:55 one
 * day mostly leaves it at 9:55 the day before. That is the whole inference:
 * no lookup is made, it errs toward naming a day the number does not fly, and
 * the page says it is going by other days.
 *
 * One number can fly unrelated routes on different days (ROC to ORD on
 * weekdays, EWR to ATL on Saturday). So airports are read onto another day
 * only by route: the airports a number has left on one same day are one
 * route, a day we know anything of expects that route alone, and a day we
 * know nothing of expects the route of the same weekday a week back, else of
 * the nearest known day.
 */
import type { LegQuery } from "../api/check-flight-core";
import type { AssignedDeparture, UnheldDeparture } from "../components/check-flight/types";
import { zonedMinutes } from "../components/ui/format";
import type { ScopedReader } from "../database/reader";
import { toIata } from "../utils/airport-code";
import { airportTimezone, localDateISO, zonedWallTimeSec } from "../utils/airport-tz";

/**
 * How long past its expected time a departure still counts as to come. A
 * late flight is exactly when someone at the gate opens the page, and the
 * time is another day's, good to a few minutes at best.
 */
const UNHELD_GRACE_SEC = 3600;

/** How far from a day a departure's clock time is still read onto it: a week
 * reaches the same weekday, which is as far as the assignment log keeps. */
const REFERENCE_MAX_DAYS = 7;

const DAY_MS = 86_400_000;

export interface DepartureTime {
  origin: string;
  destination: string;
  /** Scheduled departure (unix seconds). */
  departure: number;
}

const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / DAY_MS;
const isoDay = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);

/** "EWR|2026-12-04" for each departure: a number leaves an airport once a
 * day, so the airport and its local date name the departure whatever the
 * destination was called that day. */
function originDays(rows: readonly DepartureTime[]): Set<string> {
  const days = new Set<string>();
  for (const r of rows) {
    const origin = toIata(r.origin);
    const zone = airportTimezone(origin);
    if (zone) days.add(`${origin}|${localDateISO(r.departure, zone)}`);
  }
  return days;
}

/** The local day (at its own airport) of each departure, with the airports
 * the number left on it. */
function airportsByDay(rows: readonly DepartureTime[]): Map<number, Set<string>> {
  const days = new Map<number, Set<string>>();
  for (const r of rows) {
    const origin = toIata(r.origin);
    const zone = airportTimezone(origin);
    if (!zone) continue;
    const day = dayNumber(localDateISO(r.departure, zone));
    days.set(day, (days.get(day) ?? new Set()).add(origin));
  }
  return days;
}

/** Airports the number has left on one same day are one route; a chain of
 * such days (A with B, B with C) is still one. Returns each airport's route. */
function routesOf(days: Map<number, Set<string>>): (airport: string) => string {
  const parent = new Map<string, string>();
  const route = (a: string): string => {
    const p = parent.get(a);
    if (p === undefined || p === a) return a;
    const top = route(p);
    parent.set(a, top);
    return top;
  };
  for (const airports of days.values()) {
    const [first, ...rest] = airports;
    for (const a of rest) parent.set(route(a), route(first));
  }
  return route;
}

/**
 * `known`: every scheduled time we hold under the number, on any day, the
 * freshest source first: the first time given for an airport's day stands.
 * `held`: those of them we can open the page with an answer for.
 * `named`: those a lookup logged a plane for that we cannot.
 * `asked`: the leg the page was asked about, when it was.
 * An airport's day with nothing held, from now to the lead departure's, is
 * expected when the airport is on that day's route (see the file's header),
 * at the clock time of its nearest known day, and is returned when that time
 * is not yet an hour past and falls before the lead. Soonest first.
 */
export function unheldDeparturesBefore(q: {
  now: number;
  leadDeparture: number;
  known: readonly DepartureTime[];
  held: readonly DepartureTime[];
  named?: readonly DepartureTime[];
  asked?: (d: DepartureTime) => boolean;
}): UnheldDeparture[] {
  const heldDays = originDays(q.held);
  const namedDays = originDays(q.named ?? []);
  const flown = airportsByDay(q.known);
  const route = routesOf(flown);
  const routesOn = (day: number) => new Set([...(flown.get(day) ?? [])].map(route));
  /** The routes a day is expected to fly: its own where we know any of it,
   * else last week's same weekday, else the nearest known day's (a tie goes
   * to the later day, the schedule still to fly). */
  const expectedRoutes = (day: number): Set<string> => {
    for (const d of [day, day - REFERENCE_MAX_DAYS]) if (flown.has(d)) return routesOn(d);
    let nearest: number | null = null;
    for (const d of flown.keys()) {
      const gap = Math.abs(d - day);
      if (gap > REFERENCE_MAX_DAYS) continue;
      const best = nearest === null ? Number.POSITIVE_INFINITY : Math.abs(nearest - day);
      if (gap < best || (gap === best && nearest !== null && d > nearest)) nearest = d;
    }
    return nearest === null ? new Set() : routesOn(nearest);
  };

  const origins = new Map<
    string,
    { zone: string; days: Map<number, { departure: number; destination: string }> }
  >();
  for (const k of q.known) {
    if (q.asked && !q.asked(k)) continue;
    const origin = toIata(k.origin);
    const destination = toIata(k.destination);
    const zone = airportTimezone(origin);
    if (!zone || origin === destination) continue;
    const at = origins.get(origin) ?? { zone, days: new Map() };
    const day = dayNumber(localDateISO(k.departure, zone));
    if (!at.days.has(day)) at.days.set(day, { departure: k.departure, destination });
    origins.set(origin, at);
  }

  const out: UnheldDeparture[] = [];
  for (const [origin, { zone, days }] of origins) {
    const first = dayNumber(localDateISO(q.now - UNHELD_GRACE_SEC, zone));
    const last = dayNumber(localDateISO(q.leadDeparture, zone));
    for (let day = first; day <= last; day++) {
      const date = isoDay(day);
      if (heldDays.has(`${origin}|${date}`)) continue;
      if (!expectedRoutes(day).has(route(origin))) continue;
      let ref: { day: number; departure: number; destination: string } | null = null;
      for (const [knownDay, known] of days) {
        const gap = Math.abs(knownDay - day);
        if (gap > REFERENCE_MAX_DAYS) continue;
        const best = ref === null ? Number.POSITIVE_INFINITY : Math.abs(ref.day - day);
        // The schedule still to fly is newer word than a day already flown.
        if (gap < best || (gap === best && ref !== null && knownDay > ref.day)) {
          ref = { day: knownDay, ...known };
        }
      }
      if (!ref) continue;
      const scheduled = ref.day === day;
      const expected = scheduled
        ? ref.departure
        : zonedWallTimeSec(date, zonedMinutes(ref.departure, zone), zone);
      if (expected + UNHELD_GRACE_SEC <= q.now || expected >= q.leadDeparture) continue;
      out.push({
        origin,
        destination: ref.destination,
        expected,
        zone,
        date,
        scheduled,
        named: scheduled && namedDays.has(`${origin}|${date}`),
      });
    }
  }
  return out.sort((a, b) => a.expected - b.expected);
}

/** The most the page lists: a number's legs over the two days a lead can be ahead. */
const UNHELD_MAX = 4;

/**
 * unheldDeparturesBefore over our own tables, for the departure the undated
 * page opens with. Known times come from the schedule ahead and a week of the
 * assignment log. Held are the schedule's slots, a listed tail a lookup named
 * after our last read of its schedule (the dated page answers from it), and a
 * followed plane's departure whose scheduled time has just passed with the
 * flight still on its schedule: the plane was ours until it left. A plane
 * taken off the flight before it left holds nothing, and the hour of grace
 * is that flight's. A lookup's stored no needs no place here: the soonest of
 * them is the lead or comes after it, and the lead bounds what is returned.
 */
export function unheldBeforeLead(
  reader: ScopedReader,
  variants: readonly string[],
  lead: AssignedDeparture,
  leg: LegQuery | undefined,
  now: number
): UnheldDeparture[] {
  const since = now - UNHELD_GRACE_SEC;
  // Every day we hold, past the lead too, says which airports go together.
  const until = now + REFERENCE_MAX_DAYS * 86400;
  const iso = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
  const slots: DepartureTime[] = reader
    .getDepartureSlots({ from: since, to: until, partners: true, flightNumbers: variants })
    .flatMap((s) =>
      s.arrival_airport
        ? [
            {
              origin: s.departure_airport,
              destination: s.arrival_airport,
              departure: s.departure_time,
            },
          ]
        : []
    );
  // A local date is at most a day either side of the UTC one.
  const logged = reader.getLoggedDepartureTimes(
    variants,
    iso(now - (REFERENCE_MAX_DAYS + 1) * 86400),
    iso(until + 86400)
  );
  const fromLog = (l: (typeof logged)[number]): DepartureTime => ({
    origin: l.departure_airport,
    destination: l.arrival_airport,
    departure: l.departure_time,
  });
  const sighted: DepartureTime[] = reader
    .getListedSightings(variants, since, lead.departure)
    .flatMap((r) =>
      r.arrival_airport
        ? [
            {
              origin: r.departure_airport,
              destination: r.arrival_airport,
              departure: r.departure_time,
            },
          ]
        : []
    );
  const standing = logged.filter((l) => !l.withdrawn);
  const justLeft = standing
    .filter((l) => l.starlink && !l.droppedBeforeDeparture && l.departure_time <= now)
    .map(fromLog);
  const asked = (d: DepartureTime) =>
    !leg ||
    ((!leg.origin || toIata(d.origin) === leg.origin) &&
      (!leg.destination || toIata(d.destination) === leg.destination));
  return unheldDeparturesBefore({
    now,
    leadDeparture: lead.departure,
    known: [...slots, ...logged.map(fromLog)],
    asked,
    held: [...slots, ...sighted, ...justLeft],
    named: standing.filter((l) => !l.starlink).map(fromLog),
  }).slice(0, UNHELD_MAX);
}
