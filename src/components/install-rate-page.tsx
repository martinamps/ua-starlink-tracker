import type React from "react";
import { partlyByType } from "../airlines/published-count";
import { AIRLINES, type SiteConfig, programmeExclusionCaveat } from "../airlines/registry";
import { formatFactDate, rolloutTimeline } from "../airlines/rollout-facts";
import type { AirlineChartCount } from "../database/roster";
import {
  type InstallRateStats,
  MIN_PROJECTED_PACE,
  PACE_ERROR,
  type TargetProjection,
  type TargetVerdict,
} from "../utils/install-rate";
import {
  CumulativeInstallsChart,
  MonthlyInstallsBars,
  PaceBullets,
} from "./charts/cumulative-installs";
import {
  closingTargets,
  lateListingSentence,
  listingsOutrunCount,
  measuredPaceText,
  nearestPaceGap,
  paceCondition,
  paceWindowSpan,
  paceWindowText,
  projectedWords,
} from "./charts/rollout-math";
import { type CiteStat, CiteThis } from "./cite-this";
import type { Link } from "./layout";
import {
  EYEBROW,
  PANEL,
  PageHeader,
  PageShell,
  SECTION,
  StatInline,
  WRAP_AT_LARGE_TEXT,
} from "./layout";
import { MonthAccountLinks, type MonthSummary } from "./month-account-links";
import { OwnResultSource } from "./own-result-source";
import { quietListSentence } from "./quiet-list";
import {
  byDay,
  citedStanding,
  deadlineWords,
  reachedSince,
  standingSentence,
  stoodAtDeadline,
  storedDeadlineTarget,
} from "./target-words";
import { fmt, pct, probLabel } from "./ui/format";
import { Pill, type Tone } from "./ui/tone";

export interface AirlineInstallRate {
  code: string;
  name: string;
  shortName: string;
  accentColor: string;
  statusLabel: string;
  phaseNote: string;
  /** THIS airline's own data-freshness date. Per airline, not per page: the
   * hub renders several tenants at once and each carries its own stamp. */
  asOfDate: string;
  /** What the count is of: "United Airlines aircraft", "Alaska and Hawaiian
   * Airbus aircraft", "Alaska-operated aircraft". */
  noun: string;
  /** The tenant's own page, where the count spans a partner known by aircraft
   * type: the count's two parts, each named for what it is. */
  headlineParts?: string | null;
  /** The hub's page, while the airline's own chart leads the aircraft it
   * operates (rowLead): the section opens with that figure, ours after it. */
  chartLead?: { own: AirlineChartCount; ours: string; withPartners: string | null } | null;
  stats: InstallRateStats;
}

interface InstallRatePageProps {
  site: SiteConfig;
  airlines: AirlineInstallRate[];
  /** Hub: the airlines the sections cover, "United and Alaska". */
  pacedNames?: string;
  /** Hub: the by-type airlines that get no section, and why, as one sentence. */
  leftOut?: string | null;
  pageLinks?: Link[];
  currentPath?: string;
  cite?: CiteStat | null;
  /** Finished months with an account (/timeline/{YYYY-MM}), oldest first. */
  accountMonths?: MonthSummary[];
}

const VERDICT_TONE: Record<TargetVerdict, { label: string; tone: Tone }> = {
  reached: { label: "Reached", tone: "success" },
  on_track: { label: "On track", tone: "success" },
  // The target's date falls among the months our pace spans.
  too_close: { label: "Too close to call", tone: "warn" },
  behind: { label: "Behind pace", tone: "danger" },
  no_data: { label: "Too early to call", tone: "warn" },
  // No verdict on the airline: the row says what our count was on the day, and
  // when our count got there since, which is no word on when the airline did.
  date_passed: { label: "Date passed", tone: "neutral" },
};

/** A share of the fleet whose day is over, reached on the airline's own chart
 * and not yet against the larger fleet its statement implies: both are given,
 * each with its fleet and its day. The chart leaves out aircraft that get no
 * Wi-Fi, so it can print "50%" on the day our row still says "11 to go". Null
 * where the two agree. */
