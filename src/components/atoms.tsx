import React from "react";
import { aircraftName } from "../airlines/aircraft-families";
import {
  onOurList,
  ourCountDate,
  ownCountAsOf,
  ownCountCredit,
  ownCountCreditShort,
  rowLead,
  trackedAirlineOrder,
  trackingMethod,
  typeSumCredit,
  typeSumParts,
  withPartnersSentence,
} from "../airlines/published-count";
import {
  AIRLINES,
  type AirlineConfig,
  type PhaseBriefLine,
  SITES,
  airlineHomeUrl,
  airlineSlug,
  siteForAirline,
} from "../airlines/registry";
import type { AirlineFactsEntry } from "../airlines/rollout-facts";
import { yesBasis } from "../airlines/starlink-basis";
import type { PopularFlight } from "../database/database";
import type { PerAirlineStat, RecentInstall } from "../types";
import { routePlannerPath } from "../utils/airport-renames";
import { denominatorIsPublishable } from "../utils/share-cards";
import { PROVIDER_LABEL } from "./fleet/providers";
import { operatorName } from "./home/aircraft-list";
import { ButtonLink, Chip, Eyebrow, HUB_CHECK_ANCHOR, LINK, Panel } from "./layout";
import { listedNotYetVerified } from "./newly-equipped-page";
import { tailAnswerHref } from "./tail-link";
import { fmt, monthDay, pct } from "./ui/format";
import { Meter } from "./ui/meter";
import { Pill, type Tone } from "./ui/tone";

export type { PerAirlineStat };

/**
 * Download link for the pre-rendered share-stat card. Renders nothing until
 * the nightly batch has produced the card (path is null when the file isn't
 * on disk) — a dead download link is worse than no button.
 */
export function ShareCardLink({ path }: { path?: string | null }) {
  if (!path) return null;
  return (
    <div className="relative text-center py-2">
      <ButtonLink href={path} download variant="secondary" size="sm" className="gap-2">
        <svg
          className="w-3.5 h-3.5"
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>{" "}
        Download share card
      </ButtonLink>
    </div>
  );
}

/**
 * Server-rendered inlinks into the /check-flight/{fn} permalink corpus, shared
 * by /, /check-flight, and /routes. The corpus is otherwise reachable only via
 * the sitemap, which crawlers treat as discovery, not endorsement — these
 * blocks give the most-observed flight pages real crawl depth. Anchor text
 * carries the route so the link targets the qualified "does UA123 have
 * starlink" intent, not the bare flight-status query.
 */
export function PopularFlightsLinks({
  flights,
  airlineName,
}: {
  flights: PopularFlight[];
  airlineName: string;
}) {
  if (flights.length === 0) return null;
  return (
    <Panel data-popular-flights="">
      <Eyebrow>Popular flights</Eyebrow>{" "}
      <div className="flex flex-wrap gap-2">
        {flights.map((f) => (
          <Chip key={f.flight_number} href={`/check-flight/${f.flight_number}`}>
            {f.flight_number}
            {/* Arrow, not the en dash /routes uses for its own O-D labels — the
                route-pages guard treats a dashed pair as an unlinked route label. */}
            {f.origin && f.destination && (
              <span className="text-muted">
                {" "}
                {f.origin} → {f.destination}
              </span>
            )}
          </Chip>
        ))}
      </div>{" "}
      <p className="text-xs text-muted mt-4 leading-snug">
        The {airlineName} flights we track most often.
      </p>
    </Panel>
  );
}

/** Inlinks into the /route-planner/{o}/{d} corpus, which the homepage
 * otherwise never reached: the pairs with the most Starlink departures. */
export function PopularRoutesLinks({
  routes,
}: {
  routes: Array<{ origin: string; destination: string }>;
}) {
  if (routes.length === 0) return null;
  return (
    <Panel data-popular-routes="">
      <Eyebrow>Popular routes</Eyebrow>{" "}
      <div className="flex flex-wrap gap-2">
        {routes.map((r) => (
          <Chip
            key={`${r.origin}-${r.destination}`}
            href={routePlannerPath(r.origin, r.destination)}
          >
            {r.origin} → {r.destination}
          </Chip>
        ))}
      </div>
    </Panel>
  );
}

