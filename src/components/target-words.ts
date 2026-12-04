/**
 * What every page says of a stated target once its day is over: our count on
 * that day and how far it stood from the target. Never "missed" or "behind":
 * the count is ours, and only the airline's own later figure can say whether
 * it met its target. One wording, so the pace page, the timeline, the month
 * account, the home answer and the type pages cannot tell it five ways.
 */
import { formatFactDate } from "../airlines/rollout-facts";
import type { RolloutTargetDef } from "../airlines/targets";
import type { DeadlineStanding } from "../utils/install-rate";
import { fmt } from "./ui/format";

/** A target with where our count stood on its day (a TargetProjection, or a
 * month account's row). */
export interface PassedTarget {
  target: RolloutTargetDef;
  targetCount: number;
  /** The count is our arithmetic (a share of our fleet list), not the airline's figure. */
  derived: boolean;
  atDeadline: DeadlineStanding | null;
}

/** "United's more than 880" for a figure the airline stated; for a share of
 * the fleet, the count it comes to on our list, said as ours. */
export function targetQuantity(p: PassedTarget, shortName: string): string {
  if (!p.derived) return `${shortName}'s ${p.target.countWords ?? fmt(p.targetCount)}`;
  return p.target.fractionOfTracked === 1
    ? `all ${fmt(p.targetCount)} on our fleet list`
    : `the ${fmt(p.targetCount)} it comes to on our fleet list`;
}

/**
 * "our count stood at 807 on Dec 31, 2026, 73 short of United's more than
 * 880"; "…, against United's more than 880" where the count had reached it.
 * `day` words the date where the sentence has just given it ("that day").
 * Null while the target's day is still ahead.
 */
export function stoodAtDeadline(
  p: PassedTarget,
  shortName: string,
  day = `on ${formatFactDate(p.target.deadline)}`
): string | null {
  const at = p.atDeadline;
  if (!at) return null;
  const quantity = targetQuantity(p, shortName);
  return `our count stood at ${fmt(at.count)} ${day}, ${
    at.short > 0 ? `${fmt(at.short)} short of ${quantity}` : `against ${quantity}`
  }`;
}

/** For a target short on its day and met since: "reached Feb 14, 2027", or
 * "reached since" where the dated listings do not show the day. Null for any
 * other target. */
export function reachedSince(p: PassedTarget & { remaining: number }): string | null {
  const at = p.atDeadline;
  if (!at || at.short === 0 || p.remaining > 0) return null;
  return at.reachedOn ? `reached ${formatFactDate(at.reachedOn)}` : "reached since";
}
