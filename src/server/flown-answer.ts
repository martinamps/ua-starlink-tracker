/**
 * A dated flight page whose date has passed: what our stored rows say about
 * the aircraft, for a traveller asking afterwards ("Starlink wasn't working
 * on my flight"). From the assignment log and the flown record alone, on the
 * calendar feed's rules (flownConfirmed), so the page and a subscribed
 * calendar never tell one flight two ways.
 *
 * Each row's Starlink flag is the one stored beside it when it was logged
 * (tailStarlinkFlag, the equipped ranking's JS twin), never today's fleet
 * tables: an install made since must not rewrite the flight. The flag is the
 * only thing we store that dates a plane's status: a listing keeps the day we
 * found it (DateFound) and nothing dates it leaving the list or changing
 * provider. So the flag speaks for the flight only when it was read on the
 * flight's day (starlinkAsOfFlight); a row whose flag was read later is told
 * as what we read and when, never as what the flight had.
 */

import { type CompanionLeg, legPairKey } from "../api/check-flight-core";
import { type DayLeg, inTravelOrder, unansweredLegs } from "../client/flight-answer";
import type {
  FlownAnswer,
  FlownDeparture,
  PlaneSwap,
  SwapStarlinkChange,
} from "../components/check-flight/types";
import { tailHref } from "../components/tail-link";
import { type AssignmentLogRow, flagReadAt } from "../database/assignment-log";
import { DAY_SEC } from "../database/sql/windows";
import { toIata } from "../utils/airport-code";
import { airportTimezone } from "../utils/airport-tz";
import { flownConfirmed } from "../utils/ics";
import type { RequestContext, ScopedReader } from "./context";

/**
 * Two departure times this far apart from one airport on one local date are
 * told as two departures, not as one delayed flight with a new aircraft. The
 * page says it cannot tell which, so the cut only decides how rows are shown.
 */
const SEPARATE_DEPARTURE_SEC = 12 * 3600;

/**
 * How long before the scheduled departure a flag still counts as read on the
 * flight's day. A listed plane on a coming flight is re-read every few hours,
 * so this only bites on a row a lookup wrote days ahead and nothing refreshed.
 */
const STATUS_READ_WITHIN_SEC = DAY_SEC;

/**
 * "Close to departure" in words. A tail with a departure inside six hours is
 * re-read every 1 to 1.5 hours (flownConfirmed's note), so one still on the
 * flight was seen inside two; a longer silence before departure is a missed
 * read or a plane that moved off, and the page then says "was assigned".
 */
const CLOSE_TO_DEPARTURE_SEC = 2 * 3600;

const flag = (starlink: number | null): boolean | null =>
  starlink === null ? null : starlink === 1;

/** Was the row's flag read on the day of the departure it is told for. */
function readOnFlightDay(row: AssignmentLogRow, departure: number | null): boolean {
  if (departure === null) return false;
  const readAt = flagReadAt(row);
  return readAt <= departure && readAt >= departure - STATUS_READ_WITHIN_SEC;
}

function changeOf(from: boolean | null, to: boolean | null): SwapStarlinkChange {
  if (from === null || to === null) return "unknown";
  if (from === to) return "same";
  return to ? "gained" : "lost";
}

/** One airport's rows for the date, cut where the departure times part. */
function departuresOf(rows: AssignmentLogRow[]): AssignmentLogRow[][] {
  const timed = rows
    .filter((r) => r.departure_time !== null)
    .sort((a, b) => (a.departure_time ?? 0) - (b.departure_time ?? 0));
  const groups: AssignmentLogRow[][] = [];
  for (const r of timed) {
    const last = groups[groups.length - 1];
    const prev = last?.[last.length - 1];
    if (
      last &&
      prev &&
      (r.departure_time ?? 0) - (prev.departure_time ?? 0) <= SEPARATE_DEPARTURE_SEC
    ) {
      last.push(r);
    } else {
      groups.push([r]);
    }
  }
  // A row with no time can't be placed; it rides with the first departure.
  const untimed = rows.filter((r) => r.departure_time === null);
  if (untimed.length > 0) {
    if (groups.length === 0) groups.push(untimed);
    else groups[0].push(...untimed);
  }
  return groups;
}

