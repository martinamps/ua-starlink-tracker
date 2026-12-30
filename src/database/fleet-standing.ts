/**
 * Which planes fly for the airline, beyond what its fleet list says.
 *
 * FR24's United list alone was wrong both ways on 30 Dec 2026. It still named
 * three of Republic's E170s, two CRJ-700s not yet rebuilt, a new E175 that was
 * never seen on a United flight and a parked A319. And it left out 26 of
 * SkyWest's older jets that fly United flights every day, because it files
 * them under SkyWest.
 *
 * So the roster (roster.ts) counts a plane on two signs of three:
 *  - FR24's list names it (last_seen_at),
 *  - the community sheet has it on a working tab (sheet_tab_at),
 *  - we saw it fly for the airline (flown_at): a departure our lookups logged
 *    on one of the airline's own numbers, or a united.com page that named it.
 * This job writes the last two, after each accepted hourly sheet read. It asks
 * nobody anything: all three come from what the site already reads.
 *
 * A source that goes quiet must not shrink the total. Each stamp is therefore
 * compared with the newest of its own kind, never with the clock, and a sheet
 * read moves the sheet's newest stamp only when it can show that a plane is
 * gone: every tab was read, and no more than SHEET_ABSENT_LIMIT of the planes
 * FR24 lists are missing from it. Any other read can add a plane but not take
 * one away.
 */

import type { Database } from "bun:sqlite";
import { normalizeAircraftType } from "../observability/metrics";
import { info, warn } from "../utils/logger";
import type { SheetRollRow } from "../utils/utils";
import { TAIL_CHECK_WHERE, refreshFleetMeta } from "./database";
import { expressCarrierLabel } from "./operator-evidence";
import { FLOWN_STANDS_SEC, listMinusRoll, programmeRoster } from "./roster";
import { ownNumberSql } from "./sql/sightings";
import { DAY_SEC, unixNow } from "./sql/windows";

/**
 * More of FR24's planes than this missing from one read is the sheet's trouble,
 * not that many departures: a tab moved, emptied or cut short. Nine were
 * missing on 30 Dec 2026; the smallest big tab holds 21.
 */
export const SHEET_ABSENT_LIMIT = 20;

/** Flights land in the log for days after they leave, so each run looks this
 * far behind the newest one it has. */
const FLOWN_OVERLAP_SEC = 7 * DAY_SEC;

export interface StandingMoves {
  joined: string[];
  left: string[];
}

export function recordFleetStanding(
  db: Database,
  airline: string,
  roll: readonly SheetRollRow[],
  opts: { whole: boolean },
  now = unixNow()
): StandingMoves {
  if (roll.length === 0) return { joined: [], left: [] };
  return db
    .transaction(() => {
      const before = new Set(programmeRoster(db, airline).map((t) => t.tail_number));
      stampSheetRoll(db, airline, roll, opts.whole, now);
      stampFlown(db, airline, now);
      const after = programmeRoster(db, airline);
      const inAfter = new Set(after.map((t) => t.tail_number));
      const joined = after.filter((t) => !before.has(t.tail_number));
      const left = [...before].filter((t) => !inAfter.has(t));
      for (const t of joined) {
        info(
          `fleet total: ${t.tail_number} (${t.aircraft_type}) counts from now: the sheet lists it and we saw it fly for ${airline}`
        );
      }
      if (left.length > 0) {
        info(
          `fleet total: ${left.join(", ")} no longer counted: neither the sheet nor a flight we saw backs FR24's list`
        );
      }
      if (joined.length + left.length > 0) {
        info(
          `fleet total: ${airline} now ${after.length}, ${joined.length} joined, ${left.length} left`
        );
        // The headline is cached (roster.ts), and pages must not wait an hour.
        refreshFleetMeta(db, airline);
      }
      return { joined: joined.map((t) => t.tail_number), left };
    })
    .immediate();
}

function newestStamp(
  db: Database,
  airline: string,
  column: "sheet_tab_at" | "flown_at"
): number | null {
  return (
    db.query(`SELECT MAX(${column}) AS at FROM united_fleet WHERE airline = ?`).get(airline) as {
      at: number | null;
    }
  ).at;
}

/** Stamp every plane the sheet's working tabs name, and fill in the type and
 * operator of a row that has none. */
function stampSheetRoll(
  db: Database,
  airline: string,
  roll: readonly SheetRollRow[],
  whole: boolean,
  now: number
): void {
  const named = new Set(roll.map((r) => r.tail));
  const absent = listMinusRoll(db, airline, named);
  if (whole && absent.length > SHEET_ABSENT_LIMIT) {
    warn(
      `fleet total: ${absent.length} planes on FR24's list are missing from the sheet, more than ${SHEET_ABSENT_LIMIT}; this read takes no plane out`,
      { tails: absent.slice(0, 40) }
    );
  }
  const stamp =
    whole && absent.length <= SHEET_ABSENT_LIMIT ? now : newestStamp(db, airline, "sheet_tab_at");
  if (stamp === null) return;
  const update = db.query(
    `UPDATE united_fleet
     SET sheet_tab_at = ?1,
         aircraft_type = COALESCE(NULLIF(aircraft_type, ''), ?2),
         operated_by = COALESCE(NULLIF(operated_by, ''), ?3)
     WHERE tail_number = ?4 AND airline = ?5`
  );
  for (const r of roll) {
    const known = !["other", "unknown"].includes(normalizeAircraftType(r.aircraft));
    update.run(
      stamp,
      known ? r.aircraft : null,
      expressCarrierLabel(r.operatedBy),
      r.tail,
      airline
    );
  }
}

/** Bring flown_at up to the newest departure or united.com page of each tail. */
function stampFlown(db: Database, airline: string, now: number): void {
  const newest = newestStamp(db, airline, "flown_at");
  const since = Math.max(now - FLOWN_STANDS_SEC, (newest ?? 0) - FLOWN_OVERLAP_SEC);
  const sinceDate = new Date((since - DAY_SEC) * 1000).toISOString().slice(0, 10);
  const departed = (table: string) =>
    `SELECT l.tail_number AS tail, l.departure_time AS at FROM ${table} l
     WHERE l.airline = ?1 AND l.dep_date >= ?4 AND l.departure_time BETWEEN ?2 AND ?3
       AND l.withdrawn_at IS NULL AND ${ownNumberSql("l", airline)}`;
  db.query(
    `UPDATE united_fleet SET flown_at = s.at
     FROM (SELECT tail, MAX(at) AS at FROM (
             ${departed("flight_assignment_log")} UNION ALL ${departed("flown_assignments")}
             UNION ALL
             SELECT v.tail_number, v.checked_at FROM starlink_verification_log v
             WHERE v.airline = ?1 AND v.checked_at BETWEEN ?2 AND ?3 AND ${TAIL_CHECK_WHERE})
           GROUP BY tail) s
     WHERE united_fleet.tail_number = s.tail AND united_fleet.airline = ?1
       AND s.at > COALESCE(united_fleet.flown_at, 0)`
  ).run(airline, since, now, sinceDate);
}
