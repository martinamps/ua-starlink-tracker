/**
 * The hub's /timeline: every hub airline's dated Starlink facts in one feed,
 * newest first, grouped by month, each naming its airline. Built only from
 * rollout-facts entries — the same dated, sourced claims the /airlines pages
 * print — plus the ones those pages drop: a superseded fact leaves the airline
 * page so two answers never sit side by side, and this page is where its dated
 * record stays, marked, with a link to the entry that replaced it.
 *
 * `?airline=<slug>` narrows the same feed to one airline (the airline pages
 * link there); it is canonical to /timeline and not indexed.
 *
 * Undated facts (an evergreen page, `accessed` only) have no date to sit at,
 * so they stay on the airline pages alone.
 */

import { passedGoalNote } from "../airlines/fact-goal";
import type { SiteConfig } from "../airlines/registry";
import {
  type AirlineFactsEntry,
  type RolloutFact,
  replacingFact,
  rolloutTally,
} from "../airlines/rollout-facts";
import { factsStage } from "./atoms";
import { Chip, LINK, PageHeader, PageShell, Section } from "./layout";
import type { Link } from "./layout";
import { fmt, longSourceDate, monthYear, shortDate } from "./ui/format";
import { Pill } from "./ui/tone";

type DatedRolloutFact = RolloutFact & { asOf: string };

export interface HubTimelineAirline {
  entry: AirlineFactsEntry;
  /** Newest first; same-day facts keep the file's order. */
  facts: DatedRolloutFact[];
}

/** One row of the feed. `anchor` is the row's id, stable while the fact's
 * airline, date and place among that day's facts stay put. */
export interface HubTimelineRow {
  entry: AirlineFactsEntry;
  fact: DatedRolloutFact;
  anchor: string;
  /** The row of the fact that replaced this one, for a superseded fact. */
  replacedBy?: { anchor: string; asOf: string };
}

const isDated = (f: RolloutFact): f is DatedRolloutFact => Boolean(f.asOf);

/** "Sep 21, 2026", or "Sep 2026" where the source gives only the month: never
 * a day the source doesn't give. */
export const factDate = (asOf: string) =>
  /^\d{4}-\d{2}$/.test(asOf) ? monthYear(asOf) : shortDate(asOf);

/** The airlines with at least one dated fact, the one most recently dated
 * first. "YYYY-MM" sorts before every day of its month, which is the honest
 * place for a month-precision claim: no later than the month began. */
export function hubTimelineAirlines(entries: readonly AirlineFactsEntry[]): HubTimelineAirline[] {
  return entries
    .map((entry) => ({
      entry,
      facts: entry.facts
        .filter(isDated)
        .map((f, i) => ({ f, i }))
        .sort((a, b) => b.f.asOf.localeCompare(a.f.asOf) || a.i - b.i)
        .map(({ f }) => f),
    }))
    .filter((a) => a.facts.length > 0)
    .sort(
      (a, b) =>
        b.facts[0].asOf.localeCompare(a.facts[0].asOf) || a.entry.name.localeCompare(b.entry.name)
    );
}

/** The newest date on the page, for its lastmod. */
export const hubTimelineLatest = (airlines: readonly HubTimelineAirline[]): string | undefined =>
  airlines[0]?.facts[0]?.asOf;

/** Every airline's facts as one feed, newest first; one day's facts by airline
 * name, then in the file's order. */
export function hubTimelineRows(airlines: readonly HubTimelineAirline[]): HubTimelineRow[] {
  const rows: HubTimelineRow[] = [];
  for (const { entry, facts } of airlines) {
    const anchors = new Map<RolloutFact, string>();
    const seen = new Map<string, number>();
    for (const f of entry.facts.filter(isDated)) {
      const n = (seen.get(f.asOf) ?? 0) + 1;
      seen.set(f.asOf, n);
      anchors.set(f, `${entry.slug}-${f.asOf}${n > 1 ? `-${n}` : ""}`);
    }
    for (const fact of facts) {
      const by = fact.superseded ? replacingFact(entry, fact) : null;
      const byAnchor = by ? anchors.get(by) : undefined;
      rows.push({
        entry,
        fact,
        anchor: anchors.get(fact) as string,
        ...(by?.asOf && byAnchor ? { replacedBy: { anchor: byAnchor, asOf: by.asOf } } : {}),
      });
    }
  }
  return rows
    .map((r, i) => ({ r, i }))
    .sort(
      (a, b) =>
        b.r.fact.asOf.localeCompare(a.r.fact.asOf) ||
        a.r.entry.name.localeCompare(b.r.entry.name) ||
        a.i - b.i
    )
    .map(({ r }) => r);
}