/** The aircraft last seen assigned, as the feed's flownRecord picks it. */
function lastSeen(rows: AssignmentLogRow[]): AssignmentLogRow {
  return rows.reduce((best, r) =>
    r.last_seen > best.last_seen ||
    (r.last_seen === best.last_seen && r.first_seen > best.first_seen)
      ? r
      : best
  );
}

function swapOf(
  rows: AssignmentLogRow[],
  record: AssignmentLogRow,
  zone: string | null,
  leg: PlaneSwap["leg"]
): PlaneSwap | null {
  const ordered = [...rows].sort(
    (a, b) => a.first_seen - b.first_seen || a.tail_number.localeCompare(b.tail_number)
  );
  const first = ordered[0];
  if (!first || first.tail_number === record.tail_number) return null;
  const between = [
    ...new Set(
      ordered
        .filter(
          (r) =>
            r.tail_number !== first.tail_number &&
            r.tail_number !== record.tail_number &&
            r.first_seen <= record.first_seen
        )
        .map((r) => r.tail_number)
    ),
  ];
  // Each side as it was read before the flight left: the first aircraft while
  // it was still assigned, the last on the flight's day. A flag read after
  // departure names no change the flight had.
  const departure = record.departure_time;
  const from = departure !== null && flagReadAt(first) <= departure ? flag(first.starlink) : null;
  const to = readOnFlightDay(record, departure) ? flag(record.starlink) : null;
  return {
    from: first.tail_number,
    between,
    to: record.tail_number,
    seenAt: record.first_seen,
    zone,
    toStarlink: to === true,
    fromStarlink: from,
    change: changeOf(from, to),
    leg,
  };
}

/** The date's departures from stored rows, earliest first. Exported for tests. */
export function flownDepartures(
  history: readonly AssignmentLogRow[],
  describe: (tail: string) => { aircraft: string | null; href: string | null },
  listedSince: (tail: string) => string | null = () => null
): { departures: FlownDeparture[]; repeated: string[] } {
  const byAirport = new Map<string, AssignmentLogRow[]>();
  for (const r of history) {
    const dep = toIata(r.departure_airport);
    byAirport.set(dep, [...(byAirport.get(dep) ?? []), r]);
  }
  const groups = [...byAirport].flatMap(([dep, rows]) => {
    const cut = departuresOf(rows);
    return cut.map((g) => ({ dep, rows: g, repeated: cut.length > 1 }));
  });
  const several = groups.length > 1;
  const departures = groups
    .map(({ dep, rows }): FlownDeparture => {
      const record = lastSeen(rows);
      const arr = record.arrival_airport ? toIata(record.arrival_airport) : null;
      const zone = airportTimezone(dep) ?? null;
      const withdrawn = !!record.withdrawn_at;
      const confirmed = flownConfirmed(record) && !withdrawn;
      const asOfFlight = readOnFlightDay(record, record.departure_time);
      const starlink = flag(record.starlink);
      return {
        origin: dep,
        destination: arr,
        departure: record.departure_time,
        zone,
        tail: record.tail_number,
        ...describe(record.tail_number),
        starlink,
        starlinkReadAt: flagReadAt(record),
        starlinkAsOfFlight: asOfFlight,
        listedSince: asOfFlight && starlink !== null ? null : listedSince(record.tail_number),
        lastSeen: record.last_seen,
        confirmed,
        near:
          confirmed &&
          record.departure_time !== null &&
          record.last_seen >= record.departure_time - CLOSE_TO_DEPARTURE_SEC,
        withdrawn,
        swap: swapOf(rows, record, zone, several ? { dep, arr } : null),
      };
    })
    .sort(
      (a, b) =>
        (a.departure ?? Number.POSITIVE_INFINITY) - (b.departure ?? Number.POSITIVE_INFINITY)
    );
  return {
    departures,
    repeated: [...new Set(groups.filter((g) => g.repeated).map((g) => g.dep))],
  };
}

