/**
 * Hub-only /airlines surfaces: the cross-airline comparison index, the
 * per-airline rollout pages, and content-level facts pages for airlines we
 * don't track at tail level (including explicit "not Starlink" pages).
 * Tracked airlines render from the registry + DB stats; everything else
 * renders from src/airlines/rollout-facts.ts — dated claims with source
 * links, never live scraping. When a dedicated tracker site is live, these
 * pages funnel to it rather than compete with it.
 */

import { aircraftName } from "../airlines/aircraft-families";
import { freeLineLimit, freeTermsFor, heldFact } from "../airlines/free-terms";
import { type BrandGroup, type BrandLine, brandGroups } from "../airlines/group-brands";
import {
  checkedPlaneByPlane,
  countingMethodSentences,
  ownCountAsOf,
  partlyByType,
  publishedCount,
  trackedAirlineOrder,
  trackingMethod,
  typeSumCredit,
  typeSumParts,
} from "../airlines/published-count";
import {
  type AirlineConfig,
  type SiteConfig,
  type WifiPhase,
  airlineHomeUrl,
  airlineSlug,
} from "../airlines/registry";
import {
  type AirlineFactsEntry,
  type FlyerCheck,
  type RolloutFact,
  type RolloutFactsStatus,
  factStamp,
  factsStamp,
  formatFactDate,
} from "../airlines/rollout-facts";
import { siteShowsAircraftNotWifi } from "../api/check-flight-core";
import type { PerAirlineStat } from "../types";
import {
  StagePill,
  completeScope,
  factsPageStage,
  factsStage,
  shareIsPublishable,
  stageTone,
  trackedPageLabel,
  trackedPageStage,
  trackedStage,
} from "./atoms";
import {
  ButtonLink,
  Chip,
  Eyebrow,
  type Link,
  PageHeader,
  PageShell,
  Panel,
  SECTION,
  Section,
  StatValue,
  Td,
  Th,
} from "./layout";
import { dateRuns, fmt, pct } from "./ui/format";
import { Pill, TONE_TEXT, type Tone } from "./ui/tone";

export interface AirlineOverview {
  cfg: AirlineConfig;
  stat: PerAirlineStat;
  /** Canonical host of the airline's live dedicated tracker; null → hub-only. */
  trackerHost: string | null;
  /** Where the hub's single-operator count differs from the scope the airline
   * itself reports (Alaska counts Hawaiian's Airbus fleet), one line naming both. */
  scopeNote?: string | null;
}

/** Links down to the tracked-airline surfaces, rendered on facts pages so
 * flight-level intent lands on a site that can actually answer it. */
export interface TrackedLink {
  name: string;
  href: string;
}

/** One row of a type-determined program's answer: the whole family is in, out,
 * or mid-install. */
export interface TypePhase {
  family: string;
  /** The roster's name for the row ("787-8", "A320 and A321neo"); aircraftName(family) otherwise. */
  label?: string;
  phase: WifiPhase;
  /** Roster counts for the family, when known. */
  equipped?: number;
  total?: number;
  /** Roster aircraft of the family held back by name: not confirmed fitted,
   * so "every one" would overstate a confirmed family. */
  heldBack?: { count: number; group: string };
}

const PHASE_LABEL: Record<WifiPhase, { text: string; tone: Tone }> = {
  confirmed: { text: "Starlink on every one", tone: "success" },
  rolling: { text: "Installing", tone: "warn" },
  // "No Starlink planned" claims the airline ruled the type out. For some of
  // these it did (HA's 717s); for others it has simply never said (QR's A380s
  // and A330s — the registry's own note is "no installation plan announced").
  // One phase covers both, so the label says only what both support.
  negative: { text: "Not in the programme", tone: "neutral" },
};

/** The answer for an airline whose Starlink status is decided by aircraft
 * type. It REPLACES the blended fleet percentage rather than sitting under it:
 * the full-fleet denominator counts families the program excludes by design
 * (QR's A380s and A330s, HA's 717s), so a single percentage is wrong in both
 * directions at once — the same average the predict path refuses to publish. */
