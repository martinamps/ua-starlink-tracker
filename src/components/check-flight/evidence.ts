import type { FlightFacts } from "./types";

/**
 * What a flight page's answer is drawn from, read from the evidence the
 * predictor hands the page (typeRule.fleetWide is set exactly where
 * carrierPrediction answered with its band share, isBandShare), never from
 * the sentence the page prints, so rewording an answer cannot move a page in
 * or out of search.
 * - own: something of this number's own: the per-flight model's observations,
 *   Wi-Fi checks of its aircraft, an aircraft named for a coming departure, or
 *   the aircraft logged on it deciding the answer;
 * - settled: a band whose every aircraft has Starlink, or none does (AS800-999
 *   on Hawaiian's Airbus jets), which answers for the number;
 * - band: the band's share, the same figure for every number in it;
 * - none: nothing at all, or only that a partner flies the number.
 */
export type FlightEvidence = "own" | "settled" | "band" | "none";

export function flightEvidence(flight: FlightFacts): FlightEvidence {
  if (flight.prediction?.n_observations) return "own";
  if (flight.observedTotal > 0 || flight.nextAssigned) return "own";
  const rule = flight.typeRule;
  if (!rule || rule.partner) return "none";
  if (rule.aircraft || !rule.fleetWide) return "own";
  const p = rule.probability;
  return p !== null && (p >= 1 || p <= 0) ? "settled" : "band";
}

/** The page says nothing about this flight that it doesn't say about every
 * other number in its band, or says nothing at all: what the hourly pass
 * starts a flight's wait on (flight-answers.ts thin_since). */
export const answersNothingOwn = (flight: FlightFacts): boolean => {
  const e = flightEvidence(flight);
  return e === "band" || e === "none";
};
