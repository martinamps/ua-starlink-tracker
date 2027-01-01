/**
 * Every tenant's homepage: header, flight search, the airline's own hero
 * (content/), the answer block, the aircraft list, airports, tools, popular
 * flights and the FAQ. The pieces live in home/; this file orders them.
 */
import type { AirlineContent, ContentStats, HeroProps, HubHomeLinks } from "../airlines/content";
import {
  BY_TYPE_METHOD,
  BY_TYPE_SUM_LABEL,
  byTypeSumBasis,
  trackingMethod,
} from "../airlines/published-count";
import {
  AIRLINES,
  type AirlineConfig,
  type SiteConfig,
  siteAirline,
  verifierReadsWifi,
} from "../airlines/registry";
import { oddsBeforeAircraft } from "../api/check-flight-core";
import type { PopularFlight } from "../database/database";
import type { InstallDays } from "../database/install-days";
import type { ProgrammeHeadline } from "../database/roster";
import type { HomeArrival } from "../observability/view-words";
import type {
  Aircraft,
  AirportDepartures,
  FleetStats,
  Flight,
  PerAirlineStat,
  RecentInstall,
} from "../types";
import type { TargetProjection } from "../utils/install-rate";
import { denominatorIsPublishable } from "../utils/share-cards";
import { HeaderStatStrip, PopularFlightsLinks, PopularRoutesLinks, ShareCardLink } from "./atoms";
import { Faq, homeFaqItems, homeFaqSections } from "./faq";
import { FlightSearchForm } from "./flight-search-form";
import { AircraftList } from "./home/aircraft-list";
import { countSplit, homeHeadline, homeOffer } from "./home/headline";
import { HomeInAir, type HomeInAirData } from "./home/in-air";
import { AirportBars } from "./home/rollout";
import { HomeRouteSearch } from "./home/route-search";
import { ToolsSection } from "./home/tools";
import { ClientScriptTag } from "./layout";
import type { Link } from "./layout";
import { Eyebrow, LINK, PageHeader, PageShell, Panel, Section, StatInline } from "./layout";
import { SinceVisitLine } from "./since-visit";
import { fmt, longDate, pct } from "./ui/format";

interface PageProps {
  total: number;
  starlink: Aircraft[];
  lastUpdated?: string;
  fleetStats?: FleetStats | null;
  site: SiteConfig;
  content: AirlineContent;
  airlineByTail?: Record<string, string>;
  perAirlineStats?: PerAirlineStat[];
  recentInstalls?: RecentInstall[];
  /** Counted tails the tier rule calls "listed"; the aircraft list marks them as /fleet does. */
  listedTails?: readonly string[];
  likelyTails?: readonly string[];
  flightsByTail?: Record<string, Flight[]>;
  airportDepartures?: AirportDepartures;
  /** An airport's page where it indexes, else null (plain text). */
  airportHref?: (airport: string) => string | null;
  installs30d?: number;
  installsPerMonth?: number | null;
  installsPaceWindow?: string;
  /** Each stated target as the install pace page reads it today. */
  targets?: TargetProjection[];
  /** Installs per calendar week, oldest first (rollout sparkline). */
  weeklyInstalls?: number[];
  listQuietSince?: string | null;
  /** Pre-rendered share card path; null until the nightly batch produced one. */
  shareCard?: string | null;
  pageLinks?: Link[];
  /** Most-observed flight numbers — crawlable inlinks into the permalink corpus. */
  popularFlights?: PopularFlight[];
  /** Pairs with the most Starlink departures — inlinks into the route pages. */
  popularRoutes?: Array<{ origin: string; destination: string }>;
  hubLinks?: HubHomeLinks;
  /** Hub only: the flight form's number, as typed (hubFormNumber). */
  typedFlightNumber?: string;
  typedDate?: string;
  flownAirports?: HeroProps["flownAirports"];
  /** The tenant's programme headline (with partner fleets); replaces the
   * starlink/total pair in every count the page states. */
  programme?: ProgrammeHeadline | null;
  /** /fleet's type rows, for the hero's by-type block. */
  fleetTypes?: HeroProps["fleetTypes"];
  /** /fleet's in-the-air count, where the content draws the line for it. */
  inAir?: HomeInAirData;
  /** The planner's busy airports, where the homepage has the route search. */
  routeSearchAirports?: string[];
  routeSearchServedAirports?: string[];
  /** How this visit arrived, for the count of its first steps
   * (client/view-count.ts watchHomeSteps). */
  arrival?: HomeArrival;
  /** The log's day counts for the returning reader's line (SinceVisitLine). */
  sinceVisit?: InstallDays | null;
}

