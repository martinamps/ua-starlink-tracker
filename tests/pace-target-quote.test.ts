import { describe, expect, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { rolloutTargets } from "../src/airlines/targets";
import { targetSentence } from "../src/components/outlook-copy";
import { shortDate } from "../src/components/ui/format";
import { FLEET, type PublishedTarget, typeOutlook } from "../src/outlook/pace";
import { publishedTargets } from "../src/outlook/published";

// The fleet-wide entries publishedTargets built before targets carried the
// airline's own words, kept here so a target without them is held to the
// same objects and the same sentence.
function legacyFleetWide(airline: string, family: string): PublishedTarget[] {
  const out: PublishedTarget[] = [];
  for (const t of rolloutTargets(airline)) {
    const base = { label: t.label, deadline: t.deadline, statedOn: t.statedOn, source: t.source };
    const yearEnd = t.deadline.match(/^(\d{4})-12-31$/)?.[1];
    if (t.fractionOfTracked === 1 && !t.fractionSpans && !t.statedFleet)
      out.push(yearEnd ? { ...base, says: `every aircraft by the end of ${yearEnd}` } : base);
    else if (family === FLEET && t.count !== undefined) out.push({ ...base, count: t.count });
  }
  return out;
}

const FAMILIES = [FLEET, "B737", "B787", "B777", "B767", "A321", "E175"];
const CLOCKS = [
  "2025-06-01T12:00:00Z",
  "2026-12-12T12:00:00Z",
  "2027-06-01T12:00:00Z",
  "2027-11-01T12:00:00Z",
  "2028-01-02T12:00:00Z",
].map((iso) => Date.parse(iso) / 1000);
const DAY = 86400;

const outlookAt = (now: number, family: string, published: readonly PublishedTarget[]) =>
  typeOutlook({
    family,
    equipped: 3,
    total: 400,
    installedAt: [200, 150, 120].map((d) => now - d * DAY),
    now,
    published,
  });

const quoted = (code: string) =>
  rolloutTargets(code).find((t) => t.fractionOfTracked === 1)?.statedWords;

describe("pace sentence and the airline's own words", () => {
  test("an airline without stated words keeps its targets and sentence byte for byte", () => {
    const codes = Object.keys(AIRLINES).filter((code) => !quoted(code));
    expect(codes).toContain("UA");
    for (const code of codes) {
      for (const family of FAMILIES) {
        const now = publishedTargets(code, family);
        const fleetWide = legacyFleetWide(code, family);
        // Family-only dates (United's widebody) come first and are untouched.
        expect(now.slice(now.length - fleetWide.length)).toEqual(fleetWide);
        for (const clock of CLOCKS) {
          const legacy = outlookAt(clock, family, [
            ...now.slice(0, now.length - fleetWide.length),
            ...fleetWide,
          ]);
          expect(targetSentence(outlookAt(clock, family, now), "Name")).toBe(
            targetSentence(legacy, "Name")
          );
        }
      }
    }
  });

  test("Alaska's sentence quotes Alaska, dated, and calls the deadline our reading", () => {
    const words = quoted("AS") as string;
    expect(words).toContain("by 2027");
    const target = rolloutTargets("AS").find((t) => t.fractionOfTracked === 1);
    for (const family of FAMILIES) {
      const published = publishedTargets("AS", family);
      expect(published.some((t) => t.says?.includes("end of 2027"))).toBe(false);
      const said = targetSentence(outlookAt(CLOCKS[1], family, published), "Alaska");
      expect(said).toBe(
        `On ${shortDate(target?.statedOn as string)}, Alaska said it planned to have "${words}"; counted to the end of 2027, that needs about ${said?.match(/about (\d+) a month/)?.[1]} a month from here.`
      );
      expect(said).toContain("Aug 20, 2025");
      expect(said).not.toContain("Alaska's target is");
    }
  });

  test("Alaska's sentence, like every other, ends with its deadline", () => {
    const late = CLOCKS[CLOCKS.length - 1];
    expect(
      targetSentence(outlookAt(late, "B737", publishedTargets("AS", "B737")), "Alaska")
    ).toBeNull();
  });
});
