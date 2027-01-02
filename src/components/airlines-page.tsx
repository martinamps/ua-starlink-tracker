/**
 * Hub-only /airlines surfaces: the cross-airline comparison index, the
 * per-airline rollout pages, and content-level facts pages for airlines we
 * don't track at tail level (including explicit "not Starlink" pages).
 * Tracked airlines render from the registry + DB stats; everything else
 * renders from src/airlines/rollout-facts.ts — dated claims with source
 * links, never live scraping. When a dedicated tracker site is live, these
 * pages funnel to it rather than compete with it.
 */

import { Fragment, type ReactNode } from "react";
import { aircraftName } from "../airlines/aircraft-families";
import { passedGoalNote } from "../airlines/fact-goal";
import { freeLineLimit, freeTermsFor, heldFact } from "../airlines/free-terms";
import {
  type BrandGroup,
  type BrandLine,
  brandFactIds,
  brandGroups,
} from "../airlines/group-brands";
import {
  type LeadCount,
  checkedPlaneByPlane,
  countingMethodSentences,
  figureDatesNote,
  leadCountAge,
  leadCountCredit,
  leadCountUnit,
  listedLead,
  onOurList,
  ourCountDate,
  ownCountAsOf,
  partlyByType,
  publishedCount,
  rowLead,
  statedLead,
  trackedAirlineOrder,
  trackingMethod,
  typeSumParts,
} from "../airlines/published-count";
import {
  type AirlineConfig,
  type SiteConfig,
  type WifiPhase,
  airlineHomeUrl,
  airlineSlug,
  hubLookupAirlines,
} from "../airlines/registry";
import {
  type AirlineFactsEntry,
  type FlyerCheck,
  type RolloutFact,
  type RolloutFactsStatus,
  factStamp,
  factsStamp,
  formatFactDate,
  rolloutTally,
} from "../airlines/rollout-facts";
import { siteShowsAircraftNotWifi } from "../api/check-flight-core";
import { qatarOperatedNumbers } from "../api/qatar-operated";
import type { PerAirlineStat } from "../types";
import {
  ChartLeadLine,
  completeScope,
  factsPageStage,
  factsStage,
  recentInstallsText,
  shareIsPublishable,
  stageTone,
  trackedPageLabel,
  trackedPageStage,
  trackedStage,
} from "./atoms";
import { StatedCountsSection } from "./charts/count-lines";
import { FlightSearchForm } from "./flight-search-form";
import {
  AIRCRAFT_LIST_ANCHOR,
  ButtonLink,
  Chip,
  ClientScriptTag,
  DataTable,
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
import { capitalize, dateRuns, fmt, pct } from "./ui/format";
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
 * begun and not confirmed finished, or not confirmed either way. */
export interface TypePhase {
  family: string;
  /** The roster's name for the row ("787-8", "A321neo"); aircraftName(family) otherwise. */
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
  rolling: { text: "Not all confirmed", tone: "warn" },
  unconfirmed: { text: "Not confirmed", tone: "warn" },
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

/** Under a fact that named a date then ahead, once that date is over: what is
 * held since. Below the source line, since the words are ours and not the
 * source's. Nothing before the date, and nothing for a fact with no goal. */
function PassedGoal({ fact }: { fact: RolloutFact }) {
  const note = passedGoalNote(fact);
  return note ? (
    <p className="mt-1 text-sm text-secondary leading-relaxed" data-date-passed="">
      {note}
    </p>
  ) : null;
}

/** One dated, sourced claim — the "as of" stamp is the product. */
function FactRow({ fact, id }: { fact: RolloutFact; id?: string }) {
  const stamp = factStamp(fact);
  return (
    <li
      id={id}
      className={
        id
          ? "py-3 border-b border-subtle last:border-0 scroll-mt-4 target:bg-surface-elevated"
          : "py-3 border-b border-subtle last:border-0"
      }
    >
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
      <PassedGoal fact={fact} />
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

/** A fact's date, said for what it is. With `rowId`, the page id of the dated
 * row that holds the fact's words, it links there, with an arrow that says the
 * row is further down; the arrow is held to the year. */
function StampDate({ stamp, rowId }: { stamp: ReturnType<typeof factStamp>; rowId?: string }) {
  const date = formatFactDate(stamp.date);
  if (!rowId) {
    return (
      <>
        {stamp.label} <span className="text-primary">{date}</span>
      </>
    );
  }
  const cut = date.lastIndexOf(" ") + 1;
  return (
    <a href={`#${rowId}`} className="underline underline-offset-2">
      {stamp.label}{" "}
      <span className="text-primary">
        {date.slice(0, cut)}
        <span className="whitespace-nowrap">{date.slice(cut)} ↓</span>
      </span>
    </a>
  );
}

function SourceLink({ source }: { source: { label: string; url: string; mirror?: string } }) {
  return (
    <>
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
      <StampDate stamp={stamp} />
      {" · "}
      <SourceLink source={source} />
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

/** How many rows after a brand's own line its group's row is: one, plus one
 * for each later brand of the group with a line of its own. The stylesheet
 * (src/styles/tailwind.css) holds a rule for each count up to MAX_HOPS. */
const MAX_HOPS = 6;
function hopsOf(brands: BrandLine[], i: number): number | undefined {
  if (!brands[i].anchor) return undefined;
  const hops = 1 + brands.slice(i + 1).filter((b) => b.anchor).length;
  return hops <= MAX_HOPS ? hops : undefined;
}

/** The brands' names, each leaving the list while its own line is the page's
 * target; the comma before the second name goes with the first. */
function BrandNames({ brands, all }: { brands: BrandLine[]; all: BrandLine[] }) {
  const hops = (b: BrandLine) => hopsOf(all, all.indexOf(b));
  return (
    <>
      {brands.map((b, i) => (
        <span key={b.name} data-hops={hops(b)}>
          {i > 0 && <span data-hops={i === 1 ? hops(brands[0]) : undefined}>, </span>}
          {b.name}
        </span>
      ))}
    </>
  );
}

/** A receipt in the panel: whom it is for where several stand in one list,
 * the fact's date as a link to its dated row, and the source. Set smaller and
 * in the text face, not the rows' monospace: on a phone a brand's name, date
 * and source then share a line or two, where each took a line of its own. */
function BrandReceipt({
  fact,
  rowIds,
  children,
}: { fact: RolloutFact; rowIds: Map<RolloutFact, string>; children?: ReactNode }) {
  return (
    <>
      {children && (
        <>
          <span className="text-primary">{children}</span>
          {": "}
        </>
      )}
      <StampDate stamp={factStamp(fact)} rowId={rowIds.get(fact)} />
      {" · "}
      <SourceLink source={fact.source} />
    </>
  );
}
const RECEIPT = "text-xs text-muted leading-relaxed";
/** The receipt under "the plan is its group's": the fact in which the group
 * itself speaks. Worded for one brand or several alike. */
const GROUP_PLAN = "The group's plan";

function BrandGroupRow({ group, rowIds }: { group: BrandGroup; rowIds: Map<RolloutFact, string> }) {
  const { brands, sources } = group;
  // A group of two, less the brand whose own line is the target, is one
  // brand, and the sentence said of both ("each", "either of them") no longer
  // fits it. The stylesheet then shows the other brand's own sentence
  // instead: each is in the markup, keyed by the hops of the brand whose
  // arrival shows it.
  const pair =
    brands.length === 2
      ? [0, 1].flatMap((i): Array<[BrandLine, number]> => {
          const hops = hopsOf(brands, i);
          return hops ? [[brands[1 - i], hops]] : [];
        })
      : [];
  return (
    <li
      data-brand-group={group.kind}
      // A group of one says what that brand's own line says: shown beside it,
      // the brand read twice, so the stylesheet hides this row while the own
      // line (the row before it) is the page's target.
      data-solo={brands.length === 1 && brands[0].anchor ? "" : undefined}
    >
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-1 text-sm text-primary">
        <BrandPill of={group} />
        <span className="min-w-0">
          <BrandNames brands={brands} all={brands} />
        </span>
      </p>
      <p className="text-sm text-secondary leading-relaxed mb-1">
        {pair.length > 0 ? (
          <>
            <span data-plural="">{group.text}</span>
            {pair.map(([shown, hops]) => (
              <span key={shown.name} className="hidden" data-alone="" data-hops={hops}>
                {shown.own}
              </span>
            ))}
          </>
        ) : (
          group.text
        )}
      </p>
      <ul className={`list-none p-0 m-0 ${RECEIPT}`} data-brand-receipts="">
        {sources.map(({ fact, names, groupPlan }) => {
          const of = brands.filter((b) => names.includes(b.name));
          return (
            <li
              key={fact.fact}
              // A receipt for one brand of several goes with that brand's name.
              data-hops={
                sources.length > 1 && of.length === 1
                  ? hopsOf(brands, brands.indexOf(of[0]))
                  : undefined
              }
            >
              <BrandReceipt fact={fact} rowIds={rowIds}>
                {groupPlan ? (
                  GROUP_PLAN
                ) : sources.length > 1 ? (
                  <BrandNames brands={of} all={brands} />
                ) : null}
              </BrandReceipt>
            </li>
          );
        })}
      </ul>
    </li>
  );
}

/**
 * Where each brand of a group page stands, under the summary: the headline
 * names one brand, and a reader who typed another's name is redirected here.
 * That redirect carries the brand as the page anchor, and the brand's own
 * line, hidden otherwise, then opens the panel. The stylesheet does it
 * (`target:`, `order-first`); the page runs no script for it and keeps one
 * address. Each own line stands in the markup directly before its group's
 * row, which is how the stylesheet takes the brand out of that row while its
 * own line shows.
 */
function GroupBrandsPanel({
  entry,
  rowIds,
}: { entry: AirlineFactsEntry; rowIds: Map<RolloutFact, string> }) {
  const groups = brandGroups(entry);
  if (groups.length === 0) return null;
  return (
    <section className={SECTION} data-group-brands="">
      <Panel>
        <Eyebrow as="h2" className="mb-2">
          Each airline in the group
        </Eyebrow>
        <ul className="list-none p-0 m-0 flex flex-col gap-4">
          {groups.map((g) => (
            <Fragment key={g.brands[0].name}>
              {g.brands
                .filter((b) => b.anchor)
                .map((b) => (
                  <li
                    key={b.anchor}
                    id={b.anchor}
                    data-brand-own=""
                    className="hidden target:block order-first scroll-mt-14 rounded-lg border border-accent p-3"
                  >
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-1 text-sm font-semibold text-primary">
                      <span className="min-w-0">{b.name}</span>
                      <BrandPill of={b} />
                    </p>
                    <p className="text-sm text-secondary leading-relaxed mb-1">{b.own}</p>
                    <div className={RECEIPT}>
                      <BrandReceipt fact={b.fact} rowIds={rowIds} />
                    </div>
                    {b.groupPlan && (
                      <div className={RECEIPT}>
                        <BrandReceipt fact={b.groupPlan} rowIds={rowIds}>
                          {GROUP_PLAN}
                        </BrandReceipt>
                      </div>
                    )}
                  </li>
                ))}
              <BrandGroupRow group={g} rowIds={rowIds} />
            </Fragment>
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
  rowIds,
}: {
  entry: AirlineFactsEntry;
  timelineHref?: string | null;
  /** A section heading of the page's outline, where the list is one. */
  heading?: boolean;
  /** The page id of each row something on the page links to. Such a row
   * never folds: a link into a closed fold leads nowhere a reader can see. */
  rowIds?: Map<RolloutFact, string>;
}) {
  const stamp = factsStamp(entry);
  const facts = currentFacts(entry.facts);
  // A long list reads as a wall with the newest count no heavier than the
  // first announcement: the newest rows stay open and the rest fold. A side
  // note (where the service stops, say) never folds: no count replaces it.
  const folded =
    facts.length > FOLD_OVER
      ? facts.slice(FOLD_KEEPS).filter((f) => !f.sideNote && !rowIds?.has(f))
      : [];
  const open = facts.filter((f) => !folded.includes(f));
  return (
    <Panel>
      {/* Wraps whole: where the name and the date don't fit on one line (a
          phone), the date takes its own line below. Beside each other both
          broke over two lines ("AIR FRANCE: / SOURCES", "Nov 3, / 2026"). */}
      <div className="flex flex-wrap items-center justify-between gap-x-2 mb-1">
        <Eyebrow as={heading ? "h2" : "span"} className="">
          {entry.name}: sources
        </Eyebrow>
        {/* Only the date holds together: at a large text size the whole
            stamp on one line is wider than a phone. */}
        <span className="font-mono text-xs text-muted">
          {stamp.label} <span className="whitespace-nowrap">{formatFactDate(stamp.date)}</span>
        </span>
      </div>
      <ul className="list-none p-0 m-0">
        {open.map((f) => (
          <FactRow key={f.fact} fact={f} id={rowIds?.get(f)} />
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

/** The hub's flight check on the page of an airline whose flights it answers
 * and that has no site of its own to send the reader to. */
export interface FlightBox {
  /** "Check a Qatar flight" */
  label: string;
  /** A flight number of the airline's, as the form's example. */
  example: string;
  /** What a reader must know before typing (which code the airline's flights
   * are sold under today), above the field. */
  hint?: string;
  /** What the answer rests on, under the form: the field comes first. */
  text?: string;
}

/** The one flight form, as on the hub's home page, under the page's header.
 * The page that shows it also ships the hub bundle, which gives it its
 * behaviour. */
function FlightBoxPanel({ site, box }: { site: SiteConfig; box: FlightBox }) {
  return (
    <section className={SECTION} data-flight-box="">
      <Panel>
        <Eyebrow className="mb-2">{box.label}</Eyebrow>
        {box.hint && (
          <p className="text-sm text-secondary leading-relaxed mb-3" data-flight-box-hint="">
            {box.hint}
          </p>
        )}
        <FlightSearchForm
          site={site}
          id="airline-check-flight"
          mode="check-any"
          placeholder={box.example}
          prefillDate
          hideLabels
          withScript={false}
          notePrinted={box.hint}
        />
        {/* Under the form: above it, five lines of method stood between a
            phone's reader and the field. */}
        {box.text && (
          <p className="text-sm text-secondary leading-relaxed mt-3" data-flight-box-method="">
            {box.text}
          </p>
        )}
      </Panel>
    </section>
  );
}

/** The header's figure for an entry, or null so the header keeps no empty slot. */
function leadFigure(entry: AirlineFactsEntry | null | undefined, today?: string): ReactNode {
  const lead = entry ? statedLead(entry) : null;
  return entry && lead ? <LeadFigure entry={entry} lead={lead} today={today} /> : null;
}

/** A credit with "as reported by" held on one line: at 360px it broke after
 * "as", and the publisher's name stood under a stray word. */
function Credit({ text }: { text: string }) {
  const phrase = "as reported by";
  const at = text.indexOf(phrase);
  if (at === -1) return <Dated text={text} />;
  return (
    <>
      <Dated text={text.slice(0, at)} />
      <span className="whitespace-nowrap">{phrase}</span>
      <Dated text={text.slice(at + phrase.length)} />
    </>
  );
}

/**
 * The airline's own count, set apart under the page's title: the number, what
 * it counts, its date, and whose figure it is, with the source. Nothing where
 * the entry holds no stated count (published-count.ts `statedLead`): no sum,
 * share or bar is ever worked out for this place. With `today`, a count of
 * installs still under way says its age in words once it is weeks old
 * (`leadCountAge`).
 */
function LeadFigure({
  entry,
  lead,
  today,
}: { entry: AirlineFactsEntry; lead: LeadCount; today?: string }) {
  const age = today ? leadCountAge(lead, today) : null;
  return (
    <div data-lead-count="">
      <StatValue unit={leadCountUnit(entry, lead)}>{fmt(lead.count)}</StatValue>
      {age && (
        <p className="mt-2 text-sm text-primary" data-lead-age="">
          This count is {age}.
        </p>
      )}
      {/* text-secondary, not text-muted: whose figure it is was the greyest
          type on the page. */}
      <p className="mt-2 font-mono text-xs text-secondary text-balance">
        {lead.whole && `${capitalize(lead.whole)} · `}
        <Credit text={leadCountCredit(entry, lead)} />
        {lead.reportedBy ? " " : " · "}
        <SourceLink source={lead.source} />
      </p>
    </div>
  );
}

/** Under a tracked airline's first line: where its newest dated fact comes
 * from. The first line is our summary of several dated facts, so this names
 * the newest one and claims no more than that. */
function NewestSource({ entry, figure }: { entry: AirlineFactsEntry; figure: boolean }) {
  const newest = currentFacts(entry.facts)[0];
  if (!newest) return null;
  const stamp = factStamp(newest);
  // The figure's own line names its source and date. Where that is this same
  // fact, a second line said both again on one screen (Qatar).
  const lead = figure ? statedLead(entry) : null;
  if (lead && lead.source.url === newest.source.url && lead.asOf === stamp.date) return null;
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
  const href = trackerHost
    ? `https://${trackerHost}/`
    : `${airlineHomeUrl(cfg.code)}#${AIRCRAFT_LIST_ANCHOR}`;
  const label = trackerHost
    ? `${cfg.shortName} Starlink Tracker →`
    : `${cfg.shortName} flights on the homepage →`;
  return <ButtonLink href={href}>{label}</ButtonLink>;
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

/** The tables on this page set a column beside the airline only where the
 * columns fit: from sm, in a table frame at least as wide as that table's
 * columns need side by side. Elsewhere the stage and count sit under the
 * name, and the rest of those columns is hidden. rem in a container query is
 * the root's font size, so at a reader's larger text on a tablet they fold
 * back under the name, as on a phone, instead of pushing the table past its
 * panel; and below 15rem (a 320px phone at 150%) DataTable stacks each row.
 * Each table has its own width, about 1.5rem over what its columns need at
 * their narrowest: Tracked here 20.5rem, the roster with counts 30.5rem, the
 * one without 21.4rem. One width for all hid Tracked here's method and
 * 30-day columns on a tablet at 125% text, where they fit. At the default
 * font a 640px screen's frame is over 34rem, so there nothing moves. */
/** `oneLine`: from what frame the stage under the name keeps one line. The
 * other two tables fit their labels in any frame too wide to stack. The
 * roster with counts sets none: folded, its only other column is the date,
 * which never wraps, so the name's column takes the rest of the frame and the
 * pill wraps only where its line doesn't fit, in whatever font draws it. A cut
 * at 17.75rem, measured in Inter, still held a label like "Complete (8 787s,
 * May 2026)" to one line in DejaVu Sans, a fallback that is wider, and set that
 * roster 3px past a 360px phone's frame. */
const FIT = {
  tracked: {
    beside: "hidden sm:@min-[22rem]:table-cell",
    under: "sm:@min-[22rem]:hidden",
    oneLine: "@min-[15rem]:whitespace-nowrap",
  },
  counts: {
    beside: "hidden sm:@min-[32rem]:table-cell",
    under: "sm:@min-[32rem]:hidden",
    oneLine: "",
  },
  plain: {
    beside: "hidden sm:@min-[23rem]:table-cell",
    under: "sm:@min-[23rem]:hidden",
    oneLine: "@min-[15rem]:whitespace-nowrap",
  },
} as const;
type Fit = (typeof FIT)[keyof typeof FIT];

type StageInfo = ReturnType<typeof factsStage>;

/** A stage pill in a roster. It may take two lines where its column is
 * narrow, but as one box (a wrapping inline pill drew each line as its own
 * strip of highlight) and, beside the name, only before its scope:
 * "Complete" over "(first eight 787s)", where free to wrap anywhere it took more
 * lines. Under the name a stacked row at large text can be narrower than the
 * scope, so there it may wrap at any space. Its label as
 * one line was what set the roster wider than a 320px phone's panel, cutting
 * off the "As of" date. */
function RosterStagePill({ info, beside = false }: { info: StageInfo; beside?: boolean }) {
  const scoped = info.label.startsWith(`${info.stage} (`);
  const label =
    beside && scoped
      ? `${keepTogether(info.stage)} ${keepTogether(info.label.slice(info.stage.length + 1))}`
      : beside
        ? keepTogether(info.label)
        : info.label;
  return (
    <Pill tone={stageTone(info.stage)} wrap="box">
      {label}
    </Pill>
  );
}

const keepTogether = (words: string) => words.replace(/ /g, "\u00a0");

/** Where the status column is hidden the stage sits under the airline's name.
 * As a third column it left the figures 79px on a 360px phone, and cut them
 * off. Its words are real text: drawn by the stylesheet, a phone's
 * find-in-page could not find "Installing". Where its table has room
 * (FIT's oneLine) the pill keeps one line, as it always did; only narrower,
 * or stacked at a large text size, does it wrap. */
function StageUnderName({ info, fit }: { info: StageInfo; fit: Fit }) {
  return (
    <span className={`mt-1.5 block ${fit.oneLine} ${fit.under}`}>
      <RosterStagePill info={info} />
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
    const sum = published;
    return (
      <>
        {fmt(sum.count)}
        {/* Short lines, as the cell above it stacks: as one run it was a
            single long line reaching far left of the column at 1280px. */}
        <span className="block text-xs text-muted text-balance">{typeSumParts(sum)}</span>
        <span className="block text-xs text-muted text-balance">per {sum.by}</span>
        <span className="block text-xs text-muted">
          <Dated text={ownCountAsOf(sum)} />
        </span>
      </>
    );
  }
  const { n, total, own } = rowLead(stat);
  const ourDate = ourCountDate(stat).replace(/^, /, "");
  // Short lines, as the airline's own figures above and below it stack.
  const credit = own && (
    <>
      <span className="block text-xs text-muted">per {cfg.shortName}</span>
      <span className="block text-xs text-muted">
        <Dated text={ownCountAsOf(own)} />
      </span>
      <span className="mt-1 block text-xs text-muted text-balance">{onOurList(stat)}</span>
      {ourDate && (
        <span className="block text-xs text-muted">
          <Dated text={ourDate} />
        </span>
      )}
    </>
  );
  if (shareIsPublishable(cfg, stat)) {
    return (
      <>
        <span className="whitespace-nowrap">
          {fmt(n)} of {fmt(total)}
        </span>{" "}
        <span className="text-muted">({pct(n, total)})</span>
        {credit}
      </>
    );
  }
  return (
    <>
      {fmt(n)}
      {credit}
    </>
  );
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
  // Apart, so the note never calls a publisher's report the airline's page.
  const ownFigure: string[] = [];
  const reportedFigure: string[] = [];
  for (const o of airlines) {
    const published = publishedCount(o.cfg, o.stat.starlink);
    if (published.basis !== "airline") continue;
    if (published.reportedBy) {
      reportedFigure.push(
        `${o.cfg.shortName}'s figure is its own count, as reported by ${published.reportedBy}, with its date. `
      );
    } else ownFigure.push(o.cfg.shortName);
  }
  const summed = airlines
    .filter((o) => publishedCount(o.cfg, o.stat.starlink).basis === "type-sum")
    .map((o) => o.cfg.shortName);
  const datesNote = figureDatesNote(airlines);
  const scopeNotes = [
    ...(datesNote ? [datesNote] : []),
    ...airlines.flatMap((o) => (o.scopeNote ? [o.scopeNote] : [])),
  ];
  return (
    <PageShell site={site} pageLinks={pageLinks} currentPath={currentPath}>
      <PageHeader
        title="Starlink Wi-Fi by airline"
        dek={`From finished fleets to airlines that picked another system. ${countingMethodSentences(airlines.map((o) => o.cfg))}`}
      />
      <Section title="Tracked here" wide>
        <DataTable>
          <thead>
            <tr>
              <Th>Airline</Th>
              <Th className={FIT.tracked.beside}>Status</Th>
              <Th className={FIT.tracked.beside}>Method</Th>
              <Th numeric>With Starlink</Th>
              <Th numeric className={FIT.tracked.beside}>
                Last 30 days
              </Th>
            </tr>
          </thead>
          <tbody>
            {trackedAirlineOrder(airlines).map((o) => (
              <tr key={o.cfg.code}>
                <Td className="wrap-break-word">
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
                      {o.cfg.shortName} Starlink Tracker&nbsp;→
                    </a>
                  )}
                  <StageUnderName info={trackedStage(o.cfg, o.stat)} fit={FIT.tracked} />
                </Td>
                {/* One line where the frame has room (24.2rem set so, against
                    20.5rem split): this table has no summaries to give it to. */}
                <Td className={`${FIT.tracked.beside} @min-[25.5rem]:whitespace-nowrap`}>
                  <RosterStagePill info={trackedStage(o.cfg, o.stat)} beside />
                </Td>
                <Td className={`${FIT.tracked.beside} text-secondary`}>{methodLabel(o.cfg)}</Td>
                {/* Wraps: a figure's source line alone is wider than a phone, and
                      a cell that could not wrap pushed the column off the panel. */}
                <Td numeric label="With Starlink" className="text-primary">
                  <EquippedCell o={o} />
                </Td>
                <Td numeric className={`${FIT.tracked.beside} text-secondary`}>
                  {(o.stat.installs30d ?? 0) > 0 ? `+${fmt(o.stat.installs30d ?? 0)}` : "–"}
                  {(o.stat.installs30d ?? 0) > 0 && rowLead(o.stat).own && (
                    <span className="block text-xs text-muted">on our list</span>
                  )}
                </Td>
              </tr>
            ))}
          </tbody>
        </DataTable>
        {(byType.length > 0 || scopeNotes.length > 0) && (
          <p className="mt-3 text-xs text-muted">
            {byType.length > 0 &&
              `${byType.join(" and ")} ${byType.length === 1 ? "is" : "are"} counted by aircraft type, so no fleet share is shown: adding up aircraft types is not a count of installs. `}
            {ownFigure.length > 0 &&
              `${ownFigure.join(" and ")}'s figure is the airline's own, with its date. `}
            {reportedFigure.join("")}
            {summed.length > 0 &&
              `${summed.join(" and ")}'s figure is our sum of the per-type counts its source gives, with their date. `}
            {scopeNotes.join(" ")}
          </p>
        )}
      </Section>

      <StatedCountsSection />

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
          <RosterTable entries={programmes} counts />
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

/** Whether the count's date is the row's own date, printed in the next
 * column. The count then prints no date of its own: the same day stood twice
 * side by side. */
const countDatedAsRow = (lead: LeadCount, entry: AirlineFactsEntry) =>
  lead.asOf === factsStamp(entry).date;

/** The airline's own count in the list, as its page sets it apart: the
 * figure, what it counts, whose count it is (the airline's, or the publisher
 * it came through), and its date where that is not the row's. A dash where
 * the entry holds none. */
function StatedCountCell({ entry }: { entry: AirlineFactsEntry }) {
  const lead = listedLead(entry);
  if (!lead) return <span className="text-muted">–</span>;
  return (
    <>
      {fmt(lead.count)}
      <span className="block text-xs text-muted whitespace-nowrap">{lead.counts}</span>
      {!lead.reportedBy && (
        <span className="block text-xs text-muted whitespace-nowrap">per {entry.shortName}</span>
      )}
      {!countDatedAsRow(lead, entry) && (
        <span className="block text-xs text-muted whitespace-nowrap">{ownCountAsOf(lead)}</span>
      )}
      {lead.reportedBy && (
        <span className="block text-xs text-muted text-balance">
          as reported by {lead.reportedBy}
        </span>
      )}
    </>
  );
}

/** Where the count column is hidden, as the status column is (FIT),
 * the figure sits under the airline's name: a third column left the summary a
 * few words wide on a phone. */
function CountUnderName({ entry, fit }: { entry: AirlineFactsEntry; fit: Fit }) {
  const lead = listedLead(entry);
  if (!lead) return null;
  const credit = [
    lead.reportedBy ? null : `per ${entry.shortName}`,
    countDatedAsRow(lead, entry) ? null : ownCountAsOf(lead),
  ]
    .filter(Boolean)
    .join(" ");
  const said = [credit, lead.reportedBy ? `as reported by ${lead.reportedBy}` : null]
    .filter(Boolean)
    .join(", ");
  return (
    <span className={`mt-1.5 block ${fit.under} text-primary`} data-roster-count="">
      {fmt(lead.count)} {lead.counts}{" "}
      <span className="text-xs text-muted">
        <Dated text={said} />
      </span>
    </span>
  );
}

function RosterTable({
  entries,
  counts = false,
}: {
  entries: AirlineFactsEntry[];
  /** A "With Starlink" column, for the airlines that have a programme. */
  counts?: boolean;
}) {
  const fit = counts ? FIT.counts : FIT.plain;
  return (
    <DataTable>
      <thead>
        <tr>
          <Th>Airline</Th>
          <Th className={fit.beside}>Status</Th>
          {counts && (
            <Th numeric className={fit.beside}>
              With Starlink
            </Th>
          )}
          <Th numeric>As of</Th>
        </tr>
      </thead>
      <tbody>
        {entries.map((e) => {
          const stamp = factsStamp(e);
          const lead = counts ? listedLead(e) : null;
          const dateNamed = lead !== null && !countDatedAsRow(lead, e);
          return (
            <tr key={e.slug}>
              {/* wrap-break-word: once the rows stack at large text on a
                  phone, one long word in a summary ("ShebaSkyConnect") was
                  wider than the row, and pushed the page sideways. */}
              <Td className="align-top wrap-break-word">
                <a
                  href={`/airlines/${e.slug}`}
                  className="text-primary hover:text-accent transition-colors"
                >
                  {e.name}
                </a>
                <StageUnderName info={factsStage(e)} fit={fit} />
                {counts && <CountUnderName entry={e} fit={fit} />}
                {/* Under the name at every width: as its own column it was
                      hidden on phones, so no phone row said whether Wi-Fi is free.
                      Whole, not clamped: most summaries end on the price. */}
                <span className="mt-1 block text-secondary" data-roster-summary="">
                  {e.summary}
                </span>
              </Td>
              <Td className={`${fit.beside} align-top`}>
                <RosterStagePill info={factsStage(e)} beside />
              </Td>
              {/* Padded: the cells have none, and a dash sat against the date. */}
              {counts && (
                <Td numeric className={`${fit.beside} align-top text-primary pl-3 pr-3`}>
                  <StatedCountCell entry={e} />
                </Td>
              )}
              {/* Stacked, the headings are hidden: a row that names its date
                  ("updated") needs no "As of" over it. */}
              <Td
                numeric
                label={dateNamed ? undefined : "As of"}
                className="align-top whitespace-nowrap text-muted"
              >
                {/* Two dates in one row: the count's says "as of", so this
                      one says what it is, the entry's newest fact. */}
                {dateNamed && (
                  <span className="block text-xs" data-row-date-label="">
                    {stamp.label}
                  </span>
                )}
                {formatFactDate(stamp.date)}
              </Td>
            </tr>
          );
        })}
      </tbody>
    </DataTable>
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
 * whose each figure is, of which date, and what the airline's counts. Under a
 * chart's figure the line above it (ChartLeadLine) has said whose that is. */
function OwnFigureNote({
  cfg,
  entry,
  ours,
}: { cfg: AirlineConfig; entry: AirlineFactsEntry; ours: boolean }) {
  const own = entry.ownFigure;
  const fact = own ? heldFact(entry, own.source) : null;
  if (!own || !fact) return null;
  const stamp = factStamp(fact);
  return (
    <p className="text-sm text-secondary leading-relaxed mb-2" data-own-figure="">
      {ours && <>This is our count today{checkedPlaneByPlane(cfg) ? ", plane by plane" : ""}. </>}
      The “{own.words}” above is {own.owner}'s own figure, {stamp.label}{" "}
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
  flightBox,
  today,
  pageLinks,
  currentPath,
}: {
  site: SiteConfig;
  overview: AirlineOverview;
  /** The request's UTC day (YYYY-MM-DD): what the figure's age is told from. */
  today?: string;
  /** Dated, sourced milestones for this airline (rollout-facts entry). */
  facts?: AirlineFactsEntry | null;
  /** Set where the hub answers this airline's flights and it has no site of
   * its own to send the reader to. */
  flightBox?: FlightBox | null;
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
  const lead = rowLead(stat);
  return (
    <PageShell site={site} pageLinks={pageLinks} currentPath={currentPath}>
      {/* The page opens with the answer, then what the airline has said, dated.
          Our own phase note moves down beside the by-type table it is derived with. */}
      <PageHeader
        title={trackedHeadline(cfg, stat, facts) ?? `${cfg.name} Starlink Wi-Fi`}
        // Where the page's own count card follows (showBlended), that card is
        // the figure: two numbers at the top would be one too many.
        figure={showBlended ? null : leadFigure(facts, today)}
        answer={facts ? freeLine(facts) : null}
        dek={facts?.summary ?? cfg.rollout.phaseNote}
      >
        {facts && <NewestSource entry={facts} figure={!showBlended} />}
      </PageHeader>
      {flightBox && <FlightBoxPanel site={site} box={flightBox} />}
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
              unit={`of ${fmt(lead.total)} aircraft · ${pct(lead.n, lead.total)}`}
            >
              {fmt(lead.n)}
            </StatValue>
          )}
          {showBlended && (
            <ChartLeadLine
              cfg={cfg}
              stat={stat}
              className="text-sm text-secondary leading-relaxed mb-2"
            />
          )}
          {showBlended && facts && <OwnFigureNote cfg={cfg} entry={facts} ours={!lead.own} />}
          {showBlended && overview.scopeNote && (
            <p className="text-xs text-muted mb-2">{overview.scopeNote}</p>
          )}
          {fleet === 0 && <p className="text-sm text-muted">No per-aircraft data yet.</p>}
          {phases && <PhaseTable phases={phases} heading />}
          {showBlended && (stat.installs30d ?? 0) > 0 && (
            <div className="text-xs text-secondary mb-1">{recentInstallsText(stat)}</div>
          )}
          <p className="text-sm text-muted leading-relaxed mt-3">
            {checkedPlaneByPlane(cfg)
              ? `Counted plane by plane, from our checks of ${cfg.verifySite} and a community fleet sheet.`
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
      {flightBox && <ClientScriptTag name="hub" />}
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

/**
 * "We can't check single Emirates flights.": under the summary of an airline
 * that flies or installs Starlink and whose flights the hub's lookup doesn't
 * answer, since the menu's "Check a flight" and the links below it read as if
 * it did. Kept out of the summary, which search results show. Null where
 * there is a check, and where nothing flies.
 */
export function noFlightCheckLine(entry: AirlineFactsEntry): string | null {
  if (rolloutTally([entry]).flying === 0) return null;
  if (hubLookupAirlines().some((a) => a.iata === entry.iata)) return null;
  // A group's page speaks for each of its airlines, and none has a check.
  const airline = entry.brandCodes
    ? entry.name.replace(/ \(.*\)$/, "")
    : (entry.titleName ?? entry.shortName);
  const answered = qatarOperatedNumbers(entry.iata);
  return answered
    ? `We can check ${answered}, but no other ${airline} flight.`
    : `We can't check single ${airline} flights.`;
}

export function AirlineFactsPage({
  site,
  entry,
  trackedLinks,
  flightBox,
  today,
  pageLinks,
  currentPath,
}: {
  site: SiteConfig;
  entry: AirlineFactsEntry;
  /** The request's UTC day (YYYY-MM-DD): what the figure's age is told from. */
  today?: string;
  trackedLinks: TrackedLink[];
  /** Set where the hub answers this airline's flights. */
  flightBox?: FlightBox | null;
  pageLinks?: Link[];
  currentPath?: string;
}) {
  const rowIds = brandFactIds(entry);
  const noCheck = noFlightCheckLine(entry);
  return (
    <PageShell site={site} pageLinks={pageLinks} currentPath={currentPath}>
      <PageHeader
        title={factsHeadline(entry)}
        figure={leadFigure(entry, today)}
        dek={
          noCheck ? (
            <>
              {entry.summary} {noCheck}
            </>
          ) : (
            entry.summary
          )
        }
      />
      {flightBox && <FlightBoxPanel site={site} box={flightBox} />}
      <GroupBrandsPanel entry={entry} rowIds={rowIds} />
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
        <FactsList
          entry={entry}
          timelineHref={hubTimelineHref(site, entry)}
          heading
          rowIds={rowIds}
        />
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
      {flightBox && <ClientScriptTag name="hub" />}
    </PageShell>
  );
}
