/**
 * Address-bar search: every live site serves an OpenSearch description, every
 * page head links it, its template answers on the same host, and the visits
 * it brings carry their own `visit_source` (and `landing` source) word.
 *
 * Shapes, not values: the flight numbers used are well formed for each
 * airline whether or not the snapshot holds rows for them, and no test asks
 * a dated question.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { SITES, type SiteConfig, siteAirline } from "../src/airlines/registry";
import { HUB_CHECK_ANCHOR } from "../src/components/layout";
import { landingSource } from "../src/observability/landing";
import {
  OWN_OPENSEARCH_UTM,
  VISIT_SOURCES,
  classifyVisitSource,
  metrics,
} from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { openSnapshot, req } from "./helpers";

const app = createApp(openSnapshot());
const LIVE: SiteConfig[] = Object.values(SITES).filter((s) => s.live);
const AIRLINE_SITES = LIVE.filter((s) => s.features.checkFlightPage);
const HUB = SITES.airline;
const MARK = `utm_source=${OWN_OPENSEARCH_UTM}`;
const CHROME_UA = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/128 Safari/537.36";
/** What a browser sends for a search typed in its address bar. */
const typedNavigation = {
  "User-Agent": CHROME_UA,
  "Sec-Fetch-Site": "none",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Dest": "document",
};

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

async function get(path: string, host: string, headers: Record<string, string> = {}) {
  const r = await app.dispatch(req(path, host, { headers }));
  return { status: r.status, headers: r.headers, text: await r.text() };
}

/** The address-bar search for `typed`, as the description's template spells it. */
const search = (typed: string) =>
  `/check-flight?q=${encodeURIComponent(typed)}&utm_source=${OWN_OPENSEARCH_UTM}`;

function description(xml: string) {
  return {
    shortName: xml.match(/<ShortName>([^<]*)<\/ShortName>/)?.[1] ?? "",
    template: xml.match(/<Url type="text\/html" method="get" template="([^"]*)"\/>/)?.[1] ?? "",
    self: xml.match(/rel="self" template="([^"]*)"/)?.[1] ?? "",
    image: xml.match(/<Image[^>]*>([^<]*)<\/Image>/)?.[1] ?? "",
  };
}

const searchLinks = (html: string) =>
  [...html.matchAll(/<link rel="search"[^>]*>/g)].map((m) => m[0]);

describe("/opensearch.xml", () => {
  for (const site of LIVE) {
    test(`${site.key}: a well-formed description whose template is on this host`, async () => {
      const r = await get("/opensearch.xml", site.canonicalHost);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toStartWith("application/opensearchdescription+xml");
      expect(r.text).toStartWith('<?xml version="1.0" encoding="UTF-8"?>');
      expect(r.text).toContain('xmlns="http://a9.com/-/spec/opensearch/1.1/"');
      // Every ampersand is an entity: a bare one makes the document unreadable
      // to the browser, which then never offers the engine.
      expect(r.text.match(/&(?!amp;|lt;|gt;|quot;|apos;)/g)).toBeNull();
      const opened = [...r.text.matchAll(/<([A-Za-z:]+)[\s>]/g)]
        .map((m) => m[1])
        .filter((t) => t !== "?xml");
      const selfClosed = [...r.text.matchAll(/<([A-Za-z:]+)[^>]*\/>/g)].map((m) => m[1]);
      const closed = [...r.text.matchAll(/<\/([A-Za-z:]+)>/g)].map((m) => m[1]);
      expect([...closed, ...selfClosed].sort()).toEqual([...opened].sort());

      const d = description(r.text);
      expect(d.shortName.length).toBeGreaterThan(0);
      expect(d.shortName.length).toBeLessThanOrEqual(16);
      const template = new URL(d.template.replaceAll("&amp;", "&"));
      expect(template.origin).toBe(`https://${site.canonicalHost}`);
      expect(template.pathname).toBe("/check-flight");
      expect(template.search).toBe(`?q={searchTerms}&${MARK}`);
      expect(d.self).toBe(`https://${site.canonicalHost}/opensearch.xml`);
      expect(new URL(d.image).origin).toBe(`https://${site.canonicalHost}`);
      expect((await get(new URL(d.image).pathname, site.canonicalHost)).status).toBe(200);
    });
  }

  test("each site names itself, never another airline", async () => {
    const names = new Set<string>();
    for (const site of LIVE) {
      const { shortName } = description((await get("/opensearch.xml", site.canonicalHost)).text);
      names.add(shortName);
      if (site.scope !== "ALL") expect(shortName).toContain(siteAirline(site).shortName);
    }
    expect(names.size).toBe(LIVE.length);
  });
});

