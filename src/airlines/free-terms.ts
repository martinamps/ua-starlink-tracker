/**
 * Who each airline's Starlink Wi-Fi is free for, as the airline stated it.
 *
 * A row holds no claim of its own. Every cell restates a fact in
 * rollout-facts.ts, named here by its source URL, and the row takes its
 * source label and date from that fact, so the terms and their receipt cannot
 * drift apart. A row whose URL is not a held fact fails the build of the page
 * (tests/free-terms.test.ts), and so does a fact that never mentions a price.
 * "No account needed" is said only where a held fact says it in words; a
 * source that calls the service free and stops there is shown as silent.
 *
 * Left off on purpose: an airline with no held statement on price (Virgin
 * Atlantic, Singapore, the Indigo Partners airlines), one whose only word on
 * price is an aside in a release about something else (flydubai), one whose
 * announcement did not say (easyJet), one whose free Wi-Fi is not Starlink
 * (American today, Delta, LATAM).
 */

import {
  AIRLINE_FACTS,
  type AirlineFactsEntry,
  type RolloutFact,
  factStamp,
} from "./rollout-facts";

/** What a traveller has to have, at its coarsest, and only as far as the held
 * source says it in words:
 * - "no-login": the source says no login or account is needed. "Free for all
 *   customers" or "in all cabins" is not that: it says who, not how.
 * - "no-signup": the source says there is no sign-up, and names a portal step
 *   that takes details from the boarding pass. Not "no-login": its words are
 *   about joining, and the portal still asks who you are.
 * - "account": an account with the airline or its loyalty programme.
 * - "sign-in": a sign-in step that takes an email address or a member number,
 *   so no membership is required.
 * - "some": a status, cabin or subscription most passengers lack.
 * - "unstated": the source calls it free and is silent on any account.
 * - "unsettled": the held sources leave it open.
 * Silence is never filed under an answer nobody gave. */
export type FreeTermsAccess =
  | "no-login"
  | "no-signup"
  | "account"
  | "sign-in"
  | "some"
  | "unstated"
  | "unsettled";

