/**
 * Who each airline's Starlink Wi-Fi is free for, as the airline stated it.
 *
 * A row holds no claim of its own. Every cell restates a fact in
 * rollout-facts.ts, named here by its source URL, and the row takes its
 * source label and date from that fact, so the terms and their receipt cannot
 * drift apart. A row whose URL is not a held fact fails the build of the page
 * (tests/free-terms.test.ts), and so does a fact that never mentions a price.
 *
 * Left off on purpose: an airline with no held statement on price (Virgin
 * Atlantic, flydubai, Singapore, the Indigo Partners airlines), one whose
 * announcement did not say (easyJet), one whose free Wi-Fi is not Starlink
 * (American today, Delta, ANA, LATAM), and trials (Air New Zealand).
 */

import {
  AIRLINE_FACTS,
  type AirlineFactsEntry,
  type RolloutFact,
  factStamp,
} from "./rollout-facts";

/** What a traveller has to have, at its coarsest: nothing, an account with
 * the airline, or a status, cabin or subscription most passengers lack.
 * "unsettled" is for held sources that leave it open, so the page's counts
 * never file such an airline under an answer nobody gave. */
export type FreeTermsAccess = "everyone" | "account" | "some" | "unsettled";

interface FreeTermsDef {
  /** /airlines/{slug}, and the entry the facts come from. */
  slug: string;
  /** Where the held terms cover less than the entry's name ("British Airways"
   * out of the IAG entry). */
  name?: string;
  access: FreeTermsAccess;
  freeFor: string;
  /** What you need to join or sign in to; null when the source names nothing. */
  need: string | null;
  /** A time limit, a place it doesn't work, or what everyone else pays. */
  limit?: string;
  /** Source URLs of the held facts the cells restate, the main one first. */
  facts: readonly string[];
  /** Announced terms for a service not flying yet: when it is due to start. */
  starts?: string;
}

