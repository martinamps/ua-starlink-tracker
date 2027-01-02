/**
 * One-time clean-up of `passenger_reports` rows from before 26 Nov 2026. Until
 * then a report also stored the visitor's address (ip), a readable form of
 * their network (ip_prefix), a hash of their browser's name (ua_hash) and any
 * router id sent with it. The banner never named those and nothing reads them,
 * so they are blanked for good; the rest of each report stays.
 */

import type { Database } from "bun:sqlite";
import { info, warn } from "../utils/logger";
import { unixNow } from "./sql/windows";

export const BLANK_OLD_REPORTS_STEP = "blank_old_report_fields";
const BLANKED_KEY = `schema:${BLANK_OLD_REPORTS_STEP}`;
const LOG_CLEARED_KEY = "schema:old_reports_cleared_from_log";

/**
 * Blanks the four fields on every row that still holds one, and returns how
 * many rows that was. A report of today holds none: its ip_prefix is the "h:…"
 * code that expirePassengerDedupeKeys blanks on time. Runs inside the caller's transaction (runOnce), so a
 * stop half-way leaves the table as it was.
 *
 * SQLite leaves deleted bytes in the file unless secure_delete is on. Even
 * then a plain UPDATE misses the copies that the first pages of the table and
 * its index kept when they filled up and were split, so those pages are
 * rewritten too.
 */
export function blankOldReportFields(db: Database): number {
  const { secure_delete: before } = db.query("PRAGMA secure_delete").get() as {
    secure_delete: number;
  };
  db.exec("PRAGMA secure_delete = ON");
  try {
    const blanked = db
      .query(
        `UPDATE passenger_reports
         SET ip = '', ip_prefix = '', router_id = NULL, ua_hash = NULL
         WHERE ip <> '' OR router_id IS NOT NULL OR ua_hash IS NOT NULL
            OR (ip_prefix <> '' AND NOT (ip_prefix >= 'h:' AND ip_prefix < 'h;'))`
      )
      .run().changes;
    if (blanked > 0) rewriteReports(db);
    return blanked;
  } finally {
    db.exec(`PRAGMA secure_delete = ${before === 0 ? "OFF" : "ON"}`);
  }
}

/**
 * Puts the rows back, as they are, into the emptied table: emptying it
 * overwrites every page it had. One statement a call, because Bun 1.3 drops an
 * error raised in the middle of a longer script. Before the caller can commit,
 * as many rows must be back as were taken out (the copy was whole), each as it
 * was copied.
 */
function rewriteReports(db: Database): void {
  db.exec("CREATE TEMP TABLE kept_reports AS SELECT * FROM passenger_reports");
  const taken = db.query("DELETE FROM passenger_reports").run().changes;
  const back = db
    .query("INSERT INTO passenger_reports SELECT * FROM temp.kept_reports ORDER BY id")
    .run().changes;
  const { missing } = db
    .query(
      `SELECT COUNT(*) AS missing FROM (
         SELECT * FROM temp.kept_reports EXCEPT SELECT * FROM passenger_reports
       )`
    )
    .get() as { missing: number };
  if (missing > 0 || back !== taken) throw new Error("row check failed, rolled back");
  db.exec("DROP TABLE temp.kept_reports");
}

/**
 * Empties the write-ahead log once after blankOldReportFields: it can hold
 * older copies of the same pages until later writes happen to cover them.
 * Never waits: if another process is using the database, it returns false and
 * the next sweep tries again. Both ways the server's log says so: only
 * once this has run are the old values out of the database's files.
 */
export function clearOldReportsFromLog(db: Database): boolean {
  const marked = db.query("SELECT 1 FROM meta WHERE key = ?");
  if (marked.get(LOG_CLEARED_KEY)) return true;
  if (!marked.get(BLANKED_KEY)) return false;
  const { timeout } = db.query("PRAGMA busy_timeout").get() as { timeout: number };
  db.exec("PRAGMA busy_timeout = 0");
  try {
    const { busy } = db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
    if (busy !== 0) {
      warn("Clean-up of old passenger reports: write-ahead log not emptied, busy, will retry");
      return false;
    }
  } finally {
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
  }
  db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
    LOG_CLEARED_KEY,
    String(unixNow())
  );
  info("Clean-up of old passenger reports: write-ahead log emptied");
  return true;
}
