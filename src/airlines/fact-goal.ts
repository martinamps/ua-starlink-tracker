/**
 * A typed fact whose goal date has passed, said so by the clock.
 *
 * rollout-facts.ts holds an airline's goal in the words of the day it was
 * given, and nothing there moved when the day went by: on December 4, 2026
 * a Vueling lookup still answered "Not yet" beside "the first aircraft due to
 * go live in early 2026", and 36 more such sentences were due to pass on
 * January 1. A fact that names such a date now carries it (`goals`), and
 * from the day after, each surface that prints the fact prints this note
 * after it: what the entry holds since, or that it holds nothing later.
 *
 * The note is this site's, never the source's, so it follows the fact's
 * source line and is not part of the cited words. Pure but for the default
 * clock.
 */

import { deadlinePassed } from "../utils/deadline";
import { AIRLINES } from "./registry";
import { type FactGoal, type RolloutFact, ownFigureSaid } from "./rollout-facts";
import { rolloutTargets } from "./targets";

/** Said where the entry holds nothing on a passed date. A statement about
 * this file, true while the goal carries no `since` and the fact is not
 * replaced. */
export const NO_LATER_WORD = "A date named here has passed, and we hold no later word on it.";

type Dated = Pick<RolloutFact, "goals" | "superseded">;

/** The airline's own figure for a goal that is one of its stated counts, once
 * it has given one: "United said on Jan 19, 2027 that it had …". */
function ownFigure({ by, count }: FactGoal, nowMs: number): string | null {
  if (!count) return null;
  const own = rolloutTargets(count.code, nowMs).find((t) => t.label === count.target)?.ownResult;
  return own ? ownFigureSaid(AIRLINES[count.code].shortName, own, by) : null;
}

/** What follows the fact once a date it names is over: for each passed goal
 * the airline's own figure, else its `since`, in the order typed, then once
 * that nothing later is held where a passed goal has neither. Null before the
 * first date, and for a fact that names none. A replaced fact gets none: the
 * line that names its replacement already says what is held since. A figure
 * that `after`, the text printed right behind the note, gives too is left to
 * it. */
export function passedGoalNote(fact: Dated, nowMs: number = Date.now(), after = ""): string | null {
  if (fact.superseded) return null;
  const passed = (fact.goals ?? []).filter((g) => deadlinePassed(g.by, nowMs));
  if (passed.length === 0) return null;
  const words = passed.flatMap((g) => {
    const said = ownFigure(g, nowMs);
    if (said) return after.includes(said) ? [] : [`${said}.`];
    return g.since ? [g.since] : [];
  });
  const unsaid = passed.some((g) => !g.since && !ownFigure(g, nowMs));
  return [...new Set(words), ...(unsaid ? [NO_LATER_WORD] : [])].join(" ") || null;
}

/** The note with a leading space, for a line of text that ends with the
 * fact's source; empty where there is none. */
export function passedGoalSuffix(fact: Dated, nowMs: number = Date.now(), after = ""): string {
  const note = passedGoalNote(fact, nowMs, after);
  return note ? ` ${note}` : "";
}
