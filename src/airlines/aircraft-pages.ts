/**
 * The /fleet/{slug} aircraft-type pages: which types get a page on which
 * tenant, how a URL segment resolves to one, and the verdict copy each page
 * leads with. Travelers search by type ("does the United 737-800 have
 * Starlink") because booking sites show a type, never a tail.
 *
 * Pure: page data arrives from getAircraftTypePageData, so every wording rule
 * here is unit-testable without a database.
 */

import { UNSETTLED_LABEL } from "../components/fleet/providers";
import { lowerFirst, pct } from "../components/ui/format";
import type {
  AircraftTypePageData,
  AircraftTypePipeline,
  AircraftVerdictKind,
  WifiProvider,
} from "../types";
import { article } from "../utils/grammar";
import { sheetDated } from "../utils/sheet-stamp";
import { afterCount } from "./aircraft-families";
import { passedGoalSuffix } from "./fact-goal";
import { type RolloutFact, factsForCode, formatFactDate } from "./rollout-facts";
import { conversionFrom, reportedWords } from "./type-conversions";

export type AircraftPageTenant = "UA" | "AS";

export interface AircraftPageDef {
  slug: string;
  /** normalizeAircraftType family key. */
  family: string;
  name: string;
  /** H1/title form — keeps "/900ER"-style suffixes out of the title budget. */
  short: string;
  aliases: readonly string[];
  /** Raw-type splits shown as a table; dropped unless they cover every tail. */
  variants?: ReadonlyArray<{ label: string; match: RegExp }>;
  /** Serve only with a tagged dated fact or a confirmed tail: where the airline
   * publishes no per-tail status, an unconfirmed type has nothing true to say. */
  requiresSourcedFact?: boolean;
  /** Aliases that name a part of the type with its own section on the page,
   * mapped to that section's id: the find box and the alias URL land on it. */
  sectionAliases?: Readonly<Record<string, string>>;
  /** The airline plans to retire the type: what it has said of it, printed
   * after its fleet-wide target. That target names no types, so it is then
   * not said to cover this one, and no monthly pace is worked out from it
   * (outlook/published.ts). Restates the type's own facts in
   * rollout-facts.ts (tests/retiring-types.test.ts). */
  retiring?: string;
}

export const MIN_TYPE_TAILS = 5;

// Aliases never include "737-8" / "737-9" (Boeing's own names for the MAX 8/9,
// which travelers also type for the 737-800/900), bare "737", or "max": each
// would silently send someone to the wrong type.
const MAX8_ALIASES = ["737-max8", "737max8", "b38m", "38m", "max-8", "max8", "737-8-max"];
const MAX9_ALIASES = ["737-max9", "737max9", "b39m", "39m", "max-9", "max9", "737-9-max"];
const E175_ALIASES = ["erj-175", "erj175", "embraer-175", "embraer-e175", "e-175"];

const UA_A319_A320_RETIRING =
  'United\'s own tracker listed its A319s and A320s as "Coming soon" on Nov 9, 2026, Air Data News reported. United also plans to retire both types by 2030, AirlineGeeks reported on Oct 21, 2025.';

export const AIRCRAFT_PAGES: Record<AircraftPageTenant, readonly AircraftPageDef[]> = {
  UA: [
    {
      slug: "e175",
      family: "E175",
      name: "Embraer E175",
      short: "E175",
      aliases: [...E175_ALIASES, "e175sc"],
    },
    {
      slug: "crj-550",
      family: "CRJ-550",
      name: "Bombardier CRJ550",
      short: "CRJ550",
      aliases: ["crj550", "crj-550er"],
    },
    {
      slug: "a321neo",
      family: "A321",
      name: "Airbus A321neo",
      short: "A321neo",
      // "coastliner": United's own name for a subfleet of these planes
      // (announced-subfleets.ts), answered in its own section of this page.
      aliases: ["a321", "a321-neo", "airbus-a321neo", "a321xlr", "a21n", "coastliner"],
      sectionAliases: { coastliner: "coastliner" },
      variants: [
        { label: "A321XLR", match: /XLR/i },
        { label: "A321neo", match: /A321/i },
      ],
    },
    {
      slug: "737-800",
      family: "B737-800",
      name: "Boeing 737-800",
      short: "737-800",
      aliases: ["738", "b738", "737800", "boeing-737-800"],
    },
    {
      slug: "737-900",
      family: "B737-900",
      name: "Boeing 737-900/900ER",
      short: "737-900",
      // No variant split: FR24 labels some -900ERs plain "737-900", so an
      // ER/non-ER table would misfile tails.
      aliases: ["739", "b739", "737900", "737-900er", "boeing-737-900"],
    },
    {
      slug: "737-max-9",
      family: "B737-MAX9",
      name: "Boeing 737 MAX 9",
      short: "737 MAX 9",
      aliases: MAX9_ALIASES,
    },
    {
      slug: "777",
      family: "B777",
      name: "Boeing 777",
      short: "777",
      aliases: ["b777", "boeing-777", "777-200", "777-200er", "777-300er", "77w"],
      variants: [
        { label: "777-300ER", match: /777-3/ },
        { label: "777-200/200ER", match: /777-2/ },
      ],
    },
    {
      slug: "737-max-8",
      family: "B737-MAX8",
      name: "Boeing 737 MAX 8",
      short: "737 MAX 8",
      aliases: MAX8_ALIASES,
    },
    {
      slug: "787",
      family: "B787",
      name: "Boeing 787 Dreamliner",
      short: "787",
      aliases: ["b787", "boeing-787", "dreamliner", "787-8", "787-9", "787-10"],
      variants: [
        { label: "787-10", match: /787-10/ },
        { label: "787-9", match: /787-9/ },
        { label: "787-8", match: /787-8/ },
      ],
    },
    {
      slug: "737-700",
      family: "B737-700",
      name: "Boeing 737-700",
      short: "737-700",
      aliases: ["73g", "b737-700", "737700", "boeing-737-700"],
    },
    {
      slug: "757",
      family: "B757",
      name: "Boeing 757",
      short: "757",
      aliases: ["b757", "boeing-757", "757-200", "757-300"],
      variants: [
        { label: "757-300", match: /757-3/ },
        { label: "757-200", match: /757-2/ },
      ],
    },
    {
      slug: "767",
      family: "B767",
      name: "Boeing 767",
      short: "767",
      aliases: ["b767", "boeing-767", "767-300", "767-300er", "767-400", "767-400er"],
      variants: [
        { label: "767-400ER", match: /767-4/ },
        { label: "767-300ER", match: /767-3/ },
      ],
    },
    {
      slug: "a319",
      family: "A319",
      name: "Airbus A319",
      short: "A319",
      aliases: ["airbus-a319"],
      retiring: UA_A319_A320_RETIRING,
    },
    {
      slug: "a320",
      family: "A320",
      name: "Airbus A320",
      short: "A320",
      aliases: ["airbus-a320"],
      retiring: UA_A319_A320_RETIRING,
    },
    // Served before its first tails reach us, from United's own announcement
    // (type-conversions.ts): see announcedTypePage in app.ts.
    {
      slug: "crj-450",
      family: "CRJ-450",
      name: "Bombardier CRJ450",
      short: "CRJ450",
      aliases: ["crj450"],
    },
    {
      slug: "crj-200",
      family: "CRJ-200",
      name: "Bombardier CRJ200",
      short: "CRJ200",
      aliases: ["crj200", "crj2"],
    },
    {
      slug: "erj-145",
      family: "ERJ-145",
      name: "Embraer ERJ-145",
      short: "ERJ-145",
      aliases: ["erj145", "e145", "embraer-145"],
    },
  ],
  // Every Alaska def needs a sourced fact: alaskaair.com confirms Starlink per
  // flight but publishes nothing per aircraft for the rest, so without Alaska's
  // own dated figure a page could only say "we don't know".
  AS: [
    {
      slug: "e175",
      family: "E175",
      name: "Embraer E175",
      short: "E175",
      aliases: [...E175_ALIASES, "e175lr"],
      requiresSourcedFact: true,
    },
    {
      slug: "737-max-8",
      family: "B737-MAX8",
      name: "Boeing 737 MAX 8",
      short: "737 MAX 8",
      aliases: MAX8_ALIASES,
      requiresSourcedFact: true,
    },
    {
      slug: "737-max-9",
      family: "B737-MAX9",
      name: "Boeing 737 MAX 9",
      short: "737 MAX 9",
      aliases: MAX9_ALIASES,
      requiresSourcedFact: true,
    },
    {
      slug: "737-800",
      family: "B737-800",
      name: "Boeing 737-800",
      short: "737-800",
      aliases: ["738", "b738", "737800", "boeing-737-800"],
      requiresSourcedFact: true,
    },
    {
      slug: "737-900",
      family: "B737-900",
      name: "Boeing 737-900ER",
      short: "737-900",
      aliases: ["739", "b739", "737900", "737-900er", "boeing-737-900"],
      requiresSourcedFact: true,
    },
    {
      slug: "787",
      family: "B787",
      name: "Boeing 787-9 Dreamliner",
      short: "787",
      aliases: ["b787", "boeing-787", "dreamliner", "787-9"],
      requiresSourcedFact: true,
    },
  ],
};

