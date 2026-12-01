/**
 * "chicago" -> O'Hare and Midway: the names table searched by what a visitor
 * types. The table (airport-names.ts) is the only source of airports; the
 * short alias list (airport-aliases.ts) adds other names for places it holds,
 * never an airport. A city neither has is not found, and the box says so.
 *
 * Pure and DOM-free: the browser's picker runs it (src/client/airport-picker)
 * and the tests run the same code.
 */
import { PLACE_ALIASES } from "./airport-aliases";
import { AIRPORT_NAMES, airportPlaceName } from "./airport-names";
import { currentAirportCode, formerAirportCodes, isRetiredAirportCode } from "./airport-renames";

export interface AirportMatch {
  code: string;
  /** "Chicago O'Hare": the place as airportPlaceName prints it. Empty for a
   * code on record that the table cannot name. */
  name: string;
}

/**
 * Says whether three letters are an airport on record (airport-on-record.ts):
 * the server passes that rule, the picker a set of the codes it was built
 * with. Left out, a code the table lacks is read as text, as before.
 */
export type OnRecord = (code: string) => boolean;

interface Row extends AirportMatch {
  /** Codes it went by before (DJT's PBI): typed, they find it. */
  former: string[];
  /**
   * The folded name in each spelling a visitor may type, for a whole-phrase
   * prefix ("new y" -> "new york"; "saint l" and "st l" -> "st louis").
   */
  phrases: string[];
  /** Each phrase with its spaces closed up: "newyork", "laguardia". */
  squashed: string[];
  words: string[];
}

/** Longest text a search reads: the longest name is 31 characters. */
export const AIRPORT_QUERY_MAX = 40;

/**
 * Lowercase, accents dropped, everything but letters and digits a space:
 * "São Paulo" and "sao  paulo" fold alike, and so do "O'Hare" and "ohare".
 */
