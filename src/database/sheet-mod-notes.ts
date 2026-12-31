/**
 * The mainline sheet's Starlink hangar notes, stored per tail, and the
 * sub-fleet install order as a check-order hint.
 *
 * Neither counts a tail. A note that holds keeps an unobserved listing out of
 * the count (sql/equipped.ts, evidence 4); install order only moves a tail up
 * the verifier's existing queue.
 */

import type { Database } from "bun:sqlite";
import type { SheetModNote } from "../types";
import { type ParsedModNote, modHoldsUntil, modNoteHolds, utcToday } from "../utils/sheet-mod-note";
import { type SheetOrderRow, subfleetOrderScores } from "../utils/subfleet-order";
import { lastingTailEquippedSql, modNoteStandsSql } from "./sql/equipped";
import { unixNow } from "./sql/windows";

export type TailModNote = ParsedModNote & { tail: string };

type StoredNote = {
  tail_number: string;
  station: string;
  started: string;
  due_back: string | null;
  unsure: number;
  holds_until: string;
  read_at: number;
};

/** Replace an airline's notes with this read's: a jet the sheet no longer
 * marks loses its note the same hour. Runs inside the roster replace.
 *
 * Except an induction note on a row that still lists Starlink. The sheet
 * clears or rewords that cell once the day has come (both induction notes of
 * 25 Nov 2026 were blank by 3 Dec, neither rewritten as a mod), while the
 * jet's visit runs on. So it stands until its own cap, a new note for the
 * tail, the listing's end, or a Starlink read of ours, whichever is first. */
export function replaceSheetModNotes(
  db: Database,
  airline: string,
  notes: TailModNote[],
  nowSec = unixNow(),
  /** Replace only these tails' notes and keep the rest: the read could not
   * see every tab, so a note it didn't meet may still stand. */
  onlyTails?: ReadonlySet<string>,
  /** Tails whose row in this read lists Starlink. Omitted, no stored
   * induction note outlives its cell. */
  listedStarlink?: ReadonlySet<string>,
  /** Tails with no row in this read whose listings stand: so do their notes. */
  standing: ReadonlySet<string> = new Set()
): void {
  const noted = new Set(notes.map((n) => n.tail));
  const today = utcToday(nowSec * 1000);
  // The cap is worked out afresh, so a note stored under an older rule gets this one's.
  const outlive = listedStarlink
    ? (
        db
          .query(
            `SELECT tail_number, station, started, due_back, unsure, read_at
             FROM sheet_mod_notes WHERE airline = ? AND induction = 1`
          )
          .all(airline) as Omit<StoredNote, "holds_until">[]
      )
        .filter((r) => !noted.has(r.tail_number) && listedStarlink.has(r.tail_number))
        .map((r) => ({ ...r, holds_until: modHoldsUntil({ ...r, induction: true }) }))
        .filter((r) => r.holds_until >= today)
    : [];
  if (onlyTails) {
    const drop = db.query("DELETE FROM sheet_mod_notes WHERE airline = ? AND tail_number = ?");
    for (const tail of new Set([...onlyTails, ...notes.map((n) => n.tail)]))
      drop.run(airline, tail);
  } else {
    db.query(
      `DELETE FROM sheet_mod_notes
       WHERE airline = ? AND tail_number NOT IN (SELECT value FROM json_each(?))`
    ).run(airline, JSON.stringify([...standing]));
  }
  const insert = db.query(
    `INSERT OR IGNORE INTO sheet_mod_notes
       (airline, tail_number, station, started, due_back, unsure, holds_until, read_at, induction)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const n of notes) {
    insert.run(
      airline,
      n.tail,
      n.station,
      n.started,
      n.due_back,
      n.unsure ? 1 : 0,
      modHoldsUntil(n),
      nowSec,
      n.induction ? 1 : 0
    );
  }
  for (const r of outlive) {
    insert.run(
      airline,
      r.tail_number,
      r.station,
      r.started,
      r.due_back,
      r.unsure,
      r.holds_until,
      r.read_at,
      1
    );
  }
}

/** Notes that still speak for their tail on `today` (UTC, YYYY-MM-DD):
 * not lapsed, and for an induction note, no Starlink read of ours since. */
export function getSheetModNotes(
  db: Database,
  airline: string,
  today = utcToday()
): SheetModNote[] {
  return (
    db
      .query(
        `SELECT airline, tail_number AS tail, station, started, due_back, unsure, induction,
                holds_until, read_at
         FROM sheet_mod_notes n WHERE airline = ?1 AND ${modNoteStandsSql("n", "?2")}
         ORDER BY tail_number`
      )
      .all(airline, today) as Array<
      Omit<SheetModNote, "unsure" | "induction"> & { unsure: number; induction: number }
    >
  ).map((r) => ({ ...r, unsure: r.unsure === 1, induction: r.induction === 1 }));
}

export function getSheetModNote(
  db: Database,
  airline: string,
  tail: string,
  today = utcToday()
): SheetModNote | null {
  return getSheetModNotes(db, airline, today).find((n) => n.tail === tail) ?? null;
}

/** Above every priority calculateDiscoveryPriority can return (max 1.0), so a
 * hinted tail leads its own status group and nothing else moves. */
const ORDER_PRIORITY_BASE = 1;

/**
 * Move sheet-listed tails we don't count up the verifier's queue when their
 * neighbours in the sub-fleet's numbering already have Starlink.
 *
 * It writes discovery_priority only. next_check_after is untouched, so no
 * tail becomes due sooner and the queue drains at the rate it always did; the
 * hint only decides which due tail goes first. Other writers reset the column
 * to its base value, so this runs after every sheet read.
 */
export function applySubfleetOrder(db: Database, airline: string, rows: SheetOrderRow[]): number {
  const counted = new Set(
    (
      db
        .query(
          `SELECT tail_number FROM united_fleet uf
           WHERE uf.airline = ? AND ${lastingTailEquippedSql("uf.tail_number", "uf.airline")}`
        )
        .all(airline) as Array<{ tail_number: string }>
    ).map((r) => r.tail_number)
  );
  // A jet in the hangar can't be read on a flight: the note outranks order.
  const inHangar = new Set(
    getSheetModNotes(db, airline)
      .filter((n) => modNoteHolds(n))
      .map((n) => n.tail)
  );
  const scores = subfleetOrderScores(rows, counted, inHangar);
  db.transaction(() => {
    db.query(
      "UPDATE united_fleet SET discovery_priority = ? WHERE airline = ? AND discovery_priority > ?"
    ).run(ORDER_PRIORITY_BASE, airline, ORDER_PRIORITY_BASE);
    const raise = db.query(
      "UPDATE united_fleet SET discovery_priority = ? WHERE tail_number = ? AND airline = ?"
    );
    for (const [tail, score] of scores) raise.run(ORDER_PRIORITY_BASE + score, tail, airline);
  })();
  return scores.size;
}
