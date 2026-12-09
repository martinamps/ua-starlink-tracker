/**
 * The pages assistants send people to open with one dated sentence that
 * answers the page's question by itself, from the page's own figures, and
 * llms.txt states the same words. Shapes, not values:
 * the snapshot's counts drift.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { content as asContent } from "../src/airlines/content/as";
import { SITES } from "../src/airlines/registry";
import { AIRLINE_FACTS, latestSourceDate } from "../src/airlines/rollout-facts";
import { longSourceDate } from "../src/components/ui/format";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot } from "./helpers";

const UNITED = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const ALASKA = SITES.alaska.canonicalHost;

// "As of November 30, 2026, ": every host writes the month in full.
const DATED = /^As of [A-Z][a-z]+ \d{1,2}, \d{4}, /;

const newestFact = AIRLINE_FACTS.map(latestSourceDate).sort().at(-1) ?? "";

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

const plainText = (s: string) =>
  s
    .replace(/<!-- -->/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"');

/** The first paragraph after the page's H1, as text. */
function opening(html: string): string {
  const m = html.match(/<\/h1>\s*<p[^>]*>([\s\S]*?)<\/p>/);
  if (!m) throw new Error("no paragraph after the H1");
  return plainText(m[1].replace(/<[^>]+>/g, ""));
}

/** The "Data last updated" stamp the homepage closes with. */
const footerDate = (html: string) =>
  plainText(html).match(/Data last updated ([A-Z][a-z]+ \d{1,2}, \d{4})/)?.[1];

describe("homepages open with their dated answer", () => {
  for (const host of [UNITED, HUB, ALASKA]) {
    test(`${host}/ opens with one dated sentence, the page's own date`, async () => {
      const { status, text } = await bodyOf(app, "/", host);
      expect(status).toBe(200);
      const first = opening(text);
      expect(first).toMatch(DATED);
      expect(first.endsWith(".")).toBe(true);
      // One sentence: no full stop before the last but the date's own commas.
      expect(first.slice(0, -1)).not.toMatch(/\.\s/);
      // The hub's count comes from the dated facts, so the newest of them
      // dates it; the airline sites' counts carry the data's own stamp.
      const date = host === HUB ? longSourceDate(newestFact) : footerDate(text);
      expect(first).toContain(`As of ${date},`);
    });

    test(`${host}/llms.txt points to the homepage with the same sentence`, async () => {
      const page = opening((await bodyOf(app, "/", host)).text);
      const { text } = await bodyOf(app, "/llms.txt", host);
      expect(text).toContain(`- [Homepage](https://${host}/): ${page}`);
    });

    test(`${host}/llms.txt describes airline pages only where it lists one`, async () => {
      const { text } = await bodyOf(app, "/llms.txt", host);
      const section = text.split("## The answer, page by page")[1]?.split("\n## ")[0] ?? "";
      const listsAirlinePage = section.includes(`](https://${host}/airlines/`);
      expect(section.includes("Each airline page")).toBe(listsAirlinePage);
    });
  }

  test("United's sentence states the H1's count and the share", async () => {
    const { text } = await bodyOf(app, "/", UNITED);
    const h1 = plainText(text.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? "").replace(
      /<[^>]+>/g,
      ""
    );
    const [, n, total] = h1.match(/([\d,]+) of ([\d,]+) planes have Starlink/) ?? [];
    expect(n).toBeDefined();
    expect(opening(text)).toMatch(
      new RegExp(
        `^As of .+, ${n} of the ${total} United aircraft in the Starlink rollout \\(<?\\d+%\\) have Starlink Wi-Fi\\.$`
      )
    );
  });

  test("the hub's sentence counts the airlines out of the ones the page lists", async () => {
    const { text } = await bodyOf(app, "/", HUB);
    expect(opening(text)).toMatch(
      /^As of .+, the date of our newest airline source, \d+ of the \d+ airlines we follow fly Starlink Wi-Fi or are installing it\.$/
    );
  });

  test("Alaska's sentence names every part a type rule settles and keeps Alaska's own figure beside ours", () => {
    const leading = {
      fleetStats: {
        express: { starlink: 93, total: 93, unverified: 0, percentage: 100 },
        mainline: { starlink: 12, total: 255, unverified: 0, percentage: 4.7 },
      },
      starlinkCount: 147,
      totalCount: 390,
      asOf: "November 30, 2026",
      noun: "Alaska planes and Hawaiian Airbus jets",
      partners: [{ label: "Hawaiian A321neo & A330", starlink: 42, total: 42 }],
      airlineCount: {
        connected: 151,
        total: 378,
        asOf: "2026-10-26",
        sourceLabel: "Alaska",
        url: "https://example.invalid/",
        leads: true,
        unnamed: [],
        rosterDiff: [],
      },
    };
    // Where the chart leads, the H1 gives its count, and the sentence opens
    // with it, dated, then gives ours as what it is.
    const led = asContent.opening?.(leading, SITES.alaska) ?? "";
    expect(led).toMatch(DATED);
    expect(led).toStartWith(
      "As of October 26, 2026, Alaska's own count is 151 of 378 Alaska planes and Hawaiian Airbus jets with Starlink Wi-Fi. As of November 30, 2026, we count 147 of the 390 on our fleet list, including 93 Alaska regional E175s and 42 Hawaiian A321neo & A330 counted by aircraft type, not checked plane by plane."
    );
    expect(led).not.toMatch(/\d%/);
    // Where it doesn't lead, ours opens and Alaska's stands beside it.
    const stats = { ...leading, airlineCount: { ...leading.airlineCount, leads: false } };
    const line = asContent.opening?.(stats, SITES.alaska) ?? "";
    expect(line).toMatch(DATED);
    expect(line).toContain("we count 147 of the 390 Alaska planes and Hawaiian Airbus jets");
    expect(line).toContain(
      ", including 93 Alaska regional E175s and 42 Hawaiian A321neo & A330 counted by aircraft type, not checked plane by plane;"
    );
    expect(line).toMatch(
      /; Alaska's own count is 151 of 378, as of [A-Z][a-z]{2} \d{1,2}, \d{4}\.$/
    );
    // No share over a sum that adds aircraft counted by type.
    expect(line).not.toMatch(/\d%/);
    expect(asContent.opening?.({ ...stats, asOf: undefined }, SITES.alaska)).toBeNull();
    // The H1 gives Alaska's figure even where our ratio isn't publishable, so
    // the sentence under it still opens with that figure, and gives no ratio
    // of ours.
    const unpublishable = { ...leading, starlinkCount: 0, totalCount: 0, partners: [] };
    const alone = asContent.opening?.(unpublishable, SITES.alaska) ?? "";
    expect(alone).toBe(
      "As of October 26, 2026, Alaska's own count is 151 of 378 Alaska planes and Hawaiian Airbus jets with Starlink Wi-Fi."
    );
  });
});

describe("United's fleet page opens with its dated answer", () => {
  test("/fleet's header sentence is dated, names United, and llms.txt repeats it", async () => {
    const { status, text } = await bodyOf(app, "/fleet", UNITED);
    expect(status).toBe(200);
    const first = opening(text);
    expect(first).toMatch(DATED);
    expect(first).toMatch(/, [\d,]+ of [\d,]+ United aircraft \(<?\d+%\) have Starlink\.$/);
    const llms = (await bodyOf(app, "/llms.txt", UNITED)).text;
    expect(llms).toContain(`- [Fleet](https://${UNITED}/fleet): ${first}`);
  });
});
