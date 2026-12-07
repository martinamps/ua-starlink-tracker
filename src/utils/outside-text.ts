/**
 * Shape checks for text an outside service hands us (the aircraft lookup's
 * tail, type name and airports) before any of it is printed in a sentence, a
 * message or a key. A value of the right shape passes through unchanged; one
 * that isn't is dropped, never repaired, so nothing reads as a tail that
 * wasn't one. Callers trim surrounding space first: that is the lookup's
 * formatting, not part of the value.
 */

// N782HA, F-GSQA, A7-BEA, JA873A, 9V-SMA: letters and digits, one hyphen at most.
const REGISTRATION = /^(?=.{2,10}$)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)?$/;

export function isRegistration(tail: string | null | undefined): tail is string {
  return typeof tail === "string" && REGISTRATION.test(tail);
}

// "Boeing 737-990(ER)", "Airbus A220-300 (BD-500-1A11)", "ATR 72-600"; and
// operators, "SkyWest dba UAX", "Ex QX(Was N217AG)". Nothing in it can open
// markup, start a formula, break a line or hide a character.
const PLAIN_NAME = /^(?=.{1,60}$)[A-Za-z0-9][A-Za-z0-9 ()./-]*$/;

/** The type name as given, or null where it isn't a plain model name. */
export function plainTypeName(name: string | null | undefined): string | null {
  return typeof name === "string" && PLAIN_NAME.test(name) ? name : null;
}

/** The operator as given, or null where it isn't a plain name. The longest
 * Operated By cell on the fleet sheet, 25 Nov to 5 Dec 2026, was 51
 * characters, on a row with no Starlink. */
export function plainOperatorName(name: string | null | undefined): string | null {
  return typeof name === "string" && PLAIN_NAME.test(name) ? name : null;
}

const AIRPORT = /^[A-Za-z0-9]{3,4}$/;

export function isAirportCode(code: string | null | undefined): code is string {
  return typeof code === "string" && AIRPORT.test(code);
}

// ─────────────────────────────────────────────────────────────────────────────
// On the way out. Not every stored value came through the checks above, so
// text we did not write is also escaped where it leaves: in a page's head, in
// an assistant tool's answer, and in the tail CSV. Each function returns a
// value that needs nothing done to it unchanged, so answers built from
// ordinary rows keep their bytes.
// ─────────────────────────────────────────────────────────────────────────────

const HEAD_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};

/**
 * Text for a <title> or a double-quoted attribute. Two kinds of character are
 * escaped only where HTML could read them as more than themselves, so the
 * server's own ordinary writing keeps its bytes. An ampersand, where it could
 * begin a character reference (a letter, digit or "#" follows, or the value
 * ends on it): " & " stays. A "<" or ">", unless a digit follows: "<1%" and
 * ">99%" stay, since no tag opens on a digit.
 */
export function escapeHeadText(value: string): string {
  return value.replace(/&(?=[#A-Za-z0-9]|$)|[<>](?!\d)|"/g, (c) => HEAD_ENTITIES[c]);
}

/**
 * For a value its writer has already escaped: only the characters that could
 * still end the attribute or open a tag, which an escaped value no longer
 * holds, so it is never escaped twice.
 */
export function escapeHeadMarkup(value: string): string {
  return value.replace(/[<>"]/g, (c) => HEAD_ENTITIES[c]);
}

/** Twice the longest real cell on 5 Dec 2026 (23 characters, an aircraft type). */
export const TOOL_CELL_MAX = 48;

/**
 * One cell inside a line of a tool's text answer: a single line, with no
 * control or invisible formatting characters, and no longer than a real name.
 * A line break or tab becomes a space, so the words on either side stay apart.
 * A cell the database holds no value for prints as it always did.
 */
export function toolCell(value: string | null, max = TOOL_CELL_MAX): string {
  const oneLine = String(value)
    .replace(/[\t\n\v\f\r\u0085\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "");
  const chars = Array.from(oneLine);
  return chars.length <= max ? oneLine : `${chars.slice(0, max - 1).join("")}…`;
}

/**
 * One CSV field. A cell a spreadsheet would read as a formula (it opens with
 * "=", "+", "-" or "@", after any blanks, or with a tab or carriage return)
 * gets the leading apostrophe that makes it text, before the usual quoting.
 */
export function csvCell(value: string | null): string {
  const raw = value ?? "";
  const v = /^(?:[\t\r]|\s*[=+\-@])/.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}
