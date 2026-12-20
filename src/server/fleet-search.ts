/**
 * /fleet?q=…: one box that takes a tail, an aircraft type or a flight number
 * and answers with the page for it. It rides /fleet's own route (and its
 * metric tag) so the route budget stays where it is, and it works with no
 * script: the form is a plain GET, a single match is a 302, and anything else
 * is the fleet page with a short list or a plain "nothing matches" on top.
 * A word out of a type's name ("max", "neo") is such a list, of the types it
 * names.
 *
 * A route ("SFO EWR", "sfo to ewr", "KSFO-KEWR") or an airport typed here,
 * which matches nothing above, goes where the site answers it (deps.place),
 * and one the site has no flights for is said plainly. So does a ship number
 * ("#3237", "ship 3237"; deps.ship), read first, since its digits alone
 * would be a flight.
 *
 * Only our own paths come out of here, built from what matched — never the
 * query — so the box cannot be turned into an open redirect.
 */
import { normalizeAircraftType } from "../airlines/aircraft-families";
import {
  type AircraftPageDef,
  aliasFragment,
  ambiguousAircraftPages,
  ambiguousTypeFamilies,
  sectionAliasAirlines,
} from "../airlines/aircraft-pages";
import {
  CANONICAL_FLIGHT_PERMALINK,
  canonicalFlightFor,
  canonicalFlightInput,
  detectMarketingCarrier,
  flightInputRules,
  icaoCallsignToIata,
  isFlightZero,
  stripFlightNumberZeros,
} from "../airlines/flight-number";
import type { AirlineConfig } from "../airlines/registry";
import { operatorFlight } from "./typed-dead-ends";

/** Longer than any tail, type name or flight number we answer for. */
export const FLEET_QUERY_MAX = 40;
/** Partial-tail matches listed at most. */
export const TAIL_PREFIX_LIMIT = 24;

export interface FleetSearchHit {
  kind: "tail" | "type" | "flight" | "airport";
  href: string;
  label: string;
}

export type FleetSearchResult =
  | { kind: "go"; href: string }
  | {
      kind: "list";
      query: string;
      hits: FleetSearchHit[];
      partial: boolean;
      total: number;
      /** Types the query names that the by-type list shows but no page serves. */
      listed?: string[];
      /** The airport whose departure boards the hits are (the hub's lone
       * airport, answered on each airline's own site). */
      airport?: string;
    }
  | { kind: "none"; query: string; reason: "empty" | "too_long" | "no_match" }
  | {
      kind: "none";
      query: string;
      reason: "place";
      /** What the text was read as, and its codes (IATA) for the sentence. */
      place: "route" | "airport";
      codes: string[];
    }
  | { kind: "none"; query: string; reason: "listed_only"; listed: string[] }
  | { kind: "none"; query: string; reason: "ship"; ship: string }
  /** The hub: a type no plane on its list is (an A380), named by family. */
  | { kind: "none"; query: string; reason: "unlisted_type"; family: string };

/** A row of /fleet's by-type list: its label, and every name it goes by. */
export interface ListedType {
  label: string;
  names: readonly string[];
  /** The family key the list groups the row's planes by. */
  family?: string;
}

export interface FleetSearchDeps {
  /** The site's airline; null on the hub. */
  pinned: AirlineConfig | null;
  /** Type pages this host serves. */
  types: readonly AircraftPageDef[];
  /** Names of the types /fleet's by-type list shows that have no page here
   * (too few tails, or no page built for them), so a query that names one is
   * told it is in the list rather than that no such type exists. */
  listed?: readonly ListedType[];
  /** Where this host answers for a typed tail (own page, sister site or its
   * /fleet row); null when no airline here has it. */
  tailUrl: (typed: string) => string | null;
  /** Every tail the page lists, for partial matches. */
  tails: readonly string[];
  /** Where a listed tail's answer is. */
  listedTailHref: (tail: string) => string;
  /** A route or an airport the text reads as, and where this host answers
   * it (an address built from the codes, never the text); null for neither. */
  place?: (typed: string) => FleetPlace | null;
  /** A ship number the text reads as, and its plane's answer here (href
   * null when no plane carries it); null when the text is none. */
  ship?: (typed: string) => { ship: string; href: string | null } | null;
  /** Where a flight number goes, built from the flight read; absent, its
   * /check-flight page on this host. */
  flightHref?: (flightNumber: string) => string;
  /** The hub's read of a regional airline's own code for a tracked
   * airline's flight (GoJet's G7 4174): where it is answered, else null.
   * An airline's site reads its own regionals (operatorFlight). */
  operatedHref?: (typed: string) => string | null;
  /** An airline the text names, by name or code, and where it is answered,
   * with `rest` (a type typed after the name) asked there too; null for none.
   * Only the hub has one: an airline's own site answers its airline's planes,
   * and another airline's name there is no search of it. */
  airline?: (typed: string, rest?: string) => string | null;
}

