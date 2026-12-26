/**
 * `starlink.landing`: one count per clicked arrival on a page, with a closed
 * `page` word. What this pins: it fires for exactly the requests whose
 * `http.request` tags make them a clicked arrival on a page (browser, GET,
 * 200, an HTML page route, preload none, an outside visit source), and for no
 * other; every tag stays in its closed set; no flight number, tail, airport
 * code or date ever reaches a value; and neither `http.request`'s tags nor
 * any response change.
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  LANDING_FAMILIES,
  LANDING_PAGES,
  LANDING_SOURCES,
  landingPage,
  landingSource,
} from "../src/observability/landing";
import { SEARCH_ENGINES, VISIT_SOURCES, metrics } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { openSnapshot, req } from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
const HUB_HOST = "airlinestarlinktracker.com";
const CHROME_UA = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/128 Safari/537.36";
const GOOGLE = "https://www.google.com/";

const db = openSnapshot();
const app = createApp(db);

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
  setSystemTime();
});

function captureIncrements() {
  const calls: Array<{ name: string; tags: Record<string, unknown> }> = [];
  const original = metrics.increment;
  metrics.increment = (name, tags) => {
    calls.push({ name, tags: (tags ?? {}) as Record<string, unknown> });
    original(name, tags);
  };
  restore = () => {
    metrics.increment = original;
  };
  return calls;
}

const OUTSIDE = new Set([
  "search",
  "assistant",
  "mcp-link",
  "extension-link",
  "opensearch",
  "other",
  // A click from another of our sites lands as other (landingSource).
  "sister",
]);

/** The team's clicked-arrival filter, read off http.request's own tags. */
function isClickedArrival(t: Record<string, unknown>): boolean {
  const visit = String(t.visit_source);
  return (
    t.method === "GET" &&
    t.status_code === 200 &&
    t.client_class === "browser" &&
    t.preload === "none" &&
    LANDING_FAMILIES.has(String(t.route)) &&
    (OUTSIDE.has(visit) || visit.startsWith("social"))
  );
}

const browser = { "User-Agent": CHROME_UA };
const searchClick = {
  ...browser,
  Referer: GOOGLE,
  "Sec-Fetch-Site": "cross-site",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Dest": "document",
};

function anyTail(): string {
  const row = db
    .query<{ t: string }, []>(
      "SELECT TailNumber AS t FROM starlink_planes WHERE airline = 'UA' AND TailNumber LIKE 'N%' LIMIT 1"
    )
    .get();
  if (!row) throw new Error("snapshot holds no United tail");
  return row.t;
}

describe("landingSource", () => {
  test("maps every visit source into the closed set, or out", () => {
    const counted = new Set<string>();
    for (const visit of VISIT_SOURCES) {
      const source = landingSource(visit);
      if (source === null) {
        expect(["extension", "calendar", "own", "direct", "none"]).toContain(visit);
        continue;
      }
      expect(LANDING_SOURCES as readonly string[]).toContain(source);
      counted.add(source);
    }
    expect([...counted].sort()).toEqual([...LANDING_SOURCES].sort());
    expect(landingSource("mcp-link")).toBe("link");
    expect(landingSource("social-reddit")).toBe("social");
    expect(landingSource("social")).toBe("social");
  });
});

describe("landingPage", () => {
  const now = Date.UTC(2026, 11, 3, 12);

  test("each family's addresses give their word", () => {
    const cases: Array<[string, string, string]> = [
      ["/", "/", "page"],
      ["/methodology", "/methodology", "page"],
      ["/airlines", "/airlines", "index"],
      ["/airlines", "/airlines/united", "united"],
      ["/airlines", "/airlines/no-such-airline", "unknown"],
      ["/check-flight", "/check-flight", "index"],
      ["/check-flight", "/check-flight/UA123", "undated"],
      ["/check-flight", "/check-flight/UA123/2026-12-03", "dated"],
      ["/check-flight", "/check-flight/UA123/2026-12-09", "dated"],
      ["/check-flight", "/check-flight/UA123/2026-12-02", "flown"],
      ["/check-flight", "/check-flight/UA123/not-a-date", "undated"],
      ["/fleet", "/fleet", "index"],
      ["/fleet", "/fleet/e175", "type"],
      ["/fleet", "/fleet/N12345", "tail"],
      ["/fleet", "/fleet/A7-BAB", "tail"],
      ["/routes", "/routes", "index"],
      ["/routes", "/routes/", "index"],
      ["/routes", "/routes/SFO", "airport"],
      ["/routes", "/routes/SFO-LAX", "pair"],
      ["/timeline", "/timeline", "index"],
      ["/timeline", "/timeline/2025-10", "month"],
      ["/timeline", "/timeline/2026", "year"],
      ["/route-planner", "/route-planner", "index"],
      ["/route-planner", "/route-planner/SFO-LAX", "pair"],
      ["/compare", "/compare/united-vs-alaska", "page"],
      ["/api/data", "/api/data", "page"],
    ];
    for (const [family, path, want] of cases) {
      expect(landingPage(family, path, now), path).toBe(want);
    }
  });

  test("no value carries anything from the address but the airline slug", () => {
    const paths = [
      "/check-flight/UA9999/2026-01-01",
      "/check-flight/<script>",
      "/fleet/N999ZZ",
      "/fleet/../../etc",
      "/routes/ZZZ",
      "/routes/ZZZ-YYY",
      "/airlines/%3Cx%3E",
      "/airlines/UNITED",
      "/timeline/1999-01",
      "/route-planner/AAA-BBB/extra",
    ];
    for (const path of paths) {
      const family = `/${path.split("/")[1]}`;
      const value = landingPage(family, path, now);
      expect(LANDING_PAGES.has(value), path).toBe(true);
      for (const piece of ["UA9999", "N999ZZ", "ZZZ", "YYY", "1999", "script", "etc", "AAA"]) {
        expect(value.includes(piece), `${path} → ${value}`).toBe(false);
      }
    }
  });
});