/** The one ContentStats the homepage body and its FAQPage JSON-LD both render from. */
export function buildContentStats(input: {
  starlinkCount: number;
  totalCount: number;
  fleetStats?: FleetStats | null;
  installsPerMonth?: number | null;
  installsPaceWindow?: string;
  /** Each stated target as the install pace page reads it today. */
  targets?: TargetProjection[];
  installs30d?: number;
  weeklyInstalls?: number[];
  listQuietSince?: string | null;
  lastUpdated?: string;
  perAirline?: PerAirlineStat[];
  programme?: ProgrammeHeadline | null;
  widebody?: { starlink: number; total: number };
}): ContentStats {
  const { programme } = input;
  return {
    starlinkCount: programme?.equipped ?? input.starlinkCount,
    totalCount: programme?.total ?? input.totalCount,
    noun: programme?.noun,
    airlineCount: programme?.airlineCount,
    chartGaps: programme?.chartGaps,
    chartTypes: programme?.chartTypes,
    chartRefused: programme?.chartRefused,
    partners: programme?.partners.map((p) => ({
      label: p.label,
      starlink: p.equipped,
      total: p.total,
    })),
    fleetStats: input.fleetStats,
    widebody: input.widebody,
    installsPerMonth: input.installsPerMonth,
    installsPaceWindow: input.installsPaceWindow,
    targets: input.targets,
    installs30d: input.installs30d,
    weeklyInstalls: input.weeklyInstalls,
    listQuietSince: input.listQuietSince,
    asOf: longDate(input.lastUpdated),
    perAirline: input.perAirline,
  };
}

/** Widebody types summed from /fleet's type rows (families outside the
 * programme left out, as /fleet leaves them out of every denominator). */
export function widebodyCount(
  fleetTypes: HeroProps["fleetTypes"]
): { starlink: number; total: number } | undefined {
  const families = fleetTypes?.().families.filter(
    (f) => f.body === "widebody" && !f.outsideProgramme
  );
  if (!families?.length) return undefined;
  return {
    starlink: families.reduce((n, f) => n + f.starlink, 0),
    total: families.reduce((n, f) => n + f.total, 0),
  };
}

/**
 * A dated, citable count for heroes without the rollout panel (Hawaiian,
 * Qatar), whose panel would otherwise carry id="starlink-stat". Dated from the
 * day the count is from, never request time. Airline sites only: the hub has no
 * single-fleet number. Where the roster counts types the programme excludes,
 * it states the count alone. An airline known by aircraft type has a sum of
 * fleet-list rows, not a count of installs, so its sentence says what was
 * added up and never "have Starlink".
 */
function StatSentence({ site, stats }: { site: SiteConfig; stats: ContentStats }) {
  if (!stats.asOf || stats.totalCount === 0) return null;
  const cfg = siteAirline(site);
  const ratio = denominatorIsPublishable(
    stats.starlinkCount,
    stats.totalCount,
    cfg.rollout.rosterIsProgramScope
  );
  const noun = stats.noun ?? `${cfg.name} aircraft`;
  const byType = trackingMethod(cfg) === "type";
  const claim = byType
    ? `are of ${byTypeSumBasis(cfg.code)}. They are ${BY_TYPE_METHOD}.`
    : "have Starlink.";
  return (
    <p id="starlink-stat" className="text-sm text-secondary leading-relaxed">
      As of {stats.asOf}, <StatInline n={stats.starlinkCount} />
      {ratio ? (
        <>
          {" "}
          of {fmt(stats.totalCount)} {noun}
          {/* No share for a by-type sum: a part of a list picked by a type
              rule is not a share of aircraft counted (/fleet says the same). */}
          {byType ? " on our fleet list" : ` (${pct(stats.starlinkCount, stats.totalCount)})`}{" "}
          {claim}
        </>
      ) : (
        <>
          {" "}
          {noun}
          {byType && " on our fleet list"} {claim}
        </>
      )}
      {stats.installs30d ? <> {fmt(stats.installs30d)} were added in the last 30 days.</> : null}
    </p>
  );
}

// The first install, per United's press release; the sheet's own date is later.
const DATE_OVERRIDES: Record<string, string> = { N127SY: "2025-03-07" };

