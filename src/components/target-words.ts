/**
 * What every page says of a stated target once its day is over: the count we
 * stored on that day and how far it stood from the target, or, with none
 * stored, a read-back said as one. Never "missed" or "behind":
 * the count is ours, and only the airline's own later figure can say whether
 * it met its target. One wording, so the pace page, the timeline, the month
 * account, the home answer and the type pages cannot tell it five ways.
 */
import { airlineFigureFor, formatFactDate } from "../airlines/rollout-facts";
import type { RolloutTargetDef } from "../airlines/targets";
import { deadlineEndMs } from "../utils/deadline";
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
 * the fleet, the count it comes to on our list, said as ours. Once the day is
 * over that list is today's, not the one the day's stored count stood
 * against, and the words say so. */
export function targetQuantity(p: PassedTarget, shortName: string): string {
  if (!p.derived) return `${shortName}'s ${p.target.countWords ?? fmt(p.targetCount)}`;
  const list = p.over ? "on our fleet list today" : "on our fleet list";
  return p.target.fractionOfTracked === 1
    ? `all ${fmt(p.targetCount)} ${list}`
    : `the ${fmt(p.targetCount)} it comes to ${list}`;
}

/** What a read-back is, in the words every page gives with one. */
const READ_BACK = "read back from today's list by listing date";

/** A figure with how far it was from the target: ", 73 short" or nothing. */
const shortBy = (short: number) => (short > 0 ? `, ${fmt(short)} short` : "");

/**
 * Our count for a passed target's day, without the target's quantity. Stored:
 * "our count stood at 807 on Dec 31, 2026". Not stored: "we stored no count
 * for Dec 31, 2026; read back from today's list by listing date, it comes to
 * 809". A read-back holds aircraft listed by the day and counted only later,
 * so it is never said as where the count "stood", and its basis is in the
 * same sentence wherever it is stated.
 * `dayNamed`: the sentence has just given the date ("that day"). `scope`
 * names the count where the page is about something narrower (a type page:
 * "for the whole fleet").
 */
function countForDay(
  p: PassedTarget,
  at: DeadlineStanding,
  opts: { dayNamed?: boolean; scope?: string } = {}
): string {
  const scope = opts.scope ? ` ${opts.scope}` : "";
  if (at.basis === "stored") {
    const day = opts.dayNamed ? "that day" : `on ${formatFactDate(p.target.deadline)}`;
    return `our count${scope} stood at ${fmt(at.count)} ${day}`;
  }
  const day = opts.dayNamed ? "that day" : formatFactDate(p.target.deadline);
  return `we stored no count for ${day}; ${READ_BACK}, it comes to ${fmt(at.count)}${scope}`;
}

/** The airline's own count for a passed target's day, in front of ours:
 * "United said on Jan 19, 2027 that it had more than 850 aircraft with
 * Starlink on Dec 31, 2026; our count stood at 815 that day". Null until it is
 * entered (RolloutTargetDef.ownResult). From then on how far our count was
 * from the target goes unsaid: the airline has said how its own goal came
 * out, and "65 short" beside that reads as a verdict on it. */
function besideOwnResult(
  p: PassedTarget,
  at: DeadlineStanding,
  shortName: string,
  scope?: string
): string | null {
  const own = p.over ? p.target.ownResult : undefined;
  if (!own) return null;
  const said = `${shortName} said on ${formatFactDate(own.statedOn)} that it had ${own.words} with Starlink on ${formatFactDate(p.target.deadline)}`;
  return `${said}; ${countForDay(p, at, { dayNamed: true, scope })}`;
}

/**
 * The count for the day against the target: "our count stood at 807 on Dec
 * 31, 2026, 73 short of United's more than 880"; "…, against United's more
 * than 880" where the count had reached it; for a day with no stored count,
 * the read-back in its own words (countForDay). Null while the target's day
 * is still ahead, and where we hold no count for it.
 */
