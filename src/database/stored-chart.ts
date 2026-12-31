/**
 * An airline's own chart as the daily tracker job stored it in fleet_progress,
 * read back by aircraft family with the chart's own date, under the date and
 * count bounds of chart-bounds.ts. Pure over the stored rows, so the headline
 * (airline-count.ts) and the type rule's count check (database.ts) read one
 * chart the same way.
 */

import { SHEET_CODE_TO_FAMILY } from "../airlines/aircraft-pages";
import { AIRLINES } from "../airlines/registry";
import type { FleetProgressRow } from "../types";
import {
  CHART_MAX_HEADLINE_AGE_DAYS,
  type ChartProblem,
  chartCountProblem,
  chartDateProblem,
} from "./chart-bounds";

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

/** `chart` is null without rows (nothing to report), and null with a
 * `problem` when the stored rows carry no date or fail the date or count
 * bounds. */
export type ChartRead =
  | { chart: StoredChart; problem: null }
  | { chart: null; problem: ChartProblem | null };

export function chartFromRows(
  stored: ReadonlyArray<Omit<FleetProgressRow, "airline" | "fetched_at">>,
  today: string
): ChartRead {
  const none: ChartRead = { chart: null, problem: null };
  const rows = stored.filter((r) => r.type_code !== "Totals");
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

/**
 * Whose chart counts an airline's aircraft of one family: its own tracker's,
 * or that of the airline whose programme names the family as a partner's
 * (Alaska's chart counts Hawaiian's A321neos and A330s). Null where no
 * airline publishes one.
 */
export function chartOwnerOf(airline: string, family: string): string | null {
  if (AIRLINES[airline]?.officialTracker) return airline;
  const owner = Object.values(AIRLINES).find(
    (a) =>
      a.officialTracker &&
      a.programmePartners?.partners.some(
        (p) => p.airline === airline && p.families.includes(family)
      )
  );
  return owner?.code ?? null;
}