export type FleetPlace =
  | { kind: "go"; href: string }
  | { kind: "none"; place: "route" | "airport"; codes: string[] }
  /** An airport with departure boards on other sites (the hub's, on each
   * airline's own), each a link. */
  | { kind: "boards"; airport: string; boards: Array<{ label: string; href: string }> };

/** Read only once nothing else matched: a code is never a type, tail or
 * flight that was found. */
function placeAnswer(place: FleetPlace | null, q: string): FleetSearchResult | null {
  if (!place) return null;
  if (place.kind === "go") return { kind: "go", href: place.href };
  if (place.kind === "boards") {
    if (place.boards.length === 1) return { kind: "go", href: place.boards[0].href };
    const hits = place.boards.map((b) => ({ kind: "airport" as const, ...b }));
    return {
      kind: "list",
      query: q,
      hits,
      partial: false,
      total: hits.length,
      airport: place.airport,
    };
  }
  return {
    kind: "none",
    query: echoFleetQuery(q),
    reason: "place",
    place: place.place,
    codes: place.codes,
  };
}

const compact = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const MAKERS = /^(boeing|airbus|embraer|bombardier|mitsubishi)/;

/** A short, safe echo of what was typed; React escapes it. */
export function echoFleetQuery(raw: string): string {
  const q = raw.replace(/\s+/g, " ").trim();
  return q.length > 24 ? `${q.slice(0, 24)}…` : q;
}

function typeHits(q: string, deps: FleetSearchDeps): FleetSearchHit[] {
  if (!deps.pinned || deps.types.length === 0) return [];
  const key = compact(q);
  if (!key) return [];
  const bare = key.replace(MAKERS, "");
  const served = new Set(deps.types.map((d) => d.slug));
  const hyphenated = q.toLowerCase().trim().replace(/\s+/g, "-");
  // A two-way name ("737-8") is both pages, never a guess between them.
  const twoWay = ambiguousAircraftPages(deps.pinned.code, hyphenated).filter((d) =>
    served.has(d.slug)
  );
  const matched = twoWay.length
    ? twoWay
    : deps.types.filter((d) => {
        const keys = [d.slug, d.short, d.name, d.family, ...d.aliases].map(compact);
        return keys.some((k) => k === key || (bare && k.replace(MAKERS, "") === bare));
      });
  return matched.map((d) => ({
    kind: "type",
    href: `/fleet/${d.slug}${aliasFragment(d, key)}`,
    label: d.name,
  }));
}

/** A name as the words a visitor might type one of: "Airbus A321neo" is
 * airbus, a, 321, neo; "737-max-8" is 737, max, 8. */
const words = (s: string) => s.toLowerCase().match(/[a-z]+|\d+/g) ?? [];

/**
 * A word from a type's name ("max", "neo", "boeing 737") when the whole name
 * was not typed. Always offered as a list, never a redirect: "max" is two
 * types, and where only one of them has a page a silent hop would read as the
 * answer for both (the note above MAX8_ALIASES). A lone short word ("8", "er")
 * is in too many names to mean any of them, and a bare number means a type
 * only as its model ("737", "787"): "800" or "200" alone stays the flight.
 */
function looseTypeHits(q: string, deps: FleetSearchDeps): FleetSearchHit[] {
  if (!deps.pinned) return [];
  const match = looseMatcher(q);
  if (!match) return [];
  return deps.types
    .filter((d) => match(d.name, [d.slug, d.short, d.name, ...d.aliases]))
    .map((d) => ({ kind: "type", href: `/fleet/${d.slug}`, label: d.name }));
}

/** The loose rule over a type's display name and all its names, or null when
 * the query can't name a type loosely (no word of three or more). */
