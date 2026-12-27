import React from "react";
import { aircraftName, aircraftVariantName } from "../airlines/aircraft-families";
import { AIRLINES, type SiteConfig, siteAirline } from "../airlines/registry";
import { formatFactDate } from "../airlines/rollout-facts";
import { checksEndedOn } from "../airlines/united-checks";
import { airportCityWithCode } from "../utils/airport-places";
import { type MonthAccount, type MonthPace, addMonths } from "../utils/month-account";
import { PROVIDER_LABEL } from "./fleet/providers";
import type { Link } from "./layout";
import {
  DataTable,
  Eyebrow,
  LINK,
  PageHeader,
  PageShell,
  Section,
  StatInline,
  StatValue,
  Td,
  Th,
} from "./layout";
import { listedNotYetVerified, operatorLabel } from "./newly-equipped-page";
import { tailHref } from "./tail-link";
import { standingSentence } from "./target-words";
import { yearLinkLabel, yearPath } from "./timeline-year-page";
import { fmt, longDate, longSourceDate, monthDay, shortDate } from "./ui/format";

/** "November 2026". */
export const monthTitle = (month: string) => longSourceDate(month);

/** "November 30": a day inside the account's own month, year implied by the title. */
const dayOf = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });

/** A target row's last sentence. A target whose day fell in the month: our
 * count for that day, by the install pace page's own rule and wording. Any
 * other: what was left at the month's end. */
function monthResult(p: MonthPace, a: MonthAccount, shortName: string): string {
  const stood = p.over ? standingSentence(p, shortName) : null;
  // The basis is said with the figure: a stored count here, and a read-back
  // carries its own in the sentence.
  if (stood) {
    if (p.atDeadline?.basis !== "stored") return stood;
    const said = `${stood} That is the count this site stored at the end of that day, UTC.`;
    // The stat "Counted, listed by <the month's last day>" is today's count
    // by listing date: beside the stored figure for the same day, it can read
    // otherwise, and the page says why rather than leave two counts for one day.
    return p.target.deadline === a.toDay && p.atDeadline.count !== a.onListAtEnd
      ? `${said} The ${fmt(a.onListAtEnd)} counted and listed by ${dayOf(a.toDay)} is today's count by listing date: it holds planes listed by then and counted only later, and leaves out any taken out of the count since.`
      : said;
  }
  const by = `by ${dayOf(a.toDay)}`;
  if (p.remainingAtEnd === 0) return `The list reached ${fmt(p.targetCount)} ${by}.`;
  return p.over
    ? `${fmt(p.remainingAtEnd)} were still to go from the ${fmt(a.onListAtEnd)} listed ${by}.`
    : `${fmt(p.remainingAtEnd)} to go from the ${fmt(a.onListAtEnd)} listed ${by}.`;
}

/** The sentence a reader, a forum post or an assistant takes away: also the
 * page's meta description, so the quote and the page say one thing. It names
 * one figure and its basis (listed in the month, counted today). No stored row
 * gives the count as it stood on the month's last day, so the lead states no
 * month-end total: a sum by listing date quoted bare reads as one, and runs
 * above it by every plane listed late and counted after the month ended. */
export function monthLead(a: MonthAccount, airlineName: string): string {
  const name = monthTitle(a.month);
  const listed = a.listings.length;
  const prev = a.previous
    ? `, against ${fmt(a.previous.listed)} in ${monthTitle(a.previous.month)}`
    : "";
  return `${fmt(listed)} ${airlineName} aircraft we listed with Starlink in ${name} are in our count today${prev}. Each is dated by the day we listed it.`;
}

/** The <title>: the month's figure with its basis in the words, never "added",
 * which reads as the month's gain in the count. The longest that fits. */
export function monthPageTitle(a: MonthAccount, airlineName: string, max: number): string {
  const name = monthTitle(a.month);
  const figure = `${fmt(a.listings.length)} Listed and Counted`;
  return (
    [
      `${airlineName} Starlink Rollout, ${name}: ${figure}`,
      `${airlineName} Starlink, ${name}: ${figure}`,
    ].find((t) => t.length <= max) ?? `${airlineName} Starlink Rollout, ${name}`
  );
}

