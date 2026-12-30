/**
 * Per-tail install-pipeline states from the progress workbooks' cell colors,
 * via the Sheets API grid read (the CSV export the counts ingest uses strips
 * formatting). The workbooks carry their own legend: each summary label's
 * background is that state's color, and each "XXX (line)" mod-location label's
 * background marks tails currently at that station. Colors are community-
 * maintained and drift, so every state must survive a count-validation gate
 * against the same tab's summary rollup before anything is written — a tab
 * whose colors mean something else fails the gate and contributes nothing.
 */

import type { Database } from "bun:sqlite";
import { looksLikeValidTailNumber } from "../airlines/registry";
import {
  getFleetProgressTails,
  insertPipelineEvents,
  metaJobStamps,
  rememberPipelineStates,
  replaceFleetProgressTails,
} from "../database/database";
import { WORKBOOK_MARK_STANDS_SECS } from "../database/listing-rule";
import { recordSyncOutcome } from "../database/source-health";
import { unixNow } from "../database/sql/windows";
import { COUNTERS, GAUGES, metrics, normalizeAirlineTag, withSpan } from "../observability";
import type { FleetProgressTailRow, FleetProgressTailState, PipelineEventRow } from "../types";
import { type JobHandle, startJob } from "../utils/job-runner";
import { info, error as logError, warn } from "../utils/logger";
import { workbookStation } from "../utils/mod-stations";
import { SHEET_FETCH_TIMEOUT_MS } from "../utils/utils";
import { PROGRESS_SHEETS, type ProgressSegment, cleanTypeCode } from "./fleet-progress";

/** One cell: trimmed text plus background as "r,g,b" (0-255 ints), "" if unset. */
export interface GridCell {
  v: string;
  bg: string;
}

const WHITE = "255,255,255";

// Canonical state colors observed across the workbooks — the fallback when a
// tab's own legend doesn't declare a state (the WB tab has no complete label).
// The two darker blues each reconcile a mainline_nb type column's Complete
// count on 2026-09-20 (39M: 2 canonical + 1 of 17,85,204 = 3; 38M: 1 of
// 0,0,255 = 1); both sit past COMPLETE_DISTANCE.
const FALLBACK_STATE_COLORS: ReadonlyMap<string, InternalState> = new Map([
  ["60,120,216", "complete"],
  ["17,85,204", "complete"],
  ["0,0,255", "complete"],
  ["0,255,0", "verification_needed"],
  ["244,204,204", "in_mod"],
]);

// Editors hand-pick "the same blue" imperfectly; anything this close to the
// canonical complete blue still means complete.
const COMPLETE_BLUE = [60, 120, 216];
const COMPLETE_DISTANCE = 40;

type InternalState = FleetProgressTailState | "complete";

export type ProgressTailParsedRow = Omit<FleetProgressTailRow, "airline" | "fetched_at">;

/** What the last read stored of a tail, as getFleetProgressTails gives it. */
export type StoredTailRow = Pick<FleetProgressTailRow, "tail" | "state" | "mod_location">;

export interface TailGridParse {
  /** Rows for states that passed the count gate (never includes complete). */
  rows: ProgressTailParsedRow[];
  /** States whose color tally disagreed with the summary rollup too much. */
  rejected: Array<{ state: string; parsed: number; expected: number | null }>;
  /** Tails whose cell says that they are finished. */
  finished: string[];
  /** Non-legend colors seen on tail cells, for drift logging. */
  unknownColors: Array<{ color: string; count: number }>;
  /** Tails in a Verification/station shared color that their column didn't settle. */
  heldOut: Array<{ tail: string; type_code: string; station: string }>;
  /** What the grid shows of the tab whatever the colors: its type columns and
   * every tail under them. Both empty when no header row was found. */
  listed: { types: string[]; tails: string[] };
}

function colorDistance(a: string, b: number[]): number {
  const pa = a.split(",").map(Number);
  return Math.sqrt((pa[0] - b[0]) ** 2 + (pa[1] - b[1]) ** 2 + (pa[2] - b[2]) ** 2);
}

