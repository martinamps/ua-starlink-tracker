/**
 * A three-letter code typed into a From/To box is that airport when it is on
 * record: placed by the hand tables or by the register (airport-register.ts),
 * the same tables that give the route board its zones and the airport pages
 * their names. The browser's names table holds only the hand-placed ones, so
 * read as text a register code found another airport: AZO (Kalamazoo) the
 * Azores, YAK (Yakutat) Yakima, BUS (Batumi) Houston Bush.
 *
 * The code does not always win: where a name or a city starts with the same
 * letters ("pho" Phoenix), the text is read as text, and readTypedCode in
 * airport-search.ts holds that rule.
 *
 * Two readers share it: the picker's search on the home page and the planner
 * (airport-search.ts, given codesOnRecordBeyondNames at bundle time), and the
 * plan's sentence for an airport with no flights on record (app.ts). Server
 * only: it reads the register, which no browser bundle may carry; the picker
 * gets the codes alone.
 */
import { airportCountry } from "./airport-geo";
import { registerCodes } from "./airport-register";
import { isRetiredAirportCode } from "./airport-renames";
import { searchAirports } from "./airport-search";
import { AIRPORT_TZ, airportTimezone, isHandPlacedAirport } from "./airport-tz";

/** Three letters, in either case, that a hand table or the register places. */
export function isAirportOnRecord(code: string): boolean {
  const upper = code.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(upper) && airportTimezone(upper) !== undefined;
}

/**
 * The codes on record that the browser's names table lacks, sorted: what the
 * picker needs beside that table to know a typed code. The hand tables hold
 * one set of codes (tests/unplaced-airports.test.ts), so hand-placed is in
 * the names table. A retired code answers as its airport's code now.
 */
export function codesOnRecordBeyondNames(): string[] {
  return registerCodes()
    .filter((code) => !isHandPlacedAirport(code) && !isRetiredAirportCode(code))
    .sort();
}

/**
 * Of the airports an airline flies, those only the register places, sorted
 * and once each: what the hub's flight box needs beside the hand tables
 * (browserAirportCodes) to read "SEA CDV" as a route. Only flown ones, so a
 * word that is also a register code ("THE CAT") stays a word there.
 */
export function flownBeyondHandTables(flown: Iterable<string>): string[] {
  const codes = new Set<string>();
  for (const code of flown) {
    if (
      /^[A-Z]{3}$/.test(code) &&
      !isHandPlacedAirport(code) &&
      !isRetiredAirportCode(code) &&
      airportTimezone(code) !== undefined
    ) {
      codes.add(code);
    }
  }
  return [...codes].sort();
}

let rivals: ReadonlySet<string> | null = null;
/**
 * The airports whose being served can change how a typed code is read: each
 * such code that is also the start of some name, and the airports those
 * names belong to. A page lists which of these its airline serves, not its
 * whole network, so the list stays a few hundred bytes.
 */
export function typedCodeRivals(): ReadonlySet<string> {
  if (rivals) return rivals;
  const found = new Set<string>();
  for (const code of codesOnRecordBeyondNames()) {
    const { matches } = searchAirports(code, Number.POSITIVE_INFINITY);
    if (matches.length === 0) continue;
    found.add(code);
    for (const m of matches) found.add(m.code);
  }
  rivals = found;
  return rivals;
}

/** US zones outside the contiguous states: their ICAO codes start P or T. */
const NOT_CONTIGUOUS =
  /^America\/(Anchorage|Juneau|Nome|Sitka|Yakutat|Adak|Metlakatla|Puerto_Rico)$/;

/**
 * A hand-placed airport of the contiguous US, whose ICAO code is K plus its
 * IATA code (KSFO): the rule that lets a typed K code read as its airport
 * (icaoAirport). The hand tables alone, as the API's legs read K codes: a
 * small field the register places often has another ICAO code (Wiscasset,
 * ISS, is KIWI), and KISS is a word.
 */
export function isContiguousUsAirport(iata: string): boolean {
  const zone = AIRPORT_TZ[iata];
  return (
    isHandPlacedAirport(iata) &&
    airportCountry(iata) === "US" &&
    zone.startsWith("America/") &&
    !NOT_CONTIGUOUS.test(zone)
  );
}

/**
 * The hand-placed airports as the hub's flight box reads them
 * (airportReaderFrom): the contiguous US's codes, a "|", the rest; sorted,
 * space-separated. About 2 KB, in that box's bundle alone.
 */
export function browserAirportCodes(): string {
  const codes = Object.keys(AIRPORT_TZ)
    .filter((c) => !isRetiredAirportCode(c))
    .sort();
  const us = codes.filter(isContiguousUsAirport);
  return `${us.join(" ")}|${codes.filter((c) => !isContiguousUsAirport(c)).join(" ")}`;
}
