/**
 * A search result says when a flight's answer knows its aircraft by the rule
 * the flight pages use (aircraft-timing.ts): United assigns it; Alaska and
 * Hawaiian say when we see it; Qatar names its schedule's days. None promises
 * a firm answer. The flight checker's description, each flight page's
 * and the route planner's closing words are held to it, as are the WebPage
 * JSON-LD copies a search engine also reads.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import {
  dateInvites,
  flightDescriptionDateLine,
  plannerCheckLine,
} from "../src/airlines/aircraft-timing";
import { SITES, type SiteConfig, siteAirline, verifierReadsWifi } from "../src/airlines/registry";
import { aircraftTiming, oddsBeforeAircraft } from "../src/api/check-flight-core";
import { QATAR_PUBLISHED_DAYS_FORWARD } from "../src/api/qatar-status";
import { clampMetaDescription, createApp } from "../src/server/app";
import { bodyOf, openSnapshot, readableText } from "./helpers";
import { expectLastingDescription } from "./lasting-description";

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

/** The first undated flight pages a site lists. */
async function flightDescriptions(site: SiteConfig) {
  const sitemap = await page(site, "/sitemap.xml");
  const numbers = [...sitemap.matchAll(/\/check-flight\/([A-Z0-9]+)</g)].map((m) => m[1]);
  const found: ReturnType<typeof descriptions>[] = [];
  for (const fn of numbers.slice(0, 12)) {
    found.push(descriptions(await page(site, `/check-flight/${fn}`)));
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
  for (const site of flightSites) {
    test(`${site.key}: asks for a date, whole, and promises no firm answer`, async () => {
      const cfg = siteAirline(site);
      const invites = dateInvites(aircraftTiming(cfg), cfg.shortName);
      const found = await flightDescriptions(site);
      expect(found.length).toBeGreaterThan(0);
      for (const d of found) {
        expectLastingDescription(d.meta);
        expect(d.jsonLd).toBe(d.meta);
        expect(invites.some((invite) => d.meta.endsWith(` ${invite}`))).toBe(true);
        expect(d.meta).not.toMatch(/\bfirm/);
        if (!unitedLike.includes(site)) expect(firmClaim(d.meta)).toBeNull();
      }
    });

    test(`${site.key}: the whole invitation says when the answer reads its aircraft`, () => {
      const cfg = siteAirline(site);
      const [whole] = dateInvites(aircraftTiming(cfg), cfg.shortName);
      if (unitedLike.includes(site)) expect(whole).toContain("assigned about 2 days before");
      else expectTrueTiming(site, whole);
    });
  }

  test("a dated page's longest bare fallback fits the clamp on every such site", () => {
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
