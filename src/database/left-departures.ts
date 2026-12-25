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
import { DAY_SEC, SAME_DEPARTURE_SEC, unixNow } from "./sql/windows";

export type ReadLeg = ScheduledLeg & {
  /** When the leg really left; absent or null before. */
  departed_at?: number | null;
};

/** A read reaches back days, and only a flight just past waits for its departure. */
const NOTED_WITHIN_SEC = 3 * DAY_SEC;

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
  const left = legs.filter(
    (l) =>
      l.flight_number &&
      l.departed_at &&
      l.departed_at <= now &&
      l.departure_time > now - NOTED_WITHIN_SEC
  );
  if (left.length === 0) return;
  const same = (p: LoggedPlane, l: ReadLeg) =>
    p.departure_time === null || Math.abs(p.departure_time - l.departure_time) < SAME_DEPARTURE_SEC;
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
        const planes = loggedPlanes(db, d).filter((p) => p.dep_date === d.date && same(p, l));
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
