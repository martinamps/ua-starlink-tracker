/**
 * A dated goal ("more than 200 by the end of 2026") reads as past once its
 * day is over, by the clock and not by a hand edit: every surface that prints
 * the fact prints after it what this file holds on the goal since. Here: the
 * rule itself at the edge of a day, and the facts file's goals as data (real
 * days, notes backed by the entry's own facts, every current fact that
 * names a date from 2024 on ahead carrying one, and no typed sentence
 * naming a time with no year). The surfaces are in
 * passed-goal-surfaces.test.ts.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { NO_LATER_WORD, passedGoalNote, passedGoalSuffix } from "../src/airlines/fact-goal";
import { freeTermsAnnounced } from "../src/airlines/free-terms";
import {
  AIRLINE_FACTS,
  type FactGoal,
  ROLLOUT_TIMELINES,
  type RolloutFact,
  factStamp,
  formatFactDate,
} from "../src/airlines/rollout-facts";
import { factsHeadline } from "../src/components/airlines-page";

const at = (iso: string) => Date.parse(iso);
const goal = (...goals: FactGoal[]): Pick<RolloutFact, "goals" | "superseded"> => ({ goals });

describe("passedGoalNote", () => {
  test("a goal is ahead through the last second of its day, UTC, and past the second after", () => {
    const f = goal({ by: "2026-12-31" });
    expect(passedGoalNote(f, at("2026-12-31T23:59:59Z"))).toBeNull();
    expect(passedGoalNote(f, at("2027-01-01T00:00:00Z"))).toBe(NO_LATER_WORD);
  });

  test("a passed goal prints what is held since, in place of the default", () => {
    const f = goal({ by: "2026-10-31", since: "We hold no later count." });
    expect(passedGoalNote(f, at("2026-11-01T00:00:00Z"))).toBe("We hold no later count.");
  });

  test("one note a fact: each passed goal's words once, then the default once if any has none", () => {
    const f = goal(
      { by: "2026-10-31", since: "We hold no later count." },
      { by: "2026-12-31", since: "We hold no later count." },
      { by: "2027-03-31" },
      { by: "2027-12-20" }
    );
    expect(passedGoalNote(f, at("2026-12-01T00:00:00Z"))).toBe("We hold no later count.");
    expect(passedGoalNote(f, at("2027-01-01T00:00:00Z"))).toBe("We hold no later count.");
    expect(passedGoalNote(f, at("2027-04-01T00:00:00Z"))).toBe(
      `We hold no later count. ${NO_LATER_WORD}`
    );
  });

  test("a replaced fact gets no note: the fact that replaced it speaks", () => {
    const f = { goals: [{ by: "2026-01-31" }], superseded: true as const };
    expect(passedGoalNote(f, at("2027-01-01T00:00:00Z"))).toBeNull();
  });

  test("a fact with no goals gets nothing, and the suffix is empty when there is no note", () => {
    expect(passedGoalNote({}, at("2030-01-01T00:00:00Z"))).toBeNull();
    expect(passedGoalSuffix(goal({ by: "2026-12-31" }), at("2026-12-31T12:00:00Z"))).toBe("");
    expect(passedGoalSuffix(goal({ by: "2026-12-31" }), at("2027-01-01T12:00:00Z"))).toBe(
      ` ${NO_LATER_WORD}`
    );
  });
});

const withGoals = AIRLINE_FACTS.flatMap((entry) =>
  entry.facts.filter((f) => f.goals?.length).map((fact) => ({ entry, fact }))
);

describe("goals in the facts file", () => {
  test("there are goals to read, and every one is a real day", () => {
    expect(withGoals.length).toBeGreaterThan(0);
    for (const { entry, fact } of withGoals) {
      for (const g of fact.goals ?? []) {
        expect(g.by, entry.slug).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(new Date(`${g.by}T00:00:00Z`).toISOString().slice(0, 10), entry.slug).toBe(g.by);
      }
    }
  });

  test("no replaced fact carries a goal: it would never print", () => {
    for (const { entry, fact } of withGoals) {
      expect(fact.superseded, `${entry.slug}: ${fact.fact.slice(0, 60)}`).toBeFalsy();
    }
  });

  // `since` has no source link of its own, like the summary: every figure and
  // date in it must be one the entry's other facts already carry.
  test("every number in a goal's note is one the entry's other facts carry", () => {
    for (const { entry, fact } of withGoals) {
      const others = entry.facts.filter((f) => f !== fact);
      const backing = [
        ...others.map((f) => f.fact),
        ...others.map((f) => factStamp(f).date),
        ...others.map((f) => formatFactDate(factStamp(f).date)),
      ].join(" ");
      for (const g of fact.goals ?? []) {
        if (!g.since) continue;
        expect(g.since, entry.slug).toMatch(/\.$/);
        expect(g.since, entry.slug).not.toMatch(/https?:/);
        for (const n of g.since.match(/\d{2,}/g) ?? []) {
          expect(
            backing.includes(n),
            `${entry.slug}: "${n}" in a goal's note is in no other fact`
          ).toBe(true);
        }
      }
    }
  });

  // The guard that stops the next typed goal from going stale unnoticed. A
  // sentence that looks ahead ("expects", "planned", "due", "will") to a time
  // from 2024 on must say when that time is over. It once read 2024 to 2026
  // and was to grow as each year turned; it reads every later year now, so a
  // date of 2028 typed today carries its goal from the day it is typed.
  const AHEAD =
    /\b(expect\w*|plan\w*|aim\w*|due|will|would|target\w*|on track|beginning|starting|completing|scheduled|hop\w+|set to|to follow|to be)\b/i;
  const NAMED =
    /\b(by|in|during|from|before|until|as of|later in|end of|throughout)\b[^.;]{0,40}?\b(202[4-9]|20[3-9]\d)\b/i;
  /** Sentences that match and carry no goal on purpose, with the reason. */
  const NOT_GOALS: Record<string, { opens: string; why: string }[]> = {
    alaska: [{ opens: "On Starlink-equipped Alaska", why: "a change of terms, not a goal" }],
    hawaiian: [{ opens: "On Starlink-equipped Hawaiian", why: "a change of terms, not a goal" }],
    lufthansa: [{ opens: "Austrian Airlines' first", why: "a flight that was scheduled, past" }],
    "jin-air": [{ opens: "", why: "left for the owner's open Jin Air pull request" }],
    "gulf-air": [
      {
        opens: "TradeArabia reported on September 3",
        why: "installs said to go on from a month named, with no date ahead",
      },
    ],
    turkish: [
      { opens: "Turkish Airlines announced plans", why: "a plan announced, no date ahead" },
    ],
  };

  test("a current fact that names a time from 2024 on ahead carries a goal for it", () => {
    const missing: string[] = [];
    for (const entry of AIRLINE_FACTS) {
      for (const fact of entry.facts) {
        if (fact.superseded || fact.goals?.length) continue;
        if (NOT_GOALS[entry.slug]?.some((n) => fact.fact.startsWith(n.opens))) continue;
        for (const sentence of fact.fact.split(/(?<=\.)\s+/)) {
          if (AHEAD.test(sentence) && NAMED.test(sentence))
            missing.push(`${entry.slug}: ${sentence}`);
        }
      }
    }
    expect(missing, "add `goals` to these facts, or a reason to NOT_GOALS").toEqual([]);
  });
});

