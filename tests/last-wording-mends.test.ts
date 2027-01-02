/**
 * The last wording faults parked by earlier looks: each page line says only
 * what its stored facts and code hold, at the edges the code reaches. Each
 * test here failed on main before the mend.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { AIRLINE_FACTS } from "../src/airlines/rollout-facts";
import { rolloutTargets } from "../src/airlines/targets";
import { RETIRED_CODE_NOTES } from "../src/airlines/untracked-airline";
import { factsHeadline } from "../src/components/airlines-page";
import { factsPageStage, factsStage } from "../src/components/atoms";
import { withUncalled } from "../src/components/install-rate-page";
import { byDay } from "../src/components/target-words";
import { createApp } from "../src/server/app";
import { computeInstallRate } from "../src/utils/install-rate";
import { bodyOf, elementAttrs, openSnapshot, readableText } from "./helpers";

const HUB = SITES.airline.canonicalHost;
const entry = (slug: string) => {
  const e = AIRLINE_FACTS.find((f) => f.slug === slug);
  if (!e) throw new Error(`no entry ${slug}`);
  return e;
};

describe("Alaska's pace page at its edges", () => {
  // Alaska's two targets, measured on its chart of Dec 1, 2026, with no pace
  // to carry: before the first target's day both are open; after it one is
  // over and keeps its own "Date passed" row.
  const stats = (now: string) =>
    computeInstallRate({
      daily: [
        { day: "2026-05-18", installs: 7 },
        { day: "2026-09-20", installs: 5 },
      ],
      equipped: 147,
      total: 390,
      targets: rolloutTargets("AS"),
      ownChart: { per: "Alaska", connected: 171, total: 379, asOf: "2026-12-01", pace: null },
      nowMs: Date.parse(now),
    });

  test("with every target open, none is called", () => {
    const s = stats("2026-12-09T12:00:00Z");
    expect(s.projections.every((p) => p.verdict === "no_data")).toBe(true);
    expect(withUncalled(" and", s)).toBe(" and no target is called yet");
  });

  test("once one target's day is over, only the one still ahead is said to be uncalled", () => {
    const s = stats("2027-01-15T12:00:00Z");
    expect(s.projections.map((p) => p.verdict).sort()).toEqual(["date_passed", "no_data"]);
    expect(withUncalled(", so", s)).toBe(", so no target still ahead is called yet");
  });

  test("with every target's day over, nothing is said of calling one", () => {
    const s = stats("2028-01-15T12:00:00Z");
    expect(s.projections.every((p) => p.verdict !== "no_data")).toBe(true);
    expect(withUncalled(" and", s)).toBe("");
  });

  test("words that name only a year give the year, and the day as our reading", () => {
    const whole = { statedWords: "all aircraft connected by 2027", deadline: "2027-12-31" };
    // Beside a figure, "379 counted to Dec 2027" read as a count so far.
    expect(byDay(whole, "Dec 2027")).toBe("by 2027 (read as Dec 2027)");
    expect(byDay(whole, "Dec 31, 2027", "targeted by")).toBe(
      "targeted by 2027 (read as Dec 31, 2027)"
    );
    for (const words of [byDay(whole, "Dec 2027"), byDay(whole, "Dec 31, 2027", "targeted by")])
      expect(words).not.toContain("counted to");
    const [half] = rolloutTargets("AS");
    expect(byDay(half, "Dec 31, 2026")).toBe("by Dec 31, 2026");
  });

  test("words that name the end of the year name the day themselves", () => {
    const [, whole] = rolloutTargets("AS");
    expect(whole.statedWords).toContain("by the end of 2027");
    expect(byDay(whole, "Dec 31, 2027")).toBe("by Dec 31, 2027");
  });
});

describe("hub facts", () => {
  const MONTHS =
    "January|February|March|April|May|June|July|August|September|October|November|December";
  const DAY_FIRST = new RegExp(`\\b\\d{1,2} (?:${MONTHS}) 20\\d\\d\\b`);

  test("a page's own words write dates month first, as the rest of the site does", () => {
    const misses: string[] = [];
    for (const e of AIRLINE_FACTS) {
      for (const text of [
        e.summary,
        e.statusLabel,
        e.headline ?? "",
        ...e.facts.map((f) => f.fact),
      ])
        if (DAY_FIRST.test(text)) misses.push(`${e.slug}: ${text.match(DAY_FIRST)?.[0]}`);
    }
    expect(misses).toEqual([]);
  });

  test("Southwest's headline says what Southwest's own results say: expected, in fall 2027", () => {
    const southwest = entry("southwest");
    const own = southwest.facts.find(
      (f) => f.source.by === "airline" && !f.superseded && f.fact.includes("results")
    );
    expect(own?.fact).toContain("expected to be complete in fall 2027");
    const head = factsHeadline(southwest);
    expect(head).toContain("Expected in Fall 2027");
    expect(head).not.toContain("Announced for");
  });

  test("ZIPAIR is not called complete without the aircraft it is true of", () => {
    const zipair = entry("zipair");
    expect(factsStage(zipair).label).toBe("Complete (first eight 787s)");
    expect(factsPageStage(zipair).label).toBe("Complete (first eight 787s)");
    expect(factsHeadline(zipair)).not.toMatch(/Rollout Complete|Whole Fleet/);
    expect(factsHeadline(zipair)).toContain("Most of Its 787s");
    expect(zipair.summary).toContain("May 2026 announcement");
    // The month is the one ZIPAIR announced the finish in, not a later repeat.
    const finished = zipair.facts.filter((f) => /finished|completed/.test(f.fact) && f.asOf);
    const first = finished.map((f) => f.asOf as string).sort()[0];
    expect(first?.slice(0, 7)).toBe("2026-05");
  });
});

describe("hub pages", () => {
  let app: ReturnType<typeof createApp>;
  beforeAll(() => {
    app = createApp(openSnapshot());
  });

  const notesOf = (html: string, id: string) =>
    JSON.parse(elementAttrs(html, id)["data-number-notes"]) as Record<string, string>;

  test("Hawaiian's hub box prints the retired-code note once: above the field, not again under the answer", async () => {
    const { text } = await bodyOf(app, "/airlines/hawaiian", HUB);
    expect(readableText(text)).toContain(RETIRED_CODE_NOTES.HA);
    expect(notesOf(text, "airline-check-flight").HA).toBeUndefined();
  });

  test("a box that prints no note keeps every note for the answer", async () => {
    const { text } = await bodyOf(app, "/airlines/virgin-atlantic", HUB);
    expect(notesOf(text, "airline-check-flight")).toEqual(RETIRED_CODE_NOTES);
  });

  test("ZIPAIR's row on /airlines and its hub page name the scope of its complete", async () => {
    for (const path of ["/airlines", "/airlines/zipair"]) {
      const { text } = await bodyOf(app, path, HUB);
      expect(readableText(text), path).toContain("Complete (first eight 787s)");
    }
  });

  test("WestJet's description in search is whole: it holds what the airline called its Wi-Fi", async () => {
    const { text } = await bodyOf(app, "/airlines/westjet", HUB);
    const description = text.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "";
    expect(description).toMatch(/^WestJet says its Wi-Fi presented by TELUS is on 100-plus 737s /);
    expect(description).toMatch(/its October 9, 2025 release called it powered by Starlink\.$/);
  });
});
