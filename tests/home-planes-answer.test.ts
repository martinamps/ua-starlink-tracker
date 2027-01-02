/**
 * United's home answer on why its share and ours can differ. United said
 * "more than half of daily flights" on 12 Nov 2026 and "more than half of
 * United planes" on 16 Dec 2026, when the page showed ~48% of its roster.
 * Both can hold: United's figure is of its own fleet (~1,600 in its Q3 2026
 * investor update); ours holds planes United's doesn't and leaves out
 * the ERJ-145s it does. The answer names both sides of that gap, never one,
 * and ranks neither share, so it holds before and after ours passes half.
 */
import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { allFaqEntries } from "../src/airlines/content";
import { content as uaContent } from "../src/airlines/content/ua";
import { homeFaqJsonLd } from "../src/components/faq";
import { fmt, pct } from "../src/components/ui/format";
import { plain } from "./target-fixture";

const Q = "Do all United flights have Starlink?";
const entry = allFaqEntries(uaContent).find((e) => e.q === Q);
if (!entry) throw new Error(`no "${Q}" on United's home page: nothing is tested`);

const STATS = { starlinkCount: 790, totalCount: 1649 };
const render = (stats: typeof STATS) =>
  renderToStaticMarkup(React.createElement("div", null, entry.a(stats)));
// plain() spaces out every tag; the FAQPage text closes them up.
const words = (markup: string) => plain(markup).replace(/ ([,.])/g, "$1");
const html = render(STATS);
const visible = words(html);

describe("United's planes claim beside our share", () => {
  test("our share and total come from the stats, unchanged", () => {
    expect(visible).toStartWith(
      `No, not yet. ${pct(STATS.starlinkCount, STATS.totalCount)} of the ${fmt(STATS.totalCount)} planes we count have it`
    );
  });

  test("United's planes claim is dated, sourced in words, and linked to a press copy", () => {
    expect(visible).toContain("December 16, 2026 release");
    expect(visible).toContain("more than half of its planes have Starlink");
    expect(visible).toContain("more than half of its daily flights");
    expect(visible).toContain("regional jets, most of which have Starlink, fly more trips a day");
    expect(html).toContain("https://www.prnewswire.com/news-releases/");
  });

  test("it names both sides of the gap, and no one-sided count", () => {
    expect(visible).toContain("about 1,600 planes");
    expect(visible).toContain("mostly SkyWest's older CRJ-200s, which don't have Starlink.");
    // Planes that left United leave our total too (roster.ts LEFT_FLEET_AFTER_SEC).
    expect(visible).not.toMatch(/A319s|A320s/);
    expect(visible).toContain("It leaves out the ERJ-145s");
    expect(visible).toContain("aren't expected to get Starlink");
    expect(visible).not.toContain("aren't getting Starlink");
    expect(visible).not.toMatch(/about 100|\b97\b/);
  });

  test("it claims no more than the sources show", () => {
    expect(visible).toContain("both can be true");
    expect(visible).not.toContain("both are true");
  });

  test.each([
    ["48%", 775, 1613],
    ["49%", 806, 1613], // 49.97%, the last count under half
    ["50%", 807, 1614], // exactly half
    ["50%", 807, 1613], // the first count over half
    ["51%", 823, 1613],
    ["60%", 968, 1613],
  ])("at %s (%i of %i) it states our share and ranks it against none", (share, n, total) => {
    const at = words(render({ starlinkCount: n, totalCount: total }));
    expect(at).toContain(`${share} of the ${fmt(total)} planes we count have it`);
    expect(at).toContain("United's figures and ours can differ");
    expect(at).not.toMatch(/\b(higher|lower|larger|smaller|bigger|fewer|less|below|above)\b/i);
    expect(at).toContain("more than half of its planes");
    expect(at).toContain("more than half of its daily flights");
  });

  test("the FAQPage data carries the same text as the page", () => {
    const ld = JSON.parse(homeFaqJsonLd([entry], STATS).replace(/^<script[^>]*>|<\/script>$/g, ""));
    const answer: string = ld.mainEntity[0].acceptedAnswer.text.replace(/&#x27;|\\u0027/g, "'");
    expect(answer).toBe(visible);
  });
});