describe("starlink.landing", () => {
  test("fires exactly where http.request counts a clicked arrival on a page", async () => {
    const tail = anyTail();
    // The clock is read once and held: left running, a UTC midnight between
    // this reading and the request made today's dated page a flown one.
    const now = Date.now();
    setSystemTime(new Date(now));
    const today = new Date(now).toISOString().slice(0, 10);
    const cases: Array<[string, string, RequestInit]> = [
      // Clicked arrivals.
      ["/", UA_HOST, { headers: searchClick }],
      ["/fleet", UA_HOST, { headers: { ...browser, Referer: "https://www.reddit.com/" } }],
      ["/fleet/e175", UA_HOST, { headers: { ...browser, Referer: "https://chatgpt.com/" } }],
      [`/fleet/${tail}`, UA_HOST, { headers: searchClick }],
      ["/check-flight/UA123", UA_HOST, { headers: searchClick }],
      [`/check-flight/UA123/${today}`, UA_HOST, { headers: searchClick }],
      ["/check-flight/UA123/2025-01-15", UA_HOST, { headers: searchClick }],
      ["/check-flight/UA123?utm_source=mcp", UA_HOST, { headers: browser }],
      ["/routes/SFO", UA_HOST, { headers: { ...browser, "Sec-Fetch-Site": "cross-site" } }],
      ["/airlines", HUB_HOST, { headers: searchClick }],
      ["/airlines/united", HUB_HOST, { headers: searchClick }],
      ["/airlines/delta", HUB_HOST, { headers: searchClick }],
      ["/mcp", UA_HOST, { headers: searchClick }],
      // Not clicked arrivals: in-site, typed, no signal, a robot, a prefetch,
      // a HEAD, a redirect, a 404, the API, an asset, a feed, the extension.
      ["/fleet", UA_HOST, { headers: { ...browser, "Sec-Fetch-Site": "same-origin" } }],
      ["/", UA_HOST, { headers: { ...browser, "Sec-Fetch-Site": "none" } }],
      ["/", UA_HOST, { headers: browser }],
      ["/", UA_HOST, { headers: { ...searchClick, "User-Agent": "Googlebot/2.1" } }],
      ["/", UA_HOST, { headers: { ...searchClick, "Sec-Purpose": "prefetch" } }],
      ["/", UA_HOST, { headers: { ...searchClick, "Sec-Purpose": "prefetch;prerender" } }],
      ["/", UA_HOST, { method: "HEAD", headers: searchClick }],
      ["/check-flight/ua0123", UA_HOST, { headers: searchClick }],
      ["/no-such-page", UA_HOST, { headers: searchClick }],
      ["/api/fleet-summary", UA_HOST, { headers: searchClick }],
      ["/feed.xml", UA_HOST, { headers: searchClick }],
      ["/robots.txt", UA_HOST, { headers: searchClick }],
      ["/", UA_HOST, { headers: { ...browser, "Sec-Fetch-Site": "none" }, method: "GET" }],
      ["/check-flight?utm_source=cal", UA_HOST, { headers: browser }],
    ];
    const calls = captureIncrements();
    for (const [path, host, init] of cases) {
      await app.dispatch(req(path, host, init));
    }

    // Pair each landing with the http.request emitted just before it.
    const http: Array<Record<string, unknown>> = [];
    const landed: Array<Record<string, unknown> | null> = [];
    for (const call of calls) {
      if (call.name === "http.request") {
        http.push(call.tags);
        landed.push(null);
      } else if (call.name === "landing") {
        expect(landed.at(-1), "landing without its http.request").toBeNull();
        landed[landed.length - 1] = call.tags;
      }
    }
    expect(http.length).toBe(cases.length);
    const expected = http.map(isClickedArrival);
    expect(landed.map((l) => l !== null)).toEqual(expected);
    expect(expected.filter(Boolean).length).toBe(13);

    for (let i = 0; i < http.length; i++) {
      const l = landed[i];
      if (!l) continue;
      const h = http[i];
      expect(l.tenant).toBe(h.tenant);
      expect(l.airline).toBe(h.airline);
      expect(l.family).toBe(h.route);
      expect(l.market).toBe(h.market);
      expect(l.source).toBe(landingSource(String(h.visit_source)));
    }

    const pages = landed.filter((l) => l !== null).map((l) => [l?.family, l?.page, l?.source]);
    expect(pages).toEqual([
      ["/", "page", "search"],
      ["/fleet", "index", "social"],
      ["/fleet", "type", "assistant"],
      ["/fleet", "tail", "search"],
      ["/check-flight", "undated", "search"],
      ["/check-flight", "dated", "search"],
      ["/check-flight", "flown", "search"],
      ["/check-flight", "undated", "link"],
      ["/routes", "airport", "other"],
      ["/airlines", "index", "search"],
      ["/airlines", "united", "search"],
      ["/airlines", "delta", "search"],
      ["/mcp", "page", "search"],
    ]);
  });

  test("every tag stays in its closed set, and the set is exactly these six", async () => {
    const calls = captureIncrements();
    const tail = anyTail();
    const referrers = [
      GOOGLE,
      "https://www.bing.com/",
      "https://chatgpt.com/",
      "https://www.reddit.com/",
      "https://news.ycombinator.com/",
      "https://example.org/zz-marker",
    ];
    const paths: Array<[string, string]> = [
      ["/", UA_HOST],
      ["/", HUB_HOST],
      [`/fleet/${tail}`, UA_HOST],
      ["/check-flight/UA123/2025-01-15", UA_HOST],
      ["/routes/SFO", UA_HOST],
      ["/airlines/united", HUB_HOST],
      ["/airlines/qatar", HUB_HOST],
      ["/timeline", UA_HOST],
    ];
    for (const referer of referrers) {
      for (const [path, host] of paths) {
        await app.dispatch(
          req(path, host, { headers: { ...browser, Referer: referer, "cf-ipcountry": "US" } })
        );
      }
    }
    const landings = calls.filter((c) => c.name === "landing");
    expect(landings.length).toBeGreaterThan(0);
    const families = new Set(landings.map((c) => String(c.tags.family)));
    for (const { tags } of landings) {
      const keys = ["airline", "family", "market", "page", "source", "tenant"];
      // engine rides on search landings alone, so it multiplies only those.
      if (tags.source === "search") {
        keys.push("engine");
        expect(SEARCH_ENGINES as readonly string[]).toContain(String(tags.engine));
      }
      expect(Object.keys(tags).sort()).toEqual(keys.sort());
      expect(LANDING_FAMILIES.has(String(tags.family))).toBe(true);
      expect(LANDING_PAGES.has(String(tags.page)), String(tags.page)).toBe(true);
      expect(LANDING_SOURCES as readonly string[]).toContain(String(tags.source));
      expect(["home", "abroad", "unknown"]).toContain(String(tags.market));
      expect(["UA", "ALL"]).toContain(String(tags.tenant));
      for (const value of Object.values(tags).map(String)) {
        for (const piece of [tail, "UA123", "SFO", "2025-01-15", "zz-marker", "example"]) {
          expect(value.includes(piece), `${value} carries ${piece}`).toBe(false);
        }
      }
    }
    expect(families.size).toBeGreaterThan(3);
    expect(new Set(landings.map((c) => c.tags.source))).toEqual(
      new Set(["search", "assistant", "social", "other"])
    );
  });

  test("every route tag is a page family or deliberately not one", () => {
    const notPages = new Set([
      "unmatched",
      "/static",
      "/cal",
      "/feed.xml",
      "/badge.svg",
      "/data/starlink-tails.csv",
      "/robots.txt",
      "/llms.txt",
      "/sitemap.xml",
      "/opensearch.xml",
      "/.well-known/mcp-registry-auth",
    ]);
    for (const route of app.routeTags) {
      if (route.startsWith("/api/") || notPages.has(route)) {
        expect(LANDING_FAMILIES.has(route), route).toBe(false);
      } else {
        expect(LANDING_FAMILIES.has(route), `${route}: a new page needs a landing family`).toBe(
          true
        );
      }
    }
    for (const family of LANDING_FAMILIES) expect(app.routeTags).toContain(family);
  });

  test("http.request keeps its tags, and no response changes", async () => {
    const calls = captureIncrements();
    await app.dispatch(req("/fleet", UA_HOST, { headers: searchClick }));
    const http = calls.filter((c) => c.name === "http.request");
    expect(http.length).toBe(1);
    expect(Object.keys(http[0].tags).sort()).toEqual(
      [
        "airline",
        "client_class",
        "market",
        "method",
        "preload",
        "route",
        "status_code",
        "tenant",
        "visit_source",
      ].sort()
    );

    const paths: Array<[string, string]> = [
      ["/api/check-flight?flight_number=UA1&date=2024-01-15", UA_HOST],
      ["/api/check-any-flight?flight_number=HA50&date=2024-01-15", HUB_HOST],
      ["/methodology", UA_HOST],
      ["/airlines/united", HUB_HOST],
    ];
    for (const [path, host] of paths) {
      const plain = await app.dispatch(req(path, host));
      const clicked = await app.dispatch(req(path, host, { headers: searchClick }));
      expect(clicked.status).toBe(plain.status);
      expect([...clicked.headers].sort()).toEqual([...plain.headers].sort());
      if (path.startsWith("/api/")) expect(await clicked.text()).toBe(await plain.text());
    }
  });
});

