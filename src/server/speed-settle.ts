/**
 * A speed check stored with no plane, named later from our own flight log.
 *
 * At send time the check asks our stored schedule (onboardAnswer) which plane
 * is in the air on the flight typed. That schedule holds only what the flight
 * updater last read for each plane we follow, and drops a leg once it has
 * flown, so a leg our last read of the plane didn't hold, or a plane only a
 * lookup of the flight ever placed, names nothing then. The check is stored
 * anyway, its flight held beside it (speed_unplaced_flights), and this pass
 * looks for the plane in the flight log (flight_assignment_log, then
 * flown_assignments) that the updater's reads and flight lookups keep writing:
 * no outside read of its own.
 *
 * The plane is the one the flown flight's own rule names (flownDepartureRecords,
 * what the dated page, the calendar feed and the flight answer all tell), on
 * the leg that was in the air at the check's minute by the banner's own rule
 * (legInAir). It is named only when all of this holds, else the check waits,
 * and stays without a plane once its hold lapses (SPEED_SETTLE_WINDOW_SEC):
 * - exactly one leg of the flight fits the minute;
 * - that leg has landed, so no later read can still move it;
 * - its plane was last seen on it close to departure and never withdrawn
 *   (`near`, the page's bar for saying what a flight "had");
 * - no other plane on that leg was also seen on it close to departure;
 * - the plane holds fewer than SAMPLES_PER_PLANE_PER_DAY checks from a day
 *   before the check's hour to a day after it, so no day around it passes
 *   the limit a check named at send time meets.
 *
 * The banner promises the held flight is erased within SPEED_HOLD_MAX_LIFE_SEC.
 * So the erase comes first, in its own step (eraseLapsedSpeedHolds), before
 * any read that could fail, and a hold whose read fails is left to wait or
 * lapse while the pass goes on to the next.
 *
 * What our record said of the plane's Wi-Fi is the log's flag, where it was
 * read from a day before departure until the banner's own late landing, so a
 * settled check counts toward a figure exactly when one named at send time
 * would: a plane, and our answer yes. The flown page takes only a flag read
 * before departure (flagAsOfFlight). Here that bar would leave out nearly
 * every settled check: a flight is held because the log's row for its plane
 * comes later, with the read or lookup made while it flies, and the send-time
 * answer reads our record in the air too. No plane is fitted before it lands.
 */

import { buildAirlineFlightNumberVariants } from "../airlines/flight-number";
import { AIRLINES } from "../airlines/registry";
import { flownDepartureRecords } from "../api/flown-record";
import { type AssignmentLogRow, flagReadAt } from "../database/assignment-log";
import type { Database, Scope, ScopedReader } from "../database/reader";
import {
  type SpeedOurAnswer,
  type UnplacedSpeedFlight,
  dropLapsedUnplacedFlights,
  dropOrphanedUnplacedFlights,
  planeSpeedSamplesAround,
  releaseUnplacedFlight,
  settleSpeedSample,
  unplacedSpeedFlights,
} from "../database/speed-samples";
import { DAY_SEC } from "../database/sql/windows";
import {
  COUNTERS,
  type SpeedSettleOutcome,
  metrics,
  normalizeScopeTag,
} from "../observability/metrics";
import { error } from "../utils/logger";
import { LATE_ARRIVAL_SEC, legInAir } from "./onboard-answer";
import { SAMPLES_PER_PLANE_PER_DAY, SPEED_SETTLE_WINDOW_SEC, planeFamily } from "./speed-check";

export type SpeedFlightPlacement =
  | { placed: true; tail: string; ourAnswer: SpeedOurAnswer }
  | { placed: false; why: "no_leg" | "in_air" | "not_near" | "rival" };

const utcDate = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);

const rowKey = (r: AssignmentLogRow) =>
  `${r.airline}|${r.flight_number}|${r.dep_date}|${r.departure_airport}|${r.tail_number}`;

const OUR_ANSWER = (flag: number | null): SpeedOurAnswer =>
  flag === 1 ? "yes" : flag === 0 ? "no" : "unsaid";

/**
 * The plane our flight log says flew `variants` at `sentAt`, judged at `now`.
 * A leg's local date can be the day before or after the UTC one, so all three
 * dates are read.
 */
