import type { ReactNode } from "react";
import type { Stage } from "../../components/atoms";
import type { AirlineTypeCount, FleetTypeLink } from "../../components/fleet/type-bars";
import type { Link } from "../../components/layout";
import type { AirlineChartCount, AirlineChartGaps, AirlineChartTypes } from "../../database/roster";
import type { Aircraft, FleetFamily, FleetStats, PerAirlineStat, RecentInstall } from "../../types";
import type { TargetProjection } from "../../utils/install-rate";
import type { AirlineCode, RosterAirlineCode, SiteConfig, Tenant } from "../registry";
import { content as af } from "./af";
import { content as as } from "./as";
import { content as ha } from "./ha";
import { content as hub } from "./hub";
import { content as qr } from "./qr";
import { content as ua } from "./ua";

export interface ContentStats {
  starlinkCount: number;
  totalCount: number;
  fleetStats?: FleetStats | null;
  /** What starlinkCount is made of, where part of it is only probable (countSplit). */
  split?: string | null;
  /** Widebody types summed from /fleet's type rows; absent where no page
   * hands them over. */
  widebody?: { starlink: number; total: number };
  /** The /install-rate page's measured pace (installs/month); null or absent
   * when there isn't enough organic history to state one. */
  installsPerMonth?: number | null;
  /** The full months that pace averages, "Jun–Aug 2026"; absent with no pace. */
  installsPaceWindow?: string;
  /** Newly equipped in the last 30 days; absent on the hub. */
  installs30d?: number;
  /** Installs per calendar week, oldest first (homepage sparkline). */
  weeklyInstalls?: number[];
  /** The last day the list or the count grew, once no plane has joined for a
   * while (getListQuietSince); null or absent while they keep joining. */
  listQuietSince?: string | null;
  /** The data's own "as of" date, e.g. "September 20, 2026"; never the request clock. */
  asOf?: string;
  /** Hub only: one row per tracked airline. */
  perAirline?: PerAirlineStat[];
  /** What totalCount counts when the headline spans programme partners
   * ("Alaska planes and Hawaiian Airbus jets"); absent = the airline's own. */
  noun?: string;
  /** The partner slices inside that headline, one per partner. */
  partners?: Array<{ label: string; starlink: number; total: number }>;
  /** The airline's own stored chart, while it counts more than the tails
   * named here (starlinkCount stays the named count). */
  airlineCount?: AirlineChartCount | null;
  /** Types and mainline jets that chart counts beyond the named tails. */
  chartGaps?: AirlineChartGaps | null;
  /** Every line of that chart beside our fleet list, whichever is ahead. */
  chartTypes?: AirlineChartTypes | null;
  /** Each stated target as the install pace page reads it today: whether its
   * day is over, and our count on that day. Absent where no page handed it. */
  targets?: TargetProjection[];
  /** A chart is stored and fails its bounds today (too old among them): the
   * named tails are then all this page knows, and they are a floor. */
  chartRefused?: boolean;
}

/**
 * One question and its answer. The FAQPage JSON-LD is rendered from `a`
 * itself (faqJsonLd), so the markup can never drift from the visible text.
 */
export interface HomeFaqEntry {
  q: string;
  a: (s: ContentStats) => ReactNode;
  /** JSON-LD answer when it should carry more than the visible one, e.g. a
   * count the page states once in its panel rather than again in the answer. */
  ld?: (s: ContentStats) => string;
}

export interface FaqSection {
  title: string;
  items: HomeFaqEntry[];
}

interface SubfleetFilter {
  key: string;
  label: string;
}

/** A hub airline link with the stage its /airlines row shows, so the home
 * grid groups it the way the list and its own page do. */
export type HubAirlineLink = Link & { stage: Stage };

export interface HubHomeLinks {
  airlines: HubAirlineLink[];
  compares: Link[];
}