interface FreeTermsDef {
  /** /airlines/{slug}, and the entry the facts come from. */
  slug: string;
  /** Where the held terms cover less than the entry's name ("British Airways"
   * out of the IAG entry). */
  name?: string;
  access: FreeTermsAccess;
  freeFor: string;
  /** What you need to join or sign in to, or the source's own words that you
   * need nothing; null when the source is silent ("unstated" rows only). */
  need: string | null;
  /** A time limit, a place it doesn't work, or what everyone else pays. */
  limit?: string;
  /** Where `limit` narrows the free claim itself, the same limit in short
   * plain words for the airline page's free line (no ending full stop). */
  lineLimit?: string;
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
    freeFor: "Atmos Rewards members on Starlink-equipped Alaska aircraft, thanks to T-Mobile",
    need: "An Atmos Rewards account, which is free to join: needed on select flights from June 2026 and on all flights by mid-July 2026, Alaska said. Guests under 18 are connected after entering their reservation details",
    facts: [
      "https://news.alaskaair.com/guest-experience/atmos-rewards-members-unlock-free-inflight-wi-fi-on-alaska-hawaiian-airlines-thanks-to-t-mobile/",
    ],
  },
  {
    slug: "hawaiian",
    access: "account",
    freeFor: "Atmos Rewards members on Starlink-equipped Hawaiian aircraft, thanks to T-Mobile",
    need: "An Atmos Rewards account, which is free to join: needed on select flights from June 2026 and on all flights by mid-July 2026, Alaska said. Guests under 18 are connected after entering their reservation details",
    limit: "Hawaiian's neighbor island flights have no Wi-Fi",
    facts: [
      "https://news.alaskaair.com/guest-experience/atmos-rewards-members-unlock-free-inflight-wi-fi-on-alaska-hawaiian-airlines-thanks-to-t-mobile/",
    ],
  },
  {
    slug: "qatar",
    access: "account",
    freeFor: "Privilege Club members, for the whole journey",
    need: "Signing in to Privilege Club, or enrolling",
    limit: "Gate-to-gate access can be unavailable at some airports, for local regulatory reasons",
    lineLimit: "Gate-to-gate access can be unavailable at some airports",
    facts: [
      "https://traveltomorrow.com/qatar-airways-reaches-150-starlink-equipped-planes-with-worlds-first-boeing-787-9/",
    ],
  },
  {
    slug: "emirates",
    access: "no-login",
    freeFor: "every passenger, in all cabins",
    need: "Nothing: no payment and no Skywards login",
    facts: [
      "https://www.emirates.com/media-centre/gaining-speed-at-40000-feet-emirates-set-to-operate-the-worlds-largest-starlink-enabled-international-wide-body-fleet-bringing-ultra-fast-connectivity-on-232-boeing-777-and-a380-aircraft/",
      "https://emirates.africa-newsroom.com/press/emirates-crowned-worlds-best-for-inflight-entertainment-and-groundbreaking-connectivity-innovation?lang=en",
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
    access: "unstated",
    freeFor: "all customers, in every cabin",
    need: null,
    facts: [
      "https://mediacentre.britishairways.com/news/19032026/british-airways-first-starlink-flight-takes-off-making-the-airline-the-first-in-the-uk-to-launch-the-fastest-wi-fi-in-the-sky",
    ],
  },
  {
    slug: "aer-lingus",
    access: "unstated",
    freeFor: "passengers in all cabins",
    need: null,
    facts: [
      "https://mediacentre.aerlingus.com/news/work-stream-or-game-aer-lingus-takes-off-with-starlink-the-fastest-wi-fi-in-the-sky/29032026",
      "https://mediacentre.aerlingus.com/pressrelease/details/108/26607",
    ],
  },
  {
    slug: "iberia",
    access: "sign-in",
    freeFor: "all passengers, whatever the cabin or fare type",
    need: "To log in on the Iberia network with your email address or frequent flyer number",
    facts: [
      "https://www.aviacionline.com/english/commercial-aviation/europe/spain/all-of-iberia-s-a321xlrs-now-have-starlink-on-board_a6af5a5d74aa3de49099284b9",
    ],
  },
  {
    slug: "air-france",
    access: "account",
    freeFor: "passengers in all travel cabins",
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
    slug: "virgin-australia",
    name: "Virgin Australia (VA1 to VA29, operated by Qatar Airways)",
    access: "unstated",
    freeFor: "all passengers on its Doha flights, through the entire journey",
    need: null,
    limit:
      "Only these Qatar Airways-operated flights; Virgin Australia says Starlink is available on the Boeing 777 now and other select aircraft",
    lineLimit: "Only on its Qatar Airways-operated Doha flights",
    facts: [
      "https://www.virginaustralia.com/au/en/newsroom/2025/6/virgin-australia-takes-off-to-doha/",
      "https://www.virginaustralia.com/au/en/travel-info/flying-with-us/qatar-wetlease/",
    ],
  },
  {
    slug: "airbaltic",
    access: "unstated",
    freeFor: "passengers, from boarding through the flight",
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
  // One entry, two airlines, a row each: Korean Air's release speaks for its
  // own portal alone, and the report held for Asiana is not the airline's word.
  {
    slug: "korean-air",
    name: "Korean Air",
    access: "no-signup",
    freeFor: "passengers in every cabin class on Starlink aircraft",
    need: "No sign-up. The Korean Air Wi-Fi portal asks for the passenger name and seat number on your boarding pass and shows an advert",
    facts: [
      "https://news.koreanair.com/%eb%8c%80%ed%95%9c%ed%95%ad%ea%b3%b5-9%ec%9b%94-15%ec%9d%bc%eb%b6%80%ed%84%b0-%ec%8a%a4%ed%83%80%eb%a7%81%ed%81%ac-%ea%b8%b0%eb%b0%98-%ea%b8%b0%eb%82%b4-%ec%99%80%ec%9d%b4%ed%8c%8c%ec%9d%b4-%ec%84%9c/",
    ],
  },
  {
    slug: "korean-air",
    name: "Asiana Airlines",
    access: "unsettled",
    freeFor: "passengers in all cabin classes",
    need: "Not stated by Asiana in the report cited here. Its writer tells travellers to expect the usual onboard portal flow rather than a separate membership signup",
    facts: ["https://teslanorth.com/2026/09/15/asiana-airlines-starlink-free-wifi-onboard/"],
  },
  {
    slug: "gulf-air",
    access: "unstated",
    freeFor: "passengers in all cabin classes",
    need: null,
    facts: [
      "https://centreforaviation.com/news/gulf-air-launches-first-aircraft-equipped-with-starlink-1359284",
    ],
  },
  {
    slug: "zipair",
    access: "unstated",
    freeFor: "passengers in all cabin classes",
    need: null,
    limit:
      "Not on every aircraft: ZIPAIR said on November 5, 2026 that it expected no in-flight internet on a newer Boeing 787, JA852J, until a delayed Starlink certification was granted",
    facts: [
      "https://centreforaviation.com/news/zipair-ceo-we-completed-installation-of-starlink-inflight-connectivity-on-entire-fleet-1367868",
      "https://www.aviationwire.jp/archives/356319",
    ],
  },
  {
    slug: "jsx",
    access: "no-login",
    freeFor: "passengers on all flights",
    need: "Nothing: no login, by its 2022 announcement. On its ATR 42-600s, its 2026 release says, customers pick the network name and enter no card details",
    facts: [
      "https://privatejetcardcomparisons.com/2023/05/08/by-the-seat-private-jet-jsx-completes-starlink-wifi-installation/",
      "https://spacenews.com/hop-on-jet-service-jsx-becomes-the-first-air-carrier-to-adopt-revolutionary-starlink-high-speed-internet-service/",
      "https://50skyshades.com/news/airlines/jsx-becomes-first-to-offer-free-instant-access-starlink-wi-fi-across-its-atr-42-600-fleet",
    ],
  },
  {
    slug: "air-new-zealand",
    access: "unstated",
    freeFor: "customers on equipped aircraft",
    need: null,
    starts: "On domestic jets from early 2027",
    facts: [
      "https://www.airnewzealandnewsroom.com/press-release-2026-air-new-zealand-takes-customer-experience-to-new-heights-with-starlink-wi-fi-new-cabins-and-more-choice",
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
  {
    slug: "vietjet",
    access: "unstated",
    freeFor: "passengers on Vietjet flights",
    need: null,
    starts: "No start date given yet",
    facts: [
      "https://www.vietjetair.com/en/pages/news-1697697232035/vietjet-signs-agreement-with-starlink-to-bring-high-speed-internet-to-flights-across-its-global-network-1790214783295",
    ],
  },
  {
    slug: "air-tahiti-nui",
    access: "unstated",
    freeFor: "passengers in all travel classes",
    need: null,
    starts: "Rollout expected in 2027",
    facts: [
      "https://www.airtahitinui.com/en/news/corporate/starlink-free-ultra-high-speed-wi-fi-coming-soon-air-tahiti-nui",
    ],
  },
  {
    slug: "ana",
    access: "unstated",
    freeFor: "passengers in every cabin class on equipped Boeing 787s",
    need: null,
    limit:
      "Excludes long-haul international Boeing 787-9s announced for Viasat; gate-to-gate access depends on destination authority regulations",
    lineLimit: "Excludes long-haul 787-9s announced for Viasat",
    starts: "Beginning in 2028",
    facts: ["https://www.ana.co.jp/group/en/pr/202612/20261225-1.pdf"],
  },
];

export interface FreeTermsSource {
  label: string;
  url: string;
  mirror?: string;
  /** Whose page it is, from the fact's own `source.by`. */
  by: "airline" | "report";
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
    // And a receipt that doesn't say whose page it is can't be shown as either.
    if (!fact?.source.by) return null;
    const stamp = factStamp(fact);
    sources.push({
      label: fact.source.label,
      by: fact.source.by,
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
export const FREE_TERMS_DEFS: ReadonlyArray<Pick<FreeTermsDef, "slug" | "name" | "facts">> = DEFS;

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

/** One airline's held terms for a service flying today, or null. */
export const freeTermsFor = (slug: string): FreeTermsRow | null =>
  ROWS.find((r) => r.slug === slug && !r.starts) ?? null;

/** The short limit an airline page's free line carries, or null. */
export const freeLineLimit = (slug: string): string | null =>
  DEFS.find((d) => d.slug === slug && !d.starts)?.lineLimit ?? null;
