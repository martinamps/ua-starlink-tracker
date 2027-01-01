/**
 * How often a yes given a day ahead turns out right, counted in the
 * background: nothing here reaches a page, an API or a feed.
 *
 * Every ten minutes the flights that have come within 24 hours of leaving are
 * asked about, as a dated flight page answers (DATED_PAGE_READS), and each yes
 * is kept, once. Asking reads our own database alone. A day later or more,
 * once a day, each local date that is over everywhere is read against
 * adsb_flight_draws: right if the plane that flew has Starlink, whichever
 * plane it is; wrong if it doesn't, however late it was changed; otherwise not
 * checked. One log line a date, and one for each type of plane named, e.g.
 *   answer-record UA day=2026-06-11 answers=100 right=80 wrong=15 unplaced_right=10 unplaced_wrong=2 not_checked=5 unheard=3 unclear=1 late=1 sweeps=286 whole_fleet=281
 *   answer-record-type UA day=2026-06-11 type=B737-MAX9 answers=20 checked=18 wrong=2 flights="UA100 IAH-EWR N1>N2, UA200 DEN-SFO N3>N4"
 * answers = right + wrong + not_checked, and not_checked is the three after it
 * (ANSWER_OUTCOMES). `unplaced_right` and `unplaced_wrong` are the part of
 * right and wrong that rests on the number and the hour alone: the plane was
 * seen on the ground at neither end, as where no receiver covers the airport.
 * `flights` are the wrong ones, each with the plane named and the one that
 * flew. `sweeps` is how often the sky was read on that UTC day, 288 at most,
 * and `whole_fleet` how many of those asked about every United plane: the
 * backup feed is asked only about planes we expect to see, so on its days a
 * change to another plane goes unheard rather than wrong.
 *
 * "Has Starlink" is the one definition (sql/equipped.ts), read when the date
 * is counted, about two days after the flight. A plane that left our list in
 * between counts as without: we no longer say it has it. One listed on a later
 * day than the flight left (UTC) counts as neither, since the listing says
 * nothing of whether it was fitted yet.
 */

import type { Database } from "bun:sqlite";
import { normalizeAircraftType } from "../airlines/aircraft-families";
import { canonicalPermalinkFor } from "../airlines/flight-number";
import { AIRLINES } from "../airlines/registry";
import {
  DATED_PAGE_READS,
  legPairKey,
  normalizeAirportCode,
  resolveFlightVerdict,
  scheduledFlights,
} from "../api/check-flight-core";
import { type AdsbFlightDraw, getAdsbFlightDraws } from "../database/adsb-flight-draws";
import { departureLocalDate } from "../database/assignment-log";
import { getMeta, runOnce, setMeta } from "../database/database";
import {
  ANSWER_OUTCOMES,
  type AnswerOutcome,
  DAY_AHEAD_ANSWER_RETENTION_DAYS,
  type DayAheadAnswer,
  type SettledAnswer,
  answerOutcomes,
  flightsToAsk,
  keepDayAheadAnswers,
  pruneDayAheadAnswers,
  routesByNumber,
  settleAnswers,
  settledAnswers,
  unsettledAnswers,
} from "../database/day-ahead-answers";
import { listingTime } from "../database/outlook";
import { createReaderFactory } from "../database/reader";
import { equippedSql } from "../database/sql/equipped";
import { DAY_SEC, isoDateDaysAgo, unixNow } from "../database/sql/windows";
import {
  GAUGES,
  metrics,
  normalizeAirlineTag,
  normalizeAnswerOutcome,
} from "../observability/metrics";
import { type JobHandle, type JobStampStore, startJob } from "../utils/job-runner";
import { info, error as logError, warn } from "../utils/logger";
import { sleep } from "../utils/sleep";
import { ADSB_PROVIDER_NAMES } from "./adsb-sweep";

const ASK_INTERVAL_SEC = 10 * 60;
/** Asked closer to departure than this, after a stop, an answer isn't a day-ahead one. */
const MIN_LEAD_SEC = 23 * 3600;
/** Flights asked between pauses, so requests get through a long catch-up. */
const ASKED_PER_PAUSE = 25;

/** Unix seconds: departures before it have been asked about, or missed. */
export const ASKED_TO_KEY = "answerRecordAskedTo";
/** YYYY-MM-DD: the last local date counted. */
export const COUNTED_TO_KEY = "answerRecordCountedTo";

const isoMinute = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 16);

/**
 * Asks about every flight that has come within a day of leaving since the last
 * pass, and keeps the yes answers. Each departure time is passed once, so a
 * flight that turns to a yes later is never mistaken for one that stood.
 */
