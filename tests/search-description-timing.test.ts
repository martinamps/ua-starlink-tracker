/**
 * A search result says when a flight's answer firms by the rule the flight
 * pages use (aircraft-timing.ts): United, whose check reads the Wi-Fi of the
 * aircraft it assigns, keeps its firm promise word for word; Alaska and
 * Hawaiian say when we see the aircraft and promise nothing firm; Qatar names
 * its schedule's days. The flight checker's description, each flight page's
 * and the route planner's closing words are held to it, as are the WebPage
 * JSON-LD copies a search engine also reads.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { flightDescriptionDateLine, plannerCheckLine } from "../src/airlines/aircraft-timing";
import { SITES, type SiteConfig, siteAirline, verifierReadsWifi } from "../src/airlines/registry";
import { aircraftTiming, oddsBeforeAircraft } from "../src/api/check-flight-core";
import { QATAR_PUBLISHED_DAYS_FORWARD } from "../src/api/qatar-status";
import { clampMetaDescription, createApp } from "../src/server/app";
import { bodyOf, openSnapshot, readableText } from "./helpers";

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

const flightSites = Object.values(SITES).filter((s) => s.features.checkFlightPage);
const unitedLike = flightSites.filter((s) => verifierReadsWifi(siteAirline(s)));
const others = flightSites.filter((s) => !verifierReadsWifi(siteAirline(s)));

const decodeEntities = (s: string) =>
  s
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");

/** The meta and og descriptions, and the WebPage JSON-LD's unclamped copy. */
function descriptions(html: string) {
  const meta = html.match(/<meta name="description" content="([^"]*)"/)?.[1];
  const og = html.match(/<meta property="og:description" content="([^"]*)"/)?.[1];
  const webPage = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)]
    .map((m) => JSON.parse(m[1]))
    .find((j) => j["@type"] === "WebPage");
  return {
    meta: decodeEntities(meta ?? ""),
    og: decodeEntities(og ?? ""),
    jsonLd: String(webPage?.description ?? ""),
  };
}