export function aircraftPagesFor(code: string): readonly AircraftPageDef[] {
  return AIRCRAFT_PAGES[code as AircraftPageTenant] ?? [];
}

const SEGMENT_RE = /^[a-z0-9-]{1,40}$/;

/** A URL segment → its type page. `redirect` when the segment is not the
 * canonical slug (an alias, or different case), so the caller 301s. */
export function resolveAircraftSlug(
  code: string,
  segment: string
): { def: AircraftPageDef; redirect: boolean } | null {
  const lower = segment.toLowerCase();
  if (!SEGMENT_RE.test(lower)) return null;
  const pages = aircraftPagesFor(code);
  const exact = pages.find((d) => d.slug === lower);
  if (exact) return { def: exact, redirect: segment !== exact.slug };
  const aliased = pages.find((d) => d.aliases.includes(lower));
  return aliased ? { def: aliased, redirect: true } : null;
}

/** "#coastliner" where a typed name is an alias for a section of the page
 * (AircraftPageDef.sectionAliases), "" otherwise: the fragment to land on. */
export function aliasFragment(def: AircraftPageDef, typed: string): string {
  const key = typed.toLowerCase().replace(/[^a-z0-9]/g, "");
  const id =
    def.sectionAliases && Object.hasOwn(def.sectionAliases, key) ? def.sectionAliases[key] : null;
  return id ? `#${id}` : "";
}

/** The airlines with a type page that has a section for the typed name
 * ("coastliner" is United's): a name of one airline's part of a type, which
 * a box serving several airlines sends to that airline. */
export function sectionAliasAirlines(typed: string): AircraftPageTenant[] {
  return (Object.keys(AIRCRAFT_PAGES) as AircraftPageTenant[]).filter((code) =>
    AIRCRAFT_PAGES[code].some((d) => aliasFragment(d, typed) !== "")
  );
}

/** Names that the aliases leave out because they mean two types (see the
 * note above MAX8_ALIASES): a typed one is offered both pages, not one. */
const AMBIGUOUS_TYPE_NAMES: Readonly<Record<string, readonly string[]>> = {
  "737-8": ["B737-MAX8", "B737-800"],
  "737-9": ["B737-MAX9", "B737-900"],
  "b737-8": ["B737-MAX8", "B737-800"],
  "b737-9": ["B737-MAX9", "B737-900"],
};

/** The families a two-way name could mean, MAX first. Empty for any other segment. */
export function ambiguousTypeFamilies(segment: string): readonly string[] {
  const lower = segment.toLowerCase();
  return Object.hasOwn(AMBIGUOUS_TYPE_NAMES, lower) ? AMBIGUOUS_TYPE_NAMES[lower] : [];
}

/** The type pages a two-way name could mean, MAX first. Empty for any other segment. */
export function ambiguousAircraftPages(code: string, segment: string): AircraftPageDef[] {
  return ambiguousTypeFamilies(segment).flatMap((f) =>
    aircraftPagesFor(code).filter((d) => d.family === f)
  );
}

export function aircraftPageForFamily(code: string, family: string): AircraftPageDef | null {
  return aircraftPagesFor(code).find((d) => d.family === family) ?? null;
}

/** United fleet progress sheet column codes → family. Every code the sheet has
 * carried is listed, typed or not, so an unmapped code is a new column. */
export const SHEET_CODE_TO_FAMILY: Readonly<Record<string, string>> = {
  "73G": "B737-700",
  "738": "B737-800",
  "739": "B737-900",
  "38M": "B737-MAX8",
  "39M": "B737-MAX9",
  "319": "A319",
  "320": "A320",
  "321": "A321",
  "321XLR": "A321",
  // The sheet's "XLR/ Cstlnr" column (Dec 2026): A321XLRs and Coastliners.
  Cstlnr: "A321",
  "752": "B757",
  "753": "B757",
  "763": "B767",
  "764": "B767",
  "763A/Q": "B767",
  "763L": "B767",
  "764S/U": "B767",
  "772A/E": "B777",
  GE: "B777",
  PW: "B777",
  "77W": "B777",
  "788": "B787",
  "789": "B787",
  "332": "A330",
  "789L": "B787",
  "78X": "B787",
  E175: "E175",
  E175SC: "E175",
  E170: "E170",
  CRJ7: "CRJ-700",
  CRJ550: "CRJ-550",
  CRJ2: "CRJ-200",
  E145X: "ERJ-145",
};