function shareOnOwnChart(p: TargetProjection): string | null {
  const share = p.target.fractionOfTracked;
  const { chart, equipped, total } = p.scope;
  if (!p.over || !chart || !share || !p.derivedFromStated || p.remaining === 0) return null;
  if (total <= 0 || equipped / total < share) return null;
  const onChart = `${pct(equipped, total)} of the ${fmt(total)} aircraft on ${chart.per}'s own chart of ${formatFactDate(chart.asOf)}`;
  return `${onChart} · ${fmt(p.remaining)} short of ${probLabel(share)} if the fleet is ${fmt(p.derivedFrom ?? 0)}, as ${chart.per}'s figures of ${formatFactDate(p.target.statedOn)} imply`;
}

/** Months of ours are never stated flat: they are the measured pace carried
 * forward, so the pace and the months it was measured over sit beside it.
 * Once the target's day is over the row gives our count for that day (the
 * stored one, or a read-back said as one) and how far it was from the
 * target, in place of a date still "due". */
export function targetStatus(
  p: TargetProjection,
  stats: InstallRateStats,
  shortName: string
): string {
  const { over } = p;
  // Where the airline's own words name only a year, the day is our reading of
  // them (byDay), and the words follow on the row.
  const day = formatFactDate(p.target.deadline);
  const due = `${over ? "Was due" : "Due"} ${byDay(p.target, day).replace(`by ${day}`, day)}`;
  // equipped is a live row count and total a separately scraped meta value;
  // mid-reconcile they can disagree, and nothing is projected from that.
  if (p.rosterDisagrees) return `${due} · no projection (fleet counts out of sync)`;
  const later = over ? p.target.saidSince : undefined;
  if (later) {
    const said = `${due} · ${shortName} said on ${formatFactDate(later.statedOn)} that ${later.words}`;
    if (p.remaining > 0) return said;
    // Met on today's count: the airline's older word alone would deny it.
    const { chart } = p.scope;
    return `${said} · ${fmt(p.targetCount)} reached ${chart ? `on ${chart.per}'s own chart of ${formatFactDate(chart.asOf)}` : "by today's count"}`;
  }
  const ownShare = shareOnOwnChart(p);
  if (ownShare) return `${due} · ${ownShare}`;
  const stood = stoodAtDeadline(p, shortName, { dayNamed: true });
  if (stood && p.verdict === "reached") return `${due} · ${stood}`;
  const since = reachedSince(p);
  if (stood && since) return `${due} · ${stood} · ${since}`;
  // Met today and met by a read-back of the day: the read-back says it all.
  if (stood && p.remaining === 0) return `${due} · ${stood}`;
  if (p.remaining === 0) {
    // Met, and no count of ours for the day itself: not said as met by it.
    return over ? `${due} · reached (we hold no count for that day)` : `${due} · reached`;
  }
  // Beside our count for the day, what is left is said as our count's too: by
  // its own count the airline may be there already.
  const ours = over && stood;
  const togo = `${fmt(p.remaining)} to go${over ? " now" : ""}${ours ? " by our count" : ""}`;
  const parts = stood ? [due, stood, togo] : [due, togo];
  const condition = paceCondition(stats);
  if (p.projectedMonths && condition) {
    const reached = ours ? "our count reaches it" : "reached";
    parts.push(`${reached} ${projectedWords(p.projectedMonths)} ${condition}`);
  } else if (p.beyondHorizon && condition) {
    parts.push(`more than four years out at ${measuredPaceText(stats)}`);
  }
  return parts.join(" · ");
}