/**
 * One status vocabulary for every airline on the hub, /airlines and /compare.
 * Detail pages show the registry's statusLabel, which is one of these words
 * plus a scope ("Installing (regional done)"); lists and tables use the bare word.
 */
export type Stage =
  | "Announced"
  | "Trial"
  | "Installing"
  | "Mostly done"
  | "Complete"
  /** Starlink only on flights a partner flies under the airline's own
   * numbers, on the partner's aircraft: the airline installs nothing. */
  | "Partner-operated"
  | "Not Starlink"
  | "No deal announced";

/** Every surface colours a stage from here, so one airline never reads amber
 * on its page and blue in a list. */
const STAGE_TONE: Record<Stage, Tone> = {
  Announced: "warn",
  Trial: "trial",
  Installing: "info",
  "Mostly done": "info",
  Complete: "success",
  "Partner-operated": "info",
  "Not Starlink": "danger",
  // We found no deal, which is not the airline saying no: a bare "No" is
  // claimed only where it announced another system (factsHeadline).
  "No deal announced": "neutral",
};

export function stageTone(stage: Stage): Tone {
  return STAGE_TONE[stage];
}

interface StageInfo {
  stage: Stage;
  /** The stage, qualified where it covers only part of the fleet: "Complete (Airbus fleet)". */
  label: string;
}

// Where a finished programme deliberately leaves types out, the stage names
// what was finished rather than implying the whole fleet.
const COMPLETE_SCOPE: Partial<Record<string, string>> = { HA: "Airbus fleet" };

export function completeScope(code: string | undefined): string | undefined {
  return code ? COMPLETE_SCOPE[code] : undefined;
}

/** Can this airline's equipped/total ratio be published? Same rule the share
 * card and /badge.svg follow, so no surface quotes a share another refuses. */
export function shareIsPublishable(cfg: AirlineConfig, stat: PerAirlineStat): boolean {
  const { n, total } = rowLead(stat);
  return denominatorIsPublishable(n, total, cfg.rollout.rosterIsProgramScope);
}

export function trackedStage(cfg: AirlineConfig, stat: PerAirlineStat): StageInfo {
  if (shareIsPublishable(cfg, stat)) {
    const { n, total } = rowLead(stat);
    // A chart can leave out types we list (Alaska's 737-700s): every aircraft
    // on it is not yet the whole fleet.
    const whole = n >= total && n >= stat.total;
    const stage: Stage = whole ? "Complete" : n / total >= 0.6 ? "Mostly done" : "Installing";
    return { stage, label: stage };
  }
  const stage = rolloutStage(cfg);
  const scope = stage === "Complete" ? COMPLETE_SCOPE[cfg.code] : undefined;
  return { stage, label: scope ? `${stage} (${scope})` : stage };
}

function rolloutStage(cfg: AirlineConfig): Stage {
  return cfg.rollout.status === "complete"
    ? "Complete"
    : cfg.rollout.status === "phase_done"
      ? "Mostly done"
      : "Installing";
}

const STAGES: readonly Stage[] = Object.keys(STAGE_TONE) as Stage[];

/** The stage word a label opens with, if any. "All transatlantic routes" names
 * a scope, not a stage, and stands on its own. */
function leadingStage(label: string): Stage | undefined {
  return STAGES.find((s) => label.startsWith(s));
}

/**
 * A facts entry's stage, from the same label its own page shows: an
 * installing airline whose label says "Mostly done" (its own dated share
 * past 60%, the line trackedStage draws) is listed as Mostly done too, so
 * the list and the page never name two stages for one airline.
 */
