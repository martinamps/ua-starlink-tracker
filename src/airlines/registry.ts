/**
 * Airline registry — the single source of per-airline configuration.
 * Adding an airline = adding a config object here, not editing scattered code.
 */

import type { VerificationSource } from "../database/database";
import type { RolloutStatus, StarlinkStatus } from "../types";
import { airportCountry } from "../utils/airport-geo";
import { isFreighterFamily, normalizeAircraftType } from "./aircraft-families";
import { partnerBlock } from "./partner-numbers";
import { alaska787Label, alaskaPhaseNote } from "./rollout-evidence";
import { type StatedTypeMatch, sasA320neo, virginAtlanticA350 } from "./stated-type";

// Registration patterns are stored as unanchored bodies; the anchored
// validation pattern and the global scan pattern (for pulling registrations
// out of prose) both derive from the same body, so they can never disagree.
// Each register also names the countries it belongs to (ISO 3166-1 alpha-2):
// an airline's home market is the country whose register its aircraft carry.
function tailPatterns(
  body: string,
  registerCountries: readonly string[]
): { tailPattern: RegExp; tailScanPattern: RegExp; registerCountries: readonly string[] } {
  return {
    tailPattern: new RegExp(`^${body}$`),
    tailScanPattern: new RegExp(`\\b(?:${body})\\b`, "g"),
    registerCountries,
  };
}

// FAA N-numbers: N + 1-5 alphanumeric, first 1-9, no I/O in suffix.
const FAA_TAIL = tailPatterns("N[1-9][0-9A-HJ-NP-Z]{0,4}", ["US"]);
const QATAR_TAIL = tailPatterns("A7-[A-Z]{3}", ["QA"]);
const FRANCE_TAIL = tailPatterns("F-[GH][A-Z]{3}", ["FR"]);
const IRELAND_TAIL = tailPatterns("EI-[A-Z]{3}", ["IE"]);
const UK_TAIL = tailPatterns("G-[A-Z]{4}", ["GB"]);
// Ends in a letter, as ZIPAIR's JA822J does. JA is also JetSMART's flight
// code, and every site tries every airline's pattern on typed text, so JA and
// four digits has to stay a flight number.
const JAPAN_TAIL = tailPatterns("JA[0-9]{3}[A-Z]", ["JP"]);
// Sweden, Norway and Denmark.
const SCANDINAVIA_TAIL = tailPatterns("(?:SE|LN|OY)-[A-Z]{3}", ["SE", "NO", "DK"]);

export type AirlineCode = string;

export interface Operator {
  icao: string;
  iata: string;
}

export interface SubfleetDef {
  key: string;
  label: string;
  match: (flightNumber: string) => boolean;
  /** Display-only flight-number-range hint for the route-compare "mixed equipment" row. */
  flightNumberHint?: string;
  /** Fixed Starlink rate when this subfleet flies on another carrier's metal
   * (e.g. AS800-999 on Hawaiian A330/A321neo). */
  penetrationOverride?: number;
  /** Reason copy for a penetrationOverride subfleet, replacing the generic
   * "Starlink-equipped fleet" wording (which is false for a 0% override). */
  overrideReason?: string;
  /** Flies only a fixed network (e.g. intra-Hawaii), so absence-based route
   * inference must never credit it to an unobserved route elsewhere. */
  routeScoped?: boolean;
  /** Aircraft families (normalizeAircraftType keys) the band speaks for. The
   * number only implies the aircraft: a flight we know is on another family
   * is answered for that aircraft, not for the band. */
  families?: readonly string[];
  /** The operating partner whose planes fly the band, one with a routeTypeRule:
   * a route, or a flight number asked for one, credits the band only where
   * that rule says yes for the partner itself (partnerFlies in
   * starlink-predictor.ts). */
  flownBy?: string;
}

export interface PageBrand {
  /** Display title (rendered in-page) */
  title: string;
  /** Homepage H1 when it differs from the site name in `title`. */
  heading?: string;
  /** WebSite.alternateName: the longer name people also search for. */
  alternateName?: string;
  /** SEO `<title>` tag */
  siteTitle: string;
  /** Meta description / og:description fallback */
  description: string;
  ogTitle: string;
  ogDescription: string;
  keywords: string;
  accentColor: string;
  accentColorDim: string;
  /** Lighter tint of the brand color for text, links, outlines and chart marks
   * on the dark page — ≥4.5:1 on base, surface and surface-elevated. Only set
   * where the brand color itself falls short (Alaska's #01426a is 1.5:1 on a
   * panel); accentColor stays the brand color for theme-color, badges and OG. */
  accentText?: string;
  /** Brand color tuned for the favicon's glowing arc on a dark tile —
   * defaults to accentColor when omitted. */
  faviconAccent?: string;
  /** og:image / twitter:image path. Filenames are derived from this everywhere
   * (static routes, generate-og-images output). The server falls back to the
   * hub card if the asset hasn't been generated yet (see resolveSocialImage). */
  socialImagePath: string;
  analyticsDomain: string;
  pressReleaseUrl?: string;
}

export interface AnalyticsConfig {
  scriptSrc: string;
  dataDomain: string;
  eventApiUrl?: string;
}

export interface SiteFeatures {
  checkFlightPage: boolean;
  routePlannerPage: boolean;
  fleetPage: boolean;
  routesPage: boolean;
  mcpPage: boolean;
  chromeExtension: boolean;
  /** Hub-only /airlines comparison index + per-airline rollout pages. */
  airlinesPages: boolean;
  /** Hub-only /compare/{a}-vs-{b} head-to-head pages for tracked airlines. */
  comparePages: boolean;
  /** /methodology — only where a per-tail verification loop actually runs
   * (UA united.com, AS alaskaair.com). HA/QR status is type-determined, so a
   * "how we verify" page there would overstate. */
  methodologyPage: boolean;
  /** /timeline — dated rollout milestones. Also gated on the airline having a
   * timeline story (timeline-page's hasTimeline), like methodology's content gate. */
  timelinePage: boolean;
  /** /how-to-check, the guide to the flight check. */
  intentPages: boolean;
  /** /is-starlink-free. On an airline's site, that airline's own access story
   * (and a 404 where none is written); on the hub, every airline's stated
   * terms on one page. Its own flag so the hub can serve the one page without
   * the flight-check guide, which the hub has no flight check to explain. */
  freePage: boolean;
  /** /newly-equipped + /feed.xml (Atom) — the newly-equipped-aircraft log.
   * Off where DateFound history is entirely bulk-seeded (QR), where a
   * permanently-empty feed would misread as a stalled rollout. */
  newlyEquippedPage: boolean;
  /** /embed — documents the auto-updating /badge.svg (the badge itself is
   * always on: its live stat exists for every tenant and the hub). */
  embedPage: boolean;
  /** /install-rate — observed installs/month vs. stated targets. Off where
   * the whole DateFound history is bulk-settled (QR): with no organic series
   * the page could only abstain. */
  installRatePage: boolean;
  /** /live-tv — which planes carry the United/DISH live TV on seatback
   * screens. A UA-only product tie-in, so it is off everywhere else. */
  liveTvPage: boolean;
  /** /fleet/{slug} aircraft-type pages. Single-airline tenants only: the hub
   * would need a page per airline per type, and those hosts already rank. */
  aircraftPages: boolean;
  /** /routes/{airport}: the Starlink departures from one airport. Needs the
   * route pages (every row links one) and a live departure window. */
  airportPages: boolean;
  /** /fleet/{tail}: one page per aircraft. Only where the verifier reads every
   * tail and the roster is the airline's own: the page's answer is a per-plane
   * check, which the type-rule airlines don't have. */
  tailPages: boolean;
  /** A dated flight page whose date has passed names the aircraft our stored
   * rows last saw on the flight, in place of "the date has passed". Only
   * where the airline's access story is written (/is-starlink-free): the
   * answer ends with those connection steps. */
  flownAnswer: boolean;
  /** "It had Starlink" / "It didn't" on a dated flight page from two hours
   * after the leg's scheduled arrival, and the travellers' count beside the
   * answer (server/flown-report.ts). Needs flight pages. */
  flownReports: boolean;
}

export interface SiteConfig {
  key: string;
  scope: AirlineCode | "ALL";
  live: boolean;
  hosts: string[];
  canonicalHost: string;
  brand: PageBrand;
  analytics: AnalyticsConfig | null;
  features: SiteFeatures;
  headSnippet?: string;
}

/**
 * The whole of what is held on an airline answered by rule alone: one dated
 * statement of its own and the flights it speaks for. No roster, no schedule,
 * no outside read. An answer built on it is never a yes of ours: it repeats
 * the airline, with the date, for the flights the statement covers and no
 * others (src/airlines/statement-rule.ts words it).
 */
interface StatementRuleBase {
  /** The airline's sentence, word for word, as read on `source.url`; for a
   * statement held only as a publisher's report (`saidBy`), the report's. */
  quote: string;
  /** The day the airline said it; for a page that carries no date of its own
   * (`asOfKind: "checked"`), the day it was last read. */
  asOf: string;
  /** "checked": the page is undated, so `asOf` is our reading day and every
   * answer says "checked", never "said on". */
  asOfKind?: "checked";
  source: { label: string; url: string };
  /** The same claim, completing "{Airline} said on {date} that …". It may say
   * no more than `quote` and the page around it do. */
  claim: string;
  /** What the statement leaves out, as a sentence of its own. */
  beyond: string;
  /** The last flight date answered from the statement, and the last day it
   * answers at all: past it the statement has to be read again, so an answer
   * can't outlive what the airline said. */
  validThrough: string;
  /** Why that day, completing "…, {reason}". */
  validThroughReason: string;
}

/** A statement about routes. A flight number can't be placed on a route
 * without a schedule, so the caller gives both airports. */
export interface RouteStatementRule extends StatementRuleBase {
  by: "route";
  /** The flights the statement speaks for. */
  covers: (origin: string, destination: string) => boolean;
  /** Names `covers`, completing "we apply that only to …". */
  coversLabel: string;
  /** The partner that flies the pair under the airline's numbers, where the
   * airline flies none of its own there: the statement speaks for its planes. */
  flownBy?: (origin: string, destination: string) => string | null;
  /** Our own caution about aircraft that may fly the pair, as a sentence: a
   * covered route's yes ends with it. */
  cautionFor?: (origin: string, destination: string) => string | null;
}

/**
 * A statement about one aircraft type. Nothing held says which aircraft flies
 * a flight, so the caller states the type their booking shows, and the answer
 * rests on that alone: it holds only if an aircraft of that type, flown by
 * the airline itself, is on the flight, and every answer says so. A partner
 * airline's aircraft under this airline's number is never covered, whatever
 * its type.
 */
export interface TypeStatementRule extends StatementRuleBase {
  by: "type";
  /** The type as the airline names it, with its article: "an A350". */
  typeName: string;
  /** Reads a stated type strictly (src/airlines/stated-type.ts). */
  matchType: (stated: string) => StatedTypeMatch;
  /** The type as a booking prints it, for the example in the form's field
   * where that is not the form's own ("Airbus A350-1000"). A spelling
   * `matchType` calls "covered". */
  typeExample?: string;
  /** Said of a stated type `matchType` calls "unclear", as a sentence. */
  unclearNote?: string;
  /** The airline's own caution about the very aircraft its claim covers, as
   * a sentence: the yes repeats it, so it never says more than the airline. */
  caution?: string;
}

/**
 * A statement about the airline's whole fleet, counted. Every flight under
 * the airline's own number gets the same answer, so the caller is asked for
 * nothing. The count is part of the claim: it is what lets a reader see that
 * the statement has aged once the fleet outgrows it. An aircraft that joined
 * later and that the airline said would lack the service is `except`: from its
 * first day in service the answer is that it depends on the aircraft.
 */
export interface FleetStatementRule extends Omit<StatementRuleBase, "beyond"> {
  by: "fleet";
  /** Set when the statement is held as a publisher's report of a named
   * person speaking, not as the airline's own page or release. The answer
   * then credits `who` ("ZIPAIR's chief executive"), never the airline,
   * names `reportedBy` ("CAPA") as a report, and `quote` is the report's
   * sentence. */
  saidBy?: { who: string; reportedBy: string };
  /** A newer aircraft the statement never counted, which the airline said
   * would fly without the service. */
  except?: {
    registration: string;
    /** Its first day in service, YYYY-MM-DD: flights before it keep the
     * statement's own answer. */
    since: string;
    /** What the airline said of it and when, as sentences. It is dated word,
     * never today's state of the aircraft. */
    notice: string;
    /** The day the airline said it. */
    asOf: string;
    source: { label: string; url: string };
  };
}

export type StatementRule = RouteStatementRule | TypeStatementRule | FleetStatementRule;

export type LastUpdatedOwner =
  | "fleet-meta"
  | "sheet-scrape"
  | "schedule-ingester"
  | "community-sync";

