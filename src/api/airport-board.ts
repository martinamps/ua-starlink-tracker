/**
 * "Which flights from this airport have Starlink?": the model behind
 * /routes/{airport}. The next 48 hours of departures on equipped planes (the
 * airport's slice of what /routes counts), grouped by destination, plus what
 * Starlink planes flew from here over the last few days.
 *
 * Served from the DB only. It prints counts and never a share of the
 * airport's departures: the schedule tables hold Starlink planes alone, and
 * the one stored record of every departure (the DOT census) is months old,
 * which moves an airport's total by a quarter or more between seasons.
 */

import { datedCount, noScheduleNote, oldListNote } from "../airlines/ahead-shares";
import { aircraftName } from "../airlines/aircraft-families";
import { TITLE_MAX } from "../airlines/aircraft-pages";
import { listed, typeGapSentences } from "../airlines/published-count";
import type { AirlineConfig } from "../airlines/registry";
import { aircraftOnlySite } from "../airlines/starlink-basis";
import { fmt, monthDay, zonedDeparture } from "../components/ui/format";
import { doubtNote, partDoubt, sharedDoubt } from "../components/ui/listed-doubt";
import { type AirportHistory, countOnLocalDay, nextLocalDay } from "../database/airports";
import type { ScopedReader } from "../database/reader";
import { DEPARTURE_WINDOW_HOURS, unixNow } from "../database/sql/windows";
import { airportWithCode } from "../utils/airport-places";
import { isRetiredAirportCode } from "../utils/airport-renames";
import { airportLocalDate, airportTimezone, isHandPlacedAirport } from "../utils/airport-tz";
import { article } from "../utils/grammar";
import { AIRPORT_RANK_MIN_DEPARTURES } from "./airport-ranking";
import { listedDoubtOf } from "./listed-doubt";

/**
 * An airport page indexes, and joins the sitemap, once Starlink planes have
 * flown this many departures from it over the history span (two a day). Below
 * that the page is a line or two that changes with one aircraft swap: useful
 * to the visitor a route page sent, not worth a search result.
 */
export const AIRPORT_INDEX_MIN_DEPARTURES = 12;

/** Rows in the chronological list; the rest are under their destination. */
export const AIRPORT_NEXT_DEPARTURES = 10;

export interface AirportBoardDeparture {
  flight_number: string;
  destination: string;
  departure_time: number;
  /** "Mon, Nov 23" and "8:15 AM CST", local to the airport. */
  day: string;
  time: string;
  tail_number: string;
  /** Display name ("737 MAX 8"), null when the type is unknown. */
  aircraft: string | null;
  /** "verified": Starlink confirmed on that plane; "listed": listed as installed. */
  starlink: "verified" | "listed";
  /** Listed, where our own checks could have verified it and haven't. */
  probably?: true;
  /** Listed, where our list alone counts the plane and no check can confirm it. */
  likely?: true;
  /** Beside `likely`: too far ahead for the flight's own page to say that. */
  planned?: true;
  /** A partner flies it (Hawaiian, on an Alaska number): no page for the plane here. */
  partner?: true;
}

export interface AirportBoardDestination {
  destination: string;
  /** Departures on Starlink planes in the window, soonest first. */
  departures: AirportBoardDeparture[];
  /** Flown by Starlink planes over the history span. */
  recent: number;
  /** /route-planner/{airport}/{destination} serves. */
  linkable: boolean;
}

export interface AirportBoard {
  airport: string;
  /** The city and airport beside the code, "Chicago O'Hare (ORD)"; the code
   * alone for an airport we hold no name for. */
  place: string;
  /** False for an airport with no mapped timezone: its times print in UTC,
   * and the page has to say so. */
  localTimes: boolean;
  /** Short airline name ("United"). */
  airline: string;
  windowHours: number;
  /** Every Starlink departure in the window, soonest first. */
  departures: AirportBoardDeparture[];
  /** Most window departures first, then most flown lately. */
  destinations: AirportBoardDestination[];
  /** Departures Starlink planes flew from here over the last `days` days, or
   * over the `days` up to `until` ("Dec 25") where the schedule is old. */
  history: {
    days: number;
    starlink: number;
    until?: string;
    /** Our schedule was silent on some of those days: more may have flown. */
    gap?: true;
  };
  /** Where the schedule was last read too long ago to count flights as of now:
   * when, and the note its flights take. What is listed is what is left of it. */
  old?: { read: number; note: string };
  /**
   * The airport's local today (YYYY-MM-DD): Starlink departures that already
   * left, those in `departures` still to leave on it, their sum, and where the
   * sum puts the airport among those ranked on /routes (null under the
   * ranking's minimum). Null for an airport with no mapped timezone, and where
   * our schedule doesn't cover the whole day: an old one, or one back from a
   * silence that day.
   */
  today: {
    date: string;
    left: number;
    toGo: number;
    departures: number;
    rank: number | null;
    ranked: number;
  } | null;
  /** The airport's local tomorrow and the departures in `departures` on it. */
  tomorrow: { date: string; departures: number } | null;
  /**
   * Types the airline's own chart counts with Starlink beyond the planes we
   * name (Alaska's 737 MAX 9s): their departures can't be on this board, so
   * its counts are a floor and its "none" only covers the planes we name.
   * Null where the named planes cover the chart, or there is no chart.
   */
  unnamed: { sentence: string; types: string[] } | null;
  indexable: boolean;
}

