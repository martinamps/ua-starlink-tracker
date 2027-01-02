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
 * weekdays, EWR to ATL on Saturday), and the airline moves numbers to other
 * routes at a schedule change (DEN to PHL through November 30, ORD to FLL
 * from December 1). So airports are read onto another day only by route: the
 * airports a number has left on one same day are one route, and a day we know
 * anything of expects that route alone. A day we know nothing of expects a
 * route only when the nearest known day before it and the nearest after it
 * both flew it. Where they differ, the day is returned with no airports: we
 * cannot tell a new schedule from an odd weekday, and no route is better
 * than a wrong one. The same holds where the same weekday of an earlier week
 * flew another route in a schedule that has not changed since. An airport
 * its own route has since flown two days without may have been dropped from
 * it, or may be a leg on a plane we do not follow (the first leg of a through
 * flight whose second we hold): its day is named with no route, and a day
 * whose route is named needs no such row.
 *
 * The rule was chosen by replay over the December 1, 2026 change: on 12,365
 * days we held, each hidden in turn, last week's weekday taken first named a
 * wrong airport on 23%; this rule on 2%, and no route on 14%.
 *
 * A departure listed as cancelled is one of them, and not one we know nothing
 * of: it is returned as cancelled, from the same rows the dated page reads,
 * so the two pages say the same of it.
 */
import type { AirlineConfig } from "../airlines/registry";
import { type LegQuery, cancelledLegsOn } from "../api/check-flight-core";
import type { AssignedDeparture, UnheldDeparture } from "../components/check-flight/types";
import { zonedMinutes } from "../components/ui/format";
import type { ScopedReader } from "../database/reader";
import { DEPARTURE_WINDOW_SEC } from "../database/sql/windows";
import { offLegOn } from "../scripts/starlink-predictor";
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

/** How far back the same weekday is looked for: four of them. */
const WEEKDAY_REACH_DAYS = 28;

/** Days its route has flown without an airport before the airport is no
 * longer named for it. One day is often the leg on a plane we do not follow;
 * so, day after day, is the first leg of a through flight whose second leg
 * flies a plane we do, which is why the day is still listed. */
const DROPPED_AFTER_DAYS = 2;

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

/** A departure listed as cancelled; not `confirmed` where one plane's schedule
 * alone has it so. */
export interface CancelledDeparture extends DepartureTime {
  confirmed: boolean;
}

/** An airport the number left on a local date (at that airport). */
export interface DepartureDay {
  origin: string;
  /** YYYY-MM-DD. */
  date: string;
}

/** The local day (at its own airport) of each departure, with the airports
 * the number left on it. */
function airportsByDay(
  rows: readonly DepartureTime[],
  earlier: readonly DepartureDay[]
): Map<number, Set<string>> {
  const days = new Map<number, Set<string>>();
  const left = (origin: string, date: (zone: string) => string) => {
    const zone = airportTimezone(origin);
    if (!zone) return;
    const day = dayNumber(date(zone));
    if (Number.isNaN(day)) return;
    days.set(day, (days.get(day) ?? new Set()).add(origin));
  };
  for (const r of rows) left(toIata(r.origin), (zone) => localDateISO(r.departure, zone));
  for (const e of earlier) left(toIata(e.origin), () => e.date);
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
 * `cancelled`: those listed as cancelled, whose own times stand over `known`.
 * `asked`: the leg the page was asked about, when it was.
 * `earlier`: the airports the number left on days before `known` reaches:
 * they say which route a day flew, and no time is read from them.
 * `off`: whether the number is off that leg on a date. No time is read from it
 * then, so a route it has left is not expected beside the one it flies now.
 * An airport's day with nothing held, from now to the lead departure's, is
 * expected when the airport is on that day's route (see the file's header),
 * at the clock time of its nearest known day, and is returned when that time
 * is not yet an hour past and falls before the lead. A day whose route the
 * known days do not agree on is returned once, with no airports, at the
 * soonest such time. Soonest first.
 */