export function PhaseTable({
  phases,
  note = true,
  heading = false,
}: {
  phases: TypePhase[];
  /** Off where the page states the by-type caveat once for several tables. */
  note?: boolean;
  /** A section heading of the page's outline, where the table is one. */
  heading?: boolean;
}) {
  return (
    <div className="mb-4">
      <Eyebrow as={heading ? "h2" : "div"} className="mb-1">
        By aircraft type
      </Eyebrow>
      {phases.map(({ family, label, phase, equipped, total, heldBack }) => {
        const p =
          phase === "confirmed" && heldBack
            ? {
                text: `Starlink on most · ${fmt(heldBack.count)} ${heldBack.group} not confirmed`,
                tone: PHASE_LABEL.confirmed.tone,
              }
            : PHASE_LABEL[phase];
        return (
          <div
            key={family}
            data-family={family}
            className="flex items-center justify-between gap-3 py-1.5 border-b border-subtle last:border-0 text-sm"
          >
            <span className="text-primary">
              {label ?? aircraftName(family)}
              {total !== undefined && (
                <span className="text-muted tabular-nums">
                  {" "}
                  {/* A rolling family has no settled per-tail count: "0 of 29"
                      would read as none while the first one is flying. */}
                  · {phase === "confirmed" ? `${fmt(equipped ?? 0)} of ${fmt(total)}` : fmt(total)}
                </span>
              )}
            </span>
            <span className={`text-right ${TONE_TEXT[p.tone]}`}>{p.text}</span>
          </div>
        );
      })}
      {note && (
        <p className="text-xs text-muted leading-relaxed mt-2">Your aircraft type decides it.</p>
      )}
    </div>
  );
}

/** With the airline's stats, the label agrees with the stage the lists show
 * (trackedPageLabel); without them, the registry's own label. */
export function StatusPill({
  cfg,
  stat,
  wrap,
}: { cfg: AirlineConfig; stat?: PerAirlineStat; wrap?: boolean }) {
  return (
    <Pill tone={stageTone(trackedPageStage(cfg, stat))} wrap={wrap}>
      {stat ? trackedPageLabel(cfg, stat) : cfg.rollout.statusLabel}
    </Pill>
  );
}

function FactsStatusPill({ entry }: { entry: AirlineFactsEntry }) {
  const info = factsPageStage(entry);
  return (
    <Pill tone={stageTone(info.stage)} wrap>
      {info.label}
    </Pill>
  );
}

/** One dated, sourced claim — the "as of" stamp is the product. */
function FactRow({ fact }: { fact: RolloutFact }) {
  const stamp = factStamp(fact);
  return (
    <li className="py-3 border-b border-subtle last:border-0">
      <p className="text-sm text-secondary leading-relaxed mb-1">
        {/* Named, so a release's other figures are never read as Starlink counts. */}
        {fact.topic && (
          <>
            <span className="font-mono text-xs uppercase tracking-wider text-primary">
              {fact.topic}
            </span>
            {" · "}
          </>
        )}
        {/* Said, so a goal given before the newest count is not read beside
            that count as a second current figure. */}
        {fact.earlierTarget && (
          <>
            <span className="font-mono text-xs uppercase tracking-wider text-primary">
              Earlier target
            </span>
            {" · "}
          </>
        )}
        {fact.fact}
      </p>
      <SourceLine stamp={stamp} source={fact.source} />
    </li>
  );
}

/** A link's label with its arrow held to the last word: at 360px the arrow
 * otherwise broke onto a line of its own. */
function Arrowed({ label }: { label: string }) {
  const cut = label.lastIndexOf(" ") + 1;
  return (
    <>
      {label.slice(0, cut)}
      <span className="whitespace-nowrap">{label.slice(cut)} →</span>
    </>
  );
}

/** The receipt under a claim: its date, said for what it is, and its source. */
function SourceLine({
  stamp,
  source,
}: {
  stamp: ReturnType<typeof factStamp>;
  source: { label: string; url: string; mirror?: string };
}) {
  return (
    <div className="font-mono text-xs text-muted">
      {stamp.label} <span className="text-primary">{formatFactDate(stamp.date)}</span>
      {" · "}
      <a
        href={source.url}
        target="_blank"
        rel="noopener noreferrer"
        className="text-accent hover:underline"
      >
        <Arrowed label={source.label} />
      </a>
      {source.mirror && (
        <>
          {" · "}
          <a
            href={source.mirror}
            target="_blank"
            rel="noopener noreferrer"
            className="text-secondary hover:underline"
          >
            archived copy
          </a>
        </>
      )}
    </div>
  );
}

/** What the airline's own page tells a flyer to look for, where the entry
 * holds one. It says how to tell; it is no answer for any one flight. */
function FlyerCheckPanel({ check }: { check: FlyerCheck }) {
  return (
    <section className={SECTION} data-flyer-check="">
      <Panel>
        <Eyebrow as="h2" className="mb-2">
          On your own flight
        </Eyebrow>
        {/* A figure, so the source link takes the underline index.html gives a
            link in a caption or a list row: bare in the panel it had none, and
            on a phone, with no hover, did not read as a link. */}
        <figure className="m-0">
          <p className="text-sm text-secondary leading-relaxed mb-1">{check.text}</p>
          <figcaption>
            <SourceLine stamp={factStamp(check)} source={check.source} />
          </figcaption>
        </figure>
      </Panel>
    </section>
  );
}

