/**
 * Aircraft an airline is rebuilding as a new type that carries Starlink, where
 * the airline itself has named the new type, the day it first flies and its
 * first routes. United's CRJ450 is a CRJ200 rebuilt with a premium cabin and
 * Starlink: until we verify a rebuilt tail, its flights look exactly like the
 * CRJ200's in every feed we read (FR24 and ADS-B carry the same ICAO type,
 * CRJ2), and the CRJ200's Starlink share, zero, would price them as "no".
 *
 * So on the routes the airline named, from the first flight on, a flight whose
 * odds rest mostly on the old type gets no figure from us: we say the new type
 * flies there and that we can't yet tell which departures get it. Elsewhere
 * the old type's share stands, because nothing yet puts the new type there.
 *
 * Pure: no database, no clock of its own.
 */

import type { FleetFamily, FleetTail } from "../types";
import { normalizeAircraftType } from "./aircraft-families";
import { formatFactDate } from "./rollout-facts";

export interface TypeConversion {
  /** Family the rebuilt aircraft come from (normalizeAircraftType). */
  from: string;
  /** Family of the new type (normalizeAircraftType). */
  to: string;
  /** /fleet/{slug} of the new type's page. */
  slug: string;
  /** The new type as a sentence names it ("CRJ450"). */
  short: string;
  /** The old type as a sentence names it ("CRJ200"). */
  fromShort: string;
  /** The airline's announcement, as its press release words it. */
  announced: string;
  /** First passenger flight, the airline's own date (YYYY-MM-DD, local). */
  firstFlight: string;
  /** Who reported that the first flight flew. */
  flown: { by: string; on: string; url: string };
  /** How many of the old type are to be rebuilt, as reported. */
  planned: string;
  /** The first flight's airports, in words. */
  firstRouteWords: string;
  /** The routes the airline named for the new type, in words. */
  routesWords: string;
  /** The new type as the release describes it, in words. */
  describedAs: string;
  /** Airport pairs the airline named for the new type, flown either way. */
  routes: ReadonlyArray<readonly [string, string]>;
  source: { label: string; url: string; published: string };
}

/** A flight's odds rest "mostly" on the old type at or above this weight share. */
export const CONVERSION_FAMILY_SHARE = 0.5;

const UA_CRJ450: TypeConversion = {
  from: "CRJ-200",
  to: "CRJ-450",
  slug: "crj-450",
  short: "CRJ450",
  fromShort: "CRJ200",
  announced: "2026-12-16",
  firstFlight: "2026-12-18",
  // "According to United Airlines, passenger service began December 18, 2026,
  // between Chicago O'Hare … and South Bend"; "SkyWest expects to convert
  // about 50 CRJ200s into CRJ450s by 2028, per a third-quarter regulatory
  // filing."
  flown: {
    by: "TravelHost",
    on: "2026-12-23",
    url: "https://travel.yahoo.com/flights/articles/united-launches-41-seat-chicago-013300677.html",
  },
  planned: "SkyWest, which flies them, expects to convert about 50 by 2028",
  firstRouteWords: "Chicago O'Hare (ORD) to South Bend (SBN)",
  routesWords:
    "from Chicago to South Bend (SBN) and Fort Wayne (FWA), with more routes to be announced in 2027",
  describedAs:
    "a reimagined and redesigned version of the CRJ200, operated by SkyWest, with 41 seats: 7 United First and 34 economy, including four rows of Economy Plus",
  // "The CRJ450 will first fly from Chicago to South Bend (SBN) and Fort
  // Wayne, Indiana (FWA) with additional routes to be announced in 2027."
  routes: [
    ["ORD", "SBN"],
    ["ORD", "FWA"],
  ],
  source: {
    label: "United press release (PR Newswire)",
    url: "https://www.prnewswire.com/news-releases/uniteds-most-premium-regional-jet-takes-flight-this-month-302969689.html",
    published: "2026-12-16",
  },
};

const CONVERSIONS: Readonly<Record<string, readonly TypeConversion[]>> = {
  UA: [UA_CRJ450],
};

/**
 * Airframes an airline no longer flies as built, by family → the type every
 * one of them is, or is being, rebuilt as. A CRJ550 is a CRJ700 cut to 50
 * seats, and FR24, united.com and the FAA (CL-600-2C10) may all name it by the
 * airframe, so none of them can tell the two apart. United had 10 CRJ700s
 * flying at the end of 2025 and two more awaiting conversion (its 10-K); by 30
 * Dec 2026 the community sheet lists none, and united.com last named one on 11
 * September.
 */
