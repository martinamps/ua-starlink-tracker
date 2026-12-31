import { Fragment } from "react";
import type { TypeChipFigure } from "../airlines/aircraft-pages";
import {
  BY_TYPE_METHOD,
  BY_TYPE_TAB_NOTE,
  byTypeSumBasis,
  countedNames,
  leftOutByType,
  mainlineChartNote,
  ownCountAsOf,
  partnerIsByType,
  splitByMethod,
  trackingMethod,
  typeGapSentences,
} from "../airlines/published-count";
import {
  AIRLINES,
  type AirlineConfig,
  type SiteConfig,
  verifierReadsWifi,
} from "../airlines/registry";
import type { HangarReplayData } from "../client/hangar-replay";
import type { InstallDays } from "../database/install-days";
import type { AirlineChartCount, AirlineChartGaps } from "../database/roster";
import type { FleetSearchResult } from "../server/fleet-search";
import type { FleetAnchorRow, FleetPageData, FleetStats } from "../types";
import { ShareCardLink } from "./atoms";
import { type CiteStat, CiteThis } from "./cite-this";
import { FleetAnswerNote } from "./fleet/answer-note";
import { HangarFloor, TAIL_REGISTRY_ID, type TailMarks, TailRegistry } from "./fleet/hangar";
import { InTheAir } from "./fleet/in-the-air";
import { InstallPaceSection } from "./fleet/pace";
import { InstallPipelineSection, type PipelineMap } from "./fleet/pipeline";
import { providerLabels } from "./fleet/providers";
import { FleetSearch } from "./fleet/search";
import {
  type AirlineTypeCount,
  CarrierSection,
  type FleetTypeLink,
  TypeBarsSection,
} from "./fleet/type-bars";
import { FleetTypeChips, fleetTypeChips } from "./fleet/type-chips";
import { countSplit } from "./home/headline";
import type { Link } from "./layout";
import { ClientScriptTag, EYEBROW, PANEL, PageHeader, PageShell, SECTION_WIDE } from "./layout";
import { SinceVisitLine } from "./since-visit";
import { tailAnswerHref } from "./tail-link";
import { TrackerLinks } from "./tracker-links";
import { fmt, pct, shortDate } from "./ui/format";
import type { ListedDoubt } from "./ui/listed-doubt";

export type { FleetTypeLink };

// The handful of figures the airline itself has put in SEC filings — the
// citable cross-check next to our scraped counts.
function OfficialAnchorsSection({ anchors }: { anchors: FleetAnchorRow[] }) {
  // Latest figure per metric (rows arrive ordered by as_of_date DESC), so a
  // freshly seeded quarter replaces the old one without touching this list.
  const latestByMetric = new Map<string, FleetAnchorRow>();
  for (const a of anchors) {
    if (!latestByMetric.has(a.metric)) latestByMetric.set(a.metric, a);
  }
  const shown = [...latestByMetric.values()].slice(0, 6);
  if (shown.length === 0) return null;

  return (
    <section className={SECTION_WIDE}>
      <div className={PANEL}>
        <div className={EYEBROW}>Reported in SEC filings</div>{" "}
        <ul className="text-sm text-secondary space-y-1">
          {shown.map((a) => (
            <Fragment key={a.metric}>
              <li>
                {a.scope}:{" "}
                <a
                  href={a.source_url}
                  target="_blank"
                  rel="noreferrer"
                  className="text-accent hover:underline tabular-nums"
                >
                  {/^\d+$/.test(a.value) ? fmt(Number(a.value)) : a.value}
                </a>{" "}
                <span className="text-muted">
                  ({a.source_form}, {shortDate(a.as_of_date)})
                </span>
              </li>{" "}
            </Fragment>
          ))}
        </ul>
      </div>
    </section>
  );
}

/** Regional and mainline, the split the homepage reports (getFleetStats buckets). */
function SubfleetLine({
  pace,
  partners = [],
  mainlineNote = null,
}: {
  pace: FleetPageData["installPace"];
  /** Programme-partner slices the header count includes (Hawaiian's Airbus on Alaska). */
  partners?: Array<{
    label: string;
    g: { starlink: number; total: number };
    /** Known by aircraft type: no share, and said so. */
    byType?: boolean;
  }>;
  /** After the mainline share, where the airline's chart counts more
   * (mainlineChartNote). */
  mainlineNote?: string | null;
}) {
  if (!pace) return null;
  const parts: Array<(typeof partners)[number] & { note?: string | null }> = [
    { label: "Regional", g: pace.express },
    { label: "Mainline", g: pace.mainline, note: mainlineNote },
    ...partners,
  ].filter((x) => x.g.total > 0);
  if (parts.length < 2) return null;
  return (
    <p className="text-sm text-muted tabular-nums">
      {parts.map((x, i) => (
        <span key={x.label}>
          {i > 0 && " · "}
          {x.label} {fmt(x.g.starlink)} of {fmt(x.g.total)}
          {x.byType ? `, ${BY_TYPE_TAB_NOTE}` : ` (${pct(x.g.starlink, x.g.total)})`}
          {x.note ? ` ${x.note}` : ""}
        </span>
      ))}
    </p>
  );
}