/** The progress sheets' column shorthand, spelled out for display. */
export const TYPE_DISPLAY: Record<string, string> = {
  "73G": "737-700",
  "738": "737-800",
  "739": "737-900",
  "38M": "737 MAX 8",
  "39M": "737 MAX 9",
  "319": "A319",
  "320": "A320",
  "321": "A321neo",
  "321XLR": "A321XLR",
  Cstlnr: "A321XLR/Coastliner",
  "752": "757-200",
  "753": "757-300",
  "763": "767-300",
  "764": "767-400",
  GE: "777-200",
  PW: "777-200",
  "77W": "777-300ER",
  "788": "787-8",
  "789": "787-9",
  "332": "A330",
  "78X": "787-10",
  "763A/Q": "767-300ER",
  "763L": "767-300ER",
  "764S/U": "767-400ER",
  "772A/E": "777-200ER",
  "789L": "787-9",
  CRJ2: "CRJ200",
  E145X: "ERJ-145XR",
};

function factDate(f: RolloutFact): string {
  return f.asOf ?? f.accessed ?? "";
}

/** Dated facts tagged for this type page (or every page of the airline), newest first. */
export function typeFactsFor(code: string, slug: string): RolloutFact[] {
  const facts = factsForCode(code)?.facts ?? [];
  return facts
    .filter((f) => !f.superseded)
    .filter((f) => f.aircraftPages?.includes(slug) || f.aircraftPages?.includes("*"))
    .sort((a, b) => factDate(b).localeCompare(factDate(a)));
}

export interface OfficialCount {
  count: number;
  /** Of how many, on the airline's own count; null where it states none. */
  total: number | null;
  /** The airline states `count` is the whole type, not just a count. */
  all: boolean;
  asOf: string;
  sourceLabel: string;
  url: string;
}

/** The airline's own newest per-type figure, from the facts that state one. */
export function officialCountFor(code: string, slug: string): OfficialCount | null {
  const fact = typeFactsFor(code, slug).find((f) => f.officialCounts?.[slug] !== undefined);
  if (!fact?.officialCounts) return null;
  const count = fact.officialCounts[slug];
  const all = fact.officialAll?.includes(slug) ?? false;
  return {
    count,
    total: all ? count : (fact.officialTotals?.[slug] ?? null),
    all,
    asOf: factDate(fact),
    sourceLabel: fact.source.label,
    url: fact.source.url,
  };
}

/** The later-dated of a hand-sourced fact and the airline's tracker as read
 * by the daily ingest. A tie goes to the tracker: same chart, read by machine. */
export function newestOfficial(
  fact: OfficialCount | null,
  tracker: OfficialCount | null | undefined
): OfficialCount | null {
  if (!tracker) return fact;
  if (!fact) return tracker;
  return tracker.asOf >= fact.asOf ? tracker : fact;
}

/** A sourced-fact def the airline itself counts only needs one roster row:
 * Alaska names its 787s, so losing a tail row must not 404 an indexed URL. */
export function minTypeTails(code: string, def: AircraftPageDef): number {
  return def.requiresSourcedFact && officialCountFor(code, def.slug) ? 1 : MIN_TYPE_TAILS;
}

interface TenantCopy {
  airline: string;
  possessive: string;
  /** What our check read behind the count; null where it reads no Wi-Fi, and
   * the count is then the type rule's and our list's. */
  evidence: string | null;
  /** The verifier records non-Starlink tails too, so "unchecked" means something. */
  checksEveryTail: boolean;
  /** When to check a flight: only where our check reads the airline's own
   * Wi-Fi listing does a line say when the airline assigns the aircraft
   * (aircraft-timing.ts); elsewhere it says when we see it. */
  swapNote: string;
}

const TENANT_COPY: Record<AircraftPageTenant, TenantCopy> = {
  UA: {
    airline: "United",
    possessive: "United's",
    evidence: "verified against united.com",
    checksEveryTail: true,
    swapNote: "The aircraft is usually assigned 1–2 days before departure. Check your flight then.",
  },
  AS: {
    airline: "Alaska",
    possessive: "Alaska's",
    evidence: null,
    checksEveryTail: false,
    swapNote: "We usually see the aircraft 1–2 days before departure. Check your flight then.",
  },
};

export function tenantCopy(code: string): TenantCopy {
  return TENANT_COPY[code as AircraftPageTenant] ?? TENANT_COPY.UA;
}

/** "United's 104 CRJ550s", and "193 United 737 MAX 9s": "193 737 MAX 9s" reads
 * as 193,737. Shorter than afterCount's "Boeing": search snippets carry these. */
const allOf = (copy: TenantCopy, n: number, shorts: string) =>
  /^\d/.test(shorts) ? `${n} ${copy.airline} ${shorts}` : `${copy.possessive} ${n} ${shorts}`;

export const PROVIDER_NAMES: Record<WifiProvider, string> = {
  starlink: "Starlink",
  starlink_listed: "probably Starlink, not yet verified",
  viasat: "Viasat",
  panasonic: "Panasonic",
  thales: "Thales",
  none: "no Wi-Fi",
  unknown: "not checked yet",
};

const plural = (n: number, one: string, many = `${one}s`) => (n === 1 ? one : many);

/**
 * The "unknown" bucket in words: "2 tails not checked yet, 1 checked but not
 * settled". A plane our checks have read but no reading settles stays in the
 * bucket, and so in every count, yet is never called not checked.
 */
export function uncheckedWords(unchecked: number, unsettled: number, noun = ""): string {
  const read = Math.min(unsettled, unchecked);
  const never = unchecked - read;
  const n = (k: number) => (noun ? `${k} ${plural(k, noun)}` : `${k}`);
  if (read === 0) return `${n(never)} not checked yet`;
  if (never === 0) return `${n(read)} ${UNSETTLED_LABEL}`;
  return `${n(never)} not checked yet, ${read} ${UNSETTLED_LABEL}`;
}

const OFFICIAL_STALE_DAYS = 45;
/** Above this unchecked share, "every one we've checked" would be a sample. */
const ALL_CHECKED_MAX_UNCHECKED = 0.1;

export interface AircraftAnswer {
  kind: AircraftVerdictKind;
  headline: string;
  sentence: string;
  /** Fleet share for someone booked on the type; null when there is none. */
  shareLine: string | null;
  indexable: boolean;
  /** The count the verdict is built on: ours, or the airline's own when higher. */
  effective: number;
  /** How many of `effective` are only listed, not yet verified: "Probably". */
  listed: number;
  /** What `effective` is out of: the airline's own count of the type beside
   * the airline's figure, the aircraft we list beside ours. The two part when
   * a plane joins our list before the airline's next chart. */
  outOf: number;
  official: OfficialCount | null;
  /** The airline's bare count reaches our roster size, so the roster is
   * missing tails and a fleet share would be invented. */
  rosterShort: boolean;
  /** The count quoted is the airline's own figure, so the date that belongs
   * to it is the airline's (`official.asOf`), not the day of our newest check. */
  perAirline: boolean;
  /** The sentences of `sentence` that the dated search snippet may shorten
   * when the whole answer cannot follow a day, whatever that day is. */
  shortForms: SentenceForms[];
  /** The install sentence of `sentence`, where it has one. Its shorter
   * wordings turn on the snippet's day (`shortFormsFor`). */
  installNews: InstallNews | null;
}

/** One sentence in every wording the dated search snippet may use, longest
 * first. The first is the sentence as the undated description prints it, and
 * it is matched whole, so the answer's opening sentence, which the snippet
 * lowers behind its day, takes no shorter form. A shorter form may drop words
 * or a source's name, and claims nothing the first doesn't. */
