/**
 * MCP arguments read the way an assistant plainly means them. A tool name sent
 * with its connector's prefix or in camelCase, a date with a time on it, or
 * "SFO-EWR" in one airport field each used to end in an error the assistant
 * had to recover from, and an assistant that gets an error cites nobody.
 *
 * Only forms with one reading are accepted. Anything that could mean two
 * things (12/07/2026) is still refused, and the refusal now says what it
 * received, what form is wanted and what today's date is, so the retry works.
 */

import { placeCodeAirports } from "../utils/airport-aliases";
import { airportTimezone, isRealIsoDate, localDateISO } from "../utils/airport-tz";
import { info, warn } from "../utils/logger";
import { addDaysISO } from "./qatar-verdict";

// ============================================================================
// Tool names
// ============================================================================

// Everything up to the last of these is the client's own prefix for our
// server: "Starlink_Tracker__check_flight", "starlink-tracker:check_flight",
// "starlink_tracker.check_flight", "starlink/check_flight".
const CLIENT_PREFIX = /^.*(?:__|[:./])/;

const words = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

// Every listed name is <verb>_starlink_<noun> or <verb>_<noun>_starlink, and
// with "starlink" left out no two are the same, so a name that drops it
// ("search_flights", "predict_route", "check_flight_starlink") names one tool.
const core = (ws: string[]): string => ws.filter((w) => w !== "starlink").join("_");

/**
 * The listed tool an unlisted name plainly means, or null. Matched on the
 * name's words after the client's prefix, case and separators ignored, and
 * then with the word "starlink" ignored as well. Never a guess at a typo:
 * those still get the "Did you mean" refusal.
 */
export function aliasedToolName(raw: string, listed: readonly string[]): string | null {
  const name = raw.trim();
  if (name.length > ALIAS_MAX) return null;
  const prefix = name.match(CLIENT_PREFIX)?.[0].replace(/(?:__|[:./])$/, "") ?? "";
  // "check_flight/predict_route" names two tools: neither is plainly meant.
  if (prefix && bareToolName(prefix, listed)) return null;
  return bareToolName(name.replace(CLIENT_PREFIX, ""), listed);
}

// The longest listed name with a client's prefix is well under this.
const ALIAS_MAX = 96;

function bareToolName(name: string, listed: readonly string[]): string | null {
  const bare = words(name);
  if (bare.length === 0) return null;
  const exact = bare.join("_");
  if (listed.includes(exact)) return exact;
  const wanted = core(bare);
  const byCore = listed.filter((t) => core(t.split("_")) === wanted);
  return byCore.length === 1 ? byCore[0] : null;
}

const NAME_MAX = 48;

/**
 * An unknown tool name as it may be kept: lowercased, letters, digits and
 * _ - . : / only, a run of three or more digits blanked to "#", 48 characters
 * at most. A name holding a space or an "@", or longer than a tool name runs,
 * is a sentence or an address rather than a name, and is kept as "freeform";
 * one empty after cleaning is "blank".
 */
export function cleanToolName(raw: string): string {
  const folded = raw.slice(0, 256).normalize("NFKC").toLowerCase();
  if (raw.length > ALIAS_MAX || /[\s@]/.test(folded)) return "freeform";
  const cleaned = folded
    .replace(/[^a-z0-9_\-.:/]/g, "?")
    .replace(/\d{3,}/g, "#")
    .slice(0, NAME_MAX);
  return cleaned.replace(/\?/g, "") ? cleaned : "blank";
}

// One crawler sending a stream of made-up names must not flood the log; the
// counter still counts every call.
const LINES_PER_MINUTE = 60;
let minute = -1;
let written = 0;
let dropped = 0;

/** Swappable for tests; production writes one info line. */
export const toolNameLog = {
  write(data: Record<string, string>): void {
    info("mcp-tool-name", data);
  },
  overCap(count: number): void {
    warn(`mcp-tool-name: ${count} line(s) over the ${LINES_PER_MINUTE}-a-minute cap left out`);
  },
};

/**
 * One `mcp-tool-name` log line for a name not on the list: the cleaned name,
 * the listed tool it was answered as (`as`) or the suggestion its refusal
 * made (`suggested`), the site and the caller's class. Read back by a DDSQL
 * group-by on `@data.name` (docs/OBSERVABILITY.md).
 */
