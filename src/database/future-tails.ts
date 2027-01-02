/**
 * The community sheet's Future tab names a jet United is about to fly (a
 * CRJ-700 being rebuilt as a CRJ-550, an E175 on order) days or weeks before
 * any other tab lists it: N758EV, N690SK and N759EV sat there from 30 Nov
 * 2026 with no Starlink cell, and each got a fleet row only when the CRJ-550
 * tab listed it, after a rival had counted it.
 *
 * So each tail the Future tab alone names gets a fleet row the way a
 * sighting does (sighted-tails.ts): sighting_only = 1, which keeps it out of
 * every count and public answer (roster.ts) until FR24's list or a Starlink
 * listing names it, the sheet has it on a working tab and it has flown for
 * United, or it is equipped. Its own source, "sheet_future", says
 * why it is there. A tail that already has a row of any airline is left as
 * it is, so a stale Future row of a delivered jet changes nothing, and the
 * jet's later listing writes the same row (syncSpreadsheetToFleet clears the
 * flag).
 *
 * The row is never itself a reason to read united.com. Discovery's queue
 * leaves it out (heldUnsightedSql) until a listing names the tail or our
 * lookups see it on a United number, the sighting that would have made a row
 * without the tab; from then on it is read as that listed or sighted row
 * would be. Whether our reads of united.com may grow is the owner's call, and
 * until it is made the tab adds none.
 *
 * Each read that finds tails on the tab stores them with the read's time.
 * While a read inside the sighting window named a tail,
 * retireStaleSightedTails leaves its row alone, however long it waits unflown
 * in a hangar. A read that finds the tab empty (a header-only export reads
 * the same as an emptied tab) or no tab at all stores nothing, so the last
 * list ages out with the window and the rows then go like sighted ones, when
 * nothing else holds them up.
 */

import type { Database } from "bun:sqlite";
import { COUNTERS, metrics, normalizeAirlineTag } from "../observability/metrics";
import { info } from "../utils/logger";
import { setMeta, upsertFleetAircraft } from "./database";
import { unixNow } from "./sql/windows";

/** meta key (airline-namespaced by setMeta): JSON {read_at, tails}, the
 * tails the Future tab named at the last read that found any, and its time. */
const FUTURE_TAB_TAILS_META_KEY = "sheet_future_tails";

/** SQL: true while the Future tab named the tail at a read made at or after
 * `sinceParam`. The caller binds futureTabMetaKey(airline) to `keyParam`. */
export function onFutureTabSql(tailExpr: string, keyParam: string, sinceParam: string): string {
  return `${tailExpr} IN (SELECT value FROM json_each(COALESCE(
      (SELECT json_extract(value, '$.tails') FROM meta
       WHERE key = ${keyParam} AND json_valid(value)
         AND json_extract(value, '$.read_at') >= ${sinceParam}), '[]')))`;
}

export const futureTabMetaKey = (airline: string) => `${airline}:${FUTURE_TAB_TAILS_META_KEY}`;

/**
 * Store this read's Future-tab tails, when it found any, and give each that
 * has no fleet row an uncounted one. Call only with a read that saw the tab
 * whole and was not refused. Returns the tails that got a row.
 */
export function admitFutureTabTails(
  db: Database,
  airline: string,
  tails: readonly string[],
  fleet: string,
  now = unixNow()
): string[] {
  if (tails.length > 0) {
    const stored = { read_at: now, tails: [...tails].sort() };
    setMeta(db, FUTURE_TAB_TAILS_META_KEY, JSON.stringify(stored), airline);
  }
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