export type SentenceForms = readonly string[];

export interface InstallNews {
  sentence: string;
  inMod: number;
  /** The day the sheet's figures stand for, as `sentence` prints it: its own
   * "Updated" stamp, else the day we fetched it (`sheetDated`). */
  day: string;
}

type AnswerInput = Pick<
  AircraftTypePageData,
  | "airline"
  | "total"
  | "starlink"
  | "equipped"
  | "knownOther"
  | "unchecked"
  | "unsettled"
  | "listedAwaitingVerification"
  | "pipeline"
  | "logClock"
  | "outsideProgramme"
>;

const INDEXABLE_KINDS: ReadonlySet<AircraftVerdictKind> = new Set([
  "all",
  "all_checked",
  "most",
  "some",
  "verifying",
  "installing",
  "not_in_programme",
]);

export const SHARE_KINDS: ReadonlySet<AircraftVerdictKind> = new Set([
  "all",
  "all_checked",
  "most",
  "some",
]);

/** The count a type's answer quotes: ours, or the airline's own where it is
 * higher, never past the aircraft it is out of. */
export function effectiveCount(own: number, airlineCount: number, total: number): number {
  return Math.max(own, Math.min(airlineCount, total));
}

/** A type's answer in the few characters a chip beside its name has. */
export interface TypeChipFigure {
  figure: string;
  /** 0..1, for the chip's bar; null where the answer gives no share. */
  share: number | null;
}

/** "Not in the Starlink rollout." in a chip's room. */
export const NOT_IN_ROLLOUT_CHIP = "not in rollout";

const NONE_KINDS: ReadonlySet<AircraftVerdictKind> = new Set([
  "none",
  "installing",
  "official_none",
]);

/**
 * How many of a type's aircraft its page says have Starlink: the share's
 * count, 0 where it says none has it, null where its headline gives no count
 * (not checked yet, not in the rollout, or a roster short of the airline's).
 */
export function answerStarlinkCount(answer: AircraftAnswer): number | null {
  if (SHARE_KINDS.has(answer.kind) && !answer.rosterShort) return answer.effective;
  if (NONE_KINDS.has(answer.kind)) return 0;
  return null;
}

/**
 * The type page's own share where its headline gives one, 0% where it says
 * none has it, and otherwise its headline's words ("not checked yet"), so a
 * chip on /fleet never says more than the page it opens.
 */
export function answerChipFigure(answer: AircraftAnswer): TypeChipFigure {
  const { effective, outOf } = answer;
  if (SHARE_KINDS.has(answer.kind) && !answer.rosterShort && outOf > 0) {
    return { figure: pct(effective, outOf), share: effective / outOf };
  }
  if (NONE_KINDS.has(answer.kind)) return { figure: pct(0, outOf), share: 0 };
  if (answer.kind === "not_in_programme") return { figure: NOT_IN_ROLLOUT_CHIP, share: null };
  return { figure: lowerFirst(answer.headline.replace(/\.$/, "")), share: null };
}

/**
 * The verdict a type page leads with. Decided on the tails actually checked:
 * a newly delivered tail the verifier hasn't reached yet must not flip "every
 * one" to "most", and a listing still awaiting its first check is "not
 * verified yet", never "no". On Alaska, whose per-aircraft status is not
 * public, the airline's own dated figure drives the count whenever it is
 * higher than what we can confirm tail by tail.
 */