const BRAND_PILL: Record<BrandLine["kind"], Tone | null> = {
  flying: null,
  announced: null,
  other: null,
  named: "neutral",
  written: "neutral",
};

/** The stage word and colour the lists give that standing, or the roster's
 * own words where it gives them. Short, so it never wraps: the page's own
 * status pill stays the one wrapping pill on the page. */
function BrandPill({ of }: { of: Pick<BrandLine, "kind" | "status" | "statusLabel"> }) {
  const stage = factsStage({ status: of.status, statusLabel: of.statusLabel ?? "" });
  return (
    <Pill tone={BRAND_PILL[of.kind] ?? stageTone(stage.stage)}>
      {of.statusLabel ?? stage.label}
    </Pill>
  );
}

function BrandGroupRow({ group }: { group: BrandGroup }) {
  return (
    <li className="py-3 border-b border-subtle last:border-0" data-brand-group={group.kind}>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-1 text-sm text-primary">
        <BrandPill of={group} />
        <span className="min-w-0">{group.brands.map((b) => b.name).join(", ")}</span>
      </p>
      <p className="text-sm text-secondary leading-relaxed mb-1">{group.text}</p>
      {group.sources.map(({ fact, names }) => (
        <div key={fact.fact} className="flex flex-wrap gap-x-2 font-mono text-xs text-muted">
          {group.sources.length > 1 && <span className="text-primary">{names.join(", ")}:</span>}
          <SourceLine stamp={factStamp(fact)} source={fact.source} />
        </div>
      ))}
    </li>
  );
}

/**
 * Where each brand of a group page stands, under the summary: the headline
 * names one brand, and a reader who typed another's name is redirected here.
 * That redirect carries the brand as the page anchor, and the brand's own
 * line, hidden otherwise, then opens the panel. The stylesheet does it
 * (`target:`); the page runs no script for it and keeps one address.
 */
function GroupBrandsPanel({ entry }: { entry: AirlineFactsEntry }) {
  const groups = brandGroups(entry);
  if (groups.length === 0) return null;
  const anchored = groups.flatMap((g) => g.brands).filter((b) => b.anchor);
  return (
    <section className={SECTION} data-group-brands="">
      <Panel>
        <Eyebrow as="h2" className="mb-2">
          Each airline in the group
        </Eyebrow>
        <ul className="list-none p-0 m-0">
          {anchored.map((b) => (
            <li
              key={b.anchor}
              id={b.anchor}
              data-brand-own=""
              className="hidden target:block scroll-mt-14 mb-1 rounded-lg border border-accent p-3"
            >
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-1 text-sm font-semibold text-primary">
                <span className="min-w-0">{b.name}</span>
                <BrandPill of={b} />
              </p>
              <p className="text-sm text-secondary leading-relaxed mb-1">{b.own}</p>
              <SourceLine stamp={factStamp(b.fact)} source={b.fact.source} />
            </li>
          ))}
          {groups.map((g) => (
            <BrandGroupRow key={g.brands[0].name} group={g} />
          ))}
        </ul>
      </Panel>
    </section>
  );
}

/** Newest first, without the facts a later one replaced (/timeline keeps those). */
export function currentFacts(facts: readonly RolloutFact[]): RolloutFact[] {
  return facts
    .filter((f) => !f.superseded)
    .sort((a, b) => factStamp(b).date.localeCompare(factStamp(a).date));
}

/** Where the hub's /timeline holds this airline's dated record, replaced facts
 * included; null where the page doesn't serve or has no dated fact to show. */
export function hubTimelineHref(site: SiteConfig, entry: AirlineFactsEntry): string | null {
  if (site.scope !== "ALL" || !site.features.timelinePage) return null;
  return entry.facts.some((f) => f.asOf) ? `/timeline?airline=${entry.slug}` : null;
}

/** A list longer than FOLD_OVER rows keeps its newest FOLD_KEEPS open. */
const FOLD_OVER = 4;
const FOLD_KEEPS = 3;