export async function askDayAhead(
  db: Database,
  airline = "UA",
  now = unixNow(),
  reader = createReaderFactory(db)(AIRLINES[airline].code)
): Promise<{ asked: number; kept: number }> {
  const cfg = AIRLINES[airline];
  const to = now + DAY_SEC;
  const stored = Number(getMeta(db, ASKED_TO_KEY, airline)) || null;
  if (stored !== null && stored < now) {
    warn(
      `answer-record ${airline}: no answers kept for departures ${isoMinute(stored)} to ${isoMinute(now)} UTC; nothing asked in that time`
    );
  }
  const from = Math.min(Math.max(stored ?? to - ASK_INTERVAL_SEC, now), to);
  const flights = flightsToAsk(db, airline, from, to);
  const permalink = canonicalPermalinkFor(cfg);
  const answers: DayAheadAnswer[] = [];
  let asked = 0;
  for (const f of flights) {
    const origin = normalizeAirportCode(f.departure_airport);
    const destination = normalizeAirportCode(f.arrival_airport);
    // A callsign (SKW302M) or a five-digit ferry is no flight anyone can ask about.
    if (!origin || !destination || !permalink.test(f.flight_number)) continue;
    if (asked > 0 && asked % ASKED_PER_PAUSE === 0) await sleep(0);
    asked++;
    const flight_date = departureLocalDate(f.departure_airport, f.departure_time);
    try {
      const verdict = await resolveFlightVerdict(cfg, reader, f.flight_number, flight_date, {
        ...DATED_PAGE_READS,
        now,
        leg: { origin, destination },
      });
      if (verdict.kind !== "scheduled") continue;
      const named = scheduledFlights(verdict).find(
        (r) =>
          r.departure_time === f.departure_time &&
          normalizeAirportCode(r.departure_airport) === origin
      );
      if (!named) continue;
      answers.push({
        flight_number: f.flight_number,
        flight_date,
        origin,
        destination,
        departure_time: f.departure_time,
        tail_number: named.tail_number,
        asked_at: now,
      });
    } catch (err) {
      logError(`answer-record: ${f.flight_number} ${flight_date} could not be asked`, err);
    }
  }
  let kept = 0;
  db.transaction(() => {
    kept = keepDayAheadAnswers(db, airline, answers);
    setMeta(db, ASKED_TO_KEY, to, airline);
    // The dates the first pass falls in are never held whole: UTC's next day
    // but one is the first that begins after it in every zone.
    if (stored === null) {
      setMeta(db, COUNTED_TO_KEY, isoDateDaysAgo(-1, to), airline);
      info(`answer-record ${airline}: started; first date counted ${isoDateDaysAgo(-2, to)}`);
    }
  })();
  return { asked, kept };
}

/** A take-off this much before schedule is still the flight's. */
const EARLY_SEC = 30 * 60;
const LATE_SEC = 6 * 3600;

/**
 * The planes that flew an answer's leg, of the draws under its number.
 * Placed: it left within the hours a flight does, and was seen on the ground
 * at the leg's own airport at either end; or, on a through flight, whose legs
 * the sweep merges into one draw, it landed at the leg's origin and was in the
 * air again under the number after that. Where some fit both ends, only those:
 * a plane that turned back is not the one that flew. A plane seen at both ends
 * of another route the number flies (`routes`, legPairKey) flew that leg, not
 * this one, though they share an airport: DEN-ABQ-DEN-SFO leaves Denver twice,
 * often on two planes. Unplaced: it left at that hour and was seen on the
 * ground at neither end.
 */
export function planesOnLeg(
  leg: Pick<DayAheadAnswer, "origin" | "destination" | "departure_time">,
  draws: readonly AdsbFlightDraw[],
  routes: ReadonlySet<string> = new Set()
): { placed: string[]; unplaced: string[] } {
  const earliest = leg.departure_time - EARLY_SEC;
  const latest = leg.departure_time + LATE_SEC;
  const tails = (ds: readonly AdsbFlightDraw[]) => [...new Set(ds.map((d) => d.tail_number))];
  const onTime = draws.filter((d) => d.first_seen >= earliest && d.first_seen <= latest);
  const wentOn = draws.filter(
    (d) =>
      d.destination === leg.origin &&
      d.landed_at != null &&
      d.landed_at <= latest &&
      d.last_seen > d.landed_at &&
      d.last_seen >= earliest
  );
  const whole = onTime.filter((d) => d.origin === leg.origin && d.destination === leg.destination);
  const oneEnd = onTime.filter(
    (d) =>
      (d.origin === leg.origin || d.destination === leg.destination) &&
      !(
        d.origin &&
        d.destination &&
        routes.has(legPairKey({ origin: d.origin, destination: d.destination }))
      )
  );
  return {
    placed: tails(whole.length > 0 ? whole : [...oneEnd, ...wentOn]),
    unplaced: tails(onTime.filter((d) => !d.origin && !d.destination)),
  };
}

