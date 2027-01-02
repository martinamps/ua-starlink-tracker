/**
 * The airline's own count for a passed target's day, beside ours. From 1 Jan
 * 2027 our pages say that our count stood some way short of United's "more
 * than 880". Once United gives its own figure for that day, each of them has
 * to give it too, or ours stands alone as if United had never answered. It is
 * entered in one place, a fact on United's timeline. The figure here is made
 * up, entered the same way, and taken out again after each test.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import {
  AIRLINE_FACTS,
  ROLLOUT_TIMELINES,
  type TimelineTarget,
} from "../src/airlines/rollout-facts";
import { airlinesWithTargetEntry, rolloutTargets } from "../src/airlines/targets";
import { passedTargetNotes, statedTargetsAnswer } from "../src/components/target-words";
import { passedTargetLine } from "../src/components/timeline-page";
import TimelinePage from "../src/components/timeline-page";
import { recordDayCounts } from "../src/database/day-counts";
import { createReaderFactory } from "../src/database/reader";
import { recordYearClose } from "../src/database/year-close";
import { createApp } from "../src/server/app";
import { seedYear } from "./fixtures/year";
import { bodyOf, makeFreshDb, mcpDirect, readableText, toolText } from "./helpers";
import {
  CLOCKS,
  beforeUnitedAnswers,
  enterUnitedFigure,
  plain,
  unitedAt,
  unitedHtml,
  unitedPage,
} from "./target-fixture";

const YEAR_END = "More than 880 aircraft equipped";
const SAID =
  "United said on Jan 19, 2027 that it had more than 850 aircraft with Starlink on Dec 31, 2026; our count";
const VERDICT = /\b(missed|failed|fell short|met its|beat)\b/i;
const row = ROLLOUT_TIMELINES.UA?.targets.find((t) => t.counted === YEAR_END) as TimelineTarget;
const united = (clock: number) => unitedAt(clock).projections;

/** Each surface's words for the passed target, at a clock. */
const surfaces = (clock: number): Record<string, string> => ({
  home: statedTargetsAnswer(united(clock), "United") ?? "",
  "type page": passedTargetNotes(united(clock), "United").join(" "),
  timeline: passedTargetLine(row, unitedAt(clock), "United"),
  "pace page": unitedPage(clock),
});

describe("with United's own figure for the day entered", () => {
  beforeUnitedAnswers();
  let takeOut: () => void;
  beforeEach(() => {
    takeOut = enterUnitedFigure();
  });
  afterEach(() => takeOut());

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
    const { projections } = unitedAt(CLOCKS.feb1, 2, { stored: false });
    expect(statedTargetsAnswer(projections, "United")).toContain(
      "on Dec 31, 2026; we stored no count for that day; read back from today's list by listing date, it comes to 804."
    );
  });

  test("the pace page says whose count what is left is, why the two can differ, and where United said it", () => {
    const page = unitedPage(CLOCKS.feb1);
    expect(page).toMatch(/\d+ to go now by our count · our count reaches it /);
    // Ours has been the higher of the two as well: the reason names no side.
    expect(page).toContain("so our count and United's can differ on the same day.");
    expect(page).not.toContain("can run behind United's");
    expect(page).toContain("United's figure for the day: Jan 19, 2027 · United's test release");
  });

  // An attribute, so no test that reads a page's text sees it.
  test("the chart's spoken summary gives United's figure, and no distance from the target", () => {
    for (const after of [2, 5]) {
      const html = unitedHtml(CLOCKS.feb1, after).replace(/&#x27;/g, "'");
      const spoken = [...html.matchAll(/aria-label="([^"]*)"/g)]
        .map((m) => m[1] as string)
        .filter((l) => l.includes("targeted by Dec 31, 2026"));
      expect(spoken).toHaveLength(1);
      expect(spoken[0]).toContain(
        "United Airlines said on Jan 19, 2027 that it had more than 850 aircraft with Starlink on Dec 31, 2026; our count stood at 802 that day"
      );
      expect(spoken[0]).not.toMatch(/\d+ short/);
      // Ours getting there is said as ours, whether it has or is to come.
      expect(spoken[0]).toMatch(
        after === 5 ? /our count reached 880 on / : /our count reaches 880 /
      );
    }
  });

  test("our count getting there later puts no label on United's goal", () => {
    expect(unitedPage(CLOCKS.feb1, 5)).toContain("our count reached 880 on Jan 16, 2027");
    expect(unitedPage(CLOCKS.feb1, 5)).not.toContain("Reached after its date");
  });

  test("before the day United gives it, it changes no word", () => {
    const eve = Date.parse("2027-01-18T23:59:59Z");
    const entered = surfaces(eve);
    takeOut();
    expect(surfaces(eve)).toEqual(entered);
  });
});

describe("before it is entered", () => {
  beforeUnitedAnswers();

  test("no page speaks of a figure of United's for the day", () => {
    for (const [name, words] of Object.entries(surfaces(CLOCKS.feb1))) {
      expect(words, name).not.toContain("United said on");
      expect(words, name).not.toContain("by our count");
      expect(words, name).toContain("78 short");
    }
  });
});

