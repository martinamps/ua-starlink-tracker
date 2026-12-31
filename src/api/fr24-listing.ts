/**
 * FR24's list of one flight number's flights: how many rows to ask for, and
 * what a reply says about a day.
 *
 * The list seems to come latest flight first and to begin some 12 days ahead,
 * so 25 rows reach today for a number that flies once a day and stop days
 * short of it for one that flies three times. On 24 and 25 Dec 2026 our lookup
 * named the plane of 24 of 24 one-leg numbers and 0 of 14 three-leg ones.
 * Neither the order nor the 12 days has been seen in a reply: both are read
 * off those misses, and starlink.fr24.list_reply is what shows them.
 */

import {
  COUNTERS,
  type ListReach,
  metrics,
  normalizeListAsked,
  normalizeListOrder,
  normalizeListReach,
  normalizeListRows,
} from "../observability";
import { airportLocalDate } from "../utils/airport-tz";
import { warn } from "../utils/logger";

/** Rows a flight number's list is asked for: 12 days ahead, the day and the one
 * before it at three flights a day are 42. Of some 5,000 numbers flown on
 * 23 Dec 2026, two flew more than three. */
export const LIST_ROWS = 50;
/** What was asked before, which FR24 is known to answer. */
export const LIST_ROWS_SHORT = 25;

/** Asks in a row that brought no row before the long list is held to be why. */
export const LIST_BARREN_MAX = 4;
export const LIST_HOLD_BASE_SEC = 3600;
export const LIST_HOLD_MAX_SEC = 24 * 3600;
/** FR24 sends 25 rows within 2.1 s (p99); twice as many may take twice as long. */
export const LIST_LONG_MIN_MS = 4500;

// Whether FR24 answers the long list isn't known, and it refuses with the same
// bare 400 it throttles with. So a refusal costs the ask that met it, as any
// refusal does, and the asks after it go out at the old length for a while:
// no ask is repeated and none is added. The first short ask then says whether
// the length was to blame: if it fares no better, FR24 was refusing everyone,
// or the numbers asked don't exist, and the long list is back. One long reply
// with rows clears it all.
let barren = 0;
let holds = 0;
let heldUntil = 0;
/** What the hold is for, until a short ask has shown it right or wrong. */
let suspect: "refused" | "barren" | null = null;

export function listRows(nowSec: number): number {
  return nowSec < heldUntil ? LIST_ROWS_SHORT : LIST_ROWS;
}

/** The rows a fetch with `timeoutMs` left asks for. One that queued away most of
 * its time keeps to the length known to answer in what remains of it. */
export const listRowsWithin = (timeoutMs: number, nowSec: number): number =>
  timeoutMs < LIST_LONG_MIN_MS ? LIST_ROWS_SHORT : listRows(nowSec);

/** Goes back to the short list after a long one that FR24 refused, or after
 * LIST_BARREN_MAX that were empty, broken or late, that held no row we can read,
 * or that stopped ahead of the day with no more rows than the short list has:
 * FR24 may answer an ask it finds too long with fewer rows than it was ever
 * asked for. Only a longer list shows that long asks work; a short one that
 * reached the day shows neither. */
function noteLongAsk(got: ListReply, nowSec: number, reach: ListReach | undefined): void {
  if (typeof got !== "string" && got.some(readable)) {
    if (got.length > LIST_ROWS_SHORT) resetListRows();
    if (got.length > LIST_ROWS_SHORT || reach !== "later") return;
  }
  // Asks already under way when the first one failed are one failure.
  if (nowSec < heldUntil) return;
  barren += 1;
  if (got !== "refused" && barren < LIST_BARREN_MAX) return;
  const hold = Math.min(LIST_HOLD_MAX_SEC, LIST_HOLD_BASE_SEC * 2 ** holds);
  suspect = got === "refused" ? "refused" : "barren";
  barren = 0;
  heldUntil = nowSec + hold;
  warn(
    `FR24 ${got === "refused" ? "refused" : "sent too little for"} a list of ${LIST_ROWS} rows; asking for ${LIST_ROWS_SHORT} for up to ${hold / 3600} h`
  );
}

/** Reads a short ask made during a hold as the test of what the hold is for. */
function noteShortAsk(got: ListReply, nowSec: number): void {
  if (nowSec >= heldUntil || suspect === null) return;
  if (typeof got !== "string" && got.length > 0) {
    // Only a length shown to be the cause waits longer the next time.
    holds += 1;
    suspect = null;
  } else if (suspect === "barren" || got === "refused") {
    heldUntil = 0;
    suspect = null;
  }
}

/** Also a test seam: the state is one per process, as the slot clock is. */
export function resetListRows(): void {
  barren = 0;
  holds = 0;
  heldUntil = 0;
  suspect = null;
}

