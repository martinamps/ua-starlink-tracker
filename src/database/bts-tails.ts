/**
 * The government's monthly flight file (scripts/bts-sync.ts) names the plane
 * of every United flight inside the US, the partners' too. FR24's United list
 * and the sheet lack some of the partners' older planes: in October 2026
 * twelve flew United numbers with no fleet row, eleven of them SkyWest's
 * without Starlink. The odds count the flights of planes with a row, so those
 * numbers' odds rested on the Starlink planes beside them.
 *
 * So each partner's tail that the newest stored month names, and no row holds,
 * gets one the way a sighting makes it (sighted-tails.ts): sighting_only = 1,
 * which keeps it out of every count until the sheet has the tail on a working
 * tab and we have seen it fly for United (roster.ts), or it is equipped. Like a Future-tab row it is no reason to read
 * united.com (heldUnsightedSql).
 *
 * Left out: United's own planes, which FR24 lists while they fly, so one it
 * lacks has been retired since the month.
 *
 * CommutAir's ERJ-145s get a row too. They are outside the programme, so no
 * count holds them, but their pages and /fleet/erj-145 do. They were left out
 * until Jan 2027, and N31131, which flew 141 United flights in October 2026
 * and which FR24's list lacks, had no row and a page that said "not found".
 * For them alone, and only while nothing has listed the tail, the file is also
 * the flight that puts it on the roster once the sheet has it
 * (stampOutsideFlights).
 *
 * The month is read from the table the import fills, not from the import's own
 * run, so a month stored before this job existed counts too. The file runs two
 * to three months late: past BTS_NAMED_MONTHS its newest month neither makes a
 * row nor keeps one.
 */

import type { Database } from "bun:sqlite";
import { AIRLINES, isOutsideProgramme } from "../airlines/registry";
import {
  COUNTERS,
  metrics,
  normalizeAircraftType,
  normalizeAirlineTag,
} from "../observability/metrics";
import { info } from "../utils/logger";
import { upsertFleetAircraft } from "./database";
import { unixNow } from "./sql/windows";

/** The import's own look-back (bts-sync.ts, CATCHUP_MONTHS): no older month is news. */
const BTS_NAMED_MONTHS = 4;

/** The partners whose planes the stored month can name for `airline`. The
 * import keeps the flights sold as United's alone, so no other airline has any. */
function btsPartners(airline: string): string[] {
  if (airline !== "UA") return [];
  return (AIRLINES[airline]?.operators ?? []).map((o) => o.iata).filter((code) => code !== airline);
}

/** The partners that fly nothing but types outside the programme: CommutAir. */
function outsidePartners(airline: string): string[] {
  const outside = (AIRLINES[airline]?.programExclusions?.operators ?? []).map((o) => o.iata);
  return btsPartners(airline).filter((code) => outside.includes(code));
}

/** The oldest month (YYYY-MM) that still says which planes fly for United. */
export function btsNamedSince(now: number): string {
  const d = new Date(now * 1000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - BTS_NAMED_MONTHS, 1))
    .toISOString()
    .slice(0, 7);
}

/** SQL: true while the newest stored month names `tailExpr` on a flight that a
 * partner flew for `airline`. The caller binds btsNamedSince(now) to `sinceParam`. */
export function namedByBtsSql(
  tailExpr: string,
  airline: string,
  sinceParam: string,
  partners = btsPartners(airline)
): string {
  return `${tailExpr} IN (SELECT b.tail_number FROM bts_monthly_tails b
      WHERE b.month = (SELECT MAX(month) FROM bts_monthly_tails) AND b.month >= ${sinceParam}
        AND b.op_carrier IN (${partners.map((code) => `'${code}'`).join(", ")}))`;
}

/** Give each partner's tail that only the government's file names an uncounted
 * fleet row; returns the tails that got one. */
export function admitBtsTails(db: Database, airline: string, now = unixNow()): string[] {
  const rows = db
    .query(
      `SELECT DISTINCT t.tail_number, t.month FROM bts_monthly_tails t
       WHERE t.month = (SELECT MAX(month) FROM bts_monthly_tails)
         AND ${namedByBtsSql("t.tail_number", airline, "?1")}
         AND NOT EXISTS (SELECT 1 FROM united_fleet uf WHERE uf.tail_number = t.tail_number)
       ORDER BY t.tail_number`
    )
    .all(btsNamedSince(now)) as { tail_number: string; month: string }[];
  const admitted: string[] = [];
  for (const { tail_number, month } of rows) {
    if (!upsertFleetAircraft(db, tail_number, null, "bts", "express", null, airline)) continue;
    admitted.push(tail_number);
    metrics.increment(COUNTERS.PLANES_DISCOVERED, {
      source: "bts",
      airline: normalizeAirlineTag(airline),
    });
    info(
      `fleet: ${tail_number} joined from the government's flights of ${month}; no list names it`
    );
  }
  return admitted;
}

/**
 * Give a plane of such a partner that no lookup and no united.com page has
 * named the newest month's end as its flight, which the roster asks for. Only
 * where no total rests on it and nothing has listed it:
 *  - its type is outside the programme. One inside it moves the total,
 *    whoever flew it that month, so it waits for a sighting of ours.
 *  - neither the fleet list nor a Starlink listing has ever named it
 *    (sighting_only), so a retired plane that left the roster doesn't come
 *    back on an old month.
 * Written to the row, so a file that stops coming takes no plane out.
 */
export function stampOutsideFlights(db: Database, airline: string, now: number): void {
  const rows = db
    .query(
      `SELECT tail_number, aircraft_type FROM united_fleet
       WHERE airline = ?1 AND sighting_only = 1 AND flown_at IS NULL AND page_at IS NULL
         AND ${namedByBtsSql("tail_number", airline, "?2", outsidePartners(airline))}`
    )
    .all(airline, btsNamedSince(now)) as { tail_number: string; aircraft_type: string | null }[];
  const stamp = db.query(
    `UPDATE united_fleet
     SET flown_at = (SELECT CAST(strftime('%s', MAX(month) || '-01', '+1 month') AS INTEGER) - 1
                     FROM bts_monthly_tails)
     WHERE tail_number = ? AND airline = ?`
  );
  for (const r of rows) {
    if (!isOutsideProgramme(airline, normalizeAircraftType(r.aircraft_type))) continue;
    stamp.run(r.tail_number, airline);
  }
}
