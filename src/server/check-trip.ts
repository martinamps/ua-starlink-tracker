/**
 * /check-trip: a booking's text pasted in one box, every flight in it
 * answered. The text is read in the browser (src/airlines/booking-text.ts)
 * and never reaches the server; each flight found is asked for the way the
 * site already asks for one flight. This module is the server's half: which
 * codes, names and operating codes the reader takes on this site, as plain
 * data for the page, built from the registry flight-number.ts reads.
 */
import type { TripReadRules } from "../airlines/booking-text";
import { AIRLINES, type SiteConfig, hubLookupAirlines, siteAirline } from "../airlines/registry";
import { regionalCodeAirlines } from "./typed-dead-ends";

export const CHECK_TRIP_PATH = "/check-trip";

/** Where the hub's /check-trip asks for each row: the body
 * /api/check-any-flight gives, kept out of that endpoint's counts so a
 * pasted booking's rows don't read as single flight checks (app.ts,
 * tripCheckAnswer). */
export const TRIP_CHECK_PATH = "/static/trip/check";

/**
 * What the reader takes on `site`. An airline site answers its own airline,
 * and reads every operating code its own flight check maps to it (SkyWest's
 * OO on United's: normalizeAirlineFlightNumber), so a pasted spelling lands
 * on the page the router would send it to. The other airlines the hub checks
 * are read too, so their flights are named as left out rather than missed.
 * The hub answers all of them, and maps a regional code only where it flies
 * for one airline alone, as its flight box does (readOtherNumber).
 */
export function tripReadRules(site: SiteConfig): TripReadRules {
  const own = site.scope === "ALL" ? null : siteAirline(site);
  const tracked = hubLookupAirlines();
  const airlines = own && !tracked.includes(own) ? [own, ...tracked] : tracked;
  const operators: Record<string, string> = {};
  if (own) {
    for (const code of own.carrierPrefixes) {
      if (code !== own.iata && code !== own.icao) operators[code] = own.iata;
    }
  }
  for (const [code, flyFor] of Object.entries(regionalCodeAirlines(tracked))) {
    const sole = flyFor.length === 1 ? AIRLINES[flyFor[0]] : undefined;
    if (sole && !Object.hasOwn(operators, code)) operators[code] = sole.iata;
  }
  return {
    carriers: airlines.map((a) => ({
      iata: a.iata,
      icao: a.icao,
      names: [...new Set([a.name, a.shortName])],
      answered: own === null || a === own,
      // An American airline's bookings write 05/01 as May 1; others' are read
      // either way only where the text shows which.
      ...(a.registerCountries.includes("US") ? { monthFirst: true } : {}),
    })),
    operators,
    ...(own ? { home: own.iata } : {}),
  };
}