export interface AirlineConfig {
  code: AirlineCode;
  name: string;
  /** Brand-only short form ("United", "Alaska") for titles where the full
   * legal name pushes the keyword past mobile SERP truncation (~50–55 chars). */
  shortName: string;
  /** Background jobs (scrape/verify/discover/sync) skip airlines with enabled=false. resolveSite still resolves them. */
  enabled: boolean;
  /** Included on the hub HOMEPAGE and hub-only APIs (/api/data, the hub's
   * check-flight carrier detection, MCP). False keeps an airline out of every
   * surface that promises a per-flight answer. */
  publicInHub: boolean;
  /** Included on the hub's CONTENT surfaces — the /airlines roster, its own
   * /airlines/{slug} page, /compare pairs, the hub sitemap and llms.txt —
   * without joining publicInHub. This is the deliberate split for an airline
   * we track at tail level but do not yet answer flight lookups for on the hub
   * (QR: its data is real, its tenant site is not live). Declared here rather
   * than implied by which helper a caller happens to use, because the two
   * populations diverging silently is how a hidden airline leaks. An airline
   * with publicInHub true is on the content surfaces regardless. */
  hubContentOnly?: boolean;
  /** Answers per-flight on the hub's cross-carrier LOOKUP surfaces only —
   * /api/check-any-flight and hub MCP check_flight / predict_flight_starlink —
   * without joining publicInHub's homepage, /api/data, fleet-summary, the fleet
   * predictor or hub REST /api/check-flight and /api/predict-flight. For a
   * carrier whose per-flight answer is real (QR's published equipment) while
   * its fleet surfaces are not ready to sit beside the tail-tracked airlines. */
  hubFlightLookup?: boolean;
  iata: string;
  icao: string;
  /** The carriers whose callsigns and flight numbers this marketing carrier's
   * flights are stored under, own mainline first: the one declaration behind
   * carrierPrefixes, the op_carrier metric tag and the ADS-B callsign match. */
  operators: readonly Operator[];
  /** Derived from `operators`: every ICAO code, then every IATA code, so
   * longest-first. */
  carrierPrefixes: string[];
  /** Regional operators that also fly for another tracked carrier (SkyWest
   * for Alaska and United). Their codes reach flight-number lookup variants
   * only, never carrier detection, metrics or callsign matching: an OO3015
   * row belongs to this airline because its airline column says so, and the
   * lookups that read these variants are airline-scoped. */
  sharedOperators?: readonly Operator[];
  /** Airlines we don't track whose own flights this airline's aircraft fly,
   * under that airline's numbers. A stored row of one keeps its number: VA22
   * on a Qatar 777 is Virgin Australia's flight, and QR22 is another one. */
  fliesFor?: readonly Operator[];
  subfleets: SubfleetDef[];
  /** Carriers whose metal flies this airline's marketed flight numbers and
   * whose upcoming_flights rows are stored under their own code (AS-numbered
   * flights on HA aircraft). Read ONLY by per-flight assignment lookups —
   * counts, stats, sitemaps and fleet reads stay single-airline. */
  operatingPartners?: readonly AirlineCode[];
  /** Partner-operated families the airline's own Starlink programme counts
   * (Alaska's tracker includes Hawaiian's A321neo and A330s, which also fly
   * AS800-999). Read ONLY by the tenant's headline and /fleet, via
   * tenantProgrammeRoster; per-airline stats, APIs and hub sums stay
   * single-operator so no tail is counted twice. */
  programmePartners?: {
    partners: ReadonlyArray<{ airline: AirlineCode; families: readonly string[]; label: string }>;
    /** What the combined count is of: "Alaska planes and Hawaiian Airbus jets". */
    noun: string;
  };
  /** Starlink is free only for members of this programme ("Atmos Rewards"),
   * so headline copy must not call it plainly free. Absent = free for all. */
  freeForMembersOf?: string;
  /** Map FR24/ICAO aircraft-type strings to a subfleet key for fleet-sync. Defaults to 'mainline'. */
  classifyFleet?: (aircraftType: string) => string;
  fr24Slug?: string;
  /** Wholly-owned regional carriers with their own FR24 roster (Horizon for AS, etc.). fleet-sync + seed scripts iterate these in addition to fr24Slug. */
  regionalCarriers?: { fr24Slug: string; name: string; subfleet: string }[];
  /** Reject fleet-sync results below this size as obviously wrong. */
  minFleetSanity: number;
  /** Per-flight wifi verification source; null = none (type-map only). */
  verifierBackend?: "united" | "alaska-json" | "qatar-fltstatus" | null;
  /** Sole writer of this airline's `lastUpdated` meta. Every writer stamps
   * via stampLastUpdated, which no-ops unless the caller IS the owner — so a
   * daily fleet sync can't mask a dead primary pipeline. Default "fleet-meta"
   * (refreshFleetMeta); UA = "sheet-scrape", QR = "schedule-ingester". */
  lastUpdatedOwner?: LastUpdatedOwner;
  /** A per-flight Starlink probability model exists, trained on THIS airline's
   * observation log. False → prediction surfaces answer from type rules and
   * subfleet penetration instead; another carrier's priors never apply. */
  flightHistoryModel: boolean;
  /** Site users should double-check answers on (flight status / WiFi pages). */
  verifySite: string;
  /** The airline's own per-type install tracker, ingested into fleet_progress.
   * Its counts are the airline's word, so they stand in as official per-type
   * figures; UA's fleet_progress rows come from a community sheet instead. */
  officialTracker?: { label: string; url: string };
  /** For airlines whose Starlink status is fully determined by aircraft type
   * (no per-tail observation needed). null = leave as it is (in progress, or a
   * type string we don't recognise). "unknown" = this tail is named as an
   * exception to its type's rule: the reconcile un-settles it and drops its
   * listing, so it counts nowhere as equipped. */
  typeDeterministicWifi?: (aircraftType: string, tailNumber?: string) => StarlinkStatus | null;
  /** Tails named as exceptions to their type's rule, with the evidence. Pages
   * read it to say why a "done" type counts fewer aircraft than it flies. */
  heldBackTail?: (tailNumber: string | null | undefined) => HeldBackTail | null;
  /** Type-deterministic route rule for airlines whose Starlink status depends only on aircraft type / route class, not per-tail observation.
   * It knows the two airports, not whether the airline flies between them: the
   * callers check that (typeRuleAnswer in starlink-predictor.ts). */
  routeTypeRule?: (
    origin: string,
    destination: string
  ) => { probability: number; reason: string } | null;
  /** Answered from the airline's own dated statement alone (StatementRule).
   * Such an airline has no roster, no tenant site and no homepage content, and
   * every job that reads a fleet skips it for want of an fr24Slug or a
   * verifier. */
  statementRule?: StatementRule;
  /** Canonical lowercase tag for Datadog `airline:` — preserves history (`united`, not `UA`). */
  metricTag: string;
  /** Which FR24 field becomes upcoming_flights.flight_number. "callsign"
   * (default) keeps operating codes like SKW4783; "marketing" takes
   * number.default, for carriers whose callsigns are alphanumeric (AFR26CE)
   * and so never match a marketed flight number. */
  flightNumberSource?: "callsign" | "marketing";
  /** Per-tail status comes from a curated community list, not an observation
   * loop. Answers built on it say "likely", never "verified", and it never
   * writes a negative: a tail missing from the list is unknown, not a no. */
  communitySource?: {
    label: string;
    url: string;
    author?: string;
    /** The airline's own dated fleet-wide target, quoted once a frozen guide's
     * non-Starlink marks expire (see GUIDE_MARK_TTL_DAYS): the type-level
     * statement that replaces a per-tail "no" nobody can refresh. */
    fleetTarget?: { text: string; asOf: string; source: { label: string; url: string } };
  };
  /** Types flying today that the programme will never equip. They leave
   * every denominator. `reason` chooses the label ("retiring" by default,
   * matching Air France); status is never written from this list. */
  programExclusions?: {
    families: readonly string[];
    /** Regional operators that fly nothing but these types, by their code in
     * the government's flight file (database/outside-operators.ts). */
    operators?: ReadonlyArray<{ iata: string; name: string }>;
    note: string;
    source: string;
    reason?: ProgrammeExclusionReason;
    /** The report that states the exclusion outright, linked wherever the
     * airline's own whole-fleet line is shown beside it. */
    report?: { label: string; url: string };
  };
  /** Airline-local programme types, tested against the raw type string before
   * the shared family. For a carrier whose sub-variants have opposite status
   * (AF 777-200ER vs 777-300ER) while the global family must stay whole for
   * every other consumer. */
  programTypes?: ReadonlyArray<readonly [RegExp, string, string]>;
  /** Poll non-equipped roster tails for flights with idle updater capacity, so
   * an assigned-but-unconfirmed tail can be named without a live lookup. */
  fleetFallbackFlights?: boolean;
  /** No public surface reads this airline's upcoming_flights, so its listed
   * tails leave the main queue and are each polled once per this many hours,
   * spread over the lap, by getSlowLapTailDue. The lap is the airline's own:
   * it does not lengthen as other fleets grow. A longer lap hands polls to the
   * airlines people ask about and costs departures that are never recorded,
   * because a poll only returns the legs FR24 lists at that moment. Remove it
   * when the airline gets a per-flight surface
   * (tests/flight-updater-schedule.test.ts refuses the combination). */
  flightPollLapHours?: number;
  /** The roster's planes of one subfleet that no list of ours names, each
   * polled once per `hours`, spread over the lap like flightPollLapHours and
   * ahead of the main queue, so the lap is a fixed share of the updater's
   * ticks and no tail of it waits on the main queue running dry. Their
   * flights get a dated answer from the airline's own count for their type,
   * and they stay off the airline-site check (getNextAlaskaVerifyTarget),
   * which reads the aircraft and not its Wi-Fi, so could settle none of them. */
  rosterPollLap?: { hours: number; subfleet: string };
  /** Anchored registration format for tails operated by this airline. Used to
   * reject sheet typos at ingest and gate cleanup scripts. Built by
   * tailPatterns() from the same body as tailScanPattern. */
  tailPattern: RegExp;
  /** Global word-boundary scan variant of tailPattern, for pulling
   * registrations out of prose. Safe to share:
   * String.match(/g/) and matchAll don't depend on lastIndex. */
  tailScanPattern: RegExp;
  /** Countries of the register the tails above belong to (ISO 3166-1
   * alpha-2), from the same tailPatterns() call. The airline's home market:
   * the `market` tag on http.request reads it (homeMarketCountries). */
  registerCountries: readonly string[];
  /** Rollout story — hub status card + llms.txt copy. Required so a new
   * airline without a rollout story is a compile error, not missing prose. */
  rollout: {
    status: RolloutStatus;
    statusLabel: string;
    phaseNote: string;
    /** The same story by aircraft type at a glance, for an airline whose
     * phaseNote runs long: the hub's home shows these lines and folds the note
     * under them. They never say more than the note does. */
    phaseBrief?: readonly PhaseBriefLine[];
    /** Is the tracked roster the rollout's own denominator?
     *
     * False when the roster counts aircraft the programme deliberately excludes
     * (HA's 717s, QR's A380s, A320s and freighters). On-site that nuance is
     * carried by the status chip and phaseNote next to the number — but
     * /badge.svg travels alone into third-party READMEs with no such context,
     * so a bare "42 of 61" there would read as a 69%-done rollout the site
     * itself calls Complete. Required, so a new airline has to decide.
     *
     * Coupled to wifiPhaseFamilies(): where that returns a type→phase table,
     * /airlines and /compare already replace the blended percentage with the
     * table, and this flag is how /badge.svg and the share cards reach the same
     * verdict. Set both or neither — tests/distribution.test.ts asserts they
     * agree for every airline. */
    rosterIsProgramScope: boolean;
  };
  brand: PageBrand;
}

function flightNum(fn: string): number {
  const m = fn.match(/(\d+)$/);
  return m ? Number.parseInt(m[1], 10) : Number.NaN;
}

// Hawaiian's post-merger AS blocks: 8XX international, 8XX-9XX mainland,
// 1000-1299 interisland (HA code retired 2026-04-22).
const isHaMetal = (n: number) => n >= 800 && n <= 999;
const isHaInterisland = (n: number) => n >= 1000 && n <= 1299;
const HA_INTERISLAND_REASON = "Interisland Boeing 717: no Wi-Fi";