/** What the box answers for on this site, from its own rows: a tail it has,
 * a type page it serves, and the shape of a flight number. */
function searchExamples(
  site: SiteConfig,
  data: FleetPageData,
  typeLinks: FleetTypeLink[]
): string[] {
  const code = site.scope !== "ALL" ? AIRLINES[site.scope] : null;
  const tail = data.allTails.find((t) => t.provider === "starlink")?.tail ?? data.allTails[0]?.tail;
  return [
    ...(tail ? [`a tail like ${tail}`] : []),
    ...(typeLinks[0] ? [`a type like ${typeLinks[0].short}`] : []),
    ...(code ? [`a flight like ${code.iata}123`] : []),
  ];
}

function searchPlaceholder(
  site: SiteConfig,
  data: FleetPageData,
  typeLinks: FleetTypeLink[]
): string {
  const code = site.scope !== "ALL" ? AIRLINES[site.scope] : null;
  const tail = data.allTails.find((t) => t.provider === "starlink")?.tail ?? data.allTails[0]?.tail;
  return [tail, typeLinks[0]?.short, code ? `${code.iata}123` : null].filter(Boolean).join(", ");
}

interface FleetPageProps {
  data: FleetPageData;
  site: SiteConfig;
  /** Pre-rendered share card path; null until the nightly batch produced one. */
  shareCard?: string | null;
  pageLinks?: Link[];
  currentPath?: string;
  cite?: CiteStat | null;
  /** The airline's own chart, while it counts more than the tails named here. */
  airlineCount?: AirlineChartCount | null;
  /** Types and mainline jets the airline's chart counts beyond the tails
   * named here; null once they meet. */
  chartGaps?: AirlineChartGaps | null;
  /** The header count's two parts, where it adds a by-type partner's
   * aircraft to the airline's own (programmePartsText). */
  countParts?: string | null;
  /** Served /fleet/{slug} pages. */
  typeLinks?: FleetTypeLink[];
  /** Each served type page's own figure, by family, for its chip. */
  typeFigures?: ReadonlyMap<string, TypeChipFigure>;
  /** By family: the types whose page leads with the airline's own figure. */
  airlineCounts?: ReadonlyMap<string, AirlineTypeCount>;
  /** /install-rate when this host serves it. */
  installRateHref?: string | null;
  /** The last day the list or the count grew, once it has gone quiet
   * (getListQuietSince). */
  listQuietSince?: string | null;
  /** The hangar's replay of the rollout; null where the site has none. */
  hangarReplay?: HangarReplayData | null;
  /** The /routes coastline image; without it the in-the-air block draws no map. */
  basemapHref?: string | null;
  /** The schedule's own newest write (epoch seconds), for the in-the-air block. */
  scheduleAt: number | null;
  /** Planes in the air we are not sure of, by tail (doubtsByTail). */
  airDoubts?: Record<string, ListedDoubt>;
  /** The answer to /fleet?q=, when the visit carried one. */
  search?: FleetSearchResult | null;
  /** The query as typed, refilled into the box. */
  searchValue?: string;
  /** The data's own last-updated date, "November 30, 2026"; never the request clock. */
  asOf?: string;
  /** The log's day counts for the returning reader's line (SinceVisitLine). */
  sinceVisit?: InstallDays | null;
  /** The verified and probable parts of an airline's count (countSplit). */
  fleetStats?: FleetStats | null;
}

/**
 * The header's count as one dated sentence that answers the page's question by
 * itself, for an airline counted tail by tail with no chart of its own beside
 * it (the header's plain case). llms.txt states the same sentence.
 */
export function fleetOpening(
  cfg: AirlineConfig,
  data: Pick<FleetPageData, "totalStarlink" | "totalFleet">,
  asOf: string | undefined,
  /** For the count's two parts (countSplit); null leaves them out. */
  fleetStats: FleetStats | null,
  /** The header's other cases: a partner's parts, or the airline's own chart. */
  other: { countParts?: string | null; airlineCount?: AirlineChartCount | null } = {}
): string | null {
  if (!asOf || data.totalFleet === 0 || other.countParts || other.airlineCount) return null;
  if (trackingMethod(cfg) === "type") return null;
  const split = countSplit(cfg, fleetStats);
  return `As of ${asOf}, ${fmt(data.totalStarlink)} of ${fmt(data.totalFleet)} ${cfg.shortName} aircraft (${pct(data.totalStarlink, data.totalFleet)}) have Starlink${split ? `: ${split}` : ""}.`;
}

