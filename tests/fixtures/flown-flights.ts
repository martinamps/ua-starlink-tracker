/**
 * Past flights for the flown-answer tests: one row set per sentence the page
 * can say. Everything is dated from `now`, so the cases stay "three days ago"
 * whenever the suite runs. 15:00Z to 19:00Z falls on the same calendar date at
 * every airport used here.
 */

import type { Database } from "bun:sqlite";
import { addFleet, addPlane } from "../helpers";

const HOUR = 3600;
const DAY = 86400;

export const isoDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);

export interface FlownCases {
  /** Three days back: inside flight_assignment_log's week. */
  date: string;
  /** Ten days back: only the flown record holds it. */
  olderDate: string;
  /** Before any row of ours. */
  tooOldDate: string;
}

interface Row {
  table?: "flight_assignment_log" | "flown_assignments";
  fn: string;
  date: string;
  dep: string;
  arr: string;
  tail: string;
  starlink: 1 | 0 | null;
  departure: number;
  /** Hours before departure the tail was first and last seen assigned. */
  firstSeenBefore: number;
  lastSeenBefore: number;
  /** Hours before departure a lookup returned the flight without the tail. */
  withdrawnBefore?: number;
}

function log(db: Database, r: Row): void {
  db.query(
    `INSERT INTO ${r.table ?? "flight_assignment_log"}
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen, withdrawn_at)
     VALUES ('UA', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    r.fn,
    r.date,
    r.dep,
    r.arr,
    r.tail,
    r.starlink,
    r.departure,
    r.departure + 2 * HOUR,
    r.departure - r.firstSeenBefore * HOUR,
    r.departure - r.lastSeenBefore * HOUR,
    r.withdrawnBefore === undefined ? null : r.departure - r.withdrawnBefore * HOUR
  );
}

export function seedFlownFlights(db: Database, now: number): FlownCases {
  const date = isoDay(now - 3 * DAY);
  const olderDate = isoDay(now - 10 * DAY);
  const at = (day: string, hourUtc: number) =>
    Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000) + hourUtc * HOUR;

  // Planes our fleet tables know, so a page can name a type and link a tail.
  for (const tail of ["N301ZZ", "N302ZZ"]) {
    addPlane(db, tail, "Starlink", { aircraft: "ERJ-175" });
    addFleet(db, tail, "confirmed", {
      aircraftType: "Embraer E175",
      verifiedWifi: "Starlink",
      verifiedAt: now - 30 * DAY,
    });
  }
  addFleet(db, "N800ZZ", "negative", {
    aircraftType: "Airbus A319-131",
    verifiedWifi: "Panasonic",
  });

  const base = { date, firstSeenBefore: 40, lastSeenBefore: 1 } as const;

  // Changed twice, and a Starlink plane was still on it at departure.
  log(db, {
    ...base,
    fn: "UA4775",
    dep: "CPR",
    arr: "DEN",
    tail: "N800ZZ",
    starlink: 0,
    departure: at(date, 17),
    firstSeenBefore: 48,
    lastSeenBefore: 40,
  });
  log(db, {
    ...base,
    fn: "UA4775",
    dep: "CPR",
    arr: "DEN",
    tail: "N302ZZ",
    starlink: 1,
    departure: at(date, 17),
    firstSeenBefore: 30,
    lastSeenBefore: 20,
  });
  log(db, {
    ...base,
    fn: "UA4775",
    dep: "CPR",
    arr: "DEN",
    tail: "N301ZZ",
    starlink: 1,
    departure: at(date, 17),
    firstSeenBefore: 10,
  });

  // One plane throughout, without Starlink.
  log(db, {
    ...base,
    fn: "UA4776",
    dep: "DEN",
    arr: "OMA",
    tail: "N800ZZ",
    starlink: 0,
    departure: at(date, 16),
  });

  // Last seen seven hours out: too early to say it flew.
  log(db, {
    ...base,
    fn: "UA1",
    dep: "SFO",
    arr: "SIN",
    tail: "N611ZZ",
    starlink: 0,
    departure: at(date, 18),
    lastSeenBefore: 7,
  });

  // A plane in neither fleet table: no Starlink status was stored.
  log(db, {
    ...base,
    fn: "UA2000",
    dep: "ORD",
    arr: "LGA",
    tail: "N777ZZ",
    starlink: null,
    departure: at(date, 15),
  });

  // A later lookup no longer showed the plane on the flight.
  log(db, {
    ...base,
    fn: "UA3000",
    dep: "IAH",
    arr: "EWR",
    tail: "N301ZZ",
    starlink: 1,
    departure: at(date, 15),
    withdrawnBefore: 0.5,
  });

  // Two legs that day; the second lost its Starlink plane.
  log(db, {
    ...base,
    fn: "UA1234",
    dep: "ORD",
    arr: "DEN",
    tail: "N301ZZ",
    starlink: 1,
    departure: at(date, 15),
  });
  log(db, {
    ...base,
    fn: "UA1234",
    dep: "DEN",
    arr: "SFO",
    tail: "N302ZZ",
    starlink: 1,
    departure: at(date, 19),
    lastSeenBefore: 12,
  });
  log(db, {
    ...base,
    fn: "UA1234",
    dep: "DEN",
    arr: "SFO",
    tail: "N800ZZ",
    starlink: 0,
    departure: at(date, 19),
    firstSeenBefore: 6,
  });

  // The same number from one airport twice on one local date: 6 AM and 8 PM in Denver.
  log(db, {
    ...base,
    fn: "UA777",
    dep: "DEN",
    arr: "ORD",
    tail: "N301ZZ",
    starlink: 1,
    departure: at(date, 13),
  });
  log(db, {
    ...base,
    fn: "UA777",
    dep: "DEN",
    arr: "ORD",
    tail: "N800ZZ",
    starlink: 0,
    departure: at(date, 27),
  });

  // A regional flight logged under its operating number.
  log(db, {
    ...base,
    fn: "SKW5720",
    dep: "ORD",
    arr: "DCA",
    tail: "N302ZZ",
    starlink: 1,
    departure: at(date, 16),
  });

  // Older than the log's week: the flown record alone holds it.
  log(db, {
    ...base,
    table: "flown_assignments",
    fn: "UA4775",
    date: olderDate,
    dep: "CPR",
    arr: "DEN",
    tail: "N302ZZ",
    starlink: 1,
    departure: at(olderDate, 17),
  });

  // A number we know, with no aircraft logged on the date.
  db.query(
    `INSERT OR REPLACE INTO flight_routes
       (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES ('UA5366', 'DEN', 'OMA', 5400, ?, ?, 12)`
  ).run(now - 90 * DAY, now - DAY);

  return { date, olderDate, tooOldDate: isoDay(now - 200 * DAY) };
}
