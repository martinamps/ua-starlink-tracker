/**
 * "Every flight on this route": the nonstop board behind the route pages, the
 * planner and GET /api/route-flights. For each marketed number seen on a pair
 * recently it gives that leg's Starlink odds (the same answer /api/check-flight
 * gives scoped to the leg; for an airline priced by its own per-type chart, the
 * chart's share for the types this leg flies), when it leaves, what it flies on
 * this leg, and the plane already assigned when there is one.
 *
 * Served from the DB only. The odds are a forecast, never a promise; the
 * board's one-line note says so once, not every row.
 */

import { oldestRead, yesAhead } from "../airlines/ahead-shares";
import { aircraftName, normalizeAircraftType } from "../airlines/aircraft-families";
import { buildAirlineFlightNumberVariants, slotFlightKey } from "../airlines/flight-number";
import { type AirlineConfig, verifierReadsWifi } from "../airlines/registry";
import { formatFactDate } from "../airlines/rollout-facts";
import { aircraftOnlySite, yesBasis } from "../airlines/starlink-basis";
import {
  type TypeConversion,
  conversionOddsLabel,
  conversionsFor,
  onConversionRoute,
} from "../airlines/type-conversions";
import {
  assignedWords,
  fleetLabel,
  flownLabel,
  onStarlinkPlane,
  rankGroup,
  recentFlights,
} from "../components/route-flights-copy";
import {
  approxShare,
  bandLabel,
  flightLabel,
  monthDay,
  probLabel,
  zonedClock,
  zonedDeparture,
  zonedIsoDate,
  zonedMinutes,
  zonedWeekday,
} from "../components/ui/format";
import type { ScopedReader } from "../database/reader";
import { type RouteFlightLeg, outranks } from "../database/route-flights";
import { DAY_SEC, DEPARTURE_WINDOW_SEC, isoDateDaysAgo, unixNow } from "../database/sql/windows";
import { unassignedNote } from "../outlook/unassigned-odds";
import {
  LEG_MIN_DRAWS,
  type LegDraw,
  type LegTrend,
  TREND_RECENT_DAYS,
  TREND_WINDOW_DAYS,
} from "../scripts/leg-estimate";
import {
  type CarrierPrediction,
  type LegDayOdds,
  MAX_BLOCK_SEC,
  MIN_BLOCK_SEC,
  type Prediction,
  USUAL_TIME_DAYS,
  carrierPrediction,
  establishedOnLeg,
  flownPairs,
  isBandShare,
  legAsPrediction,
  legLeftAt,
  legOddsOnDate,
  legStoppedAt,
  legWeekdays,
  newRouteFields,
  oddsConversion,
  oddsWithoutPlane,
  partnerInPlaceOfOdds,
  predictLeg,
  predictLegDraws,
  routeBoardFlights,
  sightedLegShare,
  starlinkUnseenOnPair,
} from "../scripts/starlink-predictor";
import { airportCity } from "../utils/airport-places";
import { airportTimezone, flightDateWindow, isHandPlacedAirportPair } from "../utils/airport-tz";
import { routeBoardDateOk } from "../utils/board-date";
import { seenNearDeparture } from "../utils/ics";
import { normalizeAirportCode, verdictSummary } from "./check-flight-core";
import { resolveTailVerdict } from "./flight-verdict";
import { likelyDoubt } from "./listed-doubt";
import { type OddsNote, routeOddsNote } from "./odds-note";

/** Below this many draws on the leg, its odds are the share of its aircraft types. */
export const ROUTE_BOARD_MIN_OBSERVATIONS = LEG_MIN_DRAWS;

/** Weeks the odds history charts (the trend's window), and departures it lists. */
const HISTORY_WEEKS = TREND_WINDOW_DAYS / 7;
const HISTORY_RECENT = 6;

/** "unknown": an unlisted plane whose absence from our list says nothing yet.
 * It may be a type the airline is rebuilding with Starlink on a route it named
 * for it (type-conversions.ts), or one the flight page wouldn't call a no
 * either (mayHaveStarlink). */
export type AssignedStarlink = "verified" | "listed" | "none" | "unknown";

export interface RouteFlightAssignment {
  /** Departure-airport local date. */
  date: string;
  departure_time: number;
  tail_number: string;
  aircraft_type: string | null;
  /** The plane's type as the board names types ("CRJ450"), null when unknown. */
  aircraft_name: string | null;
  starlink: AssignedStarlink;
  /** With "listed", where our checks can verify a plane and haven't this one. */
  probably?: true;
  /** With "listed", where our list alone counts the plane and no check can
   * confirm it: the flight page's "Likely yes" (yesBasis). */
  likely?: true;
  /** Beside "likely", on a flight too far ahead for its own page to say that:
   * it says a Starlink plane is planned (yesAhead). */
  planned?: true;
  /** Without a Starlink answer: the community sheet lists the plane with it,
   * and our checks don't confirm it. The board then says "Not confirmed", as
   * the plane's own page does. */
  unconfirmed?: true;
  /** Already departed: the plane that flew, not one that will. */
  past: boolean;
  /** Unix seconds when we read this plane down for the flight, set only where
   * that is too long ago to answer as of now (oldestRead): the flight page
   * dates its answer by it, and is as sure of it as it was then. */
  schedule_read_at?: number;
  /** "Thu Oct 9 · N37525", or "Sat Oct 3 · flew on N37525", or "was assigned
   * N37525" where our last sighting is too long before departure to say it
   * flew (seenNearDeparture, the dated page's own test). */
  label: string;
}