export default function FleetPage({
  data,
  site,
  shareCard,
  pageLinks,
  currentPath,
  cite,
  airlineCount = null,
  chartGaps = null,
  countParts = null,
  typeLinks = [],
  typeFigures,
  airlineCounts,
  installRateHref = null,
  listQuietSince = null,
  hangarReplay = null,
  basemapHref = null,
  scheduleAt,
  airDoubts,
  search = null,
  searchValue,
  asOf,
  sinceVisit = null,
  fleetStats = null,
}: FleetPageProps) {
  const pipeline: PipelineMap = new Map(data.progressTails.map((r) => [r.tail, r]));
  const marks: TailMarks = {
    pipeline,
    reported: new Map(data.sheetReported.map((r) => [r.TailNumber, r])),
    fitting: new Map(data.sheetFitting.map((n) => [n.tail, n])),
  };
  const typeLinkByFamily = new Map(typeLinks.map((l) => [l.family, l]));
  const scopeCode = site.scope !== "ALL" ? site.scope : null;
  const title = scopeCode
    ? `Which ${AIRLINES[scopeCode].shortName} planes have Starlink?`
    : "Airline fleets with Starlink";
  // The express/mainline split only reads right when the page is one airline's.
  const pace = scopeCode ? data.installPace : null;
  // Known by aircraft type: the lit aircraft are a sum of fleet-list rows.
  const byType = scopeCode ? trackingMethod(AIRLINES[scopeCode]) === "type" : false;
  // Several airlines: only those counted on this site make the total. The
  // by-type ones are named beside it with their own fleet-list sum.
  const split = scopeCode ? null : splitByMethod(data.byAirline);
  const leftOut = split && leftOutByType(split);
  const labels = {
    ...providerLabels(
      scopeCode ? (verifierReadsWifi(AIRLINES[scopeCode]) ? "tail" : "type") : "mixed"
    ),
    ...(byType && { starlink_listed: "Starlink by aircraft type, not checked plane by plane" }),
    ...((leftOut || countParts) && {
      starlink_listed: "Starlink, listed or by aircraft type, not checked plane by plane",
    }),
  };
  const gapsCfg = scopeCode ? AIRLINES[scopeCode] : null;
  const typeGaps = gapsCfg && chartGaps ? typeGapSentences(gapsCfg, chartGaps) : null;
  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        title={title}
        dek={
          countParts && scopeCode ? (
            // The parts, and no share: only the first was counted on this site.
            <>
              {fmt(data.totalStarlink)} of {fmt(data.totalFleet)} aircraft on our fleet list have
              Starlink. That is {countParts}.
              {airlineCount && (
                <>
                  {" "}
                  {AIRLINES[scopeCode].shortName}'s own count is {fmt(airlineCount.connected)} of{" "}
                  {fmt(airlineCount.total)} {ownCountAsOf(airlineCount)}.
                </>
              )}
            </>
          ) : airlineCount && scopeCode ? (
            <>
              We can name {fmt(data.totalStarlink)} of {fmt(data.totalFleet)} aircraft (
              {pct(data.totalStarlink, data.totalFleet)}) with Starlink.{" "}
              {AIRLINES[scopeCode].shortName}'s own count is {fmt(airlineCount.connected)} of{" "}
              {fmt(airlineCount.total)} {ownCountAsOf(airlineCount)}.
            </>
          ) : byType && scopeCode ? (
            // No share: a part of a list picked by a type rule is not a share
            // of aircraft counted.
            <>
              {fmt(data.totalStarlink)} of the {fmt(data.totalFleet)} aircraft on our fleet list are
              of {byTypeSumBasis(scopeCode)}. They are {BY_TYPE_METHOD}.
            </>
          ) : split && leftOut ? (
            <>
              {fmt(split.counted.starlink)} of {fmt(split.counted.total)} {countedNames(split)}{" "}
              aircraft ({pct(split.counted.starlink, split.counted.total)}) have Starlink. {leftOut}
              .
            </>
          ) : (
            (scopeCode && fleetOpening(AIRLINES[scopeCode], data, asOf, fleetStats)) || (
              <>
                {fmt(data.totalStarlink)} of {fmt(data.totalFleet)} aircraft (
                {pct(data.totalStarlink, data.totalFleet)}) have Starlink.
              </>
            )
          )
        }
      >
        <SubfleetLine
          pace={pace}
          mainlineNote={gapsCfg && chartGaps ? mainlineChartNote(gapsCfg, chartGaps) : null}
          partners={(scopeCode ? (AIRLINES[scopeCode].programmePartners?.partners ?? []) : []).map(
            (p) => {
              const fams = data.families.filter((f) => p.families.includes(f.family));
              return {
                label: p.label,
                byType: scopeCode ? partnerIsByType(AIRLINES[scopeCode], p.label) : false,
                g: {
                  starlink: fams.reduce((s, f) => s + f.starlink, 0),
                  total: fams.reduce((s, f) => s + f.total, 0),
                },
              };
            }
          )}
        />
        {/* Before the chips: under them, a 320 px phone's first screen loses
            "free for members · Check your flight"; above them, it keeps that
            line and the first chip both. */}
        <FleetAnswerNote
          site={site}
          idPrefix="fleet"
          free={data.totalStarlink > 0}
          className="mt-2 max-sm:items-center"
        />
        {/* A search's answer sits in the box's panel, which the chips would
            push below a phone's first screen: that visit keeps the old top. */}
        <FleetTypeChips
          chips={
            search
              ? []
              : fleetTypeChips(data.families, typeLinkByFamily, {
                  pageFigures: typeFigures,
                  chartGaps,
                  byType,
                  byTypeAirlines: new Set(
                    data.byAirline
                      .filter(
                        (a) => AIRLINES[a.code] && trackingMethod(AIRLINES[a.code]) === "type"
                      )
                      .map((a) => a.code)
                  ),
                })
          }
          className="mt-3"
        />{" "}
        {typeGaps && <p className="mt-2 text-sm text-secondary text-pretty">{typeGaps}</p>}
        <SinceVisitLine days={sinceVisit} className="mt-2" />
      </PageHeader>{" "}
      <FleetSearch
        result={search}
        examples={searchExamples(site, data, typeLinks)}
        placeholder={searchPlaceholder(site, data, typeLinks)}
        value={searchValue}
        registryHref={data.allTails.length > 0 ? `#${TAIL_REGISTRY_ID}` : null}
        typePages={typeLinks.length > 0}
        airline={site.scope !== "ALL" ? AIRLINES[site.scope].shortName : null}
        hub={
          site.scope === "ALL" && site.features.airlinesPages
            ? {
                covers: data.byAirline.flatMap((a) =>
                  AIRLINES[a.code] ? [`${AIRLINES[a.code].shortName}’s`] : []
                ),
                codes: data.byAirline.flatMap((a) =>
                  AIRLINES[a.code] && trackingMethod(AIRLINES[a.code]) !== "type"
                    ? [AIRLINES[a.code].iata]
                    : []
                ),
                airlinesHref: "/airlines",
              }
            : null
        }
      />{" "}
      {!scopeCode && (
        <div className={SECTION_WIDE}>
          <TrackerLinks />
        </div>
      )}{" "}
      <TypeBarsSection
        families={data.families}
        typeLinks={typeLinkByFamily}
        labels={labels}
        airlineCounts={airlineCounts}
      />{" "}
      {/* Straight after the type list: per type, then per aircraft. Below the
          pipeline it sat 14 screens down an iPhone SE; here about 3. */}
      <HangarFloor
        families={data.families}
        airline={scopeCode}
        marks={marks}
        typeLinks={typeLinkByFamily}
        labels={labels}
        airlineCounts={airlineCounts}
        replay={hangarReplay}
      />{" "}
      <InTheAir
        pulse={data.pulse}
        site={site}
        basemapHref={basemapHref}
        scheduleAt={scheduleAt}
        doubts={airDoubts}
      />{" "}
      <InstallPaceSection
        pace={data.installPace}
        projectionHref={installRateHref}
        quietSince={listQuietSince}
      />{" "}
      <InstallPipelineSection
        progress={data.progress}
        tails={data.progressTails}
        movements={data.movements}
        fitting={data.sheetFitting}
        shopExits={data.shopExits}
        quietSince={listQuietSince}
        likelyExits={data.likelyExits}
      />{" "}
      <OfficialAnchorsSection anchors={data.anchors} /> <CarrierSection carriers={data.carriers} />{" "}
      <TailRegistry
        allTails={data.allTails}
        marks={marks}
        typeLinks={typeLinkByFamily}
        labels={labels}
        tailHref={(tail, airline) => tailAnswerHref(site, tail, airline)}
      />{" "}
      <ShareCardLink path={shareCard} /> <CiteThis site={site} cite={cite} />{" "}
      {(data.allTails.length > 0 || data.pulse.legs.length > 0 || sinceVisit) && (
        <ClientScriptTag name="fleet" />
      )}
    </PageShell>
  );
}
