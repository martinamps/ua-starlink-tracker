/**
 * Wave 1+2 content surfaces: /timeline, the /how-to-check + /is-starlink-free
 * intent pages, the popular-flights / sibling-link blocks that un-orphan the
 * flight permalink corpus, and the structured-data additions (per-page
 * og:type, Dataset on /methodology, ItemList on /fleet and /routes).
 *
 * Shape-only where data is involved — counts come from the snapshot and must
 * survive drift.
 */

import { afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import React from "react";
import ReactDOMServer from "react-dom/server";
import { SITES, type SiteConfig } from "../src/airlines/registry";
import ChromePage, {
  CHROME_OG_IMAGE_URL,
  CHROME_PAGE_UPDATED,
  CHROME_PAGE_URL,
  EXTENSION_MULTI_AIRLINE_LIVE,
  chromeMetaDescription,
  chromeSoftwareJsonLd,
  extensionCoverage,
} from "../src/components/chrome-page";
import { freeAccessAnswer } from "../src/components/is-starlink-free-page";
import { getTimeline, hasTimeline } from "../src/components/timeline-page";
import {
  cacheFlightRoute,
  getPopularFlights,
  getRouteFlightNumbers,
  getRouteSummary,
  seedFleetAnchors,
} from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { API_RATE_LIMIT, createApp } from "../src/server/app";
import { CHROME_EXTENSION_URL } from "../src/utils/chrome-extension";
import { deadlinePassed } from "../src/utils/deadline";
import { addFlight, makeSyntheticDb, openSnapshot, req } from "./helpers";

let app: ReturnType<typeof createApp>;
let db: ReturnType<typeof openSnapshot>;
let getReader: ReturnType<typeof createReaderFactory>;

beforeAll(() => {
  db = openSnapshot();
  app = createApp(db);
  getReader = createReaderFactory(db);
});

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;

// React SSR interleaves `<!-- -->` between adjacent text expressions; strip
// them so assertions see the text the way crawlers extract it.
const visible = (html: string) => html.replace(/<!--.*?-->/g, "");

const getText = async (path: string, host: string) => {
  const res = await app.dispatch(req(path, host, { headers: { Accept: "text/html" } }));
  return { status: res.status, text: visible(await res.text()) };
};

// ─────────────────────────────────────────────────────────────────────────────

describe("/timeline", () => {
  afterEach(() => setSystemTime());

  test("timeline data exists for UA and stays chronological", () => {
    expect(hasTimeline("UA")).toBe(true);
    const t = getTimeline("UA");
    expect(t).not.toBeNull();
    expect(t?.milestones.length).toBeGreaterThan(0);
    expect(t?.targets.length).toBeGreaterThan(0);
    const dates = (t?.milestones ?? []).map((m) => m.date);
    expect([...dates].sort()).toEqual(dates);
    // Month precision where the source gives only a month; never an invented day.
    for (const d of dates) expect(d).toMatch(/^\d{4}-\d{2}(-\d{2})?$/);
  });

  test("united: renders milestones, targets, and the live count", async () => {
    // The clock is read once and held: left running, a start in a target
    // date's last second served the page before midnight and sorted the
    // targets after it, and the test failed on the clock alone.
    const now = Date.now();
    setSystemTime(new Date(now));
    const { status, text } = await getText("/timeline", UA);
    expect(status).toBe(200);
    // Machine-readable milestone dates survive into the markup (React SSR
    // keeps the camelCase spelling; HTML attribute names are case-insensitive).
    for (const m of getTimeline("UA")?.milestones ?? []) {
      expect(text, m.title).toContain(`dateTime="${m.date}"`);
    }
    // Targets stay in their own sections, never among the milestones: those
    // still ahead under "What's next", those whose day is over under their own.
    const stated = getTimeline("UA")?.targets ?? [];
    const over = stated.filter((t) => deadlinePassed(t.by, now));
    if (over.length < stated.length) expect(text).toContain("What&#x27;s next");
    else expect(text).not.toContain("What&#x27;s next");
    if (over.length > 0) expect(text).toContain("Target dates that have passed");
    else expect(text).not.toContain("Target dates that have passed");
    // Leads with the live number, not a hardcoded one.
    const count = getReader("UA").getStarlinkPlanes().length;
    expect(text.replace(/<!-- -->/g, "")).toMatch(
      new RegExp(`${count.toLocaleString("en-US")}</strong> of <strong[^>]*>[\\d,]+</strong>`)
    );
    expect(text).toContain("have Starlink as of");
    expect(text).toContain('role="img"');
    // Links into the live surfaces.
    expect(text).toContain('href="/check-flight"');
    expect(text).toContain('href="/fleet"');
    // ItemList of milestones for structured data.
    expect(text).toContain('"@type":"ItemList"');
  });

  test("every milestone and target carries a linkable primary source", () => {
    const t = getTimeline("UA");
    for (const entry of [...(t?.milestones ?? []), ...(t?.targets ?? [])]) {
      expect(entry.source.label.length, entry.source.label).toBeGreaterThan(0);
      // A bare publisher name is not a citation a reader can check.
      expect(entry.source.url, entry.source.label).toMatch(/^https:\/\//);
      expect(entry.source.published, entry.source.label).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  test("sources render as real outbound links", async () => {
    const { text } = await getText("/timeline", UA);
    for (const m of getTimeline("UA")?.milestones ?? []) {
      expect(text, m.title).toContain(`href="${m.source.url}"`);
    }
    for (const t of getTimeline("UA")?.targets ?? []) {
      expect(text, t.when).toContain(`href="${t.source.url}"`);
    }
  });

  test("sitemap + llms.txt advertise /timeline only where it serves", async () => {
    for (const site of Object.values(SITES)) {
      const { text } = await getText("/sitemap.xml", site.canonicalHost);
      expect(text.includes(`https://${site.canonicalHost}/timeline`), `${site.key} sitemap`).toBe(
        site.features.timelinePage
      );
    }
    const { text } = await getText("/llms.txt", UA);
    expect(text).toContain("/timeline");
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("intent pages", () => {
  test("united /how-to-check: steps, checker links, HowTo JSON-LD", async () => {
    const { status, text } = await getText("/how-to-check", UA);
    expect(status).toBe(200);
    expect(text).toContain('href="/check-flight"');
    expect(text).toContain('"@type":"HowTo"');
    expect(text).toContain('"@type":"HowToStep"');
    // Cross-links its sibling intent page.
    expect(text).toContain('href="/is-starlink-free"');
  });

  test("united /is-starlink-free: direct answer and live count", async () => {
    const { status, text } = await getText("/is-starlink-free", UA);
    expect(status).toBe(200);
    expect(text).toContain("MileagePlus");
    expect(text).toContain('href="/check-flight"');
    const count = getReader("UA").getStarlinkPlanes().length;
    expect(text).toContain(`${count.toLocaleString("en-US")} of `);
  });

  // United's own instructions don't mention the ads before the connection;
  // reviewers do. The page says whose report it is and its date, never a
  // standing fact of ours.
  test("/is-starlink-free gives the ad step as a named, dated review's report", async () => {
    const { text } = await getText("/is-starlink-free", UA);
    const said = text.replace(/<!-- -->/g, "");
    expect(said).toMatch(
      /A \w+ review dated [A-Z][a-z]{2} \d{1,2}, \d{4} reports [^.]*\bads\b[^.]*\./
    );
    expect(said).not.toMatch(/you watch [^.]*\bad\b/);
  });

  test("/is-starlink-free emits no FAQPage — the homepage owns that question", async () => {
    // The block's questions had no visible Q&A (Google requires markup to match
    // rendered content) and its lead question duplicated the homepage FAQ's
    // verbatim with a different answer — two entities for one question.
    const { text } = await getText("/is-starlink-free", UA);
    expect(text).not.toContain('"@type":"FAQPage"');
    expect((await getText("/", UA)).text).toContain('"@type":"FAQPage"');
  });

  test("llms.txt quotes the page's own access answer, not different fine print", async () => {
    for (const [host, code] of [
      [UA, "UA"],
      [AS, "AS"],
    ] as const) {
      const { text } = await getText("/llms.txt", host);
      const answer = freeAccessAnswer(code);
      expect(answer).not.toBeNull();
      expect(text).toContain(answer as string);
      expect(text).toContain(`https://${host}/is-starlink-free`);
      expect(text).toContain(`https://${host}/how-to-check`);
    }
  });

  // Alaska's page restates Alaska's and Hawaiian's own words and nothing
  // else: every receipt is the airline's own page, dated, and no general
  // line of ours about speeds or older systems stands in for them.
  test("alaska /is-starlink-free: Atmos Rewards answer, Hawaiian section, every source the airline's own and dated", async () => {
    const { status, text } = await getText("/is-starlink-free", AS);
    expect(status).toBe(200);
    expect(text).toContain("Atmos Rewards");
    expect(text).toContain("Is it free on Hawaiian too?");
    expect(text).toContain('href="/check-flight"');
    expect(text).not.toContain("Fast enough to stream, with coverage over oceans.");
    expect(text).not.toContain("Most of the rest have an older system");
    const receipts = [...text.matchAll(/data-source-by="(\w+)"/g)].map((m) => m[1]);
    expect(receipts.length).toBeGreaterThan(0);
    expect(new Set(receipts)).toEqual(new Set(["airline"]));
    // The receipts' own links: the site shell's outbound links aren't sources.
    const links = [
      ...text.matchAll(/<a href="(https:[^"]+)"[^>]*class="underline decoration-dotted/g),
    ].map((m) => m[1]);
    expect(links.length).toBe(receipts.length);
    expect(links.length).toBeGreaterThan(0);
    for (const url of links) expect(new URL(url).hostname).toBe("news.alaskaair.com");
    const dates = [...text.matchAll(/<time dateTime="(\d{4}-\d{2}-\d{2})"/g)].map((m) => m[1]);
    expect(dates.length).toBe(receipts.length);
    expect(text).not.toContain('"@type":"FAQPage"');
  });

  test("alaska /how-to-check: HowTo steps, the flight check, and no word on when Alaska assigns aircraft", async () => {
    const { status, text } = await getText("/how-to-check", AS);
    expect(status).toBe(200);
    expect(text).toContain('"@type":"HowTo"');
    expect(text).toContain('href="/check-flight"');
    expect(text).toContain('href="/methodology"');
    expect(text).toContain('href="/is-starlink-free"');
    expect(text).not.toMatch(/2 days/);
  });

  // An Alaska answer about a known aircraft is verified only for a type
  // alaskaair.com settles; the lines a search result or an assistant shows
  // must not promise more than the page body.
  test("/how-to-check summaries promise no verified answer", async () => {
    const descriptions = (html: string) =>
      [
        html.match(/<meta name="description" content="([^"]*)"/)?.[1],
        html.match(/"@type":"HowTo"[\s\S]*?"description":"([^"]*)"/)?.[1],
      ].filter((d): d is string => d !== undefined);
    const alaska = descriptions((await getText("/how-to-check", AS)).text);
    expect(alaska.length).toBe(2);
    for (const d of alaska) expect(d).not.toMatch(/verified/i);
    const united = descriptions((await getText("/how-to-check", UA)).text);
    expect(united.length).toBe(2);
    // Nor do United's: a check near departure may get no answer from united.com.
    for (const d of united) expect(d).not.toMatch(/verified/i);

    const line = (llms: string) => llms.split("\n").find((l) => l.includes("/how-to-check)")) ?? "";
    expect(line((await getText("/llms.txt", AS)).text)).not.toMatch(/verified/i);
    expect(line((await getText("/llms.txt", UA)).text)).toMatch(/verified/i);
  });

  test("intent pages 404 where the feature is off", async () => {
    for (const site of Object.values(SITES)) {
      if (site.features.intentPages) continue;
      const { status } = await getText("/how-to-check", site.canonicalHost);
      expect(status, `/how-to-check on ${site.key}`).toBe(404);
    }
    for (const site of [SITES.hawaiian, SITES.qatar]) {
      const { status } = await getText("/is-starlink-free", site.canonicalHost);
      expect(status, `/is-starlink-free on ${site.key}`).toBe(404);
    }
    // The hub serves every airline's terms at /is-starlink-free
    // (free-terms.test.ts), and still has no flight check to explain.
    expect((await getText("/how-to-check", SITES.airline.canonicalHost)).status).toBe(404);
  });

  test("sitemap advertises intent pages only where they serve", async () => {
    for (const site of Object.values(SITES)) {
      const { text } = await getText("/sitemap.xml", site.canonicalHost);
      for (const [path, feature] of [
        ["/how-to-check", "intentPages"],
        ["/is-starlink-free", "freePage"],
      ] as const) {
        expect(
          text.includes(`https://${site.canonicalHost}${path}`),
          `${site.key} sitemap ${path}`
        ).toBe(site.features[feature]);
      }
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("/chrome extension page", () => {
  const CANONICAL = `<link rel="canonical" href="${CHROME_PAGE_URL}"`;
  const HUB = SITES.airline.canonicalHost;
  const decode = (html: string) =>
    visible(html)
      .replace(/&#x27;/g, "'")
      .replace(/&amp;/g, "&");
  const render = (site: SiteConfig, live: boolean) =>
    decode(ReactDOMServer.renderToStaticMarkup(React.createElement(ChromePage, { site, live })));
  const jsonLdTypes = (html: string) =>
    [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(
      (m) => JSON.parse(m[1]) as Record<string, unknown>
    );

  test("serves on every host; only canonical and og:url point at United's", async () => {
    for (const site of Object.values(SITES)) {
      const { status, text } = await getText("/chrome", site.canonicalHost);
      expect(status, site.key).toBe(200);
      expect(text, site.key).toContain(CANONICAL);
      expect(text, site.key).toContain(`property="og:url" content="${CHROME_PAGE_URL}"`);
      expect(text, site.key).toContain(`property="og:image" content="${CHROME_OG_IMAGE_URL}"`);
      expect(text, site.key).toContain(`name="twitter:image" content="${CHROME_OG_IMAGE_URL}"`);
      expect(text, site.key).toContain(CHROME_EXTENSION_URL);
      expect(text, site.key).toMatch(/<img [^>]*width="505"[^>]*height="598"/);
    }
  });

  test("hub and Alaska keep their own WebSite/WebPage JSON-LD beside the app block", async () => {
    for (const host of [HUB, AS, UA]) {
      const { text } = await getText("/chrome", host);
      const blocks = jsonLdTypes(text);
      const byType = (t: string) => blocks.find((b) => b["@type"] === t);
      expect(byType("WebSite")?.url, host).toBe(`https://${host}/`);
      expect(byType("WebPage")?.url, host).toBe(`https://${host}/chrome`);
      expect(byType("WebPage")?.dateModified, host).toBe(CHROME_PAGE_UPDATED);
      const app = byType("SoftwareApplication");
      expect(app?.applicationCategory, host).toBe("TravelApplication");
      expect(app?.url, host).toBe(CHROME_PAGE_URL);
      expect(app, host).not.toHaveProperty("aggregateRating");
      expect(byType("FAQPage"), host).toBeDefined();
    }
  });

  test("other pages keep their own host in canonical and og:image", async () => {
    const { text } = await getText("/fleet", AS);
    expect(text).toContain(`<link rel="canonical" href="https://${AS}/fleet"`);
    expect(text).toContain(`property="og:image" content="https://${AS}/`);
  });

  test("1.2.0 copy (flag off) promises only what 1.2.0 does", () => {
    const html = render(SITES.united, false);
    expect(html).toContain(
      "Badges appear once the airline assigns the aircraft, about 2 days before departure."
    );
    expect(html).toContain(
      "The assigned aircraft has Starlink, per the airline's site or fleet data."
    );
    expect(html).toContain("Most often, no aircraft is assigned yet");
    expect(html).toContain(
      "it sends only the flight number and the date to unitedstarlinktracker.com."
    );
    expect(html).toContain("Next version");
    for (const v2 of ["weakest leg", "Hover a badge", "airport codes", "A small badge on every"]) {
      expect(html, v2).not.toContain(v2);
    }
  });

  test("2.1.1 copy (flag on) names every airline and the 2.x behaviour", () => {
    const html = render(SITES.united, true);
    expect(html).toContain("A small badge on United, Alaska, Hawaiian and Qatar results");
    expect(html).toContain("confirmed Starlink-equipped on the airline's own site");
    expect(html).toContain("judged by its weakest leg");
    expect(html).toContain("Hover a badge for the full explanation.");
    expect(html).toContain("the departure and arrival airport codes and the extension's version");
    expect(html).not.toContain("Next version");
  });

  // The page cannot know whether the next version was uploaded, is in review
  // or when it lands: it once said "in Chrome Web Store review" while the
  // upload still waited on a person. It says what is published, what the next
  // version holds, and that it is not published, on every host and in the
  // places that repeat the page (meta, JSON-LD, FAQ, llms.txt).
  test("flag off: no word about an upload, a review, an approval or a date", async () => {
    const PROMISE =
      /\b(in|under|awaiting|pending)\s+(Chrome Web Store\s+|store\s+)?review\b|store review|\b(uploaded|submitted|approved)\b|\barriv(e|es|ing)\b|\bcoming soon\b|\bnext update\b|more airlines next/i;
    for (const site of Object.values(SITES)) {
      const html = visible(render(site, false));
      expect(html.match(PROMISE)?.[0], site.key).toBeUndefined();
      expect(html, site.key).toContain(
        "The published version covers United and United Express. The next version adds Alaska, Hawaiian and Qatar, and marks Aer Lingus, Virgin Atlantic and SAS flights where the airline says the route or the aircraft type has Starlink. It is not published yet."
      );
      expect(html, site.key).toContain("odds before an aircraft is assigned");
    }
    for (const text of [
      chromeMetaDescription(false),
      extensionCoverage(false),
      JSON.stringify(chromeSoftwareJsonLd(false)),
    ]) {
      expect(text.match(PROMISE)?.[0], text).toBeUndefined();
    }
    expect(extensionCoverage(false)).toContain("not published yet");
    if (EXTENSION_MULTI_AIRLINE_LIVE) return;
    for (const site of Object.values(SITES)) {
      const host = site.canonicalHost;
      const page = (await getText("/chrome", host)).text;
      expect(page.match(PROMISE)?.[0], host).toBeUndefined();
      const llms = await (await app.dispatch(req("/llms.txt", host))).text();
      const section = llms.slice(llms.indexOf("## Chrome extension")).split("\n## ")[0];
      expect(section, host).toContain(extensionCoverage(false, site.scope === "ALL"));
      expect(section.match(PROMISE)?.[0], host).toBeUndefined();
    }
  });

  test("United's FAQ does not say the extension shows odds", async () => {
    const { text } = await getText("/", UA);
    expect(text).not.toContain("shows the same answer on Google Flights");
  });

  test("hub points visitors at real checkers, split by airline", () => {
    const html = render(SITES.airline, EXTENSION_MULTI_AIRLINE_LIVE);
    expect(html).toContain(`href="https://${UA}/check-flight"`);
    expect(html).toContain(`href="https://${AS}/check-flight"`);
    expect(html).toContain(`href="https://${AS}/route-planner"`);
    expect(html).not.toMatch(/href="\/(check-flight|route-planner)"/);
    expect(render(SITES.united, false)).toContain('href="/check-flight"');
  });

  test("meta description leads with coverage and fits the clamp", async () => {
    for (const live of [false, true]) {
      const d = chromeMetaDescription(live);
      expect(d.length, String(live)).toBeLessThanOrEqual(158);
      expect(
        d.startsWith(live ? "United, Alaska, Hawaiian and Qatar" : "United flights today")
      ).toBe(true);
      expect(d.includes("verified")).toBe(live);
    }
    const { text } = await getText("/chrome", UA);
    expect(text).toContain(`name="description" content="${chromeMetaDescription()}"`);
  });

  test("/extension 301s to /chrome with the query string, outside the route table", async () => {
    for (const site of Object.values(SITES)) {
      for (const path of ["/extension", "/extension/", "/extension?ref=x&y=1"]) {
        const res = await app.dispatch(req(path, site.canonicalHost));
        expect(res.status, `${site.key} ${path}`).toBe(301);
        const search = path.includes("?") ? path.slice(path.indexOf("?")) : "";
        expect(res.headers.get("location"), `${site.key} ${path}`).toBe(
          `https://${site.canonicalHost}/chrome${search}`
        );
      }
    }
    expect(app.routeTags).not.toContain("/extension");
  });

  test("sitemap lists it once on United with a fixed lastmod; every llms.txt once", async () => {
    for (const site of Object.values(SITES)) {
      const host = site.canonicalHost;
      const { text: map } = await getText("/sitemap.xml", host);
      expect(map.includes(`https://${host}/chrome<`), `${site.key} sitemap`).toBe(host === UA);
    }
    const { text: map } = await getText("/sitemap.xml", UA);
    expect(map).toMatch(new RegExp(`/chrome</loc>\\s*<lastmod>${CHROME_PAGE_UPDATED}</lastmod>`));
    for (const site of Object.values(SITES)) {
      const { text: llms } = await getText("/llms.txt", site.canonicalHost);
      expect(llms.split(`https://${site.canonicalHost}/chrome`).length - 1, site.key).toBe(1);
      // The airline file's assistants section states the API's limit; the hub's
      // connector section is its own (llms-mcp-section.test.ts).
      if (site.features.mcpPage && site.scope !== "ALL") {
        expect(llms, site.key).toContain(`${API_RATE_LIMIT} req/min/IP`);
      }
    }
  });

  test("footers link it: relative on United, straight to United elsewhere", async () => {
    for (const site of Object.values(SITES)) {
      const { text: home } = await getText("/", site.canonicalHost);
      const href = site.key === "united" ? '"/chrome"' : `"${CHROME_PAGE_URL}"`;
      expect(home, site.key).toContain(`href=${href}`);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("og:type is per-page", () => {
  const ogType = (html: string) => html.match(/property="og:type" content="([^"]*)"/)?.[1];

  test("tool and index pages stay website", async () => {
    for (const path of ["/", "/check-flight", "/fleet", "/routes"]) {
      const { text } = await getText(path, UA);
      expect(ogType(text), path).toBe("website");
    }
  });

  test("editorial pages are article", async () => {
    for (const path of ["/timeline", "/how-to-check", "/is-starlink-free", "/methodology"]) {
      const { text } = await getText(path, UA);
      expect(ogType(text), path).toBe("article");
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("structured data blocks", () => {
  test("/methodology carries Dataset JSON-LD pointing at /api/data", async () => {
    const { text } = await getText("/methodology", UA);
    expect(text).toContain('"@type":"Dataset"');
    expect(text).toContain(`https://${UA}/api/data`);
    expect(text).toContain('"@type":"DataDownload"');
  });

  test("Dataset variableMeasured names exactly the CSV's columns", async () => {
    for (const site of Object.values(SITES).filter((s) => s.features.methodologyPage)) {
      const host = site.canonicalHost;
      const { text } = await getText("/methodology", host);
      const block = [...text.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)]
        .map((m) => JSON.parse(m[1]))
        .find((j) => j["@type"] === "Dataset");
      expect(block, `${site.key} Dataset`).toBeDefined();
      const csv = await getText("/data/starlink-tails.csv", host);
      const header = csv.text.split("\r\n")[0].split(",");
      const vars = block.variableMeasured as {
        "@type": string;
        name: string;
        description: string;
      }[];
      expect(vars.map((v) => v.name)).toEqual(header);
      for (const v of vars) {
        expect(v["@type"]).toBe("PropertyValue");
        expect(v.description.length).toBeGreaterThan(0);
      }
      expect(block.license).toBeUndefined();
    }
  });

  test("the declared distribution is crawlable and visible on the page", async () => {
    // Dataset Search drops (and flags) a distribution robots.txt blocks, and
    // requires the markup to describe content that is actually on the page.
    const robots = await getText("/robots.txt", UA);
    expect(robots.text).toContain("Allow: /api/data");
    expect(robots.text).toContain("Disallow: /api/");
    const { text } = await getText("/methodology", UA);
    expect(text).toContain('href="/api/data"');
    // Hosts without /methodology declare no dataset, so they carve out nothing.
    for (const site of Object.values(SITES)) {
      const r = await getText("/robots.txt", site.canonicalHost);
      expect(r.text.includes("Allow: /api/data"), `${site.key} robots`).toBe(
        site.features.methodologyPage
      );
    }
  });

  test("Dataset cites SEC filing source_urls once anchors are seeded", async () => {
    const sdb = makeSyntheticDb();
    seedFleetAnchors(sdb, [
      {
        airline: "UA",
        as_of_date: "2025-12-31",
        scope: "Mainline fleet in service",
        metric: "mainline_fleet_total",
        value: "1066",
        source_form: "UAL 10-K FY2025",
        source_url: "https://www.sec.gov/Archives/edgar/data/100517/test-filing.htm",
      },
    ]);
    const sapp = createApp(sdb);
    const res = await sapp.dispatch(req("/methodology", UA));
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).toContain(
      '"citation":["https://www.sec.gov/Archives/edgar/data/100517/test-filing.htm"]'
    );
    expect(text).toContain('"temporalCoverage":"2025-12-31/.."');
    sdb.close();
  });

  test("Dataset temporalCoverage starts no later than the first dated install", async () => {
    const text = await (await app.dispatch(req("/methodology", UA))).text();
    const start = text.match(/"temporalCoverage":"(\d{4}-\d{2}-\d{2})\/\.\."/)?.[1];
    const firstInstall = getReader("UA").getDailyInstalls()[0]?.day;
    if (!firstInstall) return;
    expect(start).toBeDefined();
    expect((start as string) <= firstInstall).toBe(true);
  });

  test("/fleet and /routes carry ItemList JSON-LD", async () => {
    for (const path of ["/fleet", "/routes"]) {
      const { text } = await getText(path, UA);
      // A snapshot with no fresh schedule has no routes to list
      // (tests/no-fresh-schedule.test.ts).
      if (text.includes("We have no fresh schedule")) continue;
      expect(text, path).toContain('"@type":"ItemList"');
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("popular flights (permalink un-orphaning)", () => {
  test("getPopularFlights returns canonical marketing numbers with route context", () => {
    const flights = getPopularFlights(db, "UA");
    expect(flights.length).toBeGreaterThan(0);
    for (const f of flights) {
      expect(f.flight_number).toMatch(/^UA[1-9]\d{0,3}$/);
      expect(f.times).toBeGreaterThan(0);
      if (f.origin !== null) {
        expect(f.origin).toMatch(/^[A-Z]{3}$/);
        expect(f.destination).toMatch(/^[A-Z]{3}$/);
      }
    }
    // Ranked: times never increases down the list.
    const times = flights.map((f) => f.times);
    expect([...times].sort((a, b) => b - a)).toEqual(times);
  });

  test("hub reader returns none (permalinks are tenant pages)", () => {
    expect(getReader("ALL").getPopularFlights()).toEqual([]);
  });

  test("normalization: padded spellings collapse, foreign prefixes drop", () => {
    const sdb = makeSyntheticDb();
    cacheFlightRoute(sdb, "UA0042", "SFO", "EWR", 3600);
    cacheFlightRoute(sdb, "UA42", "SFO", "EWR", 3600);
    cacheFlightRoute(sdb, "UAL99", "DEN", "ORD", 3600);
    const flights = getPopularFlights(sdb, "UA");
    expect(flights.map((f) => f.flight_number)).toEqual(["UA42"]);
    expect(flights[0].times).toBe(2);
    expect(flights[0].origin).toBe("SFO");
    sdb.close();
  });

  test("the route is the one the number flies next, else the one seen most", () => {
    const sdb = makeSyntheticDb();
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 3; i++) {
      cacheFlightRoute(sdb, "UA3705", "YYZ", "EWR", 3600);
      cacheFlightRoute(sdb, "UA3706", "DEN", "ORD", 3600);
    }
    addFlight(sdb, "N1AAA", "UA3705", "PDX", now + 3600, { arrivalAirport: "EWR" });
    addFlight(sdb, "N1AAA", "UA3706", "IAH", now - 7200, { arrivalAirport: "EWR" });
    const routes = Object.fromEntries(
      getPopularFlights(sdb, "UA").map((f) => [f.flight_number, `${f.origin}-${f.destination}`])
    );
    expect(routes).toEqual({ UA3705: "PDX-EWR", UA3706: "DEN-ORD" });
    sdb.close();
  });

  test("/, /check-flight and /routes render the block, and its links resolve", async () => {
    const flights = getPopularFlights(db, "UA");
    expect(flights.length).toBeGreaterThan(0);
    const first = flights[0];
    for (const path of ["/", "/check-flight", "/routes"]) {
      const { status, text } = await getText(path, UA);
      expect(status, path).toBe(200);
      expect(text, `${path} popular block`).toContain("data-popular-flights");
      expect(text, `${path} links ${first.flight_number}`).toContain(
        `href="/check-flight/${first.flight_number}"`
      );
    }
    // Every advertised permalink actually serves (same gate as the sitemap).
    for (const f of flights.slice(0, 5)) {
      const { status } = await getText(`/check-flight/${f.flight_number}`, UA);
      expect(status, f.flight_number).toBe(200);
    }
  });

  test("hub homepage renders no popular-flights block", async () => {
    const { text } = await getText("/", SITES.airline.canonicalHost);
    expect(text).not.toContain("data-popular-flights");
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("the rendered 404 for a non-flight segment", () => {
  test("stays shared-cacheable so a crawler sweep is absorbed at the edge", async () => {
    const res = await app.dispatch(req("/check-flight/notaflight", UA));
    expect(res.status).toBe(404);
    const cache = res.headers.get("Cache-Control") ?? "";
    expect(cache).toContain("public");
    expect(cache).toContain("s-maxage=");
    expect(cache).not.toContain("no-store");
  });

  test("carries no per-visitor content, so caching it is safe", async () => {
    // The passenger probe is the one part of a sub-page render that varies by
    // client IP; the shared-cache variant must never carry it, or one visitor's
    // render gets served to another.
    const { text } = await getText("/check-flight/notaflight", UA);
    expect(text).not.toContain("onboard.united.com");
  });

  test("still renders the working lookup form, not the bare 404 body", async () => {
    const { status, text } = await getText("/check-flight/notaflight", UA);
    expect(status).toBe(404);
    expect(text).toContain('id="check-flight-form"');
    expect(text).toContain("noindex");
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("sibling links between same-route flight numbers", () => {
  test("the narrow reader agrees with getRouteSummary on the same pair", () => {
    const sdb = makeSyntheticDb();
    cacheFlightRoute(sdb, "UA111", "SFO", "EWR", 3600);
    cacheFlightRoute(sdb, "UA222", "SFO", "EWR", 5400);
    const narrow = getRouteFlightNumbers(sdb, "SFO", "EWR", "UA");
    const full = getRouteSummary(sdb, "SFO", "EWR", "UA");
    expect(narrow.flightNumbers).toEqual(full.flightNumbers);
    expect(narrow.durationSec).toEqual(full.durationSec);
    sdb.close();
  });

  test("a permalink links laterally to other numbers on its route", async () => {
    const sdb = makeSyntheticDb();
    // Siblings from history alone need more than one sighting.
    for (const fn of ["UA111", "UA222", "UA333"]) {
      cacheFlightRoute(sdb, fn, "SFO", "EWR", 3600);
      cacheFlightRoute(sdb, fn, "SFO", "EWR", 3600);
    }
    const sapp = createApp(sdb);
    const res = await sapp.dispatch(req("/check-flight/UA111", UA));
    const text = visible(await res.text());
    expect(res.status).toBe(200);
    expect(text).toContain("Other SFO → EWR flights");
    expect(text).toContain('href="/check-flight/UA222"');
    expect(text).toContain('href="/check-flight/UA333"');
    // Never links itself.
    expect(text).not.toContain('href="/check-flight/UA111"');
    sdb.close();
  });

  test("a flight with no recorded route renders no sibling block", async () => {
    const sdb = makeSyntheticDb();
    cacheFlightRoute(sdb, "UA555", "SFO", "EWR", 3600);
    const sapp = createApp(sdb);
    const res = await sapp.dispatch(req("/check-flight/UA555", UA));
    const text = visible(await res.text());
    expect(res.status).toBe(200);
    expect(text).not.toContain("Other flights on");
    sdb.close();
  });
});