export function answerFor(
  data: AnswerInput,
  def: AircraftPageDef,
  official: OfficialCount | null
): AircraftAnswer {
  const copy = tenantCopy(data.airline);
  const { total: T, starlink: s, knownOther: K, unchecked: U } = data;
  // Of U, the planes a check has read but no reading settles.
  const R = copy.checksEveryTail ? Math.min(data.unsettled, U) : 0;
  // A listing only awaits a check where the verifier checks every tail.
  const L = copy.checksEveryTail ? data.listedAwaitingVerification.length : 0;
  const O = official;
  const rosterShort = O !== null && !O.all && O.count >= T;
  // Counts quoted include the listed-but-unconfirmed tails, so a type page can
  // never undercut the roster figure /fleet and MCP report. Which verdict we
  // reach still turns on `s`: nothing is called confirmed on a listing alone.
  const own = s + L;
  const attributed = O !== null && O.count > own;
  // The airline's count goes with the airline's total, ours with our list: a
  // plane we listed after its chart is none of the planes it counted. A type
  // it calls complete stays out of our list where that is the shorter.
  const outOf = attributed && O.total ? (O.all ? Math.min(O.total, T) : O.total) : T;
  const E = O ? effectiveCount(own, O.count, outOf) : own;
  const share = pct(E, outOf);
  const short = def.short;
  const shorts = `${short}s`;
  const counted = afterCount(shorts);
  const ourList = allOf(copy, T, shorts);
  const noneOfThem = `None of ${/^\d/.test(ourList) ? "the " : ""}${ourList}`;
  const oDate = O ? formatFactDate(O.asOf) : "";
  const listedTail =
    L > 0
      ? ` ${L === 1 ? "One is" : `${L} are`} listed by the fleet sheet, not yet verified on united.com.`
      : "";
  // "more" only behind "N of them are verified", where the listed tails are
  // the rest of the count; elsewhere they are part of the count just given.
  const listedForms = (more = ""): SentenceForms[] =>
    L > 0
      ? [
          [
            listedTail.trim(),
            `${L === 1 ? `One${more} is` : `${L}${more} are`} listed, not yet verified.`,
          ],
        ]
      : [];
  // "each verified against united.com" cannot be said of a count that carries
  // listed tails; listedTail then does the attributing.
  const verifiedNote = L > 0 || !copy.evidence ? "" : `, ${copy.evidence}`;
  const uncheckedTail = copy.checksEveryTail && U > 0 ? ` ${uncheckedWords(U, R, "tail")}.` : "";
  const staleOfficial =
    O && data.logClock && Date.parse(O.asOf) < (data.logClock - OFFICIAL_STALE_DAYS * 86400) * 1000
      ? ` ${copy.possessive} tracker hasn't been updated since ${oDate}.`
      : "";

  const build = (
    kind: AircraftVerdictKind,
    headline: string,
    sentence: string,
    shareLine: string | null = null,
    shortForms: SentenceForms[] = [],
    installNews: InstallNews | null = null
  ): AircraftAnswer => ({
    kind,
    headline,
    sentence: `${sentence}${staleOfficial}`,
    shareLine,
    indexable: INDEXABLE_KINDS.has(kind),
    effective: E,
    listed: L,
    outOf,
    official: O,
    rosterShort,
    perAirline: SHARE_KINDS.has(kind) && (attributed || rosterShort),
    shortForms,
    installNews,
  });

  // Said after the airline's count: how many of those aircraft we can name,
  // whether a list or the type rule names them. No check of ours stands behind
  // either, so it is never "confirmed".
  const byTail = `We can name ${data.equipped || "none"} of them.`;
  const listedToo = outOf === T ? "" : ` We list ${T} ${counted}.`;

  if (data.outsideProgramme) {
    return build(
      "not_in_programme",
      "Not in the Starlink rollout.",
      // Attributed on purpose: the exclusion rests on press reports, not on
      // the airline's own statement (registry programExclusions).
      `${ourList} are not expected to get Starlink: reports say the type is not part of the rollout.`
    );
  }

  if (O && rosterShort) {
    const connected = `${O.count} ${plural(O.count, afterCount(short), counted)} connected`;
    return build(
      "most",
      `${O.count} do, per ${copy.airline}.`,
      `${copy.airline} reports ${connected}, but we list only ${T}, so no share is shown. ${byTail}`,
      `${copy.airline} reports ${connected} (${oDate}). ${byTail} ${copy.swapNote}`
    );
  }

  const attributedShare = () =>
    `${copy.airline} reports ${O?.count} of ${outOf} ${counted} connected (${oDate}), about ${share}. ${byTail} ${copy.swapNote}`;

  const everyTail = copy.checksEveryTail ? K === 0 && U === 0 : s === T || O?.all === true;
  // With none of them verified, a listing alone is "not verified yet", below.
  if (E > 0 && E === outOf && E >= T && everyTail && (s > 0 || L === 0 || O?.all)) {
    if (O?.all && attributed) {
      const ours = !copy.evidence
        ? `we list ${T} by tail`
        : s === T
          ? `all ${T} we list are ${copy.evidence}`
          : `${s} of the ${T} we list are ${copy.evidence}`;
      return build(
        "all",
        "Yes, every one.",
        `${copy.airline} reports all ${O.count} of its ${shorts} connected, and ${ours}.${listedTail}`,
        `Every ${copy.airline} ${short} has Starlink per ${copy.possessive} own count, so it's near-certain unless the aircraft is swapped for another type.`,
        listedForms()
      );
    }
    // Listed planes are only "Probably" everywhere else, so no "every one has".
    if (L > 0 && !O?.all) {
      return build(
        "all",
        "Every one does, or probably does.",
        `${s} of ${T} ${copy.airline} ${shorts} ${plural(s, "is", "are")} ${copy.evidence}.${listedTail}`,
        `Every ${copy.airline} ${short} has Starlink or probably has it. The aircraft can still be swapped before departure.`,
        listedForms(" more")
      );
    }
    const officialNote = O?.all
      ? ` ${copy.airline} reports all ${O.count} of its ${shorts} connected.`
      : "";
    return build(
      "all",
      "Yes, every one.",
      `All ${T} ${copy.airline} ${shorts} have Starlink${verifiedNote}.${listedTail}${officialNote}`,
      `Every ${copy.airline} ${short} has Starlink, so it's near-certain unless the aircraft is swapped for another type.`,
      listedForms()
    );
  }

  // A plane our checks have read without settling isn't one "we've checked"
  // that has Starlink, so it leaves the share below to say what we know.
  if (
    copy.checksEveryTail &&
    s > 0 &&
    K === 0 &&
    R === 0 &&
    U > 0 &&
    U <= T * ALL_CHECKED_MAX_UNCHECKED
  ) {
    return build(
      "all_checked",
      "Every one we've checked.",
      `${E} of ${T} ${copy.airline} ${shorts} have Starlink${verifiedNote}.${listedTail}${uncheckedTail}`,
      `Every ${short} we've checked has Starlink. The aircraft can still be swapped before departure.`,
      listedForms()
    );
  }

  if (s > 0 || (O !== null && O.count > 0)) {
    const kind = E / outOf >= 0.5 ? "most" : "some";
    if (attributed) {
      return build(
        kind,
        `${E} of ${outOf} (${share}), per ${copy.airline}.`,
        `${copy.airline} reports ${O?.count} of ${outOf} ${counted} connected. ${byTail}${listedToo}`,
        attributedShare()
      );
    }
    return build(
      kind,
      `${E} of ${T} (${share}).`,
      L > 0
        ? `${s} of ${plural(s, "them is", "them are")} ${copy.evidence}.${listedTail}${uncheckedTail}`
        : uncheckedTail.trim(),
      copy.swapNote,
      listedForms(" more")
    );
  }

  // "Not verified yet" is reserved for an install the sheet calls finished or
  // a listing awaiting its check. A tail in mod is not a maybe: every checked
  // tail still says no, so that is "not yet", with the install as the news.
  const p = data.pipeline;
  const { sheet, day: sheetDay } = p ? progressSheetCited(p) : { sheet: "", day: "" };
  const inMod = p?.in_mod ?? 0;
  const finished = p ? p.starlink_complete + p.verification_needed : 0;
  const modTail = inMod > 0 ? ` ${inMod} more being installed.` : "";
  if (L > 0 || finished > 0) {
    const listed = `${L} ${plural(L, "tail is", "tails are")} listed with Starlink, not yet verified on united.com.`;
    const sentence =
      finished > 0
        ? `${finished} ${plural(finished, "install")} finished per ${sheet}, none verified on united.com yet for the ${short}.${modTail}${L > 0 ? ` ${listed}` : ""}`
        : `${copy.airline} ${short}: ${listed}${modTail}`;
    return build("verifying", "Not verified yet.", sentence);
  }

  if (copy.checksEveryTail && K === 0) {
    const install = `${inMod} ${plural(inMod, "is", "are")} being installed per ${sheet}.`;
    return build(
      "unknown",
      R > 0 ? "Not settled yet." : "Not checked yet.",
      `${
        R > 0
          ? `${noneOfThem} has a settled reading on united.com yet: ${uncheckedWords(U, R)}.`
          : `${noneOfThem} has been checked on united.com yet.`
      }${inMod > 0 ? ` ${install}` : ""}`,
      null,
      [],
      inMod > 0 ? { sentence: install, inMod, day: sheetDay } : null
    );
  }

  if (O && O.count === 0) {
    return build(
      "official_none",
      "Not yet.",
      `${copy.possessive} Starlink tracker (${oDate}) shows no ${short} connected yet.`
    );
  }

  if (def.requiresSourcedFact && !O) {
    return build(
      "unknown",
      "Unconfirmed.",
      `${copy.airline} hasn't published a count for the ${short}, and we haven't confirmed any of the ${T} we list.`
    );
  }

  const checked =
    U === 0
      ? "each checked on united.com"
      : `${T - U} checked on united.com, ${[R > 0 && `${R} ${UNSETTLED_LABEL}`, U > R && `${U - R} not yet`].filter(Boolean).join(", ")}`;
  if (inMod > 0) {
    const install = `The first ${inMod === 1 ? "install is" : `${inMod} installs are`} under way per ${sheet}.`;
    return build(
      "installing",
      `Not yet: 0 of ${T}.`,
      `${noneOfThem} has Starlink yet (${checked}). ${install}`,
      null,
      [],
      { sentence: install, inMod, day: sheetDay }
    );
  }

  return build("none", `Not yet: 0 of ${T}.`, `${noneOfThem} has Starlink yet (${checked}).`);
}

