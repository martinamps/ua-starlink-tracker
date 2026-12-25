/**
 * Our own listing of a United jet leaving a measured Starlink fit line before
 * the community sheet lists it.
 *
 * The sheet's hangar note says a jet is in at Melbourne or Wichita for its
 * Starlink fit ("MLB Mod SL 12/4/26 ERS 12/6"), and our own flight data shows
 * its ferry out of that same line (database/shop-exit.ts). In the month to
 * 18 Dec 2026, on Melbourne's MAX 9s and Wichita's MAX 8s, counting on both
 * would have counted 6 jets earlier than the sheet's listing did, by a median
 * 13 hours (8 to 25), none wrong so far. Wichita's 737-800s gave no earlier
 * find, and their one early count, N12221, never read Starlink; after that
 * miss the note was limited to the lines marked fitNote. The sheet clears the
 * note in the same edit that lists the jet, so the note gives no head start
 * alone; the ferry does.
 *
 * Every count starts from a listing (sql/equipped.ts), so the find is a
 * listing of our own, sheet_gid FIT_LINE_GID, as discovery writes its finds.
 * It counts through evidence 7 alone, tied to the exit by the note, never as
 * a listing of its own, and so, like any shop-exit count, for at most five
 * days from the ferry. It goes:
 *  - when the sheet lists the jet: the scrape makes the row the sheet's
 *    (updateDatabase), and the sheet's listing counts it from then;
 *  - when our checks settle Starlink on it: the settle makes it discovery's
 *    (updateVerifiedWifi), our own find, counted for good and kept as any
 *    discovery listing is, also if a later mix of reads leaves our checks
 *    undecided;
 *  - otherwise when its count ends: five days after the ferry; or at once
 *    when a read says it is not Starlink: the sheet's next read no longer
 *    carries the note (cleared, doubted or moved, with no Starlink listing),
 *    or our newest check of united.com since the ferry left names another
 *    provider (united-verdict.ts reconciles after each check); or when a
 *    lookup no longer lists the ferry before it was due.
 * The site often lags a fit by days (N17306 read Starlink 2.6 days after its
 * ferry), so the sheet's own shop-exit count stands over such a read. Ours
 * is the weaker claim and yields to it: if the jet was fitted, the sheet's
 * listing, a few hours on, counts it again under that rule. One
 * listing per exit: once taken away it is not written again for the same
 * ferry (likelyTakenBackSql), only for a later one.
 *
 * Nothing here reads united.com, and the listing moves no read of it: the
 * verifier leaves such a listing alone (starlink-verifier.ts).
 */

import type { Database } from "bun:sqlite";
import { unitedChecksStop } from "../airlines/united-checks";
import { error, info } from "../utils/logger";
import {
  FIT_LINE_GID,
  SHOP_EXIT_STANDS_SECS,
  fitLineToDiscoverySql,
  fitLineUnconfirmedSql,
  fitNoteTiesSql,
  likelyTakenBackSql,
  shopExitLineSql,
  shopExitSql,
} from "./sql/equipped";
import { unixNow } from "./sql/windows";

export interface FitLineReconcile {
  /** Tails a listing of our own was written for. */
  listed: string[];
  /** Tails whose listing of our own was taken away. */
  withdrawn: string[];
}

/**
 * Write our own fit-line listing where the note and the exit now tie a jet no
 * listing names, and take away each one whose count has ended. United only.
 * `tail` limits both to one jet (a lookup that just stored its legs). Never
 * throws: it runs beside a lookup or a sheet read that must not fail on it.
 */
export function reconcileFitLineListings(
  db: Database,
  now = unixNow(),
  tail?: string
): FitLineReconcile {
  try {
    return db.transaction(() => {
      adoptSettled(db, tail);
      return { withdrawn: withdrawEnded(db, now, tail), listed: listNewExits(db, now, tail) };
    })();
  } catch (err) {
    error(`Fit-line listings not reconciled${tail ? ` for ${tail}` : ""}`, err);
    return { listed: [], withdrawn: [] };
  }
}

/**
 * SQL over the united_fleet row aliased `uf`: our newest clean check of the
 * jet on united.com since its ferry left the line names another provider. A
 * read before the ferry left is of the jet before its fit, even one made
 * after we first saw the ferry booked. A page that missed the wifi section
 * names none, and one that reads "no Wi-Fi" names no other system (as
 * applyFirstRead reads it): neither says anything.
 */
const otherReadSinceExitSql = (uf: string) => `COALESCE((
          SELECT _fr.has_starlink = 0 FROM starlink_verification_log _fr
          WHERE _fr.tail_number = ${uf}.tail_number AND _fr.airline = ${uf}.airline
            AND _fr.source = 'united' AND _fr.tail_confirmed = 1 AND _fr.error IS NULL
            AND _fr.has_starlink IS NOT NULL
            AND COALESCE(TRIM(_fr.wifi_provider), '') NOT IN ('', 'None')
            AND _fr.checked_at >= MAX(${uf}.shop_exit_seen_at, ${uf}.shop_exit_at)
          ORDER BY _fr.checked_at DESC, _fr.id DESC LIMIT 1), 0)`;