const DEFS: readonly FreeTermsDef[] = [
  {
    slug: "united",
    access: "account",
    freeFor: "MileagePlus members, in every class of service",
    need: "A MileagePlus account",
    facts: [
      "https://www.prnewswire.com/news-releases/united-teams-up-with-dish-to-broadcast-professional-and-college-football-games-live-on-starlink-enabled-seatback-screens-302882330.html",
    ],
  },
  {
    slug: "alaska",
    access: "account",
    freeFor: "Atmos Rewards members, sponsored by T-Mobile",
    need: "An Atmos Rewards account, which has no fee to join",
    facts: [
      "https://airlinegeeks.com/2026/06/25/alaska-hawaiian-expand-starlink-wifi-to-around-150-aircraft/",
    ],
  },
  {
    slug: "hawaiian",
    access: "unsettled",
    freeFor: "Passengers on Hawaiian flights with Starlink",
    // The two held sources call it free and name no membership for Hawaiian;
    // the later one says a sign-up portal for Atmos Rewards was coming.
    need: "Neither source names one for Hawaiian. The later one says Alaska and Hawaiian were to introduce a portal for joining Atmos Rewards",
    facts: [
      "https://airlinegeeks.com/2026/06/25/alaska-hawaiian-expand-starlink-wifi-to-around-150-aircraft/",
      "https://news.alaskaair.com/releases/hawaiian-airlines-now-offering-fast-and-free-starlink-wi-fi-across-entire-airbus-fleet/",
    ],
  },
  {
    slug: "qatar",
    access: "account",
    freeFor: "Privilege Club members, for the whole journey",
    need: "Signing in to Privilege Club, or enrolling",
    limit: "Gate-to-gate access can be unavailable at some airports, for local regulatory reasons",
    facts: [
      "https://traveltomorrow.com/qatar-airways-reaches-150-starlink-equipped-planes-with-worlds-first-boeing-787-9/",
    ],
  },
  {
    slug: "emirates",
    access: "everyone",
    freeFor: "Every passenger, in all cabins",
    need: "Nothing: no payment and no Skywards login",
    facts: [
      "https://www.emirates.com/media-centre/gaining-speed-at-40000-feet-emirates-set-to-operate-the-worlds-largest-starlink-enabled-international-wide-body-fleet-bringing-ultra-fast-connectivity-on-232-boeing-777-and-a380-aircraft/",
      "https://gulfnews.com/business/aviation/emirates-named-worlds-best-airline-for-2027-by-time-1.500753417",
    ],
  },
  {
    slug: "lufthansa",
    name: "Lufthansa, Austrian and Brussels Airlines",
    access: "account",
    freeFor: "Miles & More members and Travel ID users",
    need: "A Miles & More or Travel ID account",
    limit:
      "A board letter reported on November 20, 2026 says Lufthansa wants to earn revenue from Wi-Fi access, without saying how",
    facts: [
      "https://newsroom.lufthansagroup.com/en/lufthansa-takes-off-with-starlink-high-speed-internet-for-the-first-time/",
      "https://press.brusselsairlines.com/free-starlink-high-speed-wi-fi-takes-off-with-brussels-airlines",
      "https://www.pax-intl.com/ife-connectivity/connectivity-and-satellites/2026/09/08/austrian-airlines-brings-starlink-high-speed-internet-onboard/",
      "https://www.airliners.de/lufthansa-starlink-einbau-flugzeuge-monat-beschleunigen/91635",
    ],
  },
  {
    slug: "iag",
    name: "British Airways",
    access: "everyone",
    freeFor: "All customers, in every cabin",
    need: null,
    facts: [
      "https://mediacentre.britishairways.com/news/19032026/british-airways-first-starlink-flight-takes-off-making-the-airline-the-first-in-the-uk-to-launch-the-fastest-wi-fi-in-the-sky",
    ],
  },
  {
    slug: "aer-lingus",
    access: "everyone",
    freeFor: "Passengers in all cabins",
    need: null,
    facts: [
      "https://mediacentre.aerlingus.com/news/work-stream-or-game-aer-lingus-takes-off-with-starlink-the-fastest-wi-fi-in-the-sky/29032026",
      "https://mediacentre.aerlingus.com/pressrelease/details/108/26607",
    ],
  },
  {
    slug: "iberia",
    access: "everyone",
    freeFor: "All passengers, whatever the cabin or fare type",
    need: null,
    facts: [
      "https://www.aviacionline.com/english/commercial-aviation/europe/spain/all-of-iberia-s-a321xlrs-now-have-starlink-on-board_a6af5a5d74aa3de49099284b9",
    ],
  },
  {
    slug: "air-france",
    access: "account",
    freeFor: "Passengers in all travel cabins",
    need: "A Flying Blue account, which can be created on board, free",
    facts: ["https://www.webwire.com/ViewPressRel.asp?aId=327474"],
  },
  {
    slug: "sas",
    access: "account",
    freeFor: "EuroBonus members, gate to gate",
    need: "A EuroBonus account",
    facts: [
      "https://www.sasgroup.net/newsroom/press-releases/2026/sas-goes-live-with-starlink-high-speed-wifi/",
    ],
  },
  {
    slug: "westjet",
    access: "account",
    freeFor: "WestJet Rewards members",
    need: "A WestJet Rewards account",
    limit:
      "Only on aircraft with WestJet Wi-Fi presented by TELUS; WestJet's pages list Wi-Fi for a fee on its other layouts",
    facts: [
      "https://westjet.mediaroom.com/2025-10-09-SKY-HIGH-STREAMING-ALERT-WestJet-equips-its-100th-aircraft-with-WestJet-Wi-Fi,-presented-by-TELUS,-free-for-WestJet-Rewards-members",
      "https://www.westjet.com/en-ca/aircraft",
    ],
  },
  {
    slug: "copa",
    access: "some",
    freeFor:
      "ConnectMiles PreferMember Gold, Platinum and Presidential members, Business Class passengers, and Starlink Residential or Roam subscribers",
    need: "That status, cabin or subscription",
    limit: "All other passengers buy access through Starlink's onboard portal",
    facts: [
      "https://www.futuretravelexperience.com/2026/07/copa-airlines-becomes-first-in-latin-america-to-offer-starlink-inflight-connectivity/",
    ],
  },
  {
    slug: "airbaltic",
    access: "everyone",
    freeFor: "Passengers, from boarding through the flight",
    need: null,
    facts: ["https://www.airbaltic.com/en/extra-services/fast-and-free-internet-on-board"],
  },
  {
    slug: "southwest",
    access: "account",
    freeFor: "Rapid Rewards members, under Southwest's T-Mobile partnership",
    need: "A Rapid Rewards account",
    limit: "$8 per device per flight otherwise",
    facts: ["https://simpleflying.com/southwest-first-starlink-wifi-flight-300-jets-2026/"],
  },
  {
    slug: "korean-air",
    access: "everyone",
    freeFor: "Passengers on Starlink aircraft; Asiana's is stated for all cabin classes",
    need: null,
    facts: [
      "https://onemileatatime.com/news/korean-air-free-starlink-wi-fi/",
      "https://teslanorth.com/2026/09/15/asiana-airlines-starlink-free-wifi-onboard/",
    ],
  },
  {
    slug: "gulf-air",
    access: "everyone",
    freeFor: "Passengers in all cabin classes",
    need: null,
    facts: [
      "https://centreforaviation.com/news/gulf-air-launches-first-aircraft-equipped-with-starlink-1359284",
    ],
  },
  {
    slug: "zipair",
    access: "everyone",
    freeFor: "Passengers in all cabin classes",
    need: null,
    facts: [
      "https://centreforaviation.com/news/zipair-ceo-we-completed-installation-of-starlink-inflight-connectivity-on-entire-fleet-1367868",
    ],
  },
  {
    slug: "jsx",
    access: "everyone",
    freeFor: "Passengers on all flights",
    need: null,
    facts: [
      "https://privatejetcardcomparisons.com/2023/05/08/by-the-seat-private-jet-jsx-completes-starlink-wifi-installation/",
    ],
  },
  {
    slug: "klm",
    access: "account",
    freeFor: "Flying Blue members, in all cabin classes",
    need: "A Flying Blue account",
    starts: "On intercontinental flights from mid-2027",
    facts: ["https://news.klm.com/free-high-speed-wi-fi-on-klm-intercontinental-flights/"],
  },
  {
    slug: "royal-air-maroc",
    access: "account",
    freeFor: "Safar Flyer members",
    need: "A Safar Flyer account",
    starts: "From early 2027",
    facts: [
      "https://www.moroccoworldnews.com/2026/10/341102/royal-air-maroc-to-equip-41-aircraft-with-starlink-wi-fi-starting-in-2027/",
    ],
  },
];

