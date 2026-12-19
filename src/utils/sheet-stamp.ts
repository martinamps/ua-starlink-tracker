/**
 * The progress workbook's "Updated" cell as the calendar day it names. The
 * cell is typed by hand, once per type column, in Eastern time and usually
 * with no year ("12/10 1am"). Each tab is stamped on its own and one can lag
 * the others by days (19 Dec 2026: widebody "12/10 1am", narrowbody and
 * express "12/18 1am"), so a figure carries its own column's day, never
 * another tab's or the day we fetched it.
 */

import { shortDate } from "../components/ui/format";
import { isoDate } from "./sheet-mod-note";

/** A yearless stamp further back than this is one typed ahead of the read
 * ("12/25" on 19 Dec), not a tab left for most of a year. */
const MAX_AGE_SEC = 300 * 86_400;

const STAMP_RE = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?(?=\s|$)/;

/**
 * "12/10 1am" read at `fetchedAtSec` → "2026-12-10": the latest such day not
 * after the read. An ISO day passes through. Null for a cell this doesn't
 * read, or one that names a day after the read or most of a year before it:
 * a typo, not a date. Eastern time is behind UTC, so an honest stamp never
 * names a later day than the UTC read, and a page never dates the sheet's
 * news after the day it read it.
 */
export function sheetStampDay(
  stamp: string | null | undefined,
  fetchedAtSec: number
): string | null {
  const text = (stamp ?? "").trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const m = iso ? null : STAMP_RE.exec(text);
  if (!iso && !m) return null;
  const limitMs = fetchedAtSec * 1000;
  const year = new Date(limitMs).getUTCFullYear();
  const [y, month, day] = iso
    ? [Number(iso[1]), Number(iso[2]), Number(iso[3])]
    : [m?.[3] ? Number(m[3].padStart(4, "20")) : null, Number(m?.[1]), Number(m?.[2])];
  for (const candidate of y !== null ? [y] : [year, year - 1]) {
    const d = isoDate(candidate, month, day);
    if (!d || Date.parse(`${d}T00:00:00Z`) > limitMs) continue;
    const typedAhead = y === null && Date.parse(`${d}T00:00:00Z`) < limitMs - MAX_AGE_SEC * 1000;
    return typedAhead ? null : d;
  }
  return null;
}

/** A progress figure's date: its own stamp's day ("updated", "Dec 10, 2026"),
 * else the day we read the sheet ("fetched", "Dec 19, 2026"). */
export function sheetDated(
  day: string | null,
  fetchedAtSec: number
): { verb: "updated" | "fetched"; date: string } {
  return day
    ? { verb: "updated", date: shortDate(day) }
    : { verb: "fetched", date: shortDate(fetchedAtSec) };
}

/** One sheet row's figure dated by its own column's stamp (`sheetDated`). */
export function sheetRowDated(row: { sheet_updated: string | null; fetched_at: number }): {
  verb: "updated" | "fetched";
  date: string;
} {
  return sheetDated(sheetStampDay(row.sheet_updated, row.fetched_at), row.fetched_at);
}

/** The day a sum of columns stands for: the oldest column's, since the sum is
 * no newer than that. Null when any column's stamp doesn't read. */
export function oldestSheetDay(
  rows: ReadonlyArray<{ sheet_updated: string | null; fetched_at: number }>
): string | null {
  let oldest: string | null = null;
  for (const r of rows) {
    const day = sheetStampDay(r.sheet_updated, r.fetched_at);
    if (!day) return null;
    if (!oldest || day < oldest) oldest = day;
  }
  return oldest;
}