export function FactsList({
  entry,
  timelineHref,
  heading = false,
}: {
  entry: AirlineFactsEntry;
  timelineHref?: string | null;
  /** A section heading of the page's outline, where the list is one. */
  heading?: boolean;
}) {
  const stamp = factsStamp(entry);
  const facts = currentFacts(entry.facts);
  // A long list reads as a wall with the newest count no heavier than the
  // first announcement: the newest rows stay open and the rest fold.
  const folded = facts.length > FOLD_OVER ? facts.slice(FOLD_KEEPS) : [];
  const open = facts.slice(0, facts.length - folded.length);
  return (
    <Panel>
      {/* Wraps whole: where the name and the date don't fit on one line (a
          phone), the date takes its own line below. Beside each other both
          broke over two lines ("AIR FRANCE: / SOURCES", "Nov 3, / 2026"). */}
      <div className="flex flex-wrap items-center justify-between gap-x-2 mb-1">
        <Eyebrow as={heading ? "h2" : "span"} className="">
          {entry.name}: sources
        </Eyebrow>
        <span className="font-mono text-xs text-muted whitespace-nowrap">
          {stamp.label} {formatFactDate(stamp.date)}
        </span>
      </div>
      <ul className="list-none p-0 m-0">
        {open.map((f) => (
          <FactRow key={f.fact} fact={f} />
        ))}
      </ul>
      {folded.length > 0 && (
        <details className="border-t border-subtle" data-earlier-facts="">
          <summary className="cursor-pointer py-3 text-sm text-secondary">
            Earlier: {fmt(folded.length)} more, back to{" "}
            <span className="whitespace-nowrap">
              {formatFactDate(factStamp(folded[folded.length - 1]).date)}
            </span>
          </summary>
          <ul className="list-none p-0 m-0">
            {folded.map((f) => (
              <FactRow key={f.fact} fact={f} />
            ))}
          </ul>
        </details>
      )}
      {timelineHref && (
        <p className="mt-3 text-xs">
          <a href={timelineHref} className="text-accent hover:underline">
            {entry.shortName} on the Starlink timeline →
          </a>
        </p>
      )}
    </Panel>
  );
}

/** What the hub can say about one flight of this airline, and where it says it. */
export interface FlightCheckLead {
  text: string;
  href: string;
  label: string;
}

/** Under a tracked airline's first line: where its newest dated fact comes
 * from. The first line is our summary of several dated facts, so this names
 * the newest one and claims no more than that. */
function NewestSource({ entry }: { entry: AirlineFactsEntry }) {
  const newest = currentFacts(entry.facts)[0];
  if (!newest) return null;
  const stamp = factStamp(newest);
  return (
    <p className="font-mono text-xs text-muted">
      Newest dated source:{" "}
      <a
        href={newest.source.url}
        target="_blank"
        rel="noopener noreferrer"
        className="text-accent hover:underline"
      >
        <Arrowed label={newest.source.label} />
      </a>
      {" · "}
      {stamp.label}{" "}
      <span className="whitespace-nowrap text-primary">{formatFactDate(stamp.date)}</span>
    </p>
  );
}

function TrackerCta({ overview }: { overview: AirlineOverview }) {
  const { cfg, trackerHost } = overview;
  // No live dedicated site and not on the hub homepage either (publicInHub
  // false) → nothing honest to funnel to yet.
  if (!trackerHost && !cfg.publicInHub) return null;
  const href = trackerHost ? `https://${trackerHost}/` : airlineHomeUrl(cfg.code);
  const label = trackerHost
    ? `${cfg.shortName} Starlink Tracker →`
    : `${cfg.shortName} flights on the homepage →`;
  return (
    <ButtonLink href={href} wrap>
      {label}
    </ButtonLink>
  );
}

// Programmes first, in how far along they are; negatives get their own table
// so "does X have Starlink — no" lands on an explicit answer, not an absence.
const PROGRAMME_ORDER: RolloutFactsStatus[] = ["complete", "installing", "announced", "trial"];

const METHOD_LABEL = {
  tail: "Plane by plane",
  type: "By aircraft type",
  community: "Community fleet list",
} as const;

const methodLabel = (cfg: AirlineOverview["cfg"]) =>
  partlyByType(cfg) ? "Part by type, part by plane" : METHOD_LABEL[trackingMethod(cfg)];

/** A source line with each date held on one line: in a phone's narrow figure
 * column it otherwise broke inside "Oct 26, 2026". */
function Dated({ text }: { text: string }) {
  return (
    <>
      {dateRuns(text).map((run) =>
        run.date ? (
          <span key={run.text} className="whitespace-nowrap">
            {run.text}
          </span>
        ) : (
          run.text
        )
      )}
    </>
  );
}

/** Below sm the stage sits under the airline's name. As a third column it left
 * the figures 79px on a 360px phone, and cut them off. Its words are real text:
 * drawn by the stylesheet, a phone's find-in-page could not find "Installing".
 * The status column that also prints them is display:none at that width. */
function StageUnderName({ info }: { info: Parameters<typeof StagePill>[0]["info"] }) {
  return (
    <span className="mt-1.5 block sm:hidden">
      <StagePill info={info} />
    </span>
  );
}

