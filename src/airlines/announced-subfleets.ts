/**
 * Subfleets an airline has announced with Starlink on every aircraft, before
 * its own site reads them that way. United's Coastliner A321neos (subfleet
 * 21C on the community fleet sheet) arrive with Viasat and are fitted with
 * Starlink before they fly as Coastliners; United's 17 Dec 2026 release says
 * the Coastliner has Starlink and starts flying in early January 2027. Our
 * checks of united.com before then read Viasat on four of the five, and those
 * reads settled a firm "no" for flights the jets fly as Coastliners.
 *
 * So from the start of the subfleet's service, a read of another provider made
 * before it stops counting for a tail the sheet lists in the subfleet, if the
 * tail is of the subfleet's type (database.ts preServiceReadSql,
 * preServiceNegatives): it read the jet before its fit. Starlink reads count
 * whenever they were made, and reads from the service start on decide the
 * tail as any other tail's. The type is the roster's, else the listing's
 * (tailAircraftTypeSql): the sheet's code alone could sit on another type's
 * row by mistake, and would then drop that plane's true readings.
 *
 * A flight number that moves to the subfleet keeps the odds its earlier planes
 * earned until enough of its flights are on the new one. `onRoutes` names the
 * routes and days a note beside those odds may say so (subfleetOnRoutes,
 * subfleetOddsNote); the figures themselves are left alone.
 *
 * Pure: no database, no clock of its own.
 */

import { type SqlFamily, normalizeAircraftType } from "./aircraft-families";
import { formatFactDate } from "./rollout-facts";
import { onConversionRoute } from "./type-conversions";

export interface AnnouncedSubfleet {
  airline: string;
  /** The fleet sheet's subfleet code, a mainline row's first cell ("21C"). */
  code: string;
  /** The subfleet as a sentence names it ("Coastliner"). */
  name: string;
  /** The normalizeAircraftType family its aircraft are: the rule holds only
   * for tails of it, and its type page holds a section on it
   * (aircraft-type-page.tsx SubfleetSection). */
  family: SqlFamily;
  /**
   * First day it may fly passengers (YYYY-MM-DD, read as 00:00 UTC): reads of
   * another provider before it stop counting from this day on, not before.
   */
  serviceFrom: string;
  /** That day as the airline worded it. */
  serviceWords: string;
  source: { label: string; url: string; published: string };
  /** The routes it flies, for the note beside odds from other planes. */
  onRoutes: SubfleetRoutes;
}

export interface SubfleetRoutes {
  /** The type as the note names it: a booking may show the type alone. */
  typeWords: string;
  /** Airport pairs the airline named for it, flown either way (IATA). */
  routes: ReadonlyArray<readonly [string, string]>;
  /** First local date of its full schedule on them: earlier flights get no note. */
  from: string;
  /** From this day on, one of its planes must have been seen on the
   * route in the week the flight log keeps: a launch put off, or a sheet that
   * dropped the code, ends the note by itself. */
  seenFrom: string;
  /** Last day the note is given at all. By then a number's odds come
   * from the planes it flies in this schedule. */
  until: string;
}

const UA_COASTLINER: AnnouncedSubfleet = {
  airline: "UA",
  code: "21C",
  name: "Coastliner",
  family: "A321",
  // "The Coastliner may be scheduled for a small number of initial flights in
  // early January before it begins its full schedule on January 7."
  serviceFrom: "2027-01-01",
  serviceWords: "early January 2027",
  source: {
    label: "United press release (PR Newswire)",
    url: "https://www.prnewswire.com/news-releases/uniteds-new-and-exclusive-transcontinental-aircraft-takes-off-january-7-tickets-for-coastliner-on-sale-today-302971103.html",
    published: "2026-12-17",
  },
  onRoutes: {
    typeWords: "a new Airbus A321neo",
    // "between Newark/New York and Los Angeles and San Francisco"
    routes: [
      ["EWR", "LAX"],
      ["EWR", "SFO"],
    ],
    from: "2027-01-07",
    seenFrom: "2027-01-21",
    until: "2027-06-30",
  },
};

