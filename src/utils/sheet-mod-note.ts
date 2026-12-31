/**
 * The mainline fleet sheet's hangar notes ("MIA Mod SL 11/2/26 ERS 12/17"):
 * station, "Mod", what is being fitted, the day it went in, and the sheet's
 * return to service: "ERS" on most lines, "RTS" at Wichita ("IAB Mod SL
 * 12/4/26 RTS 12/6"), read alike. Most notes new since 18 Dec 2026 leave the "Mod" out
 * ("MLB SL 12/21/26 ERS"): those are read only at a station we know, or "NOT
 * SL 12/21/26" would be a visit to NOT. Also its induction notes ("Enroute TPA
 * Induction 12/4/26"): a jet on its way to the shop, its work still ahead.
 *
 * The cells are typed by hand by people we don't know, so this reads one
 * grammar and nothing else. A cell that strays from it ("11/1626", "IAB Mid
 * SL", a word we don't know) yields null: no label beats a guessed one.
 * Nothing of the cell's own text is kept, only a three-letter station, two
 * dates and a flag.
 */

import type { SheetModNote } from "../types";
import { STATION_NAMES } from "./mod-stations";

/** What a mod can fit. Only SL (Starlink) makes a note; NEXT is the interior. */
const KNOWN_WORK = new Set(["NEXT", "SL", "STC"]);

const NOTE_RE =
  /^([A-Z]{3}) (MOD ?)?([A-Z]+\?*(?:\/[A-Z]+\?*)*) ?(\d{1,2})\/(\d{1,2})(?:\/(\d{2}))?(?: (?:ERS|RTS)(?: (\d{1,2})\/(\d{1,2}))?)?$/;

/** The induction notes as the sheet types them (3 Dec 2026): "Enroute TPA
 * Induction 12/4/26" and "Expected TPA Induction 12/5/26" on the A321neo tab,
 * and a bare "PDX Induction 11/30/26" on the 737 MAX 9 tab. */
const INDUCTION_RE =
  /^(?:(?:ENROUTE|EXPECTED) )?([A-Z]{3}) INDUCTION (\d{1,2})\/(\d{1,2})(?:\/(\d{2}))?$/;

const DAY_MS = 86_400_000;

/** A start further from today than this is a typo, not a hangar visit. */
const START_PAST_DAYS = 200;
const START_AHEAD_DAYS = 31;
/** The longest hangar visit the sheet's own return date may describe. */
const MAX_VISIT_DAYS = 200;
/** Past its return date a note still holds this long: the sheet trails the jet. */
export const MOD_GRACE_DAYS = 3;
/** A note with no return date holds this long from its start, then lapses. */
export const MOD_UNDATED_DAYS = 90;

export function isoDate(year: number, month: number, day: number): string | null {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day
    ? d.toISOString().slice(0, 10)
    : null;
}

const dayNumber = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / DAY_MS;

export function addDays(iso: string, days: number): string {
  return new Date((dayNumber(iso) + days) * DAY_MS).toISOString().slice(0, 10);
}

/** The start as typed, or with the year the sheet left off: the one nearest today. */
function startDate(
  month: number,
  day: number,
  yy: string | undefined,
  today: string
): string | null {
  const thisYear = Number(today.slice(0, 4));
  const candidates = (yy ? [2000 + Number(yy)] : [thisYear - 1, thisYear, thisYear + 1])
    .map((y) => isoDate(y, month, day))
    .filter((d): d is string => d !== null)
    .sort(
      (a, b) =>
        Math.abs(dayNumber(a) - dayNumber(today)) - Math.abs(dayNumber(b) - dayNumber(today))
    );
  const start = candidates[0];
  if (!start) return null;
  const offset = dayNumber(start) - dayNumber(today);
  return offset >= -START_PAST_DAYS && offset <= START_AHEAD_DAYS ? start : null;
}