/**
 * A listing of ours that reads Starlink but is still ours: a write other than
 * updateVerifiedWifi's settle (a hand patch) left it so. It becomes
 * discovery's here, as the settle makes it, so it is never taken away.
 */
function adoptSettled(db: Database, tail?: string): void {
  db.query(
    `UPDATE starlink_planes SET ${fitLineToDiscoverySql("verified_wifi")}
     WHERE airline = 'UA' AND sheet_gid = '${FIT_LINE_GID}' AND verified_wifi = 'Starlink'
       ${tail ? "AND TailNumber = ?" : ""}`
  ).run(...(tail ? [tail] : []));
}

function withdrawEnded(db: Database, now: number, tail?: string): string[] {
  const one = tail ? "AND sp.TailNumber = ?" : "";
  const ended = db
    .query(
      `SELECT sp.id, sp.TailNumber AS tail,
              CASE WHEN uf.shop_exit_withdrawn_at IS NOT NULL THEN 'its ferry is no longer listed'
                   WHEN uf.shop_exit_at + ${SHOP_EXIT_STANDS_SECS} <= ?1
                     THEN 'five days after its ferry, neither the sheet nor our checks confirm it'
                   WHEN ${otherReadSinceExitSql("uf")}
                     THEN 'our check of united.com read another provider on it since its ferry'
                   ELSE 'the sheet no longer carries its fit note at that line' END AS why
       FROM starlink_planes sp
       LEFT JOIN united_fleet uf ON uf.tail_number = sp.TailNumber AND uf.airline = sp.airline
       WHERE sp.airline = 'UA' AND ${fitLineUnconfirmedSql("sp")}
         AND (NOT ${shopExitSql("sp", "?1")} OR ${otherReadSinceExitSql("uf")}) ${one}`
    )
    .all(...(tail ? [now, tail] : [now])) as { id: number; tail: string; why: string }[];
  if (ended.length === 0) return [];
  const drop = db.query("DELETE FROM starlink_planes WHERE id = ?");
  // The listing went after we saw the ferry, so the likely list
  // (getLikelyShopExits) leaves the jet off, as it does a sheet's take-back.
  const unstamp = db.query(
    "UPDATE united_fleet SET fit_listed_at = NULL, listing_dropped_at = ? WHERE tail_number = ? AND airline = 'UA'"
  );
  for (const e of ended) {
    drop.run(e.id);
    unstamp.run(now, e.tail);
    info(`Fit-line listing withdrawn: ${e.tail}, ${e.why}`, { tail: e.tail });
  }
  return [...new Set(ended.map((e) => e.tail))];
}

function listNewExits(db: Database, now: number, tail?: string): string[] {
  const one = tail ? "AND uf.tail_number = ?" : "";
  // A ferry since our last check counts nothing (shopExitTiedSql).
  const stop = unitedChecksStop();
  const due = db
    .query(
      `SELECT uf.tail_number AS tail, uf.aircraft_type, uf.fleet, uf.operated_by,
              uf.shop_exit_station AS station, uf.shop_exit_to AS dest,
              uf.shop_exit_flight AS flight, uf.shop_exit_at AS at
       FROM united_fleet uf
       WHERE uf.airline = 'UA' ${one}
         AND uf.shop_exit_at IS NOT NULL AND uf.shop_exit_seen_at IS NOT NULL
         AND uf.shop_exit_withdrawn_at IS NULL
         AND uf.shop_exit_at + ${SHOP_EXIT_STANDS_SECS} > ?
         AND ${shopExitLineSql("uf")}
         AND ${fitNoteTiesSql("uf")}
         ${stop ? `AND uf.shop_exit_at < ${stop.lastAnsweredAt}` : ""}
         AND NOT EXISTS (SELECT 1 FROM starlink_planes sp WHERE sp.TailNumber = uf.tail_number)
         AND NOT ${likelyTakenBackSql("uf")}
         AND NOT ${otherReadSinceExitSql("uf")}`
    )
    .all(...(tail ? [tail, now] : [now])) as {
    tail: string;
    aircraft_type: string | null;
    fleet: string | null;
    operated_by: string | null;
    station: string;
    dest: string | null;
    flight: string | null;
    at: number;
  }[];
  if (due.length === 0) return [];
  const insert = db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber,
       OperatedBy, fleet, verified_wifi, verified_at, starlink_settled_at, airline)
     VALUES (?, 'StrLnk', '${FIT_LINE_GID}', '${FIT_LINE_GID}', ?, ?, ?, ?, NULL, NULL, NULL, 'UA')`
  );
  const stamp = db.query(
    "UPDATE united_fleet SET fit_listed_at = ? WHERE tail_number = ? AND airline = 'UA'"
  );
  const day = new Date(now * 1000).toISOString().slice(0, 10);
  for (const d of due) {
    insert.run(
      d.aircraft_type,
      day,
      d.tail,
      d.operated_by || "United Airlines",
      d.fleet === "express" ? "express" : "mainline"
    );
    stamp.run(now, d.tail);
    info(
      `Fit-line listing: ${d.tail} counted on the sheet's fit note at ${d.station} and its ferry ${d.flight ?? ""} ${d.station}-${d.dest ?? "?"} departing ${new Date(d.at * 1000).toISOString()}`,
      { tail: d.tail, station: d.station }
    );
  }
  return due.map((d) => d.tail);
}
