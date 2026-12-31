/**
 * "Today" and "Tomorrow" on the undated flight page's day lines
 * (src/components/check-flight/day-list.tsx), said by the open page alone and
 * always beside the date.
 *
 * A line's day is the departure airport's. Where the reader's own calendar is
 * on another day than the airport's, "today" would mean two things on one
 * page, the line's and the date form's, so the weekday stays. The words are
 * worked out again every minute and whenever the page comes back to the
 * screen, since a tab can stay open past midnight.
 *
 * Bundled for the browser: keep the imports light.
 */
import { monthDay, weekdayName, zonedIsoDate } from "../components/ui/format";
import { localDay } from "./day-chips";

const DAY_MS = 86_400_000;

/** The day's word where the reader and the airport are on the same date; null
 * where they aren't, or for a day further off. */
export function dayWordFor(date: string, zone: string, now = new Date()): string | null {
  const there = zonedIsoDate(Math.floor(now.getTime() / 1000), zone);
  if (there !== localDay(0, now)) return null;
  const ahead = Math.round((Date.parse(date) - Date.parse(there)) / DAY_MS);
  return ["Yesterday", "Today", "Tomorrow"][ahead + 1] ?? null;
}

/** A line's day as two short lines: "Today" over "Sun, Dec 27", or as the
 * server sent it, "Sunday" over "Dec 27". */
export function dayLabel(date: string, zone: string, now = new Date()): [string, string] {
  const weekday = weekdayName(date);
  const word = dayWordFor(date, zone, now);
  return word ? [word, `${weekday.slice(0, 3)}, ${monthDay(date)}`] : [weekday, monthDay(date)];
}

export function wireDayWords(): void {
  const lines = [...document.querySelectorAll<HTMLElement>("#flight-days [data-day]")];
  if (lines.length === 0) return;
  const say = () => {
    for (const line of lines) {
      const { day = "", zone = "" } = line.dataset;
      const parts = [line, line.nextElementSibling];
      dayLabel(day, zone).forEach((text, i) => {
        const part = parts[i];
        if (part && part.textContent !== text) part.textContent = text;
      });
    }
  };
  say();
  setInterval(say, 60_000);
  document.addEventListener("visibilitychange", say);
  window.addEventListener("pageshow", say);
}