// The guard above reads only a time that names its year. "Early next year",
// said in September 2026, names none: it is 2027 on the day it is typed and
// reads as 2028 from January 1, on a page that still prints it. A typed
// sentence names the year it means, the way the source's date gives it, and
// carries a goal where the guard above asks for one.
describe("a typed sentence names its year", () => {
  /** A time told from the day of speaking. Left out on purpose: a length of
   * time ("within two years"), "soon", and "the coming years" or "the years
   * to come", which name no time a year's turn moves. */
  const SEASON = "(?:spring|summer|fall|autumn|winter)";
  /** "May" is left out: "this may" is a verb far more often than a month. */
  const MONTH =
    "(?:january|february|march|april|june|july|august|september|october|november|december)";
  /** Not followed by the year it means: "the last quarter of 2026", "Q1
   * 2027" and "mid-year 2027" name theirs. */
  const NO_YEAR = "(?!,? (?:of )?(?:the )?(?:FY ?)?(?:19|20)\\d\\d)";
  const YEARLESS = new RegExp(
    [
      `\\b(?:next|this|last) (?:year|quarter|month|week|${SEASON}|${MONTH})\\b${NO_YEAR}`,
      "\\b(?:end of|later in|earlier in|early in|within|during|throughout) the year\\b",
      "\\b(?:earlier|later) this \\w+",
      `\\bthe (?:next|following|coming|previous) (?:year|quarter|month|week|${SEASON})\\b`,
      // "In the coming months", "in the next few months", "over the next 12 months".
      "\\b(?:coming|next|following)(?: (?:few|several|couple of|\\d+|two|three|four|six|nine|twelve|eighteen))? (?:days|weeks|months)\\b",
      "\\b(?:days|weeks|months) (?:ahead(?! of)|to come)\\b",
      // "The first quarter", "in Q1", "by summer", with no year after it.
      `\\b(?:first|second|third|fourth|last) (?:quarter|half)\\b${NO_YEAR}`,
      `\\bQ[1-4]\\b${NO_YEAR}`,
      `\\b(?:by|in|from|until|before|over|through) (?:the )?${SEASON}\\b${NO_YEAR}`,
      // "By year-end", "at the year's end", "by mid-year".
      `\\b(?:year[- ]end|year's end|mid-?year)\\b${NO_YEAR}`,
    ].join("|"),
    "i"
  );
  /** Text that matches and is left as it stands, with the reason. `opens`
   * is how the text begins; "" leaves the whole entry, for one an open pull
   * request of the owner's rewrites: its sentences are theirs to word, and a
   * line naming today's words would fail the day theirs merge. `said` is
   * every year-less time the text may hold, so a later one typed into the
   * same text is read like any other. `by` is how the fact's goals read the
   * words: with no year typed, the goal alone says which year they meant, so
   * it is pinned here. */
  const LEFT: Record<string, { opens: string; why: string; said?: string[]; by?: string[] }[]> = {
    iberia: [{ opens: "", why: "left for the owner's open Iberia pull request" }],
    "jin-air": [{ opens: "", why: "left for the owner's open Jin Air pull request" }],
    azul: [
      {
        opens: "In a joint release that Viasat issued",
        why: "'the following year' is the release's 'next year', beside the month it was said in; the release prints no 2025, which the citation check would refuse",
        said: ["the following year"],
        by: ["2025-12-31"],
      },
    ],
    klm: [
      {
        opens: "KLM was to enable the complimentary",
        why: "'then due … in the months ahead' follows its own day, 22 January 2026, in the same clause",
        said: ["months ahead"],
        by: ["2026-12-31"],
      },
    ],
    american: [
      {
        opens: "On American's October 22, 2026 earnings call",
        why: "'over the next year or so' is quoted as the chief executive's, beside the day it was said",
        said: ["the next year"],
        by: ["2027-12-31"],
      },
      {
        opens: "American announced on October 8, 2026",
        why: "the summary quotes the same words, beside the same day",
        said: ["the next year"],
      },
    ],
    norwegian: [
      {
        opens: "Norwegian renewed its partnership",
        why: "'within the next year' is the release's own, beside the month it was said in; it reads as twelve months or as 2024, so no year of ours is typed",
        said: ["the next year"],
        by: ["2024-12-31"],
      },
    ],
    united: [
      {
        opens: "United's first Starlink widebody",
        why: "'by the following summer' is the release's 'next summer', beside the month it was said in; the release prints no 2027, which the citation check would refuse",
        said: ["the following summer"],
        by: ["2026-12-31", "2027-09-22"],
      },
      {
        opens: "The entire widebody fleet, by",
        why: "the /timeline row's 'next summer' is quoted as United's, with the day it was said; the row's own date, Summer 2027, is our reading of it",
        said: ["next summer"],
      },
    ],
  };

  /** Every string of an entry that a page or an answer prints as typed. */
  const typed = (entry: (typeof AIRLINE_FACTS)[number]): string[] => [
    entry.summary,
    entry.insteadOf ?? "",
    entry.statusLabel,
    entry.headline ?? "",
    entry.title ?? "",
    entry.trialAside ?? "",
    entry.flyerCheck?.text ?? "",
    ...entry.facts.flatMap((f) => [
      f.fact,
      f.pageText ?? "",
      ...(f.goals ?? []).map((g) => g.since ?? ""),
    ]),
    // The airline's own /timeline, which prints these as typed too.
    ...Object.values(
      (entry.trackedCode && ROLLOUT_TIMELINES[entry.trackedCode]) || { milestones: [], targets: [] }
    ).flatMap((lines) => lines.flatMap((l) => [l.fact, "title" in l ? l.title : l.when])),
  ];

  test("the pattern reads the phrases that went stale, and not a figure of speech", () => {
    for (const said of [
      "plans to reach 700 mainline planes early next year",
      "expected to have Starlink during the year",
      "by the following summer",
      "to be equipped later in the year",
      "in the coming months",
      "scheduled to enter service the next year",
      "within the next year",
      "installation begins in the first quarter, and",
      "later this year",
      "due to roll out in the months ahead",
      "to have it by the following summer",
      "to enter service the following year",
      "to finish by year-end",
      "the whole fleet by summer",
      "in the next few months",
      "starting this December",
      "over the next 12 months",
      "about half by mid-year",
      "installs begin in Q1",
      "in the last quarter",
    ]) {
      expect(YEARLESS.test(said), said).toBe(true);
    }
    for (const said of [
      "five months ahead of schedule",
      "in early 2027",
      "during 2026",
      "by the summer of 2027",
      "in the months from September 2026",
      "the first year of service",
      "in the first quarter of 2027",
      "in the second half of 2026",
      "in the last quarter of 2026",
      "by Q1 2027",
      "in Q3 of 2026",
      "by the end of FY 2026",
      "by summer 2027",
      "by mid-year 2027",
      "this December 2026",
      "within two years",
      "short-haul aircraft",
    ]) {
      expect(YEARLESS.test(said), said).toBe(false);
    }
  });

  test("no typed fact, summary or note names a time with no year", () => {
    const yearless: string[] = [];
    const used = new Set<string>();
    for (const entry of AIRLINE_FACTS) {
      for (const text of typed(entry)) {
        const found = text.match(YEARLESS);
        if (!found) continue;
        const left = LEFT[entry.slug]?.find((l) => text.startsWith(l.opens));
        if (!left) {
          yearless.push(`${entry.slug}: "${found[0]}" in: ${text}`);
          continue;
        }
        used.add(`${entry.slug}: ${left.opens}`);
        if (!left.opens) continue;
        // Only the words it is left for: a second year-less time typed into
        // the same text later is no more left than one in a new text.
        const all = [...text.matchAll(new RegExp(YEARLESS.source, "gi"))].map((m) => m[0]);
        expect(all, `${entry.slug}: the year-less words this text may hold`).toEqual(
          left.said ?? []
        );
        // A sentence left by name keeps the words of its own day beside the
        // time it names: that is what it is left for.
        for (const sentence of text.split(/(?<=\.)\s+/).filter((s) => YEARLESS.test(s))) {
          expect(sentence, `${entry.slug}: a sentence left as it stands names its year`).toMatch(
            /\b(?:19|20)\d\d\b/
          );
        }
        const goals = entry.facts.find((f) => f.fact === text)?.goals?.map((g) => g.by);
        expect(goals, `${entry.slug}: the goals that read these words`).toEqual(left.by);
      }
    }
    expect(yearless, "write the year into these words, as the source's date gives it").toEqual([]);
    // A line of LEFT that names a text is removed once that text no longer
    // needs it, so the list never excuses a sentence typed later.
    const listed = Object.entries(LEFT).flatMap(([slug, lines]) =>
      lines.filter((l) => l.opens).map((l) => `${slug}: ${l.opens}`)
    );
    expect(listed.filter((line) => !used.has(line))).toEqual([]);
  });
});