/** The chart's types we can't name by tail, as the page words them. */
function unnamedTypes(cfg: AirlineConfig, reader: ScopedReader): AirportBoard["unnamed"] {
  const gaps = reader.getProgrammeHeadline()?.chartGaps;
  const sentence = gaps ? typeGapSentences(cfg, gaps) : null;
  if (!gaps || !sentence) return null;
  return { sentence, types: gaps.types.map((t) => aircraftName(t.family)) };
}

export function buildAirportBoard(
  cfg: AirlineConfig,
  reader: ScopedReader,
  airport: string,
  nowSec = unixNow()
): AirportBoard {
  const zone = airportTimezone(airport);
  const doubtOf = listedDoubtOf(cfg, reader, nowSec);
  const departures: AirportBoardDeparture[] = reader
    .getAirportStarlinkDepartures(airport)
    .filter((d) => d.departure_time >= nowSec)
    .map((d) => {
      const at = zonedDeparture(d.departure_time, zone);
      return {
        flight_number: d.flight_number,
        destination: d.destination,
        departure_time: d.departure_time,
        day: at.day,
        time: at.time,
        tail_number: d.tail_number,
        aircraft: d.aircraft_type ? aircraftName(d.aircraft_type) : null,
        starlink: d.verified && !aircraftOnlySite(cfg) ? "verified" : "listed",
        ...doubtOf(d),
        ...(d.airline !== cfg.code ? { partner: true as const } : {}),
      };
    });

  const oldRead = reader.getOldScheduleRead(nowSec);
  const history = reader.getAirportHistory();
  const flown = history.airports.get(airport);
  const recent = new Map((flown?.destinations ?? []).map((d) => [d.destination, d.starlink]));

  const byDestination = new Map<string, AirportBoardDeparture[]>();
  for (const d of departures) {
    const list = byDestination.get(d.destination);
    if (list) list.push(d);
    else byDestination.set(d.destination, [d]);
  }
  const destinations: AirportBoardDestination[] = [
    ...new Set([...byDestination.keys(), ...recent.keys()]),
  ]
    .map((destination) => {
      const inWindow = byDestination.get(destination) ?? [];
      return {
        destination,
        departures: inWindow,
        recent: recent.get(destination) ?? 0,
        // A pair in the schedule always serves; one only the log holds may not.
        linkable: inWindow.length > 0 || reader.routeHasData(airport, destination),
      };
    })
    .sort(
      (a, b) =>
        b.departures.length - a.departures.length ||
        b.recent - a.recent ||
        a.destination.localeCompare(b.destination)
    );

  const partDay = oldRead !== undefined || reader.todayHasGap(nowSec);
  const todayDate = partDay ? null : airportLocalDate(airport, nowSec);
  const tomorrowDate = partDay ? null : nextLocalDay(airport, nowSec);

  return {
    airport,
    place: airportWithCode(airport),
    localTimes: Boolean(zone),
    airline: cfg.shortName,
    windowHours: DEPARTURE_WINDOW_HOURS,
    departures,
    destinations,
    history: {
      days: history.days,
      starlink: flown?.starlink ?? 0,
      ...(oldRead ? { until: monthDay(new Date(history.to * 1000).toISOString()) } : {}),
      ...(history.beforeSilence ? { gap: true as const } : {}),
    },
    ...(oldRead
      ? {
          old: {
            read: oldRead,
            note: oldListNote(departures[0]?.departure_time ?? nowSec, oldRead, nowSec),
          },
        }
      : {}),
    today: todayDate
      ? todayStanding(reader, airport, todayDate, {
          left: countOnLocalDay(
            airport,
            todayDate,
            reader.getStarlinkDeparturesLeft(airport, nowSec)
          ),
          toGo: countOnLocalDay(airport, todayDate, departures),
        })
      : null,
    tomorrow: tomorrowDate
      ? { date: tomorrowDate, departures: countOnLocalDay(airport, tomorrowDate, departures) }
      : null,
    unnamed: unnamedTypes(cfg, reader),
    indexable: meetsIndexBar(airport, history),
  };
}