/** The verdict as one self-contained sentence, for the FAQ and the meta
 * description, which are read without the page's H1 naming the type. */
export function answerSummary(
  data: Pick<AircraftTypePageData, "airline">,
  def: AircraftPageDef,
  answer: Pick<AircraftAnswer, "kind" | "headline" | "sentence" | "effective" | "outOf"> &
    Partial<Pick<AircraftAnswer, "rosterShort">>
): string {
  // A short roster's headline gives the airline's count and no share; `E` is
  // that count capped at our list, so "E of T" here would print 100%.
  if ((answer.kind !== "most" && answer.kind !== "some") || answer.rosterShort) {
    return `${answer.headline} ${answer.sentence}`.trim();
  }
  const copy = tenantCopy(data.airline);
  const { effective: E, outOf } = answer;
  const per = answer.headline.endsWith(`per ${copy.airline}.`) ? `, per ${copy.airline}` : "";
  const count = `${E} of ${allOf(copy, outOf, `${def.short}s`)} ${plural(E, "has", "have")} Starlink (${pct(E, outOf)})${per}.`;
  return `${count} ${answer.sentence}`.trim();
}

/** The day that belongs to the count the summary quotes, as the page prints
 * it: the airline's own date beside the airline's own figure ("updated Dec 1,
 * 2026"), else the page's "As of" day. Our check day in front of the airline's
 * figure would date it later than the airline did. */
export function countDay(
  answer: Pick<AircraftAnswer, "perAirline" | "official">,
  pageDay: string | null
): string | null {
  return answer.perAirline && answer.official ? formatFactDate(answer.official.asOf) : pageDay;
}

export const TYPE_INVITATION = " See every tail and where they fly.";

/** The install sheet named in two words, as the page's own line on it opens. */
const SHEET_LABEL = "Progress sheet:";

/**
 * Every sentence of the answer that a snippet opening with `day` may shorten.
 * The install sentence names its sheet's day (the sheet's own "Updated"
 * stamp, else the day we fetched it), and a shorter form has no room for the
 * parenthesis. Behind that same day the snippet's own day stands in for it.
 * Behind any other, the short form says the sheet's day itself: a tab can sit
 * unstamped for days and is kept for up to two weeks after its last fetch, so
 * "one is being installed" behind today's date would date its news later
 * than the sheet does. "As of" that day, never "on" it: it is the sheet's
 * day, not the day of the install. The last such form has no verb
 * ("One being installed as of Dec 4, 2026."), so it is no longer than the
 * "on" wording was.
 *
 * The figure is the community sheet's, so a form that names the sheet in
 * fewer words ("Progress sheet: one is being installed.") stands between the
 * one that says "per the progress sheet" and the bare figure.
 */
export function shortFormsFor(
  answer: Pick<AircraftAnswer, "shortForms" | "installNews">,
  day: string
): SentenceForms[] {
  const news = answer.installNews;
  if (!news) return answer.shortForms;
  const n = news.inMod;
  const installing =
    news.day === day
      ? `${n === 1 ? "One is" : `${n} are`} being installed`
      : `${n === 1 ? "One was" : `${n} were`} being installed as of ${news.day}`;
  // "As of" is three characters longer than the "on" it replaced, and a
  // description that just fitted lost its install news to the invitation.
  // Behind another day one last form drops the verb and gets them back.
  const bare =
    news.day === day ? [] : [`${n === 1 ? "One" : n} being installed as of ${news.day}.`];
  return [
    ...answer.shortForms,
    [
      news.sentence,
      `${installing} per the progress sheet.`,
      `${SHEET_LABEL} ${lowerFirst(installing)}.`,
      `${installing}.`,
      ...bare,
    ],
  ];
}

/** The install sheet named with the day its figures stand for: its own
 * "Updated" stamp, else the day we fetched it (`sheetDated`). */
function progressSheetCited(pipeline: NonNullable<AircraftTypePageData["pipeline"]>): {
  sheet: string;
  day: string;
} {
  const { verb, date } = sheetDated(pipeline.sheet_day, pipeline.fetched_at);
  return { sheet: `the United fleet progress sheet (${verb} ${date})`, day: date };
}

/**
 * What the install sheet adds to a count in the meta description: the tails
 * being installed and those awaiting verification. Null when it adds nothing.
 * The long form names the sheet and its day, as the page's sheet line does.
 * The shorter forms keep both figures and drop the sheet's full name, then
 * name it as a label ("Progress sheet: 5 more being installed, 2 awaiting
 * verification."), and only then drop the sheet: the figures are a community
 * sheet's, not ours.
 *
 * The shorter forms have no room for the parenthesis, so they turn on the
 * snippet's `day`, as the install news does (`shortFormsFor`). Behind the
 * sheet's own day that day stands in for it. Behind any other they say the
 * sheet's day: one tab can sit unstamped for days while the others move on
 * (the widebody tab read "12/10 1am" on 19 Dec 2026), and "2 more being
 * installed" behind "As of Dec 19, 2026" would date its figure nine days
 * later than the sheet does.
 */
export function pipelineClauseForms(
  pipeline: AircraftTypePageData["pipeline"],
  kind: AircraftVerdictKind,
  /** The snippet's own day; null where the description carries none. */
  day: string | null
): SentenceForms | null {
  if (!pipeline || !SHARE_KINDS.has(kind)) return null;
  const parts = [
    pipeline.in_mod > 0 ? `${pipeline.in_mod} more being installed` : "",
    pipeline.verification_needed > 0 ? `${pipeline.verification_needed} awaiting verification` : "",
  ].filter(Boolean);
  if (parts.length === 0) return null;
  const pending = parts.join(" and ");
  const listed = parts.join(", ");
  const { sheet, day: sheetDay } = progressSheetCited(pipeline);
  const asOf = sheetDay === day ? "" : ` as of ${sheetDay}`;
  return [
    `${pending} per ${sheet}.`,
    `${pending}${asOf} per the progress sheet.`,
    `${SHEET_LABEL} ${listed}${asOf}.`,
    `${pending}${asOf}.`,
  ];
}

/** `sentences` in the longest wording that fits `max`. Each in turn takes
 * its longest form that still leaves room for the shortest forms of those
 * after it, so the last sentence gives up its words first, and an earlier one
 * only when that is not enough. Null when even the shortest forms run over. */
function fitted(sentences: readonly SentenceForms[], max: number): string | null {
  const shortestAfter = (i: number) =>
    sentences.slice(i + 1).reduce((n, forms) => n + 1 + forms[forms.length - 1].length, 0);
  let text = "";
  for (const [i, forms] of sentences.entries()) {
    const lead = text ? `${text} ` : "";
    const form = forms.find((f) => lead.length + f.length + shortestAfter(i) <= max);
    if (form === undefined) return null;
    text = `${lead}${form}`;
  }
  return text;
}

