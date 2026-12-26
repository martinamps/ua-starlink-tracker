/**
 * United's 2026 in small: the 273 planes of the saved 1 January list, and a
 * year of listings after it that has each case the year page words apart: a
 * plane of January's list relisted since, the catch-up day after the unread
 * spreadsheet, the day mainline passes regional, and types with no Starlink.
 */
import type { Database } from "bun:sqlite";
import { type YearStart, yearStart, yearStartTails } from "../../src/airlines/year-starts";
import { setMeta } from "../../src/database/database";

export const YEAR = 2026;
export const START = yearStart("UA", YEAR) as YearStart;
export const START_TAILS = yearStartTails(START);

export type YearRow = [tail: string, aircraft: string, day: string | null];

/** Listings after 1 January: [how many, type, day]. */
const ADDED: Array<[number, string, string]> = [
  [30, "ERJ-175", "2026-01-20"],
  [40, "Boeing 737-924(ER)", "2026-02-16"],
  [1, "Boeing 777-224(ER)", "2026-06-23"],
  [200, "Boeing 737 MAX 9", "2026-08-07"],
  [70, "Boeing 737-824", "2026-11-17"],
  [5, "Boeing 737-824", "2026-12-20"],
];

export const isRegional = (aircraft: string) => /ERJ|CRJ|Embraer/.test(aircraft);

export function yearRows(): YearRow[] {
  const mainline = new Set(START.mainline.split(" "));
  const rows: YearRow[] = START_TAILS.map((tail, i) => [
    tail,
    mainline.has(tail) ? "Boeing 737-824" : i % 5 ? "ERJ-175" : "CRJ-550",
    // One of January's planes was dropped and listed again in April.
    i === 3 ? "2026-04-17" : "2025-10-01",
  ]);
  let n = 100;
  for (const [count, aircraft, day] of ADDED) {
    for (let i = 0; i < count; i++) rows.push([`N${n++}YR`, aircraft, day]);
  }
  return rows;
}

export function listPlane(db: Database, [tail, aircraft, day]: YearRow): void {
  const fleet = isRegional(aircraft) ? "express" : "mainline";
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES (?, 'StrLnk', ?, ?, 'United Airlines', ?, 'Starlink', 'UA')`
  ).run(aircraft, day, tail, fleet);
  fleetPlane(db, tail, aircraft, "Starlink");
}

function fleetPlane(db: Database, tail: string, aircraft: string, wifi: string): void {
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, fleet, first_seen_source, first_seen_at,
       last_seen_at, starlink_status, verified_wifi, verified_at, airline)
     VALUES (?, ?, ?, 'test', 1, 1, ?, ?, 1, 'UA')`
  ).run(
    tail,
    aircraft,
    isRegional(aircraft) ? "express" : "mainline",
    wifi === "Starlink" ? "confirmed" : "negative",
    wifi
  );
}

/** Seeds the year into a migrated database; `total` is the site's fleet figure. */
export function seedYear(db: Database, total = 900): void {
  db.transaction(() => {
    for (const row of yearRows()) listPlane(db, row);
    for (let i = 0; i < 60; i++) fleetPlane(db, `N${600 + i}YR`, "Airbus A320-232", "Viasat");
    for (let i = 0; i < 20; i++) fleetPlane(db, `N${700 + i}YR`, "Boeing 777-224(ER)", "Viasat");
  })();
  setMeta(db, "totalAircraftCount", total, "UA");
}
