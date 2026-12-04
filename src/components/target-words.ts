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
  /** The target's day is over. */
  over: boolean;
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
 * `day` words the date where the sentence has just given it ("that day");
 * `subject` names the count where the page is about something narrower (a
 * type page: "our count for the whole fleet"). Null while the target's day is
 * still ahead, and where we hold no count for it.
 */
export function stoodAtDeadline(
  p: PassedTarget,
  shortName: string,
  opts: { day?: string; subject?: string } = {}
): string | null {
  const at = p.atDeadline;
  if (!at) return null;
  const day = opts.day ?? `on ${formatFactDate(p.target.deadline)}`;
  const quantity = targetQuantity(p, shortName);
  return `${opts.subject ?? "our count"} stood at ${fmt(at.count)} ${day}, ${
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

/** The whole result as one sentence, for a row of its own: "Our count stood
 * at 804 on Dec 31, 2026, 76 short of United's more than 880, reached Jan 16,
 * 2027." Null with no count for the target's day. */
export function standingSentence(
  p: PassedTarget & { remaining: number },
  shortName: string
): string | null {
  const stood = stoodAtDeadline(p, shortName);
  if (!stood) return null;
  const since = reachedSince(p);
  return `O${stood.slice(1)}${since ? `, ${since}` : ""}.`;
}

/** "the end of 2027" for a year-end deadline, as the statements say it. */
export const deadlineWords = (deadline: string) =>
  deadline.endsWith("-12-31") ? `the end of ${deadline.slice(0, 4)}` : formatFactDate(deadline);

/** Our count on a passed target's day, for a sentence that has just named the
 * target: "our count stood at 804 on Dec 31, 2026, 76 short", then the day it
 * was reached where it has been since. Null with no count for that day. */
function stoodBeside(p: PassedTarget & { remaining: number }): string | null {
  const at = p.atDeadline;
  if (!at) return null;
  const since = reachedSince(p);
  return `our count stood at ${fmt(at.count)} on ${formatFactDate(p.target.deadline)}${
    at.short > 0 ? `, ${fmt(at.short)} short` : ""
  }${since ? ` (${since})` : ""}`;
}

/**
 * The airline's stated targets as one answer, each in the tense its own date
 * gives it: "United's target is to finish the rollout by the end of 2027,
 * with more than 880 expected by the end of 2026." while both dates are
 * ahead; once the earlier one's day is over, "It expected more than 880 by
 * the end of 2026: our count stood at 804 on Dec 31, 2026, 76 short." Built
 * from the dated targets, so no sentence here outlives its date. Null where
 * the airline has stated no whole-fleet target of its own.
 */
export function statedTargetsAnswer(
  targets: ReadonlyArray<PassedTarget & { remaining: number }>,
  shortName: string
): string | null {
  const whole = targets.find((p) => p.target.fractionOfTracked === 1 && !p.target.fractionSpans);
  if (!whole) return null;
  const interim = targets.filter(
    (p) => p !== whole && p.target.countWords && p.target.deadline < whole.target.deadline
  );
  const ahead = interim.filter((p) => !p.over);
  const finish = `to finish the rollout by ${deadlineWords(whole.target.deadline)}`;
  const stoodWhole = stoodBeside(whole);
  const first = whole.over
    ? `${shortName}'s target was ${finish}${stoodWhole ? `: ${stoodWhole}` : ""}.`
    : `${shortName}'s target is ${finish}${ahead
        .map((p) => `, with ${p.target.countWords} expected by ${deadlineWords(p.target.deadline)}`)
        .join("")}.`;
  const passed = interim
    .filter((p) => p.over)
    .map((p) => {
      const stood = stoodBeside(p);
      return `It expected ${p.target.countWords} by ${deadlineWords(p.target.deadline)}${
        stood ? `: ${stood}` : ""
      }.`;
    });
  return [first, ...passed].join(" ");
}

/**
 * For a page that prints the airline's fleet-wide target as a dated fact (a
 * type page): one sentence for each such target whose day is over and that we
 * hold a count for. "The end of 2026 has passed: our count for the whole
 * fleet stood at 804 on Dec 31, 2026, 76 short of United's more than 880."
 * It stands after the fact, which stays the airline's words as stated.
 */
export function passedTargetNotes(
  targets: ReadonlyArray<PassedTarget & { remaining: number }>,
  shortName: string
): string[] {
  return targets.flatMap((p) => {
    if (!p.over || p.target.fractionSpans) return [];
    const stood = stoodAtDeadline(p, shortName, { subject: "our count for the whole fleet" });
    if (!stood) return [];
    const when = deadlineWords(p.target.deadline);
    const since = reachedSince(p);
    return [
      `${when.charAt(0).toUpperCase()}${when.slice(1)} has passed: ${stood}${since ? `, ${since}` : ""}.`,
    ];
  });
}
