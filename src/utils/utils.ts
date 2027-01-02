import { looksLikeValidTailNumber } from "../airlines/registry";
import {
  COUNTERS,
  type SheetCellField,
  metrics,
  normalizeAirlineTag,
  normalizeSheetCellField,
} from "../observability/metrics";
import { BROWSER_USER_AGENT } from "./constants";
import { error as logError, warn } from "./logger";
import { plainOperatorName, plainTypeName } from "./outside-text";
import { type SheetFitLabel, parseSheetFitLabel } from "./sheet-fit-label";
import { type ParsedModNote, parseModNote, utcToday } from "./sheet-mod-note";
import type { SheetOrderRow } from "./subfleet-order";

/**
 * CSV Fetch & Parse Logic
 */

/** The mainline workbook's "Starlink Summary" tab: per-type counts only, never
 * read for tails (src/scripts/sheet-watch.ts looks at it between reads). */
export const SHEET_SUMMARY_GID = 636589161;

/** The community fleet spreadsheets and the tabs we read from each. A tab the
 * owner adds is logged, not read, until someone classifies it here: into
 * `gids` to read it, or into `ignoredGids` (keyed by gid, which survives a
 * rename) when it holds no tail we should serve. */
export const FLEET_SHEETS = [
  {
    fleet: "express",
    docId: "1Mmu1m381RnGMgqxMiEqMni3zJ8uxdfpbeaP6XtN1yxM",
    // gid 1735263052 was deleted upstream ~2026-10-27 (it listed no Starlink tails).
    // 1779940540 is "CR4", added ~2026-12-16 for the CRJ450 (CRJ200s rebuilt
    // with Starlink): unread, its tails served as the CRJ200s they had been.
    gids: [13, 1106195214, 11, 6, 1779940540, 9, 5, 969079667],
    ignoredGids: [],
  },
  {
    fleet: "mainline",
    docId: "1ZlYgN_IZmd6CSx_nXnuP0L0PiodapDRx3RmNkIpxXAo",
    gids: [0, 1, 948315825, 3, 4, 6, 5, 70572532, 7, 8, 10, 12, 15, 13, 2098141434],
    // Order books list undelivered jets and carry stale duplicates of delivered
    // ones (N14576 sat on Future321 under an old fleet number); the summary is
    // the owners' per-type roll-up of the tabs above, counts only.
    ignoredGids: [
      1855629492, // "FutureMAX": 737 MAX 9 / MAX 10 order book
      735685210, // "Future321": A321neo/XLR future deliveries and leases
      1151318329, // "FutureWB": 787 / A350 / Boom orders
      SHEET_SUMMARY_GID, // "Starlink Summary": monthly equipped count per type
    ],
  },
] as const;

/**
 * The mainline tabs have no Aircraft column: each tab is one type, and a row's
 * first cell is United's subfleet code ("21C", "37X"). A tail's type came only
 * from FR24's fleet sync, so a plane new to FR24 was listed with none (N94750,
 * an A321neo listed 3 Dec 2026, empty in the public CSV). This is the type it
 * falls back to; FR24's fuller name still wins when there is one.
 */
export const MAINLINE_TAB_AIRCRAFT: Readonly<Record<number, string>> = {
  0: "Airbus A319",
  1: "Airbus A320",
  948315825: "Airbus A321neo",
  3: "Boeing 737-700",
  4: "Boeing 737-800",
  6: "Boeing 737 MAX 8",
  5: "Boeing 737-900",
  70572532: "Boeing 737 MAX 9",
  7: "Boeing 757-200",
  8: "Boeing 757-300",
  10: "Boeing 767",
  12: "Boeing 777-200",
  15: "Boeing 777-300ER",
  // -8 and -10 share a tab; the row's code is the variant itself ("787-10").
  13: "Boeing 787",
  2098141434: "Boeing 787-9",
};

/** A mainline row's subfleet code as United writes it ("21C", "37X",
 * "787-10"), or "" for a cell of any other shape. */
export function mainlineSubfleetCode(cell: string | undefined): string {
  const code = (cell ?? "").trim().toUpperCase();
  return /^[0-9][0-9A-Z]{1,2}(?:-[0-9]{1,2})?$/.test(code) ? code : "";
}