// A summary, a status label and a headline carry no goal, so no note follows
// them once a date they name is over: "Installs begin early 2027" and "From
// Q1 2027" would read as ahead for good. Each names a time from 2027 on only
// as said: a summary in the past tense beside the day it was said, a label or
// headline after the word "announced". Neither says the date was missed: it
// says what was said, true at any clock.
describe("a hub line names a date from 2027 on only as said", () => {
  const LATER = /\b(?:202[7-9]|20[3-9]\d)\b/;
  /** Words that put a time ahead of the reader as of today. "Would begin",
   * "were to start", "was coming" and "expected" say what was then ahead,
   * and pass; so do the nouns in "the start of 2027" and "its plan", and in
   * "a 2027 start", "the planned start" and "rollout start". A verb in a
   * "that"/"which"/"who" clause describes only where "would" follows: "planes
   * that come off the line in 2027 would have it"; "jets that arrive from 2027"
   * still says ahead. That test is `aheadIn`'s, not the pattern's: a lookahead
   * inside a lookbehind made one long unbroken word take time by its square. */
  const NOT_THEN = String.raw`(?<!\b(?:to|would|could|might|then|did|didn['’]t|has|have|had|a|an|the|its|their|our|whose)\s)`;
  /** Words that make a bare "start" or "finish" a noun: "a 2027 start", "the planned start",
   * and "run" in "the long run". Only a year does among numbers: "the last 20 come in 2027"
   * still says ahead. */
  const NOUN_NEXT = String.raw`(?<!\b(?:planned|pending|intended|expected|scheduled|announced|rollout|install|installation|long|short)\s)(?<!\b20\d\d\s)`;
  const NOT_PAST = String.raw`(?<!\b(?:was|were)\s)`;
  const BE_NOW = String.raw`\b(?:is|are|am|(?:it|that|this|there|he|she|who|what)['’]s|(?:they|we|you)['’]re)`;
  const AHEAD_NOW = new RegExp(
    [
      String.raw`\b(?:will|shall|expects|plans|aims|targets|intends|hopes|begins|starts|comes|arrives|gets|rolls out|continues|completes|completing)\b`,
      String.raw`${BE_NOW} (?:due|expected|planned|set|scheduled|slated|targeted|on (?:track|course|schedule|target)|under ?way|about to|to)\b`,
      // Present passive and progressive: "is installed", "are gradually fitted", "are fitting".
      String.raw`${BE_NOW} (?:\w+ly )?(?!(?:been|often|even|seven|eleven|ten)\b)\w+(?:ing|ed|en)\b`,
      // A headline-style participle: "Announced October 7, 2026: installed from early 2027."
      String.raw`(?<=:\s)(?:\w+ly )?(?!announced\b)\w+ed\b`,
      String.raw`\b(?:target|goal|aim|plan|deadline)s? (?:is|are)\b`,
      String.raw`\w['’]ll\b`,
      String.raw`\buntil then\b`,
      String.raw`${NOT_PAST}\b(?:coming|arriving|targeting|going to)\b`,
      String.raw`${NOT_THEN}(?<verb>${NOUN_NEXT}\b(?:begin|start|finish|arrive|come|roll out|get|expect|plan|aim|target|intend|hope|anticipate|continue|follow|run|land|remain|stay)\b|\b(?:anticipates|follows|runs|lands|remains|stays|projects)\b)`,
    ].join("|"),
    "gi"
  );
  const DESCRIBES = /\b(?:that|which|who)\s$/i;
  const WOULD_AFTER = /^[^.,;]*\bwould\b/i;
  /** The first words in `text` that put a time ahead, or null. A bare verb
   * right after "that", "which" or "who" is skipped where "would" follows it
   * in the same clause: "jets that arrive in 2027 have it, though it would not
   * say how many" still says ahead. */
  function aheadIn(text: string): string | null {
    AHEAD_NOW.lastIndex = 0;
    for (let m = AHEAD_NOW.exec(text); m; m = AHEAD_NOW.exec(text)) {
      const describes =
        m.groups?.verb !== undefined &&
        DESCRIBES.test(text.slice(0, m.index)) &&
        WOULD_AFTER.test(text.slice(m.index));
      if (!describes) return m[0];
      AHEAD_NOW.lastIndex = m.index + 1;
    }
    return null;
  }
  const MONTHS =
    "January|February|March|April|May|June|July|August|September|October|November|December";
  /** "October 8, 2026", "7 April 2026", "July 2026": the day or month it was said. */
  const SAID_ON = new RegExp(`\\b(?:\\d{1,2} )?(${MONTHS})(?: \\d{1,2},)? (20\\d\\d)\\b`, "g");
  const saidBy = (text: string, nowMs: number) =>
    [...text.matchAll(SAID_ON)].some(
      ([, month, year]) => Date.parse(`${month} 1, ${year} UTC`) <= nowMs
    );
  /** An entry an open pull request of the owner's rewrites: its words are theirs. */
  const LEFT: Record<string, string> = {
    "virgin-atlantic": "left for the owner's open Virgin Atlantic pull request",
    "jin-air": "left for the owner's open Jin Air pull request",
  };

  /** A summary's sentences that name a later time and are not said as said. */
  function summaryMisses(summary: string, nowMs: number): string[] {
    const out: string[] = [];
    for (const sentence of summary.split(/(?<=\.)\s+/)) {
      if (!LATER.test(sentence)) continue;
      const ahead = aheadIn(sentence);
      if (ahead) out.push(`"${ahead}" in: ${sentence}`);
      // A sentence that goes on from the one before says "then".
      else if (!saidBy(sentence, nowMs) && !(/\bthen\b/.test(sentence) && saidBy(summary, nowMs)))
        out.push(`no day it was said in: ${sentence}`);
    }
    return out;
  }

  /** A label's or headline's later time, where it is not after "announced". */
  function labelMisses(label: string): string[] {
    if (!LATER.test(label)) return [];
    const ahead = aheadIn(label);
    if (ahead) return [`"${ahead}" in: ${label}`];
    const year = label.match(LATER) as RegExpMatchArray;
    return /\bannounced\b/i.test(label.slice(0, year.index)) ? [] : [`not as announced: ${label}`];
  }

  test("the rule reads the lines that went stale, and passes their rewording", () => {
    const now = Date.parse("2026-12-08T00:00:00Z");
    for (const stale of [
      "Starlink agreement announced June 15, 2026: installs start in 2027 on the 32 Boeing 737s.",
      "KLM chose Starlink for free Wi-Fi on intercontinental flights from mid-2027, rolled out in phases.",
      "Turkey's transport minister said in May 2026 that a Türksat service is planned for the fleet in 2027.",
      "Air New Zealand said on November 30, 2026 that free Starlink Wi-Fi comes to its domestic jets from early 2027.",
      "Delta chose Amazon Leo for an initial 500 aircraft from 2028. Until then, Delta Sync runs on Viasat.",
      "Southwest said on March 3, 2027 that it expects every aircraft by fall 2027.",
      "Said on January 5, 2031 that the whole fleet would have it by 2032.",
      "It said on May 4, 2026 that the rest arrive in 2027.",
      "It said on May 4, 2026 that installs are beginning in early 2027.",
      "It said on May 4, 2026 that the 787s come next, with the rest coming in 2027.",
      "It said on May 4, 2026 that the airline expect the whole fleet by 2027.",
      "It said on May 4, 2026 that it is going to have it by 2027.",
      "It said on May 4, 2026 that installs roll out in 2027.",
      "It said on May 4, 2026 that its A321s get it in 2027.",
      "It said on May 4, 2026 that it's expected in 2027.",
      "It said on May 4, 2026 that they’re fitting the rest through 2027.",
      "It said on May 4, 2026 that jets are being fitted through 2027.",
      "It said on May 4, 2026 that it'll have it by 2027.",
      "It said on May 4, 2026 that Starlink is targeting 2027.",
      "It said on May 4, 2026 that it plan to finish in 2027.",
      "Announced October 7, 2026: installed gradually from early 2027.",
      "It said on May 4, 2026 that the fleet is installed gradually from early 2027.",
      "It said on May 4, 2026 that jets are fitted from early 2027.",
      "It said on May 4, 2026 that installs continue through 2027.",
      "It said on May 4, 2026 that the rest follow in 2027.",
      "It said on May 4, 2026 that installs run through 2027.",
      "It said on May 4, 2026 that the rollout runs through 2027.",
      "It said on May 4, 2026 that installs are underway through 2027.",
      "It said on May 4, 2026 that it is about to start in 2027.",
      "It said on May 4, 2026 that it remains on course for 2027.",
      "It said on May 4, 2026 that the target is 2027.",
      "It said on May 4, 2026 that its goal is the whole fleet by 2027.",
      "It said on May 4, 2026 that the airline anticipates the whole fleet by 2027.",
      "It said on May 4, 2026 that it projects completion in 2027.",
      "It said on May 4, 2026 that Starlink lands on the 787s in 2027.",
      "It said on May 4, 2026 that the last 20 come in 2027.",
      "It said on May 4, 2026 that the final 30 finish in 2027.",
      "It said on May 4, 2026 that its 787-9 arrive in 2027.",
      "It said on May 4, 2026 that Starlink goes on the jets that arrive from 2027.",
      "It said on May 4, 2026 that the jets that start service in 2027 have it.",
      "It said on May 4, 2026 that the 787s, which get it in 2027, are next.",
      "It said on May 4, 2026 that the 50 jets who come in 2027 have it.",
      "It said on May 4, 2026 that in the long run the rest come in 2027.",
      "It said on May 4, 2026 that jets that arrive in 2027 run Starlink in the long run.",
      "It said on May 4, 2026 that jets that arrive in 2027 have it, though it would not say how many.",
    ])
      expect(summaryMisses(stale, now), stale).not.toEqual([]);
    for (const said of [
      "El Al announced a Starlink agreement on June 15, 2026: installs were to start in 2027 on the 32 Boeing 737s.",
      "Air France had it on 70% of its fleet as of November 3, 2026. It then aimed for the whole fleet in 2027.",
      "Jetstar's refit, it said on 7 April 2026, would continue through to late-2027.",
      "Delta said on March 31, 2026 that installs would begin in 2028.",
      "It said on May 4, 2026 that the rest would arrive in 2027.",
      "It said on May 4, 2026 that installs were beginning and would run through 2027.",
      "It said on May 4, 2026 that the rest were coming in 2027.",
      "It said on May 4, 2026 that the airline expected the whole fleet by 2027.",
      "It said on May 4, 2026 that it was going to have it by 2027.",
      "It said on May 4, 2026 that it was to get it in 2027, with the start of 2027 its target.",
      "It said on May 4, 2026 that its plan for 2027 had been approved.",
      "It said on May 4, 2026 that jets were being fitted through 2027.",
      "It said on May 4, 2026 that it would go ahead with rollout start in 2027.",
      "It said on May 4, 2026 that it set a 2027 start.",
      "It said on May 4, 2026 that the planned start in 2027 had slipped.",
      "It said on May 4, 2026 that it was fitting jets after a 2027 start.",
      "It said on May 4, 2026 that Wizz Air's pending start in 2027 was firm.",
      "It said on May 4, 2026 that it named a partner whose start is 2027.",
      "It said on May 4, 2026 that it intended a 2027 finish.",
      "It said on May 4, 2026 that planes that come off the line in 2027 would have it.",
      "It said on May 4, 2026 that it is often late but would finish by 2027.",
      "It said on May 4, 2026 that the order is seven jets, all to be fitted by 2027.",
      "It said on May 4, 2026 that in the long run it would finish in 2027.",
      "It said on May 4, 2026 that in the short run it would fit the 787s, all by 2027.",
    ])
      expect(summaryMisses(said, now), said).toEqual([]);
    for (const stale of [
      "Installs begin early 2027",
      "From Q1 2027",
      "Expected in 2027",
      "Does Southwest Have Starlink? Rolling Out — Whole Fleet by Fall 2027",
      "Announced, installs begin in 2027",
      "Arrives 2027",
      "Coming in 2027",
      "Announced, installs are beginning in 2027",
    ])
      expect(labelMisses(stale), stale).not.toEqual([]);
    for (const said of [
      "Announced, installs from early 2027",
      "Announced for 2027",
      "Status: Announced for 2027",
      "Does Southwest Have Starlink? Rolling Out — Southwest Announced Fleet-Wide Completion Expected in Fall 2027",
      "Chose Amazon Leo",
    ])
      expect(labelMisses(said), said).toEqual([]);
  });

  // One unbroken run of letters once took time by the square of its length
  // (30,000 letters, a second); a guard that reads every hub line stays linear.
  test("one very long word is read in linear time", () => {
    const word = "a".repeat(30_000);
    const started = performance.now();
    for (const text of [
      `It said on May 4, 2026 that it is ${word} in 2027.`,
      `It said on May 4, 2026 that ${word} in 2027.`,
      `It said on May 4, 2026 that jets that ${word} would come in 2027.`,
    ])
      summaryMisses(text, Date.parse("2026-12-08T00:00:00Z"));
    labelMisses(`Status: ${word} 2027`);
    expect(performance.now() - started).toBeLessThan(250);
  });

  test("no summary, status label, headline or brand pill states a time from 2027 on as ahead", () => {
    const misses: string[] = [];
    for (const entry of AIRLINE_FACTS) {
      if (LEFT[entry.slug]) continue;
      for (const m of summaryMisses(entry.summary, Date.now())) misses.push(`${entry.slug}: ${m}`);
      const labels = [
        entry.statusLabel,
        factsHeadline(entry),
        entry.title ?? "",
        entry.insteadOf ?? "",
        entry.ownBrand?.starts ?? "",
        ...Object.values(entry.brandCodes ?? {}).flatMap((b) => [
          b.starts ?? "",
          b.standing?.statusLabel ?? "",
        ]),
        ...(entry.sharedCodeBrands ?? []).map((b) => b.statusLabel),
      ];
      for (const label of labels)
        for (const m of labelMisses(label)) misses.push(`${entry.slug}: ${m}`);
    }
    expect(
      misses,
      "date it as said: a summary in the past tense beside the day it was said, a label after 'Announced'"
    ).toEqual([]);
  });

  test("an announced start is printed as announced, wherever free terms print it", () => {
    const dated = freeTermsAnnounced().filter((row) => LATER.test(row.starts ?? ""));
    expect(dated.length).toBeGreaterThan(0);
    for (const row of dated) expect(aheadIn(row.starts ?? ""), row.slug).toBeNull();
    expect(readFileSync("src/components/free-terms-page.tsx", "utf8")).toContain(
      '"Announced start"'
    );
    expect(readFileSync("src/api/airline-status.ts", "utf8")).toContain("Announced start: ");
  });
});