export function logUnlistedToolName(
  line: {
    name: string;
    as: string | null;
    suggested: string | null;
    site: string;
    client_class: string;
  },
  now: number = Date.now()
): void {
  const m = Math.floor(now / 60_000);
  if (m !== minute) {
    if (dropped > 0) toolNameLog.overCap(dropped);
    minute = m;
    written = 0;
    dropped = 0;
  }
  if (written >= LINES_PER_MINUTE) {
    dropped++;
    return;
  }
  written++;
  toolNameLog.write({
    name: cleanToolName(line.name),
    as: line.as ?? "none",
    suggested: line.suggested ?? "none",
    site: line.site,
    client_class: line.client_class,
  });
}

/** Test hook: forget the current minute's tally. */
export function resetToolNameLogCap(): void {
  minute = -1;
  written = 0;
  dropped = 0;
}

// ============================================================================
// Dates
// ============================================================================

const MONTH_NAMES = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const WEEKDAY_NAMES = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];
const RELATIVE: Record<string, number> = { yesterday: -1, today: 0, tomorrow: 1 };
const DATE_MAX = 64;

/** Index of the name that a word of three or more letters opens ("dec", "sept", "december"). */
function nameIndex(names: readonly string[], word: string): number | null {
  const w = word.toLowerCase().replace(/\.$/, "");
  if (w.length < 3 || !/^[a-z]+$/.test(w)) return null;
  const i = names.findIndex((n) => n.startsWith(w));
  return i >= 0 ? i : null;
}

const iso = (y: number, m: number, d: number): string | null => {
  const s = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return isRealIsoDate(s) ? s : null;
};

export type ToolDate =
  /** `sent` differs from `date` when the caller wrote it in another form. */
  | { kind: "date"; date: string; sent: string }
  /** today, tomorrow or yesterday: which calendar day that is depends on a zone. */
  | { kind: "relative"; days: number; sent: string }
  /** `readings` holds both days a numeric date could be. */
  | { kind: "invalid"; sent: string; dateShaped: boolean; readings?: [string, string] };