function TargetRow({
  p,
  shortName,
  stats,
  exclusionNote,
}: {
  p: TargetProjection;
  shortName: string;
  stats: InstallRateStats;
  /** Which types a whole-fleet target's count leaves out, where any are. */
  exclusionNote: string | null;
}) {
  const verdict = VERDICT_TONE[p.verdict];
  const own = p.over ? p.target.ownResult : undefined;
  const later = p.over ? p.target.saidSince : undefined;
  return (
    <li className="border-b border-subtle py-3 last:border-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-sm text-primary">
          {p.target.label}
          {p.derived && <span className="text-muted"> ({fmt(p.targetCount)})</span>}
        </span>
        <Pill tone={verdict.tone}>{verdict.label}</Pill>
      </div>
      <p className="mt-1 text-sm text-secondary">{targetStatus(p, stats, shortName)}</p>
      {own && (
        <p className="mt-1 text-sm text-secondary">
          We count plane by plane, by tail number, so our count and {shortName}'s can differ on the
          same day.
        </p>
      )}
      {/* A target stated over two carriers is measured over those two, both
          halves of the ratio, so the page names the roster. Where one of the
          two is known only by aircraft type, the sum is no count of aircraft
          that have Starlink: each part is said for what it is. */}
      {p.scope.label && (
        <p className="mt-1 text-sm text-secondary">
          {p.scope.parts
            ? `Measured over ${p.scope.label}, ${fmt(p.scope.total)} on our fleet list: ${p.scope.parts}.`
            : `${p.scope.label}: ${fmt(p.scope.equipped)} of ${fmt(p.scope.total)} have Starlink.`}
        </p>
      )}
      {/* The count under a share-of-fleet target is our arithmetic, so it must
          never read as the airline's published figure. */}
      {p.derived && p.derivedFrom !== null && (
        <p className="mt-1 text-xs text-muted">
          {p.derivedFromStated && p.target.statedFleet
            ? `${fmt(p.targetCount)} is ${probLabel(p.target.fractionOfTracked ?? 1).toLowerCase()} of the ${fmt(p.derivedFrom)} aircraft ${shortName}'s ${p.target.statedFleet.basis} implies.`
            : p.scope.chart
              ? `${fmt(p.targetCount)} is ${probLabel(p.target.fractionOfTracked ?? 1).toLowerCase()} of the ${fmt(p.derivedFrom)} aircraft on ${p.scope.label}.`
              : p.target.fractionOfTracked === 1
                ? `Fleet size is our count, not ${shortName}'s.${exclusionNote ? ` ${exclusionNote}` : ""}`
                : `${fmt(p.targetCount)} is ${probLabel(p.target.fractionOfTracked ?? 1).toLowerCase()} of our count of ${fmt(p.derivedFrom)}, not ${shortName}'s figure.`}
        </p>
      )}
      <p className="mt-1 text-xs text-muted">
        Stated {formatFactDate(p.target.statedOn)}
        {p.target.statedWords ? `: "${p.target.statedWords}"` : null} ·{" "}
        <a
          href={p.target.source.url}
          target="_blank"
          rel="noopener noreferrer"
          className="underline decoration-dotted underline-offset-2 hover:text-accent"
        >
          {p.target.source.title}
        </a>
        {own && <OwnResultSource airline={shortName} own={own} />}
        {later && <OwnResultSource airline={shortName} own={later} since />}
      </p>
    </li>
  );
}

/** With no pace to carry, the targets still open get no call; one whose day
 * is over, or that is met, keeps its own row's pill ("Date passed",
 * "Reached"), so "no target is called" is said only where none has one:
 * " and no target is called yet", " and no target still ahead is called
 * yet", or nothing where every target has its pill. */
export function withUncalled(joiner: string, stats: InstallRateStats): string {
  const open = stats.projections.filter((p) => p.verdict === "no_data").length;
  if (open === 0) return "";
  if (open === stats.projections.length) return `${joiner} no target is called yet`;
  return `${joiner} no target still ahead is called yet`;
}