/**
 * Today's count with its place among the ranked airports. The rank is read
 * off the other airports' counts, so it agrees with this page's own number
 * even when the shared ranking was built a minute earlier.
 */
function todayStanding(
  reader: ScopedReader,
  airport: string,
  date: string,
  { left, toGo }: { left: number; toGo: number }
): NonNullable<AirportBoard["today"]> {
  const departures = left + toGo;
  const others = reader
    .getAirportDayCounts()
    .filter((c) => c.airport !== airport && c.today.departures >= AIRPORT_RANK_MIN_DEPARTURES);
  const ranks = departures >= AIRPORT_RANK_MIN_DEPARTURES;
  return {
    date,
    left,
    toGo,
    departures,
    rank: ranks ? others.filter((c) => c.today.departures > departures).length + 1 : null,
    ranked: others.length + (ranks ? 1 : 0),
  };
}

/**
 * Enough Starlink departures flown, from an airport someone placed by hand:
 * a page titled with the register's unchecked name, or with a bare code, is
 * served but not offered to search (isHandPlacedAirport says why).
 */
const meetsIndexBar = (airport: string, history: AirportHistory) =>
  isHandPlacedAirport(airport) &&
  // A retired code (PBI) has its page under the code now (DJT).
  !isRetiredAirportCode(airport) &&
  Math.max(
    history.airports.get(airport)?.starlink ?? 0,
    history.beforeSilence?.get(airport) ?? 0
  ) >= AIRPORT_INDEX_MIN_DEPARTURES;

/**
 * Does this airport's page index? The page's own rule, read off the memoised
 * history first so a thin airport costs no query.
 */
export function airportIndexes(reader: ScopedReader, airport: string): boolean {
  return meetsIndexBar(airport, reader.getAirportHistory()) && reader.airportHasData(airport);
}

/** Airports whose page indexes: the sitemap's list, by the page's own rule. */
export function indexableAirports(reader: ScopedReader): string[] {
  const { airports, beforeSilence } = reader.getAirportHistory();
  return [...new Set([...airports.keys(), ...(beforeSilence?.keys() ?? [])])]
    .filter((airport) => airportIndexes(reader, airport))
    .sort();
}

/**
 * The first `limit` of these airports, in order, whose page indexes: links
 * from an indexed page to a noindex one pass nothing. Stops checking once it
 * has enough.
 */
export function firstIndexedAirports(
  reader: ScopedReader,
  airports: Iterable<string>,
  limit: number
): string[] {
  const found: string[] = [];
  for (const airport of new Set(airports)) {
    if (found.length >= limit) break;
    if (airportIndexes(reader, airport)) found.push(airport);
  }
  return found;
}

const plural = (n: number, one: string, many = `${one}s`) => (n === 1 ? one : many);

/** A daily rate: whole above ten, one decimal below, so 0.5 a day is not "1". */
export const perDayLabel = (n: number) => fmt(n, n >= 10 ? 0 : 1);

/** The flown count, a floor where our schedule was silent on some of its days. */
export const flownCount = (n: number, { gap }: AirportBoard["history"]): string =>
  gap ? `at least ${fmt(n)}` : fmt(n);

/** The span of the flown count, as a sentence ends on it. */
export const flownSpan = ({ days, until }: AirportBoard["history"]): string =>
  until ? `in the ${days} days to ${until}` : `in the last ${days} days`;

/**
 * The page's lead: the window's count, or the plainest true thing without one.
 * With an old schedule the count is dated, and none left is no "none".
 * `destinations: false` leaves the count of destinations out, for a line that
 * has to make room.
 */
export function airportDek(board: AirportBoard, room: { destinations?: boolean } = {}): string {
  const { old, place, airline, history } = board;
  if (!old) return windowSentence(board, room);
  if (board.departures.length > 0) return `${windowSentence(board, room)} ${old.note}`;
  const unknown = noScheduleNote(`${airline} flights from ${place}`, old.read);
  return history.starlink > 0
    ? `${unknown} Starlink planes flew ${flownCount(history.starlink, history)} from here ${flownSpan(history)}.`
    : unknown;
}