export function factsStage(
  entry: Pick<AirlineFactsEntry, "status" | "statusLabel" | "negative" | "partnerOperated">
): StageInfo {
  if (entry.partnerOperated) return { stage: "Partner-operated", label: "Partner-operated" };
  const base: Stage = {
    announced: "Announced",
    trial: "Trial",
    installing: "Installing",
    complete: "Complete",
    not_starlink: entry.negative === "unannounced" ? "No deal announced" : "Not Starlink",
  }[entry.status] as Stage;
  const stage: Stage =
    base === "Installing" && leadingStage(entry.statusLabel) === "Mostly done"
      ? "Mostly done"
      : base;
  // A programme finished for a dated set of aircraft keeps that scope in the
  // lists too, as a tracked airline's does ("Complete (Airbus fleet)"): a bare
  // "Complete" read as the whole fleet now, with more aircraft due.
  const scope = stage === "Complete" ? factsCompleteScope(entry.statusLabel) : undefined;
  return { stage, label: scope ? `${stage} (${scope})` : stage };
}

/** "first eight 787s" from a facts label "Complete (first eight 787s)". */
export function factsCompleteScope(statusLabel: string): string | undefined {
  return statusLabel.match(/^Complete \((.+)\)$/)?.[1];
}

/**
 * The pill on a facts entry's own page: its statusLabel where that opens with
 * the stage the lists show ("Mostly done"), else that stage word before it
 * ("Announced · From 2027"), so the page opens with the word and colour its
 * list row shows and keeps its own detail after.
 */
export function factsPageStage(
  entry: Pick<AirlineFactsEntry, "status" | "statusLabel" | "negative" | "partnerOperated">
): StageInfo {
  const info = factsStage(entry);
  // Its labels ("No Starlink commitment") only say the stage again, so the
  // pill read "No deal announced · No Starlink commitment": no, twice.
  if (info.stage === "No deal announced") return info;
  return leadingStage(entry.statusLabel) === info.stage
    ? { stage: info.stage, label: entry.statusLabel }
    : { stage: info.stage, label: `${info.label} · ${entry.statusLabel}` };
}

/**
 * The label a tracked airline's own page shows: the registry's statusLabel
 * while its stage word is the one the lists compute, else the computed stage.
 * A share-based stage moves with the data; a fixed label would keep saying
 * "Installing" on the page after the list moved on to "Mostly done".
 */
export function trackedPageLabel(cfg: AirlineConfig, stat: PerAirlineStat): string {
  const named = leadingStage(cfg.rollout.statusLabel);
  const tracked = trackedStage(cfg, stat);
  return named && named !== tracked.stage ? tracked.label : cfg.rollout.statusLabel;
}

/** The stage a tracked airline's page pill colours by: the lists' stage when
 * the stats are at hand, else the one its registry label or status names. */
export function trackedPageStage(cfg: AirlineConfig, stat?: PerAirlineStat): Stage {
  return stat
    ? trackedStage(cfg, stat).stage
    : (leadingStage(cfg.rollout.statusLabel) ?? rolloutStage(cfg));
}

export function StagePill({ info }: { info: StageInfo }) {
  return <Pill tone={STAGE_TONE[info.stage]}>{info.label}</Pill>;
}

/**
 * One row per tracked airline: name, standard stage, and a bar where the
 * fleet share is publishable. Where it isn't (the roster counts types the
 * programme excludes) the row gives the count and the airline's own note, never
 * a ratio that would make a finished rollout look two-thirds done. An airline
 * known by aircraft type shows its own dated figure, our sum of its source's
 * whole-type counts, or no count (see
 * published-count.ts), and ranks by that.
 */
/** Whose figure leads a hub row while it is the airline's own chart's, of
 * which day, and our count of the same aircraft with its own: "Per Alaska's own
 * chart, as of Dec 1, 2026. On our list: 105 of 348, as of Dec 30, 2026."
 * Nothing where our count leads. */
export function ChartLeadLine({
  cfg,
  stat,
  className,
}: { cfg: AirlineConfig; stat: PerAirlineStat; className: string }) {
  const { own } = rowLead(stat);
  if (!own) return null;
  const more = withPartnersSentence(cfg, own, stat.airlineCount);
  return (
    <p className={className}>
      Per{" "}
      <a
        href={own.url}
        target="_blank"
        rel="noopener noreferrer"
        className="text-accent hover:underline"
      >
        {cfg.shortName}'s own chart
      </a>
      , <span className="whitespace-nowrap">{ownCountAsOf(own)}</span>. {onOurList(stat)}
      {ourCountDate(stat)}.{more && ` ${more}`}
    </p>
  );
}

