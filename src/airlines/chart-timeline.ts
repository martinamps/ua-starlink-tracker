/**
 * An airline's own install chart, reading by reading, for /timeline where the
 * airline publishes counts by aircraft type and no tail list (Alaska).
 *
 * Two kinds of reading, both dated by the chart's own "last updated" line:
 * the chart facts typed into rollout-facts.ts (each with its per-type counts
 * and the percentage the chart printed), and the charts the daily tracker job
 * has kept (fleet_progress_history), which carry each type's fleet size too.
 * A date both have is one reading.
 *
 * What it can say is bounded by how often the chart is read: a count that
 * moved between two readings moved on some day between their dates, which the
 * chart does not give. So a change is a span, never a day, and counts at the
 * first reading have no date of their own at all. These are the airline's
 * counts by type; none of them names a tail.
 */

import { aircraftName } from "./aircraft-families";
import { type AircraftPageDef, aircraftPagesFor } from "./aircraft-pages";
import { type AirlineFactsEntry, factsForCode } from "./rollout-facts";

/** A chart as kept by the tracker job, by family (airline-count.ts). */
export interface KeptChart {
  asOf: string;
  types: ReadonlyArray<{ family: string; segment: string; connected: number; total: number }>;
}

export type ChartShare =
  /** The percentage the chart itself printed, as the typed fact quotes it. */
  | { kind: "stated"; percent: number }
  /** The kept rows added up: the chart's percentage is not kept. */
  | { kind: "rows"; connected: number; total: number };

export interface ChartReading {
  /** The chart's own date, YYYY-MM-DD. */
  asOf: string;
  /** Connected aircraft per family, for the airline's own types this reading
   * states. A family it doesn't state is absent, never 0. */
  connected: ReadonlyMap<string, number>;
  /** The chart's fleet size per family, where the reading carries one (kept
   * charts do; typed facts state only some). */
  total: ReadonlyMap<string, number>;
  share: ChartShare | null;
  source: { label: string; url: string };
}

/** A type's count moved between two readings: on some day after `after` and
 * no later than `by`. */
export interface ChartChange {
  family: string;
  from: number;
  to: number;
  after: string;
  by: string;
}

/** One of the airline's own types: its page's slug, null where no page is
 * defined for it. */
export type ChartedType = Pick<AircraftPageDef, "family" | "short"> & { slug: string | null };

export interface ChartTimeline {
  /** Oldest first. */
  readings: ChartReading[];
  /** The airline's own types: those its type pages list, in their order, then
   * any other that a kept chart counts. */
  types: readonly ChartedType[];
  /** Newest first. */
  changes: ChartChange[];
}

/** The typed chart facts, superseded ones included: an older chart's counts
 * are the record this page keeps. */
function typedReadings(entry: AirlineFactsEntry, types: readonly AircraftPageDef[]) {
  const family = new Map(types.map((t) => [t.slug, t.family]));
  const out: ChartReading[] = [];
  for (const f of entry.facts) {
    if (!f.asOf || !f.officialCounts || !/^\d{4}-\d{2}-\d{2}$/.test(f.asOf)) continue;
    const connected = new Map<string, number>();
    for (const [slug, n] of Object.entries(f.officialCounts)) {
      const fam = family.get(slug);
      if (fam) connected.set(fam, n);
    }
    out.push({
      asOf: f.asOf,
      connected,
      total: new Map(),
      share: f.officialShare !== undefined ? { kind: "stated", percent: f.officialShare } : null,
      source: { label: f.source.label, url: f.source.url },
    });
  }
  return out;
}

/**
 * The chart facts typed into rollout-facts.ts as dated counts by family,
 * oldest first: the airline's own charts from before this site kept them. They
 * carry no fleet sizes and never passed the stored chart's bounds, so a pace
 * reads them only where no kept chart is far enough back (ownChartPace).
 */
export function typedChartCounts(
  code: string,
  entry: AirlineFactsEntry | null = factsForCode(code)
): Array<{ asOf: string; types: Array<{ family: string; connected: number }> }> {
  const types = aircraftPagesFor(code);
  if (!entry || types.length === 0) return [];
  return typedReadings(entry, types)
    .map((r) => ({
      asOf: r.asOf,
      types: [...r.connected].map(([family, connected]) => ({ family, connected })),
    }))
    .filter((r) => r.types.length > 0)
    .sort((a, b) => a.asOf.localeCompare(b.asOf));
}

function keptReading(
  chart: KeptChart,
  types: readonly ChartedType[],
  source: { label: string; url: string }
): ChartReading {
  const own = new Set(types.map((t) => t.family));
  const connected = new Map<string, number>();
  const total = new Map<string, number>();
  for (const t of chart.types) {
    if (!own.has(t.family)) continue;
    connected.set(t.family, t.connected);
    total.set(t.family, t.total);
  }
  const sum = (pick: (t: KeptChart["types"][number]) => number) =>
    chart.types.reduce((s, t) => s + pick(t), 0);
  const all = sum((t) => t.total);
  return {
    asOf: chart.asOf,
    connected,
    total,
    share: all > 0 ? { kind: "rows", connected: sum((t) => t.connected), total: all } : null,
    source,
  };
}

/** Moves between consecutive readings that both state the type, newest first. */
export function chartChanges(
  readings: readonly ChartReading[],
  types: readonly ChartedType[]
): ChartChange[] {
  const out: ChartChange[] = [];
  for (let i = 1; i < readings.length; i++) {
    const [before, after] = [readings[i - 1], readings[i]];
    for (const t of types) {
      const from = before.connected.get(t.family);
      const to = after.connected.get(t.family);
      if (from === undefined || to === undefined || from === to) continue;
      out.push({ family: t.family, from, to, after: before.asOf, by: after.asOf });
    }
  }
  return out.reverse();
}

/**
 * The airline's chart readings: typed facts and kept charts merged by date.
 * On a date both have, the kept chart's counts and fleet sizes stand and the
 * percentage the chart printed is kept over the rows' sum. Null for an
 * airline with no chart reading at all.
 */
export function chartTimeline(
  code: string,
  kept: readonly KeptChart[],
  tracker: { label: string; url: string } | null,
  entry: AirlineFactsEntry | null = factsForCode(code)
): ChartTimeline | null {
  const pages = aircraftPagesFor(code);
  if (pages.length === 0) return null;
  const others = new Set(
    kept.flatMap((c) => c.types.filter((t) => t.segment !== "partner").map((t) => t.family))
  );
  for (const p of pages) others.delete(p.family);
  const types: ChartedType[] = [
    ...pages,
    ...[...others].map((family) => ({ family, short: aircraftName(family), slug: null })),
  ];
  const byDate = new Map<string, ChartReading>();
  for (const r of entry ? typedReadings(entry, pages) : []) byDate.set(r.asOf, r);
  for (const c of tracker ? kept : []) {
    const k = keptReading(c, types, tracker as { label: string; url: string });
    const typed = byDate.get(c.asOf);
    byDate.set(
      c.asOf,
      typed?.share?.kind === "stated" ? { ...k, share: typed.share, source: typed.source } : k
    );
  }
  const readings = [...byDate.values()].sort((a, b) => a.asOf.localeCompare(b.asOf));
  if (readings.length === 0) return null;
  return { readings, types, changes: chartChanges(readings, types) };
}