// A time after the day, as ISO 8601 or an assistant's "2026-12-07 10:00".
const TIME_TAIL = String.raw`(?:[T\s]+(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?\s*(?:Z|[+-]\d{2}:?\d{2})?)?`;
const YMD = new RegExp(String.raw`^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})${TIME_TAIL}$`, "i");
const NUMERIC_DMY = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4})$/;
const MONTH_FIRST = /^([a-z]{3,9}\.?)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/i;
const DAY_FIRST = /^(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([a-z]{3,9}\.?),?\s+(\d{4})$/i;

/**
 * A tool's date argument read as a calendar day. YYYY-MM-DD as before; also
 * one with a time after it (the day as written, never shifted by its zone),
 * unpadded or with / or . between its parts, a month by name ("December 7,
 * 2026", "7 Dec 2026", with a weekday before it only when that weekday is
 * right), D/M/YYYY or M/D/YYYY only when one part is over 12, and today,
 * tomorrow or yesterday, which the caller turns into a day in a zone.
 */
export function readToolDate(raw: string): ToolDate {
  // No date form runs this long; a longer value is read no further.
  if (raw.length > DATE_MAX) {
    const head = raw.slice(0, DATE_MAX).trim();
    return { kind: "invalid", sent: head, dateShaped: isDateShaped(head) };
  }
  const sent = raw.trim();
  if (isRealIsoDate(sent)) return { kind: "date", date: sent, sent };
  const invalid: ToolDate = { kind: "invalid", sent, dateShaped: isDateShaped(sent) };

  const word = sent.toLowerCase();
  if (Object.hasOwn(RELATIVE, word)) return { kind: "relative", days: RELATIVE[word], sent };

  const ymd = sent.match(YMD);
  if (ymd) {
    const date = iso(Number(ymd[1]), Number(ymd[3]), Number(ymd[4]));
    return date ? { kind: "date", date, sent } : invalid;
  }

  const dmy = sent.match(NUMERIC_DMY);
  if (dmy) {
    const [a, b, y] = [Number(dmy[1]), Number(dmy[3]), Number(dmy[4])];
    const monthFirst = iso(y, a, b);
    const dayFirst = iso(y, b, a);
    if (monthFirst && dayFirst && monthFirst !== dayFirst) {
      return { ...invalid, readings: [monthFirst, dayFirst] };
    }
    const date = monthFirst ?? dayFirst;
    return date ? { kind: "date", date, sent } : invalid;
  }

  // A weekday before a named month is read only when it is that date's.
  const parts = sent.match(/^([a-z]+\.?),?\s+(\S.*)$/i);
  const weekday = parts ? nameIndex(WEEKDAY_NAMES, parts[1]) : null;
  const rest = weekday !== null && parts ? parts[2] : sent;
  const named = rest.match(MONTH_FIRST) ?? rest.match(DAY_FIRST);
  if (named) {
    const monthFirst = /^[a-z]/i.test(named[1]);
    const monthIndex = nameIndex(MONTH_NAMES, monthFirst ? named[1] : named[2]);
    const day = Number(monthFirst ? named[2] : named[1]);
    const date = monthIndex !== null ? iso(Number(named[3]), monthIndex + 1, day) : null;
    if (!date) return invalid;
    if (weekday !== null && new Date(`${date}T00:00:00Z`).getUTCDay() !== weekday) return invalid;
    return { kind: "date", date, sent };
  }
  return invalid;
}

const CALENDAR_WORDS = new Set([
  "today",
  "tomorrow",
  "yesterday",
  "tonight",
  "next",
  "this",
  "week",
  "day",
]);

/** Holds a digit or a calendar word (a month's or a weekday's name, today, next…):
 * meant as a date, not a stray value. */
function isDateShaped(sent: string): boolean {
  if (/\d/.test(sent)) return true;
  return (sent.toLowerCase().match(/[a-z]+/g) ?? []).some(
    (w) =>
      CALENDAR_WORDS.has(w) ||
      nameIndex(MONTH_NAMES, w) !== null ||
      nameIndex(WEEKDAY_NAMES, w) !== null
  );
}

/** Today, tomorrow or yesterday as a calendar day at an airport, else in UTC. */
export function relativeDate(
  days: number,
  airport: string | null,
  nowSec: number
): { date: string; zone: string | null } {
  const zone = airport ? (airportTimezone(airport) ?? null) : null;
  const today = localDateISO(nowSec, zone ?? "UTC");
  return { date: addDaysISO(today, days), zone };
}

// Caller text echoed into a date error: bounded and plain, but keeps the
// / : , that dates are written with.
const echoDate = (sent: string): string => sent.replace(/[^\w .,:/+-]/g, "?").slice(0, 32);

/**
 * The refusal for a date no form reads. A value that isn't meant as a date at
 * all keeps the old sentence word for word (a golden pins it); one that is
 * meant as a date says what was received, the form wanted and today's date.
 */
export function dateErrorText(
  read: Extract<ToolDate, { kind: "invalid" }>,
  nowSec: number
): string {
  if (!read.dateShaped) return "Error: invalid date format. Use YYYY-MM-DD.";
  const today = localDateISO(nowSec, "UTC");
  const why = read.readings ? `: it could be ${read.readings[0]} or ${read.readings[1]}` : "";
  return `Error: invalid date "${echoDate(read.sent)}"${why}. Send it as YYYY-MM-DD; today is ${today} (UTC).`;
}

/** The answer's first line when the date it answers for isn't the one as sent. */
export function dateReadNote(sent: string, date: string, how?: string): string {
  return `Date: read "${echoDate(sent)}" as ${date}${how ? `, ${how}` : ""}.`;
}

// ============================================================================
// Airports
// ============================================================================

// No "/": "JFK/LGA" more often means either airport than a route.
const PAIR = /^([a-z]{3,4})\s*(?:->|=>|[-–—→>]|\s(?:to)\s)\s*([a-z]{3,4})$/i;

/** "SFO-EWR", "SFO → EWR", "sfo to ewr": an origin and a destination sent in one field. */
export function splitAirportPair(raw: string): [string, string] | null {
  if (raw.length > 32) return null;
  const m = raw.trim().match(PAIR);
  return m ? [m[1], m[2]] : null;
}

/**
 * A city code sent where one airport goes ("NYC", "chi"): the airports the
 * site's own place list files under it, else null. Only three letters, so a
 * place's name ("nola") is not read as a code.
 */
export function cityCodeAirports(raw: unknown): readonly string[] | null {
  if (typeof raw !== "string" || !/^[a-z]{3}$/i.test(raw.trim())) return null;
  return placeCodeAirports(raw);
}