export function stoodAtDeadline(
  p: PassedTarget,
  shortName: string,
  opts: { dayNamed?: boolean; scope?: string } = {}
): string | null {
  const at = p.atDeadline;
  if (!at) return null;
  const own = besideOwnResult(p, at, shortName, opts.scope);
  if (own) return own;
  const quantity = targetQuantity(p, shortName);
  return `${countForDay(p, at, opts)}, ${
    at.short > 0 ? `${fmt(at.short)} short of ${quantity}` : `against ${quantity}`
  }`;
}

/** For a target short on its day and met since. Stored: "reached Feb 14,
 * 2027", or "reached since" where the stored days do not show the day. On a
 * read-back no day is given: "today's count has reached it". Beside the
 * airline's own figure it is said as our count's: "our count reached 880 on
 * Feb 14, 2027". Null for any other target. */
export function reachedSince(p: PassedTarget & { remaining: number }): string | null {
  const at = p.atDeadline;
  if (!at || at.short === 0 || p.remaining > 0) return null;
  if (p.target.ownResult) {
    const reached = `reached ${fmt(p.targetCount)}`;
    return at.basis === "stored" && at.reachedOn
      ? `our count ${reached} on ${formatFactDate(at.reachedOn)}`
      : `our count has ${reached} since`;
  }
  if (at.basis !== "stored") return "today's count has reached it";
  return at.reachedOn ? `reached ${formatFactDate(at.reachedOn)}` : "reached since";
}

/** The count's clause with what has happened since: a comma before "reached
 * …", a semicolon before a clause of its own. */
const withSince = (stood: string, since: string | null) =>
  since ? `${stood}${since.startsWith("reached") ? "," : ";"} ${since}` : stood;

const sentence = (words: string) => `${words.charAt(0).toUpperCase()}${words.slice(1)}.`;

/** The whole result as one sentence, for a row of its own: "Our count stood
 * at 804 on Dec 31, 2026, 76 short of United's more than 880, reached Jan 16,
 * 2027." Null with no count for the target's day. */
export function standingSentence(
  p: PassedTarget & { remaining: number },
  shortName: string
): string | null {
  const stood = stoodAtDeadline(p, shortName);
  return stood ? sentence(withSince(stood, reachedSince(p))) : null;
}

/** "by Dec 31, 2027" beside a target's day. Where the airline's own words
 * are stored (`statedWords`) and name only a year, the day is our reading of
 * them ("by 2027" read to its last day), so the year comes first and the day
 * is said as ours: "by 2027 (read as Dec 31, 2027)". Words that say "the end
 * of 2027" name the day themselves. It once read "counted
 * to Dec 2027", which beside a figure ("379 counted to Dec 2027") read as a
 * count so far, and after the day as "379 was counted to". `verb` replaces
 * "by" ("targeted by"). */
export function byDay(
  target: Pick<RolloutTargetDef, "statedWords" | "deadline">,
  day: string,
  verb = "by"
): string {
  const words = target.statedWords;
  if (!words || /\bend of 20\d\d\b/.test(words) || !target.deadline.endsWith("-12-31"))
    return `${verb} ${day}`;
  return `${verb} ${target.deadline.slice(0, 4)} (read as ${day})`;
}

/** "the end of 2027" for a year-end deadline, as the statements say it. */
export const deadlineWords = (deadline: string) =>
  deadline.endsWith("-12-31") ? `the end of ${deadline.slice(0, 4)}` : formatFactDate(deadline);

/** Our count for a passed target's day, for a sentence that has just named
 * the target: "our count stood at 804 on Dec 31, 2026, 76 short", then the
 * day it was reached where it has been since; a read-back in its own words.
 * Null with no count for that day. */