export interface RouteFlightTally {
  flights: number;
  starlink: number;
}

/** What the odds rest on: the leg's own departures, as the model saw them. */
export interface RouteFlightHistory {
  /** Seven-day spans ending now, oldest first, by their first origin-local day. */
  weeks: Array<RouteFlightTally & { start: string }>;
  /** The latest departures on the leg, newest first. Date is origin-local.
   * The page always has them; GET /api/route-flights only with ?history=1. */
  recent?: Array<{
    date: string;
    tail: string;
    type: string | null;
    starlink: boolean;
    /** Counted on a listing our checks haven't verified. */
    probably?: true;
    /** We hold neither its type nor a reading of its Wi-Fi, or its own page
     * says neither yes nor no (reader.getUnconfirmedListing). */
    unconfirmed?: true;
    /** Last seen on it too long before departure to say it flew, as an
     * assignment's label tells it (seenNearDeparture). */
    assigned?: true;
  }>;
  /** The trend's two sides: the last two weeks, and the eight the bars show. */
  last_14_days: RouteFlightTally;
  window: RouteFlightTally;
}

export interface RouteFlightRow {
  flight_number: string;
  /** Local clock time at the origin, no zone name: "8:15 AM". */
  typical_departure: string | null;
  /** "usually 8:15 AM", "next 2:30 PM" or "last seen 2:30 PM"; for a number
   * that no longer flies the leg, "not seen since Dec 16" in place of a clock,
   * or "last seen Dec 23" where it may only be pausing. */
  departure_label: string | null;
  /** When that departure lands, on the destination's clock: "lands 8:40 PM",
   * "lands 6:10 AM the next day". Absent where its landing isn't on record. */
  arrival_label?: string;
  /** Weekdays it was seen departing on this leg ("Mon"…"Sun"). */
  weekdays: string[];
  /** Days it was logged on this leg. */
  departures_logged: number;
  /** Logged on this leg on two or more days; one-offs are listed last. */
  established: boolean;
  /** Set when the number has stopped flying this leg, for good or for a pause
   * (legStoppedAt), or is on another route by the board's day (legLeftAt): the
   * origin-local date it last did. Listed after everything
   * else. */
  not_seen_since: string | null;
  /** Beside it: the day the airline moved the number to another route, where
   * that is why (legLeftAt). It can be ahead. */
  on_another_route_since?: string;
  /** With a date: seen on that weekday (true), never on it while our records
   * would show it (false, listed last), unknown or no longer flown (null). */
  operates_on_date: boolean | null;
  probability: number | null;
  /** Departures behind the odds, counted plainly. */
  n_observations: number | null;
  /** Those of them still to leave, and the day the number got the route
   * (Prediction); absent but for a route it has just got. */
  n_planned?: number;
  new_route_since?: string;
  /** The same departures as an effective count, recent ones weighing most. */
  n_effective: number | null;
  /** The last two weeks running 15+ points above or below the whole history. */
  trend: LegTrend;
  history: RouteFlightHistory | null;
  confidence: string | null;
  /** "flight_history" from this leg's own draws, "aircraft_type" from type shares. */
  basis: "flight_history" | "aircraft_type";
  /** Set when the odds are the flight-number band's share across its whole
   * fleet, no type of this leg's: the band ("mainline 737/787"), and the
   * airline whose own chart counted it on `as_of`, or null for our list. */
  fleet_share: RouteFleetShare | null;
  /** Set when the odds are this leg's own departures priced on the airline's
   * own chart (chartLegShare): a Starlink plane seen flying it counts as one,
   * the types lookups found on the rest count at the chart's share among the
   * aircraft we don't name. `per` is whose chart, `as_of` its date where
   * the answer carries it. Not a type's share alone, so the row doesn't read
   * "by type". */
  flown_share: { per: string; as_of: string | null } | null;
  enough_history: boolean;
  /** The forecast: "93%", "~100%", "Not enough history". */
  odds_label: string;
  /** With a date: the flight's usual odds, where `probability` is lower because
   * no Starlink plane is down to fly it that day (oddsWithoutPlane). */
  usual_probability?: number;
  /** Beside usual_probability: why the odds are lower, in a sentence. */
  odds_note?: string;
  /** Aircraft it flies on this leg, most frequent first. */
  aircraft_types: string[];
  assignment: RouteFlightAssignment | null;
  /** The flight's answer page: dated with the board, and scoped to this leg
   * when the number flies others, so the page prints the row's figure. */
  page: string;
  /** The row in one line. */
  summary: string;
}

