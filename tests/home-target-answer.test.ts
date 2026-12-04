/**
 * United's home answer on when the rollout finishes, at set clocks. It stood
 * as one fixed sentence, "with more than 880 expected by the end of 2026",
 * and would have said so in the present tense on 1 Jan 2027, in the visible
 * answer and in the FAQPage data alike. It is now built from the dated
 * targets, each in the tense its own date gives it.
 */
import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { allFaqEntries } from "../src/airlines/content";
import { content as uaContent } from "../src/airlines/content/ua";
import { SITES } from "../src/airlines/registry";
import { rolloutTargets } from "../src/airlines/targets";
import { homeFaqJsonLd } from "../src/components/faq";
import { statedTargetsAnswer } from "../src/components/target-words";
import { createApp } from "../src/server/app";
import { deadlinePassed } from "../src/utils/deadline";
import { bodyOf, openSnapshot } from "./helpers";
import { CLOCKS, plain, unitedAt } from "./target-fixture";

const Q = "When will all United flights have Starlink?";
const AHEAD =
  "United's target is to finish the rollout by the end of 2027, with more than 880 expected by the end of 2026.";
const said = (clock: number, after = 2) =>
  statedTargetsAnswer(unitedAt(clock, after).projections, "United");

describe("United's stated targets as one answer, each in its own tense", () => {
  test("to the end of 31 Dec 2026 it is the sentence the page has always had", () => {
    for (const clock of [CLOCKS.dec4, CLOCKS.dec28, CLOCKS.dec31late]) {
      expect(said(clock)).toBe(AHEAD);
    }
  });

  test("from 1 Jan 2027 the 2026 figure is in the past tense, with our count that day", () => {
    for (const clock of [CLOCKS.jan1, CLOCKS.feb1]) {
      expect(said(clock)).toBe(
        "United's target is to finish the rollout by the end of 2027. It expected more than 880 by the end of 2026: our count stood at 804 on Dec 31, 2026, 76 short."
      );
    }
  });

  test("met after its day: the day it was met", () => {
    expect(said(CLOCKS.feb1, 5)).toEndWith(
      "our count stood at 804 on Dec 31, 2026, 76 short (reached Jan 16, 2027)."
    );
  });

  test("once the whole-fleet date is over too, both are in the past tense", () => {
    const late = said(CLOCKS.y2028) ?? "";
    expect(late).toMatch(
      /^United's target was to finish the rollout by the end of 2027: our count stood at [\d,]+ on Dec 31, 2027, [\d,]+ short\. It expected more than 880 by the end of 2026: /
    );
    expect(late).not.toMatch(/target is|expected by/);
  });

  test("no clock leaves a passed date in the present tense, and none judges United", () => {
    for (const clock of Object.values(CLOCKS)) {
      const answer = said(clock) ?? "";
      for (const t of rolloutTargets("UA")) {
        const year = t.deadline.slice(0, 4);
        if (!deadlinePassed(t.deadline, clock)) continue;
        expect(answer).not.toMatch(new RegExp(`(is to finish|expected) by the end of ${year}`));
        expect(answer).toContain(`on Dec 31, ${year}`);
      }
      expect(answer).not.toMatch(/missed|behind|failed/i);
    }
  });
});

describe("the home answer and its FAQPage data say the same sentence", () => {
  const entry = allFaqEntries(uaContent).find((e) => e.q === Q);
  if (!entry) throw new Error(`no "${Q}" on United's home page: nothing is tested`);
  const stats = (clock: number) => ({
    starlinkCount: unitedAt(clock).equipped,
    totalCount: 1639,
    targets: unitedAt(clock).projections,
  });

  test("visible text and JSON-LD carry it at each clock", () => {
    for (const clock of Object.values(CLOCKS)) {
      const sentence = said(clock) as string;
      const visible = plain(
        renderToStaticMarkup(React.createElement("div", null, entry.a(stats(clock))))
      );
      expect(visible).toStartWith(
        `${sentence} Reports say the ERJ-145s are not part of that plan.`
      );
      const ld = JSON.parse(
        homeFaqJsonLd([entry], stats(clock)).replace(/^<script[^>]*>|<\/script>$/g, "")
      );
      const answer: string = ld.mainEntity[0].acceptedAnswer.text;
      expect(answer.replace(/&#x27;|\\u0027/g, "'")).toContain(sentence);
    }
  });

  test("with no targets handed over it gives no date a tense", () => {
    const visible = plain(
      renderToStaticMarkup(
        React.createElement("div", null, entry.a({ starlinkCount: 707, totalCount: 1632 }))
      )
    );
    expect(visible).not.toMatch(/2026|2027/);
    expect(visible).toContain("ERJ-145");
  });

  test("served: United's home page gives the sentence its own targets give today", async () => {
    const db = openSnapshot();
    const now = Date.now();
    const page = (await bodyOf(createApp(db), "/", SITES.united.canonicalHost)).text
      .replace(/<!-- -->/g, "")
      .replace(/&#x27;/g, "'");
    db.close();
    const interim = rolloutTargets("UA").find((t) => t.countWords);
    if (!interim) throw new Error("United has no counted target: nothing is tested");
    const visible = plain(page.slice(page.indexOf(Q)));
    if (deadlinePassed(interim.deadline, now)) {
      expect(visible).toContain(
        `It expected ${interim.countWords} by the end of ${interim.deadline.slice(0, 4)}: our count stood at `
      );
      expect(page).not.toContain(`${interim.countWords} expected by`);
    } else {
      expect(visible).toContain(AHEAD);
    }
    // The page's FAQPage data holds the same sentence as the visible answer.
    const sentence = visible.match(/United's target (is|was) to finish.*?(?= Reports say)/)?.[0];
    expect(sentence).toBeDefined();
    expect(page.split(sentence as string).length).toBeGreaterThanOrEqual(3);
  });
});
