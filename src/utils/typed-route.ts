/**
 * Routes, airports and tails as travellers type them into a box meant for
 * something else: "SFO EWR", "sfo to ewr", "KSFO-KEWR" or "ORD" in a flight
 * box, "N76526" in the hub's. Dependency-free, so the browser boxes and the
 * server read the same spellings. Whether a code is an airport we know is
 * the reader's call: the server's (typedAirportPair, typedAirport in
 * src/server/typed-dead-ends.ts), the hub box's (airportReaderFrom) and the
 * planner's; which four-letter codes are ICAO spellings is icaoAirport's.
 */

/** Three letters, or a four-letter K/P ICAO spelling (KSFO, PHNL). */
const CODE = "[KP][A-Z]{3}|[A-Z]{3}";

/** What people put between two codes. A space alone counts. */
const BETWEEN = "\\s*(?:-+>?|–|—|/|>|→|⇒|=>|,|\\bTO\\b)\\s*|\\s+";

const PAIR = new RegExp(`^(?:FROM\\s+)?(${CODE})(?:${BETWEEN})(${CODE})$`);
/** Run together, only as two three-letter codes (IADLAX): a four-letter K/P
 * code run into another can't be told apart from two three-letter ones. */
const PAIR_RUN = /^([A-Z]{3})([A-Z]{3})$/;
const AIRPORT = new RegExp(`^(?:${CODE})$`);

const tidy = (raw: string) => raw.normalize("NFKC").trim().toUpperCase().replace(/\s+/g, " ");

/** Two airport-shaped codes, as typed (a K/P code stays four letters), or
 * null. The same code twice is no route. `runTogether` off reads only codes
 * kept apart, for a box that can't check the codes: six letters run together
 * are as often a word (BOEING). */
export function readRoutePair(
  raw: string,
  runTogether = true
): { origin: string; destination: string } | null {
  const text = tidy(raw);
  const m = text.match(PAIR) ?? (runTogether ? text.match(PAIR_RUN) : null);
  if (!m || m[1] === m[2]) return null;
  return { origin: m[1], destination: m[2] };
}

/** One airport-shaped code, uppercased, or null. */
export function readAirportCode(raw: string): string | null {
  const text = tidy(raw);
  return AIRPORT.test(text) ? text : null;
}

/**
 * The four-letter ICAO codes of US Pacific airports: Hawaii, Alaska, Guam,
 * the Marianas, Micronesia, Palau. An airport here still reads as one only
 * where a reader knows it. Few of them
 * are P plus the IATA code (PHOG is Kahului, OGG, and HOG is Holguín), so
 * each is listed rather than read off its last three letters.
 */
// biome-ignore format: grouped by region
const PACIFIC_ICAO: Readonly<Record<string, string>> = {
  PHNL: "HNL", PHOG: "OGG", PHKO: "KOA", PHLI: "LIH", PHTO: "ITO", PHMK: "MKK", PHNY: "LNY",
  PGUM: "GUM", PGSN: "SPN", PGRO: "ROP", PGWT: "TIQ",
  PKMJ: "MAJ", PKWA: "KWA", PTSA: "KSA", PTPN: "PNI", PTKK: "TKK", PTYA: "YAP", PTRO: "ROR",
  PANC: "ANC", PAFA: "FAI", PAJN: "JNU", PAKT: "KTN", PASI: "SIT", PADK: "ADK", PADQ: "ADQ",
  PAKN: "AKN", PABE: "BET", PABR: "BRW", PADL: "DLG", PAOM: "OME", PAOT: "OTZ", PAPG: "PSG",
  PASC: "SCC", PAWG: "WRG", PACV: "CDV", PAYA: "YAK", PAGS: "GST",
};

/**
 * An airport-shaped code as the IATA code it names, or null; three letters
 * pass as typed. A four-letter code is an ICAO spelling only where it is
 * one: K plus the code of an airport in the contiguous US (KSFO, never KATH
 * for Athens), or a Pacific code from the list above. Read off its last three
 * letters, a word was an airport (PATH Athens, PORT Northway).
 */
