/**
 * "chicago" -> O'Hare and Midway: the names table searched by what a visitor
 * types. The table (airport-names.ts) comes first, and the short alias list
 * (airport-aliases.ts) adds city codes and the like for places it holds. From
 * four letters on, airport-other-names.ts adds what else people call a place
 * ("cabo", "oahu") and the airports our airlines fly to that the table lacks.
 * A text that finds nothing is read once more as a place with its state or
 * country ("Denver, CO"), which airport-regions.ts checks.
 * A city none of them has is not found, and the box says so.
 *
 * Pure and DOM-free: the browser's picker runs it (src/client/airport-picker)
 * and the tests run the same code.
 */
import { PLACE_ALIASES } from "./airport-aliases";
import { AIRPORT_NAMES, airportPlaceName } from "./airport-names";
import { NAMES_BEYOND_TABLE, OTHER_NAMES } from "./airport-other-names";
import { REGIONS } from "./airport-regions";
import { currentAirportCode, formerAirportCodes, isRetiredAirportCode } from "./airport-renames";

export interface AirportMatch {
  code: string;
  /** "Chicago O'Hare": the place as airportPlaceName prints it. Empty for a
   * code on record that this file has no name for. */
  name: string;
}

/**
 * Says whether three letters are an airport on record (airport-on-record.ts):
 * the server passes that rule, the picker a set of the codes it was built
 * with. Left out, a code the table lacks is read as text, as before.
 */
export type OnRecord = (code: string) => boolean;

/**
 * Says whether this airline has flights on record to or from an airport: the
 * page hands the picker the ones that can matter (typedCodeServedAirports in
 * app.ts). Left out, none is known to be served.
 */
export type Served = (code: string) => boolean;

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
  /**
   * The cities the name leads with, folded: "Seattle/Tacoma" is two, and
   * "Santa Maria, Azores" is Santa Maria alone. What a typed code is weighed
   * against (readTypedCode).
   */
  cities: string[];
  words: string[];
  /** From NAMES_BEYOND_TABLE, not the names table. */
  beyond: boolean;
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

const nameOf = (code: string) => airportPlaceName(code) ?? NAMES_BEYOND_TABLE[code];

let rows: Row[] | null = null;
/** Every airport the search can offer: the names table's, then those beyond it. */
function table(): Row[] {
  if (rows) return rows;
  // A retired code is no row of its own: its airport answers for it.
  const codes = [...Object.keys(AIRPORT_NAMES), ...Object.keys(NAMES_BEYOND_TABLE)].filter(
    (code) => !isRetiredAirportCode(code)
  );
  const sharing = new Map<string, string[]>();
  for (const code of codes) {
    const name = nameOf(code);
    sharing.set(name, [...(sharing.get(name) ?? []), code]);
  }
  rows = codes.map((code) => {
    const name = nameOf(code);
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
      cities: name
        .split(",")[0]
        .split("/")
        .flatMap((city) => spellings(foldPlace(city))),
      words: [...new Set([...phrases, ...apart].join(" ").split(" "))],
      beyond: !AIRPORT_NAMES[code],
    };
  });
  return rows;
}

/** A name this short is offered only once typed whole: "nol" is not yet "nola". */
const STARTED_ALIAS_MIN = 5;
/**
 * Other names and the airports beyond the table are read from this many
 * letters on, spaces aside. Three letters may be a code, and keep the rules
 * made for one (readTypedCode, resolveAirport): "azo" stays Kalamazoo, and is
 * no start of "azores".
 */
const OTHER_NAMES_MIN = 4;

let otherNames: Array<{ names: string[]; airports: readonly string[] }> | null = null;
const allOtherNames = () => {
  otherNames ??= OTHER_NAMES.map(({ names, airports }) => ({
    names: names.flatMap(spellings),
    airports,
  }));
  return otherNames;
};

/** Airport -> its place in the row that names it, best first. */
type Named = Map<string, number>;

