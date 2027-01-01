/**
 * The yes that stood a day before each departure, one row per flight, so it
 * can be set against the plane that then flew (src/scripts/answer-record.ts
 * writes, counts and prunes). Only yes answers are kept. Nothing public reads
 * the table.
 *
 * A flight is its marketed number (UA5212, however the schedule spells it),
 * the airport it leaves and the local date there: a number that flies three
 * legs in a day is three rows, and one departure is never two.
 */

import type { Database } from "bun:sqlite";
import { slotFlightKey } from "../airlines/flight-number";
import { getListedSightingsBetween } from "./assignment-log";
import { DAY_SEC } from "./sql/windows";

export const DAY_AHEAD_ANSWERS_DDL = `
  CREATE TABLE IF NOT EXISTS day_ahead_answers (
    airline TEXT NOT NULL,
    flight_date TEXT NOT NULL,
    flight_number TEXT NOT NULL,
    origin TEXT NOT NULL,
    destination TEXT NOT NULL,
    departure_time INTEGER NOT NULL,
    tail_number TEXT NOT NULL,
    asked_at INTEGER NOT NULL,
    outcome TEXT,
    flown_tail TEXT,
    PRIMARY KEY (airline, flight_date, flight_number, origin)
  ) WITHOUT ROWID;
`;

/** As long as adsb_flight_draws keeps the planes the answers are read against. */
export const DAY_AHEAD_ANSWER_RETENTION_DAYS = 90;

/**
 * What became of a yes, one word a flight. `right` and `wrong`: the plane that
 * flew was seen on the ground at either end. `unplaced_right` and
 * `unplaced_wrong`: it flew under the number at that hour, but was seen at
 * neither; counted as right and wrong too, and kept apart because it may have
 * flown another leg. The rest are "not checked", by why:
 *  - unheard: no plane was heard on the flight;
 *  - unclear: planes that disagree, or one listed only after it left;
 *  - late: we asked too close to departure to call it a day ahead.
 */
export const ANSWER_OUTCOMES = [
  "right",
  "wrong",
  "unplaced_right",
  "unplaced_wrong",
  "unheard",
  "unclear",
  "late",
] as const;
export type AnswerOutcome = (typeof ANSWER_OUTCOMES)[number];

export interface DayAheadAnswer {
  flight_number: string;
  /** YYYY-MM-DD, local at `origin`. */
  flight_date: string;
  origin: string;
  destination: string;
  departure_time: number;
  /** The plane the answer named. */
  tail_number: string;
  asked_at: number;
}

export interface FlightToAsk {
  flight_number: string;
  departure_airport: string;
  arrival_airport: string;
  departure_time: number;
}

/**
 * Every departure in [from, to) that could be answered yes: the airline's
 * schedule rows and the log's standing sightings on any plane a list of ours
 * names, whatever our reads say of it. It only names flights to ask about;
 * the answer itself is resolveFlightVerdict's.
 */
export function flightsToAsk(
  db: Database,
  airline: string,
  from: number,
  to: number
): FlightToAsk[] {
  const scheduled = db
    .query(
      `SELECT uf.flight_number, uf.departure_airport, uf.arrival_airport, uf.departure_time
       FROM upcoming_flights uf
       WHERE uf.airline = ? AND uf.departure_time >= ? AND uf.departure_time < ?
         AND EXISTS (SELECT 1 FROM starlink_planes sp WHERE sp.TailNumber = uf.tail_number)`
    )
    .all(airline, from, to) as FlightToAsk[];
  const flights = new Map<string, FlightToAsk>();
  for (const f of [...scheduled, ...getListedSightingsBetween(db, [airline], from, to)]) {
    const flight_number = slotFlightKey(f.flight_number, airline);
    if (!flight_number) continue;
    flights.set(`${flight_number}|${f.departure_airport}|${f.departure_time}`, {
      flight_number,
      departure_airport: f.departure_airport,
      arrival_airport: f.arrival_airport,
      departure_time: f.departure_time,
    });
  }
  return [...flights.values()].sort((a, b) => a.departure_time - b.departure_time);
}

/** A departure moved by less than this is the same flight: a number leaves an
 * airport once a day. */
const SAME_FLIGHT_SEC = DAY_SEC / 2;

/**
 * Keeps each answer once. The first one kept for a flight stands: a schedule
 * change can bring the departure up again, on the next local date too.
 */
