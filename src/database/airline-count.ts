/**
 * An airline's own stored chart beside the tails this site can name.
 *
 * Alaska publishes connected and pending counts by aircraft type and no
 * per-tail status, so its chart can count aircraft that no source names. The
 * daily tracker job stores the chart in fleet_progress with the chart's own
 * date; this reads it back and attaches it to the programme headline only
 * while it counts more than the named tails and sits inside chart-bounds.ts:
 * a real, recent date and fleet sizes near the fleet list's. A chart that
 * fails is absent from every headline, and the failure is logged and counted.
 * Nothing here is a count: a figure shows with its stored date or not at all.
 */

import type { Database } from "bun:sqlite";
import { SHEET_CODE_TO_FAMILY } from "../airlines/aircraft-pages";
import { AIRLINES } from "../airlines/registry";
import type { MainlineEvidence } from "../airlines/rollout-evidence";
import { requestMemo } from "../utils/ttl-cache";
import {
  CHART_MAX_HEADLINE_AGE_DAYS,
  type ChartProblem,
  chartCountProblem,
  chartDateProblem,
  chartRosterProblem,
  isCalendarDay,
  reportChartRejected,
  utcDay,
} from "./chart-bounds";
import { getChartHistory, getFleetProgress } from "./database";
import {
  type AirlineChartCount,
  type AirlineChartGaps,
  type ProgrammeHeadline,
  countRoster,
  programmeHeadline,
  programmeRoster,
  tenantProgrammeRoster,
} from "./roster";
import { equippedSql } from "./sql/equipped";

export interface ChartType {
  family: string;
  /** The tracker's own grouping: express, mainline_nb, mainline_wb, partner. */
  segment: string;
  connected: number;
  total: number;
}

export interface StoredChart {
  asOf: string;
  types: ChartType[];
}

type ChartRead =
  | { chart: StoredChart; problem: null }
  | { chart: null; problem: ChartProblem | null };

/**
 * The stored chart by family. `chart` is null without a tracker or rows
 * (nothing to report), and null with a `problem` when the stored rows carry
 * no date or fail the date or count bounds.
 */
function storedChart(db: Database, code: string, today: string): ChartRead {
  return requestMemo(db, `storedChart:${code}:${today}`, () => readStoredChart(db, code, today));
}

function readStoredChart(db: Database, code: string, today: string): ChartRead {
  const none: ChartRead = { chart: null, problem: null };
  if (!AIRLINES[code]?.officialTracker) return none;
  const rows = getFleetProgress(db, code).filter((r) => r.type_code !== "Totals");
  const asOf = rows.find((r) => r.sheet_updated)?.sheet_updated ?? null;
  if (rows.length === 0) return none;
  // A chart whose date line was missing or unreadable is stored undated.
  if (!asOf) return { chart: null, problem: { reason: "date_invalid", detail: "no chart date" } };
  const dated = chartDateProblem(asOf, today, CHART_MAX_HEADLINE_AGE_DAYS);
  if (dated) return { chart: null, problem: dated };
  const byFamily = new Map<string, ChartType>();
  for (const r of rows) {
    const family = SHEET_CODE_TO_FAMILY[r.type_code];
    if (!family) continue;
    // A null or negative stored count fails the row, never reads as zero.
    const sized = { family, connected: r.starlink_complete ?? -1, total: r.total ?? -1 };
    const bad = chartCountProblem([sized]);
    if (bad) return { chart: null, problem: bad };
    const t = byFamily.get(family) ?? { family, segment: r.segment, connected: 0, total: 0 };
    t.connected += sized.connected;
    t.total += sized.total;
    byFamily.set(family, t);
  }
  return byFamily.size > 0
    ? { chart: { asOf, types: [...byFamily.values()] }, problem: null }
    : none;
}

/** The stored chart, checked against the calendar and the fleet list. */
function boundedChart(db: Database, code: string, today: string): ChartRead {
  const read = storedChart(db, code, today);
  if (!read.chart) return read;
  const listed = countRoster(tenantProgrammeRoster(db, code), (t) => t.family);
  const problem = chartRosterProblem(read.chart.types, listed);
  return problem ? { chart: null, problem } : read;
}

/** What keeps the stored chart out of the headline today, if anything: for
 * the daily job to report right after it stores a chart. */
export function validateChartAgainstRoster(
  db: Database,
  code: string,
  today = utcDay()
): ChartProblem | null {
  return boundedChart(db, code, today).problem;
}

/** One type's line on the airline's chart, beside the tails of that type this
 * site names. */
