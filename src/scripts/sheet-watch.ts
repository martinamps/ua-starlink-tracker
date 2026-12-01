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
 *
 * The watch starts at most one full read per SHEET_WATCH_MIN_READ_GAP_MS. A
 * cell that changed on every look (a NOW() stamp, say) would otherwise start
 * 144 full reads a day. A change seen inside the gap is left unrecorded, so the
 * first look after the gap acts on it; the hourly read may take it first.
 */

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { getMeta, metaJobStamps, setMeta } from "../database/database";
import {
  type JobClock,
  type JobHandle,
  type JobRunContext,
  type JobStampStore,
  startJob,
  usableStampMs,
} from "../utils/job-runner";
import { info, warn } from "../utils/logger";
import { FLEET_SHEETS, SHEET_SUMMARY_GID, fetchSheetCsv } from "../utils/utils";

export const SHEET_WATCH_INTERVAL_MS = 10 * 60 * 1000;
export const SHEET_WATCH_MIN_READ_GAP_MS = 30 * 60 * 1000;

const SUMMARY_META = "sheetSummaryHash";
const READ_AT_META = "sheetWatchReadAt";
/** A line every summary carries; a sign-in page or an error body does not. */
const SUMMARY_MARK = "Total Fleet Cumulative";

const MAINLINE_DOC = FLEET_SHEETS.find((s) => s.fleet === "mainline")?.docId as string;

export type SheetWatchOutcome =
  | "first_look"
  | "unchanged"
  | "changed"
  | "unreadable"
  | "busy"
  | "held";

export interface SheetWatchDeps {
  /** The summary tab's CSV text. */
  fetchSummary?: () => Promise<string>;
  /** The full sheet read, as the hourly job runs it; ctx lets an abandoned
   * read drop its results instead of writing over its successor's. */
  scrape: (ctx?: JobRunContext) => Promise<unknown>;
  /** True while a full read is already running (hourly or ours). */
  scrapeRunning?: () => boolean;
  now?: () => number;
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
export async function lookAtSheet(
  db: Database,
  deps: SheetWatchDeps,
  ctx?: JobRunContext
): Promise<SheetWatchOutcome> {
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
  if (last === null) {
    setMeta(db, SUMMARY_META, print, "UA");
    return "first_look";
  }
  const now = (deps.now ?? Date.now)();
  const lastRead = Number(getMeta(db, READ_AT_META, "UA"));
  if (lastRead > 0 && lastRead <= now && now - lastRead < SHEET_WATCH_MIN_READ_GAP_MS) {
    return "held";
  }
  setMeta(db, SUMMARY_META, print, "UA");
  setMeta(db, READ_AT_META, String(now), "UA");
  info("Sheet watch: the summary tab moved, reading the sheet now");
  await deps.scrape(ctx);
  return "changed";
}

const JOB_NAME = "sheet_watch";

/**
 * The watch's last look is stamped in meta, beside the hourly read's own, so a
 * restart picks up the ten-minute pace where it left it: about forty restarts
 * a day each set a fresh ten-minute wait, and some 24 of 144 looks a day were
 * never made (30 Nov 2026). With the stamp, the first look after a boot comes
 * ten minutes after the last one, or at once if that is past. Without a usable
 * stamp (none yet, unreadable, or ahead of the clock) it waits a whole interval,
 * so no restart can bring a look sooner than ten minutes after the one before.
 */
export function startSheetWatch(
  db: Database,
  deps: SheetWatchDeps & { clock?: JobClock; stamps?: JobStampStore }
): JobHandle {
  const stamps = deps.stamps ?? metaJobStamps(db);
  let last: number | null = null;
  try {
    last = stamps.read(JOB_NAME);
  } catch {
    // startJob reads it again, and logs the failure there.
  }
  const now = deps.clock?.now() ?? Date.now();
  return startJob({
    name: JOB_NAME,
    intervalMs: SHEET_WATCH_INTERVAL_MS,
    initialDelayMs: usableStampMs(last, now) === null ? SHEET_WATCH_INTERVAL_MS : 0,
    stamps,
    clock: deps.clock,
    run: (ctx) => lookAtSheet(db, { now: deps.clock?.now, ...deps }, ctx),
  });
}
