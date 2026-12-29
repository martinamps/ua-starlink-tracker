/**
 * Departures the flight feed says have left the gate.
 *
 * Every time we hold for a flight is the scheduled one, so a clock past it
 * can't tell a flight that flew from one still at the gate hours late. A read
 * of the feed can: it carries the time a flight really left. That time goes on
 * the assignment log's rows of the departure (departed_at), and until it is
 * there no page or calendar says of a flight just past that it flew.
 */

import type { Database } from "bun:sqlite";
import { error as logError } from "../utils/logger";
import type { AssignmentLogRow } from "./assignment-log";
import {
  type LoggedPlane,
  type ScheduledLeg,
  clearSchedule,
  departureOf,
  loggedPlanes,
  markFlying,
  takeOff,
} from "./cancelled-departures";
import { collapseTailDepartures } from "./database";
import { noteAssignmentWrites } from "./flight-notice";
import { DAY_SEC, SAME_DEPARTURE_SEC, unixNow } from "./sql/windows";

export type ReadLeg = ScheduledLeg & {
  /** When the leg really left; absent or null before. */
  departed_at?: number | null;
};

/** A read reaches back days, and only a flight just past waits for its departure. */
const NOTED_WITHIN_SEC = 3 * DAY_SEC;

const leftBy = (legs: readonly ReadLeg[], now: number) =>
  legs.flatMap((l) => {
    const { departed_at: gone } = l;
    const noted = l.flight_number && gone && gone <= now;
    return noted && l.departure_time > now - NOTED_WITHIN_SEC ? [{ ...l, departed_at: gone }] : [];
  });

const isOf = (p: LoggedPlane, l: ReadLeg) =>
  p.departure_time === null || Math.abs(p.departure_time - l.departure_time) < SAME_DEPARTURE_SEC;

interface FlagReading {
  starlink: number | null;
  shop_exit: number | null;
  at: number;
}

/**
 * Put a plane on the departures its own list shows it left on, as last seen
 * there when it left: a plane that took over from one that turned back left
 * later, and outranks it. The Starlink flag is the newest read of the plane in
 * the day before it left, on whichever of its flights, so this runs before the
 * log takes the new list, which reads the flag again. With no such read a plane
 * new to the departure stays off it: a flag read now may be of an antenna
 * fitted since.
 *
 * A departure listed under two numbers is one, as in the schedule. Legs whose
 * planned hours overlap both stay: a plane put on a flight that waited for it
 * flew both (1 in 40 legs of United and its partners in Oct 2026, BTS).
 */
export function logFlownDepartures(
  db: Database,
  airline: string,
  tail: string,
  legs: readonly ReadLeg[],
  now = unixNow()
): void {
  const left = collapseTailDepartures(airline, leftBy(legs, now));
  if (left.length === 0) return;
  // Best effort: the list still has to be stored.
  try {
    const readBefore = db.query(
      `SELECT starlink, starlink_shop_exit AS shop_exit, COALESCE(starlink_read_at, last_seen) AS at
       FROM flight_assignment_log
       WHERE tail_number = ? AND COALESCE(starlink_read_at, last_seen) BETWEEN ? AND ?
       ORDER BY at DESC LIMIT 1`
    );
    const seen = db.query(
      `UPDATE flight_assignment_log SET
         starlink_read_at = COALESCE(starlink_read_at, last_seen),
         last_seen = MAX(last_seen, ?1),
         withdrawn_at = CASE WHEN withdrawn_at > ?1 THEN withdrawn_at END
       WHERE rowid = ?2`
    );
    const setFlag = db.query(
      `UPDATE flight_assignment_log SET starlink = ?, starlink_shop_exit = ?, starlink_read_at = ?
       WHERE rowid = ?`
    );
    const add = db.query(
      `INSERT OR IGNORE INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          departure_time, arrival_time, first_seen, last_seen, starlink, starlink_shop_exit,
          starlink_read_at, looked_up)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?10, ?11, ?12, 0)`
    );
    db.transaction(() => {
      for (const l of left) {
        const d = departureOf([airline], l);
        const { departed_at: gone, departure_airport: from, arrival_airport: to } = l;
        const { departure_time: due, arrival_time: dueIn } = l;
        const own = loggedPlanes(db, d).find(
          (p) => p.tail_number === tail && p.dep_date === d.date && isOf(p, l)
        );
        const flag = readBefore.get(tail, due - DAY_SEC, Math.max(due, gone)) as FlagReading | null;
        const read = flag && ([flag.starlink, flag.shop_exit, flag.at] as const);
        if (own) {
          seen.run(gone, own.id);
          if (read) setFlag.run(...read, own.id);
        } else if (read) {
          add.run(d.airline, d.number, d.date, from, to, tail, due, dueIn, gone, ...read);
        }
        if (own ? own.withdrawn_at !== null : read) {
          noteAssignmentWrites(db, [{ flight_number: d.number, dep_date: d.date }]);
        }
      }
    })();
  } catch (err) {
    logError(`Failed to log the flights ${tail} flew`, err);
  }
}

/** Stamp the logged departures of these legs with the time they left. Read from
 * the list of the plane that flew them (`flownBy`), they also take off a plane
 * last seen there before they left: the flight had moved from it to this one,
 * and its own list may never say so. One seen since took over from this one,
 * which left and came back. */
export function noteLeftDepartures(
  db: Database,
  airlines: readonly string[],
  legs: readonly ReadLeg[],
  now = unixNow(),
  flownBy?: string
): void {
  const left = leftBy(legs, now);
  if (left.length === 0) return;
  // Best effort, as a lookup's other writes: a read-only database just skips.
  try {
    const stamp = db.query(
      "UPDATE flight_assignment_log SET departed_at = ? WHERE rowid = ? AND departed_at IS NULL"
    );
    db.transaction(() => {
      for (const l of left) {
        const d = departureOf(airlines, l);
        // No flight that left was cancelled, whatever a plane's old entry says.
        markFlying(db, d, now);
        const planes = loggedPlanes(db, d).filter((p) => p.dep_date === d.date && isOf(p, l));
        for (const p of planes) stamp.run(l.departed_at ?? null, p.id);
        if (!flownBy) continue;
        const { departed_at: gone } = l;
        const before = planes.filter(
          (p) => p.tail_number !== flownBy && p.withdrawn_at === null && gone && p.last_seen < gone
        );
        if (before.length === 0) continue;
        takeOff(db, d, before, now);
        for (const p of before) clearSchedule(db, d, now, p.tail_number);
      }
    })();
  } catch {}
}

/**
 * Has a past departure left, going by its logged rows: a read showed it gone,
 * or a day has passed since it was due in. We read the lists of the planes we
 * follow alone, so for a flight on another plane the day is what settles it.
 */
export function hasLeft(
  rows: readonly Pick<AssignmentLogRow, "departed_at" | "departure_time" | "arrival_time">[],
  now: number
): boolean {
  if (rows.some((r) => r.departed_at)) return true;
  return rows.every((r) => {
    const due = r.arrival_time ?? r.departure_time;
    return due === null || now >= due + DAY_SEC;
  });
}