/** The sheet's month/day return, as the first such day on or after the start. */
function returnDate(month: number, day: number, start: string): string | null {
  const year = Number(start.slice(0, 4));
  for (const y of [year, year + 1]) {
    const d = isoDate(y, month, day);
    if (d && d >= start) return dayNumber(d) - dayNumber(start) <= MAX_VISIT_DAYS ? d : null;
  }
  return null;
}

export type ParsedModNote = Pick<SheetModNote, "station" | "started" | "due_back" | "unsure"> & {
  /** An induction note: `started` is the day the jet is due in, not a day it went in. */
  induction?: true;
};

/**
 * A Starlink hangar note, or null for anything else: another kind of mod, a
 * stored jet, an empty cell, or a cell this grammar doesn't cover.
 *
 * `unsure` is the sheet's own doubt, kept as doubt: "SL?" with its question
 * mark, or the 757's "STC", which is a Starlink fit only on the word of the
 * row's "To Rcv Starlink" cell.
 *
 * An induction note names no work, so it is a Starlink note only on the word
 * of the row's own Wi-Fi cell (`listsStarlink`): on any other row it is a shop
 * visit for something else, and yields null.
 */
export function parseModNote(
  cell: {
    note: string | null | undefined;
    toReceiveStarlink?: string | null;
    listsStarlink?: boolean;
  },
  today: string
): ParsedModNote | null {
  const text = (cell.note ?? "")
    .replace(/[\s ]+/g, " ")
    .trim()
    .toUpperCase();
  if (text.length === 0 || text.length > 60) return null;
  const inducted = INDUCTION_RE.exec(text);
  if (inducted) {
    if (!cell.listsStarlink) return null;
    const [, station, im, id, iyy] = inducted;
    const due = startDate(Number(im), Number(id), iyy, today);
    return due ? { station, started: due, due_back: null, unsure: false, induction: true } : null;
  }
  const m = NOTE_RE.exec(text);
  if (!m) return null;
  const [, station, mod, work, sm, sd, syy, rm, rd] = m;
  if (!mod && !STATION_NAMES[station]) return null;

  const items = work.split("/");
  if (!items.every((w) => KNOWN_WORK.has(w.replace(/\?+$/, "")))) return null;
  const starlinkSure = items.includes("SL");
  const starlinkDoubted = items.some((w) => /^SL\?+$/.test(w));
  const certifying =
    items.some((w) => w.replace(/\?+$/, "") === "STC") &&
    /^yes$/i.test((cell.toReceiveStarlink ?? "").trim());
  if (!starlinkSure && !starlinkDoubted && !certifying) return null;

  const started = startDate(Number(sm), Number(sd), syy, today);
  if (!started) return null;
  // A return date that doesn't read as one drops the date, never the note.
  const due_back = rm ? returnDate(Number(rm), Number(rd), started) : null;
  return { station, started, due_back, unsure: !starlinkSure };
}

/** The last day a note speaks for its tail.
 *
 * An induction note speaks through the shop visit it announces, not just to
 * its day: once the jet is in, it doesn't fly, so no read of ours can settle
 * the listing, and the sheet's own dated visits ran 12 to 75 days (median 38,
 * 3 Dec 2026). From its day it is a hangar visit with no return date, held as
 * long as an undated mod note is. It ends sooner when the sheet writes the
 * visit as a mod note (which replaces it), drops the listing, or when one of
 * our reads says Starlink (sql/equipped.ts, modNoteStandsSql). */
export function modHoldsUntil(
  n: Pick<SheetModNote, "started" | "due_back"> & { induction?: boolean }
): string {
  if (n.induction || !n.due_back) return addDays(n.started, MOD_UNDATED_DAYS);
  return addDays(n.due_back, MOD_GRACE_DAYS);
}

/** YYYY-MM-DD in UTC, the clock SQL's date('now') reads. */
export const utcToday = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);

/** JS twin of sql/equipped.ts's modHoldSql. */
export function modNoteHolds(
  n: Pick<SheetModNote, "unsure" | "holds_until"> | null | undefined,
  today = utcToday()
): boolean {
  return !!n && !n.unsure && n.holds_until >= today;
}
