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
  heldSheetChanges,
  reconcileConsensus,
  reconcileTypeDeterministicFleets,
  syncSpreadsheetToFleet,
  updateDatabase,
} from "../database/database";
import {
  recordFleetStanding,
  reportLeavers,
  reportLeaversBlocked,
} from "../database/fleet-standing";
import { admitFutureTabTails } from "../database/future-tails";
import { SHEET_DAILY_LIMIT } from "../database/listing-rule";
import { fleetRoster } from "../database/roster";
import { applySheetFitLabels } from "../database/sheet-fit-labels";
import { applySubfleetOrder } from "../database/sheet-mod-notes";
import { failureKindOf, recordSourceFailure, recordSourceSuccess } from "../database/source-health";
import {
  COUNTERS,
  GAUGES,
  metrics,
  normalizeAirlineTag,
  normalizeSheetHoldReason,
  withSpan,
} from "../observability";
import type { JobRunContext } from "../utils/job-runner";
import { info, error as logError } from "../utils/logger";
import { FUTURE_SHEET_TAB, type HeldSheetTab, fetchAllSheets, sheetTabKey } from "../utils/utils";
import { refreshPipelineAfterTakeBack } from "./fleet-progress-tails";
import { pingFirstRead } from "./indexnow";
import { runPrecisionStep } from "./precision-backtest";
import { computeSurfaceContradictions, emitSweepGauges } from "./surface-sweep";

export interface SheetScrapeResult {
  outcome: "success" | "refused" | "error" | "abandoned";
  refusal?: string;
  total: number;
  /** Tabs whose stored listings stood this read. */
  held?: number;
  starlinkCount: number;
}

/** A held tab is a person's to sort: say so every read, loudly, and keep
 * the "every tab read" source failing so a hold that lasts alarms. A refused
 * read wrote nothing, so it says nothing about the tabs. */
function reportSheetHolds(
  db: Database,
  held: readonly HeldSheetTab[],
  listed: ReadonlyArray<{ sheet_gid: string | null; fleet: string | null; n: number }>,
  refusal: string | null
): void {
  if (!refusal && held.length === 0) recordSourceSuccess(db, "sheet_tabs", "UA");
  if (!refusal && held.length > 0) recordSourceFailure(db, "sheet_tabs", "UA", "partial");
  for (const h of held) {
    // The counter is tabs held while the others were read: a refused read
    // read nothing in, so it held nothing either.
    if (!refusal) {
      metrics.increment(COUNTERS.SHEET_TAB_HELD, {
        airline: normalizeAirlineTag("UA"),
        reason: normalizeSheetHoldReason(h.reason),
      });
    }
    const stored =
      listed.find((r) => r.sheet_gid === String(h.gid) && (r.fleet ?? "express") === h.fleet)?.n ??
      0;
    const what =
      h.reason === "vanished"
        ? "no longer exists upstream; once its tails are sorted, drop its gid from FLEET_SHEETS"
        : "failed to load";
    logError(
      `Sheet tab gid=${h.gid} (${h.fleet}) ${what}. ${refusal ? "The read was refused, so nothing changed" : `Holding its ${stored} stored listings as they are; every other tab was read`}`
    );
  }
}

/** More planes added or dropped in a day than we let through wait for a person
 * (listing-rule.ts): the log says so every read, with the way to let them in. */
function reportHeldChanges(db: Database): void {
  const held = heldSheetChanges(db, "UA");
  for (const change of ["added", "dropped"] as const) {
    metrics.gauge(GAUGES.SHEET_CHANGES_HELD, held[change].length, {
      airline: normalizeAirlineTag("UA"),
      change,
    });
    if (held[change].length === 0) continue;
    logError(
      `The sheet ${change} more than ${SHEET_DAILY_LIMIT} planes in a day. ${held[change].length} wait for a person, ${change === "added" ? "out of the count" : "still in it"}: ${held[change].join(", ")}. If the change is right, move SHEET_CHANGES_REVIEWED_THROUGH (database/listing-rule.ts) past it`
    );
  }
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
        const listed = (
          db
            .query(
              `SELECT sheet_gid, fleet, COUNT(*) AS n FROM starlink_planes WHERE ${SHEET_ROSTER_WHERE} GROUP BY sheet_gid, fleet`
            )
            .all("UA") as { sheet_gid: string | null; fleet: string | null; n: number }[]
        ).filter((r) => r.sheet_gid);
        const {
          totalAircraftCount,
          starlinkAircraft,
          fleetStats,
          modNotes,
          sheetOrder,
          fitLabels = [],
          held = [],
          readTails = new Set<string>(),
          futureTails = null,
          roll = [],
        } = await fetchSheets({
          listedTabs: new Set(
            listed.map((r) => sheetTabKey(r.fleet ?? "express", r.sheet_gid as string))
          ),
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
        // Before the first write: a dropped listing can take a plane out too.
        const rosterBefore = fleetRoster(db, "UA");
        const takenBack: string[] = [];
        const refusal = updateDatabase(
          db,
          totalAircraftCount,
          starlinkAircraft,
          fleetStats,
          "UA",
          modNotes,
          takenBack,
          { tabs: held.map((h) => ({ gid: String(h.gid), fleet: h.fleet })), readTails }
        );
        reportSheetHolds(db, held, listed, refusal);
        span.setTag("sheet_tabs_held", held.length);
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
            status: held.length > 0 ? "partial" : "success",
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

        // After the listing's own rows, so a jet a real tab lists this read
        // keeps that row. A refused read's rows are not trusted for this.
        if (!refusal && futureTails) {
          const joined = admitFutureTabTails(db, "UA", futureTails, FUTURE_SHEET_TAB.fleet);
          span.setTag("future_tab_joined", joined.length);
        }

        // After every writer of rows above, so a new row is stamped the same hour.
        if (!refusal) {
          const moved = recordFleetStanding(db, "UA", roll, { whole: held.length === 0 });
          span.setTag("roster_joined", moved.joined.length);
          span.setTag("roster_left", moved.left.length);
        }

        // Check order only, from this read's own rows: a refused read's rows
        // are not trusted for the roster, so not for this either.
        if (!refusal && sheetOrder) {
          const hinted = applySubfleetOrder(db, "UA", sheetOrder);
          span.setTag("subfleet_order_hints", hinted);
        }

        // Check pace only, and like the order never from a refused read.
        if (!refusal) {
          const moved = applySheetFitLabels(
            db,
            "UA",
            fitLabels,
            held.length > 0 ? readTails : undefined
          );
          span.setTag("fit_labels", fitLabels.length);
          span.setTag("fit_label_moves", moved.length);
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

        reportHeldChanges(db);
        reportLeavers("UA", rosterBefore, fleetRoster(db, "UA"));
        reportLeaversBlocked(db, "UA");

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
          held: held.length,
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
