/**
 * What a traveller typed where a flight number goes, when it is not a flight
 * this host answers: an airline's name for its code, a flight of another
 * airline, a tail number read off the aircraft, a ship number, or a
 * regional airline's own number for the site's flight. Each resolves to a
 * page that already exists, or to nothing. No new address is minted here.
 */

import {
  CANONICAL_FLIGHT_PERMALINK,
  canonicalFlightFor,
  canonicalFlightInput,
  detectMarketingCarrier,
  ensureAirlinePrefix,
  flightInputRules,
  icaoCallsignToIata,
  isFlightZero,
  slotFlightKey,
  spelledOutFlight,
  stripFlightNumberZeros,
} from "../airlines/flight-number";
import {
  AIRLINES,
  type AirlineConfig,
  SITES,
  hubLookupAirlines,
  looksLikeValidTailNumber,
  siteForAirline,
} from "../airlines/registry";
import type { FlightElsewhere } from "../components/check-flight/types";
import { isContiguousUsAirport } from "../utils/airport-on-record";
import { airportTimezone } from "../utils/airport-tz";
import {
  icaoAirport,
  nDigitFlightSegment,
  readAirportCode,
  readRoutePair,
  readShipNumber,
} from "../utils/typed-route";

interface TypedFlight {
  cfg: AirlineConfig;
  flightNumber: string;
  /** The airline was typed by name, so the address is a misspelling of the coded one. */
  spelled: boolean;
}

/** The coded flight of an airline the lookup surfaces answer, from its code,
 * its own callsign or its name. Null for every other airline's flight, and
 * for flight 0. */
export function typedFlight(raw: string): TypedFlight | null {
  if (isFlightZero(raw)) return null;
  const spelled = spelledOutFlight(raw);
  if (spelled) return { ...spelled, spelled: true };
  const fn = stripFlightNumberZeros(icaoCallsignToIata(canonicalFlightInput(raw)));
  if (!CANONICAL_FLIGHT_PERMALINK.test(fn)) return null;
  const cfg = detectMarketingCarrier(fn, hubLookupAirlines());
  return cfg && fn.startsWith(cfg.iata) ? { cfg, flightNumber: fn, spelled: false } : null;
}

/** The flight's page on its airline's own live site, when that site has one. */
export function checkPageFor(flight: TypedFlight, date: string | null): string | null {
  const site = siteForAirline(flight.cfg.code, true);
  if (!site?.features.checkFlightPage) return null;
  return `https://${site.canonicalHost}/check-flight/${flight.flightNumber}${date ? `/${date}` : ""}`;
}

/** Where another airline's flight is answered, seen from a single-airline
 * site: its own live tracker by name, else the hub's answer without naming it
 * (a tenant never names an airline whose site is not public). */
export function flightElsewhere(flight: TypedFlight, date: string | null): FlightElsewhere {
  const page = checkPageFor(flight, date);
  const hub = `https://${SITES.airline.canonicalHost}/check-flight/${flight.flightNumber}`;
  return page
    ? {
        kind: "sister",
        href: page,
        label: `Check ${flight.flightNumber} on the ${flight.cfg.shortName} Starlink Tracker`,
      }
    : { kind: "hub", href: date ? `${hub}/${date}` : hub, label: "all-airlines site" };
}

/** The airlines we track, for a flight of one we don't. */
export function trackedAirlinesLink(): FlightElsewhere {
  return {
    kind: "airlines",
    href: `https://${SITES.airline.canonicalHost}/airlines`,
    label: "See the airlines we track",
  };
}

/** A registration as typed, uppercased. The leading letter is required: bare
 * digits where a flight goes are a flight number. */
export function typedTail(raw: string): string | null {
  const tail = raw.trim().toUpperCase();
  return looksLikeValidTailNumber(tail) ? tail : null;
}

/** A code, callsign or name and a short number: some airline's flight. */
export function looksLikeAFlight(raw: string): boolean {
  const fn = canonicalFlightInput(raw);
  return (
    /^[A-Z]{3,}\d{1,4}$/.test(fn) || CANONICAL_FLIGHT_PERMALINK.test(stripFlightNumberZeros(fn))
  );
}

/** Digits alone where a flight goes, completed with the site's own code the
 * way the search form completes them. Null unless that is a real permalink,
 * and for zeros alone: no airline flies flight 0, so "0" is no flight's hop. */
export function bareDigitsFlight(pinned: AirlineConfig, raw: string): string | null {
  return /^0*[1-9]\d*$/.test(canonicalFlightInput(raw))
    ? canonicalFlightFor(flightInputRules(pinned), raw)
    : null;
}

/** Five digits, bare or behind the site's code: too long for a flight number,
 * and the shape of a tail number read without its N (UA39450 for N39450).
 * Returns the digits for the tail lookup, null for any other shape. */
export function longNumberDigits(pinned: AirlineConfig, raw: string): string | null {
  const fn = canonicalFlightInput(raw);
  const digits = fn.startsWith(pinned.iata) ? fn.slice(pinned.iata.length) : fn;
  return /^\d{5}$/.test(digits) ? digits : null;
}

/** Codes travellers type for an airline's own: United read as "US". A code
 * that is some airline's own (U2 is easyJet's, so U268 is a real flight) never
 * goes here. Only the site's own airline is ever suggested. */
const LOOKALIKE_CODES: Readonly<Record<string, readonly string[]>> = { UA: ["US"] };

/** The site's own flight a look-alike code most likely meant (US852 → UA852),
 * offered as a link, never a redirect: the typed code could be meant as typed. */
