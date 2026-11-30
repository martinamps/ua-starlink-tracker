/**
 * The date extractor behind `bun run verify-citations`, on saved bytes.
 *
 * The fixtures are excerpts cut unchanged from two cited pages as fetched on
 * 2026-11-29: the lines around TradeArabia's dateline, and the meta block of
 * flydubai's release. The network check itself never runs in the suite.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dateSkewDays, extractPublishedDates } from "../scripts/citations/pubdate";
import { AIRLINE_FACTS } from "../src/airlines/rollout-facts";

const fixture = (name: string) =>
  readFileSync(join(import.meta.dir, "fixtures", "citations", name), "utf8");

function asOfFor(urlPart: string): string {
  const fact = AIRLINE_FACTS.flatMap((e) => e.facts).find((f) => f.source.url.includes(urlPart));
  if (!fact?.asOf) throw new Error(`no dated fact cites ${urlPart}`);
  return fact.asOf;
}

describe("extractPublishedDates on saved pages", () => {
  test("TradeArabia: the visible dateline wins over the template's datetime", () => {
    const dates = extractPublishedDates(fixture("tradearabia-467516-dateline.html"));
    expect(dates).toEqual([{ iso: "2026-09-03", via: "time element text" }]);
    expect(dateSkewDays(asOfFor("tradearabia.com/News/467516"), dates[0].iso)).toBe(0);
  });

  test("flydubai: article:published_time under a name attribute is read", () => {
    const dates = extractPublishedDates(fixture("flydubai-2026-11-20-head.html"));
    expect(dates.map((d) => d.iso)).toEqual(["2026-11-20"]);
    expect(
      dateSkewDays(
        asOfFor("flydubai-adds-five-destinations-to-its-network-from-december"),
        dates[0].iso
      )
    ).toBe(0);
  });
});

describe("<time> elements", () => {
  const dates = (html: string) => extractPublishedDates(html).map((d) => d.iso);

  test("an agreeing or textless element keeps its datetime", () => {
    expect(dates('<time datetime="2026-05-04T08:00:00Z">May 4, 2026</time>')).toEqual([
      "2026-05-04",
    ]);
    expect(dates('<time datetime="2026-05-04">2 hours ago</time>')).toEqual(["2026-05-04"]);
    expect(dates('<time datetime="2026-05-04"><span>4 May</span></time>')).toEqual(["2026-05-04"]);
    expect(dates('<time class="x" datetime="2026-05-04">')).toEqual(["2026-05-04"]);
  });

  test("a whole-text date that disagrees replaces the attribute", () => {
    expect(dates('<time datetime="2018-03-09">\n  3 September 2026\n</time>')).toEqual([
      "2026-09-03",
    ]);
    expect(dates('<time datetime="2018-03-09">Sept. 3, 2026</time>')).toEqual(["2018-03-09"]);
    expect(dates('<time datetime="2018-03-09">September 3, 2026</time>')).toEqual(["2026-09-03"]);
  });

  test("text that is not only a date is never parsed", () => {
    for (const text of [
      "Posted 3 September 2026 by staff",
      "31 Febtember 2026",
      "0 Sep 2026",
      "3 Sep 2999",
      "<script>3 Sep 2026",
      "",
    ]) {
      expect(dates(`<time datetime="2018-03-09">${text}</time>`)).toEqual(["2018-03-09"]);
    }
  });
});

describe("article:*_time meta", () => {
  test("property and name, in either attribute order", () => {
    for (const html of [
      '<meta property="article:published_time" content="2026-11-20T10:14:00+00:00" />',
      '<meta name="article:published_time" content="2026-11-20T10:14:00+00:00" />',
      '<meta content="2026-11-20T10:14:00+00:00" name="article:published_time" />',
      '<meta content="2026-11-20T10:14:00+00:00" property="article:modified_time" />',
    ]) {
      expect(extractPublishedDates(html).map((d) => d.iso)).toEqual(["2026-11-20"]);
    }
  });
});
