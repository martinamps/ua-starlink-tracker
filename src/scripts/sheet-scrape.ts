/**
 * Hourly UA spreadsheet scrape cycle: roster replace + the airline-agnostic
 * maintenance phases (fleet sync, contradiction sweep, consensus + type
 * reconcile), after the precision score, which runs first so that no sheet
 * outcome can skip it. A refused roster replace skips ONLY the replace — the
 * maintenance phases don't depend on the just-parsed roster and must keep
 * healing on stale data.
 */

import type { Database } from "bun:sqlite";
import type { AirlineCode } from "../airlines/registry";
import {
  type FirstReadEvent,
  SHEET_ROSTER_WHERE,
  reconcileConsensus,
  reconcileTypeDeterministicFleets,
  syncSpreadsheetToFleet,
  updateDatabase,
} from "../database/database";
import { applySubfleetOrder } from "../database/sheet-mod-notes";
import { failureKindOf, recordSourceFailure, recordSourceSuccess } from "../database/source-health";
import { COUNTERS, metrics, normalizeAirlineTag, withSpan } from "../observability";
import type { JobRunContext } from "../utils/job-runner";
import { info, error as logError } from "../utils/logger";
import { fetchAllSheets } from "../utils/utils";
import { refreshPipelineAfterTakeBack } from "./fleet-progress-tails";
import { pingFirstRead } from "./indexnow";
import { runPrecisionStep } from "./precision-backtest";
import { computeSurfaceContradictions, emitSweepGauges } from "./surface-sweep";

export interface SheetScrapeResult {
  outcome: "success" | "refused" | "error" | "abandoned";
  refusal?: string;
  total: number;
  starlinkCount: number;
}