interface Aliased {
  whole: Named;
  started: Named;
  otherWhole: Named;
  otherStarted: Named;
}

/**
 * The airports an alias names for this text. `whole` when the text is the
 * alias itself, spaces and dots aside ("dc", "D.C.", "new york", "newyork");
 * `started` when it begins one, from three letters on, so "new" already
 * lists Newark but "d" does not list Dulles. A short alias is never started:
 * three letters that only begin "nola" would otherwise be sent as New
 * Orleans, where they are a code for the plan address to refuse.
 * `otherWhole` and `otherStarted` are the same for airport-other-names.ts.
 * Typed whole, those names hide nothing: "texas" still ends with Victoria.
 */
function aliased(q: string): Aliased {
  const whole: Named = new Map();
  const started: Named = new Map();
  const otherWhole: Named = new Map();
  const otherStarted: Named = new Map();
  const closed = q.replace(/ /g, "");
  for (const { names, airports } of PLACE_ALIASES) {
    for (const name of names) {
      const into =
        name.replace(/ /g, "") === closed
          ? whole
          : q.length >= 3 && name.length >= STARTED_ALIAS_MIN && name.startsWith(q)
            ? started
            : null;
      if (into) for (const code of airports) into.set(code, 0);
    }
  }
  const found = { whole, started, otherWhole, otherStarted };
  if (closed.length < OTHER_NAMES_MIN) return found;
  for (const { names, airports } of allOtherNames()) {
    for (const name of names) {
      const into =
        name.replace(/ /g, "") === closed ? otherWhole : name.startsWith(q) ? otherStarted : null;
      if (into) airports.forEach((code, i) => into.set(code, Math.min(i, into.get(code) ?? i)));
    }
  }
  return found;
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
 * The text without the word "airport" after a name, or "international" before
 * it: "Dulles Airport", "Denver International". No name holds either word.
 */
const withoutAirport = (text: string): string =>
  text
    .trim()
    .slice(0, AIRPORT_QUERY_MAX)
    .replace(/ +(?:(?:international|intl\.?)(?: +airport)?|airport)$/i, "");

/**
 * How well a row fits the text, best first. OTHER is what only
 * airport-other-names.ts finds, by a name not typed to its end. It comes last,
 * so those names move nothing down while a visitor types: "cana" still opens
 * with Punta Cana, and "canada" with Canada's airports.
 */
const CODE = 0;
const WHOLE = 1;
const STARTS = 2;
const HOLDS = 3;
const CODE_STARTS = 4;
const OTHER = 5;
const NONE = 6;

/**
 * Airports matching what was typed, best first: the code typed exactly, a
 * place's other name typed whole ("dc", "new york", a city code), names that
 * start with the text, names with a later word that does ("hare", "dulles")
 * or that match with the spaces closed up ("la guardia", "newyork"), then
 * codes that start with it. When the text is a place's other name, only that
 * place and names that start the same way are offered: "new york" is the
 * city's airports, not every airport in the state. Three letters are the
 * exception: a city code is also the start of a word, so "chi" leads with
 * Chicago and still offers Ho Chi Minh City. From four letters on, what
 * airport-other-names.ts adds comes last, or first once a name is typed whole.
 * Within a rank, the airports in `prefer` come first in its order (the ones
 * this airline flies most, so "chicago" leads with O'Hare and "new york"
 * with Newark on United's site), then by name.
 * A code on record that the table lacks, typed whole, is placed by
 * readTypedCode: first, unless a name or a city starts with its letters.
 * `total` counts every match, so a caller can say how many it left out.
 */
export function searchAirports(
  query: string,
  limit = 8,
  prefer: readonly string[] = [],
  onRecord?: OnRecord,
  served?: Served
): { matches: AirportMatch[]; total: number } {
  const text = withoutAirport(query);
  const typed = readTypedCode(text, limit, prefer, onRecord, served);
  const all = typed ? typed.list : rankedRows(text, prefer).map(({ row }) => asMatch(row));
  return { matches: all.slice(0, limit), total: all.length };
}

const asMatch = (row: Row): AirportMatch => ({ code: row.code, name: row.name });

interface Ranked {
  rank: number;
  row: Row;
  /** The rank without airport-other-names.ts: NONE when only that file finds it. */
  own: number;
}

/**
 * The rows that match the text, best first, each with its rank: the text as it
 * stands, or else as a place with its state or country.
 */
function rankedRows(query: string, prefer: readonly string[]): Ranked[] {
  const found = rowsAsTyped(query, prefer);
  return found.length > 0 ? found : rowsInRegion(query, prefer);
}

/** A name's letters alone, in one spelling: "N.Y." is "ny", "Saint Lucia" "stlucia". */
const lettersOf = (text: string) => respell(foldPlace(text), SHORT_FORM).replace(/ /g, "");

/**
 * The airports of the state or country this text names, or null when it names
 * none. With `started`, two letters or more that begin a name will do
 * ("Denver, Colo"), unless they are a name themselves: "MI" is Michigan, not
 * also the start of Minnesota.
 */
function regionAirports(text: string, started: boolean): Set<string> | null {
  const q = lettersOf(text);
  if (q.length < 2) return null;
  const named = (fits: (name: string) => boolean) =>
    REGIONS.filter(({ names }) => names.some((n) => fits(n.replace(/ /g, ""))));
  let regions = named((name) => name === q);
  if (regions.length === 0 && started) regions = named((name) => name.startsWith(q));
  return regions.length > 0 ? new Set(regions.flatMap(({ airports }) => airports)) : null;
}

/** "united states of america", the longest name of a region in words. */
const REGION_WORDS_MAX = 4;

/**
 * A text read as a place and the state or country it lies in: what follows the
 * last comma ("Paris, France"), else the last words that are a region's whole
 * name, the most words first, so "Roswell New Mexico" is not in Mexico.
 */
function splitRegion(query: string): { place: string; airports: Set<string> } | null {
  const comma = query.lastIndexOf(",");
  if (comma > 0) {
    const airports = regionAirports(query.slice(comma + 1), true);
    if (airports) return { place: query.slice(0, comma), airports };
  }
  const words = query.trim().split(/\s+/);
  for (let n = Math.min(REGION_WORDS_MAX, words.length - 1); n > 0; n--) {
    const airports = regionAirports(words.slice(-n).join(" "), false);
    if (airports) return { place: words.slice(0, -n).join(" "), airports };
  }
  return null;
}

/**
 * Whether a row's name, or a part of it, is this place or opens with it in
 * whole words: "Jackson" is Jackson Hole and "Bend" Redmond/Bend, but "Kent"
 * is not Kentucky, nor "York" New York. Someone who has gone on to the state
 * has typed the place to its end.
 */
function isPlace(row: Row, place: string): boolean {
  const typed = foldPlace(place);
  const words = typed.split(" ");
  const at = words.lastIndexOf(row.code.toLowerCase());
  // "Denver (DEN), CO": the code beside its place. "San Diego" and "Las Vegas"
  // hold theirs as a word of the name, so the text counts as typed too.
  const beside = words.filter((_, i) => i !== at).join(" ");
  const airport = AIRPORT_NAMES[row.code]?.[1];
  const parts = nameOf(row.code)
    .split(/[,/]/)
    .flatMap((part) => spellings(foldPlace(part)));
  if (airport) parts.push(foldPlace(airport));
  return [typed, beside].some((text) =>
    [...row.phrases, ...parts].some(
      (name) => name.startsWith(`${text} `) || lettersOf(name) === lettersOf(text)
    )
  );
}

/**
 * The rows of a place written with its state or country. The region only ever
 * takes rows away: the place is searched alone, as if typed so, and a row
 * stays when its name is that place and its airport lies there. A place's
 * other name typed whole stands or falls as one, since its airports are one
 * place's: "New York, NY" keeps Newark, across the river.
 */
function rowsInRegion(query: string, prefer: readonly string[]): Ranked[] {
  const split = splitRegion(query);
  if (!split) return [];
  const place = withoutAirport(split.place);
  const named = rowsAsTyped(place, prefer).filter(
    ({ rank, row }) => rank === CODE || rank === WHOLE || isPlace(row, place)
  );
  // "San Jose, CA, USA": the place has its own state.
  const found = named.length > 0 ? named : rowsInRegion(place, prefer);
  const there = ({ row }: Ranked) => split.airports.has(row.code);
  const asOne = found.some((m) => m.rank === WHOLE && there(m));
  return found.filter((m) => there(m) || (asOne && m.rank === WHOLE));
}

/** The rows that match the text as it stands, best first. */
function rowsAsTyped(query: string, prefer: readonly string[]): Ranked[] {
  const q = foldPlace(query);
  if (!q) return [];
  const tokens = q.split(" ");
  const exact = currentTableCode(query);
  const codePrefix = tokens.length === 1 && q.length <= 3 ? q.toUpperCase() : null;
  const squash = q.replace(/ /g, "");
  const closedUp = squash.length >= SQUASH_MIN ? squash : null;
  const { whole, started, otherWhole, otherStarted } = aliased(q);
  const onlyThePlace = whole.size > 0 && !(tokens.length === 1 && q.length === 3);
  const ranked: Ranked[] = [];
  for (const row of table()) {
    if (row.beyond && squash.length < OTHER_NAMES_MIN) continue;
    // A code beside its place: "paris cdg", "SFO San Francisco".
    const code = tokens.length > 1 ? row.code.toLowerCase() : null;
    let own = NONE;
    if (row.code === exact) own = CODE;
    else if (whole.has(row.code)) own = WHOLE;
    else if (started.has(row.code) || row.phrases.some((p) => p.startsWith(q))) own = STARTS;
    else if (onlyThePlace) own = NONE;
    else if (tokens.every((t) => row.words.some((w) => w.startsWith(t)) || t === code)) own = HOLDS;
    else if (
      closedUp &&
      (row.squashed.some((s) => s.startsWith(closedUp)) ||
        row.words.some((w) => w.startsWith(closedUp)))
    )
      own = HOLDS;
    else if (codePrefix && [row.code, ...row.former].some((c) => c.startsWith(codePrefix)))
      own = CODE_STARTS;
    if (row.beyond && own !== NONE) own = row.phrases.includes(q) ? WHOLE : OTHER;
    const other = otherWhole.has(row.code) ? WHOLE : otherStarted.has(row.code) ? OTHER : NONE;
    const rank = Math.min(own, other);
    if (rank !== NONE) ranked.push({ rank, own: row.beyond ? NONE : own, row });
  }
  const place = (code: string) => {
    const i = prefer.indexOf(code);
    return i < 0 ? prefer.length : i;
  };
  const listed = ({ rank, row }: Ranked) =>
    (rank === WHOLE ? otherWhole : rank === OTHER ? otherStarted : null)?.get(row.code) ?? 0;
  return ranked.sort(
    (a, b) =>
      a.rank - b.rank ||
      place(a.row.code) - place(b.row.code) ||
      listed(a) - listed(b) ||
      a.row.name.localeCompare(b.row.name)
  );
}

/**
 * Three typed letters that are a code on record the table lacks, weighed
 * against the names they also start. `list` is what the box offers, in order;
 * `settle` is the airport searched when the form is sent, or null when the
 * visitor must choose.
 *
 * The code's airport almost never has flights here (an airport gets its name
 * in the table once flights for it are held), so the code wins only where
 * that cannot turn a traveller away from a city they more likely meant:
 * - No airport's name or city starts with the letters: the code is that
 *   airport. AZO is Kalamazoo, not "Santa Maria, Azores"; BUS is Batumi, not
 *   "Houston Bush".
 * - A name or a city does start with them ("pho" Phoenix, "tac"
 *   Seattle/Tacoma, "hou" Houston and Houghton): the text is read as text,
 *   as if the code were unknown. One match is that airport and several are a
 *   choice. The code's own row is in the list, after the airports this
 *   airline serves, for the traveller who did mean it.
 * - The code's own airport has flights on record here: the code is that
 *   airport, unless the text would have asked with a served airport among
 *   the choices. Then it asks, the code first.
 * Whether a named airport is served here does not decide between it and the
 * code: stored flights are thin for the smaller sites, and a traveller who
 * types "mun" where neither Munich nor MUN is flown still means Munich.
 */
function readTypedCode(
  query: string,
  limit: number,
  prefer: readonly string[],
  onRecord: OnRecord | undefined,
  served: Served = () => false
): { list: AirportMatch[]; settle: AirportMatch | null } | null {
  const code = recordCode(query, onRecord);
  if (!code) return null;
  const own: AirportMatch = { code, name: NAMES_BEYOND_TABLE[code] ?? "" };
  const q = foldPlace(query);
  const found = rankedRows(query, prefer);
  const names = found.map(({ row }) => asMatch(row));
  const here = names.filter((m) => served(m.code));
  const elsewhere = names.filter((m) => !served(m.code));
  if (served(code)) {
    const asks = names.length > 1 && here.length > 0;
    return { list: [own, ...here, ...elsewhere], settle: asks ? null : own };
  }
  const startsACity = found.some(
    ({ rank, row }) => rank <= STARTS || row.cities.some((city) => city.startsWith(q))
  );
  if (!startsACity) return { list: [own, ...names], settle: own };
  const list = [...here, ...elsewhere];
  // After the served airports, never first, and always among the rows shown.
  list.splice(Math.min(Math.max(here.length, 1), Math.max(limit - 1, 1)), 0, own);
  return { list, settle: names.length === 1 ? names[0] : null };
}

/** The choices a sent box offers: as many as the open list shows. */
const RESOLVE_SHOWN = 8;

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
 * are read by readTypedCode: that airport, named only if
 * NAMES_BEYOND_TABLE holds it, unless a name or a city starts with the same letters.
 */
export function resolveAirport(
  text: string,
  prefer: readonly string[] = [],
  onRecord?: OnRecord,
  served?: Served
): AirportResolution {
  const typed = withoutAirport(text);
  const upper = typed.toUpperCase();
  const code = tableCode(typed);
  if (code && isRetiredAirportCode(code)) {
    const now = currentAirportCode(code);
    return { kind: "code", code: now, name: table().find((r) => r.code === now)?.name ?? null };
  }
  if (code) return { kind: "code", code: upper, name: airportPlaceName(code) };
  const typedCode = readTypedCode(typed, RESOLVE_SHOWN, prefer, onRecord, served);
  if (typedCode?.settle) {
    const { code: settled, name } = typedCode.settle;
    return { kind: "code", code: settled, name: name || null };
  }
  if (typedCode) {
    const { list } = typedCode;
    return { kind: "choose", matches: list.slice(0, RESOLVE_SHOWN), total: list.length };
  }
  const ranked = rankedRows(typed, prefer);
  const [best, next] = ranked;
  if (best) {
    // The one airport whose own name starts with the text is meant, though the
    // text also begins another place's other name: "vancouver" is no choice
    // between YVR and Vancouver Island's Victoria.
    const alone =
      best.own === best.rank && best.rank <= STARTS && ranked.slice(1).every((m) => m.own === NONE);
    if (!next || alone) return { kind: "code", code: best.row.code, name: best.row.name };
    const matches = ranked.slice(0, RESOLVE_SHOWN).map(({ row }) => asMatch(row));
    return { kind: "choose", matches, total: ranked.length };
  }
  if (/^[KP]?[A-Z]{3}$/.test(upper)) return { kind: "code", code: upper, name: null };
  return { kind: "none" };
}