export function placeFlownFlight(
  reader: Pick<ScopedReader, "getFlownAssignmentHistory">,
  variants: readonly string[],
  sentAt: number,
  now: number
): SpeedFlightPlacement {
  const rows = new Map<string, AssignmentLogRow>();
  for (const day of [-1, 0, 1]) {
    for (const r of reader.getFlownAssignmentHistory(variants, utcDate(sentAt + day * DAY_SEC))) {
      rows.set(rowKey(r), r);
    }
  }
  const legs = flownDepartureRecords([...rows.values()]).flatMap((d) =>
    d.record.departure_time !== null && d.record.arrival_time !== null
      ? [{ ...d, departure_time: d.record.departure_time, arrival_time: d.record.arrival_time }]
      : []
  );
  const leg = legInAir(legs, sentAt);
  if (!leg) return { placed: false, why: "no_leg" };
  if (now < leg.arrival_time) return { placed: false, why: "in_air" };
  if (!leg.near) return { placed: false, why: "not_near" };
  const tail = leg.record.tail_number;
  // Each other plane judged by the same bar on its own rows: one also seen
  // on the leg close to departure leaves no single plane to name.
  const rival = leg.rows.some(
    (r) => r.tail_number !== tail && flownDepartureRecords([r]).some((d) => d.near)
  );
  if (rival) return { placed: false, why: "rival" };
  const readAt = flagReadAt(leg.record);
  const readAboard = readAt >= leg.departure_time && readAt <= leg.arrival_time + LATE_ARRIVAL_SEC;
  return {
    placed: true,
    tail,
    ourAnswer: leg.flagAsOfFlight || readAboard ? OUR_ANSWER(leg.record.starlink) : "unsaid",
  };
}

export interface SettleTally {
  placed: number;
  waiting: number;
  full: number;
  lapsed: number;
  /** Holds whose reads threw this pass; each stays, to wait or lapse. */
  failed: number;
}

const settleTag = (airline: string, outcome: SpeedSettleOutcome) =>
  metrics.increment(COUNTERS.SPEED_SETTLE, { airline: normalizeScopeTag(airline), outcome });

/**
 * Erases every held flight sent more than SPEED_SETTLE_WINDOW_SEC ago, and
 * any whose check the row sweep took or that names a plane. It reads nothing
 * but the two tables, so the sweep runs it first, and once at boot, ahead of
 * every step that could fail. Returns how many lapsed.
 */
export function eraseLapsedSpeedHolds(db: Database, now: number): number {
  const lapsed = dropLapsedUnplacedFlights(db, now - SPEED_SETTLE_WINDOW_SEC);
  for (const airline of lapsed) settleTag(airline, "lapsed");
  dropOrphanedUnplacedFlights(db);
  return lapsed.length;
}

/**
 * One pass over the held checks: erases the lapsed holds first, then names
 * each plane it can. `readerFor` gives an airline's own reader, as a request
 * on its site gets. A hold whose reads throw is counted and skipped, so one
 * bad row can't stop the rest.
 */
export function settleSpeedSamples(
  db: Database,
  readerFor: (scope: Scope) => ScopedReader,
  now: number
): SettleTally {
  const tally: SettleTally = {
    placed: 0,
    waiting: 0,
    full: 0,
    lapsed: eraseLapsedSpeedHolds(db, now),
    failed: 0,
  };
  for (const held of unplacedSpeedFlights(db)) {
    try {
      const outcome = settleHeld(db, readerFor, held, now);
      tally[outcome]++;
    } catch (err) {
      tally.failed++;
      settleTag(held.airline, "failed");
      // The error's name only: a message could quote the held flight, which
      // the banner keeps out of everything but its own two-day hold.
      error(
        `Could not settle held speed check ${held.sampleId} (${held.airline}): ${err instanceof Error ? err.name : typeof err}`
      );
    }
  }
  return tally;
}

function settleHeld(
  db: Database,
  readerFor: (scope: Scope) => ScopedReader,
  held: UnplacedSpeedFlight,
  now: number
): "placed" | "waiting" | "full" | "lapsed" {
  const cfg = AIRLINES[held.airline];
  if (!cfg) {
    releaseUnplacedFlight(db, held.sampleId);
    settleTag(held.airline, "lapsed");
    return "lapsed";
  }
  const reader = readerFor(cfg.code);
  const placement = placeFlownFlight(
    reader,
    buildAirlineFlightNumberVariants(cfg, held.flightNumber),
    held.sentAt,
    now
  );
  if (!placement.placed) return "waiting";
  if (
    planeSpeedSamplesAround(db, cfg.code, placement.tail, held.hour, held.sampleId) >=
    SAMPLES_PER_PLANE_PER_DAY
  ) {
    // A check named at send time past the plane's day is not stored at all.
    releaseUnplacedFlight(db, held.sampleId);
    settleTag(cfg.code, "full");
    return "full";
  }
  const settled = settleSpeedSample(
    db,
    held.sampleId,
    {
      tail: placement.tail,
      family: planeFamily(reader, placement.tail),
      ourAnswer: placement.ourAnswer,
    },
    "flight_log",
    now
  );
  if (!settled) return "waiting";
  settleTag(cfg.code, placement.ourAnswer === "yes" ? "placed_counts" : "placed");
  return "placed";
}