/** Freshest flight data first, with the known date corrections applied. */
function orderedAircraft(starlink: Aircraft[], flightsByTail: Record<string, Flight[]>) {
  const updated = (a: Aircraft) => flightsByTail[a.TailNumber]?.[0]?.last_updated || 0;
  return starlink
    .map((a) =>
      DATE_OVERRIDES[a.TailNumber] ? { ...a, DateFound: DATE_OVERRIDES[a.TailNumber] } : a
    )
    .sort((a, b) => updated(b) - updated(a));
}

/**
 * What the home form answers, said before a first-time reader types: any date,
 * and when the answer firms up. Only where the verifier reads the airline's own
 * Wi-Fi listing does a line say when the aircraft is assigned and answered for
 * itself (how-to-check-page.tsx keeps the same rule); elsewhere the answer is
 * about the aircraft once flight data names it. "Odds" only where the check
 * gives a number before the aircraft is known (oddsBeforeAircraft).
 */
export function homeFormReach(cfg: AirlineConfig): string {
  if (verifierReadsWifi(cfg)) return "Odds for any date, your plane about 2 days out.";
  return oddsBeforeAircraft(cfg)
    ? "Odds for any date, firmer once the plane is known."
    : "Any date, firmer once the plane is known.";
}

function HomeTitle({ site, stats }: { site: SiteConfig; stats: ContentStats }) {
  const cfg = site.scope === "ALL" ? undefined : AIRLINES[site.scope];
  const headline =
    cfg && homeHeadline(cfg, stats.starlinkCount, stats.totalCount, stats.airlineCount);
  const counted = headline && {
    name: headline.name,
    line: `${headline.count} planes have Starlink${headline.owner ? `, per ${headline.owner}` : ""}`,
  };
  const head = (cfg && homeOffer(cfg, stats.starlinkCount)) ?? counted;
  if (!head) return <>{site.brand.heading ?? site.brand.title}</>;
  return (
    <>
      {head.name}
      <span className="sr-only">: </span>
      <span className="mt-1 block text-xl text-secondary sm:text-2xl">{head.line}</span>
      {stats.split && !headline?.owner && (
        <>
          <span className="sr-only">: </span>
          <span className="mt-1 block text-sm font-normal text-muted">{stats.split}</span>
        </>
      )}
    </>
  );
}

