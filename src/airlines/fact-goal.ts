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
import type { RolloutFact } from "./rollout-facts";

/** Said where the entry holds nothing on a passed date. A statement about
 * this file, true while the goal carries no `since` and the fact is not
 * replaced. */
export const NO_LATER_WORD = "A date named here has passed, and we hold no later word on it.";

type Dated = Pick<RolloutFact, "goals" | "superseded">;

/** What follows the fact once a date it names is over: each passed goal's
 * `since`, in the order typed, then once that nothing later is held where a
 * passed goal has none. Null before the first date, and for a fact that
 * names none. A replaced fact gets none: the line that names its replacement
 * already says what is held since. */
export function passedGoalNote(fact: Dated, nowMs: number = Date.now()): string | null {
  if (fact.superseded) return null;
  const passed = (fact.goals ?? []).filter((g) => deadlinePassed(g.by, nowMs));
  if (passed.length === 0) return null;
  const held = [...new Set(passed.flatMap((g) => (g.since ? [g.since] : [])))];
  return [...held, ...(passed.some((g) => !g.since) ? [NO_LATER_WORD] : [])].join(" ");
}

/** The note with a leading space, for a line of text that ends with the
 * fact's source; empty where there is none. */
export function passedGoalSuffix(fact: Dated, nowMs: number = Date.now()): string {
  const note = passedGoalNote(fact, nowMs);
  return note ? ` ${note}` : "";
}