interface TimelineMonthPageProps {
  site: SiteConfig;
  account: MonthAccount;
  /** Finished months with an account worth reading, oldest first. */
  months: string[];
  /** Years with a page of their own. */
  years?: number[];
  /** When this page's figures were read: the data's own stamp. */
  asOf: string;
  pageLinks?: Link[];
  currentPath?: string;
}

function TailCell({ site, tail, airline }: { site: SiteConfig; tail: string; airline: string }) {
  const href = tailHref(site, tail, airline);
  return href ? (
    <a href={href} className="font-mono text-accent hover:underline">
      {tail}
    </a>
  ) : (
    <span className="font-mono">{tail}</span>
  );
}

function MonthNav({ month, months, years }: { month: string; months: string[]; years: number[] }) {
  const year = years.find((y) => month.startsWith(`${y}-`));
  const prev = addMonths(month, -1);
  const next = addMonths(month, 1);
  return (
    <p className="flex flex-wrap justify-center gap-x-3 gap-y-1 text-sm">
      {months.includes(prev) && (
        <a href={`/timeline/${prev}`} className={LINK}>
          ← {monthTitle(prev)}
        </a>
      )}
      <a href="/timeline" className={LINK}>
        Rollout timeline
      </a>
      {year !== undefined && (
        <a href={yearPath(year)} className={LINK}>
          {yearLinkLabel(year)}
        </a>
      )}
      {months.includes(next) && (
        <a href={`/timeline/${next}`} className={LINK}>
          {monthTitle(next)} →
        </a>
      )}
    </p>
  );
}

