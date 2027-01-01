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
  buildAirlineFlightNumberVariants,
  buildFlightLookupVariants,
} from "../airlines/flight-number";
import { type AirlineConfig, siteForAirline } from "../airlines/registry";
import { aircraftOnlySite } from "../airlines/starlink-basis";
import {
  type CompanionLeg,
  type FlightVerdict,
  type LegParse,
  cancelledLegsOn,
  everyPlaneHasIt,
  legPairKey,
  legsHeldTogether,
  verdictSummary,
  withoutCancelledLegs,
  yesLegs,
} from "../api/check-flight-core";
import { flightDateOver, flownDepartureRecords, readOnFlightDay } from "../api/flown-record";
import { type DayLeg, inTravelOrder, unansweredLegs } from "../client/flight-answer";
import {
  type FlownOutcome,
  flownOutcome,
  flownText,
  flownVerdict,
} from "../components/check-flight/flown-answer";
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
import { heldOf, withListedOnly } from "./watch";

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
          ...(record.starlink_listed ? { likely: true as const } : {}),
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
 * What our stored rows say of a flight whose date is over, or null while it
 * isn't (flightDateOver) and for an airline whose answers don't come from
 * planes. The dated page, both flight APIs and the assistants' tool tell a
 * past flight from this, and the calendar from the same rows and gate, so
 * none gives odds beside another that names the plane.
 */
export function flownOn(
  site: RequestContext["site"] | null,
  cfg: AirlineConfig,
  reader: ScopedReader,
  verdict: Extract<FlightVerdict, { window: unknown }>,
  date: string,
  asked: LegParse,
  now: number
): FlownAnswer | null {
  // Told only where the airline's own page tells it.
  const own = siteForAirline(cfg.code, true);
  if (!own?.features.flownAnswer || verdict.kind === "cancelled") return null;
  const { normalized: flightNumber, window } = verdict;
  if (window.daysOut > 0) return null;
  const variants = buildAirlineFlightNumberVariants(cfg, flightNumber);
  const lookupVariants = buildFlightLookupVariants(cfg, flightNumber);
  const cancelled = cancelledLegsOn(cfg, reader, flightNumber, date);
  const rows = withListedOnly(
    cfg,
    reader,
    withoutCancelledLegs(reader.getFlownAssignmentHistory(variants, date), cancelled)
  );
  if (
    !flightDateOver(reader, lookupVariants, { date, daysOut: window.daysOut, now }, asked.leg, rows)
  ) {
    return null;
  }
  const { asked: met, history } = heldOf(asked, rows, []);
  const recordsSince = reader.getOldestAssignmentDate();
  const base = {
    flightNumber,
    date,
    recordsSince,
    departures: [],
    repeated: [],
    ...(cancelled.length > 0 && !met.leg
      ? {
          cancelled: cancelled.map(({ origin, destination, confirmed }) => ({
            origin,
            destination,
            confirmed,
          })),
        }
      : {}),
  };
  const every =
    verdict.kind === "no_model" && everyPlaneHasIt(verdictSummary(verdict))
      ? { every: true as const }
      : {};
  if (history.length === 0) {
    if (!recordsSince || date < recordsSince) {
      return { ...base, state: "before_records", ...every };
    }
    const known = rows.length > 0 || reader.isKnownFlightNumber(lookupVariants);
    const others =
      met.leg && rows.length > 0
        ? flownDepartures(rows, () => ({ aircraft: null, href: null })).departures.map(
            ({ origin, destination }) => ({ origin, destination })
          )
        : [];
    const flew =
      others.length === 0 ||
      heldBeside(met.leg, others, legsHeldTogether(cfg, reader, flightNumber, date));
    return {
      ...base,
      state: known ? "none" : "unknown_number",
      // Some of the planes Alaska counts are on no list of ours by tail.
      ...(aircraftOnlySite(cfg) || !flew ? {} : { likelierWithout: true as const }),
      ...(met.leg && others.length > 0
        ? { leg: { asked: legName(met.leg), others, ...(flew ? {} : { doubtful: true as const }) } }
        : {}),
      ...every,
    };
  }
  const tails = reader.assignedTails;
  const flown = flownDepartures(
    history,
    (tail) => ({
      aircraft:
        tails.getFleetEntryByTail(tail)?.aircraft_type ??
        tails.getStarlinkPlaneByTail(tail)?.Aircraft ??
        null,
      href: site && reader.resolveTail(tail) === tail ? tailHref(site, tail) : null,
    }),
    (tail) => reader.getListedSince(tail)
  );
  const unheld = met.leg
    ? []
    : unheldLegs(flown.departures, legsHeldTogether(cfg, reader, flightNumber, date)).filter(
        (u) => !cancelled.some((c) => c.origin === u.origin)
      );
  const open = flown.departures.every((d) => UNSETTLED.has(flownVerdict(d)));
  return {
    ...base,
    state: "record",
    ...flown,
    ...(unheld.length > 0 ? { unheld } : {}),
    ...(open ? every : {}),
  };
}