type Codes = { code?: { iata?: unknown; icao?: unknown } | null } | null;
/** What a day is read from; every part of it is an outside service's text. */
export interface ListRow {
  aircraft?: { registration?: unknown } | null;
  airport?: { origin?: Codes };
  time?: {
    scheduled?: { departure?: unknown };
    estimated?: { departure?: unknown };
    real?: { departure?: unknown };
  };
}
/** The rows of one reply, or why there are none to read: FR24 said no, or none came. */
export type ListReply = readonly ListRow[] | "refused" | "failed";

/** A 4xx is FR24's no, but for the one it may give a number it doesn't know. */
export const failedReply = (status: number): "refused" | "failed" =>
  status >= 400 && status < 500 && status !== 404 ? "refused" : "failed";

/** The days a number is listed on either side of one it isn't, both YYYY-MM-DD. */
export interface DayGap {
  previous: string;
  next: string;
}

const seconds = (raw: unknown): number =>
  typeof raw === "number" && raw > 0 && raw < 1e10 ? raw : 0;
const departure = (row: ListRow): number =>
  seconds(row.time?.scheduled?.departure) || seconds(row.time?.estimated?.departure);

/** By its scheduled time alone: a flight late past midnight is still the day before's. */
function localDate(row: ListRow): string | null {
  const at = seconds(row.time?.scheduled?.departure);
  const { iata, icao } = row.airport?.origin?.code ?? {};
  const airport = iata || icao;
  return at > 0 && typeof airport === "string" ? airportLocalDate(airport, at) : null;
}

/** A row an answer could be made of: it has a day, and names its plane. */
const readable = (row: ListRow): boolean =>
  localDate(row) !== null && Boolean(row.aircraft?.registration);

/**
 * Where a number's list stands to a date. "date": a row departs that day,
 * whether or not it names a plane. "gap": the list holds a flight before and
 * one after and none on the day, which is the only reply that says the number
 * isn't flying. Its days have to run one way: a list cut to fewer rows then
 * left nothing out between the two, and one that jumps about may have. A list
 * all on one side may have been cut before it got there, and one row we can't
 * place could be the day's own, so none of these says anything.
 */
export function dayInList(
  rows: readonly ListRow[],
  date: string
): { reach: ListReach; gap?: DayGap } {
  if (rows.length === 0) return { reach: "none" };
  const days = rows.map(localDate);
  if (days.includes(date)) return { reach: "date" };
  if (days.includes(null)) return { reach: "unplaced" };
  const dates = days as string[];
  const before = dates.filter((d) => d < date).sort();
  const after = dates.filter((d) => d > date).sort();
  if (before.length === 0) return { reach: "later" };
  if (after.length === 0) return { reach: "earlier" };
  if (runs(dates.map((d) => Date.parse(d))) === "mixed") return { reach: "unplaced" };
  return { reach: "gap", gap: { previous: before[before.length - 1], next: after[0] } };
}

/** Which way a list runs, by its departure times. */
export const listOrder = (rows: readonly ListRow[]): string =>
  runs(rows.map(departure).filter((t) => t > 0));

function runs(times: readonly number[]): string {
  const steps = times.slice(1).map((t, i) => Math.sign(t - times[i]));
  if (!steps.some((s) => s !== 0)) return "none";
  if (!steps.includes(1)) return "latest_first";
  return steps.includes(-1) ? "mixed" : "earliest_first";
}

/** A plane's own list: one that is full and holds nothing departed was cut short of today. */
function planeReach(rows: readonly ListRow[], nowSec: number): ListReach {
  if (rows.length === 0) return "none";
  const left = (r: ListRow) => {
    const at = seconds(r.time?.real?.departure) || departure(r);
    return at > 0 && at <= nowSec;
  };
  return rows.some(left) ? "departed" : "ahead";
}

/**
 * Counts one reply (what was asked, what came, whether it reached the day) and
 * settles the length of the next ask. `date` is the local date a number was asked
 * about; a plane is asked about now. Returns the date's gap, where there is one.
 */
export function noteListReply(
  type: "flights" | "assignments" | "routes",
  asked: number,
  got: ListReply,
  airline: string,
  nowSec: number,
  date?: string
): DayGap | undefined {
  const rows = typeof got === "string" ? [] : got;
  const day = date === undefined ? undefined : dayInList(rows, date);
  if (asked === LIST_ROWS) noteLongAsk(got, nowSec, day?.reach);
  else if (type !== "flights" && asked === LIST_ROWS_SHORT) noteShortAsk(got, nowSec);
  metrics.increment(COUNTERS.FR24_LIST_REPLY, {
    type,
    asked: normalizeListAsked(asked),
    rows: normalizeListRows(typeof got === "string" ? got : got.length),
    order: normalizeListOrder(listOrder(rows)),
    reach: normalizeListReach(
      day?.reach ?? (type === "flights" ? planeReach(rows, nowSec) : "none")
    ),
    airline,
  });
  return day?.gap;
}