interface TabLegend {
  stateColors: Map<string, InternalState>;
  locColors: Map<string, { loc: string; future: boolean }>;
  /** Colors the legend gives to not-installed tails (W/O Starlink, In Operation). */
  idleColors: Set<string>;
}

// The legend lives in column A: summary labels carry their state's color, and
// "XXX (line)" entries carry their station's color. A "Future locations"
// heading flips subsequent stations to not-yet-open; "Mod locations" flips
// back (the legend repeats beside long tail listings).
function parseLegend(grid: GridCell[][]): TabLegend {
  const stateColors = new Map<string, InternalState>();
  const locColors = new Map<string, { loc: string; future: boolean }>();
  const idleColors = new Set<string>();
  let future = false;
  for (const row of grid) {
    const cell = row[0];
    if (!cell?.v) continue;
    const label = cell.v;
    const color = cell.bg;
    if (color && color !== WHITE) {
      if (/^(w\/o starlink|in operation)$/i.test(label)) {
        idleColors.add(color);
      } else if (/^(starlink complete|starlink|completed)$/i.test(label)) {
        if (!stateColors.has(color)) stateColors.set(color, "complete");
      } else if (/^verification needed/i.test(label)) {
        if (!stateColors.has(color)) stateColors.set(color, "verification_needed");
      } else if (/^in mod$/i.test(label)) {
        if (!stateColors.has(color)) stateColors.set(color, "in_mod");
      }
      const loc = label.match(/^([A-Z]{3})\s*\(/);
      if (loc && !locColors.has(color)) locColors.set(color, { loc: loc[1], future });
    }
    if (/future locations/i.test(label)) future = true;
    else if (/^mod locations?$/i.test(label)) future = false;
  }
  // Express paints In Mod and In Operation the same yellow; a color that also
  // means "flying without Starlink" can't prove a tail is in mod.
  for (const color of idleColors) stateColors.delete(color);
  return { stateColors, locColors, idleColors };
}

function toCount(raw: string | undefined): number | null {
  if (!raw || raw.includes("%")) return null;
  const n = Number(raw.replace(/[,\s]/g, ""));
  return Number.isFinite(n) ? Math.round(n) : null;
}

// Community counts and colors are both hand-maintained and drift by a tail or
// two; a small gap is normal, a large one means the colors don't mean what the
// legend says (or the legend changed).
function withinTolerance(parsed: number, expected: number | null): boolean {
  if (expected === null) return parsed === 0;
  return Math.abs(parsed - expected) <= Math.max(2, Math.ceil(expected * 0.25));
}

// How much worse the In Mod total may fit with the planes that stayed than
// without them before it sends them back: colors and total drift by a tail or
// two with no plane having moved.
const COUNT_DRIFT = 2;

/**
 * Which tails at a "Future locations??" station are in the shop. The heading
 * alone doesn't say: on 29 Dec 2026 nine planes stood under it, and the tab
 * counted all nine as In Mod. So its own In Mod total decides, by the reading
 * that comes closest. A tail that the last read had in the shop there gets the
 * benefit of COUNT_DRIFT: its cell still says the same, and a total one off
 * must not send it back to "queued", then tell its return as an arrival.
 */
function inShopAtFutureStations(
  future: ProgressTailParsedRow[],
  stored: StoredTailRow[],
  count: { open: number; heldOut: number; expected: number | null }
): ProgressTailParsedRow[] {
  const { open, heldOut, expected } = count;
  if (expected === null) return [];
  // Any held-out tail may be one of the planes that the total counts.
  const gap = (atFuture: number) => {
    const missing = expected - open - atFuture;
    return missing < 0 ? -missing : Math.max(0, missing - heldOut);
  };
  const inShop = new Map(
    stored.filter((r) => r.state === "in_mod").map((r) => [r.tail, r.mod_location])
  );
  // Stored rows are read with their station already through workbookStation.
  const stayed = future.filter((c) => inShop.get(c.tail) === workbookStation(c.mod_location));
  const kept = gap(stayed.length) <= gap(0) + COUNT_DRIFT ? stayed : [];
  return gap(future.length) < gap(kept.length) ? future : kept;
}

// The WB legend gives Verification needed and SAL (G1) the same green. A tail in
// such a color takes the one reading its type column has room for, and none when
// both or neither fit: on 2026-11-13 the 77W column was 1 In Mod, 0 Verification,
// so N2846U was at SAL, not done.
function settleSharedColor(
  tails: number,
  room: { inMod: number; verification: number }
): FleetProgressTailState | null {
  if (room.inMod >= tails && room.verification <= 0) return "in_mod";
  if (room.verification >= tails && room.inMod <= 0) return "verification_needed";
  return null;
}

/** Decode one tab's grid into validated per-tail pipeline rows. `stored` is the
 * tab's last read, for the tails at a future station (inShopAtFutureStations). */
export function parseProgressTailGrid(
  grid: GridCell[][],
  segment: ProgressSegment,
  stored: StoredTailRow[] = []
): TailGridParse {
  const empty: TailGridParse = {
    rows: [],
    rejected: [],
    finished: [],
    unknownColors: [],
    heldOut: [],
    listed: { types: [], tails: [] },
  };
  const headerIdx = grid.findIndex((row) => row.some((c) => c.v === "Totals"));
  if (headerIdx === -1) return empty;
  const header = grid[headerIdx];

  const legend = parseLegend(grid);
  let totalsCol = -1;
  const columns: Array<{ col: number; type: string }> = [];
  for (let col = 1; col < header.length; col++) {
    const raw = header[col]?.v ?? "";
    if (raw === "Totals") {
      totalsCol = col;
      continue;
    }
    const name = cleanTypeCode(raw);
    if (!name || /^total$/i.test(name)) continue;
    columns.push({ col, type: name });
  }
  if (columns.length === 0) return empty;

  // Summary rollup (Totals column, else the sum across type columns) — the
  // expected tally each color-derived state must match.
  const expected = new Map<InternalState, number | null>();
  // Per type column too, for settleSharedColor. These cells are hand-typed (an
  // "o" sat under 78X on 2026-11-13); one that won't parse reads as 0.
  const columnExpected = new Map<number, Partial<Record<InternalState, number>>>();
  let sheetUpdated: string | null = null;
  let tailStart = headerIdx + 1;
  for (let r = headerIdx + 1; r < grid.length; r++) {
    const row = grid[r];
    if (row.slice(1).some((c) => looksLikeValidTailNumber(c.v))) {
      tailStart = r;
      break;
    }
    tailStart = r + 1;
    const label = row[0]?.v ?? "";
    let field: InternalState | null = null;
    if (/^(starlink complete|starlink|completed)$/i.test(label)) field = "complete";
    else if (/^in mod$/i.test(label)) field = "in_mod";
    else if (/^verification needed/i.test(label)) field = "verification_needed";
    else if (/^updated/i.test(label) && !sheetUpdated) {
      sheetUpdated = row.slice(1).find((c) => c.v)?.v ?? null;
    }
    if (!field || expected.has(field)) continue;
    for (const { col } of columns) {
      const n = toCount(row[col]?.v);
      if (n !== null) columnExpected.set(col, { ...columnExpected.get(col), [field]: n });
    }
    if (totalsCol !== -1) {
      expected.set(field, toCount(row[totalsCol]?.v));
    } else {
      const parts = columns.map(({ col }) => toCount(row[col]?.v)).filter((n) => n !== null);
      expected.set(field, parts.length > 0 ? parts.reduce((a, b) => a + b, 0) : null);
    }
  }

  // Classify every tail cell by color. Precedence: the tab's own state colors,
  // then its mod-location colors, then the cross-tab fallbacks, then near-blue
  // as complete. First sighting wins for duplicated tails. A Verification color
  // that is also an open station's waits for settleSharedColor.
  const tally = new Map<InternalState, number>();
  const candidates: ProgressTailParsedRow[] = [];
  const finished: string[] = [];
  const unknown = new Map<string, number>();
  const seen = new Set<string>();
  const columnTally = new Map<number, Map<InternalState, number>>();
  const sharedColorTails = new Map<number, Array<{ type: string; tail: string; loc: string }>>();
  for (let r = tailStart; r < grid.length; r++) {
    for (const { col, type } of columns) {
      const cell = grid[r]?.[col];
      if (!cell || !looksLikeValidTailNumber(cell.v) || seen.has(cell.v)) continue;
      seen.add(cell.v);
      const color = cell.bg;
      if (!color || color === WHITE || legend.idleColors.has(color)) continue;
      let state: InternalState | null = legend.stateColors.get(color) ?? null;
      let loc: string | null = null;
      const station = legend.locColors.get(color);
      if (state === "verification_needed" && station && !station.future) {
        const tails = sharedColorTails.get(col) ?? [];
        tails.push({ type, tail: cell.v, loc: station.loc });
        sharedColorTails.set(col, tails);
        continue;
      }
      if (!state) {
        const locEntry = legend.locColors.get(color);
        if (locEntry) {
          state = locEntry.future ? "scheduled" : "in_mod";
          loc = locEntry.loc;
        }
      }
      state ??= FALLBACK_STATE_COLORS.get(color) ?? null;
      if (!state && colorDistance(color, COMPLETE_BLUE) < COMPLETE_DISTANCE) state = "complete";
      if (!state) {
        unknown.set(color, (unknown.get(color) ?? 0) + 1);
        continue;
      }
      const colTally = columnTally.get(col) ?? new Map<InternalState, number>();
      colTally.set(state, (colTally.get(state) ?? 0) + 1);
      columnTally.set(col, colTally);
      tally.set(state, (tally.get(state) ?? 0) + 1);
      if (state === "complete") {
        finished.push(cell.v);
        continue;
      }
      candidates.push({
        segment,
        type_code: type,
        tail: cell.v,
        state,
        mod_location: loc,
        sheet_updated: sheetUpdated,
      });
    }
  }

  // One answer per column, so a re-sort can't swap two tails' readings. Queued
  // tails take In Mod room (the rollup may count them), which can only hold a
  // tail out; a column with no rollup numbers keeps the legend's state.
  const heldOut: TailGridParse["heldOut"] = [];
  for (const [col, tails] of sharedColorTails) {
    const colExpected = columnExpected.get(col);
    const colTally = columnTally.get(col) ?? new Map<InternalState, number>();
    const inModParsed = (colTally.get("in_mod") ?? 0) + (colTally.get("scheduled") ?? 0);
    const verifParsed = colTally.get("verification_needed") ?? 0;
    const state = colExpected
      ? settleSharedColor(tails.length, {
          inMod: (colExpected.in_mod ?? 0) - inModParsed,
          verification: (colExpected.verification_needed ?? 0) - verifParsed,
        })
      : "verification_needed";
    for (const { type, tail, loc } of tails) {
      if (!state) {
        heldOut.push({ tail, type_code: type, station: loc });
        continue;
      }
      tally.set(state, (tally.get(state) ?? 0) + 1);
      candidates.push({
        segment,
        type_code: type,
        tail,
        state,
        mod_location: state === "in_mod" ? loc : null,
        sheet_updated: sheetUpdated,
      });
    }
  }

  // The gate: each stored state must roughly match the tab's own rollup.
  // "scheduled" has no summary row — it rides on in_mod's verdict, since both
  // come from the same location-color legend.
  const rejected: TailGridParse["rejected"] = [];
  const accepted = new Set<FleetProgressTailState>();
  const inModParsed = tally.get("in_mod") ?? 0;
  const inModExpected = expected.get("in_mod") ?? null;
  const future = candidates.filter((c) => c.state === "scheduled");
  const inShop = inShopAtFutureStations(future, stored, {
    open: inModParsed,
    heldOut: heldOut.length,
    expected: inModExpected,
  });
  if (
    [0, inShop.length, future.length].some((n) => withinTolerance(inModParsed + n, inModExpected))
  ) {
    for (const c of inShop) c.state = "in_mod";
    accepted.add("in_mod");
    accepted.add("scheduled");
  } else {
    rejected.push({ state: "in_mod", parsed: inModParsed, expected: inModExpected });
  }
  const verifParsed = tally.get("verification_needed") ?? 0;
  if (withinTolerance(verifParsed, expected.get("verification_needed") ?? null)) {
    accepted.add("verification_needed");
  } else {
    rejected.push({
      state: "verification_needed",
      parsed: verifParsed,
      expected: expected.get("verification_needed") ?? null,
    });
  }

  return {
    rows: candidates.filter((c) => accepted.has(c.state)),
    rejected,
    finished,
    unknownColors: [...unknown.entries()].map(([color, count]) => ({ color, count })),
    heldOut,
    listed: { types: columns.map((col) => col.type), tails: [...seen] },
  };
}

/**
 * Why a 200 answer is not a read of this tab, or null when it is. Google can
 * answer with an empty grid, one cut above its header, or (the gid reused)
 * another tab; writing that would delete the tab's rows and blank every plane
 * on it until the next good read. A real tab lists every airframe of its fleet
 * in every state, finished ones too, so a grid with no tail under a type
 * column is never "the pipeline emptied". A grid that shares neither a tail
 * nor a type column with what is stored is another tab's: either alone is
 * enough, so deleted tails or renamed columns still land.
 */
export function refusedGridReason(
  parse: TailGridParse,
  stored: Array<Pick<FleetProgressTailRow, "tail" | "type_code">>
): string | null {
  if (parse.listed.types.length === 0) return "no header row with type columns";
  if (parse.listed.tails.length === 0) return "no tail rows under the header";
  if (stored.length === 0) return null;
  const tails = new Set(parse.listed.tails);
  const types = new Set(parse.listed.types);
  if (stored.some((r) => tails.has(r.tail) || types.has(r.type_code))) return null;
  return "none of the stored tails or type columns";
}

/**
 * The stored tails that a read says nothing sure about: their state failed the
 * count gate, and the tab doesn't show them finished or in another state. A
 * total left blank for a day moves no plane, so they stay as last read, for as
 * long as a workbook mark stands.
 */
function unsettledTails(
  parse: TailGridParse,
  stored: Array<Pick<FleetProgressTailRow, "tail" | "state" | "fetched_at">>,
  now = unixNow()
): string[] {
  const failed = new Set(parse.rejected.map((r) => r.state));
  if (failed.has("in_mod")) failed.add("scheduled");
  const settled = new Set([...parse.finished, ...parse.rows.map((r) => r.tail)]);
  return stored
    .filter(
      (r) =>
        failed.has(r.state) &&
        !settled.has(r.tail) &&
        r.fetched_at > now - WORKBOOK_MARK_STANDS_SECS
    )
    .map((r) => r.tail);
}

export type PipelineEventDraft = Omit<PipelineEventRow, "airline" | "observed_at">;

/** Transitions worth announcing, from one validated parse to the next. Exits
 * are deliberately silent: a tail leaving the sheet is ambiguous (finished?
 * pulled from the line? editor cleanup?) — confirmed-live installs reach the
 * feed from the roster data instead. An empty previous snapshot emits nothing
 * (first run would misdate the whole pipeline as today's news). */
export function diffPipelineEvents(
  oldRows: Array<Pick<FleetProgressTailRow, "tail" | "state">>,
  newRows: ProgressTailParsedRow[],
  segment: ProgressSegment
): PipelineEventDraft[] {
  if (oldRows.length === 0) return [];
  const prev = new Map(oldRows.map((r) => [r.tail, r.state]));
  const events: PipelineEventDraft[] = [];
  for (const row of newRows) {
    const was = prev.get(row.tail);
    const base = {
      tail: row.tail,
      type_code: row.type_code,
      segment,
      mod_location: row.mod_location,
    };
    if (row.state === "in_mod" && was !== "in_mod") {
      events.push({ ...base, event: "entered_mod" });
    } else if (row.state === "verification_needed" && was !== "verification_needed") {
      events.push({ ...base, event: "to_verification" });
    } else if (row.state === "scheduled" && was === undefined) {
      events.push({ ...base, event: "queued" });
    }
  }
  return events;
}

const SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";

/** Fetch one tab as a GridCell matrix via the Sheets API (public sheet + API
 * key — no OAuth). Two calls: gid→title, then the formatted grid. */
export async function fetchSheetGrid(
  docId: string,
  gid: number,
  apiKey: string
): Promise<GridCell[][]> {
  // A grid read now also ends an hourly sheet read, which must not hang on it.
  const metaRes = await fetch(
    `${SHEETS_API}/${docId}?fields=sheets.properties(sheetId,title)&key=${apiKey}`,
    { signal: AbortSignal.timeout(SHEET_FETCH_TIMEOUT_MS) }
  );
  if (!metaRes.ok) throw new Error(`sheets meta HTTP ${metaRes.status}`);
  const meta = (await metaRes.json()) as {
    sheets?: Array<{ properties?: { sheetId?: number; title?: string } }>;
  };
  const title = meta.sheets?.find((s) => s.properties?.sheetId === gid)?.properties?.title;
  if (!title) throw new Error(`no tab with gid ${gid}`);

  // A1:Z500 covers every workbook's used range; the express tab's raw grid is
  // ~1000 formatted rows of mostly nothing.
  const range = encodeURIComponent(`'${title.replace(/'/g, "''")}'!A1:Z500`);
  const gridRes = await fetch(
    `${SHEETS_API}/${docId}?ranges=${range}&fields=sheets(data(rowData(values(formattedValue,effectiveFormat.backgroundColor))))&key=${apiKey}`,
    { signal: AbortSignal.timeout(SHEET_FETCH_TIMEOUT_MS) }
  );
  if (!gridRes.ok) throw new Error(`sheets grid HTTP ${gridRes.status}`);
  const doc = (await gridRes.json()) as {
    sheets?: Array<{
      data?: Array<{
        rowData?: Array<{
          values?: Array<{
            formattedValue?: string;
            effectiveFormat?: { backgroundColor?: { red?: number; green?: number; blue?: number } };
          }>;
        }>;
      }>;
    }>;
  };
  const rowData = doc.sheets?.[0]?.data?.[0]?.rowData ?? [];
  return rowData.map((row) =>
    (row.values ?? []).map((cell) => {
      const bg = cell.effectiveFormat?.backgroundColor;
      return {
        v: (cell.formattedValue ?? "").trim(),
        bg: bg
          ? [bg.red ?? 0, bg.green ?? 0, bg.blue ?? 0].map((c) => Math.round(c * 255)).join(",")
          : "",
      };
    })
  );
}

export interface FleetProgressTailsSyncResult {
  outcome: "success" | "partial" | "error" | "skipped";
  segments: number;
  rows: number;
}

export async function runFleetProgressTailsSync(
  db: Database,
  fetchGrid: typeof fetchSheetGrid = fetchSheetGrid,
  apiKey: string | undefined = process.env.SHEETS_API_KEY
): Promise<FleetProgressTailsSyncResult> {
  if (!apiKey) {
    info("fleet-progress-tails: SHEETS_API_KEY not set; per-tail ingest skipped");
    return { outcome: "skipped", segments: 0, rows: 0 };
  }
  return withSpan(
    "scraper.fleet_progress_tails",
    async (span): Promise<FleetProgressTailsSyncResult> => {
      span.setTag("job.type", "background");
      const airlineTag = normalizeAirlineTag("UA");
      let failed = 0;
      let written = 0;

      for (const sheet of PROGRESS_SHEETS) {
        try {
          const grid = await fetchGrid(sheet.docId, sheet.gid, apiKey);
          const oldRows = getFleetProgressTails(db, "UA").filter(
            (r) => r.segment === sheet.segment
          );
          const parse = parseProgressTailGrid(grid, sheet.segment, oldRows);
          const refused = refusedGridReason(parse, oldRows);
          if (refused) {
            failed++;
            warn(
              `fleet-progress-tails: ${sheet.segment} answer refused (${refused}); ` +
                `kept ${oldRows.length} stored rows`
            );
            continue;
          }
          const keep = unsettledTails(parse, oldRows);
          for (const rej of parse.rejected) {
            warn(
              `fleet-progress-tails: ${sheet.segment} ${rej.state} failed the count gate ` +
                `(colors say ${rej.parsed}, summary says ${rej.expected ?? "n/a"}) — not read`
            );
          }
          if (keep.length > 0) {
            warn(
              `fleet-progress-tails: ${sheet.segment} kept ${keep.length} rows of the last read`
            );
          }
          if (parse.unknownColors.length > 0) {
            const detail = parse.unknownColors.map((u) => `${u.color}×${u.count}`).join(" ");
            warn(`fleet-progress-tails: ${sheet.segment} unrecognized cell colors: ${detail}`);
          }
          if (parse.heldOut.length > 0) {
            const detail = parse.heldOut.map((h) => `${h.tail}@${h.station}?`).join(" ");
            warn(`fleet-progress-tails: ${sheet.segment} shared-color tails held out: ${detail}`);
          }
          // One unit: the events come from the states that this read replaces, so
          // if they are not stored, the old states have to stand for the next read.
          const emitted = db
            .transaction(() => {
              replaceFleetProgressTails(db, "UA", sheet.segment, parse.rows, keep);
              return insertPipelineEvents(
                db,
                "UA",
                diffPipelineEvents(oldRows, parse.rows, sheet.segment)
              );
            })
            .immediate();
          written += parse.rows.length;
          if (emitted > 0) {
            info(`fleet-progress-tails: ${sheet.segment} recorded ${emitted} pipeline events`);
          }

          const byState = new Map<string, number>();
          for (const r of parse.rows) byState.set(r.state, (byState.get(r.state) ?? 0) + 1);
          for (const state of ["in_mod", "verification_needed", "scheduled"]) {
            metrics.gauge(GAUGES.FLEET_PROGRESS_TAILS, byState.get(state) ?? 0, {
              segment: sheet.segment,
              state,
              airline: airlineTag,
            });
          }
        } catch (err) {
          failed++;
          warn(`fleet-progress-tails: ${sheet.segment} fetch/parse failed`, err);
        }
      }

      const outcome: FleetProgressTailsSyncResult["outcome"] =
        failed === PROGRESS_SHEETS.length ? "error" : failed > 0 ? "partial" : "success";
      metrics.increment(COUNTERS.SCRAPER_SYNC, {
        source: "fleet_progress_tails",
        airline: airlineTag,
        status: outcome,
      });
      span.setTag("result", outcome);
      recordSyncOutcome(db, "fleet_progress_tails", "UA", outcome);
      if (outcome === "error") {
        logError("fleet-progress-tails: every progress sheet failed; nothing written");
      } else {
        info(
          `fleet-progress-tails sync ${outcome}: ${written} pipeline tails across ${
            PROGRESS_SHEETS.length - failed
          } segments`
        );
      }
      return { outcome, segments: PROGRESS_SHEETS.length - failed, rows: written };
    },
    { "job.type": "background" }
  );
}

/**
 * The sheet took a Starlink row back, so what it says of that tail has moved
 * since the daily grid read: on 1 Dec 2026 N69840's page still said the sheet
 * listed it as fitted, nineteen hours before the next read was due. Read the
 * grid again now, then drop any row for these tails that the read did not
 * write afresh (no key, a failed tab): a state the sheet may no longer hold
 * is not shown as the sheet's. The next read restores a row the sheet keeps.
 */
export async function refreshPipelineAfterTakeBack(
  db: Database,
  tails: string[],
  sync: (db: Database) => Promise<unknown> = runFleetProgressTailsSync
): Promise<number> {
  if (tails.length === 0) return 0;
  const before = unixNow();
  try {
    await sync(db);
  } catch (err) {
    warn("fleet-progress-tails: re-read after a sheet take-back failed", err);
  }
  rememberPipelineStates(db, "UA");
  const dropped = db
    .query(
      `DELETE FROM fleet_progress_tails
       WHERE airline = 'UA' AND fetched_at < ? AND tail IN (SELECT value FROM json_each(?))`
    )
    .run(before, JSON.stringify(tails)).changes;
  if (dropped > 0) {
    info("fleet-progress-tails: dropped pipeline rows read before a sheet take-back", { tails });
  }
  return dropped;
}

export function startFleetProgressTailsJob(db: Database): JobHandle {
  return startJob({
    name: "fleet_progress_tails",
    stamps: metaJobStamps(db),
    intervalMs: 24 * 3600 * 1000,
    initialDelayMs: 7 * 60 * 1000,
    run: async () => {
      await runFleetProgressTailsSync(db);
    },
  });
}