/**
 * The past-date answer for one flight number and local date. `variants` are
 * the number's stored spellings (a regional flight is logged under its
 * marketing and its operating number), `lookupVariants` the wider set the
 * known-number gate reads.
 */
export function flownAnswerFor(
  ctx: Pick<RequestContext, "site">,
  reader: ScopedReader,
  flightNumber: string,
  date: string,
  variants: readonly string[],
  lookupVariants: readonly string[],
  /** The leg the page was asked about; rows off it are left out when any are on it. */
  leg?: { origin?: string; destination?: string }
): FlownAnswer {
  const all = reader.getFlownAssignmentHistory(variants, date);
  const onLeg = all.filter(
    (r) =>
      (!leg?.origin || toIata(r.departure_airport) === leg.origin) &&
      (!leg?.destination ||
        (r.arrival_airport !== null && toIata(r.arrival_airport) === leg.destination))
  );
  const history = onLeg.length > 0 ? onLeg : all;
  const recordsSince = reader.getOldestAssignmentDate();
  const base = { flightNumber, date, recordsSince, departures: [], repeated: [] };
  if (history.length === 0) {
    if (!recordsSince || date < recordsSince) return { ...base, state: "before_records" };
    return {
      ...base,
      state: reader.isKnownFlightNumber(lookupVariants) ? "none" : "unknown_number",
    };
  }
  const tails = reader.assignedTails;
  return {
    ...base,
    state: "record",
    ...flownDepartures(
      history,
      (tail) => ({
        aircraft:
          tails.getFleetEntryByTail(tail)?.aircraft_type ??
          tails.getStarlinkPlaneByTail(tail)?.Aircraft ??
          null,
        href: reader.resolveTail(tail) === tail ? tailHref(ctx.site, tail) : null,
      }),
      (tail) => reader.getListedSince(tail)
    ),
  };
}

/**
 * The legs the dated page names beside a past date's departures that we hold
 * no row for, on the dated page's own rule (datedDayLegs, unansweredLegs): a
 * leg held beside one of these on another date, chained onto them. Without
 * them a one-leg record reads as the whole day, and a traveller on the other
 * leg reads a yes about someone else's plane.
 */
export function unheldLegs(
  departures: readonly FlownDeparture[],
  companions: readonly CompanionLeg[]
): { origin: string; destination: string }[] {
  if (departures.length === 0 || departures.some((d) => !d.destination)) return [];
  const held = departures.map((d) => ({ origin: d.origin, destination: d.destination ?? "" }));
  const heldKeys = new Set(held.map(legPairKey));
  const candidates: DayLeg[] = [];
  for (const c of companions) {
    const origin = toIata(c.origin);
    const destination = toIata(c.destination);
    if (!/^[A-Z]{3}$/.test(origin) || !/^[A-Z]{3}$/.test(destination)) continue;
    if (!c.heldWith.some((k) => heldKeys.has(k))) continue;
    candidates.push({
      origin,
      destination,
      departure_time: null,
      tail: null,
      starlink: null,
      dated: false,
    });
  }
  const others = unansweredLegs(
    held.map((h) => ({ departure_airport: h.origin, arrival_airport: h.destination })),
    candidates
  );
  if (others.length === 0) return [];
  const timed = departures.map((d) => ({
    origin: d.origin,
    destination: d.destination ?? "",
    departure_time: d.departure,
  }));
  return inTravelOrder<{ origin: string; destination: string; departure_time?: number | null }>([
    ...timed,
    ...others,
  ])
    .filter((l): l is DayLeg => others.includes(l as DayLeg))
    .map(({ origin, destination }) => ({ origin, destination }));
}
