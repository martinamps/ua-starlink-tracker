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
import type { FleetProgressRow } from "../types";
import { requestMemo } from "../utils/ttl-cache";
import {
  type ChartProblem,
  chartCountProblem,
  chartLostTypeProblem,
  chartRosterProblem,
  chartSuccessionProblem,
  isCalendarDay,
  reportChartRejected,
  utcDay,
} from "./chart-bounds";
import { getChartHistory, getFleetProgress } from "./database";
import {
  type AirlineChartCount,
  type AirlineChartGaps,
  type AirlineChartTypes,
  type ProgrammeHeadline,
  countRoster,
  programmeHeadline,
  programmeRoster,
  tenantProgrammeRoster,
} from "./roster";
import { type ChartRead, type ChartType, type StoredChart, chartFromRows } from "./stored-chart";

/** The stored chart by family (stored-chart.ts), for an airline that publishes one. */
function storedChart(db: Database, code: string, today: string): ChartRead {
  return requestMemo(db, `storedChart:${code}:${today}`, () =>
    AIRLINES[code]?.officialTracker
      ? chartFromRows(getFleetProgress(db, code), today)
      : { chart: null, problem: null }
  );
}

/** The stored chart, checked against the calendar and the fleet list, where
 * the aircraft listed since the chart's date may or may not be on it. */
function boundedChart(db: Database, code: string, today: string): ChartRead {
  return heldToRoster(db, code, storedChart(db, code, today));
}

function heldToRoster(db: Database, code: string, read: ChartRead): ChartRead {
  if (!read.chart) return read;
  const { asOf, types } = read.chart;
  const roster = tenantProgrammeRoster(db, code);
  const drawnAt = Date.parse(`${asOf}T00:00:00Z`) / 1000;
  const byFamily = (tails: typeof roster) => countRoster(tails, (t) => t.family);
  const problem = chartRosterProblem(
    types,
    byFamily(roster),
    byFamily(roster.filter((t) => t.first_seen_at >= drawnAt))
  );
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

/**
 * Why a chart just read must not replace the stored one, if anything. While
 * the stored chart can be shown, a chart the pages would refuse (undated, too
 * old, far from the fleet list) or one that can't follow it
 * (chartSuccessionProblem, chartLostTypeProblem) leaves it standing: Alaska's
 * January chart typed with last year's date would otherwise take the count off
 * every page until Alaska corrected it. Null once the stored chart can't be
 * shown either, its 92 days over or its sizes off our list: then there is
 * nothing to protect, and a wrong refusal here ends by itself.
 */
export function chartReplacementProblem(
  db: Database,
  code: string,
  rows: ReadonlyArray<Omit<FleetProgressRow, "airline" | "fetched_at">>,
  today = utcDay()
): { problem: ChartProblem; kept: StoredChart } | null {
  const kept = boundedChart(db, code, today).chart;
  if (!kept) return null;
  const next = heldToRoster(db, code, chartFromRows(rows, today));
  const listed = countRoster(tenantProgrammeRoster(db, code), (t) => t.family);
  const problem = next.chart
    ? (chartSuccessionProblem(kept.asOf, mostCounted(db, code, today), next.chart) ??
      chartLostTypeProblem(kept.types, next.chart.types, listed))
    : next.problem;
  return problem && { problem, kept };
}

/**
 * The most aircraft of each type that any kept chart counted, or that we list
 * as equipped: what a new chart's gains are measured from. Not from the stored
 * chart alone, since after one that read too low (a type's two cells swapped)
 * the right chart would look like a jump. Our list is there for a chart
 * re-read too low under its own date, whose kept rows it replaces.
 */
function mostCounted(db: Database, code: string, today: string): Map<string, number> {
  const most = new Map<string, number>();
  for (const [family, n] of countRoster(tenantProgrammeRoster(db, code), (t) => t.family))
    most.set(family, n.equipped);
  for (const { types } of storedChartReadings(db, code, today))
    for (const t of types) most.set(t.family, Math.max(most.get(t.family) ?? 0, t.connected));
  return most;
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

/**
 * The airline's chart against a programme headline: null unless the chart
 * passes its bounds and counts more aircraft than the headline names, and
 * where it is not null it leads (leadCount). The larger figure leads, each
 * said as whose it is, so naming one more tail never lowers the headline:
 * the chart leads until our count reaches it, whatever day each was found.
 * It once stepped aside for any tail named after the chart's date, and
 * Alaska's title fell from 171 to 147 the day one more tail was named.
 */
export function airlineChartCount(
  db: Database,
  code: string,
  headline: ProgrammeHeadline,
  today = utcDay()
): AirlineChartCount | null {
  const { chart, problem } = boundedChart(db, code, today);
  if (problem) reportChartRejected(code, "read", problem);
  if (!chart) return null;
  return countOver(code, chart, chart.types, headline.equipped, tenantProgrammeRoster(db, code));
}

/**
 * airlineChartCount over the aircraft the airline operates itself: the chart's
 * lines without a partner's (Hawaiian's Airbus jets on Alaska's chart), against
 * the `named` ones the hub's row counts. By the same rule: null unless the
 * chart passes its bounds and counts more, and where it is not null it leads.
 * A chart refused here is reported by the whole-programme read.
 */
export function airlineOperatedChartCount(
  db: Database,
  code: string,
  named: number,
  today = utcDay()
): AirlineChartCount | null {
  const { chart } = boundedChart(db, code, today);
  if (!chart) return null;
  const own = chart.types.filter((t) => t.segment !== "partner");
  return countOver(code, chart, own, named, programmeRoster(db, code));
}

/** What `types`, some or all of the chart's lines, add up to beside the same
 * aircraft on our list; null where that is no more than the `named` count. */
function countOver(
  code: string,
  chart: StoredChart,
  types: readonly ChartType[],
  named: number,
  roster: ReturnType<typeof programmeRoster>
): AirlineChartCount | null {
  const tracker = AIRLINES[code]?.officialTracker;
  const connected = types.reduce((s, t) => s + t.connected, 0);
  const total = types.reduce((s, t) => s + t.total, 0);
  if (!tracker || connected <= named || total === 0) return null;

  const ours = countRoster(roster, (t) => t.family);
  const charted = new Map(types.map((t) => [t.family, t]));
  const unnamed = types
    .map((t) => ({ family: t.family, count: t.connected - (ours.get(t.family)?.equipped ?? 0) }))
    .filter((t) => t.count > 0);
  const rosterDiff = [
    ...[...ours].map(([family, o]) => ({
      family,
      ours: o.total,
      chart: charted.get(family)?.total ?? null,
    })),
    ...types
      .filter((t) => !ours.has(t.family))
      .map((t) => ({ family: t.family, ours: 0, chart: t.total as number | null })),
  ].filter((d) => d.ours !== d.chart);

  return {
    connected,
    total,
    asOf: chart.asOf,
    sourceLabel: tracker.label,
    url: tracker.url,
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

/** Every line of the stored chart beside our fleet list, partner types
 * included; null without a chart that passes its bounds. */
export function airlineChartTypes(
  db: Database,
  code: string,
  today = utcDay()
): AirlineChartTypes | null {
  const { chart } = boundedChart(db, code, today);
  if (!chart) return null;
  const listed = countRoster(tenantProgrammeRoster(db, code), (t) => t.family);
  return {
    asOf: chart.asOf,
    types: chart.types.map((t) => ({
      ...t,
      ours: listed.get(t.family) ?? { total: 0, equipped: 0 },
    })),
  };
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
    chartTypes: airlineChartTypes(db, code, today),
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