const FULLY_REBUILT: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  UA: { "CRJ-700": "CRJ-550" },
};

/** The type a tail of this airline flies as, given the name a feed has for it. */
export function flownType(code: string, type: string | null): string | null {
  const rebuilt = Object.hasOwn(FULLY_REBUILT, code) ? FULLY_REBUILT[code] : null;
  return rebuilt?.[normalizeAircraftType(type)] ?? type;
}

export function conversionsFor(code: string): readonly TypeConversion[] {
  return Object.hasOwn(CONVERSIONS, code) ? CONVERSIONS[code] : [];
}

export function conversionForSlug(code: string, slug: string): TypeConversion | null {
  return conversionsFor(code).find((c) => c.slug === slug) ?? null;
}

/** The conversion whose old type is `family`, if the airline is rebuilding it. */
export function conversionFrom(code: string, family: string): TypeConversion | null {
  return conversionsFor(code).find((c) => c.from === family) ?? null;
}

/**
 * The conversion whose new type is one of `types` (raw aircraft names, as the
 * roster and the listings store them): the tail is a rebuilt jet.
 */
export function conversionTo(
  code: string,
  types: ReadonlyArray<string | null | undefined>
): TypeConversion | null {
  const families = new Set(types.filter((t) => t).map((t) => normalizeAircraftType(t)));
  return conversionsFor(code).find((c) => families.has(c.to)) ?? null;
}

/**
 * Where a rebuilt tail's reads start to speak of the new type: the start of
 * the airline's announcement day, UTC. A read before it read the old type,
 * whatever it found (database.ts rebuiltUnreadNegatives drops a settle made
 * of such reads; the tail's page dates them as before the rebuild).
 */
export function conversionAnnouncedSec(conv: TypeConversion): number {
  return Date.parse(`${conv.announced}T00:00:00Z`) / 1000;
}

/** The pair is one the airline named for the new type, in either direction. */
export function onConversionRoute(
  conv: Pick<TypeConversion, "routes">,
  origin: string | null | undefined,
  destination: string | null | undefined
): boolean {
  if (!origin || !destination) return false;
  const o = airportKey(origin);
  const d = airportKey(destination);
  return conv.routes.some(([a, b]) => (a === o && b === d) || (a === d && b === o));
}

/** IATA, or the K/P ICAO form of one ("KORD"): the pairs above are IATA. */
const airportKey = (raw: string): string => {
  const code = raw.trim().toUpperCase();
  return /^[KP][A-Z]{3}$/.test(code) ? code.slice(1) : code;
};

/**
 * The conversion that leaves a flight's odds unknowable: the flight flies (or
 * is asked on) a pair the airline named for the new type, and the old type
 * carries at least half the weight behind its odds. A dated ask counts from
 * the new type's first flight; an undated one, about the flights ahead, from
 * the day the airline announced it (`today`). Dates are YYYY-MM-DD.
 */
export function conversionOnFlight(
  code: string,
  legs: ReadonlyArray<{ origin: string; destination: string }>,
  families: ReadonlyMap<string, number>,
  day: string | null,
  today: string
): TypeConversion | null {
  let total = 0;
  for (const w of families.values()) total += w;
  if (total <= 0) return null;
  for (const conv of conversionsFor(code)) {
    if (day !== null ? day < conv.firstFlight : today < conv.announced) continue;
    if (!legs.some((l) => onConversionRoute(conv, l.origin, l.destination))) continue;
    if ((families.get(conv.from) ?? 0) / total >= CONVERSION_FAMILY_SHARE) return conv;
  }
  return null;
}

/**
 * Why such a flight gets no odds, in one passage every surface prints whole.
 * Worded without tense so it reads the same before and after the first flight.
 */
export function conversionOddsNote(conv: TypeConversion, airline: string): string {
  return `${airline} named this route for its new ${conv.short}, a ${conv.fromShort} rebuilt with Starlink, with its first flight on ${formatFactDate(conv.firstFlight)} (${airline} release, ${formatFactDate(conv.source.published)}). This flight has mostly had ${conv.fromShort}s, which have no Starlink, and we can't yet tell which departures get the ${conv.short}, so we give no odds. Check again once the aircraft is assigned, about 2 days before departure.`;
}

/** Short form for a table cell. */
export function conversionOddsLabel(conv: TypeConversion): string {
  return `Unknown: new ${conv.short}`;
}

