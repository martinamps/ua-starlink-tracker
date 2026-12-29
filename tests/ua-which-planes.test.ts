/**
 * United's home answers on which planes have Starlink, from the counts as they
 * stand. "Mostly United Express regional jets" was a fixed lead and went false
 * once mainline passed Express in number (Express still the likelier by share).
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ContentStats } from "../src/airlines/content";
import { content as uaContent } from "../src/airlines/content/ua";

const plain = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();

const stats = (express: number, mainline: number, extra: Partial<ContentStats> = {}) =>
  ({
    starlinkCount: express + mainline,
    totalCount: 459 + 1183,
    fleetStats: {
      express: { starlink: express, total: 459 },
      mainline: { starlink: mainline, total: 1183 },
    },
    ...extra,
  }) as ContentStats;

const answer = (q: string, s: ContentStats): string => {
  const items = [...(uaContent.answers ?? []), ...uaContent.faq.flatMap((f) => f.items)];
  const entry = items.find((i) => i.q === q);
  if (!entry) throw new Error(`no answer for ${q}`);
  return plain(renderToStaticMarkup(entry.a(s) as React.ReactElement));
};

const WHICH = "Which United planes have Starlink?";
const INTL = "Does United have Starlink on international flights?";

describe("which United planes have Starlink", () => {
  test("Express ahead in number and share: mostly Express", () => {
    expect(answer(WHICH, stats(356, 340))).toBe(
      "Mostly United Express regional jets: 356 of 459 (77%) have it, against 340 of 1,183 mainline aircraft (28%). The fleet page lists every plane."
    );
  });

  test("mainline ahead in number, Express by share: never 'mostly Express'", () => {
    const text = answer(WHICH, stats(356, 402));
    expect(text).not.toContain("Mostly");
    expect(text).toBe(
      "United Express regional jets are the likeliest to have it: 356 of 459 Express jets (77%) have it, against 402 of 1,183 mainline aircraft (33%). More of the Starlink planes are mainline jets, because the mainline fleet is larger. The fleet page lists every plane."
    );
  });

  test("mainline ahead by share too", () => {
    expect(answer(WHICH, stats(100, 900))).toStartWith(
      "Mainline aircraft are the likeliest to have it: 100 of 459 Express jets (21%)"
    );
  });
});

describe("international answer states today's widebody count", () => {
  test("with /fleet's widebody rows", () => {
    expect(answer(INTL, stats(356, 402, { widebody: { starlink: 11, total: 247 } }))).toStartWith(
      "On some. Today 11 of 247 United widebodies have it. The first widebody customer flight with it was UA14"
    );
  });

  test("without them, the answer stands as before", () => {
    expect(answer(INTL, stats(356, 402))).toStartWith(
      "On some. The first widebody customer flight with it was UA14"
    );
  });
});
