/**
 * The list as it stood when a year closed, plane by plane: written in the last
 * minutes of 31 December for an airline with a year page (/timeline/{YYYY}),
 * and read by that page ever after, so the year stands still on its own. One
 * `meta` row a year, each write of those minutes over the one before.
 *
 * Runs on the beat that stores the day's count (database/day-counts.ts), whose
 * window it shares: a copy older than that never stands for the day's end, so
 * none is written.
 */
import type { Database } from "bun:sqlite";
import { enabledAirlines } from "../airlines/registry";
import { startedYears } from "../airlines/year-starts";
import { DAY_CLOSE_WINDOW_SEC } from "../utils/day-counts";
import {
  type YearClose,
  type YearFamily,
  type YearPlane,
  yearCloseWindow,
} from "../utils/year-account";
import { getFleetPageData, getMeta, getStarlinkPlanes, getTotalCount, setMeta } from "./database";

const metaKey = (year: number) => `yearClose:${year}`;

/** The list's rows as the year page reads them. */
export const yearPlanes = (db: Database, airline: string): YearPlane[] =>
  getStarlinkPlanes(db, airline).map((p) => ({
    tail: p.TailNumber,
    aircraft: p.Aircraft || null,
    regional: p.fleet === "express",
    day: /^\d{4}-\d{2}-\d{2}/.exec(p.DateFound ?? "")?.[0] ?? null,
  }));

/** Writes what is due at `clock`, for every enabled airline; returns the codes
 * written, none on every day but the year's last. The clock is read again with
 * the rows in hand: past midnight they are the next year's. */
export function recordYearClose(db: Database, clock: () => number = Date.now): string[] {
  const nowMs = clock();
  const written: string[] = [];
  for (const { code } of enabledAirlines()) {
    for (const year of startedYears(code)) {
      const due = yearCloseWindow(year, DAY_CLOSE_WINDOW_SEC);
      if (nowMs < due.from || nowMs >= due.end) continue;
      const close: YearClose = {
        recordedAt: Math.floor(nowMs / 1000),
        planes: yearPlanes(db, code),
        families: programmeFamilies(getFleetPageData(db, [code]).families),
        fleet: getTotalCount(db, code),
      };
      if (clock() >= due.end) continue;
      setMeta(db, metaKey(year), JSON.stringify(close), code);
      written.push(code);
    }
  }
  return written;
}

export const programmeFamilies = (
  families: ReadonlyArray<YearFamily & { outsideProgramme?: unknown }>
): YearFamily[] =>
  families
    .filter((f) => !f.outsideProgramme)
    .map(({ family, body, total }) => ({ family, body, total }));

/** The stored copy; null for none, and for a row that doesn't read as one. */
export function getYearClose(db: Database, airline: string, year: number): YearClose | null {
  const raw = getMeta(db, metaKey(year), airline);
  if (!raw) return null;
  try {
    const close = JSON.parse(raw) as YearClose;
    return Number.isInteger(close.recordedAt) &&
      Array.isArray(close.planes) &&
      Array.isArray(close.families) &&
      Number.isInteger(close.fleet)
      ? close
      : null;
  } catch {
    return null;
  }
}