export function foldPlace(text: string): string {
  return text
    .slice(0, AIRPORT_QUERY_MAX)
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/'/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const LONG_FORM: Record<string, string> = { st: "saint", ft: "fort" };
const SHORT_FORM: Record<string, string> = { saint: "st", fort: "ft" };
const respell = (phrase: string, forms: Record<string, string>) =>
  phrase
    .split(" ")
    .map((w) => forms[w] ?? w)
    .join(" ");

/** "st louis" is also "saint louis", "fort worth" also "ft worth": the table holds one spelling each. */
function spellings(phrase: string): string[] {
  return [...new Set([phrase, respell(phrase, LONG_FORM), respell(phrase, SHORT_FORM)])];
}

let rows: Row[] | null = null;
function table(): Row[] {
  if (rows) return rows;
  // A retired code is no row of its own: its airport answers for it.
  const codes = Object.keys(AIRPORT_NAMES).filter((code) => !isRetiredAirportCode(code));
  const sharing = new Map<string, string[]>();
  for (const code of codes) {
    const name = airportPlaceName(code) as string;
    sharing.set(name, [...(sharing.get(name) ?? []), code]);
  }
  rows = codes.map((code) => {
    const name = airportPlaceName(code) as string;
    const phrases = spellings(foldPlace(name));
    // "O'Hare" answers to "ohare" and to "hare".
    const apart = spellings(foldPlace(name.replace(/'/g, " ")));
    // One field under two codes in use would be two rows that read alike:
    // each names the other. A renamed one says what it was.
    const twins = (sharing.get(name) ?? []).filter((c) => c !== code);
    const former = formerAirportCodes(code);
    const note = [
      ...(twins.length > 0 ? [`also ${twins.join(", ")}`] : []),
      ...(former.length > 0 ? [`was ${former.join(", ")}`] : []),
    ];
    return {
      code,
      former,
      name: note.length > 0 ? `${name} (${note.join("; ")})` : name,
      phrases,
      squashed: phrases.map((p) => p.replace(/ /g, "")),
      words: [...new Set([...phrases, ...apart].join(" ").split(" "))],
    };
  });
  return rows;
}

/** A name this short is offered only once typed whole: "nol" is not yet "nola". */
const STARTED_ALIAS_MIN = 5;

/**
 * The airports an alias names for this text. `whole` when the text is the
 * alias itself, spaces and dots aside ("dc", "D.C.", "new york", "newyork");
 * `started` when it begins one, from three letters on, so "new" already
 * lists Newark but "d" does not list Dulles. A short alias is never started:
 * three letters that only begin "nola" would otherwise be sent as New
 * Orleans, where they are a code for the plan address to refuse.
 */
function aliased(q: string): { whole: Set<string>; started: Set<string> } {
  const whole = new Set<string>();
  const started = new Set<string>();
  const closed = q.replace(/ /g, "");
  for (const { names, airports } of PLACE_ALIASES) {
    for (const name of names) {
      const into =
        name.replace(/ /g, "") === closed
          ? whole
          : q.length >= 3 && name.length >= STARTED_ALIAS_MIN && name.startsWith(q)
            ? started
            : null;
      if (into) for (const code of airports) into.add(code);
    }
  }
  return { whole, started };
}

/** A three-letter code the table holds, or a K/P ICAO spelling of one. */
function tableCode(text: string): string | null {
  const upper = text.trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(upper) && AIRPORT_NAMES[upper]) return upper;
  if (/^[KP][A-Z]{3}$/.test(upper) && AIRPORT_NAMES[upper.slice(1)]) return upper.slice(1);
  return null;
}

/**
 * Three letters that are a code on record the table lacks: AZO is
 * Kalamazoo, not the start of "Azores". A code the table holds is tableCode's.
 */
function recordCode(text: string, onRecord: OnRecord | undefined): string | null {
  const upper = text.trim().toUpperCase();
  if (!onRecord || !/^[A-Z]{3}$/.test(upper) || AIRPORT_NAMES[upper]) return null;
  return onRecord(upper) && !isRetiredAirportCode(upper) ? upper : null;
}

/** The table's code for this text, under the airport's code now: "PBI" is DJT. */
function currentTableCode(text: string): string | null {
  const code = tableCode(text);
  return code ? currentAirportCode(code) : null;
}

/** Text this short is not closed up: "san d" must not find Sandusky. */
const SQUASH_MIN = 6;

/**
 * Airports matching what was typed, best first: the code typed exactly, a
 * place's other name typed whole ("dc", "new york", a city code), names that
 * start with the text, names with a later word that does ("hare", "dulles")
 * or that match with the spaces closed up ("la guardia", "newyork"), then
 * codes that start with it. When the text is a place's other name, only that
 * place and names that start the same way are offered: "new york" is the
 * city's airports, not every airport in the state. Three letters are the
 * exception: a city code is also the start of a word, so "chi" leads with
 * Chicago and still offers Ho Chi Minh City.
 * Within a rank, the airports in `prefer` come first in its order (the ones
 * this airline flies most, so "chicago" leads with O'Hare and "new york"
 * with Newark on United's site), then by name.
 * A code on record that the table lacks, typed whole, leads as the typed
 * code does; the names that start with those letters follow it.
 * `total` counts every match, so a caller can say how many it left out.
 */
export function searchAirports(
  query: string,
  limit = 8,
  prefer: readonly string[] = [],
  onRecord?: OnRecord
): { matches: AirportMatch[]; total: number } {
  const q = foldPlace(query);
  if (!q) return { matches: [], total: 0 };
  const typedCode = recordCode(query, onRecord);
  const tokens = q.split(" ");
  const exact = currentTableCode(query);
  const codePrefix = tokens.length === 1 && q.length <= 3 ? q.toUpperCase() : null;
  const squash = q.replace(/ /g, "");
  const closedUp = squash.length >= SQUASH_MIN ? squash : null;
  const { whole, started } = aliased(q);
  const onlyThePlace = whole.size > 0 && !(tokens.length === 1 && q.length === 3);
  const ranked: Array<{ rank: number; row: Row }> = [];
  for (const row of table()) {
    let rank = -1;
    if (row.code === exact) rank = 0;
    else if (whole.has(row.code)) rank = 1;
    else if (started.has(row.code) || row.phrases.some((p) => p.startsWith(q))) rank = 2;
    else if (onlyThePlace) rank = -1;
    else if (tokens.every((t) => row.words.some((w) => w.startsWith(t)))) rank = 3;
    else if (
      closedUp &&
      (row.squashed.some((s) => s.startsWith(closedUp)) ||
        row.words.some((w) => w.startsWith(closedUp)))
    )
      rank = 3;
    else if (codePrefix && [row.code, ...row.former].some((c) => c.startsWith(codePrefix)))
      rank = 4;
    if (rank >= 0) ranked.push({ rank, row });
  }
  const place = (code: string) => {
    const i = prefer.indexOf(code);
    return i < 0 ? prefer.length : i;
  };
  ranked.sort(
    (a, b) =>
      a.rank - b.rank ||
      place(a.row.code) - place(b.row.code) ||
      a.row.name.localeCompare(b.row.name)
  );
  const found = ranked.map(({ row }): AirportMatch => ({ code: row.code, name: row.name }));
  const all = typedCode ? [{ code: typedCode, name: "" }, ...found] : found;
  return { matches: all.slice(0, limit), total: all.length };
}

export type AirportResolution =
  /** Search by this code. `name` is null for a code passed through unread. */
  | { kind: "code"; code: string; name: string | null }
  /** Several airports fit: the visitor chooses. */
  | { kind: "choose"; matches: AirportMatch[]; total: number }
  | { kind: "none" };

/**
 * What a box's text means when the form is sent. A code is read first and
 * exactly as before names existed: three letters the table holds, or a K/P
 * ICAO spelling, go through untouched (the ICAO form as typed, since the API
 * reads it), except a retired code, which goes as the airport's code now
 * (PBI as DJT). Other text is a name: one match is that airport, several are a
 * choice, and a place's other name that covers several airports is always a
 * choice. Three letters that match nothing still go through as a code, since
 * the data may hold an airport this table lacks; the plan address refuses
 * one it does not know. So does a K/P spelling of three such letters, which
 * the plan address reads by its own, wider table. Any other four letters that
 * match nothing are no code at all.
 * Given `onRecord`, three letters that are a code on record the table lacks
 * are that airport too, before any name: no name is printed for it here.
 */
export function resolveAirport(
  text: string,
  prefer: readonly string[] = [],
  onRecord?: OnRecord
): AirportResolution {
  const typed = text.trim();
  const upper = typed.toUpperCase();
  const code = tableCode(typed);
  if (code && isRetiredAirportCode(code)) {
    const now = currentAirportCode(code);
    return { kind: "code", code: now, name: table().find((r) => r.code === now)?.name ?? null };
  }
  if (code) return { kind: "code", code: upper, name: airportPlaceName(code) };
  const recorded = recordCode(typed, onRecord);
  if (recorded) return { kind: "code", code: recorded, name: null };
  const { matches, total } = searchAirports(typed, 8, prefer);
  if (total === 1) return { kind: "code", code: matches[0].code, name: matches[0].name };
  if (total > 1) return { kind: "choose", matches, total };
  if (/^[KP]?[A-Z]{3}$/.test(upper)) return { kind: "code", code: upper, name: null };
  return { kind: "none" };
}
