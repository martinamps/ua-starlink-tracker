/**
 * When each flight page's answer to a traveller last changed, for its
 * sitemap <lastmod>.
 *
 * No other table records this: flight_assignment_log gains a row for every
 * departure and tail, so its newest first_seen moves for nearly every flight
 * every day whether or not the page now says anything different, and a date
 * that always says "today" is one a crawler learns to ignore. A watcher
 * (createApp's recordFlightAnswers) builds each page's answer key with the
 * page's own reads and stores it here. The key also names the leg shown, so
 * changed_at follows dated_answer instead: the answer as the page's date
 * reads it (answer-key.ts datedAnswer), which a leg rotation doesn't move.
 *
 * A flight seen for the first time has no known change: changed_at stays
 * NULL, and the sitemap falls back to an older true date or none, never the
 * time we happened to look.
 *
 * thin_since is when the page's answer last began to draw on nothing of the
 * flight's own (check-flight/evidence.ts), NULL while it draws on something.
 * The band line rests on the assignment log's 7 days of typed departures, so
 * a flight near it crosses back and forth as planes rotate: only a page that
 * stood on it a whole window (THIN_PAGE_WAIT_DAYS) leaves search, and NULL,
 * a row from before the column or a flight first seen, keeps it listed.
 */
import type { Database } from "bun:sqlite";
import type { AirlineCode } from "../airlines/registry";

export const FLIGHT_ANSWERS_DDL = `
  CREATE TABLE IF NOT EXISTS flight_page_answers (
    airline TEXT NOT NULL,
    flight_number TEXT NOT NULL,
    answer TEXT NOT NULL,
    dated_answer TEXT,
    changed_at INTEGER,
    seen_at INTEGER NOT NULL,
    thin_since INTEGER,
    PRIMARY KEY (airline, flight_number)
  );
`;

/** One assignment-log window: a page dropped after it had fewer than two
 * typed departures for a whole one, so it changes state at most once a week. */
export const THIN_PAGE_WAIT_DAYS = 7;

/** The rule before datedAnswer: the bare key is the dated answer, so any
 * key change, a leg rotation included, moves the date. */
const bareKey: DateOf = (prev, key) => ({ state: key, moved: prev !== null && prev !== key });

type DateOf = (prev: string | null, key: string) => { state: string; moved: boolean };

/**
 * Stores each flight's current answer key; returns how many keys differed
 * from the stored one (a first sighting is not a change), how many of those
 * moved the page's date by `dateOf` (datedAnswer), and the flights whose
 * answer itself turned by `turnOf` (answerTurn: null for no turn, lower for
 * more telling), most telling first: what IndexNow may be told. One
 * transaction, so a run cut short leaves either all of a batch or none of it.
 */
export function recordFlightAnswers(
  db: Database,
  airline: AirlineCode,
  answers: Array<{ flight_number: string; answer: string; thin?: boolean }>,
  nowSec: number,
  turnOf: (before: string, after: string) => number | null = () => null,
  dateOf: DateOf = bareKey
): { seen: number; changed: number; dated: number; turned: string[] } {
  const stored = new Map(
    (
      db
        .query(
          "SELECT flight_number, answer, dated_answer FROM flight_page_answers WHERE airline = ?"
        )
        .all(airline) as Array<{
        flight_number: string;
        answer: string;
        dated_answer: string | null;
      }>
    ).map((r) => [r.flight_number, r])
  );
  const insert = db.query(
    `INSERT INTO flight_page_answers
       (airline, flight_number, answer, dated_answer, changed_at, seen_at, thin_since)
     VALUES (?, ?, ?, ?, NULL, ?, ?)`
  );
  const update = db.query(
    `UPDATE flight_page_answers SET answer = ?, dated_answer = ?,
       changed_at = CASE WHEN ? THEN ? ELSE changed_at END, seen_at = ?,
       thin_since = CASE WHEN ? THEN COALESCE(thin_since, ?) END
     WHERE airline = ? AND flight_number = ?`
  );
  let n = 0;
  let dated = 0;
  const turns: Array<{ flight_number: string; turn: number }> = [];
  db.transaction(() => {
    for (const { flight_number, answer, thin = false } of answers) {
      const row = stored.get(flight_number);
      const t = thin ? 1 : 0;
      if (row === undefined) {
        const { state } = dateOf(null, answer);
        insert.run(airline, flight_number, answer, state, nowSec, thin ? nowSec : null);
        continue;
      }
      // A row from before dated_answer starts from its current answer: no move.
      const { state, moved } = dateOf(row.dated_answer, answer);
      const m = moved ? 1 : 0;
      update.run(answer, state, m, nowSec, nowSec, t, nowSec, airline, flight_number);
      dated += m;
      if (row.answer !== answer) {
        n++;
        const turn = turnOf(row.answer, answer);
        if (turn !== null) turns.push({ flight_number, turn });
      }
    }
  })();
  // Within a rank, an order that changes every hour: a fixed one (by flight
  // number) would put the same flights first under every capped send.
  const hour = Math.floor(nowSec / 3600);
  const spin = (fn: string) => {
    let h = 2166136261 ^ hour;
    for (let i = 0; i < fn.length; i++) h = Math.imul(h ^ fn.charCodeAt(i), 16777619);
    return h >>> 0;
  };
  turns.sort((a, b) => a.turn - b.turn || spin(a.flight_number) - spin(b.flight_number));
  return { seen: answers.length, changed: n, dated, turned: turns.map((t) => t.flight_number) };
}

/** Last recorded answer change per flight number (unix sec); flights with
 * none recorded are absent. */
export function flightAnswerChanges(db: Database, airline: AirlineCode): Map<string, number> {
  const rows = db
    .query(
      `SELECT flight_number, changed_at FROM flight_page_answers
       WHERE airline = ? AND changed_at IS NOT NULL`
    )
    .all(airline) as Array<{ flight_number: string; changed_at: number }>;
  return new Map(rows.map((r) => [r.flight_number, r.changed_at]));
}

/** Flight numbers whose page has drawn on nothing of its own for
 * THIN_PAGE_WAIT_DAYS running: left out of the sitemap, and noindex while the
 * live answer still draws on nothing. */
export function thinFlightPages(db: Database, airline: AirlineCode, nowSec: number): Set<string> {
  const rows = db
    .query(
      `SELECT flight_number FROM flight_page_answers
       WHERE airline = ? AND thin_since IS NOT NULL AND thin_since <= ?`
    )
    .all(airline, nowSec - THIN_PAGE_WAIT_DAYS * 86400) as Array<{ flight_number: string }>;
  return new Set(rows.map((r) => r.flight_number));
}

/** thinFlightPages for one flight. */
export function isThinFlightPage(
  db: Database,
  airline: AirlineCode,
  flightNumber: string,
  nowSec: number
): boolean {
  return !!db
    .query(
      `SELECT 1 FROM flight_page_answers
       WHERE airline = ? AND flight_number = ? AND thin_since IS NOT NULL AND thin_since <= ?`
    )
    .get(airline, flightNumber, nowSec - THIN_PAGE_WAIT_DAYS * 86400);
}