/** Rows by the month their date falls in, newest month first. */
function byMonth(
  rows: readonly HubTimelineRow[]
): Array<{ month: string; rows: HubTimelineRow[] }> {
  const out: Array<{ month: string; rows: HubTimelineRow[] }> = [];
  for (const row of rows) {
    const month = row.fact.asOf.slice(0, 7);
    const last = out.at(-1);
    if (last?.month === month) last.rows.push(row);
    else out.push({ month, rows: [row] });
  }
  return out;
}

/** The page's opening sentence: where the hub's airlines stand, counted over
 * the same roster and by the same rule as the hub home, dated by the newest
 * fact on the page (an undated fact dates nothing, so that is the roster's
 * newest too). */
export function hubTimelineOpening(
  roster: readonly AirlineFactsEntry[],
  airlines: readonly HubTimelineAirline[]
): string | null {
  const newest = hubTimelineLatest(airlines);
  if (!newest) return null;
  const t = rolloutTally(roster);
  const parts = [
    `${t.flying} of the ${t.total} airlines we follow fly Starlink Wi-Fi or are installing it`,
    t.announced > 0 && `${t.announced} more have announced it`,
    t.trial > 0 && `${t.trial} ${t.trial === 1 ? "is trialling" : "are trialling"} it`,
    t.notStarlink > 0 && `${t.notStarlink} have no Starlink program`,
  ].filter((p): p is string => Boolean(p));
  const list =
    parts.length > 1 ? `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}` : parts[0];
  return `As of ${longSourceDate(newest)}, the date of our newest airline source, ${list}.`;
}

const ENTRY = "grid gap-x-6 gap-y-1 py-4 first:pt-0 last:pb-0 sm:grid-cols-[8rem_1fr] scroll-mt-20";
const OUTBOUND = "underline decoration-dotted underline-offset-2 hover:text-accent";

function FactSource({ fact }: { fact: RolloutFact }) {
  return (
    <p className="mt-1 text-xs text-muted">
      Source:{" "}
      <a href={fact.source.url} target="_blank" rel="noopener noreferrer" className={OUTBOUND}>
        {fact.source.label}
      </a>
      {fact.source.mirror && (
        <>
          {" · "}
          <a
            href={fact.source.mirror}
            target="_blank"
            rel="noopener noreferrer"
            className={OUTBOUND}
          >
            archived copy
          </a>
        </>
      )}
    </p>
  );
}

export function FactEntry({ row, filtered }: { row: HubTimelineRow; filtered: boolean }) {
  const { entry, fact, replacedBy } = row;
  const stage = factsStage(entry).stage;
  // Ours, so below the source: what is held since a date the fact names.
  const passed = passedGoalNote(fact);
  return (
    <li id={row.anchor} className={ENTRY} data-superseded={fact.superseded ? "true" : undefined}>
      <time dateTime={fact.asOf} className="text-sm text-muted tabular-nums">
        {factDate(fact.asOf)}
      </time>
      <div>
        <p className="mb-1 flex flex-wrap items-center gap-2 text-sm">
          {filtered ? (
            <span className="font-semibold text-primary">{entry.name}</span>
          ) : (
            <a href={`/airlines/${entry.slug}`} className={`font-semibold ${LINK}`}>
              {entry.name}
            </a>
          )}
          {entry.status === "not_starlink" && (
            <Pill tone="neutral" wrap>
              {stage}
            </Pill>
          )}
          {fact.topic && (
            <Pill tone="neutral" wrap>
              {fact.topic}
            </Pill>
          )}
          {fact.superseded && (
            <Pill tone="neutral" wrap>
              Replaced
            </Pill>
          )}
        </p>
        <p className={`text-sm ${fact.superseded ? "text-muted" : "text-secondary"}`}>
          {fact.fact}
        </p>
        {fact.superseded && (
          <p className="mt-1 text-xs text-muted" data-replaced-by={replacedBy?.anchor}>
            {replacedBy ? (
              <>
                Replaced by{" "}
                <a href={`#${replacedBy.anchor}`} className={LINK}>
                  {entry.shortName}'s {factDate(replacedBy.asOf)} entry
                </a>
                .
              </>
            ) : (
              <>A later fact of {entry.shortName}'s replaced it.</>
            )}
          </p>
        )}
        <FactSource fact={fact} />
        {passed && (
          <p className="mt-1 text-sm text-secondary" data-date-passed="">
            {passed}
          </p>
        )}
      </div>
    </li>
  );
}