// A typed line that calls a fact our newest word stays true only until the
// next fact lands: Lufthansa's 19 August goal note named a 20 November letter
// "the newest word we hold", and #623 stored Lufthansa's own 4 December
// release beside it, so from January 1 the hub would have printed a line that
// was already false. Such a claim must name its date, and no fact the entry
// holds for the same brands may be dated after it.
describe("a typed line calls a fact our newest word only while it is", () => {
  const NEWEST =
    /\b(newest|latest|most recent|freshest|last)\b[^.;:]{0,25}?\b(word|statement|news|update|announcement|release|report|letter|source|fact)s?\b/i;
  const MONTHS = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];
  const DAY = new RegExp(`\\b(${MONTHS.join("|")})(?: (\\d{1,2}),)? (\\d{4})\\b`, "g");

  /** The latest day a line names, YYYY-MM-DD; a month alone reads as its
   * last day, so a fact later in that month still counts as newer. */
  const namedDay = (line: string): string => {
    let latest = "";
    for (const m of line.matchAll(DAY)) {
      const mm = String(MONTHS.indexOf(m[1]) + 1).padStart(2, "0");
      const day = `${m[3]}-${mm}-${m[2] ? m[2].padStart(2, "0") : "31"}`;
      if (day > latest) latest = day;
    }
    return latest;
  };

  type Entry = (typeof AIRLINE_FACTS)[number];
  const speaksFor = (a: RolloutFact, b?: RolloutFact) =>
    !b || !a.brands || !b.brands || a.brands.some((c) => b.brands?.includes(c));

  /** Every typed line of an entry, each with the fact it belongs to (none
   * for an entry-wide line, which answers to every fact). */
  const lines = (entry: Entry): { line: string; of?: RolloutFact }[] => [
    ...[
      entry.summary,
      entry.insteadOf,
      entry.statusLabel,
      entry.headline,
      entry.title,
      entry.trialAside,
      entry.flyerCheck?.text,
      // The airline's own /timeline prints these as typed too.
      ...Object.values(
        (entry.trackedCode && ROLLOUT_TIMELINES[entry.trackedCode]) || {
          milestones: [],
          targets: [],
        }
      ).flatMap((rows) => rows.flatMap((l) => [l.fact, "title" in l ? l.title : l.when])),
    ].map((line) => ({ line: line ?? "" })),
    ...entry.facts.flatMap((f) =>
      [f.fact, f.pageText, ...(f.goals ?? []).map((g) => g.since)].map((line) => ({
        line: line ?? "",
        of: f,
      }))
    ),
  ];

  /** Each claim of an entry that a newer fact of its brands has overtaken,
   * or that names no day to hold it to. */
  const overtaken = (entry: Entry): string[] =>
    lines(entry).flatMap(({ line, of }) => {
      if (!NEWEST.test(line)) return [];
      const said = namedDay(line) || (of ? factStamp(of).date : "");
      const newer = entry.facts.filter((f) => speaksFor(f, of) && factStamp(f).date > said);
      if (said && newer.length === 0) return [];
      const by = newer.map((f) => factStamp(f).date).join(", ") || "no day named";
      return [`${entry.slug}: "${line}" (${by})`];
    });

  test("the pattern reads the claim that went stale, and not a newest aircraft", () => {
    for (const said of [
      "The newest word we hold is an internal board letter, reported on November 20, 2026.",
      "Its latest statement, of March 2026, gave no count.",
      "The most recent update we hold is from May 1, 2026.",
    ]) {
      expect(NEWEST.test(said), said).toBe(true);
    }
    for (const said of [
      "Lufthansa's newest flagship aircraft features Allegris.",
      "The latest generation of onboard technology.",
      "The newest split we hold is 33 Boeing 777s and three A380s.",
      "An internal Lufthansa Airlines board letter, reported on November 20, 2026, said ten more aircraft a month were to get Starlink.",
    ]) {
      expect(NEWEST.test(said), said).toBe(false);
    }
    expect(namedDay("reported on November 20, 2026")).toBe("2026-11-20");
    expect(namedDay("in November 2026, then on December 4, 2026")).toBe("2026-12-04");
    expect(namedDay("in November 2026")).toBe("2026-11-31");
  });

  test("a claim is overtaken by a newer fact of its brands, and only of its brands", () => {
    const base = AIRLINE_FACTS.find((e) => e.slug === "lufthansa") as Entry;
    const claim = "The newest word we hold is a letter reported on November 20, 2026.";
    const fact = (asOf: string, brands?: string[], since?: string): RolloutFact => ({
      fact: `A fact of ${asOf}.`,
      asOf,
      brands,
      goals: since ? [{ by: "2026-12-31", since }] : undefined,
      source: { label: "x", url: "https://example.com/" },
    });
    const entry = (...facts: RolloutFact[]): Entry => ({ ...base, summary: "", facts });

    expect(overtaken(entry(fact("2026-08-19", ["LH"], claim), fact("2026-11-20", ["LH"])))).toEqual(
      []
    );
    expect(
      overtaken(entry(fact("2026-08-19", ["LH"], claim), fact("2026-12-04", ["LH"])))
    ).toHaveLength(1);
    expect(overtaken(entry(fact("2026-08-19", ["LH"], claim), fact("2026-12-04", ["SN"])))).toEqual(
      []
    );
    expect(overtaken(entry(fact("2026-08-19", ["LH"], claim), fact("2026-12-04")))).toHaveLength(1);
    expect(
      overtaken({ ...entry(fact("2026-11-20")), summary: "Its newest word gave no count." })
    ).toHaveLength(1);
  });

  test("no typed line of the facts file calls a fact our newest word once a newer one is held", () => {
    expect(AIRLINE_FACTS.flatMap(overtaken)).toEqual([]);
  });
});