export interface RouteFleetShare {
  band: string;
  per: string | null;
  as_of: string | null;
}

export interface RouteFlightBoard {
  origin: string;
  destination: string;
  airline: string;
  date: string | null;
  weekday: string | null;
  /** Any nonstop seen on the pair recently. */
  nonstop: boolean;
  min_observations: number;
  flights: RouteFlightRow[];
  note: string;
  /** Present only when no table holds the origin's zone: every clock time and
   * day on the board is then UTC, and the page says so. */
  utc_times?: true;
  /** The origin's city ("St. Kitts" for SKB), where a table names it: the
   * board's "Times local to" line names the place, not the bare code. Absent
   * for a code nobody named. */
  origin_city?: string;
  /** Beside odds that rest mostly on other planes than one the airline
   * flies here by the board's day (odds-note.ts). Absent on every other board. */
  odds_note?: OddsNote;
  /** On an empty board of a pair the airline has on record: none of its
   * Starlink planes was seen on it this week, either way round. */
  starlink_unseen?: true;
}

/** One leg per flight and local day: the tail seen last, so a swap replaces it. */
function latestPerDay(legs: readonly RouteFlightLeg[]): RouteFlightLeg[] {
  const best = new Map<string, RouteFlightLeg>();
  for (const l of legs) {
    const prev = best.get(l.dep_date);
    if (!prev || outranks(l, prev)) best.set(l.dep_date, l);
  }
  return [...best.values()].sort((a, b) => a.departure_time - b.departure_time);
}

function assignmentOf(
  cfg: AirlineConfig,
  reader: ScopedReader,
  leg: RouteFlightLeg,
  zone: string | undefined,
  nowSec: number,
  rebuilt: TypeConversion | null = null
): RouteFlightAssignment {
  // A list's word stored on the listing is no check of ours, so where no
  // check can read Wi-Fi nothing on the board is marked as confirmed.
  const starlink: AssignedStarlink =
    leg.verified && !aircraftOnlySite(cfg)
      ? "verified"
      : leg.equipped
        ? "listed"
        : (rebuilt && mayBeRebuilt(rebuilt, leg)) || mayHaveStarlink(cfg, reader, leg, nowSec)
          ? "unknown"
          : "none";
  const unconfirmed =
    (starlink === "none" || starlink === "unknown") &&
    reader.getUnconfirmedListing(leg.tail_number, nowSec) !== null;
  const past = leg.departure_time <= nowSec;
  const oldRead = oldestRead(
    [{ departure_time: leg.departure_time, last_updated: leg.last_seen }],
    nowSec
  );
  const day = `${zonedWeekday(leg.departure_time, zone)} ${zonedDeparture(leg.departure_time, zone).date}`;
  return {
    date: leg.dep_date,
    departure_time: leg.departure_time,
    tail_number: leg.tail_number,
    aircraft_type: leg.aircraft_type,
    aircraft_name:
      normalizeAircraftType(leg.aircraft_type) === "unknown"
        ? null
        : aircraftName(leg.aircraft_type),
    starlink,
    ...(starlink === "listed" && verifierReadsWifi(cfg) ? { probably: true as const } : {}),
    ...(starlink === "listed" &&
    yesBasis(cfg, [leg.aircraft_type], reader.getUnfinishedTypes())?.by === "list"
      ? likelyDoubt(cfg.code, { ...leg, last_updated: leg.last_seen }, nowSec)
      : {}),
    ...(unconfirmed ? { unconfirmed: true as const } : {}),
    past,
    ...(oldRead ? { schedule_read_at: oldRead } : {}),
    label: past
      ? `${day} · ${seenNearDeparture(leg) ? "flew on" : "was assigned"} ${leg.tail_number}`
      : `${day} · ${leg.tail_number}`,
  };
}

/** Named as the new type, or flown as the old one from the new type's first
 * flight on: either may be a rebuilt plane we haven't verified. A tail our
 * checks have settled on no Starlink is not one: the flight page answers it
 * "no" from those reads (resolveTailVerdict), and so does the board. A settle
 * from before the rebuild was announced is dropped on a tail typed as the new
 * one (database.ts rebuiltUnreadNegatives), so what stands is a read of the
 * jet as it flies now. */
function mayBeRebuilt(conv: TypeConversion, leg: RouteFlightLeg): boolean {
  if (leg.settled_negative) return false;
  const family = normalizeAircraftType(leg.aircraft_type);
  return family === conv.to || (family === conv.from && leg.dep_date >= conv.firstFlight);
}

/**
 * Would the flight page say something other than no about this unlisted plane?
 * Of a United plane our checks haven't settled it gives the number's odds, and
 * the assistant's answer says that we haven't checked it. Of an Alaska one it
 * gives the odds of its type, where Alaska's own chart counts more planes with
 * Starlink than we can name (737 MAX 9s).
 */
