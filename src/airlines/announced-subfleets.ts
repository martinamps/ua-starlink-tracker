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
 * Pure: no database, no clock of its own.
 */

import { type SqlFamily, normalizeAircraftType } from "./aircraft-families";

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
