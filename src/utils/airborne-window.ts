/**
 * When a scheduled leg is off the ground. Its stored times are gate to gate,
 * so a plane taxiing out, or one that landed early, still sits between them:
 * counted that way, "in the air" ran about 40% over the planes the ADS-B
 * sweep saw flying (3,031 sweeps, 13-24 Dec 2026). These two allowances bring
 * it to about 10% over, and part of what is left is planes over oceans, which
 * that feed often can't see.
 */
export const TAXI_OUT_MIN = 20;
/** Taxi in, and the slack schedules carry: most flights land early. */
export const EARLY_LANDING_MIN = 15;

/** On a hop shorter than 80 minutes neither end takes more than a quarter of it. */
const MAX_END_SHARE = 0.25;

/** The second a leg is taken to lift off, and the one it is taken to land. */
export function airborneWindow(
  departure: number,
  arrival: number
): { liftoff: number; landing: number } {
  const cap = Math.max(0, Math.floor((arrival - departure) * MAX_END_SHARE));
  return {
    liftoff: departure + Math.min(TAXI_OUT_MIN * 60, cap),
    landing: arrival - Math.min(EARLY_LANDING_MIN * 60, cap),
  };
}

/** Whether the leg is off the ground at `at`: from liftoff up to, not at, landing. */
export function isAirborneAt(leg: { departure: number; arrival: number }, at: number): boolean {
  const { liftoff, landing } = airborneWindow(leg.departure, leg.arrival);
  return liftoff <= at && at < landing;
}