export function unheldDeparturesBefore(q: {
  now: number;
  leadDeparture: number;
  known: readonly DepartureTime[];
  held: readonly DepartureTime[];
  named?: readonly DepartureTime[];
  cancelled?: readonly CancelledDeparture[];
  asked?: (d: DepartureTime) => boolean;
  earlier?: readonly DepartureDay[];
  off?: (leg: { origin: string; destination: string }, date: string) => boolean;
}): UnheldDeparture[] {
  const heldDays = originDays(q.held);
  const heldDates = new Set([...heldDays].map((k) => k.slice(k.indexOf("|") + 1)));
  const namedDays = originDays(q.named ?? []);
  const known = [...(q.cancelled ?? []), ...q.known];
  const cancelledDays = new Map(
    (q.cancelled ?? []).flatMap((c) => [...originDays([c])].map((day) => [day, c.confirmed]))
  );
  const flown = airportsByDay(known, q.earlier ?? []);
  const route = routesOf(flown);
  const routesOn = (day: number) => new Set([...(flown.get(day) ?? [])].map(route));
  const shared = (a: Set<string>, b: Set<string>) => new Set([...a].filter((r) => b.has(r)));
  const nearestKnown = (day: number, step: 1 | -1): number | null => {
    for (let gap = 1; gap <= REFERENCE_MAX_DAYS; gap++) {
      if (flown.has(day + step * gap)) return day + step * gap;
    }
    return null;
  };
  /** Nothing new has been flown since `day`: every route of a later known
   * day was flown by then too. A route first seen after it is a new schedule,
   * and the day then says nothing of its weekday in the weeks that follow. */
  const unchangedSince = (day: number): boolean => {
    const by = new Set<string>();
    const after = new Set<string>();
    for (const d of flown.keys()) for (const r of routesOn(d)) (d <= day ? by : after).add(r);
    return [...after].every((r) => by.has(r));
  };
  /** The routes a day is expected to fly, and whether the known days agree on
   * them. Its own where we know any of it. Else the routes that the nearest
   * known day before it and the nearest after it share; where they share
   * none, or the same weekday of an earlier week flew another in an unchanged
   * schedule, every candidate, not agreed. */
  const expectedRoutes = (day: number): { routes: Set<string>; agreed: boolean } => {
    if (flown.has(day)) return { routes: routesOn(day), agreed: true };
    const sides = [nearestKnown(day, -1), nearestKnown(day, 1)]
      .filter((d): d is number => d !== null)
      .map(routesOn);
    if (sides.length === 0) return { routes: new Set(), agreed: true };
    const both = sides.reduce(shared);
    if (both.size === 0) return { routes: new Set(sides.flatMap((s) => [...s])), agreed: false };
    for (let d = day - 7; d >= day - WEEKDAY_REACH_DAYS; d -= 7) {
      if (!flown.has(d)) continue;
      const then = routesOn(d);
      if (shared(then, both).size === 0 && unchangedSince(d)) {
        return { routes: new Set([...both, ...then]), agreed: false };
      }
      break;
    }
    return { routes: both, agreed: true };
  };
  /** The last known day the number left the airport, where its own route has
   * flown DROPPED_AFTER_DAYS known days since: on a later day the airport is
   * not named. Null while it still is. Days up to that last one are left
   * alone: what was flown after a day cannot unfly it. */
  const droppedAfter = (origin: string): number | null => {
    let last = Number.NEGATIVE_INFINITY;
    for (const [day, airports] of flown) if (airports.has(origin) && day > last) last = day;
    let since = 0;
    for (const day of flown.keys()) if (day > last && routesOn(day).has(route(origin))) since++;
    return since >= DROPPED_AFTER_DAYS ? last : null;
  };

  const origins = new Map<
    string,
    { zone: string; days: Map<number, { departure: number; destination: string }> }
  >();
  for (const k of known) {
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
    const gone = droppedAfter(origin);
    const first = dayNumber(localDateISO(q.now - UNHELD_GRACE_SEC, zone));
    const last = dayNumber(localDateISO(q.leadDeparture, zone));
    for (let day = first; day <= last; day++) {
      const unnamed = gone !== null && day > gone;
      const date = isoDay(day);
      if (heldDays.has(`${origin}|${date}`)) continue;
      const { routes, agreed } = expectedRoutes(day);
      if (!routes.has(route(origin))) continue;
      let ref: { day: number; departure: number; destination: string } | null = null;
      for (const [knownDay, at] of days) {
        const gap = Math.abs(knownDay - day);
        if (gap > REFERENCE_MAX_DAYS) continue;
        if (knownDay !== day && q.off?.({ origin, destination: at.destination }, date)) continue;
        const best = ref === null ? Number.POSITIVE_INFINITY : Math.abs(ref.day - day);
        // The schedule still to fly is newer word than a day already flown.
        if (gap < best || (gap === best && ref !== null && knownDay > ref.day)) {
          ref = { day: knownDay, ...at };
        }
      }
      if (!ref) continue;
      const scheduled = ref.day === day;
      const expected = scheduled
        ? ref.departure
        : zonedWallTimeSec(date, zonedMinutes(ref.departure, zone), zone);
      if (expected + UNHELD_GRACE_SEC <= q.now || expected >= q.leadDeparture) continue;
      const routed = agreed && !unnamed;
      const off = cancelledDays.get(`${origin}|${date}`);
      out.push({
        origin: routed ? origin : null,
        destination: routed ? ref.destination : null,
        expected,
        zone,
        date,
        scheduled,
        named: off === undefined && scheduled && namedDays.has(`${origin}|${date}`),
        ...(off !== undefined ? { cancelled: { confirmed: off } } : {}),
        ...(unnamed && heldDates.has(date)
          ? { sameDayLeg: { origin, destination: ref.destination } }
          : {}),
      });
    }
  }
  // A day with no agreed route is one row, however many airports it may
  // leave, and none where a route is named for it.
  const routedDates = new Set(out.filter((u) => u.origin !== null).map((u) => u.date));
  const unrouted = new Set<string>();
  return out
    .filter((u) => u.origin !== null || !routedDates.has(u.date))
    .sort((a, b) => a.expected - b.expected)
    .filter((u) => {
      if (u.origin !== null) return true;
      if (unrouted.has(u.date)) return false;
      unrouted.add(u.date);
      return true;
    });
}

