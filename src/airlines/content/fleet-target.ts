import { deadlinePassed } from "../../utils/deadline";
import { AIRLINES } from "../registry";
import { formatFactDate } from "../rollout-facts";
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
  // Where the airline's words are stored, say them with their date: the
  // deadline is the end of the period they name, which can say more than
  // the airline did ("by 2027" is not "by the end of 2027").
  if (target.statedWords) {
    return `On ${formatFactDate(target.statedOn)}, ${name} said it planned to have "${target.statedWords}".`;
  }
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

/**
 * The airline's whole-fleet target in its own words, with the day it said
 * them and where: for a page that must say no more than the airline did.
 * Null when the stored target carries no quoted words.
 */
export function fleetTargetQuote(
  code: string
): { said: string; words: string; source: { title: string; url: string } } | null {
  const target = rolloutTargets(code).find((t) => t.fractionOfTracked === 1);
  if (!target?.statedWords) return null;
  return {
    said: formatFactDate(target.statedOn),
    words: target.statedWords,
    source: target.source,
  };
}