/** The type a mainline sheet row names by its tab and subfleet code, or "". */
export function mainlineTabAircraft(gid: number, subfleetCode: string | undefined): string {
  const code = (subfleetCode ?? "").trim();
  if (/^787-(8|9|10)$/.test(code)) return `Boeing ${code}`;
  return MAINLINE_TAB_AIRCRAFT[gid] ?? "";
}

/** The Express workbook's "Future" tab: conversions in work ("CRJ-700 to
 * 550"), jets on order and stale rows of delivered ones. A row there with a
 * Starlink cell is listed like any other; the rest name jets that may start
 * flying United numbers before any other tab lists them (N758EV, N690SK and
 * N759EV sat there from 30 Nov 2026 until their listing), so their tails are
 * handed on for an uncounted fleet row (future-tails.ts). The mainline order
 * books stay unread (ignoredGids): FR24's United list names a mainline
 * delivery, and they hold more stale duplicates than new jets. */
export const FUTURE_SHEET_TAB = { fleet: "express", gid: 969079667 } as const;

export const SHEET_FETCH_TIMEOUT_MS = 30_000;

/** Tabs one read may hold (of the 23 it reads). A held tab's stored listings
 * stand as they are while every other tab is read, so one deleted or broken
 * tab no longer stops new tails everywhere (27 Oct to 17 Nov 2026, a deleted
 * tab stopped them all for three weeks). More than this at once is not one
 * tab's trouble but the sheet's or ours (Google refusing us, a tab list that
 * parsed wrong); holding most of the roster under a fresh stamp would hide
 * that, so such a read still fails closed. */
export const MAX_HELD_SHEET_TABS = 2;

/** Why a tab's stored listings are held: it is gone from the live tab list
 * while listings still cite it, or its export failed this read. */
export type SheetHoldReason = "vanished" | "failed";

/** Columns a tab's export must have for its rows to say anything: every
 * one of the 23 read tabs has both (17 Dec 2026). */
const REQUIRED_SHEET_COLUMNS = ["Reg #", "WiFi"] as const;

export const sheetTabKey = (fleet: string, gid: number | string) => `${fleet}:${gid}`;

/** One plane on a working tab of the sheet, any but its Future tab, whatever
 * its Wi-Fi: the sheet's word that it is in the fleet (fleet-standing.ts). */
export interface SheetRollRow {
  tail: string;
  /** The type its Aircraft cell names, or a mainline tab's own; "" if neither. */
  aircraft: string;
  /** Its Operated By cell as typed; "" on a mainline tab. */
  operatedBy: string;
}

export interface HeldSheetTab {
  gid: number;
  fleet: string;
  reason: SheetHoldReason;
}

export interface SheetTab {
  gid: number;
  name: string;
}

/** Tab list from a public sheet's htmlview page, which declares each tab as
 * `items.push({name: "E175", ..., gid: "13", ...})`. */