/** "+170 in the last 30 days": installs our list dates, so beside a chart's
 * figure they are said to be on it. */
export function recentInstallsText(stat: PerAirlineStat): string {
  return `+${fmt(stat.installs30d ?? 0)}${rowLead(stat).own ? " on our list" : ""} in the last 30 days`;
}

/** The airline's own count beside a row that counts only the aircraft it
 * operates: "Alaska's own chart counts 171 of 379 as of Dec 1, 2026,
 * Hawaiian A321neo & A330 included." */
function AirlineCountLine({
  cfg,
  count,
}: {
  cfg: AirlineConfig;
  count: NonNullable<PerAirlineStat["airlineCount"]>;
}) {
  const partners = cfg.programmePartners?.partners.map((p) => p.label) ?? [];
  return (
    <p className="mt-1 text-xs text-muted">
      <a
        href={count.url}
        target="_blank"
        rel="noopener noreferrer"
        className="text-accent hover:underline"
      >
        {cfg.shortName}'s own chart
      </a>{" "}
      counts {fmt(count.connected)} of {fmt(count.total)} {ownCountAsOf(count)}
      {partners.length > 0 ? `, ${partners.join(" and ")} included` : ""}.
    </p>
  );
}

/**
 * A by-type rollout at a glance, for an airline whose phaseNote is too long to
 * stand between two rows: which types have it, where to ask about one flight,
 * and the note itself, whole, in a fold under them. The fold is plain markup,
 * so it opens without a script and a search engine or assistant reads it.
 */
function PhaseAtAGlance({
  cfg,
  lines,
  note,
}: {
  cfg: AirlineConfig;
  lines: readonly PhaseBriefLine[];
  note: string | undefined;
}) {
  return (
    <div className="mt-1 text-sm text-secondary">
      <dl className="flex flex-wrap gap-x-5">
        {lines.map((l) => (
          <React.Fragment key={l.label}>
            <div>
              <dt className="inline font-semibold text-primary">{l.label}:</dt>{" "}
              <dd className="inline">{l.types}</dd>
            </div>{" "}
          </React.Fragment>
        ))}
      </dl>{" "}
      <p>
        Your plane can change:{" "}
        <a href={`#${HUB_CHECK_ANCHOR}`} className={LINK}>
          check your flight
        </a>
      </p>{" "}
      <details>
        <summary className="cursor-pointer pt-2 pb-1 text-accent hover:underline">
          Details, dates and sources
        </summary>{" "}
        <p>{note}</p>{" "}
        <p className="mt-2">
          <a href={`/airlines/${airlineSlug(cfg)}`} className={LINK}>
            {cfg.name}, type by type →
          </a>
        </p>
      </details>
    </div>
  );
}

