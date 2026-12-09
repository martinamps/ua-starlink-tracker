/**
 * The connection cap a plan is asked for, read by one rule wherever it comes
 * in: /api/plan-route's `max_stops` and the assistant tool's. A whole number
 * from zero up, at most 3; anything else is the default. A fraction is its
 * whole part, as the API has always parsed it, so no answer says "within 1.5
 * stops", and a bad count is ignored, never an error.
 */
export const PLAN_MAX_STOPS = 2;

export function planStops(asked: number): number {
  const whole = Math.trunc(asked);
  // -0.5 truncates to -0, which passes `>= 0`.
  return Number.isFinite(asked) && whole >= 0 && !Object.is(whole, -0)
    ? Math.min(whole, 3)
    : PLAN_MAX_STOPS;
}
