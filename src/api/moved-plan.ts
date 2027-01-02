/**
 * What a plan for a date says when the airline has moved many of its flight
 * numbers to other routes by then (src/outlook/renumbering.ts). A plan names
 * flights by what they flew before. Replayed over four such days of 2026, 26%
 * of the flights this is about still flew their route on the date, against 91%
 * of the others with no plane down for it. Read for the planner's page and API
 * and the assistants' itinerary.
 */
import type { AirlineConfig } from "../airlines/registry";
import { rankGroup } from "../components/route-flights-copy";
import { departureLocalDate } from "../database/assignment-log";
import type { ScopedReader } from "../database/reader";
import { unixNow } from "../database/sql/windows";
import { movedPlanNote } from "../outlook/renumbering";
import {
  type Itinerary,
  type RouteBaseline,
  leftSinceListed,
  movedSinceListed,
  numbersMoved,
} from "../scripts/starlink-predictor";
import type { RouteFlightBoard } from "./route-flights";

/** Whether `day` has come where most of United's flights leave. */
export const moveBegun = (day: string, nowSec: number): boolean =>
  departureLocalDate("ORD", nowSec) >= day;

/** A flight a plan names, on its own day where that isn't the plan's. */
interface PlanFlight {
  flight_number: string;
  route: string;
  date?: string;
}

/** The nonstops the page lists above a plan that have no plane down for the
 * day, less those the board puts last as unlikely to run. */
export const unassignedNonstops = (
  board: Pick<RouteFlightBoard, "origin" | "destination" | "flights"> | null
): PlanFlight[] =>
  (board?.flights ?? [])
    .filter((r) => !r.assignment && rankGroup(r) === 0)
    .map((r) => ({
      flight_number: r.flight_number,
      route: `${board?.origin}-${board?.destination}`,
    }));

/** Whether a number has left a leg with the move by now: what the plans leave
 * out, its own page doesn't name as a flight of it. */
export const legLeftWithMove = (
  reader: ScopedReader,
  flightNumber: string,
  leg: { origin?: string | null; destination?: string | null },
  nowSec: number
): boolean =>
  !!leg.origin &&
  !!leg.destination &&
  leftSinceListed(reader, flightNumber, `${leg.origin}-${leg.destination}`, null, nowSec) !== null;

/** The nonstop a plan is measured against, where no plane read for its day
 * answers for it: named even where the board says it has left the route. */
export const baselineNonstop = (baseline: RouteBaseline | null): PlanFlight[] =>
  baseline?.flight_number &&
  !baseline.departed &&
  baseline.on_date?.basis !== "starlink" &&
  baseline.on_date?.basis !== "no_starlink"
    ? [{ flight_number: baseline.flight_number, route: baseline.route }]
    : [];

/**
 * The sentence, where the plan names a flight we know on its route only from
 * before the move; null elsewhere. A flight on its day's own schedule, or seen
 * on the route since, is no reason for it. `nonstops` are the flights shown
 * beside the itineraries, asked for only when they can matter.
 */
export function plannedMoveNote(
  cfg: AirlineConfig,
  reader: ScopedReader,
  date: string | null,
  itineraries: readonly Itinerary[],
  nonstops: () => PlanFlight[],
  nowSec: number = unixNow()
): string | null {
  // The others' odds go by the plane type, whatever number flies the route.
  if (!date || !cfg.flightHistoryModel) return null;
  const firstMoved = (flights: PlanFlight[]): string | undefined => {
    for (const f of flights) {
      const day = movedSinceListed(reader, f.flight_number, f.route, f.date ?? date, nowSec);
      if (day) return day;
    }
  };
  const legs = itineraries
    .flatMap((it) => it.legs)
    .filter((l) => l.seen_on_date !== true && l.flight_number !== "(any)");
  const day =
    firstMoved(legs) ?? (numbersMoved(reader, date, nowSec) ? firstMoved(nonstops()) : null);
  return day ? movedPlanNote(cfg, day, moveBegun(day, nowSec), nowSec) : null;
}