function EquippedCell({ o }: { o: AirlineOverview }) {
  const { cfg, stat } = o;
  if (stat.total === 0) return <span className="text-muted">No data yet</span>;
  const published = publishedCount(cfg, stat.starlink);
  if (published.basis === "type") return <span className="text-muted">By type</span>;
  if (published.basis === "airline") {
    return (
      <>
        {fmt(published.count)}
        <span className="block text-xs text-muted">
          <Dated text={ownCountAsOf(published)} />
        </span>
        {published.reportedBy && (
          // Two short lines, so the credit never reads as part of the date.
          <span className="block text-xs text-muted">
            as reported by
            <span className="block">{published.reportedBy}</span>
          </span>
        )}
      </>
    );
  }
  if (published.basis === "type-sum") {
    return (
      <>
        {fmt(published.count)}
        <span className="block text-xs text-muted text-balance">
          <Dated text={`${typeSumParts(published)}, ${typeSumCredit(published)}`} />
        </span>
      </>
    );
  }
  if (shareIsPublishable(cfg, stat)) {
    return (
      <>
        <span className="whitespace-nowrap">
          {fmt(stat.starlink)} of {fmt(stat.total)}
        </span>{" "}
        <span className="text-muted">({pct(stat.starlink, stat.total)})</span>
      </>
    );
  }
  return <>{fmt(stat.starlink)}</>;
}