/** The page's words, its tags and React's text markers taken out. */
const words = (html: string) =>
  readableText(html.replace(/<!-- -->/g, "").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ");

async function page(site: SiteConfig, path: string) {
  const { status, text } = await bodyOf(app, path, site.canonicalHost);
  expect(status).toBe(200);
  return text;
}

/** Undated flight pages whose description is the fallback, not an assigned
 * plane's answer (that one names its aircraft and says nothing of timing). */
async function fallbackFlightDescriptions(site: SiteConfig) {
  const sitemap = await page(site, "/sitemap.xml");
  const numbers = [...sitemap.matchAll(/\/check-flight\/([A-Z0-9]+)</g)].map((m) => m[1]);
  const found: ReturnType<typeof descriptions>[] = [];
  for (const fn of numbers.slice(0, 12)) {
    const d = descriptions(await page(site, `/check-flight/${fn}`));
    if (d.jsonLd.startsWith("Does ")) found.push(d);
  }
  return found;
}

/** A firm promise, or a time the airline is said to assign the aircraft. */
const firmClaim = (text: string) =>
  text.match(/\bfirm\w*\b[^.]*|\bassign\w*\b[^.]*|\bto confirm\b|1–2 days/)?.[0] ?? null;

function expectTrueTiming(site: SiteConfig, text: string) {
  const cfg = siteAirline(site);
  const t = aircraftTiming(cfg);
  expect({ site: site.key, text, claim: firmClaim(text) }).toEqual({
    site: site.key,
    text,
    claim: null,
  });
  expect(text).toContain(`about ${t.days} days`);
  if (cfg.code === "QR") {
    expect(t.days).toBe(QATAR_PUBLISHED_DAYS_FORWARD);
    expect(text).toContain("aircraft type");
    expect(text).not.toMatch(/\b2 days\b/);
  }
}

test("both kinds of flight site are covered", () => {
  expect(unitedLike.map((s) => s.key)).toContain("united");
  expect(others.map((s) => s.key).sort()).toEqual(["alaska", "hawaiian", "qatar"]);
});

describe("the flight checker's description", () => {
  test("United's promises the aircraft's own answer, never a firm one", async () => {
    for (const site of unitedLike) {
      const short = siteAirline(site).shortName;
      const d = descriptions(await page(site, "/check-flight"));
      const site_ = `Enter your ${short} flight number and date to see if your plane has Starlink Wi-Fi: an answer for the aircraft itself once it's assigned, and odds before that.`;
      expect(d).toEqual({
        meta: site_,
        og: `Enter your ${short} flight number and date: an answer for the aircraft itself once it's assigned, odds before that.`,
        jsonLd: site_,
      });
    }
  });

  for (const site of others) {
    test(`${site.key}: says when the answer reads its aircraft, uncut, and no firm promise`, async () => {
      const d = descriptions(await page(site, "/check-flight"));
      expect(d.meta).toBe(d.jsonLd);
      for (const text of [d.meta, d.og]) {
        expectTrueTiming(site, text);
        expect(text).not.toEndWith("…");
        expect(/\bodds\b/.test(text)).toBe(oddsBeforeAircraft(siteAirline(site)));
      }
    });
  }

  test("where we see the aircraft, the searcher's question leads; Qatar's stays as it was", async () => {
    const bySource = others.filter((s) => aircraftTiming(siteAirline(s)).by === "source");
    expect(bySource.map((s) => s.key).sort()).toEqual(["alaska", "hawaiian"]);
    for (const site of others) {
      const d = descriptions(await page(site, "/check-flight"));
      const asks = d.meta.includes("to see if your plane has Starlink Wi-Fi: ");
      expect({ site: site.key, asks }).toEqual({ site: site.key, asks: bySource.includes(site) });
      expect(d.og).not.toContain("see if your plane");
    }
  });
});

describe("each flight page's description", () => {
  test("United's keeps its firm line", async () => {
    for (const site of unitedLike) {
      const found = await fallbackFlightDescriptions(site);
      expect(found.length).toBeGreaterThan(0);
      for (const d of found) {
        expect(d.jsonLd).toEndWith(
          " Pick a date for a firm answer once aircraft assignments publish."
        );
      }
    }
  });

  for (const site of others) {
    test(`${site.key}: says when a date's answer reads its aircraft`, async () => {
      const found = await fallbackFlightDescriptions(site);
      expect(found.length).toBeGreaterThan(0);
      for (const d of found) {
        expect(d.jsonLd).toContain(" Pick a date for an answer from the aircraft");
        expectTrueTiming(site, d.jsonLd);
        expect(firmClaim(d.meta)).toBeNull();
      }
      // With no answer sentence before it, the timing line reaches a
      // searcher whole: the clamped meta is the full text.
      const bare = found.filter((d) => d.jsonLd.includes("Wi-Fi? Pick a date"));
      if (site.key === "qatar") expect(bare.length).toBeGreaterThan(0);
      for (const d of bare) {
        expect(d.meta).toBe(d.jsonLd);
        expectTrueTiming(site, d.meta);
      }
    });
  }

  test("the longest bare fallback fits the clamp on every such site", () => {
    for (const site of others) {
      const cfg = siteAirline(site);
      const longest = `Does ${cfg.name} ${cfg.iata}9999 (AAA → BBB) have free Starlink Wi-Fi? ${flightDescriptionDateLine(aircraftTiming(cfg), cfg.shortName)}`;
      expect(clampMetaDescription(longest)).toBe(longest);
    }
  });
});

describe("the route planner's closing words", () => {
  const plannerSites = flightSites.filter((s) => s.features.routePlannerPage);

  test("United's ask to confirm 1–2 days out stands", async () => {
    for (const site of plannerSites.filter((s) => unitedLike.includes(s))) {
      expect(words(await page(site, "/route-planner"))).toContain(
        "Check your flight 1–2 days out to confirm."
      );
    }
  });

  test("Alaska's and Hawaiian's say when we see the aircraft", async () => {
    const theirs = plannerSites.filter((s) => others.includes(s));
    expect(theirs.map((s) => s.key).sort()).toEqual(["alaska", "hawaiian"]);
    for (const site of theirs) {
      const cfg = siteAirline(site);
      const line = plannerCheckLine(aircraftTiming(cfg), cfg.name);
      const text = words(await page(site, "/route-planner"));
      expect(text).toContain(`Check your flight ${line}`);
      expect(text).not.toContain("to confirm");
      expectTrueTiming(site, line);
    }
  });
});