/** The site as served on 20 Jan 2027, over a year that closed below 880. */
describe("served, with and without United's figure", () => {
  beforeUnitedAnswers();

  const UA = SITES.united.canonicalHost;
  const HUB = SITES.airline.canonicalHost;
  const NONE_HELD =
    "We hold no statement from United of how many aircraft had Starlink at the end of 2026.";
  const SAID_ALONE =
    "United said on Jan 19, 2027 that it had more than 850 aircraft with Starlink on Dec 31, 2026";
  let db: Database;
  let takeOut = () => {};
  beforeEach(() => {
    setSystemTime(new Date("2026-12-31T23:56:00Z"));
    db = makeFreshDb();
    seedYear(db);
    recordDayCounts(db);
    recordYearClose(db);
    setSystemTime(new Date("2027-01-20T12:00:00Z"));
  });
  afterEach(() => {
    takeOut();
    takeOut = () => {};
    db.close();
    setSystemTime();
  });
  const html = async (path: string, host = UA) => {
    const res = await bodyOf(createApp(db), path, host);
    expect(res.status, path).toBe(200);
    return readableText(res.text.replace(/<!-- -->/g, ""));
  };
  const text = async (path: string, host = UA) => plain(await html(path, host));
  const statusTool = async () =>
    toolText(
      await mcpDirect("ALL", createReaderFactory(db), "tools/call", {
        name: "get_airline_starlink_status",
        arguments: { airline: "United" },
      })
    ).text;

  test("the year's page and its December page link where United said it, not only where it set the goal", async () => {
    takeOut = enterUnitedFigure();
    const year = await html("/timeline/2026");
    const links = [...year.slice(year.indexOf(SAID_ALONE)).matchAll(/href="(https:[^"]+)"/g)].map(
      (m) => m[1]
    );
    const goal = rolloutTargets("UA").find((t) => t.label === YEAR_END)?.source.url;
    expect(links.slice(0, 2)).toEqual(["https://example.com/test", goal]);

    for (const path of ["/timeline/2026-12", "/timeline"]) {
      expect(await text(path), path).toContain(
        "United's figure for the day: Jan 19, 2027 · United's test release"
      );
    }
  });

  test("the note that we hold no such statement gives way to it, by the one entry", async () => {
    const surfaces = async () => ({
      "hub airline page": await text("/airlines/united", HUB),
      "hub timeline": await text("/timeline", HUB),
      "status tool": await statusTool(),
      "type page": await text("/fleet/a320"),
    });
    for (const [name, words] of Object.entries(await surfaces())) {
      expect(words, name).toContain(NONE_HELD);
    }
    takeOut = enterUnitedFigure();
    for (const [name, words] of Object.entries(await surfaces())) {
      expect(words, name).not.toContain(NONE_HELD);
      expect(words, name).toContain(SAID_ALONE);
    }
  });

  test("a type page, which also gives our count for the day, says it once in each place", async () => {
    takeOut = enterUnitedFigure();
    const page = await text("/fleet/a320");
    const fact = "and the whole fleet by the end of 2027.";
    const places = page.split(fact).slice(1);
    expect(places.length).toBeGreaterThan(1);
    for (const after of places) expect(after.split(SAID_ALONE).length - 1).toBe(1);
  });

  test("the home page says that the two counts can differ, and not which is the higher", async () => {
    const home = await text("/");
    expect(home).toContain(
      "Our count of planes with Starlink and United's can also differ on the same day:"
    );
    expect(home).not.toMatch(/run behind United's/);
  });
});

test("every stated count is a dated goal of the airline's, which names it", () => {
  // A goal that does not name its count would go on saying that we hold no
  // statement once the airline's figure is entered.
  const goals = AIRLINE_FACTS.flatMap((e) =>
    e.facts.flatMap((f) => (f.goals ?? []).map((g) => ({ code: e.trackedCode, ...g })))
  );
  for (const code of airlinesWithTargetEntry()) {
    for (const t of rolloutTargets(code).filter((t) => t.countWords)) {
      const named = goals.filter((g) => g.count?.code === code && g.count.target === t.label);
      expect(named.length, `${code} ${t.label}`).toBeGreaterThan(0);
      for (const g of named) expect([g.code, g.by], t.label).toEqual([code, t.deadline]);
    }
  }
  for (const { count } of goals) {
    if (!count) continue;
    const target = rolloutTargets(count.code).find((t) => t.label === count.target);
    expect(target?.countWords, count.target).toBeDefined();
  }
});

test("a fact that gives an airline's own figure names one of its stated counts, after its day", () => {
  for (const [code, timeline] of Object.entries(ROLLOUT_TIMELINES)) {
    for (const m of timeline?.milestones ?? []) {
      if (m.figureFor === undefined) continue;
      const { target: label, words } = m.figureFor;
      const target = rolloutTargets(code).find((t) => t.label === label);
      // The count as the fact itself words it, so the two cannot drift apart.
      expect(m.fact, `${code} ${m.date}`).toContain(words);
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