const AIRLINE_DEFS = {
  UA: {
    code: "UA",
    name: "United Airlines",
    shortName: "United",
    enabled: true,
    publicInHub: true,
    iata: "UA",
    icao: "UAL",
    // ACA (Air Canada), PDT (Piedmont), and ENY (Envoy) are deliberately
    // absent — they don't operate United Express, so e.g. ACA123 must never
    // resolve to UA123.
    operators: [
      { icao: "UAL", iata: "UA" },
      { icao: "SKW", iata: "OO" },
      { icao: "ASH", iata: "YV" },
      { icao: "RPA", iata: "YX" },
      { icao: "GJS", iata: "G7" },
      { icao: "UCA", iata: "C5" },
      { icao: "AWI", iata: "ZW" },
    ],
    subfleets: [
      {
        key: "express",
        label: "United Express",
        // Partners' numbers start at UA6380 (partner-numbers.ts).
        flightNumberHint: "UA3000-6379",
        match: (fn) => {
          const n = flightNum(fn);
          return n >= 3000 && n <= 6379;
        },
      },
      {
        key: "mainline",
        label: "United mainline",
        flightNumberHint: "UA1-2999",
        match: (fn) => {
          const n = flightNum(fn);
          return Number.isFinite(n) && !(n >= 3000 && n <= 6379);
        },
      },
    ],
    classifyFleet: (t) => {
      if (/E175|ERJ.?175|CRJ|CR[27]|EMB/i.test(t)) return "express";
      if (/737|757|767|777|787|A3[12]\d|A350/i.test(t)) return "mainline";
      return "unknown";
    },
    fr24Slug: "ua-ual",
    metricTag: "united",
    ...FAA_TAIL,
    minFleetSanity: 800,
    verifierBackend: "united",
    // UA meta (totals + lastUpdated) comes from the community sheet, not FR24.
    lastUpdatedOwner: "sheet-scrape",
    flightHistoryModel: true,
    verifySite: "united.com",
    programExclusions: {
      families: ["ERJ-145"],
      operators: [{ iata: "C5", name: "CommutAir" }],
      reason: "not_in_programme",
      note: "Not in the programme",
      // Two trade reports from March 2026, both in the reporter's own words,
      // neither quoting United: PaxEx (24 Mar), "The ERJ145s will not be
      // modified and, for now, will remain in the fleet", and Runway Girl
      // (https://runwaygirlnetwork.com/2026/03/united-airlines-transforms-devils-chariot-into-premium-crj-450/),
      // which calls the E145 "the sole unconnected aircraft in United's fleet
      // once the Starlink rollout is complete in 2027". United itself has not
      // said so in anything we found, so site copy attributes the claim
      // ("not expected", "reports say") rather than stating United's intent.
      // The same reports put the CRJ-200s in the rollout as CRJ-450s, which is
      // why those stay in the denominator.
      source: "https://paxex.aero/united-airlines-crj450-premium-twist-crj200/",
      report: {
        label: "Runway Girl Network, March 2026",
        url: "https://runwaygirlnetwork.com/2026/03/united-airlines-transforms-devils-chariot-into-premium-crj-450/",
      },
    },
    // Mainline and most Express types are in the programme; ERJ-145s are not
    // (programExclusions). The remaining roster is the programme's own.
    rollout: {
      status: "in_progress",
      statusLabel: "Installing",
      phaseNote:
        "Started with regional jets in early 2025; rolling out across United Express and mainline.",
      rosterIsProgramScope: true,
    },
    freeForMembersOf: "MileagePlus",
    brand: {
      // Matches the homepage <title> lead and H1 so Google keeps our title.
      title: "United Starlink Tracker",
      alternateName: "United Airlines Starlink Tracker",
      // {{starlinkCount}}/{{totalAircraftCount}} resolve in buildBaseTemplateVars();
      // og:title intentionally has no count — social platforms cache OG metadata.
      siteTitle: "United Starlink Tracker: {{starlinkCount}} Aircraft Have Starlink Today",
      description:
        "{{starlinkCount}} of {{totalAircraftCount}} United aircraft have Starlink. Check any United flight by number and date.",
      ogTitle: "United Starlink Tracker: Live Fleet Rollout",
      ogDescription:
        "Starlink Wi-Fi on any United flight, any date: odds weeks ahead, an answer for the plane once it's assigned, and every equipped plane by tail number.",
      keywords: "united starlink tracker, united starlink wifi",
      accentColor: "#0ea5e9",
      accentColorDim: "#0284c7",
      faviconAccent: "#1d70c9", // United "Pacific Blue" — closer to brand than the site's sky-500
      socialImagePath: "/static/social-image.webp",
      analyticsDomain: "unitedstarlinktracker.com",
      pressReleaseUrl: "https://www.united.com/en/us/newsroom/announcements/cision-125370",
    },
  },
  HA: {
    code: "HA",
    name: "Hawaiian Airlines",
    shortName: "Hawaiian",
    enabled: true,
    publicInHub: true,
    iata: "HA",
    freeForMembersOf: "Atmos Rewards",
    icao: "HAL",
    operators: [{ icao: "HAL", iata: "HA" }],
    subfleets: [{ key: "mainline", label: "Hawaiian", match: () => true }],
    fr24Slug: "ha-hal",
    metricTag: "hawaiian",
    ...FAA_TAIL,
    minFleetSanity: 30,
    verifierBackend: "alaska-json",
    flightHistoryModel: false,
    verifySite: "hawaiianairlines.com",
    typeDeterministicWifi: hawaiianTypeToWifi,
    // Hawaiian flies only the neo, and every other page names it that way.
    programTypes: [[/A321/i, "A321", "A321neo"]],
    // 717 interisland fleet was never in scope (no WiFi provider) and is being retired —
    // see HA's own press release. Denominator is the Airbus fleet only.
    rollout: {
      status: "complete",
      // The stage word the hub lists use (atoms.tsx), scoped: the 717s were
      // never in the programme, so a bare "Complete" would overstate it.
      statusLabel: "Complete (Airbus fleet)",
      // Hawaiian's 787s now fly for Alaska (app.ts passengerPhases), so they
      // are no longer "next" here.
      phaseNote: "Every A330 and A321neo has Starlink. The 717 interisland jets won't get it.",
      // The 717s are counted but never eligible, so 42/61 understates a
      // finished rollout.
      rosterIsProgramScope: false,
    },
    routeTypeRule: (o, d) => {
      // Hawaiian's network is hub-and-spoke from Hawai'i — every route touches
      // an island airport. Routes between two mainland cities aren't HA routes.
      const HI = new Set(["HNL", "OGG", "KOA", "LIH", "ITO", "MKK", "LNY"]);
      if (!HI.has(o) && !HI.has(d)) return null;
      return HI.has(o) && HI.has(d)
        ? { probability: 0, reason: HA_INTERISLAND_REASON }
        : { probability: 1, reason: "All Hawaiian A330/A321neo have Starlink" };
    },
    brand: {
      title: "Hawaiian Airlines Starlink Tracker",
      siteTitle: "Hawaiian Airlines Starlink: Every A330 and A321neo Has Free Wi-Fi",
      description:
        "Every Hawaiian Airbus A330 and A321neo has had free, gate-to-gate Starlink Wi-Fi since September 2024. The 717 interisland jets have no Wi-Fi. See which aircraft is on your flight.",
      ogTitle: "Hawaiian Airlines Starlink: Airbus Fleet Done",
      ogDescription:
        "Every Hawaiian A330 and A321neo has free gate-to-gate Starlink Wi-Fi. The 717 interisland jets have none.",
      keywords:
        "hawaiian airlines starlink, hawaiian airlines wifi, does hawaiian have wifi, hawaiian a330 starlink, hawaiian a321neo wifi, hawaiian 717 wifi, hawaiian interisland wifi, free wifi hawaiian airlines",
      accentColor: "#413691",
      // Lifted like Alaska's: 4.5:1 on its own 20% tint, a primary button's fill.
      accentText: "#9c95ce",
      accentColorDim: "#6b5fb3",
      faviconAccent: "#9d4edd", // Pualani purple, lifted to glow on dark
      socialImagePath: "/static/social-image-ha.webp",
      analyticsDomain: "hawaiianstarlinktracker.com",
      // newsroom.hawaiianairlines.com fails TLS validation and 301s to a 404
      // since the Alaska Air Group merger; this is the same release, live.
      pressReleaseUrl:
        "https://news.alaskaair.com/releases/hawaiian-airlines-now-offering-fast-and-free-starlink-wi-fi-across-entire-airbus-fleet/",
    },
  },
  AS: {
    code: "AS",
    name: "Alaska Airlines",
    shortName: "Alaska",
    enabled: true,
    publicInHub: true,
    iata: "AS",
    icao: "ASA",
    // SkyWest-for-Alaska tails are tracked (CPA-dedicated, disjoint from
    // UA's). SkyWest flies United's numbers too, so SKW/OO stay out of
    // operators and resolve by the row's airline instead.
    operators: [
      { icao: "ASA", iata: "AS" },
      { icao: "QXE", iata: "QX" },
    ],
    sharedOperators: [{ icao: "SKW", iata: "OO" }],
    operatingPartners: ["HA"],
    // Alaska's newsroom tracker states one percentage over Alaska's E175s,
    // 737s and 787s plus Hawaiian's A321neo and A330s; the headline uses the
    // same scope so the two can be compared.
    programmePartners: {
      partners: [{ airline: "HA", families: ["A321", "A330"], label: "Hawaiian A321neo & A330" }],
      noun: "Alaska planes and Hawaiian Airbus jets",
    },
    freeForMembersOf: "Atmos Rewards",
    subfleets: [
      // AS800-999 are AS-marketed flights on Hawaiian A330/A321neo metal
      // post-merger — every one of those aircraft has Starlink.
      {
        key: "hawaiian_metal",
        label: "Hawaiian-operated (A330/A321neo)",
        flightNumberHint: "AS800-999",
        penetrationOverride: 1,
        families: ["A330", "A321"],
        flownBy: "HA",
        match: (fn) => isHaMetal(flightNum(fn)),
      },
      {
        key: "mainline",
        label: "Mainline (737/787)",
        flightNumberHint: "AS1-799, AS1300-1999",
        families: ["B737-700", "B737-800", "B737-900", "B737-MAX8", "B737-MAX9", "B787"],
        match: (fn) => {
          const n = flightNum(fn);
          return Number.isFinite(n) && n < 2000 && !isHaMetal(n) && !isHaInterisland(n);
        },
      },
      {
        key: "hawaiian_interisland",
        label: "Hawaiian interisland (Boeing 717)",
        flightNumberHint: "AS1000-1299",
        penetrationOverride: 0,
        overrideReason: HA_INTERISLAND_REASON,
        routeScoped: true,
        families: ["B717"],
        match: (fn) => isHaInterisland(flightNum(fn)),
      },
      {
        key: "horizon",
        // Horizon flies the AS2000s and SkyWest the AS3000s: don't credit one
        // operator in user-facing copy.
        label: "Regional E175",
        flightNumberHint: "AS2000-2599 and AS3000-3499",
        // Phase complete (rollout.phaseNote): every E175 has Starlink. The
        // override keeps predictions right even before the type reconcile
        // settles a fresh roster's statuses.
        penetrationOverride: 1,
        families: ["E175"],
        // AS9xxx are charters/positioning on mixed 737/HA metal, not E175s.
        // The blocks partners fly are in partner-numbers.ts, with its sources.
        match: (fn) => {
          const n = flightNum(fn);
          return n >= 2000 && n <= 8999 && !partnerBlock("AS", n);
        },
      },
    ],
    // Same matcher as alaskaTypeToWifi so verdict and subfleet can't disagree.
    classifyFleet: (t) => (normalizeAircraftType(t) === "E175" ? "horizon" : "mainline"),
    // No regionalCarriers: FR24's qx-qxe page lists 0 aircraft; as-asa carries
    // every E175 (92 E75L, 2026-09-20).
    fr24Slug: "as-asa",
    metricTag: "alaska",
    ...FAA_TAIL,
    minFleetSanity: 200,
    verifierBackend: "alaska-json",
    flightHistoryModel: false,
    // Sized 10 Dec 2026: we polled 12 of 255 mainline planes, the Starlink
    // MAX 8s, and held about 5% of the coming mainline departures. The other
    // 243 once a day is 243 of the updater's 3,840 daily requests; the
    // listed planes' lap goes from about 7.5 h to 8 h to make room.
    rosterPollLap: { hours: 24, subfleet: "mainline" },
    verifySite: "alaskaair.com",
    officialTracker: {
      label: "Alaska Airlines newsroom — Starlink tracker",
      url: "https://news.alaskaair.com/alaska-airlines-wifi-connectivity/",
    },
    typeDeterministicWifi: alaskaTypeToWifi,
    // Alaska's own tracker (Oct. 26, 2026 fact in rollout-facts): E175s done,
    // mainline on the 737-8 MAX and 737-9 MAX. Which types have none connected
    // is read per request from the stored chart and the named tails.
    rollout: {
      status: "phase_done",
      statusLabel: "Installing (regional done)",
      get phaseNote() {
        return alaskaPhaseNote();
      },
      // Mainline is in the programme too — the whole roster is the denominator.
      rosterIsProgramScope: true,
    },
    brand: {
      title: "Alaska Starlink Tracker",
      alternateName: "Alaska Airlines Starlink Tracker",
      siteTitle: "Alaska Starlink Tracker: Which Flights Have Starlink Wi-Fi?",
      description: "Which Alaska planes have Starlink Wi-Fi and where they fly next.",
      ogTitle: "Alaska Starlink Tracker: Which Alaska Planes Have Starlink",
      ogDescription: "Which Alaska planes have Starlink Wi-Fi, and a check for your flight.",
      keywords:
        "alaska airlines starlink, alaska starlink tracker, alaska wifi, 737 MAX starlink, E175 starlink, check alaska flight starlink",
      accentColor: "#01426a",
      // 4.5:1 on its own 20% tint over a panel too (a primary button's
      // fill), where #4b99c9 gave 4.2:1.
      accentText: "#55a1cf",
      accentColorDim: "#2b6a8f",
      faviconAccent: "#00b2e3", // Alaska secondary brand blue — primary #01426a is too dark to glow
      socialImagePath: "/static/social-image-as.webp",
      analyticsDomain: "alaskastarlinktracker.com",
      pressReleaseUrl:
        "https://news.alaskaair.com/company/alaska-airlines-and-hawaiian-airlines-to-offer-free-starlink-wi-fi/",
    },
  },
  QR: {
    code: "QR",
    name: "Qatar Airways",
    shortName: "Qatar",
    enabled: true,
    // Hub content and hub flight lookup, but not hub fleet surfaces: the hub
    // owns "Qatar vs United Starlink" and QR's roster page, and answers QR
    // flight numbers from Qatar's published equipment — but QR has no per-tail
    // signal, so it stays off the homepage, /api/data and the fleet predictor.
    // All three halves are declared, not inferred.
    publicInHub: false,
    hubContentOnly: true,
    hubFlightLookup: true,
    iata: "QR",
    icao: "QTR",
    operators: [{ icao: "QTR", iata: "QR" }],
    // Virgin Australia's Doha flights, VA1 to VA29 (api/qatar-operated.ts).
    fliesFor: [{ icao: "VOZ", iata: "VA" }],
    // QR runs the same flight number across very different equipment day-to-day
    // (DOH-CAI may be 359 on QR1303 and 788 on QR1301 same date), so flight-
    // number partition is meaningless. One bucket; UI can break out by type.
    subfleets: [{ key: "mainline", label: "Qatar Airways", match: () => true }],
    classifyFleet: () => "mainline",
    fr24Slug: "qr-qtr",
    metricTag: "qatar",
    ...QATAR_TAIL,
    // 274 aircraft on FR24 (Apr 2026); minus ~37 freighters leaves ~237. Set
    // floor at 200 so a partial scrape still passes sanity but a near-empty
    // one doesn't blow away the roster.
    minFleetSanity: 200,
    verifierBackend: "qatar-fltstatus",
    // QR freshness = "the schedule cache is current", not "the roster row
    // count changed" — the hourly ingester owns the stamp (gated on outcome).
    lastUpdatedOwner: "schedule-ingester",
    // Roster counts keyed like QATAR_PHASE_BY_FAMILY, so each phase row has its own count.
    programTypes: [
      [/787-?8/i, "B787-8", "787-8"],
      [/787-?9/i, "B787-9", "787-9"],
      [/737/i, "B737", "737"],
      [/A321/i, "A321", "A321neo"],
      [/A320|A319/i, "A320", "A320"],
    ],
    flightHistoryModel: false,
    verifySite: "qatarairways.com",
    typeDeterministicWifi: qatarTypeToStarlink,
    heldBackTail: qatarHeldBackTail,
    rollout: {
      status: "phase_done",
      statusLabel: "Mostly done (widebodies)",
      // A getter, read at request time: the sentence is built from the phase
      // table and the held-back list below, which this literal precedes.
      get phaseNote() {
        return qatarPhaseNote();
      },
      get phaseBrief() {
        return qatarPhaseBrief();
      },
      // Roster counts ~277 including narrowbodies and freighters the programme
      // excludes; the in-scope widebody fleet is roughly half that.
      rosterIsProgramScope: false,
    },
    brand: {
      title: "Qatar Airways Starlink Tracker",
      siteTitle: "Qatar Starlink Tracker: Which Flights Have Free Starlink Wi-Fi?",
      description:
        "Which Qatar Airways flights have free Starlink Wi-Fi, by aircraft type. Check your flight by number and date.",
      ogTitle: "Qatar Airways Starlink Tracker",
      ogDescription:
        "Which Qatar Airways aircraft types have free Starlink Wi-Fi. Check your QR flight to see which aircraft is scheduled.",
      keywords:
        "qatar airways starlink, qatar starlink tracker, qatar wifi, B777 starlink, A350 starlink, B787 starlink, check qatar flight starlink, qr wifi",
      accentColor: "#5c0632",
      // Lifted like Alaska's: 4.5:1 on its own 20% tint, a primary button's fill.
      accentText: "#d77caa",
      accentColorDim: "#8a2851",
      faviconAccent: "#a3204e", // Qatar oryx burgundy, lifted
      socialImagePath: "/static/social-image-qr.webp",
      analyticsDomain: "qatarstarlinktracker.com",
      pressReleaseUrl:
        "https://www.qatarairways.com/press-releases/en-WW/259315-qatar-airways-launches-world-s-first-starlink-equipped-boeing-787-and-completes-airbus-a350-starlink-rollout-connecting-over-11-millio/",
    },
  },
  AF: {
    code: "AF",
    name: "Air France",
    shortName: "Air France",
    enabled: true,
    // Hub-only and not yet published: no tenant site, and the per-tail data is
    // a community list whose curator has not yet been asked.
    publicInHub: false,
    iata: "AF",
    icao: "AFR",
    // HOP! flies AF-marketed numbers under its own callsigns, which carry no
    // marketed number, so HOP is deliberately not a prefix here.
    operators: [{ icao: "AFR", iata: "AF" }],
    subfleets: [{ key: "mainline", label: "Air France", match: () => true }],
    classifyFleet: () => "mainline",
    // af-afr lists the HOP E-jets too; the a5-hop page is empty.
    fr24Slug: "af-afr",
    metricTag: "airfrance",
    ...FRANCE_TAIL,
    minFleetSanity: 200,
    verifierBackend: null,
    // No live writer: the guide is no longer imported, so AF:lastUpdated stays
    // at the stored guide's own date instead of the daily fleet sync's.
    lastUpdatedOwner: "community-sync",
    flightHistoryModel: false,
    verifySite: "airfrance.com",
    flightNumberSource: "marketing",
    communitySource: {
      label: "FlyerTalk Air France fleet guide",
      url: "https://www.flyertalk.com/forum/air-france-frequence-plus/2213677-complete-guide-air-france-fleet.html",
      author: "hellolaurent",
      fleetTarget: {
        text: "Air France aims for a fleet fully equipped with its free high-speed Wi-Fi in 2027",
        asOf: "2026-11-03",
        source: {
          label: "Aeronews Global, reporting Air France",
          url: "https://aeronewsglobal.com/more-destinations-for-air-frances-new-la-premiere-cabin-this-winter/",
        },
      },
    },
    programExclusions: {
      families: ["A318", "A319", "A330"],
      note: "All retiring by spring 2027 at the latest",
      source: "https://onemileatatime.com/news/air-france-free-starlink-wi-fi/",
    },
    programTypes: [
      [/777-?2\d\d|777-200/i, "B777-200ER", "777-200ER"],
      [/777-?3\d\d|777-300/i, "B777-300ER", "777-300ER"],
      // Same B787 key as the family; AF flies only the -9, so say so.
      [/787-?9/i, "B787", "787-9"],
    ],
    fleetFallbackFlights: true,
    // Measured 27 Nov 2026 on 67 days of departure_log counts and 30 days of
    // polls: FR24 lists most Air France short-haul legs 7 h or more before they
    // leave and a long-haul leg about 3 h before, so a lap up to 8 h records
    // within about 1% of what the 7.4 h main queue did; 10 h loses about 6%
    // and 24 h over 40%. 7.8 and not 8: at three laps a day each tail would be
    // polled at the same clock times every day and miss the same legs daily.
    flightPollLapHours: 7.8,
    rollout: {
      status: "in_progress",
      statusLabel: "Mostly done",
      // Dated: an undated "has not started" outlives the rollout it describes.
      phaseNote:
        "70% of the fleet had Air France's free Wi-Fi, which is Starlink, as of early November 2026; Air France then expected 80% by the end of 2026 and the whole fleet in 2027.",
      // Freighters and programExclusions leave every AF denominator, so the
      // roster that remains is the programme's own.
      rosterIsProgramScope: true,
    },
    brand: {
      title: "Air France Starlink Tracker",
      siteTitle: "Does Air France Have Starlink? Check by Aircraft Type and Tail",
      description:
        "Which Air France aircraft have free Starlink Wi-Fi, by aircraft type and tail number, from the FlyerTalk fleet guide.",
      ogTitle: "Air France Starlink: By Aircraft Type",
      ogDescription:
        "Which Air France aircraft have free Starlink Wi-Fi, by aircraft type and tail number.",
      keywords:
        "air france starlink, air france wifi, air france 777 starlink, air france a350 wifi, air france a220 wifi",
      accentColor: "#002157",
      // Lifted like Alaska's: 4.5:1 on its own 20% tint, a primary button's fill.
      accentText: "#689bef",
      accentColorDim: "#2a4a80",
      faviconAccent: "#e4002b",
      socialImagePath: "/static/social-image-af.webp",
      analyticsDomain: "airlinestarlinktracker.com",
    },
  },
  EI: {
    code: "EI",
    name: "Aer Lingus",
    shortName: "Aer Lingus",
    enabled: true,
    // Hub flight lookup only, and only from Aer Lingus's own statement: no
    // aircraft is counted, so it joins no homepage, fleet or content surface.
    // Its hub page stays the dated-facts page (rollout-facts.ts).
    publicInHub: false,
    hubFlightLookup: true,
    iata: "EI",
    icao: "EIN",
    operators: [{ icao: "EIN", iata: "EI" }],
    subfleets: [{ key: "mainline", label: "Aer Lingus", match: () => true }],
    metricTag: "aerlingus",
    ...IRELAND_TAIL,
    // No roster is pulled (no fr24Slug), so there is nothing to sanity-check.
    minFleetSanity: 0,
    verifierBackend: null,
    flightHistoryModel: false,
    verifySite: "aerlingus.com",
    statementRule: {
      by: "route",
      quote: "The service is already available across all Aer Lingus transatlantic routes.",
      asOf: "2026-11-18",
      source: {
        label: "Aer Lingus media centre",
        url: "https://mediacentre.aerlingus.com/pressrelease/details/108/26586",
      },
      // "Free" is from the same paragraph. The release's "in every cabin" is
      // in a bullet on what the A330 refit "will deliver", so it is not said
      // of today here.
      claim: "free Starlink Wi-Fi is available across all its transatlantic routes",
      // Its release of November 23, 2026: "Already available on select
      // European services, Starlink is expected to extend across 29
      // short-haul aircraft in early 2027". It names no routes, so a European
      // flight still gets no yes or no.
      beyond:
        "Of European flights, it said on Nov 23, 2026 that Starlink is already on select services and is expected across 29 short-haul aircraft in early 2027, not that every flight has it",
      // Ireland only: our own narrowing, never the airline's words, and the
      // answer says so. Aer Lingus sells UK flights too, but its own
      // transatlantic flights from Manchester were reported to end in March
      // 2026 (Voyages d'Affaires, January 13, 2026), which leaves an EI number
      // between Britain and North America to a partner's aircraft, and the
      // statement doesn't speak for those. The Caribbean and South America
      // are left out as well: its destination list names neither today.
      covers: (o, d) => {
        const [a, b] = [airportCountry(o), airportCountry(d)];
        const farSide = (c: string | null) => c === "US" || c === "CA" || c === "MX";
        return (a === "IE" && farSide(b)) || (b === "IE" && farSide(a));
      },
      coversLabel: "flights between Ireland and North America",
      // Aer Lingus sells American's Dublin to Dallas and Charlotte (EI7113,
      // EI7115) and, by the published schedules of December 26, 2026, flies
      // neither itself.
      flownBy: (o, d) => {
        const far = airportCountry(o) === "IE" ? d : airportCountry(d) === "IE" ? o : null;
        return far === "DFW" || far === "CLT" ? "American Airlines" : null;
      },
      // Its two A330-200s. A report of October 24, 2026 had them as the last
      // of its A330s still to get Starlink, and nothing held since says that
      // they did: unknown, not a no. These are the three routes that
      // AeroLOPA's page for the type listed with data of December 21, 2026.
      // The schedule calls those flights A330-300s, so the words can't send a
      // reader to the type on their booking.
      cautionFor: (o, d) =>
        [o, d].some((code) => ["SFO", "LAX", "ORD"].includes(code))
          ? "We haven't confirmed Starlink on two of Aer Lingus's Airbus A330s, EI-DAA and EI-DUO, which may fly this route"
          : null,
      // The last day of the winter 2026-27 schedule season, the one the
      // statement was made in. The summer schedule (from March 28, 2027) can
      // bring routes and leased aircraft the statement never saw. Read again
      // on Dec 18, 2026: same words. Newer releases (Nov 23, Dec 2) mention
      // Starlink but don't narrow the transatlantic statement.
      // A read in the same season can't speak for the next, so the day stays.
      validThrough: "2027-03-27",
      validThroughReason: "the end of the winter schedule it was made in",
    },
    rollout: {
      status: "in_progress",
      statusLabel: "All transatlantic routes; short-haul begun",
      phaseNote:
        "Aer Lingus said on November 18, 2026 that Starlink is available across all its transatlantic routes. On November 23, 2026 it said Starlink is already on select European services and is expected across 29 short-haul aircraft in early 2027; it has not said that every European flight has it.",
      // No roster at all, so no count is ever shown beside a denominator.
      rosterIsProgramScope: true,
    },
    // No tenant site: the hub's own card and colours stand in wherever a
    // brand is read.
    brand: {
      title: "Aer Lingus Starlink",
      siteTitle: "Does Aer Lingus Have Starlink?",
      description:
        "Aer Lingus says free Starlink Wi-Fi is available across all its transatlantic routes.",
      ogTitle: "Aer Lingus Starlink",
      ogDescription:
        "Aer Lingus says free Starlink Wi-Fi is available across all its transatlantic routes.",
      keywords: "aer lingus starlink, aer lingus wifi",
      accentColor: "#0ea5e9",
      accentColorDim: "#0284c7",
      socialImagePath: "/static/social-image-hub.webp",
      analyticsDomain: "airlinestarlinktracker.com",
    },
  },
  VS: {
    code: "VS",
    name: "Virgin Atlantic",
    shortName: "Virgin Atlantic",
    enabled: true,
    // Hub flight lookup only, and only from Virgin Atlantic's own page: no
    // aircraft is counted, so it joins no homepage, fleet or content surface.
    publicInHub: false,
    hubFlightLookup: true,
    iata: "VS",
    icao: "VIR",
    operators: [{ icao: "VIR", iata: "VS" }],
    subfleets: [{ key: "mainline", label: "Virgin Atlantic", match: () => true }],
    metricTag: "virginatlantic",
    ...UK_TAIL,
    minFleetSanity: 0,
    verifierBackend: null,
    flightHistoryModel: false,
    verifySite: "virginatlantic.com",
    statementRule: {
      by: "type",
      // Read on November 26, 2026; the page carries no date of its own.
      quote:
        "Starlink is now available across our A350 fleet, with more aircraft getting the Starlink treatment over time until rollout completes in 2027.",
      asOf: "2026-11-26",
      asOfKind: "checked",
      source: {
        label: "Virgin Atlantic's Starlink page",
        url: "https://www.virginatlantic.com/en-US/experience/inflight-entertainment/connectivity/starlink",
      },
      claim: "Starlink is now available across its A350 fleet",
      // Same page: "While it lands across more of our planes, availability
      // may vary depending on your aircraft and route."
      beyond:
        "Of its other aircraft the page says that more get Starlink over time until rollout completes in 2027, and that availability may vary depending on your aircraft and route. Its Boeing 787 page, checked Dec 30, 2026, says that installs on its 787s began in November 2026 and that some 787 flights already have Starlink",
      typeName: "an A350",
      matchType: virginAtlanticA350,
      caution: "The same page says that availability may vary depending on your aircraft and route",
      // Our own choice, as for Aer Lingus: the page is undated and promises
      // change ("more aircraft … over time"), so it is read again before the
      // summer schedule (from March 28, 2027). Read again on Dec 30, 2026:
      // the same sentence. `asOf` keeps the first reading: moving it would
      // drop flights between the two reads, and the season is the same.
      validThrough: "2027-03-27",
      validThroughReason: "the end of the winter schedule we read it in",
    },
    rollout: {
      status: "in_progress",
      statusLabel: "On its A350 fleet",
      phaseNote:
        "Virgin Atlantic's own page, checked November 26, 2026, says Starlink is available across its A350 fleet, with more aircraft to follow until rollout completes in 2027.",
      rosterIsProgramScope: true,
    },
    brand: {
      title: "Virgin Atlantic Starlink",
      siteTitle: "Does Virgin Atlantic Have Starlink?",
      description: "Virgin Atlantic says Starlink is available across its A350 fleet.",
      ogTitle: "Virgin Atlantic Starlink",
      ogDescription: "Virgin Atlantic says Starlink is available across its A350 fleet.",
      keywords: "virgin atlantic starlink, virgin atlantic wifi",
      accentColor: "#0ea5e9",
      accentColorDim: "#0284c7",
      socialImagePath: "/static/social-image-hub.webp",
      analyticsDomain: "airlinestarlinktracker.com",
    },
  },
  SK: {
    code: "SK",
    name: "SAS",
    shortName: "SAS",
    enabled: true,
    // Hub flight lookup only, and only from SAS's own release: no aircraft is
    // counted, so it joins no homepage, fleet or content surface.
    publicInHub: false,
    hubFlightLookup: true,
    iata: "SK",
    icao: "SAS",
    operators: [{ icao: "SAS", iata: "SK" }],
    subfleets: [{ key: "mainline", label: "SAS", match: () => true }],
    metricTag: "sas",
    ...SCANDINAVIA_TAIL,
    minFleetSanity: 0,
    verifierBackend: null,
    flightHistoryModel: false,
    verifySite: "flysas.com",
    statementRule: {
      by: "type",
      quote:
        "With all 81 A320neo aircraft now equipped, high-speed WiFi from Starlink is available on a significant share of SAS’ European flights.",
      asOf: "2026-09-01",
      source: {
        label: "SAS Group press release",
        url: "https://www.sasgroup.net/newsroom/press-releases/2026/sas-completes-starlink-installation-across-entire-airbus-a320neo-fleet-in-just-six-months/",
      },
      claim: "all 81 of its A320neo aircraft are equipped with Starlink",
      // Same release: "makes it the first aircraft type in the SAS fleet to
      // be fully equipped", and "installation preparations progressing for
      // the remaining aircraft types and further installations planned before
      // the end of the year". It names no regional or partner-flown aircraft.
      // The year is written in: "the end of the year" in an answer given
      // after December 31 reads as the year of the answer. The A350 is the
      // one installation SAS has reported since (its December 8 fact in
      // rollout-facts.ts), so the plan never stands alone once 2026 is over.
      beyond:
        "It called the A320neo the first aircraft type in its fleet to be fully equipped, and said that for the remaining types installation preparations were progressing, with further installations planned before the end of 2026. On Dec 8, 2026, as Drive Tesla Canada reported, SAS said that its first A350 had completed its Starlink installation",
      typeName: "an A320neo",
      matchType: sasA320neo,
      typeExample: "Airbus A320neo",
      unclearNote:
        "A booking that says only A320 can mean an A320neo or an older A320, and SAS's statement is about the A320neo alone: check whether yours says A320neo",
      // Our own choice: the release counts the A320neos of September 1, 2026,
      // and an aircraft that joins later was not among them. Read again on Dec
      // 18, 2026: same words, and no newer Starlink release. That read is in
      // the same winter schedule, so the day stays.
      validThrough: "2027-03-27",
      validThroughReason: "the end of the winter schedule we last read it in",
    },
    rollout: {
      status: "in_progress",
      statusLabel: "On its A320neo fleet",
      phaseNote:
        "SAS said on September 1, 2026 that all 81 of its A320neo aircraft are equipped with Starlink, with its remaining aircraft types to follow.",
      rosterIsProgramScope: true,
    },
    brand: {
      title: "SAS Starlink",
      siteTitle: "Does SAS Have Starlink?",
      description: "SAS says all 81 of its A320neo aircraft are equipped with Starlink.",
      ogTitle: "SAS Starlink",
      ogDescription: "SAS says all 81 of its A320neo aircraft are equipped with Starlink.",
      keywords: "sas starlink, sas wifi",
      accentColor: "#0ea5e9",
      accentColorDim: "#0284c7",
      socialImagePath: "/static/social-image-hub.webp",
      analyticsDomain: "airlinestarlinktracker.com",
    },
  },
  ZG: {
    code: "ZG",
    name: "ZIPAIR",
    shortName: "ZIPAIR",
    enabled: true,
    // Hub flight lookup only, and only from its chief executive's statement
    // as CAPA reported it: no aircraft is counted and no flight tracker is
    // read, so it joins no homepage, fleet or content surface. Its hub page
    // stays the dated-facts page (rollout-facts.ts).
    publicInHub: false,
    hubFlightLookup: true,
    iata: "ZG",
    icao: "TZP",
    operators: [{ icao: "TZP", iata: "ZG" }],
    subfleets: [{ key: "mainline", label: "ZIPAIR", match: () => true }],
    metricTag: "zipair",
    ...JAPAN_TAIL,
    // No roster is pulled (no fr24Slug), so there is nothing to sanity-check.
    minFleetSanity: 0,
    verifierBackend: null,
    flightHistoryModel: false,
    verifySite: "zipair.net",
    statementRule: {
      by: "fleet",
      // CAPA's sentence, not the chief executive's in quotation marks: the
      // page reports him speaking at its own summit. zipair.net refuses
      // automated readers, so ZIPAIR's own notice of May 8, 2026 is unread.
      quote:
        "ZIPAIR CEO Yasuhiro Fukada, speaking at the CAPA Airline Leader Summit Australia Pacific, reported (29-Jul-2026) the LCC completed installation of Starlink inflight connectivity across its entire fleet of eight Boeing 787s, enabling passengers in all cabin classes to access free high-speed inflight WiFi.",
      asOf: "2026-07-29",
      source: {
        label: "CAPA — Centre for Aviation",
        url: "https://centreforaviation.com/news/zipair-ceo-we-completed-installation-of-starlink-inflight-connectivity-on-entire-fleet-1367868",
      },
      saidBy: { who: "ZIPAIR's chief executive", reportedBy: "CAPA" },
      // "eight" stays: it is what tells a reader the statement is older than
      // the aircraft below.
      claim: "it completed Starlink installation across its entire fleet of eight Boeing 787s",
      // The first of the two new-build 787-8s due by March 31, 2027 (Aviation
      // Wire, October 12, 2026). Sky-budget carried ZIPAIR's notice the day it
      // came out; Aviation Wire's report is cited because it holds both the
      // notice and the first day in service. No report of the certification
      // was found on December 22, 2026: once one is, this goes, and a report
      // of the second new aircraft needs its own line here.
      except: {
        registration: "JA852J",
        since: "2026-11-27",
        notice:
          "A newer 787, registered JA852J, has flown since Nov 27, 2026. ZIPAIR said on Nov 5, 2026 that it expected no in-flight internet on it until a delayed Starlink certification was granted, and we hold no later word",
        asOf: "2026-11-05",
        source: { label: "Aviation Wire", url: "https://www.aviationwire.jp/archives/356319" },
      },
      // The last day of the winter 2026-27 schedule, and before the fiscal
      // year in which the second new aircraft is due runs out.
      validThrough: "2027-03-27",
      validThroughReason: "the end of the winter schedule we last read it in",
    },
    rollout: {
      status: "in_progress",
      statusLabel: "First eight 787s, per its chief executive",
      phaseNote:
        "ZIPAIR's chief executive said on July 29, 2026 that it completed Starlink installation across its entire fleet of eight Boeing 787s, as CAPA reported. ZIPAIR said on November 5, 2026 that it expected no in-flight internet on a newer 787, JA852J, until a delayed Starlink certification was granted, as Aviation Wire reported.",
      // No roster at all, so no count is ever shown beside a denominator.
      rosterIsProgramScope: true,
    },
    // No tenant site: the hub's own card and colours stand in wherever a
    // brand is read.
    brand: {
      title: "ZIPAIR Starlink",
      siteTitle: "Does ZIPAIR Have Starlink?",
      description:
        "Most of ZIPAIR's Boeing 787s have Starlink, by its chief executive's word of July 2026. One newer aircraft may not.",
      ogTitle: "ZIPAIR Starlink",
      ogDescription:
        "Most of ZIPAIR's Boeing 787s have Starlink, by its chief executive's word of July 2026. One newer aircraft may not.",
      keywords: "zipair starlink, zipair wifi",
      accentColor: "#0ea5e9",
      accentColorDim: "#0284c7",
      socialImagePath: "/static/social-image-hub.webp",
      analyticsDomain: "airlinestarlinktracker.com",
    },
  },
} satisfies Record<string, Omit<AirlineConfig, "carrierPrefixes">>;