function mayHaveStarlink(
  cfg: AirlineConfig,
  reader: ScopedReader,
  leg: RouteFlightLeg,
  nowSec: number
): boolean {
  if (leg.settled_negative) return false;
  if (cfg.flightHistoryModel) {
    return resolveTailVerdict(reader, leg.tail_number, nowSec, false).hasStarlink === null;
  }
  if (!cfg.officialTracker) return false;
  const line = reader.getAirlineTypeCount(normalizeAircraftType(leg.aircraft_type));
  return line !== null && line.connected > line.named;
}

const LANDS_ON: Partial<Record<number, string>> = {
  [-1]: " the day before",
  0: "",
  1: " the next day",
  2: " two days later",
};

/** RouteFlightRow's arrival_label for one departure. */
function landing(leg: RouteFlightLeg, zone: string | undefined): string | undefined {
  const block = leg.arrival_time === null ? 0 : leg.arrival_time - leg.departure_time;
  if (!zone || !leg.arrival_time || block < MIN_BLOCK_SEC || block > MAX_BLOCK_SEC) return;
  const landsOn = Date.parse(zonedIsoDate(leg.arrival_time, zone));
  const on = LANDS_ON[(landsOn - Date.parse(leg.dep_date)) / 86_400_000];
  return on === undefined ? undefined : `lands ${zonedClock(leg.arrival_time, zone)}${on}`;
}

interface Odds {
  probability: number | null;
  n_observations: number | null;
  n_effective: number | null;
  trend: LegTrend;
  draws: LegDraw[] | null;
  confidence: string | null;
  basis: RouteFlightRow["basis"];
  enough_history: boolean;
  odds_label: string;
  aircraft: string[] | null;
  fleet_share: RouteFleetShare | null;
  flown_share: RouteFlightRow["flown_share"];
  /** Set where the odds are lower than usual on the board's day. */
  lowered?: { usual_probability: number; odds_note: string };
  /** newRouteFields. */
  since_move?: { n_planned?: number; new_route_since?: string };
}

const NO_HISTORY: Odds = {
  probability: null,
  n_observations: 0,
  n_effective: null,
  trend: null,
  draws: null,
  confidence: null,
  basis: "flight_history",
  enough_history: false,
  odds_label: "Not enough history",
  aircraft: null,
  fleet_share: null,
  flown_share: null,
};

/**
 * The leg's odds as the dated flight page scoped to this origin and destination
 * gives them for `windowDate` (predictLeg through verdictSummary, with the
 * installs expected by a date ahead, and lower where the board is for that day
 * and no Starlink plane is down to fly the leg), or the carrier's type share
 * where there is no flight-history model.
 */
function legOdds(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  origin: string,
  destination: string,
  windowDate: string,
  /** The board is asked for `windowDate`; false for the undated board. */
  dated: boolean,
  nowSec: number,
  byChart: number | null
): Odds {
  const window = flightDateWindow(windowDate, nowSec);
  if (!window) return NO_HISTORY;
  if (cfg.flightHistoryModel) {
    if (partnerInPlaceOfOdds(reader, flightNumber, { leg: { origin, destination }, nowSec })) {
      return { ...NO_HISTORY, basis: "aircraft_type", odds_label: "Depends on aircraft" };
    }
    const leg = predictLeg(reader, flightNumber, origin, destination, nowSec);
    if (!leg) return NO_HISTORY;
    const rebuilt = oddsConversion(reader, flightNumber, origin, destination, windowDate, nowSec);
    if (rebuilt) {
      return {
        ...NO_HISTORY,
        n_observations: leg.n_observations,
        odds_label: conversionOddsLabel(rebuilt),
        aircraft: leg.aircraft,
      };
    }
    // A date ahead counts the installs expected by then, as that date's
    // flight page scoped to this leg does.
    const expected = legOddsOnDate(
      reader,
      legAsPrediction(leg),
      flightNumber,
      origin,
      destination,
      window.daysOut,
      nowSec
    );
    const { pred, unassigned }: LegDayOdds<Prediction> = dated
      ? oddsWithoutPlane(
          reader,
          expected,
          flightNumber,
          [{ origin, destination }],
          windowDate,
          nowSec
        )
      : { pred: expected };
    const s = verdictSummary({
      kind: "prediction",
      window,
      normalized: flightNumber,
      pred,
      fr24Error: false,
    });
    const p = s.probability ?? leg.probability;
    const history = leg.basis === "leg_history";
    return {
      probability: p,
      n_observations: s.observations,
      n_effective: history ? leg.n_effective : null,
      trend: leg.trend,
      draws: predictLegDraws(reader, flightNumber, origin, destination, nowSec),
      confidence: pred.confidence,
      basis: history ? "flight_history" : "aircraft_type",
      enough_history: history,
      odds_label: history ? probLabel(p) : `~${flightLabel(p, s.observations)}`,
      aircraft: leg.aircraft,
      fleet_share: null,
      flown_share: null,
      since_move: newRouteFields(leg),
      ...(unassigned
        ? {
            lowered: {
              usual_probability: unassigned.usual,
              odds_note: unassignedNote(unassigned, cfg.shortName),
            },
          }
        : {}),
    };
  }
  const answer = carrierPrediction(cfg, reader, flightNumber, {
    onLeg: (o, d) => normalizeAirportCode(o) === origin && normalizeAirportCode(d) === destination,
    route: { origin, destination },
  });
  const s = verdictSummary({
    kind: "no_model",
    window,
    normalized: flightNumber,
    answer,
    fr24Error: false,
  });
  if (byChart !== null) {
    return {
      probability: byChart,
      n_observations: s.observations,
      n_effective: null,
      trend: null,
      draws: null,
      confidence: s.confidence,
      basis: "aircraft_type",
      enough_history: true,
      odds_label: byChart > 0 ? approxShare(byChart) : "None",
      aircraft: null,
      fleet_share: null,
      flown_share: null,
    };
  }
  return {
    probability: s.probability,
    n_observations: s.observations,
    n_effective: null,
    trend: null,
    draws: null,
    confidence: s.confidence,
    basis: "aircraft_type",
    enough_history: s.probability !== null,
    odds_label: s.probability === null ? "Depends on aircraft" : approxShare(s.probability),
    aircraft: null,
    fleet_share: fleetShare(cfg, answer),
    flown_share: s.probability === null ? null : flownShare(cfg, answer),
  };
}

