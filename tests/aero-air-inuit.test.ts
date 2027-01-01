/**
 * Aero (5E) and Air Inuit (3H), two small airlines that fly Starlink, and Air
 * Canada, where outlets report it and the airline doesn't name it. Aero is
 * never taken for Korea's Aero K (RF, EOK), which this site holds nothing on.
 */
import { describe, expect, test } from "bun:test";
import { hubFlightSpelling } from "../src/airlines/flight-number";
import { factsBySlug } from "../src/airlines/rollout-facts";
import { untrackedAirlineInfo } from "../src/airlines/untracked-airline";
import { resolveAirline } from "../src/api/airline-status";
import { factsHeadline } from "../src/components/airlines-page";

const entry = (slug: string) => {
  const e = factsBySlug(slug);
  if (!e) throw new Error(`no entry ${slug}`);
  return e;
};

describe("Aero", () => {
  test("its page names its city in the heading, the title and the list", () => {
    const aero = entry("aero");
    for (const line of [factsHeadline(aero), aero.title, aero.name]) {
      expect(line).toContain("Los Angeles");
    }
  });

  test("its codes answer as Aero, and Aero K's as nothing", () => {
    expect(hubFlightSpelling("BLK 12")).toBe("5E12");
    for (const typed of ["5E12", "5e 12", "BLK12"]) {
      expect(untrackedAirlineInfo(typed)?.airline, typed).toBe("Aero");
      expect(untrackedAirlineInfo(typed)?.summary, typed).toContain("Los Angeles");
    }
    for (const typed of ["RF512", "EOK512", "Aero K 512"]) {
      expect(untrackedAirlineInfo(typed), typed).toBeNull();
    }
  });

  test("an assistant asking by name gets Aero, never for Aero K or Aeromexico", () => {
    expect(resolveAirline("Aero")?.entry.slug).toBe("aero");
    expect(resolveAirline("5E")?.entry.slug).toBe("aero");
    expect(resolveAirline("Aero Mexico")?.entry.slug).toBe("aeromexico");
    for (const ask of ["Aero K", "AeroK", "Aero K Airlines", "RF"]) {
      expect(resolveAirline(ask), ask).toBeNull();
    }
  });
});

describe("Air Inuit", () => {
  test("a typed flight says which aircraft and route, and that no count is known", () => {
    for (const typed of ["3H705", "AIE705"]) {
      const info = untrackedAirlineInfo(typed);
      expect(info?.airline, typed).toBe("Air Inuit");
      expect(info?.lead).toContain("737-800 combi");
      expect(info?.lead).toContain("Kuujjuaq");
      expect(info?.lead).toContain("hasn't said how many");
    }
  });
});

describe("Air Canada", () => {
  test("every line about its Dash 8s says it is reported", () => {
    const ac = entry("air-canada");
    for (const line of [factsHeadline(ac), ac.title, ac.statusLabel, ac.summary]) {
      expect(line).toMatch(/Dash 8/);
      expect(line).toMatch(/report/i);
    }
  });

  test("a typed flight carries both halves: the reports, and that the airline doesn't name Starlink", () => {
    for (const typed of ["AC7900", "ACA7900"]) {
      const info = untrackedAirlineInfo(typed);
      expect(info?.lead, typed).toContain("outlets report Starlink");
      expect(info?.lead, typed).toContain("itself doesn't name it");
      expect(info?.lead, typed).toContain("None says how many");
      expect(info?.caveat, typed).toContain("not an answer for this flight");
    }
  });
});
