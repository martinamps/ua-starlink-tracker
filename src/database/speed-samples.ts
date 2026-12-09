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
 * Read back only as medians with their sample count and dates, for a type or
 * a whole airline. Nothing reads these rows into a verdict, a fleet count,
 * the consensus, or an API or MCP answer.
 */

import type { Database } from "bun:sqlite";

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
    down_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_speed_samples_family
    ON speed_samples(airline, aircraft_family, measured_hour);
  CREATE INDEX IF NOT EXISTS idx_speed_samples_tail ON speed_samples(tail_number, measured_hour);
  CREATE INDEX IF NOT EXISTS idx_speed_samples_hour ON speed_samples(measured_hour);
`;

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

export function recordSpeedSample(db: Database, r: SpeedSampleRow, nowSec: number): void {
  db.query(
    `INSERT INTO speed_samples
       (measured_hour, airline, tail_number, aircraft_family, our_answer,
        in_geofeed, device, down_kbps, rtt_ms, down_bytes, down_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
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