/** The number's own departures priced on the airline's chart, where that is
 * the answer (sightedAnswer, the only answer read from logged departures). */
function flownShare(cfg: AirlineConfig, answer: CarrierPrediction): RouteFlightRow["flown_share"] {
  if (answer.kind !== "penetration" && answer.kind !== "no_model") return null;
  if (answer.aircraft?.basis !== "logged") return null;
  const asOf =
    answer.aircraft.count?.asOf ??
    (answer.kind === "penetration" && !answer.pen.synthetic ? answer.pen.chart?.asOf : null);
  return { per: cfg.shortName, as_of: asOf ?? null };
}

/** The band's fleet-wide share, where that is the whole answer. A fixed band
 * (every E175 has Starlink) is its type's answer, and reads as one. */
function fleetShare(cfg: AirlineConfig, answer: CarrierPrediction): RouteFleetShare | null {
  if (!isBandShare(answer) || answer.kind !== "penetration" || answer.pen.synthetic) return null;
  const chart = answer.pen.chart;
  return {
    band: bandLabel(answer.sf.label),
    per: chart ? cfg.shortName : null,
    as_of: chart?.asOf ?? null,
  };
}

/**
 * A leg's odds from its own departures (sightedLegShare), the rule the flight
 * answer prices the number by: how often a Starlink plane flew it, and the
 * types lookups found on the rest at the airline's own chart (Alaska's
 * mainline: 737-9 MAX 24 of 80, 737-800 none). Null, leaving the flight's own
 * answer, for a fixed band or a leg whose departures give no estimate.
 */
function chartLegShare(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  origin: string,
  destination: string,
  nowSec: number
): { share: number; asOf: string } | null {
  if (!cfg.officialTracker || cfg.flightHistoryModel) return null;
  return sightedLegShare(
    cfg,
    reader,
    flightNumber,
    (o, d) => normalizeAirportCode(o) === origin && normalizeAirportCode(d) === destination,
    nowSec * 1000
  );
}

/** A row's answer page: the board's date, and this leg's scope for a number
 * that also flies other pairs, whose undated page would print another figure. */
function flightPage(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  origin: string,
  destination: string,
  date: string | null,
  nowSec: number
): string {
  const base = `/check-flight/${flightNumber}${date ? `/${date}` : ""}`;
  const here = `${origin}-${destination}`;
  // An airline priced by its chart answers a scoped page from that leg's
  // logged departures alone, so any other pair the log holds, flown or to come.
  const elsewhere = cfg.flightHistoryModel
    ? flownPairs(reader, flightNumber, nowSec).some((p) => p !== here)
    : !!cfg.officialTracker &&
      reader
        .getLoggedAircraft(buildAirlineFlightNumberVariants(cfg, flightNumber))
        .some(
          (r) =>
            `${normalizeAirportCode(r.departure_airport)}-${normalizeAirportCode(r.arrival_airport)}` !==
            here
        );
  return elsewhere ? `${base}?${new URLSearchParams({ origin, destination })}` : base;
}

const tally = (draws: readonly LegDraw[]): RouteFlightTally => ({
  flights: draws.length,
  starlink: draws.filter((d) => d.equipped).length,
});

const WEEK_SEC = 7 * DAY_SEC;