/** Literal union of registered airline codes. Type per-airline maps as
 * Record<KnownAirlineCode, T> so a missing airline is a compile error, not a
 * silent fallback to another tenant's data (the og:image bug class). */
export type KnownAirlineCode = keyof typeof AIRLINE_DEFS;

/** Airlines answered by statement alone. They take no homepage content: the
 * per-tenant maps are keyed by RosterAirlineCode so that is a decision the
 * types record, not a missing entry. */
type StatementAirlineCode = {
  [K in KnownAirlineCode]: (typeof AIRLINE_DEFS)[K] extends { statementRule: unknown } ? K : never;
}[KnownAirlineCode];
export type RosterAirlineCode = Exclude<KnownAirlineCode, StatementAirlineCode>;

export const AIRLINES: Record<AirlineCode, AirlineConfig> = Object.fromEntries(
  Object.entries(AIRLINE_DEFS).map(([code, def]) => [
    code,
    {
      ...def,
      carrierPrefixes: [...def.operators.map((o) => o.icao), ...def.operators.map((o) => o.iata)],
    },
  ])
);

/** IATA codes of the carriers operating `code`'s flights (UA: UA, OO, YX…). */
export function operatorIatas(code: KnownAirlineCode): string[] {
  return AIRLINES[code].operators.map((o) => o.iata);
}