/**
 * What a new type's page can say before its first tails reach us: the
 * airline's announcement, and the tails we have verified. A rebuilt jet may
 * still carry its old type's name in every feed we read, so an old-type tail
 * that reads Starlink is counted here too, under its own label: the old type
 * had none, so such a read is a rebuilt jet or a mistake worth seeing.
 */
export interface AnnouncedType {
  conv: TypeConversion;
  airline: string;
  /** Where we verify a tail ("united.com"). */
  site: string;
  /** Verified Starlink on the airline's site, named as the new type. */
  verified: FleetTail[];
  /** Verified Starlink on the airline's site, still named as the old type. */
  verifiedOldName: FleetTail[];
  /** On the fleet sheet's Starlink list, not yet verified, under either name. */
  listed: FleetTail[];
  /** Named as the new type, with no Starlink reading yet. */
  unchecked: FleetTail[];
}

export function announcedType(
  conv: TypeConversion,
  airline: string,
  site: string,
  families: ReadonlyArray<Pick<FleetFamily, "family" | "tails">>
): AnnouncedType {
  const tailsOf = (family: string) => families.find((f) => f.family === family)?.tails ?? [];
  const named = tailsOf(conv.to);
  const old = tailsOf(conv.from);
  const byTail = (a: FleetTail, b: FleetTail) => a.tail.localeCompare(b.tail);
  return {
    conv,
    airline,
    site,
    verified: named.filter((t) => t.provider === "starlink").sort(byTail),
    verifiedOldName: old.filter((t) => t.provider === "starlink").sort(byTail),
    listed: [...named, ...old].filter((t) => t.provider === "starlink_listed").sort(byTail),
    unchecked: named.filter((t) => t.provider === "unknown").sort(byTail),
  };
}

/** "TravelHost reported on Dec 23, 2026": who says so, after the claim. */
export const reportedWords = (conv: TypeConversion): string =>
  `${conv.flown.by} reported on ${formatFactDate(conv.flown.on)}`;

const tailsWord = (n: number) => (n === 1 ? "one" : `${n}`);

/** The page's lead: the airline's word, then what we have verified. */
export function announcedAnswer(m: AnnouncedType): { headline: string; sentence: string } {
  const { conv, airline } = m;
  const claim = `${airline} says its ${conv.short} comes with Starlink Wi-Fi, free for MileagePlus members.`;
  const v = m.verified.length + m.verifiedOldName.length;
  const ours =
    v === 0
      ? `We haven't verified a ${conv.short} on ${m.site} yet.`
      : `We've verified ${tailsWord(v)} with Starlink on ${m.site}.`;
  const n = m.listed.length;
  const listed =
    n === 0
      ? ""
      : ` The fleet sheet lists ${n === 1 ? "one" : n}${v === 0 ? "" : " more"} with Starlink, not yet verified by us.`;
  return { headline: `Yes, per ${airline}.`, sentence: `${claim} ${ours}${listed}` };
}

export function announcedFaq(m: AnnouncedType): Array<{ q: string; a: string }> {
  const { conv, airline } = m;
  const release = `${airline}'s ${formatFactDate(conv.source.published)} release`;
  const answer = announcedAnswer(m);
  return [
    {
      q: `Does the ${airline} ${conv.short} have Starlink?`,
      a: `${answer.headline} ${answer.sentence}`,
    },
    {
      q: `When did the ${conv.short} start flying?`,
      a: `Its first flight was on ${formatFactDate(conv.firstFlight)}, ${conv.firstRouteWords}, ${reportedWords(conv)}. ${release} says it will first fly ${conv.routesWords}.`,
    },
    {
      q: `Is the ${conv.short} a ${conv.fromShort}?`,
      a: `Yes. ${release} calls it ${conv.describedAs}. ${airline}'s ${conv.fromShort}s have no Starlink.`,
    },
    {
      q: `How do I know if my flight has a ${conv.short}?`,
      a: `${airline} assigns the aircraft about 1–2 days before departure. Check your flight then: a rebuilt jet may still show as a ${conv.fromShort} in flight data until we verify its tail.`,
    },
  ];
}

/** The search snippet: the airline's claim with its day, then ours. */
export function announcedDescription(m: AnnouncedType): string {
  const { conv, airline } = m;
  const v = m.verified.length + m.verifiedOldName.length;
  const ours = v === 0 ? "None verified by us yet." : `${tailsWord(v)} verified by us so far.`;
  return `${airline} says its new ${conv.short}, a rebuilt ${conv.fromShort}, has Starlink free for MileagePlus members; first flight ${formatFactDate(conv.firstFlight)}. ${ours.charAt(0).toUpperCase()}${ours.slice(1)}`;
}
