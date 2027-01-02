/**
 * What an answer says beside odds that the airline's move of many flight
 * numbers to other routes may have made those of an old route, or has left
 * resting on few flights (src/outlook/renumbering.ts has the words).
 */
import type { AirlineConfig } from "../airlines/registry";
import type { ScopedReader } from "../database/reader";
import { unixNow } from "../database/sql/windows";
import { newRouteNote, renumberedNote } from "../outlook/renumbering";
import {
  type Prediction,
  askedLegs,
  leftSinceListed,
  legsFlownNow,
  outsideType,
  predictLeg,
  pricedSinceMove,
  renumberedSince,
  restsOnFew,
} from "../scripts/starlink-predictor";
import type { LegResolution } from "./check-flight-core";
import { samePair } from "./latest-flights";
import { moveBegun } from "./moved-plan";

/** renumberedNote under odds for a leg the number has left by `date` (null:
 * today), as the plans and the route's list say of it (leftSinceListed). Null
 * where odds go by the plane type: they are for no route. */
export function leftLegNote(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  leg: { origin: string; destination: string } | null | undefined,
  date: string | null
): string | null {
  if (!cfg.flightHistoryModel) return null;
  const nowSec = unixNow();
  const day =
    leg && leftSinceListed(reader, flightNumber, `${leg.origin}-${leg.destination}`, date, nowSec);
  if (!day) return null;
  const moved = { day, since: "seen" as const };
  return renumberedNote(moved, flightNumber, cfg.shortName, moveBegun(day, nowSec), nowSec);
}

/** Whether the log's week holds no flight on the route new to a number that its
 * odds are for: only sightings do, or legs that left the log. Its page then
 * lists none of its flights, just those of the route it left. */
function newRouteUnlisted(
  reader: ScopedReader,
  pred: Prediction,
  leg: { origin?: string | null; destination?: string | null } | null | undefined,
  date?: string
): pred is Prediction & { new_route_since: string } {
  if (!pred.new_route_since) return false;
  const legs = askedLegs(
    reader,
    pred.flight_number,
    leg?.origin,
    leg?.destination,
    undefined,
    date
  );
  return !legsFlownNow(reader, pred.flight_number).some((l) => legs.some((a) => samePair(a, l)));
}

/** newRouteNote under odds for a route new to the number, while few flights
 * of it are known (restsOnFew) or the page can list none. `leg` and `date` are
 * the ask the odds are for: a number that flies another route on other weekdays
 * has more flights since the move than these, so the note names their routes. */
export function fewFlightsNote(
  cfg: AirlineConfig,
  reader: ScopedReader,
  pred: Prediction,
  leg: { origin?: string | null; destination?: string | null } | null | undefined,
  date?: string
): string | null {
  if (!restsOnFew(pred) && !newRouteUnlisted(reader, pred, leg, date)) return null;
  const { flight_number: fn, new_route_since: day, n_observations: n, n_planned = 0 } = pred;
  const asked = askedLegs(reader, fn, leg?.origin, leg?.destination, undefined, date);
  const since = (l: { origin: string; destination: string }) => {
    const p = predictLeg(reader, fn, l.origin, l.destination);
    return p?.new_route_since ? p.n_observations : 0;
  };
  const own = asked.length > 1 || asked.some((l) => since(l) > 0);
  // An ask for a pair it doesn't fly is answered for the number's own routes that day.
  const legs = own ? asked : askedLegs(reader, fn, null, null, undefined, date);
  const some = legs.length < askedLegs(reader, fn, null, null).length;
  const named = some || (own && legs.length === 1) ? legs : [];
  // The odds weigh a plane once that flew two of these routes in a day.
  const more = legs.length > 1 && legs.reduce((sum, l) => sum + since(l), 0) > n;
  return newRouteNote(day, n, n_planned, named, fn, cfg.shortName, unixNow(), more);
}

/** What the odds to word say: the number, its odds and the leg they are for. */
export interface PricedAnswer {
  normalized: string;
  pred: Prediction;
  leg?: Pick<LegResolution, "origin" | "destination" | "pricedLeg">;
}

/** The sentence under odds for a number that a move of many numbers to other
 * routes may have changed, on `date`; null where there is none to say. The
 * flight page, its calendar entry, the hub and the assistants' tools all take
 * it from here. A number priced as a new one has no old route. */
export function movedNote(
  cfg: AirlineConfig,
  reader: ScopedReader,
  { normalized, pred, leg }: PricedAnswer,
  date: string
): string | null {
  if (pred.n_observations === 0) return null;
  // On no route does such an operator's plane have Starlink.
  if (pred.probability === 0 && outsideType(reader, normalized)) return null;
  const nowSec = unixNow();
  if (pricedSinceMove(reader, pred, date, nowSec)) {
    return fewFlightsNote(cfg, reader, pred, leg, date);
  }
  // On the leg that priced the odds, the number may have flown since on another.
  const left = leftLegNote(cfg, reader, normalized, leg?.pricedLeg, date);
  if (left) return left;
  const moved = renumberedSince(reader, normalized, date, nowSec);
  if (!moved) return null;
  const begun = moveBegun(moved.day, nowSec);
  return renumberedNote(moved, normalized, cfg.shortName, begun, nowSec);
}