describe("every page head links the description", () => {
  /** A spread of each host's pages: its sitemap's first addresses, plus the
   * pages that answer a flight on that host. */
  async function pagesOf(site: SiteConfig): Promise<string[]> {
    const map = (await get("/sitemap.xml", site.canonicalHost)).text;
    const listed = [...map.matchAll(/<loc>https:\/\/[^/]+(\/[^<]*)<\/loc>/g)].map((m) => m[1]);
    const extra =
      site.scope === "ALL"
        ? ["/"]
        : ["/", "/check-flight", `/check-flight/${siteAirline(site).iata}123`];
    return [...new Set([...extra, ...listed.slice(0, 25)])];
  }

  for (const site of LIVE) {
    test(`${site.key}: one search link, titled as the description names itself`, async () => {
      const { shortName } = description((await get("/opensearch.xml", site.canonicalHost)).text);
      const pages = await pagesOf(site);
      expect(pages.length).toBeGreaterThan(1);
      for (const path of pages) {
        const r = await get(path, site.canonicalHost);
        if (r.status !== 200 || !r.headers.get("content-type")?.includes("text/html")) continue;
        const links = searchLinks(r.text);
        expect(links, path).toHaveLength(1);
        expect(links[0]).toContain('type="application/opensearchdescription+xml"');
        expect(links[0]).toContain('href="/opensearch.xml"');
        expect(links[0]).toContain(`title="${shortName}"`);
        expect(r.text.indexOf(links[0])).toBeLessThan(r.text.indexOf("</head>"));
      }
    });
  }
});

describe("an address-bar search on an airline site", () => {
  for (const site of AIRLINE_SITES) {
    const host = site.canonicalHost;
    const { iata } = siteAirline(site);

    test(`${site.key}: its own flight goes to the flight's undated page, marked`, async () => {
      for (const typed of [`${iata}123`, `${iata.toLowerCase()} 123`, "123"]) {
        const r = await get(search(typed), host, typedNavigation);
        expect(r.status, typed).toBe(302);
        const to = new URL(r.headers.get("location") ?? "");
        expect(to.origin).toBe(`https://${host}`);
        expect(to.pathname).toBe(`/check-flight/${iata}123`);
        expect(to.search).toBe(`?${MARK}`);
        const page = await get(to.pathname + to.search, host, typedNavigation);
        expect(page.status).toBe(200);
      }
    });

    test(`${site.key}: text that is no flight stays on the form, as typed`, async () => {
      const typed = "hello world";
      const r = await get(search(typed), host, typedNavigation);
      expect(r.status).toBe(200);
      expect(r.text).toContain('<meta name="robots" content="noindex, nofollow"');
      expect(r.text).toMatch(/<input[^>]*name="flight_number"[^>]*value="hello world"/);
      expect(r.text).toContain("“hello world”");
      // Self-canonical: the noindex must not land on /check-flight itself.
      expect(r.text).toContain(`<link rel="canonical" href="https://${host}/check-flight?q=`);
      expect(r.text).not.toContain(`<link rel="canonical" href="https://${host}/check-flight" />`);
    });

    test(`${site.key}: what is typed is escaped and capped`, async () => {
      const r = await get(search(`<b>${"x".repeat(200)}`), host, typedNavigation);
      expect(r.status).toBe(200);
      expect(r.text).not.toContain("<b>x");
      expect(r.text).not.toContain("x".repeat(65));
    });

    test(`${site.key}: nothing typed opens the form`, async () => {
      const r = await get(search(""), host, typedNavigation);
      expect(r.status).toBe(302);
      expect(r.headers.get("location")).toBe(`https://${host}/check-flight?${MARK}`);
    });

    test(`${site.key}: without the template's mark, the hop adds none`, async () => {
      const r = await get(`/check-flight?q=${iata}123`, host, typedNavigation);
      expect(r.headers.get("location")).toBe(`https://${host}/check-flight/${iata}123`);
    });

    test(`${site.key}: a hop that /check-flight/{typed} would make keeps one mark`, async () => {
      // Two airports: the route planner, where the site has one.
      const r = await get(search("SFO to EWR"), host, typedNavigation);
      if (r.status === 302) {
        const to = new URL(r.headers.get("location") ?? "");
        expect(to.searchParams.getAll("utm_source")).toEqual([OWN_OPENSEARCH_UTM]);
        expect(to.searchParams.has("q")).toBe(false);
      } else {
        expect(r.status).toBe(200);
      }
    });

    test(`${site.key}: the page without q is the page it was`, async () => {
      const r = await get("/check-flight", host);
      expect(r.status).toBe(200);
      expect(r.text).toContain(`<link rel="canonical" href="https://${host}/check-flight"`);
    });
  }
});