export function AirlineProgressList({ stats }: { stats: PerAirlineStat[] }) {
  const rows = trackedAirlineOrder(
    stats
      .map((stat) => ({ stat, cfg: AIRLINES[stat.code] }))
      .filter((r): r is { stat: PerAirlineStat; cfg: AirlineConfig } => Boolean(r.cfg))
  );
  return (
    <ul className="divide-y divide-subtle">
      {rows.map(({ stat, cfg, published }) => {
        const publishable = published.basis === "tracked" && shareIsPublishable(cfg, stat);
        const lead = rowLead(stat);
        const brief = cfg.rollout.phaseBrief;
        return (
          <React.Fragment key={cfg.code}>
            <li className="py-3 first:pt-0 last:pb-0">
              {/* The name takes what the pill leaves and wraps inside itself,
                  so every row keeps its pill on the first line at the right.
                  Only when the name's longest word and the pill cannot share
                  a line (a 320px phone at a 20px base font, where the row
                  ran 4px past the page) does the pill take a line of its own,
                  still at the right. */}
              <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
                <span className="flex flex-1 flex-wrap items-baseline gap-x-2">
                  <a
                    // An airline with no site of its own is answered on its page
                    // here: stat.href's ?filter= opens the home again, at the top.
                    href={
                      siteForAirline(cfg.code, true)
                        ? stat.href || "#"
                        : `/airlines/${airlineSlug(cfg)}`
                    }
                    className="font-display text-base text-primary hover:text-accent transition-colors"
                  >
                    {cfg.name}
                  </a>{" "}
                  {trackingMethod(cfg) === "type" && (
                    <span className="text-xs text-muted">by aircraft type</span>
                  )}{" "}
                  {/* The airline's own site counts its partner fleets too; this row doesn't. */}
                  {cfg.programmePartners && (
                    <span className="text-xs text-muted">{cfg.shortName}-operated</span>
                  )}
                </span>{" "}
                <StagePill info={trackedStage(cfg, stat)} />
              </div>{" "}
              {publishable ? (
                <div className="mt-2 grid grid-cols-[1fr_auto] items-center gap-3">
                  <Meter
                    share={lead.n / lead.total}
                    color={stat.accentText ?? stat.accentColor}
                    label={`${cfg.name}: ${fmt(lead.n)} of ${fmt(lead.total)} aircraft (${pct(lead.n, lead.total)})`}
                  />{" "}
                  <span className="text-sm text-secondary tabular-nums">
                    {fmt(lead.n)} of {fmt(lead.total)} · {pct(lead.n, lead.total)}
                  </span>
                </div>
              ) : published.basis === "type" ? (
                !brief && <p className="mt-1 text-sm text-secondary">{stat.phaseNote}</p>
              ) : (
                <p className="mt-1 text-sm text-secondary">
                  <strong className="font-semibold text-primary tabular-nums">
                    {fmt(published.count)}
                  </strong>{" "}
                  aircraft with Starlink
                  {published.basis !== "tracked" && (
                    <>
                      {published.basis === "airline"
                        ? `, ${(brief ? ownCountCreditShort : ownCountCredit)(cfg, published)}`
                        : `: ${typeSumParts(published)}, ${typeSumCredit(published)}`}{" "}
                      {!published.reportedBy && "("}
                      <a
                        href={published.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-accent hover:underline"
                      >
                        {published.sourceLabel}
                      </a>
                      {!published.reportedBy && ")"}
                    </>
                  )}
                  .{published.basis === "type-sum" && " The total is our sum of those counts."}{" "}
                  {!brief && stat.phaseNote}
                </p>
              )}{" "}
              {brief && (
                <>
                  <PhaseAtAGlance cfg={cfg} lines={brief} note={stat.phaseNote} />{" "}
                </>
              )}
              <ChartLeadLine cfg={cfg} stat={stat} className="mt-1 text-xs text-muted" />
              {(stat.installs30d ?? 0) > 0 && (
                <p className="mt-1 text-xs text-muted">{recentInstallsText(stat)}</p>
              )}{" "}
              {stat.airlineCount && !lead.own && (
                <AirlineCountLine cfg={cfg} count={stat.airlineCount} />
              )}
            </li>{" "}
          </React.Fragment>
        );
      })}
    </ul>
  );
}

/** A plane's own page on its airline's site; where that has none, the site's
 * home with the tail typed into its list. The list holds only some of the
 * planes, so on a site with pages it can say "No aircraft match" of a new one. */
const newPlaneHref = (code: AirlineConfig["code"], tail: string) =>
  tailAnswerHref(SITES.airline, tail, code) ?? airlineHomeUrl(code, { q: tail });

/** An install that our list alone counts, at an airline whose yes says so. */
const listedOnly = (r: RecentInstall): boolean => {
  const cfg = AIRLINES[r.airline];
  return !!cfg && yesBasis(cfg, [r.Aircraft], [])?.by === "list";
};

export function RecentInstallsFeed({
  items,
  airlines,
}: { items: RecentInstall[]; airlines: PerAirlineStat[] }) {
  const grouped = airlines
    .map((a) => ({ cfg: a, rows: items.filter((i) => i.airline === a.code) }))
    .filter((g) => g.rows.length > 0);
  return (
    <Panel>
      <Eyebrow>Recent installs</Eyebrow>{" "}
      {grouped.length === 0 ? (
        <div className="text-xs text-muted font-mono">No recent installs</div>
      ) : (
        <>
          {grouped.map((g) => (
            <React.Fragment key={g.cfg.code}>
              <div className="mb-3 last:mb-0">
                <div className="flex items-center gap-1.5 text-xs font-mono text-muted mb-1.5">
                  <span
                    className="w-1.5 h-1.5 rounded-full flex-shrink-0"
                    style={{
                      background:
                        g.cfg.accentText ?? g.cfg.accentColor ?? "var(--color-text-muted)",
                    }}
                  />
                  {g.cfg.name}
                </div>{" "}
                <div className="space-y-1">
                  {g.rows.map((r) => (
                    <React.Fragment key={r.TailNumber}>
                      <a
                        href={newPlaneHref(g.cfg.code, r.TailNumber)}
                        className="flex items-center gap-2 px-2 py-1 rounded hover:bg-surface-elevated transition-colors group"
                      >
                        <span className="font-mono text-xs text-primary group-hover:text-accent transition-colors w-16">
                          {r.TailNumber}
                        </span>{" "}
                        <span className="font-mono text-xs text-muted flex-1 truncate">
                          {aircraftName(r.Aircraft)}
                        </span>{" "}
                        {r.OperatedBy && r.OperatedBy !== g.cfg.name && (
                          <span className="font-mono text-xs text-secondary truncate hidden sm:inline">
                            {operatorName(r.OperatedBy)}
                          </span>
                        )}{" "}
                        <span className="font-mono text-xs text-muted w-12 text-right">
                          {monthDay(r.DateFound)}
                        </span>
                      </a>{" "}
                      {listedNotYetVerified(r) && (
                        <div className="px-2 pb-1 text-xs text-secondary">
                          {PROVIDER_LABEL.starlink_listed}
                        </div>
                      )}
                      {listedOnly(r) && (
                        <div className="px-2 pb-1 text-xs text-secondary">
                          Listed, not confirmed
                        </div>
                      )}
                    </React.Fragment>
                  ))}
                </div>
              </div>{" "}
            </React.Fragment>
          ))}
        </>
      )}
    </Panel>
  );
}

export function TypeBreakdownRow({
  type,
  count,
  status,
  note,
}: {
  type: string;
  count?: number;
  status: "starlink" | "none" | "pending";
  note?: string;
}) {
  const icon =
    status === "starlink" ? (
      <span className="text-success font-mono">✓</span>
    ) : status === "pending" ? (
      <span className="text-warn font-mono">…</span>
    ) : (
      <span className="text-muted font-mono">—</span>
    );
  const label =
    status === "starlink"
      ? "Starlink"
      : status === "pending"
        ? note || "Planned"
        : note || "No Wi-Fi";
  return (
    <>
      <div className="flex items-center justify-between py-3 px-4 border-b border-subtle last:border-0">
        <div className="flex items-center gap-3">
          {icon}{" "}
          <div>
            <div className="font-mono text-sm text-primary">{type}</div>{" "}
            {count !== undefined && (
              <div className="text-xs font-mono text-muted">{count} aircraft</div>
            )}
          </div>
        </div>{" "}
        <div
          className={`text-xs font-mono ${status === "starlink" ? "text-success" : "text-muted"}`}
        >
          {label}
        </div>
      </div>{" "}
    </>
  );
}

export function HeaderStatStrip({ items }: { items: React.ReactNode[] }) {
  return (
    <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 sm:gap-x-6 text-xs sm:text-sm font-mono text-muted">
      {items.map((it, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static per-airline list, never reorders
        <React.Fragment key={i}>
          {/* Separators only where the strip fits one line: on a phone it wraps,
              and a dot would start or end a line on its own. */}
          {i > 0 && " "}
          {i > 0 && (
            <span className="hidden sm:inline text-subtle" aria-hidden="true">
              ·
            </span>
          )}
          {i > 0 && " "}
          {it}
        </React.Fragment>
      ))}
    </div>
  );
}