describe("engine", () => {
  async function engineOf(headers: Record<string, string>): Promise<unknown> {
    const calls = captureIncrements();
    await app.dispatch(req("/fleet", UA_HOST, { headers: { ...browser, ...headers } }));
    const landing = calls.find((c) => c.name === "landing");
    if (!landing) throw new Error("no landing");
    return landing.tags.source === "search"
      ? landing.tags.engine
      : `not search: ${landing.tags.source}`;
  }

  test("names the engine of a search landing from its Referer, else its Origin", async () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{ Referer: "https://www.google.com/" }, "google"],
      [{ Referer: "https://google.co.uk/" }, "google"],
      [{ Referer: "https://www.google.com.au/search?q=x" }, "google"],
      [{ Referer: "android-app://com.google.android.googlequicksearchbox/" }, "google"],
      [{ Referer: "https://www.bing.com/" }, "bing"],
      [{ Referer: "https://cn.bing.com/" }, "bing"],
      [{ Referer: "https://duckduckgo.com/" }, "duckduckgo"],
      [{ Referer: "https://html.duckduckgo.com/" }, "duckduckgo"],
      [{ Referer: "https://search.yahoo.com/" }, "yahoo"],
      [{ Referer: "https://uk.search.yahoo.com/" }, "yahoo"],
      [{ Referer: "https://search.yahoo.co.jp/" }, "other"],
      [{ Referer: "https://yandex.ru/" }, "other"],
      [{ Referer: "https://www.ecosia.org/" }, "other"],
      [{ Referer: "https://search.brave.com/" }, "other"],
      [{ Origin: "https://www.bing.com", "Sec-Fetch-Site": "cross-site" }, "bing"],
      [{ Referer: "not a url", Origin: "https://duckduckgo.com" }, "duckduckgo"],
    ];
    for (const [headers, engine] of cases) {
      expect(await engineOf(headers), JSON.stringify(headers)).toBe(engine);
      restore?.();
      restore = null;
    }
  });

  test("never rides on a landing from anywhere but search", async () => {
    const calls = captureIncrements();
    const referrers = [
      "https://chatgpt.com/",
      "https://gemini.google.com/",
      "https://www.reddit.com/",
      "https://mail.google.com/",
      "https://news.yahoo.com/",
      "https://example.org/",
    ];
    for (const referer of referrers) {
      await app.dispatch(req("/fleet", UA_HOST, { headers: { ...browser, Referer: referer } }));
    }
    const landings = calls.filter((c) => c.name === "landing");
    expect(landings.length).toBe(referrers.length);
    for (const { tags } of landings) {
      expect(tags.source).not.toBe("search");
      expect("engine" in tags).toBe(false);
    }
    // http.request is untouched: engine is the landing counter's alone.
    for (const c of calls.filter((c) => c.name === "http.request")) {
      expect("engine" in c.tags).toBe(false);
    }
  });
});

describe("the observability doc", () => {
  const doc = readFileSync(join(import.meta.dir, "..", "docs", "OBSERVABILITY.md"), "utf8");

  test("lists the counter, and its page budget is the code's", () => {
    expect(doc).toContain("| `starlink.landing` |");
    const budget = Number(doc.match(/\*\*Budget: `page` (\d+) values, closed\*\*/)?.[1]);
    expect(budget).toBe(LANDING_PAGES.size);
    const engines = Number(doc.match(/\*\*Budget: `engine` (\d+) values, closed\*\*/)?.[1]);
    expect(engines).toBe(SEARCH_ENGINES.length);
    for (const engine of SEARCH_ENGINES) expect(doc).toContain(`\`${engine}\``);
    for (const family of LANDING_FAMILIES) expect(doc).toContain(`\`${family}\``);
  });
});