export function AirlinesIndexPage({
  site,
  airlines,
  roster,
  comparisons,
  pageLinks,
  currentPath,
}: {
  site: SiteConfig;
  airlines: AirlineOverview[];
  /** Content-level entries WITHOUT tail-level tracking (tracked airlines
   * render in the first table; their facts live on their detail pages). */
  roster: AirlineFactsEntry[];
  /** Head-to-head /compare pages. This index is their only HTML entry point —
   * without these links the pair pages are sitemap-only orphans. */
  comparisons: TrackedLink[];
  pageLinks?: Link[];
  currentPath?: string;
}) {
  const programmes = PROGRAMME_ORDER.flatMap((s) => roster.filter((e) => e.status === s));
  const negatives = roster.filter((e) => e.status === "not_starlink");
  const byType = airlines
    .filter((o) => trackingMethod(o.cfg) === "type")
    .map((o) => o.cfg.shortName);
  const ownFigure = airlines
    .filter((o) => publishedCount(o.cfg, o.stat.starlink).basis === "airline")
    .map((o) => o.cfg.shortName);
  const summed = airlines
    .filter((o) => publishedCount(o.cfg, o.stat.starlink).basis === "type-sum")
    .map((o) => o.cfg.shortName);
  const scopeNotes = airlines.flatMap((o) => (o.scopeNote ? [o.scopeNote] : []));
  return (
    <PageShell site={site} pageLinks={pageLinks} currentPath={currentPath}>
      <PageHeader
        title="Starlink Wi-Fi by airline"
        dek={`From finished fleets to airlines that picked another system. ${countingMethodSentences(airlines.map((o) => o.cfg))}`}
      />
      <Section title="Tracked here" wide>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr>
                <Th>Airline</Th>
                <Th optional>Status</Th>
                <Th optional>Method</Th>
                <Th numeric>With Starlink</Th>
                <Th numeric optional>
                  Last 30 days
                </Th>
              </tr>
            </thead>
            <tbody>
              {trackedAirlineOrder(airlines).map((o) => (
                <tr key={o.cfg.code}>
                  <Td>
                    <a
                      href={`/airlines/${airlineSlug(o.cfg)}`}
                      className="text-primary hover:text-accent transition-colors"
                    >
                      {o.cfg.name}
                    </a>
                    {o.trackerHost && (
                      <a
                        href={`https://${o.trackerHost}/`}
                        className="mt-1 block py-1 text-xs text-accent hover:underline"
                      >
                        {o.cfg.shortName} Starlink Tracker →
                      </a>
                    )}
                    <StageUnderName info={trackedStage(o.cfg, o.stat)} />
                  </Td>
                  <Td optional>
                    <StagePill info={trackedStage(o.cfg, o.stat)} />
                  </Td>
                  <Td optional className="text-secondary">
                    {methodLabel(o.cfg)}
                  </Td>
                  {/* Wraps: a figure's source line alone is wider than a phone, and
                      a cell that could not wrap pushed the column off the panel. */}
                  <Td numeric className="text-primary">
                    <EquippedCell o={o} />
                  </Td>
                  <Td numeric optional className="text-secondary">
                    {(o.stat.installs30d ?? 0) > 0 ? `+${fmt(o.stat.installs30d ?? 0)}` : "–"}
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {(byType.length > 0 || scopeNotes.length > 0) && (
          <p className="mt-3 text-xs text-muted">
            {byType.length > 0 &&
              `${byType.join(" and ")} ${byType.length === 1 ? "is" : "are"} counted by aircraft type, so no fleet share is shown: adding up aircraft types is not a count of installs. `}
            {ownFigure.length > 0 &&
              `${ownFigure.join(" and ")}'s figure is the airline's own, with its date. `}
            {summed.length > 0 &&
              `${summed.join(" and ")}'s figure is our sum of the per-type counts its source gives, with their date. `}
            {scopeNotes.join(" ")}
          </p>
        )}
      </Section>

      {comparisons.length > 0 && (
        <Section
          title="Head to head"
          dek="Install counts and rollout status for two airlines, side by side."
        >
          <div className="flex flex-wrap gap-2">
            {comparisons.map((c) => (
              <Chip key={c.href} href={c.href} size="sm">
                {c.name} →
              </Chip>
            ))}
          </div>
        </Section>
      )}

      {programmes.length > 0 && (
        <Section
          title="Other Starlink airlines"
          dek="Status from airline announcements and press reports, dated and sourced on each page."
          wide
        >
          <RosterTable entries={programmes} />
        </Section>
      )}

      {negatives.length > 0 && (
        <Section
          title="Airlines without Starlink"
          dek="Airlines that chose another system or have announced no Starlink deal."
          wide
        >
          <RosterTable entries={negatives} />
        </Section>
      )}
    </PageShell>
  );
}

function RosterTable({ entries }: { entries: AirlineFactsEntry[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr>
            <Th>Airline</Th>
            <Th optional>Status</Th>
            <Th numeric>As of</Th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => {
            const stamp = factsStamp(e);
            return (
              <tr key={e.slug}>
                <Td className="align-top">
                  <a
                    href={`/airlines/${e.slug}`}
                    className="text-primary hover:text-accent transition-colors"
                  >
                    {e.name}
                  </a>
                  <StageUnderName info={factsStage(e)} />
                  {/* Under the name at every width: as its own column it was
                      hidden on phones, so no phone row said whether Wi-Fi is free.
                      Whole, not clamped: most summaries end on the price. */}
                  <span className="mt-1 block text-secondary" data-roster-summary="">
                    {e.summary}
                  </span>
                </Td>
                <Td optional className="align-top">
                  <StagePill info={factsStage(e)} />
                </Td>
                <Td numeric className="align-top whitespace-nowrap text-muted">
                  {formatFactDate(stamp.date)}
                </Td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** How the aircraft outside a type rule are known. Only the united backend
 * reads a Wi-Fi listing; the others see which aircraft flies a flight, so a
 * tail there is listed from a report and never checked. */
function restOfFleetNote(cfg: AirlineConfig): string {
  return cfg.verifierBackend === "united"
    ? `The rest is checked one aircraft at a time against ${cfg.verifySite}.`
    : `The rest is listed only where a report names the aircraft: ${siteShowsAircraftNotWifi(cfg)}.`;
}

/**
 * A tracked airline's H1 answers the question its search title asks, as a
 * facts page's does: "Yes" only where the airline's own facts say Starlink is
 * flying, then the stage the lists show for it. Null where the facts don't
 * say that; the page then keeps its plain name.
 */
export function trackedHeadline(
  cfg: AirlineConfig,
  stat: PerAirlineStat,
  entry?: AirlineFactsEntry | null
): string | null {
  if (!entry || (entry.status !== "installing" && entry.status !== "complete")) return null;
  const { stage } = trackedStage(cfg, stat);
  const scope = completeScope(cfg.code);
  const answer =
    stage === "Complete"
      ? scope
        ? `${titleCase(scope)} Complete`
        : "Rollout Complete"
      : stage === "Mostly done"
        ? "Mostly Done"
        : "Rollout Under Way";
  return `Does ${entry.titleName ?? entry.shortName} Have Starlink? Yes — ${answer}`;
}

/** Holds each hyphenated word on one line: at 360px Qatar's "Gate-to-gate"
 * broke after "Gate-". The text is unchanged, so find-in-page still finds it. */
function Unbroken({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\S+-\S+)/).map((part, i) =>
        i % 2 === 1 ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed string
          <span key={i} className="whitespace-nowrap">
            {part}
          </span>
        ) : (
          part
        )
      )}
    </>
  );
}

/** Who the Wi-Fi is free for, from the held terms (free-terms.ts), where the
 * summary under it doesn't already say, with any place the source says it
 * doesn't reach. Null where no source says, so the header holds no empty line. */
function freeLine(entry: AirlineFactsEntry) {
  const terms = freeTermsFor(entry.slug);
  if (!terms || /\bfree\b|complimentary|no cost/i.test(entry.summary)) return null;
  const source = terms.sources[0];
  const where = freeLineLimit(entry.slug);
  return (
    <>
      Starlink Wi-Fi is free for <Unbroken text={terms.freeFor} />.
      {where ? (
        <>
          {" "}
          <Unbroken text={where} />.
        </>
      ) : (
        ""
      )}{" "}
      <span className="mt-1 block font-mono text-xs text-muted">
        {source.label}, {source.stamp}{" "}
        <span className="whitespace-nowrap">{formatFactDate(source.date)}</span>
      </span>
    </>
  );
}

/** Joins the airline's own count, quoted in the summary, to the count card's:
 * whose each figure is, of which date, and what the airline's counts. */
function OwnFigureNote({ cfg, entry }: { cfg: AirlineConfig; entry: AirlineFactsEntry }) {
  const own = entry.ownFigure;
  const fact = own ? heldFact(entry, own.source) : null;
  if (!own || !fact) return null;
  const stamp = factStamp(fact);
  return (
    <p className="text-sm text-secondary leading-relaxed mb-2" data-own-figure="">
      This is our count today{checkedPlaneByPlane(cfg) ? ", checked plane by plane" : ""}. The “
      {own.words}” above is {own.owner}'s own figure, {stamp.label}{" "}
      <span className="whitespace-nowrap">{formatFactDate(stamp.date)}</span>
      {own.counts ? `, and counts ${own.counts}` : ""}.
    </p>
  );
}

export function AirlineDetailPage({
  site,
  overview,
  facts,
  phases,
  flightCheck,
  pageLinks,
  currentPath,
}: {
  site: SiteConfig;
  overview: AirlineOverview;
  /** Dated, sourced milestones for this airline (rollout-facts entry). */
  facts?: AirlineFactsEntry | null;
  /** Set where the hub answers this airline's flights and it has no site of
   * its own to send the reader to. */
  flightCheck?: FlightCheckLead | null;
  /** Type→phase table for type-determined programs; null otherwise. Present →
   * this page publishes it INSTEAD of a blended fleet percentage. */
  phases?: TypePhase[] | null;
  pageLinks?: Link[];
  currentPath?: string;
}) {
  const { cfg, stat } = overview;
  // The full-fleet denominator the airline's own tracker publishes; fleetTotal
  // counts only tails we hold rows for and would quote a higher share.
  const fleet = stat.total;
  const showBlended = fleet > 0 && !phases;
  return (
    <PageShell site={site} pageLinks={pageLinks} currentPath={currentPath}>
      {/* The page opens with the answer, then what the airline has said, dated.
          Our own phase note moves down beside the by-type table it is derived with. */}
      <PageHeader
        title={trackedHeadline(cfg, stat, facts) ?? `${cfg.name} Starlink Wi-Fi`}
        answer={facts ? freeLine(facts) : null}
        dek={facts?.summary ?? cfg.rollout.phaseNote}
      >
        {facts && <NewestSource entry={facts} />}
        {flightCheck && (
          <>
            <p className="mx-auto mt-3 max-w-2xl text-sm text-secondary text-pretty">
              {flightCheck.text}
            </p>
            <div className="mt-3">
              <ButtonLink href={flightCheck.href} wrap>
                {flightCheck.label}
              </ButtonLink>
            </div>
          </>
        )}
      </PageHeader>
      <section className={SECTION}>
        <Panel>
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <Eyebrow as="h2" className="min-w-0 flex-1 basis-24">
              Rollout status
            </Eyebrow>
            <StatusPill cfg={cfg} stat={stat} wrap />
          </div>
          {facts && (
            <p className="text-sm text-secondary leading-relaxed mb-3">{cfg.rollout.phaseNote}</p>
          )}
          {showBlended && (
            <StatValue
              className="mb-2"
              unit={`of ${fmt(fleet)} aircraft · ${pct(stat.starlink, fleet)}`}
            >
              {fmt(stat.starlink)}
            </StatValue>
          )}
          {showBlended && facts && <OwnFigureNote cfg={cfg} entry={facts} />}
          {showBlended && overview.scopeNote && (
            <p className="text-xs text-muted mb-2">{overview.scopeNote}</p>
          )}
          {fleet === 0 && <p className="text-sm text-muted">No per-aircraft data yet.</p>}
          {phases && <PhaseTable phases={phases} heading />}
          {showBlended && (stat.installs30d ?? 0) > 0 && (
            <div className="text-xs text-secondary mb-1">
              +{fmt(stat.installs30d ?? 0)} in the last 30 days
            </div>
          )}
          <p className="text-sm text-muted leading-relaxed mt-3">
            {checkedPlaneByPlane(cfg)
              ? `Checked plane by plane against ${cfg.verifySite}.`
              : partlyByType(cfg)
                ? `Part of the fleet follows aircraft type, per ${cfg.shortName}'s announcements. ${restOfFleetNote(cfg)}`
                : `Status follows aircraft type, per ${cfg.shortName}'s announcements.`}
            {cfg.brand.pressReleaseUrl && (
              <>
                {" "}
                <a
                  href={cfg.brand.pressReleaseUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-accent hover:underline"
                >
                  {cfg.shortName}'s Starlink announcement →
                </a>
              </>
            )}
          </p>
        </Panel>
      </section>

      {facts?.flyerCheck && <FlyerCheckPanel check={facts.flyerCheck} />}

      {facts && (
        <section className={SECTION}>
          <FactsList entry={facts} timelineHref={hubTimelineHref(site, facts)} heading />
        </section>
      )}

      <section className={`${SECTION} text-center`}>
        <TrackerCta overview={overview} />
      </section>
    </PageShell>
  );
}

const MINOR_WORDS = new Set([
  "a",
  "an",
  "and",
  "at",
  "by",
  "for",
  "from",
  "in",
  "of",
  "on",
  "or",
  "the",
  "to",
]);

/** "Installs from 2027" → "Installs from 2027"; "long-haul rollout under way" →
 * "Long-Haul Rollout Under Way". Mixed-case tokens (A320neo) stay as written. */
function titleCase(label: string): string {
  return label
    .split(" ")
    .map((w, i) =>
      i > 0 && MINOR_WORDS.has(w)
        ? w
        : w.replace(/(^|-)([a-z])/g, (_, sep: string, c: string) => sep + c.toUpperCase())
    )
    .join(" ");
}

/** Question-form H1 for a facts page; entry.headline overrides. */
export function factsHeadline(entry: AirlineFactsEntry): string {
  if (entry.headline) return entry.headline;
  const name = entry.titleName ?? entry.shortName;
  switch (entry.status) {
    case "complete":
      return `Does ${name} Have Starlink? Yes — Rollout Complete`;
    case "installing":
      return `Does ${name} Have Starlink? Yes — ${
        entry.statusLabel === "Installing" ? "Rollout Under Way" : titleCase(entry.statusLabel)
      }`;
    case "announced":
      return `Does ${name} Have Starlink? Not Yet — ${titleCase(entry.statusLabel)}`;
    case "trial":
      return `Does ${name} Have Starlink? Trial Aircraft Only`;
    case "not_starlink":
      // A bare "No" is a verified claim. We can only verify it where the
      // airline announced something else; where we have simply found no
      // announcement, the headline says exactly that — and matches the body,
      // which tells the reader to treat the negative as unconfirmed.
      return entry.negative === "unannounced"
        ? `Does ${name} Have Starlink? No Deal Announced`
        : `Does ${name} Have Starlink? No`;
  }
}

export function AirlineFactsPage({
  site,
  entry,
  trackedLinks,
  pageLinks,
  currentPath,
}: {
  site: SiteConfig;
  entry: AirlineFactsEntry;
  trackedLinks: TrackedLink[];
  pageLinks?: Link[];
  currentPath?: string;
}) {
  return (
    <PageShell site={site} pageLinks={pageLinks} currentPath={currentPath}>
      <PageHeader title={factsHeadline(entry)} dek={entry.summary} />
      <GroupBrandsPanel entry={entry} />
      {entry.status === "not_starlink" && entry.insteadOf && (
        <section className={SECTION}>
          <Panel>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <Eyebrow as="h2" className="min-w-0 flex-1 basis-24">
                What they run instead
              </Eyebrow>
              <FactsStatusPill entry={entry} />
            </div>
            <p className="text-sm text-secondary leading-relaxed">{entry.insteadOf}</p>
          </Panel>
        </section>
      )}

      {entry.flyerCheck && <FlyerCheckPanel check={entry.flyerCheck} />}

      <section className={SECTION}>
        {/* Labelled: alone at the right it read as a stray tag. */}
        {entry.status !== "not_starlink" && (
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <Eyebrow as="h2" className="min-w-0 flex-1 basis-24">
              Rollout status
            </Eyebrow>
            <FactsStatusPill entry={entry} />
          </div>
        )}
        <FactsList entry={entry} timelineHref={hubTimelineHref(site, entry)} heading />
      </section>

      {trackedLinks.length > 0 && (
        <section className={SECTION}>
          <Panel>
            <Eyebrow as="h2" className="mb-2">
              Airlines we track
            </Eyebrow>
            <div className="flex flex-wrap gap-2">
              {trackedLinks.map((l) => (
                <Chip key={l.href} href={l.href} size="sm">
                  {l.name} →
                </Chip>
              ))}
            </div>
          </Panel>
        </section>
      )}
    </PageShell>
  );
}