export function lookalikeFlight(pinned: AirlineConfig, raw: string): string | null {
  const fn = canonicalFlightInput(raw);
  for (const code of LOOKALIKE_CODES[pinned.iata] ?? []) {
    const m = fn.match(/^([A-Z]+)(\d{1,4})$/);
    if (m && m[1] === code) return canonicalFlightFor(flightInputRules(pinned), m[2]);
  }
  return null;
}

/** An airport-shaped code that is an airport on record, as its IATA code: a
 * four-letter code only where it is a real ICAO spelling (icaoAirport), so
 * PATH is no Athens and PHOG is Kahului. */
function knownAirport(code: string): string | null {
  const iata = icaoAirport(code, isContiguousUsAirport);
  return iata && airportTimezone(iata) ? iata : null;
}

/** Two airport codes as people type a route (IADLAX, IAD-LAX, "iad to lax",
 * "KIAD KLAX", IAD/LAX), each one an airport on record. The caller still
 * checks the pair is flown. */
export function typedAirportPair(raw: string): { origin: string; destination: string } | null {
  const pair = readRoutePair(raw);
  if (!pair) return null;
  const origin = knownAirport(pair.origin);
  const destination = knownAirport(pair.destination);
  return origin && destination && origin !== destination ? { origin, destination } : null;
}

/** One airport code on record, typed alone (SFO, sfo, KSFO), as IATA. */
export function typedAirport(raw: string): string | null {
  const code = readAirportCode(raw);
  return code ? knownAirport(code) : null;
}

/** The airlines whose fleet sync stores ship numbers (sync-ship-numbers.ts). */
export const SHIP_NUMBER_AIRLINES: readonly string[] = ["UA"];

/**
 * A ship number as United shows it (#3237) or as people say it ("ship 3237",
 * "ship no. 3237"): the digits (readShipNumber). Null on an airline whose
 * fleet has no ship numbers.
 */
export function typedShip(pinned: AirlineConfig, raw: string): string | null {
  return SHIP_NUMBER_AIRLINES.includes(pinned.code) ? readShipNumber(raw) : null;
}

/**
 * A flight under one of the site's regional airlines' own codes (GoJet's G7
 * 4174, SkyWest's SKW5212): its spellings under that airline's two codes
 * (G74174, GJS4174), for the stored-flight check, and the site's own number
 * it is sold under. `sole` when no other airline we track flies under that
 * code, so the digits can be offered as the site's flight even when none is
 * stored. Null for the site's own code.
 *
 * A shared operator (SkyWest on Alaska's site, where it is no carrier
 * prefix because it flies United's numbers too) reads the same way: its
 * number is the site's only where a stored row of this airline carries it.
 */
export function operatorFlight(
  pinned: AirlineConfig,
  raw: string
): { spellings: string[]; flight: string; sole: boolean } | null {
  const typed = canonicalFlightInput(raw);
  const m = typed.match(/^([A-Z0-9]{2,3}?)(\d{1,4})$/);
  if (!m || isFlightZero(typed)) return null;
  const code = m[1];
  if (code === pinned.iata || code === pinned.icao) return null;
  const operator = [...pinned.operators, ...(pinned.sharedOperators ?? [])].find(
    (o) => o.iata === code || o.icao === code
  );
  if (!operator && !pinned.carrierPrefixes.includes(code)) return null;
  // Typed, so read as United's even outside the numbers it sells (G7 9999).
  const flight = slotFlightKey(ensureAirlinePrefix(pinned, typed), pinned.code);
  if (!flight?.startsWith(pinned.iata)) return null;
  const sole = !Object.values(AIRLINES).some((a) => a.code !== pinned.code && fliesUnder(a, code));
  const codes = operator ? [operator.iata, operator.icao] : [code];
  return { spellings: codes.map((c) => `${c}${m[2]}`), flight, sole };
}

/** A flight of an airline coded N and a digit (N4, N8), typed apart from its
 * number ("N8 123"): no tail is written so, and no airline we track has it. */
export function nDigitFlight(raw: string): boolean {
  return nDigitFlightSegment(raw) !== null;
}

const fliesUnder = (a: AirlineConfig, code: string) =>
  a.carrierPrefixes.includes(code) ||
  (a.sharedOperators ?? []).some((o) => o.iata === code || o.icao === code);

/**
 * The codes regional airlines fly under for the airlines we track, each with
 * the codes of the airlines it flies for: GoJet's G7 and GJS for UA alone,
 * SkyWest's OO and SKW for UA and AS. An airline's own code (UA, UAL) is
 * left out, since /api/check-any-flight answers it, and so is a code flown
 * for an airline outside `airlines`. One airline is operatorFlight's `sole`.
 */
export function regionalCodeAirlines(airlines: readonly AirlineConfig[]): Record<string, string[]> {
  const own = new Set(Object.values(AIRLINES).flatMap((a) => [a.iata, a.icao]));
  const codes = new Set(
    Object.values(AIRLINES).flatMap((a) => [
      ...a.carrierPrefixes,
      ...(a.sharedOperators ?? []).flatMap((o) => [o.iata, o.icao]),
    ])
  );
  const found: Record<string, string[]> = {};
  for (const code of [...codes].filter((c) => !own.has(c)).sort()) {
    const flyFor = Object.values(AIRLINES).filter((a) => fliesUnder(a, code));
    if (flyFor.every((a) => airlines.includes(a))) found[code] = flyFor.map((a) => a.code);
  }
  return found;
}
