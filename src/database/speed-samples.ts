/**
 * In-flight speed checks, run from the onboard banner by a tap
 * (src/server/speed-check.ts). One row per stored check: what was measured,
 * the hour, the airline, the plane our stored schedule named for the flight
 * the passenger had typed (when it named one), that plane's type and what our
 * record said of its Wi-Fi then, that the address was in Starlink's published
 * list, and whether the device was a phone, a tablet or a computer. Nothing
 * about the passenger: no address or hash of one, no agent string, no cookie,
 * not the flight number, and the time only to the hour. Rows older than a
 * year go (pruneSpeedSamples). Each column is named
 * in the banner's sentence (SPEED_COLUMN_DISCLOSURE in
 * src/server/speed-check.ts), and a test holds the table to that list.
 *
 * One exception, kept apart in speed_unplaced_flights: a check whose flight
 * our schedule held no leg of when it came keeps that flight number and the
 * minute it was sent, so that the plane can be named later from our own
 * record of the flight (settleSpeedSamples). That row goes when the plane is
 * named, or at the first sweep after SPEED_SETTLE_WINDOW_SEC whether or not
 * it is, always within SPEED_HOLD_MAX_LIFE_SEC; the banner's sentence says so
 * (SPEED_UNPLACED_DISCLOSURE).
 *
 * Read back only as medians with their sample count and dates, for a type or
 * a whole airline. Nothing reads these rows into a verdict, a fleet count,
 * the consensus, or an API or MCP answer.
 */

import type { Database } from "bun:sqlite";
import { withSecureDelete } from "./erased-bytes";

export const SPEED_SAMPLES_DDL = `
  CREATE TABLE IF NOT EXISTS speed_samples (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    measured_hour INTEGER NOT NULL,
    airline TEXT NOT NULL,
    tail_number TEXT,
    aircraft_family TEXT,
    our_answer TEXT NOT NULL,
    in_geofeed INTEGER NOT NULL,
    device TEXT NOT NULL,
    down_kbps INTEGER NOT NULL,
    rtt_ms INTEGER NOT NULL,
    down_bytes INTEGER NOT NULL,
    down_ms INTEGER NOT NULL,
    settled_at INTEGER,
    settled_from TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_speed_samples_family
    ON speed_samples(airline, aircraft_family, measured_hour);
  CREATE INDEX IF NOT EXISTS idx_speed_samples_tail ON speed_samples(tail_number, measured_hour);
  CREATE INDEX IF NOT EXISTS idx_speed_samples_hour ON speed_samples(measured_hour);
  CREATE TABLE IF NOT EXISTS speed_unplaced_flights (
    sample_id INTEGER PRIMARY KEY,
    airline TEXT NOT NULL,
    flight_number TEXT NOT NULL,
    sent_minute INTEGER NOT NULL
  );
`;

/** Columns added to speed_samples after it first shipped; the migration adds them. */
export const SPEED_SAMPLES_ADDED_COLUMNS = [
  ["settled_at", "INTEGER"],
  ["settled_from", "TEXT"],
] as const;

const DEVICE_CLASSES = ["phone", "tablet", "computer", "other"] as const;
export type DeviceClass = (typeof DEVICE_CLASSES)[number];

/** What our record said of the named plane's Wi-Fi when the check came;
 * `none` where no plane was named. */
const SPEED_OUR_ANSWERS = ["yes", "no", "unsaid", "none"] as const;
export type SpeedOurAnswer = (typeof SPEED_OUR_ANSWERS)[number];

export interface SpeedSampleRow {
  airline: string;
  tail: string | null;
  /** normalizeAircraftType family of the named plane, the type pages' key. */
  family: string | null;
  ourAnswer: SpeedOurAnswer;
  inGeofeed: boolean;
  device: DeviceClass;
  downKbps: number;
  rttMs: number;
  downBytes: number;
  downMs: number;
}

const hourOf = (nowSec: number) => Math.floor(nowSec / 3600) * 3600;

