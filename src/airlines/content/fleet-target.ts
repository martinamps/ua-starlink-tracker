import { deadlinePassed } from "../../utils/deadline";
import { AIRLINES } from "../registry";
import { rolloutTargets } from "../targets";

/**
 * The airline's cited whole-fleet target, the same entry /install-rate charts,
 * so the homepage and the rate page can never name two finish dates. Once
 * the target's day is over it is said as what the airline planned: the
 * airline's word on the result is a later statement, not this one.
 */
export function fleetTargetSentence(code: string, name: string, nowMs = Date.now()): string {
  const target = rolloutTargets(code).find((t) => t.fractionOfTracked === 1);
  if (!target) return "";
  const year = target.deadline.slice(0, 4);
  const past = deadlinePassed(target.deadline, nowMs);
  const plans = past ? "planned" : "plans";
  const excl = AIRLINES[code]?.programExclusions;
  if (excl?.reason === "not_in_programme") {
    const types = excl.families.join(" and ");
    return `${name} ${plans} to finish the rollout by the end of ${year}. The ${types}s ${past ? "were" : "are"} not expected to be part of it.`;
  }
  return `${name} ${plans} to equip every plane by the end of ${year}.`;
}