export interface FreeTermsSource {
  label: string;
  url: string;
  mirror?: string;
  /** "as of" for a claim its source dates, "checked" for an undated page. */
  stamp: "as of" | "checked";
  date: string;
}

export interface FreeTermsRow {
  slug: string;
  name: string;
  access: FreeTermsAccess;
  freeFor: string;
  need: string | null;
  limit: string | null;
  starts: string | null;
  /** Newest first. */
  sources: FreeTermsSource[];
}

/** The held fact behind one URL: the airline's own entry first, since one
 * report can sit under two airlines with a sentence for each. */
export function heldFact(entry: AirlineFactsEntry, url: string): RolloutFact | null {
  const own = entry.facts.find((f) => f.source.url === url);
  if (own) return own;
  for (const other of AIRLINE_FACTS) {
    const fact = other.facts.find((f) => f.source.url === url);
    if (fact) return fact;
  }
  return null;
}

function resolve(def: FreeTermsDef): FreeTermsRow | null {
  const entry = AIRLINE_FACTS.find((e) => e.slug === def.slug);
  if (!entry) return null;
  const sources: FreeTermsSource[] = [];
  for (const url of def.facts) {
    const fact = heldFact(entry, url);
    // A row is only as good as its receipts: one missing and the row goes.
    if (!fact) return null;
    const stamp = factStamp(fact);
    sources.push({
      label: fact.source.label,
      url: fact.source.url,
      ...(fact.source.mirror ? { mirror: fact.source.mirror } : {}),
      stamp: stamp.label,
      date: stamp.date,
    });
  }
  sources.sort((a, b) => b.date.localeCompare(a.date));
  return {
    slug: def.slug,
    name: def.name ?? entry.name,
    access: def.access,
    freeFor: def.freeFor,
    need: def.need,
    limit: def.limit ?? null,
    starts: def.starts ?? null,
    sources,
  };
}

/** The slugs and fact URLs as written, for the test that holds each to a fact. */
export const FREE_TERMS_DEFS: ReadonlyArray<Pick<FreeTermsDef, "slug" | "facts">> = DEFS;

const ROWS: readonly FreeTermsRow[] = DEFS.map(resolve).filter(
  (r): r is FreeTermsRow => r !== null
);

/** Airlines flying Starlink today, in the order written (roughly by how far
 * along each programme is, as in rollout-facts). */
export const freeTermsFlying = (): FreeTermsRow[] => ROWS.filter((r) => !r.starts);

/** Announced terms for a service that has not started. */
export const freeTermsAnnounced = (): FreeTermsRow[] => ROWS.filter((r) => r.starts);

/** The newest date a source itself carries, for the page's lastmod. A page
 * we merely re-read ("checked") is no content change, as in rollout-facts. */
export function freeTermsLatest(): string | undefined {
  return ROWS.flatMap((r) => r.sources)
    .filter((s) => s.stamp === "as of")
    .map((s) => s.date)
    .sort()
    .pop();
}
