import React from "react";
import { type SiteConfig, programmeExclusionCaveat, siteAirline } from "../airlines/registry";
import {
  type RolloutTimeline,
  type TimelineSource,
  type TimelineTarget,
  formatFactDate,
  rolloutTimeline,
} from "../airlines/rollout-facts";
import { deadlinePassed } from "../utils/deadline";
import type { InstallRateStats } from "../utils/install-rate";
import { CumulativeInstallsChart, PaceBullets } from "./charts/cumulative-installs";
import { closingTargets, nearestPaceGap, paceWindowSpan } from "./charts/rollout-math";
import { whenAnswer } from "./install-rate-page";
import type { Link } from "./layout";
import { LINK, PageHeader, PageShell, Section, StatInline, WRAP_AT_LARGE_TEXT } from "./layout";
import type { MonthSummary } from "./month-account-links";
import { OwnResultSource } from "./own-result-source";
import { quietListSentence } from "./quiet-list";
import { standingSentence } from "./target-words";
import { yearLinkLabel, yearPath } from "./timeline-year-page";
import { fmt, longSourceDate, pct } from "./ui/format";

/** The /timeline handler 404s for an airline without a timeline, the same
 * content gate /methodology uses. */
export function hasTimeline(code: string): boolean {
  return rolloutTimeline(code) !== null;
}

export function getTimeline(code: string): RolloutTimeline | null {
  return rolloutTimeline(code);
}

/** The source's own dateline shows only where it isn't the date beside it
 * (a target's statement date, or a milestone reported after the fact). */
const SourceLine = ({
  source,
  date,
  children,
}: { source: TimelineSource; date?: string; children?: React.ReactNode }) => (
  <p className="mt-1 text-xs text-muted">
    Source:{" "}
    <a
      href={source.url}
      target="_blank"
      rel="noopener noreferrer"
      className="underline decoration-dotted underline-offset-2 hover:text-accent"
    >
      {source.label}
    </a>
    {source.published !== date && `, ${formatFactDate(source.published)}`}
    {children}
  </p>
);

/** The stated count a row repeats, where it is one we count toward. */
const countedTarget = (t: TimelineTarget, stats: InstallRateStats) =>
  stats.projections.find((x) => x.target.label === t.counted && x.target.deadline === t.by);

/** What a passed row says of itself: our count for its day where the row is
 * a target we count toward (the stored one, or a read-back said as one) or
 * names a part of the fleet the year's stored list counts (`listed`), and
 * plainly that we hold none where it is neither. */
export function passedTargetLine(
  t: TimelineTarget,
  stats: InstallRateStats,
  shortName: string,
  listed: number | null = null
): string {
  if (t.part && listed !== null) {
    return `Our count of ${t.part.noun} with Starlink stood at ${fmt(listed)} on ${formatFactDate(t.by)}.`;
  }
  const p = countedTarget(t, stats);
  return (p && standingSentence(p, shortName)) ?? "We hold no count of our own for this target.";
}

const ENTRY = "grid gap-x-6 gap-y-1 py-4 first:pt-0 last:pb-0 sm:grid-cols-[8rem_1fr]";

interface TimelinePageProps {
  site: SiteConfig;
  stats: InstallRateStats;
  asOfDate: string;
  accent: string;
  /** Finished months with an account (/timeline/{YYYY-MM}), oldest first. */
  accountMonths?: MonthSummary[];
  /** Years with a page of their own (/timeline/{YYYY}), oldest first. */
  accountYears?: number[];
  /** Our count on a passed row's day of the part of the fleet it names, from
   * the list stored as that year closed; null where none is stored. */
  partCount?: (t: TimelineTarget) => number | null;
  pageLinks?: Link[];
  currentPath?: string;
}