/** When each plane with Starlink joined our list; null for no date. */
function equippedTails(db: Database, airline: string): Map<string, number | null> {
  const rows = db
    .query(
      `SELECT sp.TailNumber AS tail, MIN(sp.DateFound) AS found FROM starlink_planes sp
       WHERE sp.airline = ? AND ${equippedSql("sp")} GROUP BY sp.TailNumber`
    )
    .all(airline) as { tail: string; found: string | null }[];
  return new Map(rows.map((r) => [r.tail, listingTime(r.found)]));
}

export function outcomeOf(
  answer: DayAheadAnswer,
  draws: readonly AdsbFlightDraw[],
  equipped: ReadonlyMap<string, number | null>,
  routes?: ReadonlySet<string>
): { outcome: AnswerOutcome; flownTail: string | null } {
  if (answer.departure_time - answer.asked_at < MIN_LEAD_SEC) {
    return { outcome: "late", flownTail: null };
  }
  const { placed, unplaced } = planesOnLeg(answer, draws, routes);
  const tails = placed.length > 0 ? placed : unplaced;
  if (tails.length === 0) return { outcome: "unheard", flownTail: null };
  const flownTail = tails.length === 1 ? tails[0] : null;
  const has = new Set(
    tails.map((t) => {
      const listed = equipped.get(t);
      if (listed === undefined) return "no";
      return listed === null || listed <= answer.departure_time ? "yes" : "since";
    })
  );
  if (has.size > 1 || has.has("since")) return { outcome: "unclear", flownTail };
  const right = has.has("yes");
  if (placed.length > 0) return { outcome: right ? "right" : "wrong", flownTail };
  return { outcome: right ? "unplaced_right" : "unplaced_wrong", flownTail };
}

/** Past this into the date, UTC, its last flight has left Pago Pago up to six
 * hours late and landed from the longest flight there is. */
const DATE_OVER_SEC = 60 * 3600;
const dateStart = (date: string) => Date.parse(`${date}T00:00:00Z`) / 1000;
const nextDate = (date: string) => isoDateDaysAgo(-1, dateStart(date));

/** One date's answers that named a plane of one type (normalizeAircraftType). */
export interface AnswerRecordType {
  type: string;
  answers: number;
  checked: number;
  wrong: SettledAnswer[];
}

export interface AnswerRecordDay {
  date: string;
  outcomes: Record<AnswerOutcome, number>;
  types: AnswerRecordType[];
  sweeps: number;
  wholeFleet: number;
}

function sweepsOn(db: Database, date: string): { sweeps: number; wholeFleet: number } {
  return db
    .query(
      `SELECT COUNT(*) AS sweeps, COALESCE(SUM(provider = ?), 0) AS wholeFleet
       FROM adsb_sweeps WHERE swept_at >= ? AND swept_at < ?`
    )
    .get(ADSB_PROVIDER_NAMES[0], dateStart(date), dateStart(date) + DAY_SEC) as {
    sweeps: number;
    wholeFleet: number;
  };
}

const isWrong = (o: AnswerOutcome) => o === "wrong" || o === "unplaced_wrong";
const isChecked = (o: AnswerOutcome) => isWrong(o) || o === "right" || o === "unplaced_right";

function byNamedType(answers: readonly SettledAnswer[]): AnswerRecordType[] {
  const types = new Map<string, AnswerRecordType>();
  for (const a of answers) {
    const type = normalizeAircraftType(a.aircraft_type);
    const t = types.get(type) ?? { type, answers: 0, checked: 0, wrong: [] };
    types.set(type, t);
    t.answers++;
    if (isChecked(a.outcome)) t.checked++;
    if (isWrong(a.outcome)) t.wrong.push(a);
  }
  return [...types.values()].sort((a, b) => a.type.localeCompare(b.type));
}

/** The record's first date. What was counted before the lines by type came is
 * logged again from here, once. */
const FIRST_DATE = "2026-12-28";

/**
 * Counts every date that is over and not counted yet, oldest first, a date
 * with no answers too. A row is settled once and the date's figures are read
 * back from the rows, so a run cut anywhere gives the same line when it is
 * done again.
 */
