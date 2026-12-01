/**
 * ageLabel never reads younger than the read. It used to count 24-hour blocks
 * and call them "today" and "yesterday": a read 47.7 h old said "yesterday",
 * which a traveller takes as one calendar day back when it may be two, and a
 * read 20 h old at 06:00 said "today" when it was made the evening before.
 * No calendar word is true without a zone, so it now counts hours under two
 * days and whole days after, each floored.
 */
import { describe, expect, test } from "bun:test";
import { ageLabel } from "../src/components/ui/format";

const HOUR = 3600;
const now = Date.parse("2026-11-30T14:00:00Z") / 1000;
const aged = (hours: number) => ageLabel(now - hours * HOUR, now);

describe("ageLabel", () => {
  test("at the edges of a day and two", () => {
    expect(aged(23.9)).toBe("23 hours ago");
    expect(aged(24.1)).toBe("24 hours ago");
    expect(aged(47.7)).toBe("47 hours ago");
    expect(aged(49)).toBe("2 days ago");
    expect(aged(24 * 5 + 3)).toBe("5 days ago");
  });

  test("under an hour, and a read stamped after now", () => {
    expect(aged(0.5)).toBe("under an hour ago");
    expect(aged(-0.2)).toBe("under an hour ago");
    expect(aged(1)).toBe("1 hour ago");
  });

  test("across midnight: a read from the evening before is not today's", () => {
    const at = Date.parse("2026-11-29T22:30:00Z") / 1000;
    const morning = Date.parse("2026-11-30T06:00:00Z") / 1000;
    expect(ageLabel(at, morning)).toBe("7 hours ago");
    const twoNightsBack = Date.parse("2026-11-28T23:50:00Z") / 1000;
    expect(ageLabel(twoNightsBack, morning)).toBe("30 hours ago");
  });

  test("never names a calendar day, and never a smaller age than the read's", () => {
    for (let h = 0; h <= 24 * 9; h += 0.25) {
      const label = aged(h);
      expect(label).not.toMatch(/today|yesterday/);
      const m = label.match(/^(\d+) (hour|day)s? ago$/);
      if (!m) {
        expect(label).toBe("under an hour ago");
        expect(h).toBeLessThan(1);
        continue;
      }
      const said = Number(m[1]) * (m[2] === "day" ? 24 : 1);
      expect(said).toBeLessThanOrEqual(h);
      expect(h - said).toBeLessThan(m[2] === "day" ? 24 : 1);
    }
  });
});
