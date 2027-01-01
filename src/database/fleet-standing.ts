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
 *  - we saw it fly for the airline: a departure our lookups logged on one of
 *    the airline's own numbers (flown_at), or a united.com page that named it
 *    on a flight (page_at). For a plane outside the programme that nothing has
 *    listed, the government's flight file will do (stampOutsideFlights).
 * This job writes the last two signs, after each accepted hourly sheet read. It
 * asks nobody anything: all of it comes from what the site already reads.
 *
 * A source that goes quiet must not shrink the total, nor when it comes back.
 * Each stamp is therefore compared with the newest of its own kind, never with
 * the clock, and a quiet spell is taken out of the count (skipQuietSpell). A
 * sheet read moves the sheet's newest stamp only when it can show that a plane
 * is gone: every tab was read, and no more than SHEET_ABSENT_LIMIT of the planes
 * FR24 lists are missing from it. Any other read can add a plane but not take
 * one away.
 */

import type { Database } from "bun:sqlite";
import {
  COUNTERS,
  GAUGES,
  metrics,
  normalizeAircraftType,
  normalizeAirlineTag,
  normalizeInTotal,
} from "../observability/metrics";
import { info, error as logError, warn } from "../utils/logger";
import type { SheetRollRow } from "../utils/utils";
import { stampOutsideFlights } from "./bts-tails";
import { TAIL_CHECK_WHERE, refreshFleetMeta } from "./database";
import { expressCarrierLabel } from "./operator-evidence";
import {
  FLOWN_STANDS_SEC,
  type RosterTail,
  inProgramme,
  listMinusRoll,
  programmeRoster,
} from "./roster";
import { ownNumberSql } from "./sql/sightings";
import { DAY_SEC, unixNow } from "./sql/windows";

/**
 * More of FR24's planes than this missing from one read is the sheet's trouble,
 * not that many departures: a tab moved, emptied or cut short. Ten were
 * missing on 30 Dec 2026; the smallest big tab holds 21.
 */
export const SHEET_ABSENT_LIMIT = 20;

/**
 * More planes than this leaving at once, in the total or beside it, is more
 * likely a source's trouble than an airline's. The most so far is the 7 and 4
 * of 1 Jan 2027, the first day of this rule.
 */
export const MANY_LEAVE_LIMIT = 10;

/** This long without a read that can take a plane out, and retired planes
 * start to pile up in the total. */
const BLOCKED_ALARM_SEC = DAY_SEC;

/** Flights land in the log for days after they leave, so each run looks this
 * far behind the newest one it has. */
const FLOWN_OVERLAP_SEC = 7 * DAY_SEC;

/** The sheet is read hourly, a United plane departs every few minutes, and
 * united.com is read daily, so a longer gap than this is a source's silence. */
const QUIET_SPELL_SEC = 2 * DAY_SEC;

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

/**
 * Name every plane that left between two readings of the roster, those outside
 * the total too, and say it loudly when many go at once. The two jobs that can
 * take a batch out call it once their writes are stored: the sheet read
 * (sheet-scrape.ts) and the fleet sync (fleet-sync.ts).
 */
export function reportLeavers(
  airline: string,
  before: readonly RosterTail[],
  after: readonly RosterTail[]
): void {
  const still = new Map(after.map((t) => [t.tail_number, inProgramme(t)]));
  const left = { total: [] as string[], beside: [] as string[] };
  for (const t of before) {
    if (!inProgramme(t)) {
      if (!still.has(t.tail_number)) left.beside.push(t.tail_number);
    } else if (!still.get(t.tail_number)) left.total.push(t.tail_number);
  }
  for (const part of ["total", "beside"] as const) {
    const tails = left[part];
    if (tails.length === 0) continue;
    metrics.increment(
      COUNTERS.FLEET_LEFT,
      { airline: normalizeAirlineTag(airline), in_total: normalizeInTotal(part === "total") },
      tails.length
    );
    const what =
      part === "total"
        ? `no longer counted as ${airline}'s`
        : `no longer listed as ${airline}'s (never in the total)`;
    if (tails.length > MANY_LEAVE_LIMIT) {
      logError(
        `fleet total: ${tails.length} planes at once, more than ${MANY_LEAVE_LIMIT}, ${what}: ${tails.join(", ")}. Unless they did stop flying for it, a source dropped them by mistake`
      );
    } else {
      info(`fleet total: ${tails.join(", ")} ${what}`);
    }
  }
}

