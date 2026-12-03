/**
 * Travellers' own word on a flown flight: "It had Starlink" or "It didn't",
 * tapped on the flight's dated page (src/server/flown-report.ts). One row per
 * accepted tap. A row holds the flight, its local date, the leg, the plane
 * our page named and what our page said of it, and the traveller's word. It
 * holds nothing about the traveller: no address, no hash of one, no agent,
 * and the time only to the hour. The once-per-traveller rule is kept in the
 * server's memory, never here.
 *
 * Read back only as a count beside the answer. Nothing reads these rows into
 * a verdict, a fleet count, the consensus or an API or MCP answer.
 */

import type { Database } from "bun:sqlite";
import type { FlownOurAnswer } from "../observability/metrics";
import type { FlownSaid } from "../observability/view-words";

export const FLOWN_REPORTS_DDL = `
  CREATE TABLE IF NOT EXISTS flown_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    airline TEXT NOT NULL,
    flight_number TEXT NOT NULL,
    dep_date TEXT NOT NULL,
    origin TEXT NOT NULL,
    destination TEXT,
    tail_number TEXT,
    our_answer TEXT NOT NULL,
    said TEXT NOT NULL,
    reported_hour INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_flown_reports_leg
    ON flown_reports(airline, flight_number, dep_date, origin);
  CREATE INDEX IF NOT EXISTS idx_flown_reports_hour ON flown_reports(airline, reported_hour);
`;

export interface FlownReportRow {
  airline: string;
  flightNumber: string;
  depDate: string;
  origin: string;
  destination: string | null;
  /** The plane our page named for the leg when the tap came. */
  tail: string | null;
  ourAnswer: FlownOurAnswer;
  said: FlownSaid;
}

export interface LegCounts {
  had: number;
  didnt: number;
}

const hourOf = (nowSec: number) => Math.floor(nowSec / 3600) * 3600;

export function recordFlownReport(db: Database, r: FlownReportRow, nowSec: number): void {
  db.query(
    `INSERT INTO flown_reports
       (airline, flight_number, dep_date, origin, destination, tail_number, our_answer, said, reported_hour)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    r.airline,
    r.flightNumber,
    r.depDate,
    r.origin,
    r.destination,
    r.tail,
    r.ourAnswer,
    r.said,
    hourOf(nowSec)
  );
}

/** Each leg's counts for one flight and date, by departure airport. */
export function flownReportCounts(
  db: Database,
  airline: string,
  flightNumber: string,
  depDate: string
): Map<string, LegCounts> {
  const rows = db
    .query(
      `SELECT origin, SUM(said = 'had') AS had, SUM(said = 'didnt') AS didnt
       FROM flown_reports
       WHERE airline = ? AND flight_number = ? AND dep_date = ?
       GROUP BY origin`
    )
    .all(airline, flightNumber, depDate) as { origin: string; had: number; didnt: number }[];
  return new Map(rows.map((r) => [r.origin, { had: r.had ?? 0, didnt: r.didnt ?? 0 }]));
}

/** Reports one site accepted in the last day, to the hour. */
export function flownReportsSince(db: Database, airline: string, sinceSec: number): number {
  const row = db
    .query("SELECT COUNT(*) AS n FROM flown_reports WHERE airline = ? AND reported_hour >= ?")
    .get(airline, hourOf(sinceSec)) as { n: number };
  return row.n;
}

/**
 * The two rows the live check of 3 Dec 2026 stored after #474 went live: two
 * taps of "It had Starlink" on UA5212 25 Nov, the SFO leg, sent by the team
 * from a machine whose address changed between them, so both were kept. They
 * are the team's word, not travellers', and made the page say "2 travellers".
 * Every column is pinned, the hour too (05:00Z on 3 Dec, past before this
 * shipped, so no later tap can carry it), and at most two rows go.
 */
export const LAUNCH_TEST_REPORTS = {
  airline: "UA",
  flightNumber: "UA5212",
  depDate: "2026-11-25",
  origin: "SFO",
  tail: "N627SY",
  ourAnswer: "unsaid",
  said: "had",
  reportedHour: 1796274000,
  max: 2,
} as const;

export function dropLaunchTestReports(db: Database): number {
  const t = LAUNCH_TEST_REPORTS;
  return db
    .query(
      `DELETE FROM flown_reports WHERE id IN (
         SELECT id FROM flown_reports
         WHERE airline = ? AND flight_number = ? AND dep_date = ? AND origin = ?
           AND tail_number = ? AND our_answer = ? AND said = ? AND reported_hour = ?
         ORDER BY id LIMIT ?
       )`
    )
    .run(
      t.airline,
      t.flightNumber,
      t.depDate,
      t.origin,
      t.tail,
      t.ourAnswer,
      t.said,
      t.reportedHour,
      t.max
    ).changes;
}
