/**
 * United's type pages print its fleet-wide target as a dated fact: "more than
 * 880 aircraft with Starlink by the end of 2026, and the whole fleet by the
 * end of 2027." From 1 Jan 2027 that stood as the plan with its first date
 * over. The fact stays as stated; a sentence after it now says the date has
 * passed and where our count stood, by the install pace page's own reading.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { fleetTargetNotes, targetFact } from "../src/airlines/aircraft-pages";
import { SITES } from "../src/airlines/registry";
import { factsForCode } from "../src/airlines/rollout-facts";
import { rolloutTargets } from "../src/airlines/targets";
import { passedTargetNotes } from "../src/components/target-words";
import { getDayCounts } from "../src/database/day-counts";
import { createApp } from "../src/server/app";
import { closingCount } from "../src/utils/day-counts";
import { deadlinePassed } from "../src/utils/deadline";
import { computeInstallRate } from "../src/utils/install-rate";
import { bodyOf, openSnapshot } from "./helpers";
import { CLOCKS, beforeUnitedAnswers, listings, plain, unitedAt } from "./target-fixture";

beforeUnitedAnswers();

const UA = SITES.united.canonicalHost;
const notes = (clock: number, after = 2, opts: { stored?: boolean } = {}) =>
  passedTargetNotes(unitedAt(clock, after, opts).projections, "United");
const NOTE_2026 =
  "The end of 2026 has passed: our count for the whole fleet stood at 802 on Dec 31, 2026, 78 short of United's more than 880.";
const READ_BACK_2026 =
  "The end of 2026 has passed: we stored no count for Dec 31, 2026; read back from today's list by listing date, it comes to 804 for the whole fleet, 76 short of United's more than 880.";

describe("a sentence for each fleet-wide target whose day is over", () => {
  test("none to the end of 31 Dec 2026; one the instant after", () => {
    for (const clock of [CLOCKS.dec4, CLOCKS.dec28, CLOCKS.dec31late]) {
      expect(notes(clock)).toEqual([]);
    }
    expect(notes(CLOCKS.jan1)).toEqual([NOTE_2026]);
    expect(notes(CLOCKS.feb1)).toEqual([NOTE_2026]);
  });

  test("met after its day: the day it was met", () => {
    expect(notes(CLOCKS.feb1, 5)).toEqual([
      NOTE_2026.replace(/\.$/, "; our count reached 880 on Jan 16, 2027."),
    ]);
  });

  test("once the whole-fleet date is over it has its own, said as our list's count", () => {
    const late = notes(CLOCKS.y2028);
    expect(late).toHaveLength(2);
    expect(late[1]).toMatch(
      /^The end of 2027 has passed: our count for the whole fleet stood at [\d,]+ on Dec 31, 2027, [\d,]+ short of all 1,639 on our fleet list today\.$/
    );
    for (const n of late) expect(n).not.toMatch(/missed|behind|failed/i);
  });

  test("with no count stored for the day: the read-back with its basis, never 'stood at'", () => {
    expect(notes(CLOCKS.jan1, 2, { stored: false })).toEqual([READ_BACK_2026]);
    expect(notes(CLOCKS.feb1, 5, { stored: false })).toEqual([
      READ_BACK_2026.replace(/\.$/, "; today's count has reached it."),
    ]);
    for (const n of notes(CLOCKS.y2028, 2, { stored: false })) {
      expect(n).toContain("we stored no count for Dec 31, 202");
      expect(n).not.toContain("stood at");
    }
  });

  test("no count for the day, no sentence", () => {
    const daily = listings(CLOCKS.feb1);
    const stats = computeInstallRate({
      daily,
      equipped: 192 + daily.reduce((n, d) => n + d.installs, 0),
      total: 1639,
      targets: rolloutTargets("UA"),
      datedRoster: false,
      nowMs: CLOCKS.feb1,
    });
    expect(passedTargetNotes(stats.projections, "United")).toEqual([]);
  });
});

describe("where the sentence goes", () => {
  afterEach(() => setSystemTime());
  const facts = factsForCode("UA")?.facts ?? [];

  test("after United's fleet-wide target, never after a target stated for one type", () => {
    const fleetWide = targetFact(facts, "737-900");
    if (!fleetWide) throw new Error("United has no dated target fact: nothing is tested");
    expect(fleetWide.aircraftPages).toContain("*");
    expect(fleetTargetNotes(fleetWide, "737-900", [NOTE_2026])).toBe(` ${NOTE_2026}`);
    expect(fleetTargetNotes(fleetWide, "737-900", [])).toBe("");
    expect(fleetTargetNotes(fleetWide, "737-900", undefined)).toBe("");
    const ownType = { ...fleetWide, aircraftPages: ["737-900"] };
    expect(fleetTargetNotes(ownType, "737-900", [NOTE_2026])).toBe("");
  });

  test("served: a United type page says it in the answer and the FAQ data, by today's clock", async () => {
    const db = openSnapshot();
    // The clock is read once and held: left running, a start in a target
    // date's last second read `now` before midnight and served the pages
    // after it, and the test failed on the clock alone.
    const now = Date.now();
    setSystemTime(new Date(now));
    const app = createApp(db);
    const dayCounts = getDayCounts(db, "UA");
    const fleetWide = "fleet-wide target, which covers the";
    let checked = 0;
    for (const slug of ["737-900", "737-800", "737-max-8", "737-max-9", "777", "a321neo", "a319"]) {
      const res = await bodyOf(app, `/fleet/${slug}`, UA);
      if (res.status !== 200) continue;
      const html = res.text.replace(/<!-- -->/g, "").replace(/&#x27;|\\u0027/g, "'");
      if (!html.includes(fleetWide)) continue;
      checked++;
      const stoodAt = html.split("has passed: our count for the whole fleet stood at ").length - 1;
      const readBack = html.split("has passed: we stored no count for ").length - 1;
      const over = rolloutTargets("UA").filter(
        (t) => !t.fractionSpans && deadlinePassed(t.deadline, now)
      );
      if (over.length === 0) {
        expect(stoodAt + readBack, slug).toBe(0);
        continue;
      }
      // The copy's own stored rows decide the words: "stood at" only with one.
      const stored = over.filter((t) => closingCount(dayCounts, t.deadline) !== null).length;
      // Once in the visible FAQ answer and once in its JSON-LD at least.
      expect(stoodAt, slug).toBeGreaterThanOrEqual(2 * stored);
      if (stored === 0) expect(stoodAt, slug).toBe(0);
      expect(readBack, slug).toBeGreaterThanOrEqual(2 * (over.length - stored));
      const answer = plain(html.slice(html.indexOf(fleetWide)));
      // United's words, their source, then ours: what is held from United on
      // each date that is over (its goals' notes: none, or what it has said
      // since), and our count for the day.
      expect(answer, slug).toMatch(
        closingCount(dayCounts, "2026-12-31") === null
          ? /by the end of 2027\. Source: [^.]+\. (?:(?:We hold no statement from United|United says) [^.]+\. )+The end of 2026 has passed: we stored no count for Dec 31, 2026; read back from today's list by listing date, it comes to [\d,]+ for the whole fleet, /
          : /by the end of 2027\. Source: [^.]+\. (?:(?:We hold no statement from United|United says) [^.]+\. )+The end of 2026 has passed: our count for the whole fleet stood at [\d,]+ on Dec 31, 2026, /
      );
    }
    db.close();
    expect(checked).toBeGreaterThan(0);
  });
});