/** Stores the check and returns its row id. */
export function recordSpeedSample(db: Database, r: SpeedSampleRow, nowSec: number): number {
  const res = db
    .query(
      `INSERT INTO speed_samples
       (measured_hour, airline, tail_number, aircraft_family, our_answer,
        in_geofeed, device, down_kbps, rtt_ms, down_bytes, down_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      hourOf(nowSec),
      r.airline,
      r.tail,
      r.family,
      r.ourAnswer,
      r.inGeofeed ? 1 : 0,
      r.device,
      Math.round(r.downKbps),
      Math.round(r.rttMs),
      Math.round(r.downBytes),
      Math.round(r.downMs)
    );
  return Number(res.lastInsertRowid);
}

/** Where a plane named after the check came from. */
export type SpeedSettledFrom = "flight_log";

/** A stored check whose flight our schedule couldn't place when it came. */
export interface UnplacedSpeedFlight {
  sampleId: number;
  airline: string;
  flightNumber: string;
  /** When the check came, to the minute (unix seconds). */
  sentAt: number;
  /** The check's measured_hour. */
  hour: number;
}

const minuteOf = (sec: number) => Math.floor(sec / 60) * 60;

/**
 * The one way a held flight goes, with secure_delete on: SQLite otherwise
 * leaves the old bytes in the file, and nothing may cover them for months.
 * Returns the airline of each.
 */
function eraseHeldFlights(db: Database, where: string, ...params: number[]): string[] {
  return withSecureDelete(db, () =>
    (
      db
        .query(`DELETE FROM speed_unplaced_flights WHERE ${where} RETURNING airline`)
        .all(...params) as { airline: string }[]
    ).map((r) => r.airline)
  );
}

/**
 * Keeps the flight a stored check named, until its plane is named or the hold
 * lapses. secure_delete here too: when a page fills up and is split, SQLite
 * otherwise leaves copies of the flights already on it.
 */
export function holdUnplacedFlight(
  db: Database,
  sampleId: number,
  airline: string,
  flightNumber: string,
  sentSec: number
): void {
  withSecureDelete(db, () =>
    db
      .query(
        `INSERT OR REPLACE INTO speed_unplaced_flights (sample_id, airline, flight_number, sent_minute)
         VALUES (?, ?, ?, ?)`
      )
      .run(sampleId, airline, flightNumber, minuteOf(sentSec))
  );
}

/** Every held flight whose check still names no plane, oldest first. */
export function unplacedSpeedFlights(db: Database): UnplacedSpeedFlight[] {
  return db
    .query(
      `SELECT u.sample_id AS sampleId, u.airline, u.flight_number AS flightNumber,
              u.sent_minute AS sentAt, s.measured_hour AS hour
       FROM speed_unplaced_flights u
       JOIN speed_samples s ON s.id = u.sample_id AND s.tail_number IS NULL
       ORDER BY u.sent_minute ASC, u.sample_id ASC`
    )
    .all() as UnplacedSpeedFlight[];
}

/** Erases the held flights sent before `beforeSec`; returns the airline of each. */
export function dropLapsedUnplacedFlights(db: Database, beforeSec: number): string[] {
  return eraseHeldFlights(db, "sent_minute < ?", beforeSec);
}

/** Erases the held flights whose check the row sweep took or that already names a plane. */
export function dropOrphanedUnplacedFlights(db: Database): number {
  return eraseHeldFlights(
    db,
    "NOT EXISTS (SELECT 1 FROM speed_samples s WHERE s.id = sample_id AND s.tail_number IS NULL)"
  ).length;
}

/**
 * Names the plane of a check stored without one, as the check would have
 * named it had our schedule held the flight when it came, and drops the held
 * flight in the same step. The measurement is left as it was stored. A check
 * that already names a plane is left alone. Returns whether it was placed.
 */
export function settleSpeedSample(
  db: Database,
  sampleId: number,
  plane: { tail: string; family: string | null; ourAnswer: SpeedOurAnswer },
  from: SpeedSettledFrom,
  nowSec: number
): boolean {
  return db.transaction(() => {
    const changed = db
      .query(
        `UPDATE speed_samples
         SET tail_number = ?, aircraft_family = ?, our_answer = ?, settled_at = ?, settled_from = ?
         WHERE id = ? AND tail_number IS NULL`
      )
      .run(plane.tail, plane.family, plane.ourAnswer, hourOf(nowSec), from, sampleId).changes;
    eraseHeldFlights(db, "sample_id = ?", sampleId);
    return changed > 0;
  })();
}

/** Lets go of a check's held flight, leaving the check without a plane. */
export function releaseUnplacedFlight(db: Database, sampleId: number): void {
  eraseHeldFlights(db, "sample_id = ?", sampleId);
}

/**
 * Checks named for one of an airline's planes from a day before `hour` to a
 * day after it, leaving out `exceptId`. A check named later lands among
 * checks stored since, each kept when the day before it held fewer than the
 * limit without it; a count under the limit over both days keeps every day
 * around `hour` within it.
 */
export function planeSpeedSamplesAround(
  db: Database,
  airline: string,
  tail: string,
  hour: number,
  exceptId: number
): number {
  const row = db
    .query(
      `SELECT COUNT(*) AS n FROM speed_samples
       WHERE airline = ? AND tail_number = ? AND measured_hour >= ? AND measured_hour <= ? AND id <> ?`
    )
    .get(airline, tail, hour - 86400, hour + 86400, exceptId) as { n: number };
  return row.n;
}

/** An airline's checks stored since `sinceSec` (to the hour), every plane's and none. */
export function speedSamplesSince(db: Database, airline: string, sinceSec: number): number {
  const row = db
    .query("SELECT COUNT(*) AS n FROM speed_samples WHERE airline = ? AND measured_hour >= ?")
    .get(airline, hourOf(sinceSec)) as { n: number };
  return row.n;
}

/** Checks stored for one of an airline's planes since `sinceSec` (to the hour). */
export function planeSpeedSamplesSince(
  db: Database,
  airline: string,
  tail: string,
  sinceSec: number
): number {
  const row = db
    .query(
      "SELECT COUNT(*) AS n FROM speed_samples WHERE airline = ? AND tail_number = ? AND measured_hour >= ?"
    )
    .get(airline, tail, hourOf(sinceSec)) as { n: number };
  return row.n;
}

export interface SpeedStats {
  samples: number;
  planes: number;
  /** Distinct UTC days the samples fall on. */
  days: number;
  /** Medians over the samples. */
  downKbps: number;
  rttMs: number;
  /** The first and last sample's hour (unix seconds). */
  firstHour: number;
  lastHour: number;
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * The checks that can speak for an airline's Starlink: each tied to a plane
 * our stored schedule named for the typed flight and that our record then
 * counted as having Starlink. A check with no plane named, or on a plane we
 * held as no or unsettled, is kept but never shown: Starlink's address list
 * also covers dishes at home. With `family`, only that type's. Null when no
 * such check was stored since `sinceSec`.
 */
export function speedStats(
  db: Database,
  airline: string,
  sinceSec: number,
  family?: string
): SpeedStats | null {
  const rows = db
    .query(
      `SELECT tail_number AS tail, down_kbps AS down, rtt_ms AS rtt, measured_hour AS hour
       FROM speed_samples
       WHERE airline = ? AND measured_hour >= ? AND tail_number IS NOT NULL
         AND our_answer = 'yes' ${family === undefined ? "" : "AND aircraft_family = ?"}`
    )
    .all(
      ...(family === undefined ? [airline, hourOf(sinceSec)] : [airline, hourOf(sinceSec), family])
    ) as { tail: string; down: number; rtt: number; hour: number }[];
  if (rows.length === 0) return null;
  return {
    samples: rows.length,
    planes: new Set(rows.map((r) => r.tail)).size,
    days: new Set(rows.map((r) => Math.floor(r.hour / 86400))).size,
    downKbps: median(rows.map((r) => r.down)),
    rttMs: median(rows.map((r) => r.rtt)),
    firstHour: rows.reduce((m, r) => Math.min(m, r.hour), rows[0].hour),
    lastHour: rows.reduce((m, r) => Math.max(m, r.hour), rows[0].hour),
  };
}

/** Drops rows measured before `beforeSec`, then the oldest past the newest `keep`. */
export function pruneSpeedSamples(db: Database, keep: number, beforeSec: number): number {
  const old = db.query("DELETE FROM speed_samples WHERE measured_hour < ?").run(beforeSec).changes;
  return (
    old +
    db
      .query(
        `DELETE FROM speed_samples WHERE id <= (
           SELECT id FROM speed_samples ORDER BY id DESC LIMIT 1 OFFSET ?
         )`
      )
      .run(keep).changes
  );
}