/**
 * The search snippet: the answer behind its count's day. It is read before
 * the click, with no page around it to say how current the count is. The day
 * costs a long answer its last words, so the snippet is cut by the sentence:
 * as many of the answer's sentences, in order, as fit `max` whole, then the
 * invitation if it fits too. A cut mid-sentence ends on a bare number or half
 * a claim ("We've confirmed 0 on…").
 *
 * A sentence in `shortForms` takes a shorter wording where the long one would
 * cost the snippet a sentence. A caveat on the count ("2 more are listed, not
 * yet verified.") or the install news is part of the answer and the
 * invitation is not: such a sentence is shortened before it is left off, and
 * none is shortened to make room for the invitation.
 *
 * Null when the sentences that fit no longer name the type ("As of Dec 4,
 * 2026, not verified yet." and nothing more): the day is not worth the
 * answer, and the caller keeps the undated description. A verdict lowered
 * behind the day must open with a plain word or a count, never a name.
 */
export function datedSnippet(
  answer: string,
  day: string,
  max: number,
  typeName: string,
  shortForms: readonly SentenceForms[] = []
): string | null {
  const undated = (text: string) => sheetUndatedOn(text, day);
  const kept = wholeSentences(
    undated(`As of ${day}, ${lowerFirst(answer)}`),
    max,
    shortForms.map((forms) => forms.map(undated))
  );
  if (kept === null || !kept.includes(typeName)) return null;
  return kept.length + TYPE_INVITATION.length <= max ? `${kept}${TYPE_INVITATION}` : kept;
}

/** `text` with the sheet's day left out where it is `day`: behind "As of
 * <day>", "… progress sheet (updated Dec 19, 2026)" says the day twice. */
export function sheetUndatedOn(text: string, day: string): string {
  return text.replaceAll(` (updated ${day})`, "").replaceAll(` (fetched ${day})`, "");
}

/** As many of `text`'s sentences, in order, as fit `max` whole, each in the
 * longest of its `shortForms` that leaves room (`fitted`). Null when not even
 * the first fits. */
function wholeSentences(
  text: string,
  max: number,
  shortForms: readonly SentenceForms[]
): string | null {
  const shorter = new Map(shortForms.map((forms) => [forms[0], forms]));
  const sentences = text
    .split(/(?<=[.!?])\s+(?=[A-Z0-9])/)
    .map((sentence): SentenceForms => shorter.get(sentence) ?? [sentence]);
  let kept: string | null = null;
  for (let n = sentences.length; n > 0 && kept === null; n--) {
    kept = fitted(sentences.slice(0, n), max);
  }
  return kept;
}

/**
 * The share card's text: the answer whole, then the invitation if it fits,
 * as the undated description reads when it fits `max`. Past `max` it is cut
 * by the sentence, a long one taking a shorter form first, as the snippet is
 * (`datedSnippet`): a cut at a word could end inside the sheet's day
 * ("(updated Dec…"). Null when not even the first sentence fits.
 */
export function shareCardText(
  answer: string,
  max: number,
  shortForms: readonly SentenceForms[] = []
): string | null {
  const kept = wholeSentences(answer, max, shortForms);
  if (kept === null) return null;
  return kept.length + TYPE_INVITATION.length <= max ? `${kept}${TYPE_INVITATION}` : kept;
}

export const TITLE_MAX = 60;

/**
 * <title> by ladder: the count-bearing question when it fits, then a short
 * count form, then a count-less one. withClampedMeta clamps descriptions only,
 * so a title has to be built inside the budget — and never says "Not Yet"
 * for a type that is merely unverified.
 */
export function aircraftTypeTitle(
  data: Pick<AircraftTypePageData, "airline" | "total" | "equipped">,
  def: AircraftPageDef,
  answer: Pick<AircraftAnswer, "kind" | "effective" | "outOf" | "official"> &
    Partial<Pick<AircraftAnswer, "rosterShort" | "listed">>
): string {
  const { airline, possessive } = tenantCopy(data.airline);
  const s = def.short;
  const T = data.total;
  const { effective: E, outOf } = answer;
  const O = answer.official;
  const perAirline = O !== null && (O.count > data.equipped || outOf !== T);
  const listed = answer.listed ?? 0;
  const ladder: string[] = [];
  switch (answer.kind) {
    case "all":
      // Alaska's "all 93" over our roster's 92 would read as a mismatch.
      ladder.push(
        `${airline} ${s} Starlink: Yes${listed > 0 && !O?.all ? " or Probably" : ""}, ${!O || O.count === T ? `All ${T}` : "Every One"}`
      );
      break;
    case "all_checked":
      ladder.push(`${airline} ${s} Starlink: Every One Checked (${E - listed})`);
      break;
    case "most":
    case "some":
      if (O && answer.rosterShort)
        ladder.push(`${airline} ${s} Starlink: ${O.count} Connected, per ${airline}`);
      else if (perAirline)
        ladder.push(`${airline} ${s} Starlink: ${E} of ${outOf}, per ${airline}`);
      // "1 of 96 Do" doesn't parse; a lone tail takes the plain count form.
      else if (E > 1) ladder.push(`Does the ${airline} ${s} Have Starlink? ${E} of ${outOf} Do`);
      ladder.push(`${airline} ${s} Starlink: ${E} of ${outOf}`);
      break;
    case "verifying":
      ladder.push(`Does ${possessive} ${s} Have Starlink? Not Verified Yet`);
      ladder.push(`${airline} ${s} Starlink: Not Verified Yet`);
      break;
    case "installing":
      ladder.push(`${airline} ${s} Starlink: Not Yet, Installs Under Way`);
      ladder.push(`${airline} ${s} Starlink: Not Yet`);
      break;
    case "official_none":
      ladder.push(`${airline} ${s} Starlink: Not Yet, per ${airline}`);
      break;
    case "none":
      ladder.push(`Does the ${airline} ${s} Have Starlink? Not Yet`);
      ladder.push(`${airline} ${s} Starlink: Not Yet`);
      break;
    case "not_in_programme":
      ladder.push(`Does the ${airline} ${s} Have Starlink? No`);
      ladder.push(`${airline} ${s} Starlink: Not in the Rollout`);
      break;
    case "unknown":
      break;
  }
  ladder.push(`${airline} ${s} Starlink Status`);
  return ladder.find((t) => t.length <= TITLE_MAX) ?? `${airline} ${s} Starlink`;
}

/** The United progress sheet next to our own count, attributed both ways and
 * neutral about which runs ahead (ours is above the sheet as often as below). */
export function sheetComparison(pipeline: AircraftTypePipeline, starlink: number): string {
  const { verb, date } = sheetDated(pipeline.sheet_day, pipeline.fetched_at);
  const n = (v: number) => v.toLocaleString("en-US");
  return `Progress sheet (${verb} ${date}): ${n(pipeline.starlink_complete)} complete, ${n(pipeline.in_mod)} being installed, ${n(pipeline.verification_needed)} awaiting verification. Verified on united.com: ${n(starlink)}.`;
}

const TARGET_RE = /\bby (the )?(end|fall|summer|spring|following|early|mid)/i;

export function factText(f: RolloutFact): string {
  return f.pageText ?? f.fact;
}

/** The newest dated fact that states a completion target, preferring one
 * about this type over a whole-fleet one. */