function looseMatcher(q: string): ((name: string, names: readonly string[]) => boolean) | null {
  const typed = words(q);
  if (!typed.some((w) => w.length >= 3)) return null;
  const bareNumber = typed.length === 1 && /^\d+$/.test(typed[0]);
  return (name, names) => {
    if (bareNumber) return words(name).find((w) => /^\d/.test(w)) === typed[0];
    const known = new Set(names.flatMap(words));
    return typed.every((w) => known.has(w));
  };
}

/** The by-type list's names, with no page here, that the query names. The
 * hub has no type pages but draws the bars too, so it is not left out. */
function listedTypeHits(q: string, deps: FleetSearchDeps): string[] {
  if (!deps.listed?.length) return [];
  const key = compact(q);
  const match = looseMatcher(q);
  return deps.listed
    .filter((t) => t.names.some((n) => compact(n) === key) || (match?.(t.label, t.names) ?? false))
    .map((t) => t.label);
}

/** Airbus's ICAO codes for the neo (A19N, A20N, A21N), as the names the type
 * normalizer reads; it knows A21N alone. */
const AIRBUS_NEO_CODE = /^a(19|20|21)n$/;

/**
 * A typed text shaped as a type's name, maker aside, with its spaces taken
 * out: the model first ("a320", "737", "e175", "crj"), then only a variant's
 * marks ("-251n", "neo", "max 8", "-900er", "lr"); null otherwise. The
 * normalizer finds a type anywhere in a string, so without this a flight
 * ("AA777", "B6 1717"), a registration ("N717JL", "N7378A") or a phrase
 * ("gate A320") would light a row instead of hearing that nothing matches.
 *
 * The model is read as typed: a space among its digits, or a digit straight
 * after it that does not start a three-digit series, makes it a flight.
 * Aegean is A3 and at most four digits, so "A3201" and "A3 210" are its
 * flights; a variant puts a hyphen, a space, a mark or a whole series after
 * the model ("A320-251N", "A320 251N", "A320neo", "a320200", "777300er").
 */
const TYPE_MODEL =
  /^(?:(?:a ?\d{3}|a ?\d\dn|(?:b ?)?7\d7|e[- ]?\d{3})(?!\d(?!\d{2}(?!\d)))|emb|erj|crj)/;
const TYPE_MARKS = /^(?:[-\d]|neo|ceo|max|er|lr|sc|nx|x|n)*$/;
const unspaced = (s: string) => s.replace(/\s+/g, "");

function typeShape(q: string): string | null {
  const typed = q.toLowerCase().trim().replace(MAKERS, "").trimStart();
  const model = typed.match(TYPE_MODEL)?.[0];
  if (!model) return null;
  return TYPE_MARKS.test(unspaced(typed.slice(model.length))) ? unspaced(typed) : null;
}

/** The families the type normalizer puts a typed name in: the rule that sorts
 * planes into the by-type rows, so "A320neo" is the A320 row's. A two-way name
 * is both families; bare digits are a flight or a model, never a variant. */
function typedFamilies(q: string): readonly string[] {
  if (/^\d+$/.test(q)) return [];
  const twoWay = ambiguousTypeFamilies(q.toLowerCase().replace(/\s+/g, "-"));
  if (twoWay.length) return twoWay;
  const shape = typeShape(q);
  if (!shape) return [];
  const family = normalizeAircraftType(
    AIRBUS_NEO_CODE.test(shape) ? shape.replace(AIRBUS_NEO_CODE, "a3$1neo") : shape
  );
  return family === "other" || family === "unknown" ? [] : [family];
}

/**
 * A variant no page or alias spells ("A320neo", "A20N", "A320-251N") names the
 * row its planes are grouped in, and that row's page where there is one. Only
 * reached when nothing else matched, so an answer that found anything before
 * is unchanged; always a list or a note, never a redirect.
 */
