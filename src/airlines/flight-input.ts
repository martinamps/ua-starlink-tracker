/**
 * The dependency-free core of flight-number input handling, shared by the
 * server (via flight-number.ts) and the browser bundle (src/client), so the
 * search form and the permalink router can't disagree on a spelling.
 */

/**
 * How people actually type flight numbers: "UA 544", "ua-544", "UA.544".
 * Stripping separators before any prefix logic keeps every surface agreeing;
 * digits stay digits, so "UA 544 2026" still fails the 1-4 digit bound.
 */
export const FLIGHT_INPUT_SEPARATORS = /[\s\-.]/g;

export function canonicalFlightInput(s: string): string {
  return s.trim().toUpperCase().replace(FLIGHT_INPUT_SEPARATORS, "");
}

/** The most of an entry a permalink carries: more than any flight, tail or place
 * it can name, and the page that answers any other quotes only its start. */
const PERMALINK_ENTRY_MAX = 120;

/** What was typed, as the segment of a permalink. Cut between whole
 * characters: half of one can't be encoded. */
export function permalinkSegment(entry: string): string {
  return encodeURIComponent([...entry].slice(0, PERMALINK_ENTRY_MAX).join(""));
}

/** Strip zero-padding so each flight has exactly one spelling (HA0011 → HA11).
 * Permalinks 301 to this form and the sitemap advertises it. */
export function stripFlightNumberZeros(flightNumber: string): string {
  return flightNumber.replace(/^([A-Z]+)0+(?=\d)/, "$1");
}

/**
 * A flight typed with its airline's three-letter ICAO code, spelled with the
 * IATA code: SWA123 → WN123 when `designators` (ICAO → IATA) holds SWA.
 * Separators go as canonicalFlightInput takes them; zero-padding stays. Three
 * letters then a digit can't be an IATA code's number, whose third character
 * is a digit, so no IATA spelling is read as ICAO. Anything else comes back
 * as canonicalFlightInput gave it.
 */
export function designatorFlight(
  input: string,
  designators: Readonly<Record<string, string>>
): string {
  const fn = canonicalFlightInput(input);
  const m = fn.match(/^([A-Z]{3})(\d{1,4})$/);
  const iata = m && Object.hasOwn(designators, m[1]) ? designators[m[1]] : undefined;
  return iata && m ? `${iata}${m[2]}` : fn;
}

/** One carrier's permalink rules as plain data (flightInputRules builds it). */
export interface FlightInputRules {
  iata: string;
  icao: string;
  permalink: string;
  /** What else its flights are typed under: its regional airlines' codes
   * (SKW5212) and its own name ("United 544"). */
  also: readonly string[];
}

/**
 * parseCheckFlightPath for one known carrier: separators out, bare
 * digits get the carrier code, its own ICAO callsign maps to IATA, padding
 * goes. Null when the result is not this carrier's permalink shape.
 */
export function canonicalFlightFor(rules: FlightInputRules, input: string): string | null {
  let fn = canonicalFlightInput(input);
  if (/^\d+$/.test(fn)) fn = rules.iata + fn;
  if (fn.startsWith(rules.icao) && /^\d+$/.test(fn.slice(rules.icao.length))) {
    fn = rules.iata + fn.slice(rules.icao.length);
  }
  fn = stripFlightNumberZeros(fn);
  return new RegExp(rules.permalink).test(fn) ? fn : null;
}

/**
 * Whether an entry is one of this carrier's flight numbers, in any spelling
 * its check page reads as one: canonicalFlightFor's, or a code or name from
 * `also` with a number.
 */
export function isFlightOf(rules: FlightInputRules, input: string): boolean {
  if (canonicalFlightFor(rules, input)) return true;
  const fn = canonicalFlightInput(input);
  return rules.also.some(
    (code) => fn.startsWith(code) && /^0*\d{1,4}$/.test(fn.slice(code.length))
  );
}