export default function Page({
  total,
  starlink,
  lastUpdated,
  fleetStats,
  site,
  content,
  airlineByTail = {},
  perAirlineStats,
  recentInstalls,
  listedTails,
  likelyTails,
  flightsByTail = {},
  airportDepartures,
  airportHref,
  installs30d,
  installsPerMonth,
  installsPaceWindow,
  targets,
  weeklyInstalls,
  listQuietSince,
  shareCard,
  pageLinks,
  popularFlights = [],
  popularRoutes = [],
  hubLinks,
  typedFlightNumber,
  typedDate,
  flownAirports,
  programme,
  fleetTypes,
  inAir,
  routeSearchAirports,
  routeSearchServedAirports,
  arrival,
  sinceVisit,
}: PageProps) {
  const aircraft = orderedAircraft(starlink, flightsByTail);
  const cfg = site.scope === "ALL" ? null : AIRLINES[site.scope];
  const built = buildContentStats({
    starlinkCount: aircraft.length,
    totalCount: total,
    fleetStats,
    installsPerMonth,
    installsPaceWindow,
    targets,
    installs30d,
    weeklyInstalls,
    listQuietSince,
    lastUpdated,
    perAirline: perAirlineStats,
    programme,
    widebody: widebodyCount(fleetTypes),
  });
  const stats = { ...built, split: cfg && countSplit(cfg, fleetStats) };
  const features = site.features;
  // The hub has checkFlightPage off and siteAirline() throws there.
  const airline = features.checkFlightPage ? siteAirline(site) : null;

  return (
    <PageShell site={site} currentPath="/" pageLinks={pageLinks}>
      <PageHeader
        title={<HomeTitle site={site} stats={stats} />}
        answer={content.opening?.(stats, site)}
        answerNote={content.openingNote?.(stats, site)}
        dek={content.intro(stats)}
        phoneLead={
          airline && (
            <div className="relative max-w-xl mx-auto w-full mb-6" data-arrival={arrival}>
              <Panel pad="sm">
                <Eyebrow as="h2" className="mb-0.5 text-center">
                  Does your flight have Starlink?
                </Eyebrow>{" "}
                <p
                  id="home-flight-form-reach"
                  className="mb-1.5 text-center text-xs text-secondary text-balance max-[360px]:mb-0.5 max-[360px]:leading-[0.875rem]"
                >
                  {homeFormReach(airline)}
                </p>{" "}
                <FlightSearchForm
                  site={site}
                  id="home-flight-search"
                  prefillDate
                  hideLabels
                  showNumberCue
                  withScript={false}
                />
                {content.flightFormNote && (
                  <p id="home-flight-form-note" className="mt-2 text-center text-xs text-secondary">
                    {content.flightFormNote}
                  </p>
                )}{" "}
                <p className="mt-2 text-center text-xs">
                  <a href="/check-trip" className={LINK} id="home-trip-link">
                    Several flights? Paste your whole booking →
                  </a>
                </p>{" "}
                {features.routePlannerPage &&
                  (content.homeRouteSearch ? (
                    <HomeRouteSearch
                      placeholders={content.homeRouteSearch}
                      busyAirports={routeSearchAirports}
                      servedAirports={routeSearchServedAirports}
                    />
                  ) : (
                    <p className="mt-2 text-center text-xs">
                      <a href="/route-planner" className={LINK} id="home-route-board-link">
                        Or see which flights on a route have Starlink →
                      </a>
                    </p>
                  ))}
              </Panel>
            </div>
          )
        }
      >
        <HeaderStatStrip
          items={
            typeof content.headerStats === "function"
              ? content.headerStats(stats)
              : content.headerStats
          }
        />
        {inAir && <HomeInAir data={inAir} />}
        <SinceVisitLine days={sinceVisit} className="mt-3 text-center" />
      </PageHeader>

      <content.Hero
        site={site}
        stats={stats}
        starlinkData={aircraft}
        perAirlineStats={perAirlineStats}
        recentInstalls={recentInstalls}
        hubLinks={hubLinks}
        typedFlightNumber={typedFlightNumber}
        typedDate={typedDate}
        flownAirports={flownAirports}
        fleetTypes={fleetTypes}
        statSentence={site.scope !== "ALL" ? <StatSentence site={site} stats={stats} /> : null}
      />

      {content.answers && (
        <Faq
          id="answers"
          title="Quick answers"
          variant="grid"
          wide
          items={homeFaqItems(content.answers, stats)}
          structuredData={false}
        />
      )}

      <AircraftList
        aircraft={aircraft}
        content={content}
        listedTails={listedTails}
        likelyTails={likelyTails}
        airlineByTail={airlineByTail}
        flightsByTail={flightsByTail}
        permalinkAirline={airline}
        showFleetLink={features.fleetPage}
        tailPages={features.tailPages}
        readableClock={site.scope === "ALL"}
        // /fleet lists the programme roster, partner jets included.
        fleetTotal={programme?.total ?? total}
        title={
          programme && airline
            ? `${airline.shortName}-operated aircraft with Starlink`
            : airline && trackingMethod(airline) === "type"
              ? BY_TYPE_SUM_LABEL
              : undefined
        }
      />

      {airportDepartures && airportDepartures.rows.length > 0 && (
        <Section
          id="airports"
          title="Starlink departures by airport"
          dek={
            <>
              Top {Math.min(12, airportDepartures.rows.length)} airports,{" "}
              {airportDepartures.windowLabel}.
              {features.airportPages && features.routesPage && (
                <>
                  {" "}
                  <a href="/routes#airports" className={LINK}>
                    Every airport, ranked by day
                  </a>
                  .
                </>
              )}
            </>
          }
          wide
        >
          <AirportBars rows={airportDepartures.rows} airportHref={airportHref} />
        </Section>
      )}

      <ToolsSection site={site} />

      {airline && (popularFlights.length > 0 || popularRoutes.length > 0) && (
        <Section bare wide className="space-y-3">
          <PopularRoutesLinks routes={popularRoutes} />
          {popularFlights.length > 0 && (
            <PopularFlightsLinks flights={popularFlights} airlineName={airline.name} />
          )}
        </Section>
      )}

      <Faq
        id="faq"
        title="More questions"
        variant="accordion"
        wide
        sections={homeFaqSections(content.faq, stats)}
        structuredData={false}
      />

      {stats.asOf && (
        <p className="relative mb-6 text-center text-xs text-muted">
          Data last updated {stats.asOf}
          {features.methodologyPage && (
            <>
              {" · "}
              <a href="/methodology" className={LINK}>
                How we verify
              </a>
            </>
          )}
        </p>
      )}

      <ShareCardLink path={shareCard} />
      <ClientScriptTag name="home" />
      {features.routePlannerPage && content.homeRouteSearch && (
        <ClientScriptTag name="home-route-search" />
      )}
    </PageShell>
  );
}