/** A past flight as the flight APIs and the assistants' tool tell it. */
export interface FlownTold {
  answer: FlownOutcome;
  note: string;
}

/**
 * flownOn in the page's words, for an answer that is text. Its yes needs one
 * thing more than the page's, as assignmentRowsOn has it: a plane that our own
 * read saw leave the flight before departure is not told as having flown it.
 * Null too where the schedule still names the plane and our record holds none:
 * the answer then rests on that plane.
 */
export function flownTold(
  cfg: AirlineConfig,
  reader: ScopedReader,
  verdict: Extract<FlightVerdict, { window: unknown }>,
  date: string,
  asked: LegParse,
  now: number
): FlownTold | null {
  const flown = flownOn(null, cfg, reader, verdict, date, asked, now);
  if (!flown) return null;
  if (flown.state !== "record" && !flown.every && verdictSummary(verdict).hasStarlink !== null) {
    return null;
  }
  const yes = new Set(
    verdict.kind === "scheduled" || verdict.kind === "fr24"
      ? yesLegs(verdict).map((l) => l.tail_number)
      : []
  );
  const told: FlownAnswer = {
    ...flown,
    departures: flown.departures.map((d) =>
      flownVerdict(d) === "yes" && !yes.has(d.tail) ? { ...d, confirmed: false } : d
    ),
  };
  return { answer: flownOutcome(told), note: flownText(told, now) };
}

const UNSETTLED: ReadonlySet<FlownOutcome> = new Set([
  "unconfirmed",
  "undated",
  "unknown",
] as const);

/** Our record names the flight's plane but tells neither a yes nor a no of it:
 * whatever the plane has today, `hasStarlink` is then null, as the page has it. */
export const flownLeftOpen = (flown: FlownTold | null): boolean =>
  flown !== null && UNSETTLED.has(flown.answer);

const legName = ({ origin, destination }: NonNullable<LegParse["leg"]>): string =>
  origin && destination
    ? `${origin} → ${destination}`
    : origin
      ? `from ${origin}`
      : `to ${destination}`;

/** Was the asked leg held on some date beside one that we hold of this one? If
 * not, the number may have another route by now, or flies this one on other
 * weekdays, and no plane need have flown it. */
const heldBeside = (
  asked: LegParse["leg"],
  others: readonly { origin: string; destination: string | null }[],
  companions: readonly CompanionLeg[]
): boolean =>
  companions.some(
    (c) =>
      (!asked?.origin || c.origin === asked.origin) &&
      (!asked?.destination || c.destination === asked.destination) &&
      others.some(
        ({ origin, destination }) =>
          destination !== null && c.heldWith.includes(legPairKey({ origin, destination }))
      )
  );

/**
 * The legs the dated page names beside a past date's departures that we hold
 * no row for, on the dated page's own rule (datedDayLegs, unansweredLegs): a
 * leg held beside one of these on another date, chained onto them. Without
 * them a one-leg record reads as the whole day, and a traveller on the other
 * leg reads a yes about someone else's plane.
 */
function unheldLegs(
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