function variantAnswer(q: string, deps: FleetSearchDeps): FleetSearchResult | null {
  const families = typedFamilies(q);
  if (families.length === 0) return null;
  const hits: FleetSearchHit[] = deps.pinned
    ? deps.types
        .filter((d) => families.includes(d.family))
        .map((d) => ({ kind: "type", href: `/fleet/${d.slug}`, label: d.name }))
    : [];
  const listed = (deps.listed ?? [])
    .filter((t) => t.family !== undefined && families.includes(t.family))
    .map((t) => t.label);
  if (hits.length > 0) {
    return {
      kind: "list",
      query: q,
      hits,
      partial: false,
      total: hits.length,
      ...(listed.length ? { listed } : {}),
    };
  }
  return listed.length > 0
    ? { kind: "none", query: echoFleetQuery(q), reason: "listed_only", listed }
    : null;
}

function flightHit(q: string, deps: FleetSearchDeps): FleetSearchHit | null {
  // Digits split by a hyphen are a type's name ("737-8"), not flight 7378.
  if (/\d\s*-\s*\d/.test(q)) return null;
  const own = deps.pinned ? canonicalFlightFor(flightInputRules(deps.pinned), q) : null;
  const generic = stripFlightNumberZeros(icaoCallsignToIata(canonicalFlightInput(q)));
  // Past the site's own numbers: on the hub an airline it tracks, and on an
  // airline's site another airline's flight by its two-letter code, which
  // /check-flight answers by saying where to ask. A wider guess reads type
  // names and registrations as flights (E175 as "E1 75", N12345 as "N1 2345").
  // A regional airline's own code for the site's flight (G74174, SKW5212)
  // goes as typed: /check-flight reads it.
  const operated = !own && deps.pinned ? operatorFlight(deps.pinned, q) : null;
  if (operated) {
    const [spelled] = operated.spellings;
    return { kind: "flight", href: `/check-flight/${spelled}`, label: spelled };
  }
  const hubOperated = deps.pinned ? null : deps.operatedHref?.(q);
  if (hubOperated) return { kind: "flight", href: hubOperated, label: canonicalFlightInput(q) };
  // The hub reads every airline's two-letter code too: its own flight check
  // answers any airline's flight (deps.flightHref says where), as a site's
  // /check-flight does.
  const fn =
    own ??
    (/^[A-Z]{2}\d/.test(generic) || (!deps.pinned && detectMarketingCarrier(generic))
      ? generic
      : null);
  if (!fn || !CANONICAL_FLIGHT_PERMALINK.test(fn) || isFlightZero(fn)) return null;
  return { kind: "flight", href: deps.flightHref?.(fn) ?? `/check-flight/${fn}`, label: fn };
}

function tailHits(
  q: string,
  deps: FleetSearchDeps
): { exact: FleetSearchHit[]; partial: FleetSearchHit[]; total?: number } {
  const typed = q.toUpperCase().replace(/[\s-]/g, "");
  if (!/^[A-Z0-9]{2,7}$/.test(typed)) return { exact: [], partial: [] };
  const url = deps.tailUrl(typed);
  const norm = (t: string) => t.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (url) {
    const tail = deps.tails.find((t) => norm(t) === typed || norm(t) === `N${typed}`) ?? typed;
    return {
      exact: [{ kind: "tail", href: url, label: tail.startsWith("N") ? tail : `N${tail}` }],
      partial: [],
    };
  }
  // A listed tail spelled another way (A7-BEA as A7BEA): its row.
  const listed = deps.tails.find((t) => norm(t) === typed);
  if (listed)
    return {
      exact: [{ kind: "tail", href: deps.listedTailHref(listed), label: listed }],
      partial: [],
    };
  // The start of a tail, with a digit in it so "UA" or "MAX" lists nothing.
  if (typed.length < 3 || !/\d/.test(typed)) return { exact: [], partial: [] };
  const starts = deps.tails.filter((t) => {
    const n = norm(t);
    return n.startsWith(typed) || n.startsWith(`N${typed}`);
  });
  return {
    exact: [],
    total: starts.length,
    partial: starts
      .slice(0, TAIL_PREFIX_LIMIT)
      .map((t) => ({ kind: "tail", href: deps.listedTailHref(t), label: t })),
  };
}