export function icaoAirport(code: string, contiguousUs: (iata: string) => boolean): string | null {
  if (code.length !== 4) return code;
  if (code[0] === "P") return Object.hasOwn(PACIFIC_ICAO, code) ? PACIFIC_ICAO[code] : null;
  const iata = code.slice(1);
  return code[0] === "K" && contiguousUs(iata) ? iata : null;
}

/** A code as the IATA code of an airport the reader knows, or null. */
export type AirportReader = (code: string) => string | null;

/**
 * The browser's airport reader, from the codes its bundle carries (bundle.ts,
 * browserAirportCodes): the contiguous US's, a "|", then every other
 * airport's, each space-separated. The hand tables' airports alone: a code
 * only the register holds reads as no airport here, as a word would.
 */
export function airportReaderFrom(codes: string): AirportReader {
  const [us = "", rest = ""] = codes.split("|");
  const contiguous = new Set(us.split(" ").filter(Boolean));
  const all = new Set([...contiguous, ...rest.split(" ").filter(Boolean)]);
  return (code) => {
    const iata = icaoAirport(code.toUpperCase(), (c) => contiguous.has(c));
    return iata && all.has(iata) ? iata : null;
  };
}

/**
 * `reader`, also knowing `flown`: three-letter codes only the register
 * places, which an airline we track flies (the hub sends them with its box,
 * as data-flown-airports). A listed Pacific spelling of one reads too (PACV
 * Cordova); a K code doesn't, since a small field's ICAO code is often
 * another (Marquette, MQT, is KSAW).
 */
export function withFlownAirports(reader: AirportReader, flown: Iterable<string>): AirportReader {
  const codes = new Set(flown);
  if (codes.size === 0) return reader;
  return (code) => {
    const known = reader(code);
    if (known) return known;
    const iata = icaoAirport(code.toUpperCase(), () => false);
    return iata && codes.has(iata) ? iata : null;
  };
}

/**
 * A registration's shape: a US N-number (N, a digit, up to five characters,
 * letters only at the end: N76526, N130SY) or a hyphenated foreign mark with
 * a letter after the hyphen (A7-BEA, EI-DEO, G-VZIG). Neither is any flight
 * number's shape: no airline code starts N and a digit, and a flight has only
 * digits after its code. Where a flight code is N and a digit (Nordwind's N4,
 * National's N8), the two read alike; typed with a break after the code
 * ("N8 123", "N4-1234") it is the flight, since nobody splits a tail there.
 */
const US_TAIL = /^N[1-9]\d{0,4}[A-Z]{0,2}$/;
const FOREIGN_TAIL = /^[A-Z0-9]{1,2}-(?=[A-Z0-9]*[A-Z])[A-Z0-9]{2,5}$/;

/** "N8 123": a code of N and a digit, a break, then a flight's 1-4 digits. */
export const N_DIGIT_FLIGHT = /^N\d(?:\s+|\s*[-.]\s*)\d{1,4}$/;

/**
 * "N8 123" as the flight's address segment, N8-123: squeezed to N8123 the
 * router would read a tail. Null for any other text. The box's script and
 * its no-script submit both build it here, so the two land on one page.
 */
export function nDigitFlightSegment(raw: string): string | null {
  const text = tidy(raw);
  if (!N_DIGIT_FLIGHT.test(text)) return null;
  return `${text.slice(0, 2)}-${text.slice(2).replace(/[\s.-]/g, "")}`;
}

/**
 * A ship number as United shows it (#3237) or as people say it ("ship 3237",
 * "ship no. 3237"): its digits, or null. Without the # or the word, digits
 * where a flight goes are a flight number. Which airlines' fleets carry ship
 * numbers is the caller's to say (typedShip).
 */
export function readShipNumber(raw: string): string | null {
  const m = tidy(raw).match(/^(?:SHIP(?:\s*(?:NO\.?|NUMBER))?\s*#?|#)\s*(\d{3,4})$/);
  return m ? m[1] : null;
}

export function readTailShape(raw: string): string | null {
  if (N_DIGIT_FLIGHT.test(tidy(raw))) return null;
  const text = tidy(raw).replace(/\s/g, "");
  if (US_TAIL.test(text) && text.length <= 6) return text;
  return FOREIGN_TAIL.test(text) ? text : null;
}