/** Callsign ICAO → the codes that operator's rows are stored under. */
export function operatorStoragePrefixes(code: KnownAirlineCode): Record<string, string[]> {
  return Object.fromEntries(AIRLINES[code].operators.map((o) => [o.icao, [o.icao, o.iata]]));
}

/** Every subfleet key any airline registers — the vocabulary normalizeFleet
 * and the fleet pages accept. Derived, never hand-enumerated. */
export const SUBFLEET_KEYS: ReadonlySet<string> = new Set(
  Object.values(AIRLINE_DEFS).flatMap((a) => a.subfleets.map((s) => s.key))
);

/** Literal list backing the SubfleetKey type (src/types.ts derives from it).
 * tests/vocabulary.test.ts pins it equal to the runtime-derived SUBFLEET_KEYS. */
export const SUBFLEET_KEY_LIST = [
  "mainline",
  "express",
  "horizon",
  "hawaiian_metal",
  "hawaiian_interisland",
] as const;

/** The scope's codes plus each one's operatingPartners, deduped — the airline
 * filter for per-flight assignment lookups only. */
export function withOperatingPartners(codes: readonly AirlineCode[]): readonly AirlineCode[] {
  return [...new Set(codes.flatMap((c) => [c, ...(AIRLINES[c]?.operatingPartners ?? [])]))];
}

/** The numbers another airline sells this airline's own flights under: with the
 * HA code retired, Hawaiian's are Alaska's AS800-999 and AS1000-1299. Null for
 * an airline that sells its own. No other number of the seller's belongs here. */
export function soldUnder(
  code: AirlineCode
): { seller: AirlineConfig; bands: readonly SubfleetDef[] } | null {
  const seller = Object.values(AIRLINES).find((a) => a.operatingPartners?.includes(code));
  const bands = seller?.subfleets.filter((sf) => sf.flownBy === code || sf.routeScoped) ?? [];
  return seller && bands.length > 0 ? { seller, bands } : null;
}

// ── Canonical type→Starlink program state ────────────────────────────────────
// One phase table per type-deterministic airline, keyed by the families that
// normalizeAircraftType (the single free-text matcher) produces. Keyspace
// adapters: free text resolves via normalizeAircraftType, IATA equipment
// codes via QATAR_EQUIPMENT. A program change is one edit here, never a
// per-module sweep.

/** "unconfirmed": a type nobody but a report speaks for, so it is neither a yes
 * nor a no, and no install is said to be under way. */
export type WifiPhase = "confirmed" | "rolling" | "unconfirmed" | "negative";