export function resolveFleetQuery(raw: string, deps: FleetSearchDeps): FleetSearchResult {
  if (raw.length > FLEET_QUERY_MAX * 4) {
    return { kind: "none", query: echoFleetQuery(raw), reason: "too_long" };
  }
  // Fullwidth forms (ＵＡ１２３, Ｎ３７５３６) from CJK keyboards read as their
  // ASCII spelling. NFKC can turn ＜ or ／ into < or / too; that is safe here,
  // since nothing typed reaches a path and React escapes the echo.
  const q = raw.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!q) return { kind: "none", query: "", reason: "empty" };
  if (q.length > FLEET_QUERY_MAX)
    return { kind: "none", query: echoFleetQuery(q), reason: "too_long" };
  const ship = deps.ship?.(q);
  if (ship) {
    return ship.href
      ? { kind: "go", href: ship.href }
      : { kind: "none", query: echoFleetQuery(q), reason: "ship", ship: ship.ship };
  }

  // On the hub, one airline's name for part of a type ("coastliner") is that
  // airline's, asked on its own site as "united coastliner" is.
  const section = sectionAirlineAnswer(q, deps);
  if (section) return { kind: "go", href: section };

  const types = typeHits(q, deps);
  const tails = tailHits(q, deps);
  const flight = flightHit(q, deps);
  const exact = [...types, ...tails.exact, ...(flight ? [flight] : [])];
  if (types.length === 0) {
    const loose = looseTypeHits(q, deps);
    // A type the list below shows is answered as one even with no page, so
    // "787" with no 787 page is never a silent hop to flight UA787.
    const listed = listedTypeHits(q, deps);
    if (loose.length > 0 || listed.length > 0) {
      const hits = [...loose, ...exact];
      if (hits.length === 0) {
        return { kind: "none", query: echoFleetQuery(q), reason: "listed_only", listed };
      }
      return {
        kind: "list",
        query: q,
        hits,
        partial: false,
        total: hits.length,
        ...(listed.length ? { listed } : {}),
      };
    }
  }
  if (exact.length === 1) return { kind: "go", href: exact[0].href };
  if (exact.length > 1)
    return { kind: "list", query: q, hits: exact, partial: false, total: exact.length };
  if (tails.partial.length > 0) {
    return {
      kind: "list",
      query: q,
      hits: tails.partial,
      partial: true,
      total: tails.total ?? tails.partial.length,
    };
  }
  const variant = variantAnswer(q, deps);
  if (variant) return variant;
  const place = deps.place?.(q) ?? null;
  if (place && place.kind !== "none") return placeAnswer(place, q);
  const airline = airlineAnswer(q, deps);
  if (airline) return { kind: "go", href: airline };
  if (place) return placeAnswer(place, q);
  // The hub's list holds few airlines: a type none of them flies is said to
  // be that, not a type we never heard of.
  const [family] = deps.pinned ? [] : typedFamilies(q);
  if (family) return { kind: "none", query: echoFleetQuery(q), reason: "unlisted_type", family };
  return { kind: "none", query: echoFleetQuery(q), reason: "no_match" };
}

/** Words after an airline's name that ask for the airline as a whole. */
const AIRLINE_TAIL_WORDS = /^(?:starlink|wifi|wi-fi|internet|fleet|planes?|aircraft|jets?)$/i;

/**
 * An airline typed by name or code ("Emirates", "qatar airways", "UA",
 * "United starlink"), or by name before a type ("Emirates A380", "united
 * 787"): its page. Read only once nothing else matched, so a flight ("UA
 * 123") or a tail is never taken for its airline.
 */
function airlineAnswer(q: string, deps: FleetSearchDeps): string | null {
  if (!deps.airline) return null;
  const words = q.split(" ");
  while (words.length > 1 && AIRLINE_TAIL_WORDS.test(words[words.length - 1])) words.pop();
  const whole = deps.airline(words.join(" "));
  if (whole) return whole;
  for (let n = words.length - 1; n >= 1; n--) {
    const rest = words.slice(n).join(" ");
    if (!typeShape(rest) && sectionAliasAirlines(rest).length === 0) continue;
    const named = deps.airline(words.slice(0, n).join(" "), rest);
    if (named) return named;
  }
  return null;
}

/** A name for part of one airline's type ("coastliner"), typed on the hub:
 * that airline's answer with the name asked there. Null on an airline's own
 * site, whose type pages read it, and for a name two airlines share. */
function sectionAirlineAnswer(typed: string, deps: FleetSearchDeps): string | null {
  if (deps.pinned || !deps.airline) return null;
  const owners = sectionAliasAirlines(typed);
  return owners.length === 1 ? deps.airline(owners[0], typed) : null;
}