function AirlineSection({ a }: { a: AirlineInstallRate }) {
  const { stats } = a;
  const statId = `install-rate-stat-${a.code.toLowerCase()}`;
  const hasHistory = stats.months.length >= 2;
  const gap = nearestPaceGap(stats);
  // A target in its last month has a count to go and no rate a month.
  const closing = stats.paceMonthly !== null && closingTargets(stats).length > 0;
  return (
    <div className={PANEL}>
      <div className={`mb-3 flex items-center justify-between gap-2 ${WRAP_AT_LARGE_TEXT}`}>
        <h2 className="flex items-center gap-2 font-display text-lg text-primary">
          <span
            className="h-2 w-2 flex-shrink-0 rounded-full"
            style={{ background: a.accentColor }}
          />
          {a.name}
        </h2>
        <span className="text-xs text-muted">{a.statusLabel}</span>
      </div>

      {/* The one sentence to quote, dated with THIS airline's own stamp: on the
          hub, one shared date once post-dated a stale airline by four months. */}
      <p id={statId} className="mb-4 text-sm text-secondary">
        {a.chartLead ? (
          <>
            As of {formatFactDate(a.chartLead.own.asOf)},{" "}
            <StatInline n={a.chartLead.own.connected} /> of <StatInline n={a.chartLead.own.total} />{" "}
            {a.noun} ({pct(a.chartLead.own.connected, a.chartLead.own.total)}) have Starlink, by{" "}
            {a.shortName}
            's own chart. {a.chartLead.ours}
            {a.chartLead.withPartners && ` ${a.chartLead.withPartners}`}
          </>
        ) : (
          <>
            As of {a.asOfDate}, <StatInline n={stats.equipped} /> of <StatInline n={stats.total} />{" "}
            {a.noun}
            {/* No share over a count that adds a by-type partner's aircraft. */}
            {stats.rosterDisagrees || a.headlineParts
              ? ""
              : ` (${pct(stats.equipped, stats.total)})`}{" "}
            have Starlink.
          </>
        )}
        {a.headlineParts && ` That is ${a.headlineParts}.`}
        {stats.chartCount && (
          <>
            {" "}
            {a.chartLead ? (
              "The targets below are measured on its chart, aircraft no source names by tail included."
            ) : (
              <>
                {stats.chartCount.per}'s own chart of {formatFactDate(stats.chartCount.asOf)} counts{" "}
                <StatInline n={stats.chartCount.connected} /> of {fmt(stats.chartCount.total)},
                aircraft no source names by tail included; the targets below are measured on it.
              </>
            )}
            {stats.paceMonthly === null &&
              ` We hold no earlier chart of ${stats.chartCount.per}'s from one to four months before it, so no pace is measured${withUncalled(" and", stats)}.`}
            {stats.paceBasis &&
              stats.paceMonthly !== null &&
              stats.paceMonthly < MIN_PROJECTED_PACE &&
              ` ${stats.paceBasis.per}'s count changed by under half an aircraft a month between ${paceWindowText(stats)}, too little to carry forward${withUncalled(", so", stats)}.`}
          </>
        )}
        {!stats.chartCount &&
          stats.paceMonthly === null &&
          partlyByType(AIRLINES[a.code]) &&
          ` We date only the installs we can name by tail, so no pace is measured${withUncalled(" and", stats)}.`}
        {/* With a target, the pace sits in the bullets below; say it once. */}
        {stats.paceMonthly !== null && !gap && !closing && (
          <>
            {" "}
            {stats.paceBasis
              ? `${stats.paceBasis.per}'s count has risen`
              : "Installs have averaged"}{" "}
            about <StatInline n={Math.round(stats.paceMonthly)} /> a month{" "}
            {stats.paceBasis ? "between" : "over"} {paceWindowText(stats)}.
          </>
        )}
      </p>
      {stats.rosterDisagrees && (
        <p className="mb-4 text-xs text-muted">
          The install count is higher than the fleet count, so no share or projection is shown until
          the two sources agree.
        </p>
      )}

      {hasHistory ? (
        <>
          <CumulativeInstallsChart
            stats={stats}
            accent={a.accentColor}
            airlineName={a.name}
            combined={a.headlineParts ? { noun: a.noun, parts: a.headlineParts } : null}
            milestones={rolloutTimeline(a.code)?.milestones}
          />
          {(gap || closing) && (
            <div className="mt-6 border-t border-subtle pt-5">
              <div className={EYEBROW}>
                {gap ? "Pace needed vs. now" : "Pace now"} ({paceWindowSpan(stats)})
              </div>
              <PaceBullets stats={stats} accent={a.accentColor} />
            </div>
          )}
          <div className="mt-6 border-t border-subtle pt-5">
            <div className={EYEBROW}>Installs per month</div>
            <MonthlyInstallsBars stats={stats} accent={a.accentColor} />
            <p className="mt-2 text-xs text-muted">
              An aircraft counts in the month it joined our list.
              {listingsOutrunCount(stats) &&
                " A finished year keeps the aircraft that have left our count since."}
              {stats.quietSince && ` ${quietListSentence(stats.quietSince)}`}
              {partlyByType(AIRLINES[a.code]) &&
                " Left out are the ones we count by aircraft type, which have no such date, and the ones that came with a list's first import."}
              {/* Five installs in September and none since stood beside "about 11 a month". */}
              {a.chartLead &&
                stats.chartCount &&
                ` So are those on ${stats.chartCount.per}'s chart that no source names yet: a month with none here can still have had installs.`}
            </p>
            {stats.excludedDays.length > 0 && (
              <p className="mt-2 text-xs text-muted">
                Excludes{" "}
                {stats.excludedDays
                  .map(
                    (d) =>
                      `a one-day data import (${fmt(d.installs)} aircraft, ${formatFactDate(d.day)})`
                  )
                  .join(" and ")}
                .
              </p>
            )}
            {stats.lateDays.map((d) => (
              <p key={d.day} className="mt-2 text-xs text-muted">
                {lateListingSentence(d)}
              </p>
            ))}
          </div>
        </>
      ) : (
        <p className="mb-4 text-sm text-muted">No dated install history to chart yet.</p>
      )}

      {stats.projections.length > 0 && (
        <div className="mt-6 border-t border-subtle pt-5">
          <div className={EYEBROW}>Stated targets</div>
          <ul>
            {stats.projections.map((p) => (
              <TargetRow
                key={`${p.target.label}-${p.target.deadline}`}
                p={p}
                shortName={a.shortName}
                stats={stats}
                exclusionNote={programmeExclusionCaveat(a.code)?.short ?? null}
              />
            ))}
          </ul>
          {stats.projections.some((p) => p.atDeadline?.basis === "stored") && (
            <p className="mt-2 text-xs text-muted">
              A count for a past day is the one this site stored in the last half hour of that day,
              UTC: what its pages showed then.
            </p>
          )}
          {stats.projections.some((p) => p.atDeadline?.basis === "read_back") && (
            <p className="mt-2 text-xs text-muted">
              Where no count was stored for a day, the figure given is read back from today's list
              by the day we listed each aircraft. An aircraft listed by then and counted later is in
              it, so it can run above what this page showed that day.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function singleDek(a: AirlineInstallRate): string {
  const gap = nearestPaceGap(a.stats);
  const [closing] = closingTargets(a.stats);
  // A pace off the airline's own charts is its count rising, said as its own.
  const installing = (n: number) =>
    a.stats.paceBasis
      ? `By ${a.shortName}'s own charts, it is installing about ${fmt(n)} aircraft a month.`
      : `${a.shortName} is installing about ${fmt(n)} aircraft a month.`;
  if (closing && a.stats.paceMonthly !== null) {
    return `${installing(a.stats.paceMonthly)} ${fmt(closing.targetCount)} ${byDay(closing.target, formatFactDate(closing.target.deadline))} is ${fmt(closing.remaining)} away.`;
  }
  if (gap) {
    return `${installing(gap.actual)} ${fmt(gap.target.targetCount)} ${byDay(gap.target.target, formatFactDate(gap.target.target.deadline))} needs ${fmt(gap.needed)} a month.`;
  }
  if (a.stats.paceMonthly !== null) {
    return a.stats.paceBasis
      ? installing(a.stats.paceMonthly)
      : `${a.shortName} is installing Starlink on about ${fmt(a.stats.paceMonthly)} aircraft a month.`;
  }
  return `How fast ${a.name} is installing Starlink, against its stated targets.`;
}

/** The airline's own target for its whole fleet, where it has stated one over
 * its own fleet alone. */
function wholeFleetTarget(stats: InstallRateStats): TargetProjection | null {
  return (
    stats.projections.find((p) => p.target.fractionOfTracked === 1 && !p.target.fractionSpans) ??
    null
  );
}

/** Airlines whose sentence below was read against the target's own source.
 * The sentence joins a deadline, a programme name and "free" from three places
 * in the registry, so it is only as true as that reading: Alaska's target
 * names no programme. An airline joins this list with a sentence its sources carry. */
const WHEN_ANSWER_AIRLINES: ReadonlySet<string> = new Set(["UA"]);

/** The traveller's question and its answer in one sentence: the airline's own
 * target with its source, then the months our measured pace reaches it in. They
 * follow targetStatus's rule: none where the counts disagree or the
 * pace can't be carried forward, and then the target stands alone. */
export function whenAnswer(
  a: Pick<AirlineInstallRate, "code" | "shortName" | "stats">
): { heading: string; dek: React.ReactNode } | null {
  if (!WHEN_ANSWER_AIRLINES.has(a.code)) return null;
  const p = wholeFleetTarget(a.stats);
  if (!p) return null;
  const programme = AIRLINES[a.code]?.freeForMembersOf;
  const condition = paceCondition(a.stats);
  const months =
    p.projectedMonths && condition
      ? `our count reaches the whole fleet ${projectedWords(p.projectedMonths)} ${condition}`
      : null;
  // Once the target's day is over the airline's statement is in the past
  // tense, by the date alone, whether or not we hold a count for that day.
  // Our count for the day follows it where we hold one; the months, if any,
  // after.
  const stood = stoodAtDeadline(p, a.shortName);
  const ours = [stood, stood ? reachedSince(p) : null, months]
    .filter(Boolean)
    .map((part) => `; ${part}`)
    .join("");
  return {
    heading: `When will ${a.shortName} have free Wi-Fi on every plane?`,
    dek: (
      <>
        {a.shortName} {p.over ? "said its whole fleet would" : "says its whole fleet will"} have
        Starlink Wi-Fi
        {programme ? `, free for ${programme} members,` : ""} by {deadlineWords(p.target)} (stated{" "}
        {formatFactDate(p.target.statedOn)},{" "}
        <a
          href={p.target.source.url}
          target="_blank"
          rel="noopener noreferrer"
          className="underline decoration-dotted underline-offset-2 hover:text-accent"
        >
          {p.target.source.title}
        </a>
        ){ours}.
      </>
    ),
  };
}

/** What the page's head says once a stated count's day is over and this site
 * stored its count for that day: the title (candidates, longest first, for
 * the caller's length rule), the description, and the citation. */
export interface DeadlineHead {
  target: TargetProjection;
  titles: string[];
  description: string;
  cite: string;
}

const titleCase = (words: string) => words.replace(/\b[a-z]/g, (c) => c.toUpperCase());

/**
 * The head of a tenant's own pace page after the day of a count its airline
 * stated: our stored count that day beside the airline's figure, in the words
 * the body gives it (target-words.ts). "vs." and "short of", never a verdict:
 * only the airline's own figure can say whether it met its target. Null
 * before the day is over, where no count was stored for it, and once the
 * airline's own figure for the day is recorded or the backstop has passed
 * (headStatesDay): the page then keeps its everyday head.
 */
export function deadlineHead(a: AirlineInstallRate): DeadlineHead | null {
  const p = storedDeadlineTarget(a.stats.projections, a.code, a.stats.asOfMs);
  const at = p?.atDeadline;
  const sentence = p && standingSentence(p, a.shortName);
  const cite = p && citedStanding(p, a.shortName, a.noun);
  if (!p || !at || !sentence || !cite || !p.target.countWords) return null;
  const day = formatFactDate(p.target.deadline);
  const count = fmt(at.count);
  const stated = titleCase(p.target.countWords);
  return {
    target: p,
    titles: [
      `${a.shortName} Starlink Count on ${day}: ${count} vs. ${stated}`,
      `${a.shortName} Starlink on ${day}: ${count} vs. ${stated}`,
      `${a.shortName} Starlink Count on ${day}: ${count}`,
    ],
    description: `${sentence} Installs per month and pace against ${a.shortName}'s stated targets, with sources.`,
    cite,
  };
}

export default function InstallRatePage({
  site,
  airlines,
  pacedNames,
  leftOut,
  pageLinks,
  currentPath,
  cite,
  accountMonths,
}: InstallRatePageProps) {
  const single = airlines.length === 1 ? airlines[0] : null;
  // A tenant's own page only: the hub's page is several airlines' pace, and
  // one airline's question would not be its heading.
  const when = single && site.scope !== "ALL" ? whenAnswer(single) : null;
  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        title={when ? when.heading : "Starlink install pace"}
        dek={
          when
            ? when.dek
            : single
              ? singleDek(single)
              : `Installs per month for ${pacedNames || "each tracked airline"}, against the targets each has stated.`
        }
      />

      <section className={`${SECTION} space-y-4`}>
        {airlines.map((a) => (
          <AirlineSection key={a.code} a={a} />
        ))}
        {leftOut && <p className="text-sm text-secondary">{leftOut}</p>}
        <MonthAccountLinks months={accountMonths} />
      </section>

      <section className={SECTION}>
        <p className="text-center text-xs text-muted">
          Pace is the average of the last full months, named beside each figure
          {airlines.some((a) => a.stats.paceBasis)
            ? "; where it is an airline's own count, that count's rise between two of its charts, named beside it"
            : ""}
          . The months given for a target are that pace carried forward {probLabel(PACE_ERROR)}{" "}
          faster and {probLabel(PACE_ERROR)} slower; "Too close to call" means the target's date
          falls between the two. United's installs of June to December 2026 ran about that far from
          the pace, on average, over the next one to three months. The months are not a forecast: no
          finish date of ours has been tested against past installs.
          {site.features.methodologyPage && (
            <>
              {" "}
              <a href="/methodology" className="text-accent hover:underline">
                Methodology →
              </a>
            </>
          )}
        </p>
      </section>

      <CiteThis site={site} cite={cite} />
    </PageShell>
  );
}
