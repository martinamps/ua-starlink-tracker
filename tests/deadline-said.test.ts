import { afterEach, describe, expect, test } from "bun:test";
import { fleetTargetSentence } from "../src/airlines/content/fleet-target";
import { rolloutTargets } from "../src/airlines/targets";
import { targetSentence } from "../src/components/outlook-copy";
import { statedTargetsAnswer } from "../src/components/target-words";
import { typeOutlook } from "../src/outlook/pace";
import { publishedTargets } from "../src/outlook/published";
import { at, unitedAt, unitedHtml, unitedPage } from "./target-fixture";

// An airline may give a finish date that is no year's end ("mid-2028"). The
// deadline is then our reading of its words, and no page may name that day, or
// the year's end, as the airline's.
const whole = () => {
  const target = rolloutTargets("UA").find((t) => t.fractionOfTracked === 1);
  if (!target) throw new Error("United has no whole-fleet target");
  return target;
};
const stored = { ...whole() };
const enter = () => Object.assign(whole(), { deadline: "2028-06-30", deadlineSaid: "mid-2028" });
afterEach(() => {
  const target = whole();
  target.deadline = stored.deadline;
  target.deadlineSaid = stored.deadlineSaid;
});

const BEFORE = at("2027-01-20T12:00:00Z");
const AFTER = at("2028-07-02T12:00:00Z");

describe("a finish date in the airline's own words", () => {
  test("the home sentence says the words, keeps the types left out, and turns to the past", () => {
    enter();
    expect(fleetTargetSentence("UA", "United", BEFORE)).toBe(
      "United plans to finish the rollout by mid-2028. The ERJ-145s are not expected to be part of it."
    );
    expect(fleetTargetSentence("UA", "United", AFTER)).toStartWith(
      "United planned to finish the rollout by mid-2028. The ERJ-145s were"
    );
  });

  test("the home answer says the words on both sides of the day", () => {
    enter();
    expect(statedTargetsAnswer(unitedAt(BEFORE).projections, "United")).toStartWith(
      "United's target is to finish the rollout by mid-2028"
    );
    expect(statedTargetsAnswer(unitedAt(AFTER).projections, "United")).toStartWith(
      "United's target was to finish the rollout by mid-2028"
    );
  });

  test("the pace page gives the day only as our reading", () => {
    enter();
    for (const clock of [BEFORE, AFTER]) {
      const page = unitedPage(clock);
      expect(page).toContain("mid-2028 (read as Jun 30, 2028)");
      const unread = `${page} ${unitedHtml(clock)}`.replace(/\(read as Jun (30, )?2028\)/g, "");
      expect(unread).not.toMatch(/\bby (Jun 30, 2028|June 30, 2028|Jun 2028|the end of 2028)/);
    }
  });

  test("a type page's sentence says the words", () => {
    enter();
    const now = BEFORE / 1000;
    const outlook = typeOutlook({
      family: "B737",
      equipped: 3,
      total: 400,
      installedAt: [200, 150, 120].map((days) => now - days * 86_400),
      now,
      published: publishedTargets("UA", "B737"),
    });
    expect(targetSentence(outlook, "United")).toStartWith(
      "United's target is every aircraft by mid-2028 (stated "
    );
  });
});
