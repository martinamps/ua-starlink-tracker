/**
 * /timeline for an airline that publishes its rollout as counts by aircraft
 * type (Alaska): its own chart, reading by reading, from the dated chart facts
 * and the charts the tracker job has kept (airlines/chart-timeline.ts), then
 * the planes this site names by tail and every dated fact it cites.
 *
 * The chart's counts are Alaska's and name no plane; the named planes are
 * ours and carry the day we first listed each. The page keeps the two apart,
 * and dates a change only by the two readings around it.
 */

import React from "react";
import { afterCount } from "../airlines/aircraft-families";
import type { ChartReading, ChartTimeline } from "../airlines/chart-timeline";
import type { SiteConfig } from "../airlines/registry";
import { siteAirline } from "../airlines/registry";
import { FactEntry, type HubTimelineRow, factDate } from "./hub-timeline-page";
import type { Link } from "./layout";
import { DataTable, LINK, PageHeader, PageShell, Section, StatInline, Td, Th } from "./layout";
import { fmt, longSourceDate, pct, shortDate } from "./ui/format";
import { Meter } from "./ui/meter";

/** Tails named one by one, grouped by the day this site first listed them. */
export interface NamedDay {
  /** YYYY-MM-DD. */
  date: string;
  /** `likely`: our list alone counts it, and we can't confirm it. */
  tails: Array<{ tail: string; type: string; likely?: true }>;
}

export interface ChartTimelineNamed {
  /** Newest day first. */
  days: NamedDay[];
  /** Aircraft listed with their whole type at once (a seed or type rule), which carry no day
   * of their own, and the types they are. */
  byType: { count: number; types: string[] };
  /** The chart's mainline count beside the mainline tails named here, where
   * the chart counts more; null otherwise. */
  mainlineGap: { asOf: string; connected: number; named: number } | null;
}

interface ChartTimelinePageProps {
  site: SiteConfig;
  timeline: ChartTimeline;
  named: ChartTimelineNamed;
  /** The airline's dated facts, newest first (hub-timeline-page rows). */
  facts: HubTimelineRow[];
  /** Who else the chart counts, as the chart's share covers them too. */
  partnerLabels: string[];
  /** The types with a page here (/fleet/{slug}): a type the chart lists before
   * the airline flies it (the 787) has none. */
  typePages: string[];
  pageLinks?: Link[];
  currentPath?: string;
}

/** The one type every tail of a day shares, if they share one. */
const oneType = (d: NamedDay): string | null =>
  d.tails.every((t) => t.type === d.tails[0]?.type) ? (d.tails[0]?.type ?? null) : null;

const allLikely = (d: NamedDay): boolean => d.tails.every((t) => t.likely);

/** A plane with what its day's opening words leave unsaid: "N800AS (737 MAX 8, likely)". */
function namedTail(d: NamedDay, t: NamedDay["tails"][number]): string {
  const own = [oneType(d) ? null : t.type, t.likely && !allLikely(d) ? "likely" : null];
  const said = own.filter(Boolean).join(", ");
  return said ? `${t.tail} (${said})` : t.tail;
}

/** The newest readings the by-type table shows; older ones stay in the share
 * list and the changes. */
const TABLE_READINGS = 4;

export const shareWords = (r: ChartReading): string | null =>
  !r.share
    ? null
    : r.share.kind === "stated"
      ? `${fmt(r.share.percent)}%`
      : pct(r.share.connected, r.share.total);

const shareFraction = (r: ChartReading): number =>
  !r.share
    ? 0
    : r.share.kind === "stated"
      ? r.share.percent / 100
      : r.share.connected / r.share.total;

function ShareNote({ r }: { r: ChartReading }) {
  if (!r.share) return null;
  return r.share.kind === "stated" ? (
    <>The chart's own figure</>
  ) : (
    <>
      {fmt(r.share.connected)} of {fmt(r.share.total)}, its rows added up
    </>
  );
}

function Source({ r }: { r: ChartReading }) {
  return (
    <a
      href={r.source.url}
      target="_blank"
      rel="noopener noreferrer"
      className="underline decoration-dotted underline-offset-2 hover:text-accent"
    >
      {r.source.label}
    </a>
  );
}