/** The most the page lists: a number's legs over the two days a lead can be ahead. */
const UNHELD_MAX = 4;

/**
 * unheldDeparturesBefore over our own tables, for the departure the undated
 * page opens with. Known times come from the schedule ahead and a week of the
 * assignment log; the flown record says which airports the number left on
 * the same weekday of the weeks before. Held are the schedule's slots, a
 * listed tail a lookup named after our last read of its schedule (the dated
 * page answers from it), and a followed plane's departure whose scheduled
 * time has just passed with the flight still on its schedule: the plane was
 * ours until it left. A plane taken off the flight before it left holds
 * nothing, and the hour of grace is that flight's. A lookup's stored no needs
 * no place here: the soonest of them is the lead or comes after it, and the
 * lead bounds what is returned. A slot the page passed over for having no
 * answer (`passed`: a plane the roster lap polls and no count prices) holds
 * nothing either. With no departure to open with (`lead` null) the page opens
 * with the number's odds, and only a cancelled one goes before those.
 * `until` reaches past the lead, for the other legs of the days it shows.
 */
export function unheldBeforeLead(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  variants: readonly string[],
  lead: AssignedDeparture | null,
  leg: LegQuery | undefined,
  now: number,
  passed: readonly { departure_airport: string; departure_time: number }[] = [],
  until?: number
): UnheldDeparture[] {
  const since = now - UNHELD_GRACE_SEC;
  // Every day we hold, past the lead too, says which airports go together.
  const furthest = now + REFERENCE_MAX_DAYS * 86400;
  const iso = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
  const leadDeparture = until ?? lead?.departure ?? now + DEPARTURE_WINDOW_SEC;
  const cancelled = cancelledBetween(cfg, reader, flightNumber, since, leadDeparture);
  if (!lead && cancelled.length === 0) return [];
  const isPassed = (d: DepartureTime) =>
    passed.some((p) => p.departure_time === d.departure && p.departure_airport === d.origin);
  const slots: DepartureTime[] = reader
    .getDepartureSlots({ from: since, to: furthest, partners: true, flightNumbers: variants })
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
    iso(furthest + 86400)
  );
  const fromLog = (l: (typeof logged)[number]): DepartureTime => ({
    origin: l.departure_airport,
    destination: l.arrival_airport,
    departure: l.departure_time,
  });
  const sighted: DepartureTime[] = reader
    .getListedSightings(variants, since, leadDeparture)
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
  // A week more than the furthest weekday read: that day speaks only in a
  // schedule unchanged since, which takes the days before it to tell.
  const back = (WEEKDAY_REACH_DAYS + REFERENCE_MAX_DAYS + 1) * 86400;
  const earlier = reader
    .getHeldLegDays(variants, iso(now - back), iso(furthest + 86400))
    .map((l) => ({ origin: l.departure_airport, date: l.dep_date }));
  return unheldDeparturesBefore({
    now,
    leadDeparture,
    known: [...slots, ...logged.map(fromLog)],
    earlier,
    asked,
    held: [...slots.filter((s) => !isPassed(s)), ...sighted, ...justLeft],
    named: standing.filter((l) => !l.starlink).map(fromLog),
    cancelled,
    off: ({ origin, destination }, date) =>
      offLegOn(reader, flightNumber, `${origin}-${destination}`, date, now),
  })
    .filter((u) => lead || u.cancelled)
    .slice(0, UNHELD_MAX);
}

/** The number's departures listed as cancelled on the local dates that `from`
 * to `to` touch, by the reading its dated page makes. */
function cancelledBetween(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  from: number,
  to: number
): CancelledDeparture[] {
  // Qatar's own schedule says which of its flights are cancelled.
  if (cfg.code === "QR") return [];
  const out: CancelledDeparture[] = [];
  // A local date is at most a day either side of the UTC one.
  const last = dayNumber(new Date(to * 1000).toISOString().slice(0, 10)) + 1;
  const first = dayNumber(new Date(from * 1000).toISOString().slice(0, 10)) - 1;
  for (let day = first; day <= last; day++) {
    for (const l of cancelledLegsOn(cfg, reader, flightNumber, isoDay(day))) {
      const { origin, destination, departure_time: departure, confirmed } = l;
      out.push({ origin, destination, departure, confirmed });
    }
  }
  return out;
}
