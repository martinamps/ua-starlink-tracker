/**
 * Citable-stat surfaces: the homepage count (what AI answer engines
 * quote) and the /methodology page (what earns the citation). Shape-only —
 * counts and dates come from the snapshot and must survive data drift.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { trackingMethod } from "../src/airlines/published-count";
import { AIRLINES, SITES, lastUpdatedOwner, siteAirline } from "../src/airlines/registry";
import { FLEET_SYNC_STAMP_SENTENCE } from "../src/components/methodology-page";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import { openSnapshot, req, sectionOf } from "./helpers";

let app: ReturnType<typeof createApp>;
let getReader: ReturnType<typeof createReaderFactory>;

beforeAll(() => {
  const db = openSnapshot();
  app = createApp(db);
  getReader = createReaderFactory(db);
});

const getText = async (path: string, host: string) => {
  const res = await app.dispatch(req(path, host));
  return { status: res.status, text: await res.text() };
};

// React SSR interleaves `<!-- -->` between adjacent text expressions; strip
// them so assertions see the sentence as extracted text, the way crawlers do.
const visibleText = (html: string) => html.replace(/<!--.*?-->/g, "");

describe("homepage citable count", () => {
  const airlineSites = Object.values(SITES).filter((s) => s.scope !== "ALL");
  const plain = (html: string) =>
    visibleText(html)
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ");

  test.each(airlineSites.map((s) => [s.key, s] as const))(
    "%s: one starlink-stat element with live numbers, dated on the page",
    async (_key, site) => {
      const { status, text } = await getText("/", site.canonicalHost);
      expect(status).toBe(200);
      // No fleet-total meta yet: nothing citable to check.
      if (getReader(site.scope).getTotalCount() === 0) return;
      expect(text.split('id="starlink-stat"').length - 1).toBe(1);
      // The rollout panel ("981 of 1,516 United aircraft 36% have Starlink")
      // or, on heroes without one, the sentence ("As of July 19, 2026, 160
      // Qatar Airways aircraft have Starlink."). Numbers from data, never pinned.
      const stat = plain(text.slice(text.indexOf('id="starlink-stat"')).slice(0, 2000));
      const cfg = AIRLINES[site.scope as string];
      // An airline known by aircraft type prints a fleet-list sum, which is
      // never said to "have Starlink" (tests/qatar-wording.test.ts).
      const claim = trackingMethod(cfg) === "type" ? "are of" : "have\\s+Starlink";
      expect(stat).toMatch(
        new RegExp(
          // A headline over a by-type partner's aircraft (Alaska's) gives its
          // two parts in place of a share.
          cfg.programmePartners
            ? `[\\d,]+ of [\\d,]+ [^.%]+? ${claim}[^%]*? That is [\\d,]+ `
            : cfg.rollout.rosterIsProgramScope
              ? `[\\d,]+ of [\\d,]+ [^.]+?\\d{1,3}%\\)? ${claim}`
              : `[\\d,]+ [^.]+? aircraft (on our fleet list )?${claim}`
        )
      );
      expect(plain(text)).toMatch(/Data last updated [A-Z][a-z]+ \d{1,2}, \d{4}/);
    }
  );

  test("hub renders no starlink-stat element (no single-fleet number)", async () => {
    const { status, text } = await getText("/", SITES.airline.canonicalHost);
    expect(status).toBe(200);
    expect(text).not.toContain('id="starlink-stat"');
  });

  test("united: the header is dated and the quick answers state the counts", async () => {
    const { text } = await getText("/", SITES.united.canonicalHost);
    const page = plain(text);
    const date = "[A-Z][a-z]+ \\d{1,2}, \\d{4}";
    expect(page).not.toMatch(
      /As of [A-Z][a-z]+ \d{1,2}, \d{4}, [\d,]+ of [\d,]+ United Airlines planes/
    );
    expect(page).not.toContain("Free with MileagePlus");
    expect(page).toMatch(new RegExp(`Updated ${date}`));
    const answers = plain(sectionOf(text, "Quick answers"));
    expect(answers).toMatch(
      new RegExp(
        `Yes\\. [\\d,]+ of [\\d,]+ United aircraft \\(\\S+%\\) have Starlink Wi-Fi as of ${date}\\.`
      )
    );
    expect(answers).toMatch(/[\d,]+ of [\d,]+ \(\S+%\) have it, against [\d,]+ of [\d,]+ mainline/);
  });

  test("united: the date line links to /methodology", async () => {
    const { text } = await getText("/", SITES.united.canonicalHost);
    const dated = visibleText(text).slice(visibleText(text).indexOf("Data last updated"));
    expect(dated.slice(0, dated.indexOf("</p>"))).toContain('href="/methodology"');
  });
});

describe("/methodology gating", () => {
  test.each(Object.values(SITES).map((s) => [s.key, s] as const))(
    "%s: serves iff the feature is on",
    async (_key, site) => {
      const { status } = await getText("/methodology", site.canonicalHost);
      expect(status).toBe(site.features.methodologyPage ? 200 : 404);
    }
  );

  test("page names its own airline and verification cadence", async () => {
    const { text } = await getText("/methodology", SITES.united.canonicalHost);
    expect(text).toContain("United");
    expect(text).toContain("Citing this data");
    expect(text).toContain("starlink-stat");
  });

  test("the daily-sync sentence shows where the fleet sync stamps lastUpdated", async () => {
    const served = Object.values(SITES).filter(
      (s) => s.scope !== "ALL" && s.features.methodologyPage
    );
    for (const site of served) {
      const { status, text } = await getText("/methodology", site.canonicalHost);
      if (status !== 200) continue;
      const fleetMeta = lastUpdatedOwner(siteAirline(site).code) === "fleet-meta";
      expect(visibleText(text).includes(FLEET_SYNC_STAMP_SENTENCE), site.key).toBe(fleetMeta);
    }
    const alaska = await getText("/methodology", SITES.alaska.canonicalHost);
    expect(visibleText(alaska.text)).toContain(FLEET_SYNC_STAMP_SENTENCE);
    const united = await getText("/methodology", SITES.united.canonicalHost);
    expect(visibleText(united.text)).not.toContain(FLEET_SYNC_STAMP_SENTENCE);
  });

  test("the page tells how old an answer can be, and what its date is", async () => {
    const said: Record<string, string> = {
      [SITES.united.canonicalHost]: "We last read the community spreadsheet on",
      [SITES.alaska.canonicalHost]: "We last pulled the fleet list on",
    };
    for (const [host, stamp] of Object.entries(said)) {
      const page = visibleText((await getText("/methodology", host)).text);
      expect(page).toContain(stamp);
      expect(page).toContain("can be up to an hour old");
      // Counts are kept for a minute and odds for up to an hour, so no change
      // is promised on the next page load.
      expect(page).not.toContain("next page load");
      expect(page).not.toContain("first saw Starlink");
    }
  });

  test("the citing note describes the homepage's own stat", async () => {
    const cite = async (host: string) =>
      visibleText((await getText("/methodology", host)).text)
        .split("Citing this data")[1]
        .split("is appreciated")[0];
    expect(await cite(SITES.united.canonicalHost)).toContain("the percentage");
    // Alaska's headline counts Hawaiian's jets too, and gives no percentage.
    const alaska = await cite(SITES.alaska.canonicalHost);
    expect(alaska).toContain("own count and ours, each with its fleet total");
    expect(alaska).not.toContain("percentage");
  });

  test("sitemap lists /methodology only where it serves", async () => {
    for (const site of Object.values(SITES)) {
      const { text } = await getText("/sitemap.xml", site.canonicalHost);
      expect(
        text.includes(`https://${site.canonicalHost}/methodology`),
        `${site.key} sitemap`
      ).toBe(site.features.methodologyPage);
    }
  });

  test("llms.txt points agents at the starlink-stat count", async () => {
    const { text } = await getText("/llms.txt", SITES.united.canonicalHost);
    expect(text).toContain("starlink-stat");
    expect(text).toContain("/methodology");
  });
});
