/**
 * The sheet's "SL MOD" and "SL unvrfd" labels (utils/sheet-fit-label.ts), kept
 * from the latest read as a pace for fleet discovery, and nothing else.
 *
 * While the sheet lists a jet with Starlink and our reads say otherwise, the
 * verifier looks daily. When the sheet took eight such listings back for these
 * labels on 22 Dec 2026, the jets fell to discovery's pace for any jet without
 * Starlink: a median 7.7 days between looks on the 737-900s and 8.6 on the
 * MAX 8s that month. The likeliest jets to turn up with Starlink next were
 * looked at least. So a labelled jet is looked at daily, as it was when listed.
 *
 * Nothing here is evidence. The labels live in `meta`, which no count, page or
 * answer reads for them, and every look still claims its slot from the
 * united.com budget (united-check-budget.ts), so the day's total cannot rise
 * past its ceiling.
 */

import type { Database } from "bun:sqlite";
import { unitedChecksStop } from "../airlines/united-checks";
import { info, warn } from "../utils/logger";
import type { SheetFitLabel } from "../utils/sheet-fit-label";
import { CLEAN_OBSERVATION_WHERE, getMeta, setMeta } from "./database";
import {
  FIT_LABEL_MOVES_PER_DAY,
  FIT_LABEL_RECHECK_SECS,
  SHEET_FIT_LABELS_MAX,
} from "./discovery-cadence";
import { DAY_SEC, unixNow } from "./sql/windows";

export type TailFitLabel = { tail: string; label: SheetFitLabel };

const LABELS_META = "sheetFitLabels";
/** When a label moved a tail's turn up, over the last day (unix seconds). */
const MOVES_META = "sheetFitLabelMoves";

/** Tail → label, as the last accepted sheet read left them. */
export function getSheetFitLabels(db: Database, airline: string): Map<string, SheetFitLabel> {
  try {
    return new Map(JSON.parse(getMeta(db, LABELS_META, airline) ?? "[]"));
  } catch {
    return new Map();
  }
}

function movesSince(db: Database, airline: string, since: number): number[] {
  try {
    const at = JSON.parse(getMeta(db, MOVES_META, airline) ?? "[]") as number[];
    return at.filter((t) => t > since);
  } catch {
    return [];
  }
}

/**
 * Keep this read's labels in place of the last one's, and put each jet
 * labelled unverified on the daily pace from its newest reading, not from
 * whenever discovery's longer interval next came round.
 *
 * Only a jet whose last look worked is moved. One discovery could find no
 * flight for is on its own backoff, and moved here it would be looked up again
 * after every hourly read. A jet in the shop is not moved either: it has no
 * flight to be read on, and its return is caught when it flies again
 * (recordAirborneSightings).
 *
 * `onlyTails` when the read could not see every tab: a label on a tail it did
 * not meet stands. Returns the tails moved.
 */
export function applySheetFitLabels(
  db: Database,
  airline: string,
  labels: readonly TailFitLabel[],
  onlyTails?: ReadonlySet<string>,
  now = unixNow()
): string[] {
  const next = new Map(labels.map((l) => [l.tail, l.label]));
  if (onlyTails) {
    for (const [tail, label] of getSheetFitLabels(db, airline)) {
      if (!onlyTails.has(tail)) next.set(tail, label);
    }
  }
  if (next.size > SHEET_FIT_LABELS_MAX) {
    warn(
      `Sheet labels ${next.size} tails as being fitted or unverified, more than ${SHEET_FIT_LABELS_MAX}; none is looked at sooner for it`
    );
    next.clear();
  }
  const moved: string[] = [];
  const checksOver = airline === "UA" && unitedChecksStop() !== null;
  const recent = movesSince(db, airline, now - DAY_SEC);
  db.transaction(() => {
    setMeta(db, LABELS_META, JSON.stringify([...next]), airline);
    // verified_at moves on every discovery check that got an answer, even one
    // that is no clean reading, so a tail is moved once a day at most.
    const move = db.query(
      `UPDATE united_fleet AS f SET next_check_after = last.at + ?2
       FROM (SELECT MAX(
               COALESCE((SELECT MAX(checked_at) FROM starlink_verification_log
                         WHERE tail_number = ?1 AND source = 'united' AND tail_confirmed = 1
                           AND ${CLEAN_OBSERVATION_WHERE}), 0),
               COALESCE((SELECT verified_at FROM united_fleet WHERE tail_number = ?1), 0)
             ) AS at) AS last
       WHERE f.tail_number = ?1 AND f.airline = ?3 AND f.starlink_status <> 'confirmed'
         AND COALESCE(f.check_attempts, 0) = 0
         AND f.next_check_after > MAX(last.at + ?2, ?4)`
    );
    for (const [tail, label] of next) {
      if (recent.length + moved.length >= FIT_LABEL_MOVES_PER_DAY) break;
      // With no check to come there is no pace to keep (united-checks.ts).
      if (label !== "unverified" || checksOver) continue;
      if (move.run(tail, FIT_LABEL_RECHECK_SECS, airline, now).changes > 0) moved.push(tail);
    }
    if (moved.length > 0) {
      setMeta(db, MOVES_META, JSON.stringify([...recent, ...moved.map(() => now)]), airline);
    }
  })();
  if (moved.length > 0) {
    info("Sheet marks these tails' Starlink unverified, discovery re-check moved up", {
      tails: moved,
    });
  }
  return moved;
}