export async function runSheetScrape(
  db: Database,
  fetchSheets: typeof fetchAllSheets = fetchAllSheets,
  ctx?: JobRunContext,
  afterTakeBack: typeof refreshPipelineAfterTakeBack = refreshPipelineAfterTakeBack
): Promise<SheetScrapeResult> {
  return withSpan(
    "scraper.update_data",
    async (span): Promise<SheetScrapeResult> => {
      span.setTag("job.type", "background");
      // Before the sheet read, not after the healers: the score reads only
      // the united.com check log, which nothing below writes, and behind the
      // read a thrown, hung or abandoned one left it unsent while checks ran.
      try {
        const precision = runPrecisionStep(db, 14);
        span.setTag("precision_yes_14d", precision.yes.precision);
        span.setTag("precision_no_14d", precision.no.precision);
        const pctOf = (b: { precision: number; n: number }) =>
          `${(b.precision * 100).toFixed(1)}% n=${b.n}`;
        info(
          `Firm-call precision (14d): YES=${pctOf(precision.yes)} · NO=${pctOf(precision.no)} · flight YES=${pctOf(precision.flight.yes)} · flight NO=${pctOf(precision.flight.no)} · other aircraft on ${precision.swap.swaps} of ${precision.swap.identified} checks`
        );
      } catch (err) {
        logError("Precision score failed; the sheet read goes on", err);
      }
      try {
        const listedGids = new Set(
          (
            db
              .query(`SELECT DISTINCT sheet_gid FROM starlink_planes WHERE ${SHEET_ROSTER_WHERE}`)
              .all("UA") as { sheet_gid: string | null }[]
          ).flatMap((r) => (r.sheet_gid ? [r.sheet_gid] : []))
        );
        const { totalAircraftCount, starlinkAircraft, fleetStats, modNotes, sheetOrder } =
          await fetchSheets({
            listedGids,
          });
        // A run the job runner has abandoned (stuck escape) can still have its
        // sheet fetch resolve minutes later. Its DELETE/re-INSERT + lastUpdated
        // stamp would silently regress the successor's roster under a fresh
        // freshness gauge — log and discard before any write.
        if (ctx && !ctx.isCurrent()) {
          info("sheet-scrape: run was abandoned mid-fetch; discarding results, no writes");
          span.setTag("result", "abandoned");
          return { outcome: "abandoned", total: 0, starlinkCount: 0 };
        }
        const takenBack: string[] = [];
        const refusal = updateDatabase(
          db,
          totalAircraftCount,
          starlinkAircraft,
          fleetStats,
          "UA",
          modNotes,
          takenBack
        );
        if (refusal) {
          // Roster sanity floor tripped (e.g. 200-with-HTML parsed to ~0 rows)
          // — same observable shape as fleet-sync's aborted path.
          span.setTag("error", true);
          span.setTag("abort_reason", refusal);
          recordSourceFailure(db, "sheet_scrape", "UA", "refused");
          metrics.increment(COUNTERS.SCRAPER_SYNC, {
            source: "sheet",
            airline: normalizeAirlineTag("UA"),
            status: "aborted",
          });
        } else {
          metrics.increment(COUNTERS.SCRAPER_SYNC, {
            source: "sheet",
            airline: normalizeAirlineTag("UA"),
            status: "success",
          });
          recordSourceSuccess(db, "sheet_scrape", "UA");
          span.setTag("total_aircraft", totalAircraftCount);
          span.setTag("starlink_count", starlinkAircraft.length);
          info(
            `Updated data: ${starlinkAircraft.length} Starlink aircraft out of ${totalAircraftCount} total`
          );
        }

        const synced = syncSpreadsheetToFleet(db, "UA");
        if (synced > 0) {
          info(`Synced ${synced} new planes to united_fleet`);
          span.setTag("synced_to_fleet", synced);
        }

        // Check order only, from this read's own rows: a refused read's rows
        // are not trusted for the roster, so not for this either.
        if (!refusal && sheetOrder) {
          const hinted = applySubfleetOrder(db, "UA", sheetOrder);
          span.setTag("subfleet_order_hints", hinted);
        }

        // Sweep before the healers so the gauge measures pre-heal drift, not 0.
        const sweep = computeSurfaceContradictions(db);
        emitSweepGauges(sweep);
        span.setTag("surface_contradictions", sweep.contradictions.length);
        if (sweep.contradictions.length > 0) {
          info(
            `Surface contradictions: ${sweep.contradictions.length} tails — ${sweep.contradictions
              .slice(0, 5)
              .map((c) => c.tail)
              .join(", ")}${sweep.contradictions.length > 5 ? "…" : ""}`
          );
        }

        const firstReads: FirstReadEvent[] = [];
        const healed = reconcileConsensus(db, undefined, firstReads);
        // The same pages when a first-read count is made and when one is
        // taken back (united-verdict.ts announceFirstRead).
        for (const e of firstReads) pingFirstRead(e.airline as AirlineCode, e.tail, e.outcome);
        if (firstReads.length > 0) span.setTag("first_read_events", firstReads.length);
        if (healed > 0) {
          info(`Consensus reconciliation healed ${healed} tails`);
          span.setTag("consensus_healed", healed);
        }

        const typeReconciled = reconcileTypeDeterministicFleets(db);
        if (typeReconciled > 0) span.setTag("type_reconciled", typeReconciled);

        if (refusal) {
          return { outcome: "refused", refusal, total: 0, starlinkCount: 0 };
        }
        // Last, and never the scrape's failure: the healers above have run.
        if (takenBack.length > 0) {
          await afterTakeBack(db, takenBack).catch((err) =>
            logError("Pipeline re-read after a sheet take-back failed", err)
          );
        }
        return {
          outcome: "success",
          total: totalAircraftCount,
          starlinkCount: starlinkAircraft.length,
        };
      } catch (err) {
        logError("Error updating starlink data", err);
        span.setTag("error", true);
        recordSourceFailure(db, "sheet_scrape", "UA", failureKindOf(err));
        metrics.increment(COUNTERS.SCRAPER_SYNC, {
          source: "sheet",
          airline: normalizeAirlineTag("UA"),
          status: "error",
        });
        return { outcome: "error", total: 0, starlinkCount: 0 };
      }
    },
    { "job.type": "background" }
  );
}