export default function ChartTimelinePage({
  site,
  timeline,
  named,
  facts,
  partnerLabels,
  typePages,
  pageLinks,
  currentPath,
}: ChartTimelinePageProps) {
  const cfg = siteAirline(site);
  const { readings, types, changes } = timeline;
  const latest = readings[readings.length - 1];
  const first = readings[0];
  const newestFirst = [...readings].reverse();
  const shown = readings.slice(-TABLE_READINGS);
  const typeName = new Map(types.map((t) => [t.family, t]));
  const TypeLabel = ({ family, counted }: { family: string; counted?: boolean }) => {
    const def = typeName.get(family);
    if (!def) return <>{family}</>;
    const name = counted ? afterCount(def.short) : def.short;
    return def.slug && typePages.includes(def.slug) ? (
      <a href={`/fleet/${def.slug}`} className={LINK}>
        {name}
      </a>
    ) : (
      <>{name}</>
    );
  };
  const firstCounted = types.filter((t) => (first.connected.get(t.family) ?? 0) > 0);
  const latestShare = shareWords(latest);
  const links = [
    ...(site.features.fleetPage ? [{ href: "/fleet", label: "Fleet" }] : []),
    ...(site.features.checkFlightPage ? [{ href: "/check-flight", label: "Check a flight" }] : []),
  ];
  const marked = named.days.flatMap((d) => d.tails.filter((t) => t.likely));
  const namedCount = named.days.reduce((s, d) => s + d.tails.length, 0);

  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        title={<>{cfg.shortName} Starlink rollout timeline</>}
        dek={
          <>
            {cfg.shortName}'s own installation tracker, last updated {longSourceDate(latest.asOf)},{" "}
            {latest.share?.kind === "rows" ? (
              <>
                lists <StatInline n={latest.share.connected} /> of the{" "}
                <StatInline n={latest.share.total} /> aircraft on it as connected ({latestShare})
              </>
            ) : latestShare ? (
              <>
                shows <StatInline>{latestShare}</StatInline> of its aircraft equipped
              </>
            ) : (
              <>is the newest of the readings below</>
            )}
            . Below: each dated reading of that chart we hold, what changed between them, the planes
            we name by tail, and every dated fact we cite.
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

      <Section
        title="Share connected, reading by reading"
        dek={
          <>
            Each date is the chart's own "last updated" date. Where we quote the chart's percentage
            it says so; where we kept only its rows, the share is those rows added up.
            {partnerLabels.length > 0 && (
              <>
                {" "}
                The chart also counts {partnerLabels.join(" and ")}, and its share includes them.
              </>
            )}
          </>
        }
      >
        <ol className="divide-y divide-[var(--color-border)]" data-chart-readings>
          {newestFirst.map((r) => (
            <li
              key={r.asOf}
              className="grid gap-x-4 gap-y-1 py-3 first:pt-0 last:pb-0 sm:grid-cols-[8rem_1fr]"
            >
              <time dateTime={r.asOf} className="text-sm text-muted tabular-nums">
                {shortDate(r.asOf)}
              </time>
              <div>
                {r.share && (
                  <div className="flex items-center gap-3">
                    <Meter
                      share={shareFraction(r)}
                      size="sm"
                      className="flex-1"
                      label={`${shareWords(r)} connected on ${cfg.shortName}'s ${longSourceDate(r.asOf)} chart`}
                    />
                    <span className="w-12 text-right text-sm font-semibold text-primary tabular-nums">
                      {shareWords(r)}
                    </span>
                  </div>
                )}
                <p className="mt-1 text-xs text-muted">
                  {r.share && (
                    <>
                      <ShareNote r={r} />.{" "}
                    </>
                  )}
                  Source: <Source r={r} />
                </p>
              </div>
            </li>
          ))}
        </ol>
      </Section>

      <Section
        title="Connected by type"
        dek={
          <>
            {cfg.shortName}'s count of connected aircraft for each of its own types
            {shown.some((r) => r.total.size > 0)
              ? ", with the type's fleet size where we kept it"
              : ""}
            . These are {cfg.shortName}'s counts; they name no plane.
            {readings.length > shown.length &&
              ` The ${fmt(shown.length)} newest of ${fmt(readings.length)} readings; every change is listed below.`}
          </>
        }
      >
        <DataTable>
          <thead>
            <tr>
              <Th>Type</Th>
              {shown.map((r) => (
                <Th key={r.asOf} numeric>
                  {shortDate(r.asOf)}
                </Th>
              ))}
            </tr>
          </thead>
          <tbody>
            {types.map((t) => (
              <tr key={t.family}>
                <Td>
                  <TypeLabel family={t.family} />
                </Td>
                {shown.map((r) => {
                  const n = r.connected.get(t.family);
                  const total = r.total.get(t.family);
                  return (
                    <Td key={r.asOf} numeric label={shortDate(r.asOf)}>
                      {n === undefined ? (
                        <span className="text-muted">not stated</span>
                      ) : (
                        <>
                          {fmt(n)}
                          {total !== undefined && (
                            <span className="text-muted"> of {fmt(total)}</span>
                          )}
                        </>
                      )}
                    </Td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </DataTable>
      </Section>

      <Section
        title="What changed between readings"
        dek={
          <>
            The chart gives no day for any single install, so each change is placed between the two
            readings around it: it happened after the first date and by the second.
          </>
        }
      >
        <ul className="divide-y divide-[var(--color-border)]" data-chart-changes>
          {changes.map((c) => (
            <li
              key={`${c.family}-${c.by}`}
              className="grid gap-x-4 gap-y-1 py-3 first:pt-0 sm:grid-cols-[8rem_1fr]"
            >
              <span className="text-sm text-muted tabular-nums">
                After {shortDate(c.after)}, by {shortDate(c.by)}
              </span>
              <p className="text-sm text-secondary">
                <span className="font-semibold text-primary">
                  <TypeLabel family={c.family} />
                </span>
                : {fmt(c.from)} to {fmt(c.to)} connected ({c.to > c.from ? "+" : "−"}
                {fmt(Math.abs(c.to - c.from))}).
              </p>
            </li>
          ))}
          <li className="py-3 last:pb-0 text-sm text-secondary" data-first-reading>
            {firstCounted.length > 0 ? (
              <>
                At our first reading, {longSourceDate(first.asOf)}, the chart already counted{" "}
                {firstCounted.map((t, i) => (
                  <React.Fragment key={t.family}>
                    {i > 0 && (i === firstCounted.length - 1 ? " and " : ", ")}
                    {fmt(first.connected.get(t.family) ?? 0)}{" "}
                    <TypeLabel family={t.family} counted />
                  </React.Fragment>
                ))}{" "}
                connected. We hold no earlier reading, so those have no date here beyond "by{" "}
                {longSourceDate(first.asOf)}".
              </>
            ) : (
              <>Our first reading is {longSourceDate(first.asOf)}; we hold none before it.</>
            )}
          </li>
        </ul>
      </Section>

      <Section
        title="Planes we name by tail"
        dek={
          <>
            {cfg.shortName}'s chart counts aircraft by type and names none. These are the planes
            this site lists one by one.{" "}
            {marked.length === 0
              ? "Each date is the day we first listed the plane, so it had Starlink by then; it is not the day it was fitted."
              : `Each date is the day we first listed the plane; it is not the day it was fitted. "Likely" marks a plane that is on our list and that we can't confirm${marked.length < namedCount ? "; any other had Starlink by its date" : ""}.`}
          </>
        }
      >
        <div className="space-y-3 text-sm text-secondary">
          {named.mainlineGap && (
            <p data-mainline-gap>
              {cfg.shortName}'s chart of {longSourceDate(named.mainlineGap.asOf)} counts{" "}
              <StatInline n={named.mainlineGap.connected} /> mainline jets connected; we name{" "}
              <StatInline n={named.mainlineGap.named} /> by tail. The other{" "}
              {fmt(named.mainlineGap.connected - named.mainlineGap.named)} are in {cfg.shortName}'s
              count only, with no plane or date for them here.
            </p>
          )}
          {named.days.length > 0 ? (
            <ol className="divide-y divide-[var(--color-border)]" data-named-days>
              {named.days.map((d) => (
                <li
                  key={d.date}
                  className="grid gap-x-4 gap-y-1 py-3 first:pt-0 last:pb-0 sm:grid-cols-[8rem_1fr]"
                >
                  <time dateTime={d.date} className="text-muted tabular-nums">
                    {factDate(d.date)}
                  </time>
                  <p>
                    <span className="font-semibold text-primary">
                      {fmt(d.tails.length)} {d.tails.length === 1 ? "plane" : "planes"}
                      {oneType(d) ? `, ${oneType(d)}` : ""}
                      {allLikely(d) ? ", likely" : ""}:
                    </span>{" "}
                    {d.tails.map((t) => namedTail(d, t)).join(", ")}
                  </p>
                </li>
              ))}
            </ol>
          ) : (
            <p>We name no plane one by one with a date yet.</p>
          )}
          {named.byType.count > 0 && (
            <p data-named-by-type>
              {namedCount > 0 ? "Another " : ""}
              {fmt(named.byType.count)} ({named.byType.types.join(", ")}){" "}
              {named.byType.count === 1 ? "was" : "were"} listed with the whole of{" "}
              {named.byType.types.length === 1 ? "its" : "their"} type at once, so{" "}
              {named.byType.count === 1 ? "it carries" : "they carry"} no date of{" "}
              {named.byType.count === 1 ? "its" : "their"} own.
            </p>
          )}
        </div>
      </Section>

      {facts.length > 0 && (
        <Section
          title="Every dated fact"
          dek={
            <>
              What {cfg.shortName} and others have said, newest first, each with the date its source
              gives. A fact a later one replaced stays here, marked.
            </>
          }
        >
          <ol className="divide-y divide-[var(--color-border)]">
            {facts.map((row) => (
              <FactEntry key={row.anchor} row={row} filtered />
            ))}
          </ol>
        </Section>
      )}
    </PageShell>
  );
}
