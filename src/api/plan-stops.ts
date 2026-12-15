/**
 * The connection cap a plan is asked for, read by one rule wherever it comes
 * in: /api/plan-route's `max_stops` and the assistant tool's. A whole number
 * from zero up, at most 3; anything else is the default. A fraction is its
 * whole part, as the API has always parsed it, so no answer says "within 1.5
 * stops"; a count past 3, Infinity too, is 3; and a bad count is ignored,
 * never an error.
 */
export const PLAN_MAX_STOPS = 2;

export function planStops(asked: number): number {
  // NaN fails `>= 0`; -0 passes it and is read as 0 (`+ 0` drops the sign).
  return asked >= 0 ? Math.min(Math.trunc(asked), 3) + 0 : PLAN_MAX_STOPS;
}
