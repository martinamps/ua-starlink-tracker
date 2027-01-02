/**
 * /timeline's stated targets at set clocks. Each row once had its date in
 * words alone ("End of 2026"), so nothing could tell when it was over and
 * "What's next" would have listed it for good. Each now carries the last day
 * its words cover, and leaves "What's next" the instant that day is over.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import { rolloutTimeline } from "../src/airlines/rollout-facts";
import { rolloutTargets } from "../src/airlines/targets";
import TimelinePage from "../src/components/timeline-page";
import { createApp } from "../src/server/app";
import { deadlinePassed } from "../src/utils/deadline";
import { bodyOf, openSnapshot } from "./helpers";
import { CLOCKS, beforeUnitedAnswers, plain, unitedAt } from "./target-fixture";

beforeUnitedAnswers();

const targets = rolloutTimeline("UA")?.targets ?? [];
const NEXT = "What's next";
const PASSED = "Target dates that have passed";
const NONE = "We hold no count of our own for this target.";

const asSent = (html: string) => html.replace(/<!-- -->/g, "").replace(/&#x27;/g, "'");

/** The page's two target sections as markup; "" for one that is not drawn. */
function sections(html: string): { next: string; passed: string } {
  const cut = (title: string) => {
    const from = html.indexOf(`>${title}</h2>`);
    if (from < 0) return "";
    const end = html.indexOf("<h2", from + 1);
    return html.slice(from, end < 0 ? undefined : end);
  };
  return { next: cut(NEXT), passed: cut(PASSED) };
}

const drawn = (clock: number, after = 2, opts: { stored?: boolean } = {}) =>
  asSent(
    renderToStaticMarkup(
      React.createElement(TimelinePage, {
        site: SITES.united,
        stats: unitedAt(clock, after, opts),
        asOfDate: "a set day",
        accent: "#0b5",
      })
    )
  );

/** The rows of a section: each target's machine date and its words. */
const rows = (section: string) =>
  [...section.matchAll(/<time dateTime="([\d-]+)"[^>]*>([^<]+)<\/time>/g)].map((m) => ({
    by: m[1],
    when: m[2],
  }));

describe("every stated date on the timeline is a day a machine can read", () => {
  test("the fixture is United's real list", () => {
    expect(targets.length).toBeGreaterThan(2);
  });

  test("each row's day is the last day its words cover, and the rows are in date order", () => {
    for (const t of targets) {
      expect(t.by, t.fact).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(`${t.by}T00:00:00Z`)), t.fact).toBe(false);
      const yearEnd = t.when.match(/^End of (\d{4})$/)?.[1];
      if (yearEnd) expect(t.by, t.fact).toBe(`${yearEnd}-12-31`);
      // Whatever the words, they name the year the day falls in.
      expect(t.when, t.fact).toContain(t.by.slice(0, 4));
    }
    const days = targets.map((t) => t.by);
    expect([...days].sort()).toEqual(days);
  });

  test("a row we count toward names a stated target due that same day", () => {
    const counted = targets.filter((t) => t.counted);
    expect(counted.length).toBeGreaterThan(0);
    for (const t of counted) {
      const def = rolloutTargets("UA").find((d) => d.label === t.counted);
      expect(def?.deadline, t.fact).toBe(t.by);
    }
  });
});

describe("a passed target leaves What's next", () => {
  afterEach(() => setSystemTime());
  test("to the end of 31 Dec 2026 every row is still ahead", () => {
    const { next, passed } = sections(drawn(CLOCKS.dec31late));
    expect(rows(next).map((r) => r.by)).toEqual(targets.map((t) => t.by));
    expect(passed).toBe("");
  });

  test("the instant after, the three 2026 rows have moved, each with what we hold", () => {
    const { next, passed } = sections(drawn(CLOCKS.jan1));
    expect(rows(next).map((r) => r.by)).toEqual(["2027-06-01", "2027-09-22", "2027-12-31"]);
    expect(rows(passed).map((r) => r.by)).toEqual(["2026-12-31", "2026-12-31", "2026-12-31"]);
    const text = plain(passed);
    expect(text).toContain(
      "More than 880 aircraft equipped with Starlink. Our count stood at 802 on Dec 31, 2026, 78 short of United's more than 880."
    );
    expect(text).toContain("the count we stored at the end of its day is beside it");
    // The two we do not count: said so, with no figure made up for them.
    expect(text.split(NONE).length - 1).toBe(2);
    expect(text).not.toMatch(/missed|behind|failed|not met/i);
    expect(plain(next)).not.toContain("End of 2026");
  });

  test("met after its day: the row says when", () => {
    const text = plain(sections(drawn(CLOCKS.feb1, 5)).passed);
    expect(text).toContain(
      "Our count stood at 802 on Dec 31, 2026, 78 short of United's more than 880; our count reached 880 on Jan 16, 2027."
    );
  });

  test("with no count stored for the day: the read-back with its basis, never 'stood at'", () => {
    const text = plain(sections(drawn(CLOCKS.jan1, 2, { stored: false })).passed);
    expect(text).toContain(
      "More than 880 aircraft equipped with Starlink. We stored no count for Dec 31, 2026; read back from today's list by listing date, it comes to 804, 76 short of United's more than 880."
    );
    expect(text).not.toMatch(/stood at/i);
    expect(text.split(NONE).length - 1).toBe(2);
    expect(plain(sections(drawn(CLOCKS.feb1, 5, { stored: false })).passed)).toContain(
      "76 short of United's more than 880; today's count has reached it."
    );
  });

  test("with every date over there is no What's next, and the plan's caveat stays on the page", () => {
    const before = plain(sections(drawn(CLOCKS.dec4)).next);
    const caveat = before.match(/[^.]*ERJ-145[^.]*\./)?.[0];
    expect(caveat).toBeDefined();
    const html = drawn(CLOCKS.y2028);
    const { next, passed } = sections(html);
    expect(next).toBe("");
    expect(rows(passed)).toHaveLength(targets.length);
    expect(plain(passed)).toContain(caveat as string);
    expect(plain(passed)).toMatch(/our count stood at [\d,]+ on Dec 31, 2027/i);
  });

  test("each row is drawn once at every clock, in one section or the other", () => {
    for (const clock of Object.values(CLOCKS)) {
      const { next, passed } = sections(drawn(clock));
      const all = [...rows(passed), ...rows(next)];
      expect(all.map((r) => `${r.by} ${r.when}`)).toEqual(targets.map((t) => `${t.by} ${t.when}`));
      for (const r of rows(next)) expect(deadlinePassed(r.by, clock)).toBe(false);
      for (const r of rows(passed)) expect(deadlinePassed(r.by, clock)).toBe(true);
    }
  });

  test("served: United's timeline sorts its rows by today's clock", async () => {
    const db = openSnapshot();
    // The clock is read once and held: left running, a start in a target
    // date's last second read `now` before midnight and served the page
    // after it, and the test failed on the clock alone.
    const now = Date.now();
    setSystemTime(new Date(now));
    const html = asSent(
      (await bodyOf(createApp(db), "/timeline", SITES.united.canonicalHost)).text
    );
    db.close();
    const { next, passed } = sections(html);
    expect(rows(next).map((r) => r.by)).toEqual(
      targets.filter((t) => !deadlinePassed(t.by, now)).map((t) => t.by)
    );
    expect(rows(passed).map((r) => r.by)).toEqual(
      targets.filter((t) => deadlinePassed(t.by, now)).map((t) => t.by)
    );
  });
});
