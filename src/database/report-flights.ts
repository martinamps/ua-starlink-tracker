/**
 * Takes what names a flight out of on-flight reports past their window: the
 * number the visitor typed and, for a caller that sent them, a claimed tail or
 * date. The rest of the row stays (the time, the outcome, whether a listed
 * plane was flying the flight then). Nothing reads the three columns back, so
 * no count, limit or page changes.
 *
 * In small steps, each its own write: no lock is held for long, a stop between
 * two keeps what is already erased, and a second run finds nothing to do.
 * secure_delete, because SQLite otherwise leaves the old bytes in the file.
 * expirePassengerDedupeKeys needs it too: it rewrites the same rows hours
 * before this, and each rewrite can leave a copy of the row, flight included.
 */

import type { Database } from "bun:sqlite";
import { withSecureDelete } from "./erased-bytes";
import { unixNow } from "./sql/windows";

const ROWS_PER_STEP = 500;

/** Returns how many reports it changed. */
export function eraseReportFlights(
  db: Database,
  windowSec: number,
  nowSec = unixNow(),
  rowsPerStep = ROWS_PER_STEP
): number {
  return withSecureDelete(db, () => {
    const step = db.query(
      `UPDATE passenger_reports
       SET claimed_flight = NULL, claimed_tail = NULL, claimed_date = NULL
       WHERE id IN (
         SELECT id FROM passenger_reports
         WHERE reported_at <= ?
           AND (claimed_flight IS NOT NULL OR claimed_tail IS NOT NULL OR claimed_date IS NOT NULL)
         ORDER BY id LIMIT ?
       )`
    );
    let erased = 0;
    for (;;) {
      const { changes } = step.run(nowSec - windowSec, rowsPerStep);
      erased += changes;
      if (changes < rowsPerStep) break;
    }
    // A page of the index keeps a copy of what moved off it when it split, and
    // blanking the entry doesn't reach that: only new pages leave it behind.
    if (erased > 0) db.exec("REINDEX idx_passenger_reports_tail");
    return erased;
  });
}