// QR program truth. 787-9 completion (QATAR_787_INSTALLS below): flip B787-9 to
// "confirmed" — both the FR24-name path (typeDeterministicWifi) and the
// IATA-code path (qatarEquipment) read this table. There is deliberately no
// bare B787 row: a type string without the sub-variant resolves to no phase
// (fails closed) rather than guessing between a complete and a rolling fleet.
const QATAR_PHASE_BY_FAMILY: Record<string, WifiPhase> = {
  B777: "confirmed", // rollout complete Q2 2025
  A350: "confirmed", // rollout complete Dec 2025
  "B787-8": "confirmed", // sub-fleet complete Aug 2026 (QR release 269475)
  "B787-9": "rolling", // not confirmed finished — per-flight equipment alone can't decide
  B777F: "negative", // Qatar Cargo — no passenger service
  B747F: "negative",
  A380: "negative", // no installation plan announced
  A330: "negative",
  A320: "negative",
  // The A321neo, its A321LR included: Qatar took its first (A7-AJH) on December
  // 16, 2026 and has said nothing we hold of its Wi-Fi (QATAR_A321_REPORT).
  A321: "unconfirmed",
  B737: "negative",
};

/** How strong the case is that a tail is outside its type's rule. */
export type HeldBackEvidence =
  /** Passengers on these aircraft report paid Wi-Fi, and Qatar's own count leaves them out. */
  | "passenger_reports"
  /** Qatar's own count leaves the group out; nothing names the tails. */
  | "count_only";

export interface HeldBackTail {
  /** The IATA equipment code Qatar publishes for this airframe's type. */
  equipment: string;
  /** What sets the group apart, as a noun phrase for copy. */
  group: string;
  evidence: HeldBackEvidence;
  /** Newest date a source supports the reason. */
  asOf: string;
  reason: string;
}

const EX_CATHAY: HeldBackTail = {
  equipment: "77W",
  group: "second-hand",
  evidence: "passenger_reports",
  asOf: "2026-07-15",
  reason:
    "Second-hand from Cathay Pacific. Qatar called 54 Boeing 777s the whole 777 programme (The Peninsula, 2025-07-10) while flying 64; passengers on the ex-Cathay aircraft report paid Wi-Fi and no Starlink (One Mile at a Time reader comments, 2026-01-07 to 2026-07-15).",
};
const EX_VIRGIN_AUSTRALIA: HeldBackTail = {
  equipment: "77W",
  group: "second-hand",
  evidence: "count_only",
  asOf: "2026-03-12",
  reason:
    "Second-hand from Virgin Australia, still in Virgin Australia's cabin (Australian Frequent Flyer, 2026-03-12). Outside Qatar's count of 54 fitted 777s; no passenger report found either way.",
};
// The lease is well sourced, and nothing says whether they are fitted. That
// they fly is no evidence either way: only the count keeps them out.
const OMAN_AIR_LEASE: HeldBackTail = {
  equipment: "788",
  group: "leased",
  evidence: "count_only",
  asOf: "2026-08-21",
  reason:
    "Leased from Oman Air, in Oman Air's cabin. Fitted or not is unsourced, and Qatar's count of 150 (its release of 2026-08-21) leaves no room for them. Both fly for Qatar: A7-BUA on 2026-12-19, A7-BUB on 2026-12-21 (adsb.lol flight tracks).",
};

// QR tails their type's phase does not settle. Qatar publishes no tail list,
// so each entry rests on the evidence its `reason` names; none shows a tail's
// wiring. A held-back tail is "not confirmed", never "negative": it leaves
// every count and every listing, and its type's flight answers become odds
// (qatarFittedShares). To restore one, delete its line — the next reconcile
// settles it by type again. One more 777 with Qatar's own customer code is
// outside Qatar's count of 54 and can't be named; it stays counted.
const QATAR_HELD_BACK_TAILS: Readonly<Record<string, HeldBackTail>> = {
  "A7-BOA": EX_CATHAY,
  "A7-BOB": EX_CATHAY,
  "A7-BOC": EX_CATHAY,
  "A7-BOD": EX_CATHAY,
  "A7-BOH": EX_CATHAY,
  "A7-BOI": EX_CATHAY,
  "A7-BOE": EX_VIRGIN_AUSTRALIA,
  "A7-BOF": EX_VIRGIN_AUSTRALIA,
  "A7-BOG": EX_VIRGIN_AUSTRALIA,
  "A7-BUA": OMAN_AIR_LEASE,
  "A7-BUB": OMAN_AIR_LEASE,
};

export function qatarHeldBackTail(tailNumber: string | null | undefined): HeldBackTail | null {
  return tailNumber ? (QATAR_HELD_BACK_TAILS[tailNumber.toUpperCase()] ?? null) : null;
}

export function qatarHeldBackTails(): ReadonlyArray<readonly [string, HeldBackTail]> {
  return Object.entries(QATAR_HELD_BACK_TAILS);
}

/** What Qatar's copy may say about each passenger type, read off the phase
 * table and the held-back list: the two things the by-type table is built from. */
export interface QatarProgrammeState {
  /** Finished types with no aircraft held back, as copy names them: "A350". */
  done: string[];
  /** Finished types with aircraft held back, and how many of each. */
  doneExcept: Array<{ name: string; held: number }>;
  /** Types begun and not confirmed finished. */
  installing: string[];
  /** Types with a report and no word from Qatar. */
  unconfirmed: string[];
  /** Passenger types outside the announced programme. */
  outside: string[];
  held: number;
  /** What sets the held-back aircraft apart: "second-hand or leased". */
  heldGroups: string;
}

export function qatarProgrammeState(
  phases: Readonly<Record<string, WifiPhase>> = QATAR_PHASE_BY_FAMILY,
  heldBack: ReadonlyArray<HeldBackTail> = Object.values(QATAR_HELD_BACK_TAILS)
): QatarProgrammeState {
  const name = (family: string) => family.replace(/^B(?=7)/, "");
  const familyOf = (h: HeldBackTail) => QATAR_EQUIPMENT[h.equipment]?.family;
  // A held-back tail of a type that isn't "done" changes no sentence.
  const counted = heldBack.filter((h) => phases[familyOf(h) ?? ""] === "confirmed");
  const heldByFamily = new Map<string, number>();
  for (const h of counted) {
    const family = familyOf(h) as string;
    heldByFamily.set(family, (heldByFamily.get(family) ?? 0) + 1);
  }
  const confirmed = Object.keys(phases).filter((f) => phases[f] === "confirmed");
  return {
    done: confirmed.filter((f) => !heldByFamily.has(f)).map(name),
    doneExcept: confirmed
      .filter((f) => heldByFamily.has(f))
      .map((f) => ({ name: name(f), held: heldByFamily.get(f) as number })),
    installing: Object.keys(phases)
      .filter((f) => phases[f] === "rolling")
      .map(name),
    unconfirmed: Object.keys(phases)
      .filter((f) => phases[f] === "unconfirmed")
      .map(name),
    // B777F and B747F are the freighters.
    outside: Object.keys(phases)
      .filter((f) => phases[f] === "negative" && !f.endsWith("F"))
      .map(name),
    held: counted.length,
    heldGroups: [...new Set(counted.map((h) => h.group))].join(" or "),
  };
}

// The 787-9, the one type still "rolling". Qatar's release of August 2026
// (Zawya's copy is stamped the 20th and our entry dates it the 21st, so the
// words name the month): "Qatar Airways remains on track to complete the
// Starlink rollout across its Boeing 787 fleet by the end of 2026", with the
// 787-8s already complete. Qatar's count of November 16, 2026 gives no figure
// by type. One Mile at a Time wrote on December 23, 2026 that all the 787s have
// it, 787-8s and 787-9s, and names no source, so it is said as its report and
// settles no answer. Every place that speaks of the installs says these three
// things and none says they are going on now, so the words are as true after
// 2026 ends as before, with no clock.
/** What is held of the 787-9's installs, said wherever a 787-9 is answered. */
export const QATAR_787_INSTALLS =
  "installs were on track to finish by the end of 2026, Qatar said in August 2026, and One Mile at a Time reported on December 23, 2026 that all of Qatar's 787s have Starlink, but we hold no word from Qatar that they are finished";
/** The same where there is room for a label only. */
export const QATAR_787_LABEL = "not confirmed finished";

/** What a by-type flight answer says of an airline's "rolling" types in place
 * of the shared "mid-installation", or null to keep it. Said of Qatar's 787-9
 * that word would claim an install nobody has told us is still going.
 * Hawaiian's 787s fly for Alaska, whose chart counts them, so they get that
 * count while we hold one. */
export function rollingLabelOverride(code: AirlineCode): string | null {
  if (code === "HA") return alaska787Label();
  return code === "QR" ? QATAR_787_INSTALLS : null;
}

/** What is held on Qatar's new A321neo, said wherever the type is named while
 * the phase table lists it "unconfirmed". The article names no source, so it is
 * printed as a report, with its date, and settles no answer. */
export const QATAR_A321_REPORT =
  "One Mile at a Time reported on December 23, 2026 that the first one has Starlink, and we hold no word on it from Qatar";

export const listedTypes = (names: readonly string[]) =>
  names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "");

/** Qatar's rollout in one line, for the hub, llms.txt, MCP and descriptions.
 * A type is called done only while none of its aircraft is held back. */
export function qatarPhaseNote(state: QatarProgrammeState = qatarProgrammeState()): string {
  const fleets = (names: string[]) => `${listedTypes(names)} fleet${names.length === 1 ? "" : "s"}`;
  const parts = [
    state.done.length > 0 ? `${fleets(state.done)} done` : null,
    state.doneExcept.length > 0
      ? `${fleets(state.doneExcept.map((t) => t.name))} done except ${state.held} ${state.heldGroups} aircraft that aren't confirmed`
      : null,
    state.installing.length > 0 ? `${listedTypes(state.installing)} ${QATAR_787_INSTALLS}` : null,
  ].filter((p) => p !== null);
  const unconfirmed =
    state.unconfirmed.length > 0
      ? ` The new A321neo (A321LR) isn't confirmed: ${QATAR_A321_REPORT}.`
      : "";
  return `${parts.join("; ")}.${unconfirmed} The ${state.outside.join(", ")} and freighters are not in the announced programme.`;
}

/** One line of a rollout at a glance: "Most", "777, 787-8". */
export interface PhaseBriefLine {
  label: string;
  types: string;
}

/** qatarPhaseNote at a glance, from the same state. A type is a plain yes only
 * while none of its aircraft is held back ("Yes: most 777s" was read as yes).
 * Qatar's own count takes in 787-9s, so that type isn't put with the A321neo,
 * which only a report speaks for ("Maybe, unconfirmed" was read as none known). */
export function qatarPhaseBrief(
  state: QatarProgrammeState = qatarProgrammeState()
): PhaseBriefLine[] {
  return [
    { label: "Yes", types: state.done.join(", ") },
    { label: "Most", types: state.doneExcept.map((t) => t.name).join(", ") },
    { label: "Some confirmed", types: state.installing.join(", ") },
    { label: "Maybe", types: state.unconfirmed.length > 0 ? "A321neo" : "" },
    { label: "No plan announced", types: state.outside.join(", ") },
  ].filter((line) => line.types !== "");
}

/** Aircraft of an airline's finished types that its type rule doesn't settle. */
export function heldBackCount(code: AirlineCode): number {
  return code === "QR" ? qatarProgrammeState().held : 0;
}

// Collapse normalizeAircraftType's granular families to QR program families:
// the program treats the whole 737 and A319/A320 lineups uniformly, and the
// A321 on its own, since every one Qatar now takes is a neo. The 787 is the
// opposite — QR's program splits it by sub-variant, which the shared family
// vocabulary (one B787 for UA/AS consumers) doesn't carry, so read it off the
// raw type string.
function qatarProgramFamily(family: string, raw = ""): string {
  if (family.startsWith("B737")) return "B737";
  if (family === "A319") return "A320";
  if (family === "B787") {
    if (/787-8/i.test(raw)) return "B787-8";
    if (/787-9/i.test(raw)) return "B787-9";
  }
  return family;
}

// Every IATA equipment code QR's API returns (qoreservices keyspace), mapped
// once to canonical family (phase-table key) + display name. Adding a QR
// equipment code is one row here. 351 is the A350-1000 (QR's A350-1041s fly
// under it), 359 the -900; 77F/77X/74Y/74F are Qatar Cargo freighters.
const QATAR_EQUIPMENT: Record<string, { family: string; name: string }> = {
  "77W": { family: "B777", name: "Boeing 777-300ER" },
  "77L": { family: "B777", name: "Boeing 777-200LR" },
  "77F": { family: "B777F", name: "Boeing 777 Freighter" },
  "77X": { family: "B777F", name: "Boeing 777 Freighter" },
  "74Y": { family: "B747F", name: "Boeing 747 Freighter" },
  "74F": { family: "B747F", name: "Boeing 747 Freighter" },
  "351": { family: "A350", name: "Airbus A350-1000" },
  "359": { family: "A350", name: "Airbus A350-900" },
  "35K": { family: "A350", name: "Airbus A350-1000" },
  "788": { family: "B787-8", name: "Boeing 787-8" },
  "789": { family: "B787-9", name: "Boeing 787-9" },
  "388": { family: "A380", name: "Airbus A380-800" },
  "332": { family: "A330", name: "Airbus A330-200" },
  "333": { family: "A330", name: "Airbus A330-300" },
  "320": { family: "A320", name: "Airbus A320" },
  // No stored Qatar row has carried an A321 code yet (to December 24, 2026), so
  // which one it will publish is not known: 32Q is IATA's for the neo, and the
  // plain 321 would be one too, since no older A321 flies for Qatar any more.
  "321": { family: "A321", name: "Airbus A321" },
  "21N": { family: "A321", name: "Airbus A321neo" },
  "32Q": { family: "A321", name: "Airbus A321neo" },
  "38M": { family: "B737", name: "Boeing 737 MAX 8" },
  "73H": { family: "B737", name: "Boeing 737-800" },
  "7M8": { family: "B737", name: "Boeing 737 MAX 8" },
};

