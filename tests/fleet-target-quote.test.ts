import { describe, expect, test } from "bun:test";
import { fleetTargetSentence } from "../src/airlines/content/fleet-target";
import { AIRLINES } from "../src/airlines/registry";
import { rolloutTargets } from "../src/airlines/targets";
import { deadlinePassed } from "../src/utils/deadline";

// The sentence as it stood before targets carried the airline's own words,
// kept here so a target without them is held to the same bytes.
function legacySentence(code: string, name: string, nowMs: number): string {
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

const CLOCKS = ["2026-12-12T12:00:00Z", "2028-01-02T12:00:00Z"].map((iso) => Date.parse(iso));

describe("fleetTargetSentence", () => {
  test("a target without stated words says what it always said", () => {
    const codes = Object.keys(AIRLINES).filter((code) => {
      const t = rolloutTargets(code).find((x) => x.fractionOfTracked === 1);
      return !t?.statedWords;
    });
    expect(codes).toContain("UA");
    for (const code of codes) {
      for (const now of CLOCKS) {
        expect(fleetTargetSentence(code, "Name", now)).toBe(legacySentence(code, "Name", now));
      }
    }
  });

  test("Alaska's sentence quotes Alaska's words and the day it said them", () => {
    const target = rolloutTargets("AS").find((t) => t.fractionOfTracked === 1);
    for (const now of CLOCKS) {
      const said = fleetTargetSentence("AS", "Alaska", now);
      expect(said).toContain(target?.statedWords as string);
      expect(said).toContain("Aug 20, 2025");
      expect(said).not.toContain("end of 2027");
    }
  });
});
