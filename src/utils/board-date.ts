/**
 * The dates the route board and the planner answer for, and what they say of
 * one they leave out. Apart from airport-tz.ts and its tables, so the planner's
 * browser bundle holds the same rule as the server.
 */
import { isoDateDaysAgo, unixNow } from "../database/sql/windows";

/** Yesterday, which is still today west of UTC, through about 11 months. */
const DATE_PAST_DAYS = 1;
const DATE_AHEAD_DAYS = 330;

/** Strict YYYY-MM-DD that names a real calendar day — Date.parse rolls 2026-02-30 over to March 2. */
export function isRealIsoDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const t = Date.parse(`${date}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === date;
}

/** Yesterday through ~11 months out; anything else is a typo or a scrape. */
export function routeBoardDateOk(date: string, nowSec = unixNow()): boolean {
  return isRealIsoDate(date) && unusedDateNote(date, nowSec) === null;
}

/**
 * The line above an answer that leaves the asked date out, or null where the
 * date is used (or none was asked). Never "not on sale", which the flight page
 * says from a year ahead: airlines already sell some of the dates left out here.
 */
export function unusedDateNote(date: string, nowSec = unixNow()): string | null {
  if (!date) return null;
  if (!isRealIsoDate(date)) {
    return "We couldn't read the date, so this answer is for flights around now.";
  }
  if (date > isoDateDaysAgo(-DATE_AHEAD_DAYS, nowSec)) {
    return "The date is too far ahead, so this answer is for flights around now. Check again nearer the day.";
  }
  if (date < isoDateDaysAgo(DATE_PAST_DAYS, nowSec)) {
    return "The date has passed, so this answer is for flights around now.";
  }
  return null;
}