export interface HeroProps {
  site: SiteConfig;
  stats: ContentStats;
  starlinkData: Aircraft[];
  perAirlineStats?: PerAirlineStat[];
  recentInstalls?: RecentInstall[];
  /** Hub only: server-rendered inlinks to every sitemapped airline and compare page. */
  hubLinks?: HubHomeLinks;
  /** Hub only: the flight form's number, as typed, and its day. */
  typedFlightNumber?: string;
  typedDate?: string;
  /** Hub only: register-placed airports an airline we track flies, which
   * the flight form reads as airports (FlightSearchForm's flownAirports). */
  flownAirports?: readonly string[];
  /** Airline sites: the dated, citable stat sentence, placed by the hero. */
  statSentence?: ReactNode;
  /** /fleet's own type rows and type-page links, where the host serves /fleet;
   * a call, so a hero that draws no by-type block reads nothing. */
  fleetTypes?: () => {
    families: FleetFamily[];
    typeLinks: FleetTypeLink[];
    /** /fleet's rows that give the airline's own count, as their type pages do. */
    airlineCounts?: ReadonlyMap<string, AirlineTypeCount>;
  };
}

export interface AirlineContent {
  /** The page's first line under the H1: a dated answer to the site's question
   * that stands by itself, so it can be quoted whole; llms.txt states the
   * same words. Null where the figures or their date aren't there to state. */
  opening?: (s: ContentStats, site: SiteConfig) => string | null;
  /** The site's counts, dated, where the opening answers without them: the
   * page gives them in its H1 and panel, and llms.txt after the opening. */
  openingCounts?: (s: ContentStats, site: SiteConfig) => string | null;
  /** One short line under the opening, above a phone's flight form: what a
   * search reader asks next, each part linked to the page that answers it.
   * Not part of the opening, which is quoted by itself. */
  openingNote?: (s: ContentStats, site: SiteConfig) => ReactNode;
  /** Header dek under the H1: inline content, one or two sentences. */
  intro: (s: ContentStats) => ReactNode;
  /** Stat strip under the dek (each entry rendered with · separators). */
  headerStats: ReactNode[] | ((s: ContentStats) => ReactNode[]);
  /** One line under the homepage's flight form, for what a visitor can't
   * guess about which numbers it takes. */
  flightFormNote?: ReactNode;
  /** A From/To search under the homepage's flight form, opening the planner
   * with the search run, its boxes' placeholders two airports the airline
   * flies. Without it the form ends in a link to the planner. */
  homeRouteSearch?: { origin: string; destination: string };
  /** A line under the header with /fleet's count of Starlink planes in the
   * air now, linked to its map. Only where that count is the site's own. */
  inAirLine?: boolean;
  /** Bespoke stat panel — each airline composes its own from shared atoms. */
  Hero: (p: HeroProps) => ReactNode;
  /** The head questions, answered in full near the top of the homepage. */
  answers?: HomeFaqEntry[];
  /** "Which planes have Starlink?" as the homepage answers it, for the
   * answer pages that need the same count in the same words. */
  planesAnswer?: (s: ContentStats) => ReactNode;
  /** Optional per-row badge under tail number (e.g. UA mainline/express). null = no badge. */
  rowBadge: (plane: Aircraft, airline: string) => string | null;
  /** Filter buttons next to search (UA: mainline/express). Empty = ALL only. */
  subfleetFilters: SubfleetFilter[];
  faq: FaqSection[];
}

// Exhaustive over the registry's roster airlines: adding one without homepage
// content is a compile error, never a silent fallback to another tenant's
// copy. An airline answered by statement alone has no homepage.
const CONTENT: Record<RosterAirlineCode, AirlineContent> = {
  UA: ua,
  HA: ha,
  AS: as,
  QR: qr,
  AF: af,
};

// Widened view for runtime lookup by arbitrary code — typed possibly-undefined
// so the guard below stays honest (no cast pretending the key is known).
const contentByCode: Partial<Record<AirlineCode, AirlineContent>> = CONTENT;

export function getContent(tenant: Tenant): AirlineContent {
  if (tenant === "ALL") return hub;
  const content = contentByCode[tenant.code];
  if (!content) {
    throw new Error(`no homepage content registered for airline ${tenant.code}`);
  }
  return content;
}

/** Every question a homepage renders, answer block first, in page order. */
export function allFaqEntries(content: AirlineContent): HomeFaqEntry[] {
  return [...(content.answers ?? []), ...content.faq.flatMap((s) => s.items)];
}