/** The odds' departures in seven-day spans ending now, and the latest few. Dates are origin-local. */
export function legHistory(
  draws: readonly LegDraw[],
  zone: string | undefined,
  nowSec: number,
  unverified: ReadonlySet<string> = new Set(),
  isOpen: (tail: string) => boolean = () => false
): RouteFlightHistory {
  const localDate = (t: number) => (zone ? zonedIsoDate(t, zone) : isoDateDaysAgo(0, t));
  const from = nowSec - HISTORY_WEEKS * WEEK_SEC;
  const weeks = Array.from({ length: HISTORY_WEEKS }, (_, i) => ({
    start: localDate(from + i * WEEK_SEC),
    flights: 0,
    starlink: 0,
  }));
  const past = draws.filter((d) => d.t <= nowSec && d.t > from);
  for (const d of past) {
    const w = weeks[HISTORY_WEEKS - 1 - Math.floor((nowSec - d.t) / WEEK_SEC)];
    if (!w) continue;
    w.flights++;
    if (d.equipped) w.starlink++;
  }
  return {
    weeks,
    recent: past
      .slice(-HISTORY_RECENT)
      .reverse()
      .map((d) => ({
        date: localDate(d.t),
        tail: d.tail,
        type: d.type ? aircraftName(d.type) : null,
        starlink: d.equipped,
        ...(d.equipped && unverified.has(d.tail) ? { probably: true as const } : {}),
        ...(!d.equipped && isOpen(d.tail) ? { unconfirmed: true as const } : {}),
        ...(d.assigned ? { assigned: true as const } : {}),
      })),
    last_14_days: tally(past.filter((d) => d.t > nowSec - TREND_RECENT_DAYS * DAY_SEC)),
    window: tally(past),
  };
}

/** Display names of the types logged on the leg, most frequent first. */
function loggedTypes(days: readonly RouteFlightLeg[]): string[] {
  const counts = new Map<string, number>();
  for (const d of days) {
    if (!d.aircraft_type) continue;
    const name = aircraftName(d.aircraft_type);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([name]) => name);
}

/** What a row is ranked on: the assigned plane when there is one, else the odds. */
export function rankOdds(r: RouteFlightRow): number {
  const a = r.assignment;
  if (a && !a.past && a.starlink !== "unknown") return a.starlink === "none" ? 0 : 1;
  return r.probability ?? -1;
}

/**
 * Among a chosen day's Starlink planes the surest come first: one whose row
 * says a plain "Starlink" (0), one of a type swapped too often this far ahead
 * for the flight's own page to say a plain yes (1, yesAhead's `unsure`, by hours
 * from an old read where the page counts from one), one that is only
 * "Probably" or "Likely" (2). By the row's word, as an Alaska E175
 * is a plain yes by its type and no Alaska plane is "verified" on its site.
 * A flight with no plane yet but odds of 100% ranks level with them on
 * rankOdds, and follows (3): boardOrder says planes first, then odds. Within
 * a step they stay in order of time. Ranked by the exact share, the first
 * flight changed on 36% of the next day's lists of 29 Dec 2026, by one point
 * at the median, and the times jumped about for nothing a reader sees.
 */
export function planeDoubt(airline: string, r: RouteFlightRow, nowSec: number): number {
  const a = r.assignment;
  if (!a || !onStarlinkPlane(r)) return 3;
  if (a.probably || a.likely) return 2;
  const read = { ...a, last_updated: a.schedule_read_at };
  return yesAhead(airline, [read], nowSec)?.unsure ? 1 : 0;
}

function summaryOf(r: Omit<RouteFlightRow, "summary">): string {
  // A chart that counts none of the type connected labels the row "None":
  // "None Starlink odds" read as a slip, so it says "No Starlink".
  const said = r.odds_label === "None" ? "No Starlink" : `${r.odds_label} Starlink odds`;
  const odds =
    r.probability === null
      ? `${r.odds_label}.`
      : r.odds_note
        ? `${said} that day. ${r.odds_note}`
        : r.basis === "flight_history"
          ? `${said} from ${recentFlights(r).replaceAll("\u00a0", " ")}.`
          : r.fleet_share
            ? `${said} across the ${fleetLabel(r.fleet_share)}.`
            : r.flown_share
              ? `${said} from ${flownLabel(r.flown_share)}.`
              : `${said} by aircraft type.`;
  if (r.not_seen_since && r.departure_label)
    return `${odds} ${r.departure_label.replace(/^./, (c) => c.toUpperCase())}.`;
  const a = r.assignment;
  if (!a) return odds;
  return `${odds} ${a.label} · ${assignedWords(a)}.`;
}

/**
 * An airline route page's rule for search: both ends placed by hand, and a
 * flight on the board or one flown this week. An end only the register holds
 * is a place no table names, or only under a name nobody checked; an empty
 * board nobody flew this week is a thin page (the sitemap's rule both ways).
 * The page reads it, and so does every answer that names the page
 * (answer-page.ts), which passes no board: a pair that indexes only on the
 * day's board is skipped rather than built for every answer.
 */
export function routePageIndexable(
  reader: ScopedReader,
  origin: string,
  destination: string,
  board: Pick<RouteFlightBoard, "flights"> | null = null
): boolean {
  return (
    isHandPlacedAirportPair(origin, destination) &&
    ((board?.flights.length ?? 0) > 0 || reader.routeIsRecent(origin, destination))
  );
}

/** What a row says of a number that may only be pausing, for "not seen since". */
const MAY_RETURN = "last seen";

/** Whether the board says by `today` that a row's number has left the route:
 * not one that may only be pausing, nor one that goes elsewhere from a day
 * ahead. */