const SUBFLEETS: readonly AnnouncedSubfleet[] = [UA_COASTLINER];

export function serviceFromSec(s: AnnouncedSubfleet): number {
  return Date.parse(`${s.serviceFrom}T00:00:00Z`) / 1000;
}

/** An airline's announced subfleets of one aircraft family, in service or not. */
export function announcedSubfleets(airline: string, family: string): AnnouncedSubfleet[] {
  return SUBFLEETS.filter((s) => s.airline === airline && s.family === family);
}

/** Announced subfleets whose service has begun at `nowSec`, of every airline. */
export function subfleetsInService(nowSec: number): AnnouncedSubfleet[] {
  return SUBFLEETS.filter((s) => nowSec >= serviceFromSec(s));
}

/** The in-service subfleet a listing's sheet code names, if any, for a tail
 * of `aircraftType` (the roster's, else the listing's). */
export function subfleetInService(
  airline: string,
  code: string | null | undefined,
  aircraftType: string | null | undefined,
  nowSec: number
): AnnouncedSubfleet | null {
  if (!code) return null;
  const family = normalizeAircraftType(aircraftType);
  return (
    subfleetsInService(nowSec).find(
      (s) => s.airline === airline && s.code === code && s.family === family
    ) ?? null
  );
}

export interface SubfleetOnRoute {
  sub: AnnouncedSubfleet;
  /** The one of the asked legs it flies, as asked. */
  origin: string;
  destination: string;
  /** Today's date at that leg's origin. */
  today: string;
}

/**
 * The announced subfleet that flies one of `legs` on `day`, the flight's own
 * date, or today for an ask with no date; null before its full schedule and
 * once today is past the note's last day. `todayAt` gives the date now at an
 * airport. Dates are YYYY-MM-DD.
 */
export function subfleetOnRoutes(
  airline: string,
  legs: ReadonlyArray<{ origin: string; destination: string }>,
  day: string | null,
  todayAt: (airport: string) => string
): SubfleetOnRoute | null {
  for (const sub of SUBFLEETS) {
    if (sub.airline !== airline) continue;
    const leg = legs.find((l) => onConversionRoute(sub.onRoutes, l.origin, l.destination));
    if (!leg) continue;
    const today = todayAt(leg.origin);
    if ((day ?? today) < sub.onRoutes.from || today > sub.onRoutes.until) continue;
    return { sub, origin: leg.origin, destination: leg.destination, today };
  }
  return null;
}

/** Where a note on odds stands: under one flight's, over a list's, or in an
 * assistant tool's answer. */
export type OddsPlace = "page" | "board" | "tool";

/**
 * The note beside odds that rest mostly on other planes. It names the type
 * and whose word the Starlink is, says "some" flights, and promises nothing:
 * a traveller on another plane on the route reads it too. Under one flight's
 * odds on its "page" the reader's own question is enough. A "board" is a list,
 * where a flight already flown by the subfleet may stand beside others, and a
 * "tool" answer is quoted without the odds that "this" would point to.
 */
export function subfleetOddsNote(
  sub: AnnouncedSubfleet,
  airlineName: string,
  from: string,
  to: string,
  today: string,
  place: OddsPlace
): string {
  const { typeWords, from: start } = sub.onRoutes;
  const some = today < start ? `From ${formatFactDate(start).split(",")[0]}, some` : "Some";
  const odds = {
    page: "If yours is one, your chance is better than this.",
    board: `Odds based mostly on other planes are too low for a ${sub.name} flight.`,
    tool: `These odds are based mostly on other planes, so they're too low for a ${sub.name} flight.`,
  }[place];
  return `${some} ${from} to ${to} flights are on the ${sub.name}, ${typeWords} that ${airlineName} says has Starlink. ${odds}`;
}