export function parseSheetTabs(html: string): SheetTab[] {
  const tabs: SheetTab[] = [];
  for (const m of html.matchAll(
    /items\.push\(\{name:\s*"((?:[^"\\]|\\.)*)"[^}]*?gid:\s*"(-?\d+)"/g
  )) {
    tabs.push({ gid: Number(m[2]), name: m[1].replace(/\\\//g, "/") });
  }
  return tabs;
}

/** The live tab list, or null when it can't be read (the scrape then falls
 * back to the known gids and fails closed on any missing one). */
export async function fetchSheetTabs(docId: string): Promise<SheetTab[] | null> {
  try {
    const res = await fetch(`https://docs.google.com/spreadsheets/d/${docId}/htmlview`, {
      redirect: "follow",
      headers: { "User-Agent": BROWSER_USER_AGENT, "Accept-Language": "en-US,en;q=0.5" },
      signal: AbortSignal.timeout(SHEET_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const tabs = parseSheetTabs(await res.text());
    return tabs.length > 0 ? tabs : null;
  } catch {
    return null;
  }
}

export interface TabReconciliation {
  fetch: number[];
  /** Deleted upstream and nothing listed from it: safe to skip. */
  vanishedEmpty: number[];
  /** Deleted upstream while listings still cite it: the scrape holds those
   * listings (MAX_HELD_SHEET_TABS) until a person sorts the tab's tails. */
  vanishedListed: number[];
  added: SheetTab[];
}

export function reconcileSheetTabs(
  known: readonly number[],
  live: SheetTab[] | null,
  listedGids: ReadonlySet<string>,
  ignored: readonly number[] = []
): TabReconciliation {
  if (!live) return { fetch: [...known], vanishedEmpty: [], vanishedListed: [], added: [] };
  const liveGids = new Set(live.map((t) => t.gid));
  const vanished = known.filter((g) => !liveGids.has(g));
  return {
    fetch: known.filter((g) => liveGids.has(g)),
    vanishedEmpty: vanished.filter((g) => !listedGids.has(String(g))),
    vanishedListed: vanished.filter((g) => listedGids.has(String(g))),
    added: live.filter((t) => !known.includes(t.gid) && !ignored.includes(t.gid)),
  };
}

const loggedTabDrift = new Set<string>();

function reportTabDrift(fleet: string, r: TabReconciliation): void {
  const once = (key: string, log: () => void) => {
    if (loggedTabDrift.has(key)) return;
    loggedTabDrift.add(key);
    log();
  };
  const count = (state: string) =>
    metrics.increment(COUNTERS.SHEET_TAB_DRIFT, { airline: normalizeAirlineTag("UA"), state });
  for (const gid of r.vanishedEmpty) {
    count("vanished_empty");
    once(`gone:${gid}`, () =>
      warn(`Sheet tab gid=${gid} (${fleet}) no longer exists and lists nothing; skipping it`)
    );
  }
  // Logged by the scrape with the hold it causes (sheet-scrape.ts).
  for (const _ of r.vanishedListed) count("vanished_listed");
  for (const tab of r.added) {
    count("new");
    once(`new:${tab.gid}`, () =>
      warn(
        `New sheet tab ${JSON.stringify(tab.name)} gid=${tab.gid} (${fleet}) is not read; classify it in FLEET_SHEETS (gids to read, ignoredGids if it holds no tails)`
      )
    );
  }
}

// Function to parse CSV with proper handling of quoted fields
function parseCSV(csvText: string) {
  const lines = csvText.split("\n");
  if (lines.length === 0) return { headers: [], rows: [] };

  const headers: string[] = [];
  let inQuotes = false;
  let currentField = "";
  const headerLine = lines[0];

  // Parse headers with proper handling of quoted fields
  for (let i = 0; i < headerLine.length; i++) {
    const char = headerLine[i];
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === "," && !inQuotes) {
      headers.push(currentField.trim());
      currentField = "";
    } else {
      currentField += char;
    }
  }
  headers.push(currentField.trim()); // Add the last header

  const rows: Record<string, string>[] = [];

  // Parse data rows
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "") continue; // Skip empty lines

    const row: string[] = [];
    inQuotes = false;
    currentField = "";

    for (let j = 0; j < lines[i].length; j++) {
      const char = lines[i][j];
      if (char === '"') {
        inQuotes = !inQuotes;
      } else if (char === "," && !inQuotes) {
        row.push(currentField.trim());
        currentField = "";
      } else {
        currentField += char;
      }
    }
    row.push(currentField.trim()); // Add the last field

    // Create object from row data
    const rowObj: Record<string, string> = {};
    headers.forEach((header, index) => {
      const cleanHeader = header.replace(/"/g, "").trim();
      rowObj[cleanHeader] = index < row.length ? row[index].replace(/"/g, "").trim() : "";
    });

    rows.push(rowObj);
  }

  return { headers, rows };
}

/** Fetch one Google Sheets tab as CSV via the export endpoint, with the same
 * browser-imitating headers the roster scrape uses. */
export async function fetchSheetCsv(docId: string, gid: number): Promise<string> {
  const response = await fetch(
    `https://docs.google.com/spreadsheets/d/${docId}/export?format=csv&gid=${gid}`,
    {
      redirect: "follow",
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9",
        "Accept-Language": "en-US,en;q=0.5",
        "Cache-Control": "no-cache",
      },
      signal: AbortSignal.timeout(SHEET_FETCH_TIMEOUT_MS),
    }
  );
  if (!response.ok) {
    throw new Error(`HTTP error! Status: ${response.status}`);
  }
  return response.text();
}

const SHEET_STARLINK_ALIASES = new Set(["strlnk", "starlink", "stalink", "starlnk", "strlink"]);

/**
 * Canonical Starlink spelling for a sheet WiFi cell, or null when the cell
 * isn't Starlink. Hand-typed cells drift ('Stalink' on N14228), and the value
 * is stored raw — downstream `wifi IN ('StrLnk','Starlink')` checks only work
 * if typos are rewritten to a canonical form, not merely accepted. The exact
 * canonical spellings pass through untouched; aliases take the sheet's own.
 */
export function normalizeSheetWifi(
  raw: string | null | undefined,
  fleet: string
): "StrLnk" | "Starlink" | null {
  const v = (raw ?? "").replace(/[\s\u00a0]+/g, "");
  if (v === "StrLnk" || v === "Starlink") return v;
  if (!SHEET_STARLINK_ALIASES.has(v.toLowerCase())) return null;
  return fleet === "express" ? "StrLnk" : "Starlink";
}

/** Longer than any misspelling of "Starlink" or label beside it. */
const MAX_WIFI_TYPO = 40;

/** An unrecognised cell that is probably a new misspelling, or a new "SL ..."
 * label beside the two we read, and worth a look. */
export function looksLikeStarlinkTypo(raw: string | null | undefined): boolean {
  const v = (raw ?? "").replace(/[\s\u00a0]+/g, "").toLowerCase();
  if (v.startsWith("sl")) return parseSheetFitLabel(v) === null;
  return (
    v.length >= 4 &&
    v.length <= MAX_WIFI_TYPO &&
    normalizeSheetWifi(v, "mainline") === null &&
    /^st.*l.*k|lnk$|link$/.test(v)
  );
}

const loggedOddCells = new Set<string>();
/** Distinct values logged before the memory of them starts over: an editor
 * changing cells every hour can repeat a line, never grow the set. */
export const MAX_LOGGED_ODD_CELLS = 500;

/** A value for a log line: one line, cut short, with everything outside
 * printable ASCII written as an escape, so nothing in it hides or reorders. */
export function loggableCell(value: string): string {
  const chars = Array.from(value);
  const cut = chars.length > 40 ? `${chars.slice(0, 40).join("")}...` : value;
  return JSON.stringify(cut).replace(
    /[^\x20-\x7e]/gu,
    (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`
  );
}

/**
 * A sheet cell this read does not store, since anyone who can edit the sheet
 * writes it and it is not of a plain shape. Counted every read, so a monitor
 * sees it last; logged once a process, the value escaped and cut short.
 */
export function reportOddSheetCell(
  field: SheetCellField,
  value: string,
  where: { tail: string; gid: number | string; outcome: string }
): void {
  metrics.increment(COUNTERS.SHEET_CELL_DROPPED, {
    airline: normalizeAirlineTag("UA"),
    field: normalizeSheetCellField(field),
  });
  const tail = loggableCell(where.tail.slice(0, 12));
  const shown = loggableCell(value);
  const key = `${field}:${tail}:${shown}`;
  if (loggedOddCells.has(key)) return;
  if (loggedOddCells.size >= MAX_LOGGED_ODD_CELLS) loggedOddCells.clear();
  loggedOddCells.add(key);
  warn(
    `Sheet ${field} cell for ${tail} (gid ${where.gid}) is not of a plain shape; ${where.outcome}: ${shown} (${Array.from(value).length} chars)`
  );
}

/** The sheet's tail cell as a registration, or null when it isn't one. */
function sheetRowTail(row: Record<string, string>): string | null {
  const tail = (row["Reg #"] ?? "").trim().toUpperCase();
  return looksLikeValidTailNumber(tail) ? tail : null;
}

/** The mainline tabs' hangar column; its header is long and hand-typed. */
function statusCell(row: Record<string, string>): string | undefined {
  const key = Object.keys(row).find((k) => /^status\b.*\bmod\b/i.test(k));
  return key ? row[key] : undefined;
}

// Function to fetch all CSV data and filter for Starlink WiFi
export async function fetchAllSheets(
  opts: {
    /** Tabs starlink_planes currently lists from, as sheetTabKey(fleet, gid):
     * the two workbooks reuse small gids. */
    listedTabs?: ReadonlySet<string>;
    fetchTabs?: typeof fetchSheetTabs;
    fetchCsv?: typeof fetchSheetCsv;
    /** UTC YYYY-MM-DD the hangar notes' year-less dates are read against. */
    today?: string;
  } = {}
) {
  const {
    listedTabs = new Set<string>(),
    fetchTabs = fetchSheetTabs,
    fetchCsv = fetchSheetCsv,
    today = utcToday(),
  } = opts;
  const modNotes = new Map<string, ParsedModNote & { tail: string }>();
  const fitLabels = new Map<string, SheetFitLabel>();
  const sheetOrder: SheetOrderRow[] = [];
  const readTails = new Set<string>();
  const exportUrls: Array<{ gid: number; fleet: string; docId: string }> = [];
  const isFutureTab = (fleet: string, gid: number) =>
    fleet === FUTURE_SHEET_TAB.fleet && gid === FUTURE_SHEET_TAB.gid;
  /** Tails the Future tab names without Starlink; null until it is read whole. */
  let futureTabTails: Set<string> | null = null;
  const roll = new Map<string, SheetRollRow>();
  const held: HeldSheetTab[] = [];
  const tooManyHeld = () =>
    new Error(
      `fetchAllSheets: ${held.length} tab(s) unreadable (${held.map((h) => `gid ${h.gid} ${h.reason}`).join(", ")}), more than the ${MAX_HELD_SHEET_TABS} a read may hold; aborting to avoid a partial DELETE in updateDatabase`
    );
  for (const sheet of FLEET_SHEETS) {
    const r = reconcileSheetTabs(
      sheet.gids,
      await fetchTabs(sheet.docId),
      new Set(sheet.gids.filter((g) => listedTabs.has(sheetTabKey(sheet.fleet, g))).map(String)),
      sheet.ignoredGids
    );
    reportTabDrift(sheet.fleet, r);
    for (const gid of r.vanishedListed) held.push({ gid, fleet: sheet.fleet, reason: "vanished" });
    for (const gid of r.fetch) exportUrls.push({ gid, fleet: sheet.fleet, docId: sheet.docId });
  }
  if (held.length > MAX_HELD_SHEET_TABS) throw tooManyHeld();
  const warnedWifi = new Set<string>();
  const starlinkAircraft: Record<string, string>[] = [];

  // Separate counts for express and mainline fleets
  let expressTotal = 0;
  let mainlineTotal = 0;
  let expressStarlink = 0;
  let mainlineStarlink = 0;

  for (const sheet of exportUrls) {
    try {
      const body = await fetchCsv(sheet.docId, sheet.gid);
      // A tab made private answers 200 with a sign-in page, which parses to
      // rows with no Starlink in them and would take back every tail on it.
      if (/^\s*</.test(body)) throw new Error("export answered with a web page, not CSV");
      const { headers, rows } = parseCSV(body);
      // An empty body, a plain-text error or a renamed column parses the same
      // way: no row names a tail or reads Starlink, so every tail stored from
      // the tab would read as taken back.
      const named = new Set(headers.map((h) => h.replace(/"/g, "").trim()));
      const missing = REQUIRED_SHEET_COLUMNS.filter((c) => !named.has(c));
      if (missing.length > 0) {
        throw new Error(
          `export has no ${missing.map((c) => JSON.stringify(c)).join(" or ")} column`
        );
      }

      // Gathered for this tab alone and merged once the tab is read whole:
      // a tab that fails partway is held, and its half-read tails must not
      // count as read (updateDatabase drops a held row the read met).
      const tabTails = new Set<string>();
      const tabRoll: SheetRollRow[] = [];
      const tabNotes = new Map<string, ParsedModNote & { tail: string }>();
      const tabLabels = new Map<string, SheetFitLabel>();
      const tabOrder: SheetOrderRow[] = [];
      const tabStarlink: Record<string, string>[] = [];

      // Identify "sheetType" from first row's "Aircraft" col if present
      let sheetType = "";
      if (rows.length > 0 && rows[0].Aircraft) {
        if (plainTypeName(rows[0].Aircraft)) {
          sheetType = rows[0].Aircraft.split("-")[0] || "Unknown";
        } else {
          reportOddSheetCell("sheet_type", rows[0].Aircraft, {
            tail: rows[0]["Reg #"] ?? "",
            gid: sheet.gid,
            outcome: "the tab's type is left blank",
          });
        }
      }

      // Every row, Starlink or not: a jet in the hangar still lists its old
      // Wi-Fi, and install order is read across the whole sub-fleet.
      for (const row of rows) {
        const tail = sheetRowTail(row);
        if (!tail) continue;
        tabTails.add(tail);
        const aircraft =
          sheet.fleet === "mainline"
            ? mainlineTabAircraft(sheet.gid, row[headers[0]])
            : (row.Aircraft ?? "").trim();
        const type = plainTypeName(aircraft) ? aircraft : "";
        tabRoll.push({ tail, aircraft: type, operatedBy: (row["Operated By"] ?? "").trim() });
        const note = parseModNote(
          {
            note: statusCell(row),
            toReceiveStarlink: row["To Rcv Starlink"],
            listsStarlink: normalizeSheetWifi(row.WiFi, sheet.fleet) !== null,
          },
          today
        );
        if (note && !tabNotes.has(tail)) tabNotes.set(tail, { ...note, tail });
        const label = parseSheetFitLabel(row.WiFi);
        if (label) tabLabels.set(tail, label);
        const fleetNumber = (row["AC #"] ?? "").trim();
        if (/^\d{1,5}$/.test(fleetNumber)) {
          tabOrder.push({
            tail,
            group: `${sheet.gid}:${Object.values(row)[0] ?? ""}`,
            fleetNumber: Number(fleetNumber),
            listed: normalizeSheetWifi(row.WiFi, sheet.fleet) !== null,
          });
        }
      }
      // A tab its stored listings cite that now names no tail at all (a
      // header row and nothing under it) has not been read, only reached.
      if (tabTails.size === 0 && listedTabs.has(sheetTabKey(sheet.fleet, sheet.gid))) {
        throw new Error("export names no tail, but stored listings cite this tab");
      }

      // Filter for Starlink WiFi (both "StrLnk" for express and "Starlink" for mainline)
      const filtered = rows.filter((row) => {
        const wifi = normalizeSheetWifi(row.WiFi, sheet.fleet);
        if (wifi) {
          row.WiFi = wifi;
          return true;
        }
        if (looksLikeStarlinkTypo(row.WiFi) && !warnedWifi.has(row.WiFi)) {
          warnedWifi.add(row.WiFi);
          warn(`Unrecognised sheet WiFi value ${loggableCell(row.WiFi)} (gid ${sheet.gid})`);
        }
        return false;
      });

      for (const aircraft of filtered) {
        aircraft.sheet_gid = String(sheet.gid);
        aircraft.sheet_type = sheetType;
        aircraft.fleet = sheet.fleet;
        // A row carries every column the sheet has, under the sheet's own
        // headers. These three keys are ours, so they are set on every row.
        const mainline = sheet.fleet === "mainline";
        aircraft.tab_aircraft = mainline
          ? mainlineTabAircraft(sheet.gid, aircraft[headers[0]])
          : "";
        aircraft.sheet_subfleet = mainline ? mainlineSubfleetCode(aircraft[headers[0]]) : "";
        // updateDatabase keeps the stored date, else writes today's.
        aircraft.DateFound = "";

        // Use the "Reg #" column for tail number if available
        if (aircraft["Reg #"]) {
          aircraft.TailNumber = aircraft["Reg #"].trim();
        } else {
          // Fall back to extracting from Aircraft field if Reg # not available
          const aircraftStr = aircraft.Aircraft || "";

          // Improved tail number extraction - looking for N-number pattern
          let tailNumber = "";
          const nNumberMatch = aircraftStr.match(/\b(N\d+[A-Z]*)\b/);
          if (nNumberMatch?.[1]) {
            tailNumber = nNumberMatch[1];
          } else {
            // If no N-number found, try fleet number or registration
            const regMatch = aircraftStr.match(/\b([A-Z]-[A-Z0-9]+)\b/);
            if (regMatch?.[1]) {
              tailNumber = regMatch[1];
            } else {
              const candidate = aircraftStr.split(" ")[0] || "";
              tailNumber = looksLikeValidTailNumber(candidate) ? candidate : "";
            }
          }

          aircraft.TailNumber = tailNumber;
        }

        // The sheet spells SkyWest two ways ("Skywest dba UAX", "SkyWest dba
        // UAX"); store one so every surface and the CSV agree.
        aircraft.OperatedBy = (aircraft["Operated By"] || "United Airlines").replace(
          /^Skywest\b/,
          "SkyWest"
        );

        // Kept only in a plain shape; else the row stands by its registration
        // and the cell is left empty for updateDatabase to fill: with the
        // type or operator it stored before, else a looked-up type or the
        // airline's name. (A blank Operated By cell is read as United.)
        if (aircraft.Aircraft && !plainTypeName(aircraft.Aircraft)) {
          reportOddSheetCell("aircraft", aircraft.Aircraft, {
            tail: aircraft.TailNumber,
            gid: sheet.gid,
            outcome: "the listing falls back to its stored or looked-up type",
          });
          aircraft.Aircraft = "";
        }
        if (!plainOperatorName(aircraft.OperatedBy)) {
          reportOddSheetCell("operated_by", aircraft.OperatedBy, {
            tail: aircraft.TailNumber,
            gid: sheet.gid,
            outcome: "the listing falls back to its stored operator, else the airline's name",
          });
          aircraft.OperatedBy = "";
        }

        tabStarlink.push(aircraft);
      }

      if (sheet.fleet === "express") {
        expressTotal += rows.length;
        expressStarlink += filtered.length;
      } else {
        mainlineTotal += rows.length;
        mainlineStarlink += filtered.length;
      }
      for (const tail of tabTails) readTails.add(tail);
      if (isFutureTab(sheet.fleet, sheet.gid)) {
        const listed = new Set(tabStarlink.map((a) => sheetRowTail(a)));
        futureTabTails = new Set([...tabTails].filter((t) => !listed.has(t)));
      } else {
        for (const row of tabRoll) if (!roll.has(row.tail)) roll.set(row.tail, row);
      }
      for (const [tail, note] of tabNotes) if (!modNotes.has(tail)) modNotes.set(tail, note);
      for (const [tail, label] of tabLabels) fitLabels.set(tail, label);
      sheetOrder.push(...tabOrder);
      starlinkAircraft.push(...tabStarlink);
    } catch (err) {
      logError(`Failed to fetch sheet with gid=${sheet.gid}`, err);
      held.push({ gid: sheet.gid, fleet: sheet.fleet, reason: "failed" });
    }
  }

  if (held.length > MAX_HELD_SHEET_TABS) throw tooManyHeld();

  // Total counts across both fleets
  const totalAircraftCount = expressTotal + mainlineTotal;
  const totalStarlinkCount = expressStarlink + mainlineStarlink;

  // A delivered jet the Future tab still carries is another tab's to list.
  const futureTails = futureTabTails
    ? [...futureTabTails].filter((t) => !roll.has(t)).sort()
    : null;

  return {
    totalAircraftCount,
    starlinkAircraft,
    /** Tails only the Future tab names, none of them with Starlink; null when
     * that tab was not read this time (held, or gone from the tab list). */
    futureTails,
    /** Every plane on a working tab this read did read. */
    roll: [...roll.values()],
    modNotes: [...modNotes.values()],
    /** Rows whose Wi-Fi cell says a Starlink fit is under way or unverified;
     * none of them is in starlinkAircraft for it. */
    fitLabels: [...fitLabels].map(([tail, label]) => ({ tail, label })),
    sheetOrder,
    /** Tabs whose stored listings stand this read (updateDatabase's hold). */
    held,
    /** Every tail on a tab this read did read, Starlink or not. */
    readTails,
    fleetStats: {
      express: {
        total: expressTotal,
        starlink: expressStarlink,
        unverified: 0,
        percentage: expressTotal > 0 ? (expressStarlink / expressTotal) * 100 : 0,
      },
      mainline: {
        total: mainlineTotal,
        starlink: mainlineStarlink,
        unverified: 0,
        percentage: mainlineTotal > 0 ? (mainlineStarlink / mainlineTotal) * 100 : 0,
      },
      combined: {
        total: totalAircraftCount,
        starlink: totalStarlinkCount,
        unverified: 0,
        percentage: totalAircraftCount > 0 ? (totalStarlinkCount / totalAircraftCount) * 100 : 0,
      },
    },
  };
}