function stoodBeside(p: PassedTarget & { remaining: number }, shortName: string): string | null {
  const at = p.atDeadline;
  if (!at) return null;
  const since = reachedSince(p);
  const stood = besideOwnResult(p, at, shortName) ?? `${countForDay(p, at)}${shortBy(at.short)}`;
  return `${stood}${since ? ` (${since})` : ""}`;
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
  const stoodWhole = stoodBeside(whole, shortName);
  const first = whole.over
    ? `${shortName}'s target was ${finish}${stoodWhole ? `: ${stoodWhole}` : ""}.`
    : `${shortName}'s target is ${finish}${ahead
        .map((p) => `, with ${p.target.countWords} expected by ${deadlineWords(p.target.deadline)}`)
        .join("")}.`;
  const passed = interim
    .filter((p) => p.over)
    .map((p) => {
      const stood = stoodBeside(p, shortName);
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
 * It stands after the fact, which stays the airline's words as stated. With
 * no stored count for the day, the read-back in its own words.
 */
export function passedTargetNotes(
  targets: ReadonlyArray<PassedTarget & { remaining: number }>,
  shortName: string
): string[] {
  return targets.flatMap((p) => {
    if (!p.over || p.target.fractionSpans) return [];
    const stood = stoodAtDeadline(p, shortName, { scope: "for the whole fleet" });
    if (!stood) return [];
    const when = deadlineWords(p.target.deadline);
    return [sentence(`${when} has passed: ${withSince(stood, reachedSince(p))}`)];
  });
}

/**
 * Days after a stated count's day that a page's head may keep stating our
 * stored count for it: through 31 March for a year-end count. The airline's
 * own figure normally comes well before (United's fourth-quarter results in
 * January, its annual report in February), and a fact recording it ends the
 * head sooner (headStatesDay). Past a quarter our count for the day is a
 * quarter old and the next quarter's results are weeks away, so a title
 * naming it would be old news.
 */
const HEAD_DAYS_AFTER_DEADLINE = 90;

const DAY_MS = 86_400_000;

/** The first instant a head no longer states a stated count's day, UTC:
 * 1 Apr 2027 00:00 for 31 Dec 2026. */
export const headStatesUntilMs = (deadline: string) =>
  deadlineEndMs(deadline) + HEAD_DAYS_AFTER_DEADLINE * DAY_MS;

/**
 * Whether a page's head may state our stored count for this target's day at
 * `nowMs`: the airline has not given its own figure for the day (a fact in
 * its timeline with `figureFor`), and the backstop has not passed. After
 * either, the head goes back to its everyday words; the body keeps the day's
 * count as a dated record.
 */
export function headStatesDay(code: string, target: RolloutTargetDef, nowMs: number): boolean {
  if (nowMs >= headStatesUntilMs(target.deadline)) return false;
  return airlineFigureFor(code, target.label, nowMs) === null;
}

/**
 * The passed target a page's head states: of the airline's own stated counts
 * ("more than 880"), the latest whose day is over, whose count this site
 * stored on that day, and that neither the airline's own figure nor the
 * backstop has ended (headStatesDay). Null before the day is over, for a
 * share of the fleet (our arithmetic, not the airline's figure), and where no
 * row stands for the day: a read-back is said only in the page body, in its
 * own words, and the head keeps its everyday strings rather than guess.
 */
export function storedDeadlineTarget<T extends PassedTarget>(
  targets: readonly T[],
  code: string,
  nowMs: number
): T | null {
  const stored = targets.filter(
    (p) =>
      p.over &&
      !p.derived &&
      !p.target.fractionSpans &&
      p.target.countWords &&
      p.atDeadline?.basis === "stored" &&
      headStatesDay(code, p.target, nowMs)
  );
  return stored.reduce<T | null>(
    (latest, p) => (!latest || p.target.deadline > latest.target.deadline ? p : latest),
    null
  );
}

/**
 * The stored count for a passed target's day as a citation, for a line that
 * ends with the site's name: "802 United Airlines aircraft with Starlink on
 * Dec 31, 2026 (count stored at the end of that day, UTC), 78 short of
 * United's more than 880". The day is a UTC day, as every stored day is.
 * Null where the count for the day is not a stored one.
 */
export function citedStanding(p: PassedTarget, shortName: string, noun: string): string | null {
  const at = p.atDeadline;
  if (!at || at.basis !== "stored") return null;
  const quantity = targetQuantity(p, shortName);
  return `${fmt(at.count)} ${noun} with Starlink on ${formatFactDate(p.target.deadline)} (count stored at the end of that day, UTC), ${
    at.short > 0 ? `${fmt(at.short)} short of ${quantity}` : `against ${quantity}`
  }`;
}
