/**
 * Routes, airports and tails as travellers type them into a box meant for
 * something else: "SFO EWR", "sfo to ewr", "KSFO-KEWR" or "ORD" in a flight
 * box, "N76526" in the hub's. Shape only, and dependency-free, so the browser
 * boxes and the server read the same spellings: whether a code is an airport
 * we know is the server's call (typedAirportPair, typedAirport in
 * src/server/typed-dead-ends.ts), and the planner's.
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
 * A registration's shape: a US N-number (N, a digit, up to five characters,
 * letters only at the end: N76526, N130SY) or a hyphenated foreign mark with
 * a letter after the hyphen (A7-BEA, EI-DEO, G-VZIG). Neither is any flight
 * number's shape: no airline code starts N and a digit, and a flight has only
 * digits after its code.
 */
const US_TAIL = /^N[1-9]\d{0,4}[A-Z]{0,2}$/;
const FOREIGN_TAIL = /^[A-Z0-9]{1,2}-(?=[A-Z0-9]*[A-Z])[A-Z0-9]{2,5}$/;

export function readTailShape(raw: string): string | null {
  const text = tidy(raw).replace(/\s/g, "");
  if (US_TAIL.test(text) && text.length <= 6) return text;
  return FOREIGN_TAIL.test(text) ? text : null;
}
