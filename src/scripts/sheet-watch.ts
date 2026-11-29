/**
 * Between the hourly sheet reads, a look at one small tab tells whether the
 * roster moved, and runs the full read early when it did.
 *
 * The mainline workbook's "Starlink Summary" tab is the sheet owners' per-type
 * roll-up: a "Total Planned" column that counts every Starlink row of each
 * type, and monthly columns that count the dated ones. A row turned Starlink
 * or taken back moves its type's figures. In the 14 days to 29 Nov 2026 nearly
 * every new United tail was a mainline listing, and the full read is the only
 * thing between the sheet's row and our count when our checks hold nothing
 * against the tail; hourly, that wait was half an hour on average and up to an
 * hour.
 *
 * The look is one ~1 KB CSV export where the full read is two tab lists and 22
 * tabs, so six looks an hour cost less than one read. It changes no rule: the
 * full read it starts is the hourly one, same code, same refusal floor, and
 * the hourly job keeps its own schedule as the floor under it. A look that
 * fails, or answers with anything but the summary, starts nothing. The text
 * last acted on is kept in meta, so a restart neither misses a change nor
 * starts a read for one it already acted on.
 */

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { getMeta, setMeta } from "../database/database";
import { type JobClock, type JobHandle, startJob } from "../utils/job-runner";
import { info, warn } from "../utils/logger";
import { FLEET_SHEETS, SHEET_SUMMARY_GID, fetchSheetCsv } from "../utils/utils";

export const SHEET_WATCH_INTERVAL_MS = 10 * 60 * 1000;

const SUMMARY_META = "sheetSummaryHash";
/** A line every summary carries; a sign-in page or an error body does not. */
const SUMMARY_MARK = "Total Fleet Cumulative";

const MAINLINE_DOC = FLEET_SHEETS.find((s) => s.fleet === "mainline")?.docId as string;

export type SheetWatchOutcome = "first_look" | "unchanged" | "changed" | "unreadable" | "busy";

export interface SheetWatchDeps {
  /** The summary tab's CSV text. */
  fetchSummary?: () => Promise<string>;
  /** The full sheet read, as the hourly job runs it. */
  scrape: () => Promise<unknown>;
  /** True while a full read is already running (hourly or ours). */
  scrapeRunning?: () => boolean;
}

function summaryPrint(csv: string): string | null {
  if (!csv.includes(SUMMARY_MARK)) return null;
  const rows = csv
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.replace(/,/g, "").trim() !== "");
  return createHash("sha256").update(rows.join("\n")).digest("hex");
}

/** One look: read the summary, and run the full read when it moved. */
export async function lookAtSheet(db: Database, deps: SheetWatchDeps): Promise<SheetWatchOutcome> {
  const fetchSummary = deps.fetchSummary ?? (() => fetchSheetCsv(MAINLINE_DOC, SHEET_SUMMARY_GID));
  let print: string | null = null;
  try {
    print = summaryPrint(await fetchSummary());
  } catch (err) {
    warn("Sheet watch: summary tab unreadable", err instanceof Error ? err.message : String(err));
    return "unreadable";
  }
  if (print === null) {
    warn("Sheet watch: summary tab answered without its totals; nothing started");
    return "unreadable";
  }
  const last = getMeta(db, SUMMARY_META, "UA");
  if (last === print) return "unchanged";
  if (deps.scrapeRunning?.()) return "busy";
  setMeta(db, SUMMARY_META, print, "UA");
  if (last === null) return "first_look";
  info("Sheet watch: the summary tab moved, reading the sheet now");
  await deps.scrape();
  return "changed";
}

export function startSheetWatch(
  db: Database,
  deps: SheetWatchDeps & { clock?: JobClock }
): JobHandle {
  return startJob({
    name: "sheet_watch",
    intervalMs: SHEET_WATCH_INTERVAL_MS,
    initialDelayMs: SHEET_WATCH_INTERVAL_MS,
    clock: deps.clock,
    run: () => lookAtSheet(db, deps),
  });
}