export default function TimelineMonthPage({
  site,
  account: a,
  months,
  years = [],
  asOf,
  pageLinks,
  currentPath,
}: TimelineMonthPageProps) {
  const cfg = siteAirline(site);
  const name = monthTitle(a.month);
  const listed = a.listings.length;
  const listedTier = listed - a.verified;
  const verifySite = AIRLINES[cfg.code]?.verifySite;
  const ended = checksEndedOn(verifySite ?? "");
  const batch = a.batchDays.reduce((n, d) => n + d.installs, 0);

  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        eyebrow="Month by month"
        title={`${cfg.shortName} Starlink rollout: ${name}`}
        dek={monthLead(a, cfg.shortName)}
      >
        <MonthNav month={a.month} months={months} years={years} />
      </PageHeader>

      <Section title="The month in numbers" bare>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <div className="rounded-lg border border-subtle bg-surface p-4">
            <Eyebrow>Counted, listed in {name}</Eyebrow>
            <StatValue accent>{fmt(listed)}</StatValue>
          </div>
          <div className="rounded-lg border border-subtle bg-surface p-4">
            <Eyebrow>Counted, listed by {dayOf(a.toDay)}</Eyebrow>
            <StatValue>{fmt(a.onListAtEnd)}</StatValue>
          </div>
          {a.previous && (
            <div className="rounded-lg border border-subtle bg-surface p-4">
              <Eyebrow>Counted, listed in {monthTitle(a.previous.month)}</Eyebrow>
              <StatValue>{fmt(a.previous.listed)}</StatValue>
            </div>
          )}
        </div>
        <p className="mt-4 text-sm text-secondary leading-relaxed text-pretty">
          Every figure here counts the aircraft in our count today, each dated by the day we listed
          it with Starlink, not the day its antenna went on. That is not always the count shown on
          the day: a plane listed late in a month can enter the count a day later or more, and a
          plane taken out of the count leaves these figures.{" "}
          {verifySite && listedTier > 0 && (
            <>
              Our own check of {verifySite} had read Starlink on <StatInline n={a.verified} /> of
              the {fmt(listed)} by {ended ?? asOf}; the other <StatInline n={listedTier} /> are
              counted on their listing and marked below.{" "}
            </>
          )}
          {batch > 0 &&
            a.batchDays.map((d) => (
              <React.Fragment key={d.day}>
                <StatInline n={d.installs} /> of them share one listing day, {dayOf(d.day)}: that
                many in a day is a batch of listings arriving at once, not that many installs, so
                some of those planes were installed earlier. The{" "}
                <a href="/install-rate" className={LINK}>
                  install pace
                </a>{" "}
                {a.lateDays.some((l) => l.day === d.day)
                  ? "counts a catch-up like this one in the month we listed it, as this page does."
                  : "leaves such a day out of its monthly rate; this page lists them by the date we listed them."}{" "}
              </React.Fragment>
            ))}
        </p>
      </Section>

      {a.firsts.length > 0 && (
        <Section
          title="Firsts"
          dek={`Kinds of aircraft that joined our Starlink list for the first time in ${name}.`}
        >
          <ul className="space-y-2 text-sm text-primary">
            {a.firsts.map((f) => (
              <li key={f.name}>
                The first {cfg.shortName} {f.name} on our list:{" "}
                <TailCell site={site} tail={f.tail} airline={cfg.code} />, listed {dayOf(f.day)}.
                {f.count > 1 && (
                  <>
                    {" "}
                    <StatInline n={f.count} /> {f.name}s joined in {name}.
                  </>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {a.pace.length > 0 && (
        <Section
          title={`Against ${cfg.shortName}'s targets`}
          dek={`Targets are ${cfg.shortName}'s own words; the arithmetic is ours.`}
        >
          <ul className="divide-y divide-[var(--color-border)]">
            {a.pace.map((p) => (
              <li key={p.target.label} className="py-4 first:pt-0 last:pb-0 text-sm">
                <p className="font-display text-base text-primary">
                  {p.target.label}
                  {p.derived && p.derivedFrom !== null ? ` (${fmt(p.targetCount)})` : ""} by{" "}
                  {longDate(p.target.deadline)}
                </p>
                <p className="mt-1 text-secondary leading-relaxed text-pretty">
                  {p.neededPerMonth === null ? (
                    <>
                      Already met: {fmt(a.onListAtStart)} listed before {dayOf(a.fromDay)} against{" "}
                      {fmt(p.targetCount)}.
                    </>
                  ) : (
                    <>
                      {p.over ? (
                        // The target's day fell in this month and is over: what
                        // was left at its start, then the result, not a rate.
                        <>
                          The target was <StatInline n={p.targetCount - a.onListAtStart} /> away
                          from the {fmt(a.onListAtStart)} listed before {dayOf(a.fromDay)}.
                        </>
                      ) : (
                        <>
                          From the {fmt(a.onListAtStart)} listed before {dayOf(a.fromDay)}, that
                          took about <StatInline n={p.neededPerMonth} /> a month for{" "}
                          {fmt(p.monthsLeft)} month{p.monthsLeft === 1 ? "" : "s"}.
                        </>
                      )}{" "}
                      Of the aircraft listed in {name}, <StatInline n={listed} /> are in our count
                      {batch > 0 && (
                        // No verdict word: a batch day holds installs from
                        // earlier months, so the month's count against a
                        // monthly need would overstate its pace.
                        <>
                          , <StatInline n={listed - batch} /> of them outside the batch day
                          {a.batchDays.length === 1 ? "" : "s"}
                        </>
                      )}
                      . {monthResult(p, a, cfg.shortName)}
                    </>
                  )}
                  {p.derived && p.derivedFrom !== null && (
                    <>
                      {" "}
                      The {fmt(p.targetCount)} is our fleet list today, not a figure {cfg.shortName}{" "}
                      gave.
                    </>
                  )}
                </p>
                <p className="mt-1 text-xs text-muted">
                  Stated {shortDate(p.target.statedOn)} ·{" "}
                  <a
                    href={p.target.source.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline decoration-dotted underline-offset-2 hover:text-accent"
                  >
                    {p.target.source.title}
                  </a>
                </p>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {a.byType.length > 0 && (
        <Section
          title="By type"
          dek={`Aircraft listed in ${name}, and each type's total listed by the month's end.`}
        >
          <DataTable>
            <thead>
              <tr>
                <Th>Type</Th>
                <Th numeric>Listed</Th>
                <Th numeric>Listed by {monthDay(a.toDay)}</Th>
              </tr>
            </thead>
            <tbody>
              {a.byType.map((t) => (
                <tr key={t.name}>
                  <Td className="text-primary whitespace-nowrap">{t.name}</Td>
                  <Td numeric label="Listed">
                    {fmt(t.listed)}
                  </Td>
                  <Td numeric label={`Listed by ${monthDay(a.toDay)}`} className="text-secondary">
                    {fmt(t.onListAtEnd)}
                  </Td>
                </tr>
              ))}
            </tbody>
          </DataTable>
          {a.untyped > 0 && (
            <p className="mt-3 text-xs text-muted">
              {fmt(a.untyped)} more {a.untyped === 1 ? "has" : "have"} no type on record yet.
            </p>
          )}
        </Section>
      )}

      {a.firstFlightAirports.length > 0 && (
        <Section
          title="Where they first flew"
          dek={`The departure airport of the first Starlink flight we saw each plane make after we listed it. We saw one for ${fmt(a.firstFlightsKnown)} of the ${fmt(listed)}.`}
        >
          <ul className="grid gap-2 text-sm sm:grid-cols-2">
            {a.firstFlightAirports.map((ap) => (
              <li key={ap.code} className="flex items-baseline justify-between gap-3">
                <span className="text-primary">{airportCityWithCode(ap.code)}</span>
                <StatInline n={ap.count} />
              </li>
            ))}
            {a.firstFlightOther > 0 && (
              <li className="flex items-baseline justify-between gap-3 text-secondary">
                <span>Other airports</span>
                <StatInline n={a.firstFlightOther} />
              </li>
            )}
          </ul>
        </Section>
      )}

      {a.milestones.length > 0 && (
        <Section title={`What ${cfg.shortName} said in ${name}`}>
          <ul className="space-y-3 text-sm">
            {a.milestones.map((m) => (
              <li key={m.date + m.title}>
                <span className="text-muted tabular-nums">{formatFactDate(m.date)}</span>:{" "}
                <span className="text-primary">{m.fact}</span>{" "}
                <a
                  href={m.source.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs text-muted underline decoration-dotted underline-offset-2 hover:text-accent"
                >
                  {m.source.label}
                </a>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title={`Every plane listed in ${name}`} dek="Oldest first.">
        <DataTable stackEarly>
          <thead>
            <tr>
              <Th>Listed</Th>
              <Th>Tail</Th>
              <Th>Type</Th>
              <Th optional>Operator</Th>
            </tr>
          </thead>
          <tbody>
            {a.listings.map((l) => {
              const operator = operatorLabel(l.OperatedBy, cfg.name);
              return (
                <tr key={l.TailNumber} id={l.TailNumber}>
                  <Td className="text-muted whitespace-nowrap">
                    {dayOf(l.DateFound.slice(0, 10))}
                  </Td>
                  <Td>
                    <TailCell site={site} tail={l.TailNumber} airline={l.airline} />
                    {listedNotYetVerified(l) && (
                      <span className="ml-2 text-xs text-secondary">
                        {PROVIDER_LABEL.starlink_listed}
                      </span>
                    )}
                  </Td>
                  <Td className="text-secondary">
                    {aircraftVariantName(l.Aircraft) ?? aircraftName(l.Aircraft)}
                  </Td>
                  <Td optional className="text-muted">
                    {operator ?? cfg.name}
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </DataTable>
      </Section>

      <section className="relative mx-auto mb-8 w-full max-w-3xl text-sm text-secondary leading-relaxed text-pretty">
        <p>
          Figures as our records stood on {asOf}. Planes listed after {dayOf(a.toDay)} never enter
          this page; a plane later taken out of the count leaves it. How we count is on the{" "}
          <a href="/methodology" className={LINK}>
            methodology page
          </a>
          ; every listed plane, with its date, is in the{" "}
          <a href="/data/starlink-tails.csv" className={LINK}>
            open data file
          </a>
          .
        </p>
      </section>
    </PageShell>
  );
}