/** The count of the window's departures, or that there are none. */
function windowSentence(board: AirportBoard, { destinations = true } = {}): string {
  const { place, airline, windowHours, history, unnamed } = board;
  const n = board.departures.length;
  const window = `the next ${windowHours} hours`;
  if (n > 0) {
    const m = board.destinations.filter((d) => d.departures.length > 0).length;
    const to = destinations ? `, to ${fmt(m)} ${plural(m, "destination")}` : "";
    // Planes the chart counts and we can't name may fly more, and an old
    // schedule holds only part of the window: a floor.
    const count = unnamed || board.old ? `At least ${fmt(n)}` : fmt(n);
    const all = sharedDoubt(board.departures);
    const sure = all ? `${all} ` : "";
    const some = partDoubt(board.departures);
    return `${count} ${airline} ${plural(n, "departure")} from ${place} in ${window} ${n === 1 ? `is ${sure}on a Starlink plane` : `are ${sure}on Starlink planes`}${some}${to}.`;
  }
  // A "none" can only speak for the planes we know have it, the route
  // pages' wording: the chart's unnamed planes may still fly from here.
  const plane = unnamed ? "known Starlink plane" : "Starlink plane";
  const none = `No ${plane} is assigned to ${article(airline)} ${airline} departure from ${place} in ${window}`;
  if (history.starlink > 0) {
    return `${none}. Starlink planes flew ${flownCount(history.starlink, history)} from here in the last ${history.days} days.`;
  }
  if (history.gap) return `${none}.`;
  return `${none}, and none${unnamed ? " we know of" : ""} flew from here in the last ${history.days} days.`;
}

/**
 * Why a flight may be missing from the board: the chart's sentence, then what
 * it means at this airport. Null where nothing is missing by type.
 */
export function airportUnnamedNote(board: AirportBoard): string | null {
  const { unnamed, airline, airport } = board;
  if (!unnamed) return null;
  const types = listed(unnamed.types).replace(/ and /g, " or ");
  return `${unnamed.sentence} Their departures can't be listed here, so ${article(airline)} ${airline} ${types} flight from ${airport} that isn't on this page may still have Starlink.`;
}

/**
 * The page's question as its <title>. A long place name ("Houston Bush
 * Intercontinental (IAH)") takes a shorter wording rather than a cut-off one.
 */
export function airportTitle(board: AirportBoard): string {
  const { airline, place } = board;
  return (
    [
      airportQuestion(board),
      `${airline} Flights With Starlink From ${place}`,
      `Starlink Flights From ${place}`,
    ].find((t) => t.length <= TITLE_MAX) ?? `Starlink Flights From ${board.airport}`
  );
}

/** The question the H1 asks, with the carrier, as on the route pages. */
export function airportQuestion(board: AirportBoard): string {
  return `Which ${board.airline} Flights From ${board.place} Have Starlink?`;
}

/**
 * The search snippet: the lead, and the next flight when there is one and it
 * fits whole under `max`. The destination gives up its city first, then the
 * lead its count of destinations (the page gives it), before the sentence is
 * dropped: with the longer place names four pages in five had lost the next
 * flight, and a snippet that ends mid-flight says less than the lead.
 */
export function airportMetaDescription(board: AirportBoard, max: number): string {
  const lead = windowSentence(board);
  const next = board.departures[0];
  const short = windowSentence(board, { destinations: false });
  if (board.old) {
    const { read } = board.old;
    const unknown = noScheduleNote(`${board.airline} flights from ${board.place}`, read);
    if (!next) return unknown;
    const dated = [datedCount(lead, read), datedCount(short, read)];
    // Where a long place name leaves no room for the count, the date matters more.
    return dated.find((t) => t.length <= max) ?? unknown;
  }
  if (!next) return lead;
  const sentence = (opening: string, to: string, note = doubtNote(next)) =>
    `${opening} The next is ${next.flight_number} to ${to} on ${next.day} at ${next.time}${note}.`;
  // Where the count itself says "likely" or "planned", the next flight's own
  // note repeats it, and goes before the sentence does.
  const said = /likely|planned/.test(sharedDoubt(board.departures) ?? "");
  return (
    [
      sentence(lead, airportWithCode(next.destination)),
      sentence(lead, next.destination),
      sentence(short, airportWithCode(next.destination)),
      sentence(short, next.destination),
      ...(said ? [sentence(short, next.destination, "")] : []),
    ].find((t) => t.length <= max) ?? lead
  );
}