export interface AirlineTypeCount {
  family: string;
  connected: number;
  total: number;
  /** The chart's own "last updated" date, YYYY-MM-DD. */
  asOf: string;
  /** Aircraft of the type this site lists as equipped, tail by tail. */
  named: number;
  /** The chart has no line for the type (leftOutTypeCount): connected and
   * total are ours, not the airline's, and no surface quotes them as its. */
  leftOut?: true;
}

/**
 * The airline's own count for one aircraft family, from the stored chart
 * under the same bounds the headline applies; null without a chart, a line
 * for the family, or a chart that passes.
 */
export function airlineTypeCount(
  db: Database,
  code: string,
  family: string,
  today = utcDay()
): AirlineTypeCount | null {
  const { chart } = boundedChart(db, code, today);
  const line = chart?.types.find((t) => t.family === family);
  if (!chart || !line || line.total <= 0) return null;
  const named = namedOfType(db, code, family);
  return { family, connected: line.connected, total: line.total, asOf: chart.asOf, named };
}

/**
 * A type the airline's chart leaves out while we name none of it, as Alaska's
 * chart has no line for its 11 737-700s: nothing on either list puts Starlink
 * on one, so it prices at none. Its total is the fleet list's and its date the
 * chart's; null wherever the chart has a line for the family, fails its
 * bounds, or we name a tail of it (that tail can fly, so none would be false).
 */
export function leftOutTypeCount(
  db: Database,
  code: string,
  family: string,
  today = utcDay()
): AirlineTypeCount | null {
  const { chart } = boundedChart(db, code, today);
  if (!chart || chart.types.some((t) => t.family === family)) return null;
  const listed = countRoster(tenantProgrammeRoster(db, code), (t) => t.family).get(family);
  if (!listed || listed.total <= 0 || listed.equipped > 0) return null;
  return { family, connected: 0, total: listed.total, asOf: chart.asOf, named: 0, leftOut: true };
}

/** Aircraft of one family this site lists as equipped, tail by tail: our own
 * count, which needs no chart. */
export function namedOfType(db: Database, code: string, family: string): number {
  return countRoster(tenantProgrammeRoster(db, code), (t) => t.family).get(family)?.equipped ?? 0;
}

/** The day the newest equipped listing in the programme was found, if dated. */
function newestNamedDay(db: Database, airlines: readonly string[]): string | null {
  const marks = airlines.map(() => "?").join(",");
  const row = db
    .query(
      `SELECT MAX(substr(sp.DateFound, 1, 10)) AS d FROM starlink_planes sp
       WHERE sp.airline IN (${marks}) AND sp.DateFound GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'
         AND ${equippedSql("sp")}`
    )
    .get(...airlines) as { d: string | null } | null;
  return row?.d ?? null;
}

/**
 * The airline's chart against a programme headline: null unless the chart
 * passes its bounds and counts more aircraft than the headline names. `leads`
 * is false when a named tail is newer than the chart, so an old chart never
 * outranks fresher tails.
 */
export function airlineChartCount(
  db: Database,
  code: string,
  headline: ProgrammeHeadline,
  today = utcDay()
): AirlineChartCount | null {
  const cfg = AIRLINES[code];
  const { chart, problem } = boundedChart(db, code, today);
  if (problem) reportChartRejected(code, "read", problem);
  if (!cfg?.officialTracker || !chart) return null;
  const connected = chart.types.reduce((s, t) => s + t.connected, 0);
  const total = chart.types.reduce((s, t) => s + t.total, 0);
  if (connected <= headline.equipped || total === 0) return null;

  const roster = tenantProgrammeRoster(db, code);
  const ours = countRoster(roster, (t) => t.family);
  const charted = new Map(chart.types.map((t) => [t.family, t]));
  const unnamed = chart.types
    .map((t) => ({ family: t.family, count: t.connected - (ours.get(t.family)?.equipped ?? 0) }))
    .filter((t) => t.count > 0);
  const rosterDiff = [
    ...[...ours].map(([family, o]) => ({
      family,
      ours: o.total,
      chart: charted.get(family)?.total ?? null,
    })),
    ...chart.types
      .filter((t) => !ours.has(t.family))
      .map((t) => ({ family: t.family, ours: 0, chart: t.total as number | null })),
  ].filter((d) => d.ours !== d.chart);

  const named = newestNamedDay(db, [...new Set(roster.map((t) => t.airline))]);
  return {
    connected,
    total,
    asOf: chart.asOf,
    sourceLabel: cfg.officialTracker.label,
    url: cfg.officialTracker.url,
    leads: !named || chart.asOf >= named,
    unnamed,
    rosterDiff,
  };
}