export function countAnswerRecord(
  db: Database,
  airline = "UA",
  now = unixNow()
): AnswerRecordDay[] {
  runOnce(db, "log_answer_record_by_type", () => {
    if ((getMeta(db, COUNTED_TO_KEY, airline) ?? "") >= FIRST_DATE) {
      setMeta(db, COUNTED_TO_KEY, isoDateDaysAgo(1, dateStart(FIRST_DATE)), airline);
    }
  });
  const countedTo = getMeta(db, COUNTED_TO_KEY, airline);
  if (!countedTo) return [];
  const oldestKept = isoDateDaysAgo(DAY_AHEAD_ANSWER_RETENTION_DAYS, now);
  let date = nextDate(countedTo);
  if (date < oldestKept) date = oldestKept;
  const over = (d: string) => dateStart(d) + DATE_OVER_SEC <= now;
  const days: AnswerRecordDay[] = [];
  if (!over(date)) return days;

  const equipped = equippedTails(db, airline);
  const routes = routesByNumber(db, airline);
  const draws = new Map<string, AdsbFlightDraw[]>();
  // From two days before: a date begins in Guam while UTC has the day before,
  // and a through flight's draw starts with its first leg.
  for (const d of getAdsbFlightDraws(db, dateStart(date) - 2 * DAY_SEC)) {
    const list = draws.get(d.flight_number);
    if (list) list.push(d);
    else draws.set(d.flight_number, [d]);
  }
  for (; over(date); date = nextDate(date)) {
    settleAnswers(
      db,
      airline,
      unsettledAnswers(db, airline, date).map((answer) => ({
        answer,
        ...outcomeOf(
          answer,
          draws.get(answer.flight_number) ?? [],
          equipped,
          routes.get(answer.flight_number)
        ),
      }))
    );
    const day = {
      date,
      outcomes: answerOutcomes(db, airline, date),
      types: byNamedType(settledAnswers(db, airline, date)),
      ...sweepsOn(db, date),
    };
    report(airline, day);
    setMeta(db, COUNTED_TO_KEY, date, airline);
    days.push(day);
  }
  pruneDayAheadAnswers(db, oldestKept);
  return days;
}

export function formatAnswerRecord(airline: string, day: AnswerRecordDay): string {
  const { right, wrong, unplaced_right, unplaced_wrong, ...unchecked } = day.outcomes;
  const allRight = right + unplaced_right;
  const allWrong = wrong + unplaced_wrong;
  const notChecked = Object.values(unchecked).reduce((a, b) => a + b, 0);
  const why = Object.entries(unchecked)
    .map(([outcome, n]) => `${outcome}=${n}`)
    .join(" ");
  return `answer-record ${airline} day=${day.date} answers=${allRight + allWrong + notChecked} right=${allRight} wrong=${allWrong} unplaced_right=${unplaced_right} unplaced_wrong=${unplaced_wrong} not_checked=${notChecked} ${why} sweeps=${day.sweeps} whole_fleet=${day.wholeFleet}`;
}

export function formatAnswerTypes(airline: string, day: AnswerRecordDay): string[] {
  return day.types.map((t) => {
    const flights = t.wrong.map(
      (a) =>
        // No one plane is kept where several flew under the number, all without.
        `${a.flight_number} ${a.origin}-${a.destination} ${a.tail_number}>${a.flown_tail ?? "several"}`
    );
    const named = flights.length > 0 ? ` flights="${flights.join(", ")}"` : "";
    return `answer-record-type ${airline} day=${day.date} type=${t.type} answers=${t.answers} checked=${t.checked} wrong=${t.wrong.length}${named}`;
  });
}

function report(airline: string, day: AnswerRecordDay): void {
  info(formatAnswerRecord(airline, day));
  for (const line of formatAnswerTypes(airline, day)) info(line);
  for (const outcome of ANSWER_OUTCOMES) {
    metrics.gauge(GAUGES.ANSWER_RECORD_FLIGHTS, day.outcomes[outcome], {
      airline: normalizeAirlineTag(airline),
      outcome: normalizeAnswerOutcome(outcome),
    });
  }
}

export function startAnswerRecordJobs(db: Database, stamps: JobStampStore): JobHandle[] {
  // One reader for the job's life: it keeps the odds model for an hour. With a
  // new one each pass, a flight answered with odds had the model built again,
  // 0.6 s in which the server answers nobody.
  const reader = createReaderFactory(db)("UA");
  return [
    startJob({
      name: "day_ahead_answers",
      intervalMs: ASK_INTERVAL_SEC * 1000,
      initialDelayMs: 90 * 1000,
      run: () => askDayAhead(db, undefined, undefined, reader),
    }),
    startJob({
      name: "answer_record",
      stamps,
      intervalMs: 24 * 3600 * 1000,
      initialDelayMs: 40 * 60 * 1000,
      run: () => countAnswerRecord(db),
    }),
  ];
}