export function targetFact(facts: RolloutFact[], slug: string): RolloutFact | null {
  const targets = facts.filter((f) => f.asOf && TARGET_RE.test(factText(f)));
  return targets.find((f) => f.aircraftPages?.includes(slug)) ?? targets[0] ?? null;
}

/** The target a type's page states. None for a type being rebuilt as another:
 * the fleet-wide date is met by the new type, and the old one gets no Starlink
 * under its own name (type-conversions.ts). */
export const typeTargetFact = (
  airline: string,
  def: Pick<AircraftPageDef, "family" | "slug">,
  facts: RolloutFact[]
): RolloutFact | null => (conversionFrom(airline, def.family) ? null : targetFact(facts, def.slug));

/** The passed-target sentences that follow a target fact, with their leading
 * space: only after the airline's fleet-wide target, since they speak of the
 * whole fleet. A target stated for this type alone gets none. */
export function fleetTargetNotes(
  target: RolloutFact,
  slug: string,
  notes: readonly string[] | undefined
): string {
  if (!notes?.length || target.aircraftPages?.includes(slug)) return "";
  return ` ${notes.join(" ")}`;
}

export interface TypeFaqItem {
  q: string;
  a: string;
  /** Same answer with an inline link; `a` is what FAQPage JSON-LD carries. */
  aHtml?: { before: string; linkText: string; href: string; after: string };
}

export interface TypeFaqOptions {
  /** One-sentence "is it free" answer for the airline. */
  freeAccess?: string | null;
  /** /is-starlink-free where that page serves. */
  freeHref?: string | null;
  /** One sentence for each fleet-wide target whose day is over
   * (passedTargetNotes): said after the airline's fleet-wide target, so a
   * date that has passed is never left standing as the plan. */
  targetNotes?: readonly string[];
}

/**
 * The visible FAQ, which the FAQPage JSON-LD is built from verbatim. Every
 * answer carries this type's own numbers — a generic "how do I check" answer
 * repeated on sixteen URLs is the duplicate cluster these pages must not be.
 */
export function aircraftTypeFaq(
  data: AircraftTypePageData,
  def: AircraftPageDef,
  facts: RolloutFact[],
  official: OfficialCount | null,
  opts: TypeFaqOptions = {}
): TypeFaqItem[] {
  const copy = tenantCopy(data.airline);
  const answer = answerFor(data, def, official);
  const short = def.short;
  const shorts = `${short}s`;
  const items: TypeFaqItem[] = [
    {
      q: `Does the ${copy.airline} ${short} have Starlink?`,
      a: answerSummary(data, def, answer),
    },
  ];

  const rebuilt = conversionFrom(data.airline, def.family);
  if (rebuilt) {
    items.push({
      q: `Will ${copy.possessive} ${shorts} get Starlink?`,
      a: `${copy.airline} is rebuilding ${shorts} as ${rebuilt.short}s with Starlink. The first ${rebuilt.short} flight was on ${formatFactDate(rebuilt.firstFlight)}, ${rebuilt.firstRouteWords}. ${rebuilt.planned}, ${reportedWords(rebuilt)}.`,
    });
  }

  if (copy.checksEveryTail && data.knownOther > 0) {
    const parts = (["viasat", "panasonic", "thales", "none"] as const)
      .filter((p) => data.providers[p] > 0)
      .map(
        (p) =>
          `${data.providers[p]} ${data.providers[p] === 1 ? "has" : "have"} ${PROVIDER_NAMES[p]}`
      );
    const unchecked =
      data.unchecked > 0 ? ` ${uncheckedWords(data.unchecked, data.unsettled)}.` : "";
    items.push({
      q: `What Wi-Fi do ${copy.possessive} ${data.starlink > 0 ? "other " : ""}${shorts} have?`,
      a:
        data.starlink > 0
          ? `Of the ${data.checked} ${copy.airline} ${shorts} last checked on united.com, ${data.starlink} ${plural(data.starlink, "has", "have")} Starlink; of the rest, ${parts.join(", ")}.${unchecked}`
          : `Of the ${data.checked} ${copy.airline} ${shorts} last checked on united.com, ${parts.join(", ")}.${unchecked}`,
    });
  }

  const target =
    answer.kind === "all" || answer.kind === "not_in_programme"
      ? null
      : typeTargetFact(data.airline, def, facts);
  if (target?.asOf) {
    const ownType = target.aircraftPages?.includes(def.slug);
    const scope = ownType
      ? `${copy.possessive} stated target for the ${short}`
      : def.retiring
        ? `${copy.possessive} fleet-wide target`
        : `${copy.possessive} fleet-wide target, which covers the ${short}`;
    const notes = fleetTargetNotes(target, def.slug, opts.targetNotes);
    items.push({
      q: `When will every ${copy.airline} ${short} have Starlink?`,
      // The source follows the airline's words alone: what comes after it
      // (what is held since a passed date, our count on that day) is ours.
      a: `${scope} (${formatFactDate(target.asOf)}): ${factText(target)} Source: ${target.source.label}.${passedGoalSuffix(target)}${notes}${def.retiring ? ` ${def.retiring}` : ""}`,
    });
  }

  if (SHARE_KINDS.has(answer.kind) && opts.freeAccess) {
    const terms = opts.freeAccess.replace(/^Yes\b[\s—–,.:-]*/i, "");
    const equipped =
      answer.effective === 1
        ? `the one equipped ${copy.airline} ${short}`
        : `the ${answer.effective} equipped ${copy.airline} ${shorts}`;
    const lead = `Yes, on ${equipped}: ${terms.charAt(0).toUpperCase()}${terms.slice(1)}`;
    items.push({
      q: `Is Starlink free on ${copy.possessive} ${short}?`,
      a: lead,
      ...(opts.freeHref
        ? {
            aHtml: {
              before: `${lead} `,
              linkText: "The fine print",
              href: opts.freeHref,
              after: ".",
            },
          }
        : {}),
    });
  }

  const linked = data.flightNumbers.slice(0, 5).map((f) => f.flightNumber);
  if (linked.length >= 3) {
    items.push(
      data.flightNumbersScope === "starlink_only"
        ? {
            q: `Which ${copy.airline} flights recently had a Starlink ${short}?`,
            a: `In the last 30 days, a Starlink ${short} flew ${linked.join(", ")} most often.`,
          }
        : {
            q: `Which ${copy.airline} flights usually use ${article(short)} ${short}?`,
            a: `In the last 30 days, ${linked.join(", ")} most often got ${article(short)} ${short}.`,
          }
    );
  }

  if (
    !copy.checksEveryTail &&
    official &&
    (official.count > data.starlink || answer.kind === "official_none")
  ) {
    items.push({
      q: `Why does this page use ${copy.possessive} own count?`,
      a: `${copy.airline} doesn't publish Wi-Fi per aircraft, so this page uses ${copy.possessive} own count. ${official.count > 0 ? `We can name ${data.equipped || "none"} of its Starlink ${shorts} by tail.` : `It shows no ${short} connected yet.`}`,
    });
  }

  return items.slice(0, 5);
}