/**
 * How long no sheet read has been able to take a plane out. The roll's newest
 * stamp is the last read that could (stampSheetRoll), so this covers every
 * reason at once: too many planes missing, a tab held, a read refused. The last
 * two also have alarms of their own, after six hours (source-health.ts).
 */
export function reportLeaversBlocked(db: Database, airline: string, now = unixNow()): void {
  const newest = newestStamp(db, airline, "sheet_tab_at");
  if (newest === null) return;
  const hours = (now - newest) / 3600;
  metrics.gauge(GAUGES.FLEET_LEAVERS_BLOCKED_HOURS, hours, {
    airline: normalizeAirlineTag(airline),
  });
  if (now - newest < BLOCKED_ALARM_SEC) return;
  logError(
    `fleet total: no sheet read has been able to take a plane out of ${airline}'s total for ${Math.floor(hours)} hours, so planes that stopped flying for it still count. This read's lines above say why`
  );
}

type Stamp = "sheet_tab_at" | "flown_at" | "page_at";

function newestStamp(db: Database, airline: string, column: Stamp): number | null {
  return (
    db.query(`SELECT MAX(${column}) AS at FROM united_fleet WHERE airline = ?`).get(airline) as {
      at: number | null;
    }
  ).at;
}

/**
 * Move every stamp made up to `from`, the newest before this run, across the
 * quiet spell that this run ended. Without this, the first flight we see after
 * two silent months would age every plane at once, and each would leave until
 * it is seen again.
 */
function skipQuietSpell(
  db: Database,
  airline: string,
  column: Stamp,
  from: number | null,
  to = newestStamp(db, airline, column)
): void {
  if (from === null || to === null || to - from <= QUIET_SPELL_SEC) return;
  db.query(
    `UPDATE united_fleet SET ${column} = ${column} + ?1 WHERE airline = ?2 AND ${column} <= ?3`
  ).run(to - from, airline, from);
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
  const newest = newestStamp(db, airline, "sheet_tab_at");
  const stamp = whole && absent.length <= SHEET_ABSENT_LIMIT ? now : newest;
  if (stamp === null) return;
  skipQuietSpell(db, airline, "sheet_tab_at", newest, stamp);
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

/**
 * Bring flown_at and page_at up to each tail's newest departure and newest
 * united.com page. Two stamps, not one: with the pages refused and the
 * departures still coming, a plane that only the pages had named would age.
 */
function stampFlown(db: Database, airline: string, now: number): void {
  const since = (newest: number | null) =>
    Math.max(now - FLOWN_STANDS_SEC, (newest ?? 0) - FLOWN_OVERLAP_SEC);
  const stamp = (column: "flown_at" | "page_at", seen: string) =>
    `UPDATE united_fleet SET ${column} = s.at
     FROM (SELECT tail, MAX(at) AS at FROM (${seen}) GROUP BY tail) s
     WHERE united_fleet.tail_number = s.tail AND united_fleet.airline = ?1
       AND s.at > COALESCE(united_fleet.${column}, 0)`;

  const departed = (table: string) =>
    `SELECT l.tail_number AS tail, l.departure_time AS at FROM ${table} l
     WHERE l.airline = ?1 AND l.dep_date >= ?4 AND l.departure_time BETWEEN ?2 AND ?3
       AND l.withdrawn_at IS NULL AND ${ownNumberSql("l", airline)}`;
  const lastFlown = newestStamp(db, airline, "flown_at");
  const flownSince = since(lastFlown);
  const sinceDate = new Date((flownSince - DAY_SEC) * 1000).toISOString().slice(0, 10);
  db.query(
    stamp(
      "flown_at",
      `${departed("flight_assignment_log")} UNION ALL ${departed("flown_assignments")}`
    )
  ).run(airline, flownSince, now, sinceDate);
  skipQuietSpell(db, airline, "flown_at", lastFlown);

  const lastPage = newestStamp(db, airline, "page_at");
  db.query(
    stamp(
      "page_at",
      `SELECT v.tail_number AS tail, v.checked_at AS at FROM starlink_verification_log v
       WHERE v.airline = ?1 AND v.checked_at BETWEEN ?2 AND ?3 AND ${TAIL_CHECK_WHERE}`
    )
  ).run(airline, since(lastPage), now);
  skipQuietSpell(db, airline, "page_at", lastPage);
  stampOutsideFlights(db, airline, now);
}
