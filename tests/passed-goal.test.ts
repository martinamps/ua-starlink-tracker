/**
 * A dated goal ("more than 200 by the end of 2026") reads as past once its
 * day is over, by the clock and not by a hand edit: every surface that prints
 * the fact prints after it what this file holds on the goal since. Here: the
 * rule itself at the edge of a day, and the facts file's goals as data (real
 * days, notes backed by the entry's own facts, and every current fact that
 * names a date of 2024 to 2026 ahead carrying one). The surfaces are in
 * passed-goal-surfaces.test.ts.
 */

import { describe, expect, test } from "bun:test";
import { NO_LATER_WORD, passedGoalNote, passedGoalSuffix } from "../src/airlines/fact-goal";
import {
  AIRLINE_FACTS,
  type FactGoal,
  type RolloutFact,
  factStamp,
  formatFactDate,
} from "../src/airlines/rollout-facts";

const at = (iso: string) => Date.parse(iso);
const goal = (...goals: FactGoal[]): Pick<RolloutFact, "goals" | "superseded"> => ({ goals });

describe("passedGoalNote", () => {
  test("a goal is ahead through the last second of its day, UTC, and past the second after", () => {
    const f = goal({ by: "2026-12-31" });
    expect(passedGoalNote(f, at("2026-12-31T23:59:59Z"))).toBeNull();
    expect(passedGoalNote(f, at("2027-01-01T00:00:00Z"))).toBe(NO_LATER_WORD);
  });

  test("a passed goal prints what is held since, in place of the default", () => {
    const f = goal({ by: "2026-10-31", since: "We hold no later count." });
    expect(passedGoalNote(f, at("2026-11-01T00:00:00Z"))).toBe("We hold no later count.");
  });

  test("one note a fact: each passed goal's words once, then the default once if any has none", () => {
    const f = goal(
      { by: "2026-10-31", since: "We hold no later count." },
      { by: "2026-12-31", since: "We hold no later count." },
      { by: "2027-03-31" },
      { by: "2027-12-20" }
    );
    expect(passedGoalNote(f, at("2026-12-01T00:00:00Z"))).toBe("We hold no later count.");
    expect(passedGoalNote(f, at("2027-01-01T00:00:00Z"))).toBe("We hold no later count.");
    expect(passedGoalNote(f, at("2027-04-01T00:00:00Z"))).toBe(
      `We hold no later count. ${NO_LATER_WORD}`
    );
  });

  test("a replaced fact gets no note: the fact that replaced it speaks", () => {
    const f = { goals: [{ by: "2026-01-31" }], superseded: true as const };
    expect(passedGoalNote(f, at("2027-01-01T00:00:00Z"))).toBeNull();
  });

  test("a fact with no goals gets nothing, and the suffix is empty when there is no note", () => {
    expect(passedGoalNote({}, at("2030-01-01T00:00:00Z"))).toBeNull();
    expect(passedGoalSuffix(goal({ by: "2026-12-31" }), at("2026-12-31T12:00:00Z"))).toBe("");
    expect(passedGoalSuffix(goal({ by: "2026-12-31" }), at("2027-01-01T12:00:00Z"))).toBe(
      ` ${NO_LATER_WORD}`
    );
  });
});

const withGoals = AIRLINE_FACTS.flatMap((entry) =>
  entry.facts.filter((f) => f.goals?.length).map((fact) => ({ entry, fact }))
);

describe("goals in the facts file", () => {
  test("there are goals to read, and every one is a real day", () => {
    expect(withGoals.length).toBeGreaterThan(0);
    for (const { entry, fact } of withGoals) {
      for (const g of fact.goals ?? []) {
        expect(g.by, entry.slug).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(new Date(`${g.by}T00:00:00Z`).toISOString().slice(0, 10), entry.slug).toBe(g.by);
      }
    }
  });

  test("no replaced fact carries a goal: it would never print", () => {
    for (const { entry, fact } of withGoals) {
      expect(fact.superseded, `${entry.slug}: ${fact.fact.slice(0, 60)}`).toBeFalsy();
    }
  });

  // `since` has no source link of its own, like the summary: every figure and
  // date in it must be one the entry's other facts already carry.
  test("every number in a goal's note is one the entry's other facts carry", () => {
    for (const { entry, fact } of withGoals) {
      const others = entry.facts.filter((f) => f !== fact);
      const backing = [
        ...others.map((f) => f.fact),
        ...others.map((f) => factStamp(f).date),
        ...others.map((f) => formatFactDate(factStamp(f).date)),
      ].join(" ");
      for (const g of fact.goals ?? []) {
        if (!g.since) continue;
        expect(g.since, entry.slug).toMatch(/\.$/);
        expect(g.since, entry.slug).not.toMatch(/https?:/);
        for (const n of g.since.match(/\d{2,}/g) ?? []) {
          expect(
            backing.includes(n),
            `${entry.slug}: "${n}" in a goal's note is in no other fact`
          ).toBe(true);
        }
      }
    }
  });

  // The guard that stops the next typed goal from going stale unnoticed. A
  // sentence that looks ahead ("expects", "planned", "due", "will") to a time
  // of 2024 to 2026 must say when that time is over. Later years are typed with
  // goals as they come in; this list grows when a year turns.
  const AHEAD =
    /\b(expect\w*|plan\w*|aim\w*|due|will|would|target\w*|on track|scheduled|hop\w+|set to|to follow|to be)\b/i;
  const NAMED =
    /\b(by|in|during|from|before|until|as of|later in|end of)\b[^.;]{0,40}?\b(2024|2025|2026)\b/i;
  /** Sentences that match and carry no goal on purpose, with the reason. */
  const NOT_GOALS: Record<string, { opens: string; why: string }[]> = {
    united: [{ opens: "", why: "United's tracked count says what came of each of its goals" }],
    alaska: [{ opens: "On Starlink-equipped Alaska", why: "a change of terms, not a goal" }],
    hawaiian: [{ opens: "On Starlink-equipped Hawaiian", why: "a change of terms, not a goal" }],
    lufthansa: [{ opens: "Austrian Airlines' first", why: "a flight that was scheduled, past" }],
    iberia: [{ opens: "IAG announced", why: "left for the owner's open Iberia pull request" }],
    "virgin-atlantic": [
      {
        opens: "Virgin Atlantic's Boeing 787",
        why: "left for the owner's open Virgin Atlantic pull request",
      },
    ],
    "jin-air": [{ opens: "", why: "left for the owner's open Jin Air pull request" }],
    turkish: [
      { opens: "Turkish Airlines announced plans", why: "a plan announced, no date ahead" },
    ],
  };

  test("a current fact that names a time of 2024 to 2026 ahead carries a goal for it", () => {
    const missing: string[] = [];
    for (const entry of AIRLINE_FACTS) {
      for (const fact of entry.facts) {
        if (fact.superseded || fact.goals?.length) continue;
        if (NOT_GOALS[entry.slug]?.some((n) => fact.fact.startsWith(n.opens))) continue;
        for (const sentence of fact.fact.split(/(?<=\.)\s+/)) {
          if (AHEAD.test(sentence) && NAMED.test(sentence))
            missing.push(`${entry.slug}: ${sentence}`);
        }
      }
    }
    expect(missing, "add `goals` to these facts, or a reason to NOT_GOALS").toEqual([]);
  });
});