describe("an address-bar search on the hub", () => {
  const host = HUB.canonicalHost;

  test("a flight of an airline with its own site goes to that site's flight page", async () => {
    for (const site of AIRLINE_SITES) {
      const { iata } = siteAirline(site);
      const r = await get(search(`${iata}123`), host, typedNavigation);
      expect(r.status).toBe(302);
      expect(r.headers.get("location")).toBe(
        `https://${site.canonicalHost}/check-flight/${iata}123?${MARK}`
      );
    }
  });

  test("anything else lands in the hub's own form, holding what was typed", async () => {
    const r = await get(search("hello"), host, typedNavigation);
    expect(r.status).toBe(302);
    const to = new URL(r.headers.get("location") ?? "");
    expect(to.origin).toBe(`https://${host}`);
    expect(to.pathname).toBe("/");
    expect(to.hash).toBe(`#${HUB_CHECK_ANCHOR}`);
    expect(to.searchParams.get("flight_number")).toBe("hello");
    expect(to.searchParams.get("utm_source")).toBe(OWN_OPENSEARCH_UTM);
    const home = await get(to.pathname + to.search, host, typedNavigation);
    expect(home.status).toBe(200);
    expect(home.text).toMatch(
      /<input[^>]*id="hub-check-flight-number"[^>]*value="hello"|<input[^>]*value="hello"[^>]*id="hub-check-flight-number"/
    );
    // The home page stays one page to a search engine.
    expect(home.text).toContain(`<link rel="canonical" href="https://${host}/"`);
  });

  test("the hub still serves no flight page of its own", async () => {
    expect((await get("/check-flight", host)).status).toBe(404);
  });
});

describe("the visits it brings", () => {
  test("opensearch is a visit source of its own, and a landing source", () => {
    expect(VISIT_SOURCES).toContain("opensearch");
    expect(landingSource("opensearch")).toBe("opensearch");
  });

  test("the template's mark reads opensearch, typed or after a hop from another host", () => {
    const at = (path: string, headers: Record<string, string>) => {
      const r = req(path, SITES.united.canonicalHost, { headers });
      return classifyVisitSource(r, new URL(r.url), "browser");
    };
    expect(at(search("UA123"), typedNavigation)).toBe("opensearch");
    expect(at(`/check-flight/UA123?${MARK}`, typedNavigation)).toBe("opensearch");
    expect(
      at(`/check-flight/UA123?${MARK}`, { ...typedNavigation, "Sec-Fetch-Site": "cross-site" })
    ).toBe("opensearch");
    // A search engine's referrer outranks a copied mark, as it does for every utm_source.
    expect(at(`/check-flight/UA123?${MARK}`, { Referer: "https://www.google.com/" })).toBe(
      "search"
    );
    expect(at("/check-flight/UA123", typedNavigation)).toBe("direct");
  });

  test("one landing per search that ends on a page, counted as opensearch", async () => {
    const calls: Array<{ name: string; tags: Record<string, unknown> }> = [];
    const original = metrics.increment;
    metrics.increment = (name, tags) => {
      calls.push({ name, tags: (tags ?? {}) as Record<string, unknown> });
      original(name, tags);
    };
    restore = () => {
      metrics.increment = original;
    };
    const host = SITES.united.canonicalHost;
    const hop = await app.dispatch(req(search("UA123"), host, { headers: typedNavigation }));
    const to = new URL(hop.headers.get("location") ?? "");
    await app.dispatch(req(to.pathname + to.search, host, { headers: typedNavigation }));
    await app.dispatch(req(search("hello"), host, { headers: typedNavigation }));

    const http = calls.filter((c) => c.name === "http.request");
    expect(http.map((c) => c.tags.visit_source)).toEqual([
      "opensearch",
      "opensearch",
      "opensearch",
    ]);
    expect(http.map((c) => c.tags.route)).toEqual([
      "/check-flight",
      "/check-flight",
      "/check-flight",
    ]);
    const landings = calls.filter((c) => c.name === "landing");
    expect(landings.map((c) => c.tags.source)).toEqual(["opensearch", "opensearch"]);
    expect(landings.map((c) => c.tags.page)).toEqual(["undated", "index"]);
  });

  test("the description itself is a route of its own, never a landing", async () => {
    const calls: Array<{ name: string; tags: Record<string, unknown> }> = [];
    const original = metrics.increment;
    metrics.increment = (name, tags) => {
      calls.push({ name, tags: (tags ?? {}) as Record<string, unknown> });
      original(name, tags);
    };
    restore = () => {
      metrics.increment = original;
    };
    await app.dispatch(
      req("/opensearch.xml", SITES.united.canonicalHost, { headers: { "User-Agent": CHROME_UA } })
    );
    expect(calls.find((c) => c.name === "http.request")?.tags.route).toBe("/opensearch.xml");
    expect(calls.some((c) => c.name === "landing")).toBe(false);
  });
});