export function keepDayAheadAnswers(
  db: Database,
  airline: string,
  answers: readonly DayAheadAnswer[]
): number {
  const insert = db.query(
    `INSERT OR IGNORE INTO day_ahead_answers
       (airline, flight_date, flight_number, origin, destination, departure_time, tail_number, asked_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
     WHERE NOT EXISTS (
       SELECT 1 FROM day_ahead_answers
       WHERE airline = ?1 AND flight_number = ?3 AND origin = ?4
         AND flight_date IN (date(?2, '-1 day'), ?2, date(?2, '+1 day'))
         AND ABS(departure_time - ?6) < ${SAME_FLIGHT_SEC})`
  );
  let kept = 0;
  db.transaction(() => {
    for (const a of answers) {
      kept += insert.run(
        airline,
        a.flight_date,
        a.flight_number,
        a.origin,
        a.destination,
        a.departure_time,
        a.tail_number,
        a.asked_at
      ).changes;
    }
  })();
  return kept;
}

/** One local date's answers with no outcome yet. */
export function unsettledAnswers(db: Database, airline: string, date: string): DayAheadAnswer[] {
  return db
    .query(
      `SELECT flight_number, flight_date, origin, destination, departure_time, tail_number, asked_at
       FROM day_ahead_answers WHERE airline = ? AND flight_date = ? AND outcome IS NULL`
    )
    .all(airline, date) as DayAheadAnswer[];
}

/** Every route each of the airline's numbers has been held on, as legPairKey has it. */
export function routesByNumber(db: Database, airline: string): Map<string, Set<string>> {
  const rows = db.query("SELECT flight_number, origin, destination FROM flight_routes").all() as {
    flight_number: string;
    origin: string;
    destination: string;
  }[];
  const routes = new Map<string, Set<string>>();
  for (const r of rows) {
    const number = slotFlightKey(r.flight_number, airline);
    if (!number) continue;
    const pair = `${r.origin}>${r.destination}`;
    routes.set(number, (routes.get(number) ?? new Set()).add(pair));
  }
  return routes;
}

/** Writes outcomes once: a settled row is never settled again. */
export function settleAnswers(
  db: Database,
  airline: string,
  settled: readonly { answer: DayAheadAnswer; outcome: AnswerOutcome; flownTail: string | null }[]
): void {
  const update = db.query(
    `UPDATE day_ahead_answers SET outcome = ?, flown_tail = ?
     WHERE airline = ? AND flight_date = ? AND flight_number = ? AND origin = ? AND outcome IS NULL`
  );
  db.transaction(() => {
    for (const { answer: a, outcome, flownTail } of settled) {
      update.run(outcome, flownTail, airline, a.flight_date, a.flight_number, a.origin);
    }
  })();
}

/** One local date's settled answers by outcome, every outcome present. */
export function answerOutcomes(
  db: Database,
  airline: string,
  date: string
): Record<AnswerOutcome, number> {
  const rows = db
    .query(
      `SELECT outcome, COUNT(*) AS n FROM day_ahead_answers
       WHERE airline = ? AND flight_date = ? AND outcome IS NOT NULL GROUP BY outcome`
    )
    .all(airline, date) as { outcome: AnswerOutcome; n: number }[];
  const counts = Object.fromEntries(ANSWER_OUTCOMES.map((o) => [o, 0])) as Record<
    AnswerOutcome,
    number
  >;
  for (const r of rows) counts[r.outcome] = r.n;
  return counts;
}

export interface SettledAnswer
  extends Pick<DayAheadAnswer, "flight_number" | "origin" | "destination" | "tail_number"> {
  outcome: AnswerOutcome;
  /** Null where no plane was heard, or more than one. */
  flown_tail: string | null;
  /** Of the plane named, as its listing has it: what the answer went by. */
  aircraft_type: string | null;
}

/** One local date's settled answers, in the order they left. */
export function settledAnswers(db: Database, airline: string, date: string): SettledAnswer[] {
  return db
    .query(
      `SELECT a.flight_number, a.origin, a.destination, a.tail_number, a.flown_tail, a.outcome,
              COALESCE(
                (SELECT NULLIF(sp.Aircraft, '') FROM starlink_planes sp
                 WHERE sp.TailNumber = a.tail_number AND sp.airline = a.airline),
                (SELECT uf.aircraft_type FROM united_fleet uf WHERE uf.tail_number = a.tail_number)
              ) AS aircraft_type
       FROM day_ahead_answers a
       WHERE a.airline = ? AND a.flight_date = ? AND a.outcome IS NOT NULL
       ORDER BY a.departure_time, a.flight_number`
    )
    .all(airline, date) as SettledAnswer[];
}

export function pruneDayAheadAnswers(db: Database, beforeDate: string): number {
  return db.query("DELETE FROM day_ahead_answers WHERE flight_date < ?").run(beforeDate).changes;
}