export const QATAR_EQUIPMENT_CODES: readonly string[] = Object.keys(QATAR_EQUIPMENT);

export function qatarEquipment(
  code: string | null | undefined
): { family: string; name: string } | null {
  if (!code) return null;
  return QATAR_EQUIPMENT[code.toUpperCase()] ?? null;
}

// The roster names airframes the way FR24 does ("Boeing 777-3DZ(ER)"); Qatar's
// schedule names them by IATA code. Only passenger types the programme fits
// need a row: this joins a roster count to a scheduled code, nothing else.
const QATAR_ROSTER_EQUIPMENT: ReadonlyArray<readonly [RegExp, string]> = [
  [/777-3/i, "77W"],
  [/777-2/i, "77L"],
  [/787-8/i, "788"],
  [/787-9/i, "789"],
  [/A350-9/i, "359"],
  [/A350-10/i, "351"],
];

/** The equipment code Qatar's schedule uses for a roster type string. */
export function qatarEquipmentCodeOfType(aircraftType: string | null | undefined): string | null {
  const raw = aircraftType ?? "";
  return QATAR_ROSTER_EQUIPMENT.find(([re]) => re.test(raw))?.[1] ?? null;
}

export function qatarStarlinkPhase(family: string | null): WifiPhase | null {
  return family ? (QATAR_PHASE_BY_FAMILY[family] ?? null) : null;
}

/**
 * Family→phase table for type-deterministic airlines; null for carriers whose
 * program isn't a per-type table (UA per-tail, AS per-subfleet). When the
 * phases span confirmed AND negative/rolling, no single per-flight probability
 * is honest — prediction surfaces must render the split instead of a blend.
 */
export function wifiPhaseFamilies(code: AirlineCode): Record<string, WifiPhase> | null {
  if (code === "QR") return QATAR_PHASE_BY_FAMILY;
  if (code === "HA") return HAWAIIAN_PHASE_BY_FAMILY;
  return null;
}

/** Narrow a program phase to a settleable status. "rolling" (and unrecognized
 * input → null) stays null: mid-rollout is per-tail, not type-decidable, and
 * a format drift must never settle a tail. */
export function phaseToStatus(phase: WifiPhase | null): StarlinkStatus | null {
  return phase === "confirmed" || phase === "negative" ? phase : null;
}

/** Wifi-provider keyspace label for a settled status; null when unsettled. */
export function providerLabel(status: StarlinkStatus | null): "Starlink" | "None" | null {
  return status === "confirmed" ? "Starlink" : status === "negative" ? "None" : null;
}

// Catch-all is null so an FR24 type-string format drift produces no
// observation instead of mass-flipping confirmed tails on reconcile
// (unrecognized strings normalize to "other"/"unknown" — no phase).
//
// A held-back tail answers "unknown" whatever its type's phase says, so the
// exception outlives a phase flip (the 787-9 switch included). So does a tail
// of an unconfirmed type: null would leave the "negative" an A321neo was
// settled as before it had a phase of its own.
export function qatarTypeToStarlink(
  aircraftType: string,
  tailNumber?: string,
  /** The phase table to read; a test passes a flipped one to ask what a
   * programme change would settle. */
  phases: Readonly<Record<string, WifiPhase>> = QATAR_PHASE_BY_FAMILY
): StarlinkStatus | null {
  if (qatarHeldBackTail(tailNumber)) return "unknown";
  const family = qatarProgramFamily(normalizeAircraftType(aircraftType), aircraftType);
  const phase = phases[family] ?? null;
  return phase === "unconfirmed" ? "unknown" : phaseToStatus(phase);
}

// HA program truth: Airbus fleet complete (Sep 2024), 787s pending install,
// 717 interisland jets never in scope. HA operates only A321neos, so the
// whole A321 family is confirmed.
const HAWAIIAN_PHASE_BY_FAMILY: Record<string, WifiPhase> = {
  A330: "confirmed",
  A321: "confirmed",
  B787: "rolling",
  B717: "negative",
};

export function hawaiianStarlinkPhase(equipmentType: string | null | undefined): WifiPhase | null {
  if (!equipmentType) return null;
  return HAWAIIAN_PHASE_BY_FAMILY[normalizeAircraftType(equipmentType)] ?? null;
}

function hawaiianTypeToWifi(aircraftType: string): StarlinkStatus | null {
  return phaseToStatus(hawaiianStarlinkPhase(aircraftType));
}

// AS: regional E175s 100% equipped (Q1 2026 earnings call). Mainline 737/787
// is per-tail mid-rollout — null, settled per tail by stored evidence.
function alaskaTypeToWifi(aircraftType: string): StarlinkStatus | null {
  return normalizeAircraftType(aircraftType) === "E175" ? "confirmed" : null;
}

// What each verifier backend writes to starlink_verification_log.source.
// 'qatar-fltstatus' has no verification-log writer yet: QR evidence flows
// through qatar_schedule (schedule ingester) instead, so the 'qatar' tag is
// read-side only — it matches zero log rows until a QR verifier loop exists.
const VERIFIER_SOURCE_TAG: Record<
  NonNullable<AirlineConfig["verifierBackend"]>,
  VerificationSource
> = {
  united: "united",
  "alaska-json": "alaska",
  "qatar-fltstatus": "qatar",
};

/** The source tag this airline's verifier writes to starlink_verification_log.
 * Throws for airlines without a verifier backend — calling this at a write
 * site for such an airline is a programming error. */
export function verifierSourceTag(cfg: AirlineConfig): VerificationSource {
  if (!cfg.verifierBackend) {
    throw new Error(`${cfg.code} has no verifier backend — no verification source tag`);
  }
  return VERIFIER_SOURCE_TAG[cfg.verifierBackend];
}

/** Verification-log source tags whose evidence consensus may weigh — derived
 * from the enabled airlines' verifier backends. */
export const VERIFICATION_SOURCES: readonly VerificationSource[] = [
  ...new Set(
    enabledAirlines()
      .filter((a) => a.verifierBackend)
      .map((a) => verifierSourceTag(a))
  ),
].sort();

// What kind of evidence each backend's wifi field carries. united scrapes the
// actual wifi banner off united.com; alaska-json and qatar-fltstatus only see
// equipment type, so their wifi field is derived from the type rule.
const VERIFIER_EVIDENCE: Record<
  NonNullable<AirlineConfig["verifierBackend"]>,
  "observed_wifi" | "type_derived"
> = {
  united: "observed_wifi",
  "alaska-json": "type_derived",
  "qatar-fltstatus": "type_derived",
};

/** The site each verifier backend reads, as a reader would name it. Hawaiian's
 * check reads alaskaair.com, not the site its travellers are sent to. */
export const VERIFIER_SITE: Record<NonNullable<AirlineConfig["verifierBackend"]>, string> = {
  united: "united.com",
  "alaska-json": "alaskaair.com",
  "qatar-fltstatus": "qatarairways.com",
};

/** Whether this airline's own check reads Wi-Fi off the airline's site. Where
 * it doesn't, a listed tail can never become a checked one, so nothing may
 * say it is "not yet" verified. */
export function verifierReadsWifi(cfg: Pick<AirlineConfig, "verifierBackend">): boolean {
  return !!cfg.verifierBackend && VERIFIER_EVIDENCE[cfg.verifierBackend] === "observed_wifi";
}

/** Sources whose wifi field is an actually-observed signal — the only
 * evidence allowed to WRITE verified_wifi via consensus. Type-derived truth
 * flows through reconcileTypeDeterministicFleets instead, so a type inference
 * can never masquerade as a per-tail observation (the wrong-yes bug class). */
export const OBSERVED_WIFI_SOURCES: readonly VerificationSource[] = [
  ...new Set(
    enabledAirlines()
      .filter((a) => a.verifierBackend && VERIFIER_EVIDENCE[a.verifierBackend] === "observed_wifi")
      .map((a) => verifierSourceTag(a))
  ),
].sort();

/** Why a programme exclusion is out. Air France's types are retiring;
 * United's ERJ-145s keep flying and are reported to be left out of the
 * rollout. The label says "not in the programme", not "no Starlink planned":
 * the second would claim the airline ruled the type out, which it has not
 * said (same reasoning as PHASE_LABEL.negative in airlines-page.tsx). */
export type ProgrammeExclusionReason = "retiring" | "not_in_programme";

/** The one denominator rule: freighters and a programme's declared
 * exclusions are in the roster but never in a "how many of how many". */
export function isOutsideProgramme(code: AirlineCode, family: string): boolean {
  return (
    isFreighterFamily(family) ||
    Boolean(AIRLINES[code]?.programExclusions?.families.includes(family))
  );
}

export function programmeExclusionReason(code: string): ProgrammeExclusionReason {
  return AIRLINES[code]?.programExclusions?.reason ?? "retiring";
}

/** Short label for an excluded type: "Retiring" or "Not in the programme". */
export function programmeExclusionLabel(code: string): string {
  return programmeExclusionReason(code) === "not_in_programme"
    ? "Not in the programme"
    : "Retiring";
}

export interface ProgrammeExclusionCaveat {
  text: string;
  /** For a line under a count, where the whole-fleet statement is not quoted. */
  short: string;
  report?: { label: string; url: string };
}

/** United says "the whole fleet"; reports say the ERJ-145s are left out; our
 * count follows the reports. Any page that prints the airline's whole-fleet
 * line next to the exclusion (or to a count that applies it) prints this too,
 * so a reader never meets the two answers without the sentence between them.
 * Null for airlines with no reported exclusion: a retiring type contradicts
 * nothing the airline said. */
export function programmeExclusionCaveat(code: string): ProgrammeExclusionCaveat | null {
  const cfg = AIRLINES[code];
  const excl = cfg?.programExclusions;
  if (!cfg || excl?.reason !== "not_in_programme") return null;
  const types = excl.families.map((f) => `${f}s`).join(" and ");
  return {
    text: `${cfg.shortName}'s whole-fleet target does not name the ${types}. Reports say they are left out of the rollout, and we have found no ${cfg.shortName} statement on the type itself. Our count follows the reports and leaves them out.`,
    short: `Our ${cfg.shortName} count leaves out the ${types}, which reports say are not part of the rollout.`,
    ...(excl.report ? { report: excl.report } : {}),
  };
}

/** Meta key (per airline) holding the community source's own last-edit date
 * as full ISO. Answers cite it; freshness surfaces age it. */
export const COMMUNITY_SOURCE_UPDATED_META = "communitySourceUpdatedAt";

/**
 * Aging policy for a community guide nobody can refresh. A Starlink mark never
 * expires: a retrofit is not removed, so a tail listed ★ on the guide's date
 * still has it, and dropping or diluting that mark would only make the answer
 * worse. Everything on the other side — "legacy Wi-Fi", "no Wi-Fi", "not
 * started on this type" — describes a rollout in motion (about 15 installs a
 * month in 2026), so after this many days answers stop stating it as the
 * aircraft's status, say how old it is, and quote the airline's own fleet
 * target instead. Counts stay, labelled as floors.
 */
export const GUIDE_MARK_TTL_DAYS = 45;

export function guideAgeDays(guideUpdated: string, nowMs: number): number {
  return Math.floor((nowMs - Date.parse(guideUpdated)) / 86400_000);
}

/** False before the first guide and for an unparseable stamp: nothing to age. */
export function isGuideStale(guideUpdated: string | null, nowMs: number): boolean {
  if (!guideUpdated || Number.isNaN(Date.parse(guideUpdated))) return false;
  return guideAgeDays(guideUpdated, nowMs) > GUIDE_MARK_TTL_DAYS;
}

export interface ProgramType {
  key: string;
  label: string;
}

/** Programme type for a raw type string: the airline's own split first, then
 * the shared family, labelled by its bare name ("B787" reads "787"). */
export function programTypeOf(
  cfg: Pick<AirlineConfig, "programTypes">,
  aircraftType: string | null | undefined
): ProgramType {
  const raw = aircraftType ?? "";
  for (const [re, key, label] of cfg.programTypes ?? []) {
    if (re.test(raw)) return { key, label };
  }
  const family = normalizeAircraftType(raw);
  return { key: family, label: family.replace(/^B(?=\d)/, "") };
}

export function lastUpdatedOwner(code: string): LastUpdatedOwner {
  return AIRLINES[code]?.lastUpdatedOwner ?? "fleet-meta";
}

export function enabledAirlines(): AirlineConfig[] {
  return Object.values(AIRLINES).filter((a) => a.enabled);
}

export function publicAirlines(): AirlineConfig[] {
  return enabledAirlines().filter((a) => a.publicInHub);
}

/** Carriers the hub's cross-carrier lookup surfaces answer: every public
 * airline plus those flagged hubFlightLookup. */
export function hubLookupAirlines(): AirlineConfig[] {
  return enabledAirlines().filter((a) => a.publicInHub || Boolean(a.hubFlightLookup));
}

/** Airlines a `?scope=` on the MCP endpoint can pin: the one list behind the
 * server's check and the page that offers the scopes. An airline answered by
 * statement alone has no fleet for a scoped server's tools to read. */
export function mcpScopeAirlines(): AirlineConfig[] {
  return hubLookupAirlines().filter((a) => !a.statementRule);
}

/** The rule for "published on a hub content surface", as a predicate so it can
 * be tested against flag combinations no live airline happens to have today. */