interface HubTimelinePageProps {
  site: SiteConfig;
  airlines: HubTimelineAirline[];
  /** Every airline the hub follows, the ones with no dated fact included: the
   * opening counts these, and names those that have no row here. */
  roster: AirlineFactsEntry[];
  /** Set when the feed is narrowed to one airline (`?airline=`). */
  only?: AirlineFactsEntry;
  pageLinks?: Link[];
  currentPath?: string;
}

export default function HubTimelinePage({
  site,
  airlines,
  roster,
  only,
  pageLinks,
  currentPath,
}: HubTimelinePageProps) {
  const shown = only ? airlines.filter((a) => a.entry.slug === only.slug) : airlines;
  const rows = hubTimelineRows(shown);
  const months = byMonth(rows);
  const undated = roster.filter((e) => !airlines.some((a) => a.entry.slug === e.slug));
  const replaced = rows.filter((r) => r.fact.superseded).length;
  const replacedLine =
    replaced > 0
      ? ` ${fmt(replaced)} ${replaced === 1 ? "was" : "were"} later replaced; ${replaced === 1 ? "it stays" : "they stay"} here, marked, with a link to the entry that replaced ${replaced === 1 ? "it" : "each"}.`
      : "";
  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        title={only ? `${only.shortName} Starlink timeline` : "Starlink timeline by airline"}
        answer={only ? undefined : hubTimelineOpening(roster, airlines)}
        dek={
          only ? (
            <>
              Every dated fact we hold for {only.name}, newest first, each with the date its source
              gives and a link to that source.{replacedLine}{" "}
              <a href="/timeline" className={LINK}>
                All airlines →
              </a>
            </>
          ) : (
            <>
              {fmt(rows.length)} dated facts from {fmt(shown.length)} airlines, newest first, each
              with the date its source gives and a link to that source.{replacedLine}
              {undated.length > 0 && (
                <>
                  {" "}
                  {undated.length === 1
                    ? "One airline we follow"
                    : `${fmt(undated.length)} airlines we follow`}{" "}
                  rest only on sources that carry no date, so{" "}
                  {undated.length === 1 ? "it has" : "they have"} no entry here:{" "}
                  {undated.map((e, i) => (
                    <span key={e.slug} data-undated={e.slug}>
                      {i > 0 && (i === undated.length - 1 ? " and " : ", ")}
                      <a href={`/airlines/${e.slug}`} className={LINK}>
                        {e.name}
                      </a>
                    </span>
                  ))}
                  .
                </>
              )}
            </>
          )
        }
      />

      <Section title="Months">
        <ul className="flex flex-wrap gap-2">
          {months.map(({ month, rows: r }) => (
            <li key={month}>
              <Chip href={`#m-${month}`} size="sm">
                {monthYear(month)}
                <span className="ml-1.5 text-muted tabular-nums">{fmt(r.length)}</span>
              </Chip>
            </li>
          ))}
        </ul>
      </Section>

      {months.map(({ month, rows: r }) => (
        <Section key={month} id={`m-${month}`} className="scroll-mt-20" title={monthYear(month)}>
          <ol className="divide-y divide-[var(--color-border)]">
            {r.map((row) => (
              <FactEntry key={row.anchor} row={row} filtered={Boolean(only)} />
            ))}
          </ol>
        </Section>
      ))}

      {only && (
        <p className="mx-auto max-w-3xl px-4 text-sm">
          <a href={`/airlines/${only.slug}`} className={LINK}>
            {only.shortName} Starlink status today →
          </a>
        </p>
      )}
    </PageShell>
  );
}