export const hasLeft = (r: RouteFlightRow, today: string): boolean =>
  r.not_seen_since !== null &&
  (r.on_another_route_since
    ? r.on_another_route_since <= today
    : !r.departure_label?.startsWith(MAY_RETURN));

/** Where a number has gone from a leg: the day it last flew it, what a list
 * says in place of its time, and the day of the airline's move that took it
 * away, where one did (legLeftAt); null while it flies the leg. `next`: a
 * departure there is planned. */
export interface GoneFromLeg {
  last: string;
  label: string;
  movedOn?: string;
}

export function goneFromLeg(
  cfg: AirlineConfig,
  reader: ScopedReader,
  fn: string,
  origin: string,
  destination: string,
  { next, date, nowSec }: { next: boolean; date: string | null; nowSec: number }
): GoneFromLeg | null {
  const zone = airportTimezone(origin);
  const localDate = (t: number) => (zone ? zonedIsoDate(t, zone) : isoDateDaysAgo(0, t));
  const stopped =
    cfg.flightHistoryModel && !next ? legStoppedAt(reader, fn, origin, destination, nowSec) : null;
  if (stopped) {
    const last = localDate(stopped.last);
    return {
      last,
      label: `${stopped.mayReturn ? MAY_RETURN : "not seen since"} ${monthDay(last)}`,
    };
  }
  // Before the day of a move it may still have a departure planned here.
  const left = legLeftAt(reader, fn, origin, destination, date, nowSec);
  return (
    left && {
      last: localDate(left.last),
      label: `on another route ${left.day > localDate(nowSec) ? "from" : "since"} ${monthDay(left.day)}`,
      movedOn: left.day,
    }
  );
}

/** goneFromLeg for the numbers of a pair, as its board tells them today: for a
 * list of its flights that isn't the board. */
export function goneFromPair(
  cfg: AirlineConfig,
  reader: ScopedReader,
  origin: string,
  destination: string,
  nowSec: number = unixNow()
): (fn: string) => GoneFromLeg | null {
  const { legsByFlight } = routeBoardFlights(reader, origin, destination, nowSec);
  return (fn) => {
    const next = latestPerDay(legsByFlight.get(fn) ?? []).some((d) => d.departure_time > nowSec);
    return goneFromLeg(cfg, reader, fn, origin, destination, { next, date: null, nowSec });
  };
}

