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
import type { RecentInstall } from "../types";
import { type ClosedYear, countedDay, dailyAsClosed, planesOfClosed } from "../utils/closed-years";
import { DAY_CLOSE_WINDOW_SEC } from "../utils/day-counts";
import type { DailyInstalls } from "../utils/install-rate";
import { type ListedPlane, lastDayOf } from "../utils/month-account";
import { requestMemo } from "../utils/ttl-cache";
import {
  type YearClose,
  type YearFamily,
  type YearPlane,
  closesYear,
  yearCloseWindow,
  yearOver,
} from "../utils/year-account";
import {
  getDailyInstalls,
  getFleetPageData,
  getInstallsBetween,
  getInstallsOf,
  getMeta,
  getStarlinkPlanes,
  getTailsListedBetween,
  getTotalCount,
  setMeta,
} from "./database";
import { getDayCounts } from "./day-counts";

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

/** The years that are over and whose copy stands for their end, oldest first:
 * those the year page draws from it. */
export function closedYears(db: Database, airline: string, nowMs = Date.now()): ClosedYear[] {
  return requestMemo(db, `closedYears:${airline}`, () => {
    const over = startedYears(airline).filter((year) => yearOver(year, nowMs));
    if (over.length === 0) return [];
    const dayCounts = getDayCounts(db, airline);
    return over.flatMap((year) => {
      const close = getYearClose(db, airline, year);
      if (!closesYear(close, year, dayCounts)) return [];
      return [
        { year, planes: close.planes, days: new Map(close.planes.map((p) => [p.tail, p.day])) },
      ];
    });
  });
}

/** getDailyInstalls, with a closed year's days from its copy. */
export function dailyInstalls(db: Database, airline: string): DailyInstalls[] {
  const closed = closedYears(db, airline);
  return closed.length > 0
    ? dailyAsClosed(yearPlanes(db, airline), closed)
    : getDailyInstalls(db, airline);
}

/** A month's listings, and the planes its figures are counted from. */
export interface MonthListings {
  listings: RecentInstall[];
  planes: ListedPlane[];
  /** The month's year, where it is read from that year's copy. */
  closedYear: number | null;
  /** Of `listings`, those that no longer count. */
  left: string[];
  /** Planes that missed the close of the year they were listed in: for a closed
   * month those listed in it, which `listings` leaves out; for the month after
   * the close those it takes in, dated by its first day. */
  late: string[];
}

export function monthListings(db: Database, airline: string, month: string): MonthListings {
  const closed = closedYears(db, airline);
  const from = `${month}-01`;
  const to = lastDayOf(month);
  const at = closed.findIndex((c) => month.startsWith(`${c.year}-`));
  if (at >= 0) {
    const planes = planesOfClosed(closed, at);
    const inMonth = planes
      .filter((p) => p.day !== null && p.day >= from && p.day <= to)
      .sort((a, b) => (a.day ?? "").localeCompare(b.day ?? "") || a.tail.localeCompare(b.tail));
    const now = new Map(
      getInstallsOf(
        db,
        airline,
        inMonth.map((p) => p.tail)
      ).map((r) => [r.TailNumber, r])
    );
    const closedYear = closed[at]?.year ?? null;
    return {
      listings: inMonth.map((p) => ({
        airline,
        TailNumber: p.tail,
        OperatedBy: "",
        ...now.get(p.tail),
        Aircraft: p.aircraft ?? "",
        DateFound: p.day ?? "",
      })),
      planes: (closed[at]?.planes ?? []).map(asListed),
      closedYear,
      left: inMonth.map((p) => p.tail).filter((t) => !now.has(t)),
      late: getTailsListedBetween(db, airline, from, to).filter((t) => !closed[at]?.days.has(t)),
    };
  }
  const planes = yearPlanes(db, airline);
  // By the day each was listed: one that joined the count after the close is
  // dated by its joining, and its own date no longer says it was late.
  const lastClose = closed.find((c) => from === `${c.year + 1}-01-01`);
  const listedByClose = new Set(
    lastClose ? getTailsListedBetween(db, airline, "", `${lastClose.year}-12-31`) : []
  );
  const late = new Set(
    planes
      .filter((p) => listedByClose.has(p.tail) && countedDay(p, closed) === from)
      .map((p) => p.tail)
  );
  const lateRows = getInstallsOf(db, airline, [...late]).map((r) => ({ ...r, DateFound: from }));
  // One listed anew since a copy that holds it is counted there.
  const joined = getInstallsBetween(db, airline, from, to).filter(
    (r) =>
      !late.has(r.TailNumber) &&
      (countedDay({ tail: r.TailNumber, day: r.DateFound }, closed) ?? "") >= from
  );
  return {
    listings: [...lateRows, ...joined],
    planes: planes.map((p) => asListed({ ...p, day: countedDay(p, closed) })),
    closedYear: null,
    left: [],
    late: lateRows.map((r) => r.TailNumber),
  };
}

const asListed = (p: YearPlane): ListedPlane => ({
  TailNumber: p.tail,
  Aircraft: p.aircraft,
  DateFound: p.day,
});