export function isHubContent(
  a: Pick<AirlineConfig, "enabled" | "publicInHub" | "hubContentOnly">
): boolean {
  return a.enabled && (a.publicInHub || Boolean(a.hubContentOnly));
}

/** The hub's CONTENT population: everything on the homepage, plus airlines
 * flagged hubContentOnly. Every hub content surface (the /airlines roster,
 * /compare, the sitemap, llms.txt) must derive from this one function — the
 * bug it prevents is two surfaces disagreeing about who is published. */
export function hubContentAirlines(): AirlineConfig[] {
  return Object.values(AIRLINES).filter(isHubContent);
}

export function looksLikeValidTailNumber(tail: string): boolean {
  return Object.values(AIRLINES).some((a) => a.tailPattern.test(tail));
}

// The hub targets the cross-airline comparison intent ("which airlines have
// starlink") and funnels airline-specific queries to the dedicated tracker
// sites — its copy deliberately avoids "<airline> starlink tracker" phrasing
// so it never outranks its own tenants on their brand queries.
export const HUB_BRAND: PageBrand = {
  // H1 must stay comparison-intent — "Airline Starlink Tracker" competed with
  // unitedstarlinktracker.com for "united starlink tracker" (Hub ~4% CTR vs
  // United ~86% on the same impressions).
  title: "Which Airlines Have Starlink Wi-Fi?",
  heading: "Which airlines have Starlink Wi-Fi?",
  siteTitle: "Starlink Wi-Fi by Airline: Which Airlines Have Starlink?",
  description:
    "Starlink Wi-Fi by airline. United, Alaska, Hawaiian and Qatar are tracked here, and every other announced rollout has a dated source.",
  ogTitle: "Which Airlines Have Starlink Wi-Fi? Full List and Comparison",
  ogDescription:
    "How far each airline's Starlink Wi-Fi rollout has got, with a dated source for each.",
  keywords:
    "which airlines have starlink, starlink wifi airlines list, airlines with starlink wifi, airline starlink comparison, in-flight starlink wifi, free airplane wifi",
  accentColor: "#0ea5e9",
  accentColorDim: "#0284c7",
  analyticsDomain: "airlinestarlinktracker.com",
  socialImagePath: "/static/social-image-hub.webp",
};

const DEFAULT_ANALYTICS_SCRIPT = "https://analytics.martinamps.com/js/script.js";
const DEFAULT_ANALYTICS_EVENT_API = "https://analytics.martinamps.com/api/event";

const AIRLINE_SITE_FEATURES: SiteFeatures = {
  checkFlightPage: true,
  routePlannerPage: true,
  fleetPage: true,
  routesPage: true,
  mcpPage: false,
  chromeExtension: false,
  airlinesPages: false,
  comparePages: false,
  methodologyPage: false,
  timelinePage: false,
  intentPages: false,
  freePage: false,
  newlyEquippedPage: true,
  embedPage: true,
  installRatePage: true,
  liveTvPage: false,
  aircraftPages: false,
  airportPages: false,
  tailPages: false,
  flownAnswer: false,
  flownReports: false,
};

export const SITES: Record<string, SiteConfig> = {
  united: {
    key: "united",
    scope: "UA",
    live: true,
    hosts: ["unitedstarlinktracker.com", "www.unitedstarlinktracker.com"],
    canonicalHost: "unitedstarlinktracker.com",
    brand: AIRLINES.UA.brand,
    analytics: {
      scriptSrc: DEFAULT_ANALYTICS_SCRIPT,
      dataDomain: AIRLINES.UA.brand.analyticsDomain,
      eventApiUrl: DEFAULT_ANALYTICS_EVENT_API,
    },
    features: {
      ...AIRLINE_SITE_FEATURES,
      mcpPage: true,
      chromeExtension: true,
      methodologyPage: true,
      timelinePage: true,
      intentPages: true,
      freePage: true,
      liveTvPage: true,
      aircraftPages: true,
      airportPages: true,
      tailPages: true,
      flownAnswer: true,
      flownReports: true,
    },
  },
  airline: {
    key: "airline",
    scope: "ALL",
    live: true,
    hosts: ["airlinestarlinktracker.com", "www.airlinestarlinktracker.com"],
    canonicalHost: "airlinestarlinktracker.com",
    brand: HUB_BRAND,
    analytics: {
      scriptSrc: DEFAULT_ANALYTICS_SCRIPT,
      dataDomain: HUB_BRAND.analyticsDomain,
      eventApiUrl: DEFAULT_ANALYTICS_EVENT_API,
    },
    features: {
      checkFlightPage: false,
      routePlannerPage: false,
      fleetPage: true,
      routesPage: false,
      mcpPage: true,
      chromeExtension: false,
      airlinesPages: true,
      comparePages: true,
      methodologyPage: false,
      // Every airline's dated facts (components/hub-timeline-page.tsx).
      timelinePage: true,
      intentPages: false,
      // One page of every airline's stated terms (components/free-terms-page.tsx).
      freePage: true,
      newlyEquippedPage: true,
      embedPage: true,
      installRatePage: true,
      liveTvPage: false,
      aircraftPages: false,
      airportPages: false,
      tailPages: false,
      flownAnswer: false,
      flownReports: false,
    },
  },
  hawaiian: {
    key: "hawaiian",
    scope: "HA",
    live: false,
    hosts: ["hawaiianstarlinktracker.com", "www.hawaiianstarlinktracker.com"],
    canonicalHost: "hawaiianstarlinktracker.com",
    brand: AIRLINES.HA.brand,
    analytics: {
      scriptSrc: DEFAULT_ANALYTICS_SCRIPT,
      dataDomain: AIRLINES.HA.brand.analyticsDomain,
      eventApiUrl: DEFAULT_ANALYTICS_EVENT_API,
    },
    features: AIRLINE_SITE_FEATURES,
  },
  alaska: {
    key: "alaska",
    scope: "AS",
    live: true,
    hosts: ["alaskastarlinktracker.com", "www.alaskastarlinktracker.com"],
    canonicalHost: "alaskastarlinktracker.com",
    brand: AIRLINES.AS.brand,
    analytics: {
      scriptSrc: DEFAULT_ANALYTICS_SCRIPT,
      dataDomain: AIRLINES.AS.brand.analyticsDomain,
      eventApiUrl: DEFAULT_ANALYTICS_EVENT_API,
    },
    features: {
      ...AIRLINE_SITE_FEATURES,
      methodologyPage: true,
      // Alaska's own chart, reading by reading (components/chart-timeline-page.tsx).
      timelinePage: true,
      aircraftPages: true,
      // One page per plane on Alaska's roster; what each may say follows
      // what Alaska's site shows (api/tail-page.ts, verifierReadsWifi).
      tailPages: true,
      intentPages: true,
      freePage: true,
      flownAnswer: true,
      flownReports: true,
      // Departures on the planes we name; the page says which types the
      // chart counts that we can't (api/airport-board.ts, unnamed).
      airportPages: true,
    },
  },
  qatar: {
    key: "qatar",
    scope: "QR",
    live: false,
    hosts: ["qatarstarlinktracker.com", "www.qatarstarlinktracker.com"],
    canonicalHost: "qatarstarlinktracker.com",
    brand: AIRLINES.QR.brand,
    analytics: {
      scriptSrc: DEFAULT_ANALYTICS_SCRIPT,
      dataDomain: AIRLINES.QR.brand.analyticsDomain,
      eventApiUrl: DEFAULT_ANALYTICS_EVENT_API,
    },
    // Route planner reads flight_routes/departure_log and the routes page reads
    // upcoming_flights joined to starlink_planes — all empty for QR (schedule
    // lives in qatar_schedule). Hide both rather than ship a permanently-empty UX.
    // newly-equipped is off for the same reason: QR statuses are type-settled in
    // bulk (DateFound null), so the install log would be permanently empty.
    features: {
      ...AIRLINE_SITE_FEATURES,
      routePlannerPage: false,
      routesPage: false,
      newlyEquippedPage: false,
      installRatePage: false,
    },
  },
};

/** Every host a live site of ours answers on, www aliases included. A site
 * that is built but not live (Hawaiian and Qatar today) is left out: a
 * redirect toward it keeps no-referrer and a referrer from it is not ours,
 * until its `live` flag flips and it joins with no other change. */
export const LIVE_SITE_HOSTS: ReadonlySet<string> = new Set(
  Object.values(SITES)
    .filter((site) => site.live)
    .flatMap((site) => site.hosts.map((host) => host.toLowerCase()))
);

function allSites(): SiteConfig[] {
  return Object.values(SITES);
}

function siteForScope(scope: AirlineCode | "ALL", liveOnly = false): SiteConfig | null {
  if (liveOnly) {
    return allSites().find((site) => site.scope === scope && site.live) ?? null;
  }
  return allSites().find((site) => site.scope === scope) ?? null;
}

/** The accent to use for anything read against the dark page (text, links,
 * button outlines, bars) — the brand color when it already contrasts. */
export function uiAccent(brand: PageBrand): string {
  return brand.accentText ?? brand.accentColor;
}

/** Produce the template-variable map that index.html `{{...}}` placeholders expect. */
export function brandMetadata(brand: PageBrand) {
  return {
    siteTitle: brand.siteTitle,
    siteDescription: brand.description,
    ogTitle: brand.ogTitle,
    ogDescription: brand.ogDescription,
    // Stable alt text; social platforms cache OG metadata, so keep counts out.
    ogImageAlt: brand.title,
    keywords: brand.keywords,
    siteName: brand.title,
    accentColor: brand.accentColor,
    accentColorDim: brand.accentColorDim,
    uiAccentColor: uiAccent(brand),
    // socialImagePath is intentionally absent: resolveSocialImage (app.ts) is
    // the single resolver, with the missing-asset fallback.
  };
}

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "0.0.0.0"];

export type Tenant = AirlineConfig | "ALL";

export function siteTenant(site: SiteConfig): Tenant {
  return site.scope === "ALL" ? "ALL" : AIRLINES[site.scope];
}

/** The single airline a site is bound to. Throws on the hub — airline-scoped
 * pages must never render under a site with no airline binding. */
export function siteAirline(site: SiteConfig): AirlineConfig {
  const tenant = siteTenant(site);
  if (tenant === "ALL") {
    throw new Error(`site "${site.key}" has no airline binding — this page is airline-scoped`);
  }
  return tenant;
}

// Hosts that resolve here but aren't tenants yet — 301 until the airline has
// data. An origin-only target preserves the requested path + query; a target
// with a path sends every request to that page (the parked domain IS the
// query, e.g. deltastarlinktracker.com → the Delta explainer). Promote to a
// tenant config and remove the entry when ready.
export const HOST_REDIRECTS: Record<string, string> = {
  "deltastarlinktracker.com": "https://airlinestarlinktracker.com/airlines/delta",
};

/**
 * A site's home market, as the countries of its airline's aircraft register:
 * United, Alaska and Hawaiian are US; Qatar QA. The hub speaks for every
 * enabled airline, so its home is the union of theirs.
 */
export function homeMarketCountries(scope: AirlineCode | "ALL"): ReadonlySet<string> {
  const airlines = scope === "ALL" ? enabledAirlines() : AIRLINES[scope] ? [AIRLINES[scope]] : [];
  return new Set(airlines.flatMap((a) => a.registerCountries));
}

export function resolveSite(host: string | null): SiteConfig | null {
  if (!host) return null;
  const h = host.split(":")[0].toLowerCase();

  for (const site of allSites()) {
    if (site.hosts.includes(h)) return site;
  }

  if (LOCAL_HOSTS.includes(h)) {
    const devSite = process.env.DEV_SITE;
    if (devSite && SITES[devSite]) return SITES[devSite];

    const dev = process.env.DEV_TENANT;
    if (dev === "ALL") return siteForScope("ALL", true) ?? SITES.airline;

    if (dev && AIRLINES[dev]) {
      return siteForScope(dev, true) ?? siteForScope(dev) ?? SITES.united;
    }

    return SITES.united;
  }

  return null;
}

export function siteForAirline(code: AirlineCode, liveOnly = false): SiteConfig | null {
  return siteForScope(code, liveOnly);
}

/** Canonical hub airline-page slug (/airlines/{slug}) — brand short name,
 * lowercased and hyphenated, so URLs read as names ("air-france"), not codes. */
export function airlineSlug(cfg: AirlineConfig): string {
  return cfg.shortName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
}

/** Live airline-scoped sites, registry order — the cross-site footer's source. */
export function liveAirlineSites(): Array<{ site: SiteConfig; airline: AirlineConfig }> {
  return allSites()
    .filter((s) => s.live && s.scope !== "ALL")
    .map((s) => ({ site: s, airline: AIRLINES[s.scope] }));
}

export function airlineHomeUrl(
  code: AirlineCode,
  query?: Record<string, string | number | undefined>
): string {
  const liveSite = siteForAirline(code, true);
  const targetHost = liveSite?.canonicalHost ?? SITES.airline.canonicalHost;
  const url = new URL(`https://${targetHost}/`);

  if (!liveSite) {
    url.searchParams.set("filter", code);
  }

  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  return url.toString();
}

export function analyticsOrigins() {
  const scriptOrigins = new Set<string>();
  const connectOrigins = new Set<string>();

  for (const site of allSites()) {
    if (!site.analytics) continue;
    scriptOrigins.add(new URL(site.analytics.scriptSrc).origin);
    if (site.analytics.eventApiUrl) {
      connectOrigins.add(new URL(site.analytics.eventApiUrl).origin);
    }
  }

  return {
    scriptOrigins: [...scriptOrigins].sort(),
    connectOrigins: [...connectOrigins].sort(),
  };
}
