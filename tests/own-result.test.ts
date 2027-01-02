/**
 * The airline's own count for a passed target's day, beside ours. From 1 Jan
 * 2027 six pages say that our count stood some way short of United's "more
 * than 880". Once United gives its own figure for that day, each of them has
 * to give it too, or ours stands alone as if United had never answered. The
 * figure here is made up, and taken out again after each test.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import { ROLLOUT_TIMELINES, type TimelineTarget } from "../src/airlines/rollout-facts";
import {
  type RolloutTargetDef,
  airlinesWithTargetEntry,
  rolloutTargets,
} from "../src/airlines/targets";
import { passedTargetNotes, statedTargetsAnswer } from "../src/components/target-words";
import { passedTargetLine } from "../src/components/timeline-page";
import TimelinePage from "../src/components/timeline-page";
import { CLOCKS, plain, unitedAt, unitedPage } from "./target-fixture";

const yearEnd = rolloutTargets("UA").find(
  (t) => t.countWords && t.deadline === "2026-12-31"
) as RolloutTargetDef;
const SAID =
  "United said on Jan 19, 2027 that it had more than 850 aircraft with Starlink on Dec 31, 2026; our count";
const VERDICT = /\b(missed|failed|fell short|met its|beat)\b/i;
const row = ROLLOUT_TIMELINES.UA?.targets.find(
  (t) => t.counted === yearEnd.label
) as TimelineTarget;
const united = (clock: number) => unitedAt(clock).projections;

/** Each surface's words for the passed target, at a clock. */
const surfaces = (clock: number): Record<string, string> => ({
  home: statedTargetsAnswer(united(clock), "United") ?? "",
  "type page": passedTargetNotes(united(clock), "United").join(" "),
  timeline: passedTargetLine(row, unitedAt(clock), "United"),
  "pace page": unitedPage(clock),
});

describe("with United's own figure for the day entered", () => {
  let held: RolloutTargetDef["ownResult"];
  beforeEach(() => {
    held = yearEnd.ownResult;
    yearEnd.ownResult = {
      words: "more than 850 aircraft",
      statedOn: "2027-01-19",
      source: { title: "test", url: "https://example.com/test" },
    };
  });
  afterEach(() => {
    yearEnd.ownResult = held;
  });

  test("every page that gives our count gives United's in front of it, once, and ranks neither", () => {
    for (const [name, words] of Object.entries(surfaces(CLOCKS.feb1))) {
      expect(words.split(SAID).length - 1, name).toBe(1);
      expect(words, name).toMatch(/stood at 802 that day/);
      // "78 short" beside United's own figure would read as a verdict on it.
      expect(words, name).not.toContain("78 short");
      expect(words, name).not.toMatch(VERDICT);
    }
  });

  test("our count getting there later is said as our count's", () => {
    const words = statedTargetsAnswer(unitedAt(CLOCKS.feb1, 5).projections, "United");
    expect(words).toContain(
      "our count stood at 802 that day (our count reached 880 on Jan 16, 2027)."
    );
  });

  test("with no count stored for the day, the read-back keeps its own words", () => {
    const { projections } = unitedAt(CLOCKS.jan1, 2, { stored: false });
    expect(statedTargetsAnswer(projections, "United")).toContain(
      "on Dec 31, 2026; we stored no count for that day; read back from today's list by listing date, it comes to 804."
    );
  });

  test("the pace page says whose count what is left is, why the two can differ, and where United said it", () => {
    const page = unitedPage(CLOCKS.jan1);
    expect(page).toMatch(/\d+ to go now by our count · our count reaches it /);
    expect(page).toContain("so our count can run behind United's.");
    expect(page).toContain("United's figure for the day: Jan 19, 2027 · test");
  });

  test("while the target's day is ahead it changes no word", () => {
    const ahead = surfaces(CLOCKS.dec28);
    yearEnd.ownResult = undefined;
    expect(surfaces(CLOCKS.dec28)).toEqual(ahead);
  });
});

test("before it is entered, no page speaks of a figure of United's for the day", () => {
  const held = yearEnd.ownResult;
  yearEnd.ownResult = undefined;
  try {
    for (const [name, words] of Object.entries(surfaces(CLOCKS.feb1))) {
      expect(words, name).not.toContain("United said on");
      expect(words, name).not.toContain("by our count");
      expect(words, name).toContain("78 short");
    }
  } finally {
    yearEnd.ownResult = held;
  }
});

test("a result and its timeline fact are entered together, after the target's day", () => {
  for (const code of airlinesWithTargetEntry()) {
    const milestones = (ROLLOUT_TIMELINES as Record<string, (typeof ROLLOUT_TIMELINES)["UA"]>)[code]
      ?.milestones;
    for (const t of rolloutTargets(code)) {
      const fact = milestones?.find((m) => m.figureFor === t.label);
      expect(fact?.date, `${code} ${t.label}`).toBe(t.ownResult?.statedOn);
      if (t.ownResult) expect(t.ownResult.statedOn > t.deadline, `${code} ${t.label}`).toBe(true);
    }
  }
});

test("a fact that gives an airline's own figure names one of its stated counts, after its day", () => {
  for (const [code, timeline] of Object.entries(ROLLOUT_TIMELINES)) {
    for (const m of timeline?.milestones ?? []) {
      if (m.figureFor === undefined) continue;
      const target = rolloutTargets(code).find((t) => t.label === m.figureFor);
      expect(target?.countWords, `${code} ${m.date}`).toBeDefined();
      expect(m.date, `${code} ${m.date}`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(m.date > (target?.deadline ?? "9999"), `${code} ${m.date}`).toBe(true);
    }
  }
});

describe("a passed row about a part of the fleet", () => {
  const widebodies = ROLLOUT_TIMELINES.UA?.targets.find((t) => t.part) as TimelineTarget;
  const page = (partCount?: (t: TimelineTarget) => number | null) =>
    plain(
      renderToStaticMarkup(
        React.createElement(TimelinePage, {
          site: SITES.united,
          stats: unitedAt(CLOCKS.jan1),
          asOfDate: "a set day",
          accent: "#0b5",
          partCount,
        })
      )
    );

  test("gives the count of the list stored that day", () => {
    expect(widebodies.by).toBe("2026-12-31");
    expect(page((t) => (t.part ? 16 : null))).toContain(
      "Nearly 60 widebodies. Our count of widebodies with Starlink stood at 16 on Dec 31, 2026."
    );
  });

  test("says that we hold none where no list was stored", () => {
    for (const none of [undefined, () => null]) {
      expect(page(none)).toContain(
        "Nearly 60 widebodies. We hold no count of our own for this target."
      );
    }
  });
});
