/**
 * The aircraft a flown flight's stored rows end on, and whether it was still
 * the flight's assignment when it left. One rule for every surface that tells
 * a flown flight (the dated page, the calendar feed, the flight answer), so
 * none of them names a plane another would not.
 */

import { type AssignmentLogRow, flagReadAt } from "../database/assignment-log";
import { hasLeft } from "../database/left-departures";
import { DAY_SEC, unixNow } from "../database/sql/windows";
import { toIata } from "../utils/airport-code";
import { flownConfirmed } from "../utils/ics";

/**
 * Two departure times this far apart from one airport on one local date are
 * told as two departures, not as one delayed flight with a new aircraft. The
 * page says it cannot tell which, so the cut only decides how rows are shown.
 */
const SEPARATE_DEPARTURE_SEC = 12 * 3600;

/**
 * How long before the scheduled departure a flag still counts as read on the
 * flight's day. A listed plane on a coming flight is re-read every few hours,
 * so this only bites on a row a lookup wrote days ahead and nothing refreshed.
 */
const STATUS_READ_WITHIN_SEC = DAY_SEC;

/**
 * "Close to departure" in words. A tail with a departure inside six hours is
 * re-read every 1 to 1.5 hours (flownConfirmed's note), so one still on the
 * flight was seen inside two; a longer silence before departure is a missed
 * read or a plane that moved off, and the page then says "was assigned".
 */
const CLOSE_TO_DEPARTURE_SEC = 2 * 3600;

/** Was the row's flag read on the day of the departure it is told for. */
export function readOnFlightDay(row: AssignmentLogRow, departure: number | null): boolean {
  if (departure === null) return false;
  const readAt = flagReadAt(row);
  return readAt <= departure && readAt >= departure - STATUS_READ_WITHIN_SEC;
}

/** One airport's rows for the date, cut where the departure times part. */
function departuresOf(rows: AssignmentLogRow[]): AssignmentLogRow[][] {
  const timed = rows
    .filter((r) => r.departure_time !== null)
    .sort((a, b) => (a.departure_time ?? 0) - (b.departure_time ?? 0));
  const groups: AssignmentLogRow[][] = [];
  for (const r of timed) {
    const last = groups[groups.length - 1];
    const prev = last?.[last.length - 1];
    if (
      last &&
      prev &&
      (r.departure_time ?? 0) - (prev.departure_time ?? 0) <= SEPARATE_DEPARTURE_SEC
    ) {
      last.push(r);
    } else {
      groups.push([r]);
    }
  }
  // A row with no time can't be placed; it rides with the first departure.
  const untimed = rows.filter((r) => r.departure_time === null);
  if (untimed.length > 0) {
    if (groups.length === 0) groups.push(untimed);
    else groups[0].push(...untimed);
  }
  return groups;
}

/** The aircraft last seen assigned, as the feed's flownRecord picks it. */
function lastSeen(rows: AssignmentLogRow[]): AssignmentLogRow {
  return rows.reduce((best, r) =>
    r.last_seen > best.last_seen ||
    (r.last_seen === best.last_seen && r.first_seen > best.first_seen)
      ? r
      : best
  );
}

export interface FlownDepartureRecord {
  /** The departure airport, IATA. */
  dep: string;
  /** Every tail logged on the departure. */
  rows: AssignmentLogRow[];
  /** The aircraft last seen assigned to it. */
  record: AssignmentLogRow;
  /** A later lookup returned the departure without that aircraft. */
  withdrawn: boolean;
  /** It was still the assignment at departure (flownConfirmed) and never withdrawn. */
  confirmed: boolean;
  /** Confirmed, and last seen on the flight close to departure: the only
   * record the page tells as what the flight "had", not "was assigned". */
  near: boolean;
  /** A read showed it gone, or a day has passed since it was due in (hasLeft). */
  left: boolean;
  /** The record's Starlink flag was read on the flight's day, so it speaks for the flight. */
  flagAsOfFlight: boolean;
  /** The airport holds more than one departure on the date. */
  repeated: boolean;
}

/** A date's logged rows as its departures, each with the record that speaks for it. */
export function flownDepartureRecords(
  history: readonly AssignmentLogRow[],
  now = unixNow()
): FlownDepartureRecord[] {
  const byAirport = new Map<string, AssignmentLogRow[]>();
  for (const r of history) {
    const dep = toIata(r.departure_airport);
    byAirport.set(dep, [...(byAirport.get(dep) ?? []), r]);
  }
  return [...byAirport].flatMap(([dep, airportRows]) => {
    const cut = departuresOf(airportRows);
    return cut.map((rows) => {
      const record = lastSeen(rows);
      const withdrawn = !!record.withdrawn_at;
      const confirmed = flownConfirmed(record);
      return {
        dep,
        rows,
        record,
        withdrawn,
        confirmed,
        near:
          confirmed &&
          record.departure_time !== null &&
          record.last_seen >= record.departure_time - CLOSE_TO_DEPARTURE_SEC,
        left: hasLeft(rows, now),
        flagAsOfFlight: readOnFlightDay(record, record.departure_time),
        repeated: cut.length > 1,
      };
    });
  });
}
