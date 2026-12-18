/**
 * The community sheet's Future tab names a jet United is about to fly (a
 * CRJ-700 being rebuilt as a CRJ-550, an E175 on order) days or weeks before
 * any other tab lists it: N758EV, N690SK and N759EV sat there from 30 Nov
 * 2026 with no Starlink cell, and each got a fleet row only when the CRJ-550
 * tab listed it, after a rival had counted it. Without a row our flight
 * lookups, the ADS-B sweep and discovery never looked at them.
 *
 * So each tail the Future tab alone names gets a fleet row the way a
 * sighting does (sighted-tails.ts): sighting_only = 1, which keeps it out of
 * every count and public answer (roster.ts) until FR24's list or the sheet's
 * listing names it, or it is equipped, and puts its reads of united.com
 * behind every listed tail's inside the same daily ceiling
 * (united-check-budget.ts). Its own source, "sheet_future", says why it is
 * there. A tail that already has a row of any airline is left as it is, so a
 * stale Future row of a delivered jet changes nothing, and the jet's later
 * listing writes the same row (syncSpreadsheetToFleet clears the flag).
 *
 * Each full read of the tab stores the tails it names. While the tab names a
 * tail, retireStaleSightedTails leaves its row alone, however long it waits
 * unflown in a hangar; once the tab drops it, the row goes like a sighted
 * one, when nothing else holds it up.
 */

import type { Database } from "bun:sqlite";
import { COUNTERS, metrics, normalizeAirlineTag } from "../observability/metrics";
import { info } from "../utils/logger";
import { setMeta, upsertFleetAircraft } from "./database";

/** meta key (airline-namespaced by setMeta): JSON array of the tails the
 * Future tab named at its last full read. */
const FUTURE_TAB_TAILS_META_KEY = "sheet_future_tails";

/** SQL: true while the Future tab's last full read named the tail. The
 * caller binds futureTabMetaKey(airline) to `param`. */
export function onFutureTabSql(tailExpr: string, param: string): string {
  return `${tailExpr} IN (SELECT value FROM json_each(COALESCE(
      (SELECT value FROM meta WHERE key = ${param}), '[]')))`;
}

export const futureTabMetaKey = (airline: string) => `${airline}:${FUTURE_TAB_TAILS_META_KEY}`;

/**
 * Store this read's Future-tab tails and give each that has no fleet row an
 * uncounted one. Call only with a read that saw the tab whole and was not
 * refused. Returns the tails that got a row.
 */
export function admitFutureTabTails(
  db: Database,
  airline: string,
  tails: readonly string[],
  fleet: string
): string[] {
  setMeta(db, FUTURE_TAB_TAILS_META_KEY, JSON.stringify([...tails].sort()), airline);
  const hasRow = db.query("SELECT 1 FROM united_fleet WHERE tail_number = ?");
  const admitted: string[] = [];
  for (const tail of tails) {
    if (hasRow.get(tail)) continue;
    if (!upsertFleetAircraft(db, tail, null, "sheet_future", fleet, null, airline)) continue;
    admitted.push(tail);
    metrics.increment(COUNTERS.PLANES_DISCOVERED, {
      source: "sheet_future",
      airline: normalizeAirlineTag(airline),
    });
    info(`fleet: ${tail} joined from the sheet's Future tab; no listing names it yet`);
  }
  return admitted;
}
