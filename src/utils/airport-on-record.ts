/**
 * A three-letter code typed into a From/To box is that airport when it is on
 * record: placed by the hand tables or by the register (airport-register.ts),
 * the same tables that give the route board its zones and the airport pages
 * their names. The browser's names table holds only the hand-placed ones, so
 * read as text a register code found another airport: AZO (Kalamazoo) the
 * Azores, YAK (Yakutat) Yakima, BUS (Batumi) Houston Bush.
 *
 * One rule for the three readers: the picker's search on the home page and
 * the planner (airport-search.ts, given codesOnRecordBeyondNames at bundle
 * time), the planner page's reading of its address, and the plan's sentence
 * for an airport with no flights on record (app.ts). Server only: it reads
 * the register, which no browser bundle may carry; the picker gets the codes
 * alone.
 */
import { registerCodes } from "./airport-register";
import { isRetiredAirportCode } from "./airport-renames";
import { airportTimezone, isHandPlacedAirport } from "./airport-tz";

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