const isMainline = (segment: string) => segment.startsWith("mainline");

/**
 * The chart against the airline's own named tails, type by type. Read apart
 * from airlineChartCount on purpose: that one is gated on the fleet totals,
 * and a type can run ahead on the chart while another runs behind. A partner's
 * types are left out; they are counted by type on both sides.
 */
export function airlineChartGaps(
  db: Database,
  code: string,
  today = utcDay()
): AirlineChartGaps | null {
  const { chart } = boundedChart(db, code, today);
  if (!AIRLINES[code]?.officialTracker || !chart) return null;
  const own = programmeRoster(db, code);
  const named = countRoster(own, (t) => t.family);
  const ownTypes = chart.types.filter((t) => t.segment !== "partner");
  const types = ownTypes
    .map((t) => ({
      family: t.family,
      connected: t.connected,
      total: t.total,
      named: named.get(t.family)?.equipped ?? 0,
    }))
    .filter((t) => t.connected > t.named);
  const mainline = {
    connected: ownTypes.filter((t) => isMainline(t.segment)).reduce((s, t) => s + t.connected, 0),
    named: own.filter((t) => t.fleet === "mainline" && t.equipped).length,
  };
  const mainlineGap = mainline.connected > mainline.named ? mainline : null;
  if (types.length === 0 && !mainlineGap) return null;
  return { asOf: chart.asOf, types, mainline: mainlineGap };
}

/**
 * The stored chart and the named tails by family, for the rollout sentence
 * that names the types with nothing connected (rollout-evidence.ts). Under
 * the headline's bounds: a chart refused there says nothing here either.
 */
export function storedMainlineEvidence(
  db: Database,
  code: string,
  today = utcDay()
): MainlineEvidence {
  const { chart, problem } = boundedChart(db, code, today);
  const named = new Map<string, number>();
  for (const [family, n] of countRoster(programmeRoster(db, code), (t) => t.family)) {
    named.set(family, n.equipped);
  }
  return {
    chart: chart
      ? new Map(chart.types.map((t) => [t.family, t.connected]))
      : problem
        ? "refused"
        : "none",
    named,
    ...(chart ? { charted: { asOf: chart.asOf, types: chart.types } } : {}),
  };
}

/** programmeHeadline with the airline's own chart attached where it applies. */
export function programmeHeadlineWithChart(
  db: Database,
  code: string,
  today = utcDay()
): ProgrammeHeadline | null {
  const headline = programmeHeadline(db, code);
  if (!headline) return null;
  return {
    ...headline,
    airlineCount: airlineChartCount(db, code, headline, today),
    chartGaps: airlineChartGaps(db, code, today),
    chartRefused: boundedChart(db, code, today).problem !== null,
  };
}

/**
 * Every dated chart of the airline's that this site has kept, oldest first:
 * the kept record (fleet_progress_history, written only for a chart that
 * passed its bounds), with today's stored chart in place of its date's kept
 * rows wherever it passes them now. A kept chart whose date is not a real day
 * before today, or with a row that fails the count bounds, is left out whole.
 */
export function storedChartReadings(db: Database, code: string, today = utcDay()): StoredChart[] {
  if (!AIRLINES[code]?.officialTracker) return [];
  const byDate = new Map<string, StoredChart | null>();
  for (const r of getChartHistory(db, code)) {
    if (byDate.get(r.chart_date) === null) continue;
    const family = SHEET_CODE_TO_FAMILY[r.type_code];
    if (!family) continue;
    const sized = { family, connected: r.starlink_complete ?? -1, total: r.total ?? -1 };
    if (!isCalendarDay(r.chart_date) || r.chart_date > today || chartCountProblem([sized])) {
      byDate.set(r.chart_date, null);
      continue;
    }
    const chart = byDate.get(r.chart_date) ?? { asOf: r.chart_date, types: [] };
    const t = chart.types.find((x) => x.family === family);
    if (t) {
      t.connected += sized.connected;
      t.total += sized.total;
    } else chart.types.push({ ...sized, segment: r.segment });
    byDate.set(r.chart_date, chart);
  }
  // Today's chart, where it passes its bounds, is the newest word on its date.
  const current = boundedChart(db, code, today).chart;
  if (current) byDate.set(current.asOf, current);
  return [...byDate.values()]
    .filter((c): c is StoredChart => c !== null && c.types.length > 0)
    .sort((a, b) => a.asOf.localeCompare(b.asOf));
}