export default function TimelinePage({
  site,
  stats,
  asOfDate,
  accent,
  accountMonths,
  accountYears = [],
  partCount,
  pageLinks,
  currentPath,
}: TimelinePageProps) {
  const cfg = siteAirline(site);
  const timeline = rolloutTimeline(cfg.code) as RolloutTimeline;
  const gap = nearestPaceGap(stats);
  const caveat = programmeExclusionCaveat(cfg.code);
  const showPace = site.features.installRatePage && stats.months.length > 0;
  // The sentence that opens /install-rate, from the stats the chart below
  // draws its dashed line from: one pace, so the two cannot name two months.
  const when = whenAnswer({ code: cfg.code, shortName: cfg.shortName, stats });
  // A stated date leaves "What's next" the instant its last day is over.
  const ahead = timeline.targets.filter((t) => !deadlinePassed(t.by, stats.asOfMs));
  const passed = timeline.targets.filter((t) => deadlinePassed(t.by, stats.asOfMs));
  const exclusion = caveat && (
    <p className="mt-4 text-sm text-secondary leading-relaxed">
      {caveat.text}
      {caveat.report && (
        <>
          {" "}
          <a
            href={caveat.report.url}
            target="_blank"
            rel="noopener noreferrer"
            className="underline decoration-dotted underline-offset-2 hover:text-accent"
          >
            {caveat.report.label}
          </a>
        </>
      )}
    </p>
  );
  const links = [
    ...(site.features.fleetPage ? [{ href: "/fleet", label: "Fleet" }] : []),
    ...(site.features.checkFlightPage ? [{ href: "/check-flight", label: "Check a flight" }] : []),
    ...(showPace ? [{ href: "/install-rate", label: "Install pace" }] : []),
    ...[...accountYears].reverse().map((y) => ({ href: yearPath(y), label: yearLinkLabel(y) })),
  ];

  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        title={<>{cfg.shortName} Starlink rollout timeline</>}
        dek={
          <>
            <StatInline n={stats.equipped} /> of <StatInline n={stats.total} /> {cfg.shortName}{" "}
            aircraft{stats.rosterDisagrees ? "" : ` (${pct(stats.equipped, stats.total)})`} have
            Starlink as of {asOfDate}.{when && <> {when.dek}</>}
          </>
        }
      >
        {links.length > 0 && (
          <p className="flex flex-wrap justify-center gap-x-2 text-sm">
            {links.map((l, i) => (
              <React.Fragment key={l.href}>
                {i > 0 && (
                  <span className="text-muted" aria-hidden="true">
                    ·
                  </span>
                )}
                <a href={l.href} className="text-accent hover:underline">
                  {l.label}
                </a>
              </React.Fragment>
            ))}
          </p>
        )}
      </PageHeader>

      {stats.months.length >= 2 && (
        <Section
          title="Progress"
          dek={
            stats.paceMonthly !== null ? (
              <>
                About <StatInline n={Math.round(stats.paceMonthly)} /> installs a month (
                {paceWindowSpan(stats)}).
                {stats.quietSince && ` ${quietListSentence(stats.quietSince)}`}
              </>
            ) : undefined
          }
        >
          <CumulativeInstallsChart
            stats={stats}
            accent={accent}
            airlineName={cfg.name}
            milestones={timeline.milestones}
          />
          {(gap || closingTargets(stats).length > 0) && (
            <div className="mt-6 border-t border-subtle pt-5">
              <PaceBullets stats={stats} accent={accent} />
            </div>
          )}
        </Section>
      )}

      {accountMonths && accountMonths.length > 0 && (
        <Section
          title="Month by month"
          dek={`Each finished month: the ${cfg.shortName} aircraft we listed with Starlink, by type, the firsts, and the pace against the targets below.`}
        >
          <ul className="divide-y divide-[var(--color-border)]">
            {[...accountMonths].reverse().map((m) => (
              <li
                key={m.month}
                className={`flex items-baseline justify-between gap-3 py-2 first:pt-0 last:pb-0 ${WRAP_AT_LARGE_TEXT}`}
              >
                <a href={`/timeline/${m.month}`} className={LINK}>
                  {longSourceDate(m.month)}
                </a>
                <span className="text-sm text-secondary tabular-nums">
                  {fmt(m.listed)} aircraft listed
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title="Milestones">
        <ol className="divide-y divide-[var(--color-border)]">
          {timeline.milestones.map((m) => (
            <li key={m.date} className={ENTRY}>
              <time dateTime={m.date} className="text-sm text-muted tabular-nums">
                {formatFactDate(m.date)}
              </time>
              <div>
                <h3 className="font-display text-base text-primary">{m.title}</h3>
                <p className="mt-0.5 text-sm text-secondary">{m.fact}</p>
                <SourceLine source={m.source} date={m.date} />
              </div>
            </li>
          ))}
        </ol>
      </Section>

      {passed.length > 0 && (
        <Section
          title="Target dates that have passed"
          dek={
            <>
              {cfg.shortName}'s stated targets whose dates are over. Whether each was met is the
              airline's to say; where we count toward one, the count we stored at the end of its day
              is beside it, or, where we stored none, a figure read back from today's list and said
              as one.
            </>
          }
        >
          <ol className="divide-y divide-[var(--color-border)]">
            {passed.map((t) => {
              const own = countedTarget(t, stats)?.target.ownResult;
              return (
                <li key={`${t.by}-${t.fact}`} className={ENTRY}>
                  <time dateTime={t.by} className="text-sm text-muted">
                    {t.when}
                  </time>
                  <div>
                    <p className="text-sm text-primary">{t.fact}</p>
                    <p className="mt-0.5 text-sm text-secondary">
                      {passedTargetLine(t, stats, cfg.shortName, partCount?.(t) ?? null)}
                    </p>
                    <SourceLine source={t.source}>
                      {own && <OwnResultSource airline={cfg.shortName} own={own} />}
                    </SourceLine>
                  </div>
                </li>
              );
            })}
          </ol>
          {ahead.length === 0 && exclusion}
        </Section>
      )}

      {ahead.length > 0 && (
        <Section
          title="What's next"
          dek={<>{cfg.shortName}'s stated targets. Dates are the airline's, not ours.</>}
        >
          <ol className="divide-y divide-[var(--color-border)]">
            {ahead.map((t) => (
              <li key={`${t.by}-${t.fact}`} className={ENTRY}>
                <time dateTime={t.by} className="text-sm text-muted">
                  {t.when}
                </time>
                <div>
                  <p className="text-sm text-primary">{t.fact}</p>
                  <SourceLine source={t.source} />
                </div>
              </li>
            ))}
          </ol>
          {exclusion}
        </Section>
      )}
    </PageShell>
  );
}