export function buildRouteFlightBoard(
  cfg: AirlineConfig,
  reader: ScopedReader,
  origin: string,
  destination: string,
  opts: { date?: string | null; nowSec?: number } = {}
): RouteFlightBoard {
  const nowSec = opts.nowSec ?? unixNow();
  const date = opts.date && routeBoardDateOk(opts.date, nowSec) ? opts.date : null;
  const zone = airportTimezone(origin);
  const landingZone = airportTimezone(destination);
  const originCity = airportCity(origin);
  const weekday = date ? zonedWeekday(Date.parse(`${date}T12:00:00Z`) / 1000, "UTC") : null;

  const { legsByFlight, sightings } = routeBoardFlights(reader, origin, destination, nowSec);
  const numbers = new Set<string>([...legsByFlight.keys(), ...sightings.keys()]);
  // A flight cancelled on the board's day is none of its flights.
  for (const c of date ? reader.getCancelledOn(date) : []) {
    if (c.departure_airport !== origin || c.arrival_airport !== destination) continue;
    numbers.delete(slotFlightKey(c.flight_number, c.airline) ?? c.flight_number);
  }

  const localDate = (t: number) => (zone ? zonedIsoDate(t, zone) : isoDateDaysAgo(0, t));
  const today = localDate(nowSec);
  const unverified = reader.getUnverifiedTails();
  const unread = reader.getUnreadUntypedTails();
  const isOpen = (tail: string) =>
    unread.has(tail) || reader.getUnconfirmedListing(tail, nowSec) !== null;
  const rebuilt =
    conversionsFor(cfg.code).find((c) => onConversionRoute(c, origin, destination)) ?? null;
  let chartDate: string | null = null;
  const rows: Array<RouteFlightRow & { minutes: number }> = [];
  for (const fn of numbers) {
    const days = latestPerDay(legsByFlight.get(fn) ?? []);
    const upcoming = days.find((d) => d.departure_time > nowSec);
    const newest = upcoming ?? days.at(-1);
    const clock = newest ? zonedClock(newest.departure_time, zone) : null;
    const gone = goneFromLeg(cfg, reader, fn, origin, destination, {
      next: !!upcoming,
      date,
      nowSec,
    });
    const departureLabel = gone
      ? gone.label
      : !newest
        ? null
        : days.length >= USUAL_TIME_DAYS
          ? `usually ${clock}`
          : newest.departure_time > nowSec
            ? `next ${clock}`
            : `last seen ${clock}`;
    const lands = newest && zone && !gone ? landing(newest, landingZone) : undefined;
    const past = legWeekdays(reader, fn, origin, destination, nowSec);
    const weekdays = [
      ...new Set([
        ...days.map((d) => zonedWeekday(d.departure_time, zone)),
        ...[...past].flatMap(([day, seen]) => (seen ? [day] : [])),
      ]),
    ];
    // Last week's weekdays promise nothing of a number that no longer flies.
    const operates =
      weekday === null || days.length === 0 || gone
        ? null
        : weekdays.includes(weekday) || (past.get(weekday) ?? null);

    const shown = date
      ? days.find((d) => d.dep_date === date && !d.withdrawn)
      : days.find(
          (d) => d.departure_time > nowSec && d.departure_time <= nowSec + DEPARTURE_WINDOW_SEC
        );
    const assignment = shown ? assignmentOf(cfg, reader, shown, zone, nowSec, rebuilt) : null;
    const chart = chartLegShare(cfg, reader, fn, origin, destination, nowSec);
    if (chart) chartDate = chart.asOf;
    const odds = legOdds(
      cfg,
      reader,
      fn,
      origin,
      destination,
      date ?? today,
      date !== null,
      nowSec,
      chart?.share ?? null
    );
    const row: Omit<RouteFlightRow, "summary"> = {
      flight_number: fn,
      typical_departure: clock,
      departure_label: departureLabel,
      ...(lands ? { arrival_label: lands } : {}),
      weekdays,
      departures_logged: days.length,
      // Two logged days, or a leg history of its own, as route answers read
      // it (establishedOnLeg). The route cache's count only speaks for a
      // number the log never caught: it re-stamps one departure many times.
      established:
        establishedOnLeg(reader, fn, origin, destination, days.length, nowSec) ||
        (days.length === 0 && (sightings.get(fn) ?? 0) >= 2),
      not_seen_since: gone?.last ?? null,
      ...(gone?.movedOn ? { on_another_route_since: gone.movedOn } : {}),
      operates_on_date: operates,
      probability: odds.probability,
      n_observations: odds.n_observations,
      ...odds.since_move,
      n_effective: odds.n_effective,
      trend: odds.trend,
      history: odds.draws?.length ? legHistory(odds.draws, zone, nowSec, unverified, isOpen) : null,
      confidence: odds.confidence,
      basis: odds.basis,
      enough_history: odds.enough_history,
      odds_label: odds.odds_label,
      ...odds.lowered,
      fleet_share: odds.fleet_share,
      flown_share:
        chart && odds.probability === chart.share
          ? { per: cfg.shortName, as_of: chart.asOf }
          : odds.flown_share,
      aircraft_types: odds.aircraft ?? loggedTypes(days),
      assignment,
      page: flightPage(cfg, reader, fn, origin, destination, date, nowSec),
    };
    rows.push({
      ...row,
      summary: summaryOf(row),
      minutes: newest ? zonedMinutes(newest.departure_time, zone) : DAY_SEC,
    });
  }

  // With no day chosen each row's next plane is for its own day: no order for them.
  const doubt = (r: RouteFlightRow) => (date ? planeDoubt(cfg.code, r, nowSec) : 0);
  rows.sort(
    (a, b) =>
      rankGroup(a) - rankGroup(b) ||
      rankOdds(b) - rankOdds(a) ||
      doubt(a) - doubt(b) ||
      a.minutes - b.minutes ||
      a.flight_number.localeCompare(b.flight_number)
  );

  // On a chosen day, a row with a plane assigned answers from that plane, not
  // from the odds. With no day chosen its odds stand for every other date.
  const byOdds = rows.filter(
    (r) => r.probability !== null && !r.not_seen_since && !(date && r.assignment)
  );
  const oddsNote = routeOddsNote(
    cfg,
    reader,
    byOdds.map((r) => r.flight_number),
    origin,
    destination,
    date,
    nowSec
  );
  const bases = new Set(rows.map((r) => r.basis));
  const recent = "recent flights, the latest counting most";
  const source =
    bases.size === 2
      ? `${recent}, and aircraft type`
      : bases.has("aircraft_type")
        ? rows.some((r) => r.flown_share)
          ? "aircraft type and the flights' own recent departures"
          : "aircraft type"
        : recent;
  return {
    origin,
    destination,
    airline: cfg.shortName,
    date,
    weekday,
    nonstop: numbers.size > 0,
    min_observations: ROUTE_BOARD_MIN_OBSERVATIONS,
    flights: rows.map(({ minutes: _, ...r }) => r),
    note: chartDate
      ? `Odds come from ${source}; by type, from ${cfg.shortName}'s own chart (${formatFactDate(chartDate)}). Planes can be swapped before departure.`
      : `Odds come from ${source}. Planes can be swapped before departure.`,
    ...(zone ? {} : { utc_times: true as const }),
    ...(originCity ? { origin_city: originCity } : {}),
    ...(oddsNote ? { odds_note: oddsNote } : {}),
    ...(rows.length === 0 && starlinkUnseenOnPair(reader, origin, destination, nowSec)
      ? { starlink_unseen: true as const }
      : {}),
  };
}
