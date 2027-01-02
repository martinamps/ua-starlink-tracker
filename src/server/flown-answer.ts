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

import {
  type CancelledLeg,
  type CompanionLeg,
  legPairKey,
  withoutCancelledLegs,
} from "../api/check-flight-core";
import { flownDepartureRecords, readOnFlightDay } from "../api/flown-record";
import { type DayLeg, inTravelOrder, unansweredLegs } from "../client/flight-answer";
import type {
  FlownAnswer,
  FlownDeparture,
  PlaneSwap,
  SwapStarlinkChange,
} from "../components/check-flight/types";
import { tailHref } from "../components/tail-link";
import { type AssignmentLogRow, flagReadAt } from "../database/assignment-log";
import { toIata } from "../utils/airport-code";
import { airportTimezone } from "../utils/airport-tz";
import type { RequestContext, ScopedReader } from "./context";
import { swapSide } from "./plane-swap";

const flag = (starlink: number | null): boolean | null =>
  starlink === null ? null : starlink === 1;

function changeOf(from: boolean | null, to: boolean | null): SwapStarlinkChange {
  if (from === null || to === null) return "unknown";
  if (from === to) return "same";
  return to ? "gained" : "lost";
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
  const probably = swapSide(
    !!from && !!first.starlink_unverified,
    !!to && !!record.starlink_unverified
  );
  return {
    from: first.tail_number,
    between,
    to: record.tail_number,
    seenAt: record.first_seen,
    zone,
    toStarlink: to === true,
    ...(probably ? { probably } : {}),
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
  const groups = flownDepartureRecords(history);
  const several = groups.length > 1;
  const departures = groups
    .map(
      ({ dep, rows, record, withdrawn, confirmed, near, left, flagAsOfFlight }): FlownDeparture => {
        const arr = record.arrival_airport ? toIata(record.arrival_airport) : null;
        const zone = airportTimezone(dep) ?? null;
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
          starlinkAsOfFlight: flagAsOfFlight,
          listedSince:
            (flagAsOfFlight && starlink !== null) || record.starlink_taken_back
              ? null
              : listedSince(record.tail_number),
          ...(record.starlink_taken_back
            ? { starlinkTakenBack: { on: record.starlink_taken_back_on ?? null } }
            : {}),
          ...(record.starlink_unverified ? { probably: true as const } : {}),
          lastSeen: record.last_seen,
          confirmed,
          near,
          left,
          withdrawn,
          swap: swapOf(rows, record, zone, several ? { dep, arr } : null),
        };
      }
    )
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
  leg?: { origin?: string; destination?: string },
  /** The date's legs that were listed as cancelled: nothing flew them. */
  cancelled: readonly CancelledLeg[] = []
): FlownAnswer {
  const all = withoutCancelledLegs(reader.getFlownAssignmentHistory(variants, date), cancelled);
  const onLeg = all.filter(
    (r) =>
      (!leg?.origin || toIata(r.departure_airport) === leg.origin) &&
      (!leg?.destination ||
        (r.arrival_airport !== null && toIata(r.arrival_airport) === leg.destination))
  );
  const history = onLeg.length > 0 ? onLeg : all;
  const recordsSince = reader.getOldestAssignmentDate();
  const base = {
    flightNumber,
    date,
    recordsSince,
    departures: [],
    repeated: [],
    ...(cancelled.length > 0 && !leg
      ? {
          cancelled: cancelled.map(({ origin, destination, confirmed }) => ({
            origin,
            destination,
            confirmed,
          })),
        }
      : {}),
  };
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
