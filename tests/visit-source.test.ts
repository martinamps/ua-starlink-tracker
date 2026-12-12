/**
 * `visit_source` on the request counter: one of twenty fixed words for where a
 * request came from. What this pins: the set stays closed whatever a caller
 * sends, the boundary cases land where docs/OBSERVABILITY.md says, nothing of
 * the referrer but the word is emitted, and no response changes with it.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { VISIT_SOURCES, classifyVisitSource, metrics } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { openSnapshot, req } from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
const HUB_HOST = "airlinestarlinktracker.com";
const CHROME_UA = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/128 Safari/537.36";

const app = createApp(openSnapshot());

function source(path: string, headers: Record<string, string> = {}, clientClass = "browser") {
  const url = new URL(`https://${UA_HOST}${path}`);
  return classifyVisitSource(new Request(url, { headers }), url, clientClass);
}

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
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

describe("classifyVisitSource", () => {
  test("names the outside classes from the referrer's host alone", () => {
    const cases: Array<[string, string]> = [
      ["https://www.google.com/", "search"],
      ["https://www.google.co.uk/", "search"],
      ["https://www.bing.com/search?q=united+starlink", "search"],
      ["https://duckduckgo.com/", "search"],
      ["android-app://com.google.android.googlequicksearchbox/", "search"],
      ["https://google.com.au/", "search"],
      ["https://uk.search.yahoo.com/", "search"],
      ["https://yandex.com.tr/", "search"],
      ["https://search.aol.com/", "search"],
      ["https://chatgpt.com/", "assistant"],
      ["https://www.perplexity.ai/search/abc", "assistant"],
      ["https://claude.ai/chat/123", "assistant"],
      ["https://gemini.google.com/app", "assistant"],
      ["https://www.reddit.com/r/unitedairlines/comments/x", "social-reddit"],
      ["https://t.co/abc", "social-x"],
      ["https://www.flyertalk.com/forum/united", "social-flyertalk"],
      ["https://www.tiktok.com/@someone", "social"],
      ["https://mail.google.com/mail/u/0/", "other"],
      ["https://example.org/blog/post", "other"],
      ["android-app://com.example.reader/", "other"],
    ];
    for (const [referer, want] of cases) {
      expect(source("/", { Referer: referer }), referer).toBe(want);
    }
  });

  test("a lookalike host is not the site it imitates", () => {
    for (const referer of [
      "https://notgoogle.com/",
      "https://google.com.evil.example/",
      "https://chatgpt.com.evil.example/",
      "https://fakereddit.com/",
    ]) {
      expect(source("/", { Referer: referer }), referer).toBe("other");
    }
  });

  test("search means a results host, not the rest of a portal", () => {
    for (const referer of [
      "https://mail.yahoo.com/",
      "https://finance.yahoo.com/",
      "https://www.yahoo.com/",
      "https://blog.naver.com/",
      "https://cafe.naver.com/",
      "https://mail.yandex.ru/",
      "https://tieba.baidu.com/",
      "https://news.google.com/",
      "https://www.google.dev/",
      "https://google.zip/",
      "https://www.msn.com/",
      "https://x.bing.com/",
    ]) {
      expect(source("/", { Referer: referer }), referer).toBe("other");
    }
  });

  test("a search referrer is a search visit on any page, and proves nothing on the API", () => {
    const google = { Referer: "https://www.google.com/" };
    expect(source("/check-flight/UA1", google)).toBe("search");
    expect(source("/mcp", google)).toBe("search");
    // Some script on a search page: not a visit, and not our extension, which
    // sends no referrer and is known only by its own marks.
    expect(source("/api/check-flight?flight_number=UA1&date=2026-06-01", google)).toBe("other");
    expect(
      source("/api/check-any-flight?flight_number=HA50&date=2026-06-01", {
        Origin: "https://www.google.com",
      })
    ).toBe("other");
  });

  test("extension traffic is its own class whatever else it carries", () => {
    for (const cls of ["extension", "other-extension"]) {
      expect(source("/api/check-flight", { Referer: "https://chatgpt.com/" }, cls)).toBe(
        "extension"
      );
    }
  });

  test("this site's own host reads own, by referrer, origin or fetch metadata", () => {
    expect(source("/fleet", { Referer: `https://${UA_HOST}/airlines` })).toBe("own");
    expect(source("/fleet", { Referer: `https://www.${UA_HOST}/` })).toBe("own");
    expect(source("/api/passenger-probe", { Origin: `https://${UA_HOST}` })).toBe("own");
    expect(source("/api/check-flight", { "Sec-Fetch-Site": "same-origin" })).toBe("own");
    expect(source("/", { "Sec-Fetch-Site": "same-site" })).toBe("own");
  });

  test("another of our sites reads sister: the origin alone, as a link between our sites sends it", () => {
    // What a hub fleet-list click sends: Referrer-Policy strict-origin on a
    // cross-site navigation, so Sec-Fetch-Site is cross-site.
    const hop = { Referer: `https://${HUB_HOST}/`, "Sec-Fetch-Site": "cross-site" };
    expect(source("/fleet/N37502", hop)).toBe("sister");
    expect(source("/fleet", { Referer: "https://www.alaskastarlinktracker.com/" })).toBe("sister");
    expect(source("/api/check-flight", { Origin: `https://${HUB_HOST}` })).toBe("sister");
    // The same click with no referrer, as before links carried our origin.
    expect(source("/fleet/N37502", { "Sec-Fetch-Site": "cross-site" })).toBe("other");
    // Judged against the Host the request was served on, as dispatch resolves it.
    const onHub = new URL(`https://${HUB_HOST}/fleet`);
    const fromUa = new Request(onHub, {
      headers: { Host: HUB_HOST, Referer: `https://${UA_HOST}/` },
    });
    expect(classifyVisitSource(fromUa, onHub, "browser")).toBe("sister");
    const fromHub = new Request(onHub, {
      headers: { Host: HUB_HOST, Referer: `https://${HUB_HOST}/` },
    });
    expect(classifyVisitSource(fromHub, onHub, "browser")).toBe("own");
  });

  test("a site that is built but not live is no sister: its name reads as any outside host's", () => {
    const notLive = Object.values(SITES).filter((s) => !s.live);
    expect(notLive.length).toBeGreaterThan(0);
    for (const site of notLive) {
      for (const host of site.hosts) {
        expect(source("/fleet", { Referer: `https://${host}/` }), host).toBe("other");
      }
      // Served on that site itself (a dev host), its own pages are still own.
      const onIt = new URL(`https://${site.canonicalHost}/fleet`);
      const fromIt = new Request(onIt, {
        headers: { Host: site.canonicalHost, Referer: `https://${site.canonicalHost}/` },
      });
      expect(classifyVisitSource(fromIt, onIt, "browser"), site.key).toBe("own");
    }
  });

  test("utm_source counts only for what it names, and never as search", () => {
    expect(source("/?utm_source=chatgpt.com")).toBe("assistant");
    expect(source("/?utm_source=Perplexity")).toBe("assistant");
    expect(source("/?utm_source=reddit")).toBe("social-reddit");
    expect(source("/check-flight/UA1/2026-06-01?utm_source=cal")).toBe("calendar");
    expect(source("/?utm_source=google")).toBe("other");
    expect(source("/?utm_source=newsletter")).toBe("other");
    expect(source("/?utm_source=")).toBe("none");
    // The landing after an assistant's link is a top-level navigation the
    // browser itself calls cross-site or user-started; the utm still names it.
    expect(source("/?utm_source=chatgpt.com", { "Sec-Fetch-Site": "none" })).toBe("assistant");
    // A named referrer outranks a utm copied along with a shared link.
    expect(source("/?utm_source=chatgpt.com", { Referer: "https://www.reddit.com/" })).toBe(
      "social-reddit"
    );
  });

  test("our own MCP link reads apart from an assistant's citation", () => {
    const flight = "/check-flight/UA1/2026-06-01?utm_source=mcp";
    const planner = "/route-planner?origin=SFO&destination=EWR&date=2026-06-01&utm_source=mcp";
    // Most MCP clients open links with no referrer, from a desktop app or a new tab.
    expect(source(flight)).toBe("mcp-link");
    expect(source(flight, { "Sec-Fetch-Site": "none" })).toBe("mcp-link");
    expect(source(flight, { "Sec-Fetch-Site": "cross-site" })).toBe("mcp-link");
    expect(source(planner, { "Sec-Fetch-Site": "none" })).toBe("mcp-link");
    expect(source("/route-planner/SFO/EWR?utm_source=mcp")).toBe("mcp-link");
    // Shown inside an assistant's web app it is still our link, not its citation.
    expect(source(flight, { Referer: "https://claude.ai/chat/123" })).toBe("mcp-link");
    expect(source(flight, { Referer: "https://chatgpt.com/" })).toBe("mcp-link");
    // The assistant's own citation of the same page.
    expect(source("/check-flight/UA1/2026-06-01", { Referer: "https://chatgpt.com/" })).toBe(
      "assistant"
    );
    expect(source("/check-flight/UA1/2026-06-01?utm_source=chatgpt.com")).toBe("assistant");
    expect(source("/check-flight/UA1/2026-06-01?utm_source=claude")).toBe("assistant");
    // Copied on: a named search, social or own referrer outranks the mark.
    expect(source(flight, { Referer: "https://www.reddit.com/" })).toBe("social-reddit");
    expect(source(flight, { Referer: "https://www.google.com/" })).toBe("search");
    expect(source(flight, { Referer: `https://${UA_HOST}/` })).toBe("own");
    expect(source(flight, { Referer: `https://${HUB_HOST}/` })).toBe("sister");
    // An unnamed referrer says nothing against it.
    expect(source(flight, { Referer: "https://example.org/" })).toBe("mcp-link");
    expect(source(flight, {}, "extension")).toBe("extension");
  });

  test("only the mark exactly as the link writes it is mcp-link", () => {
    const notTheMark = [
      "utm_source=MCP",
      "utm_source=Mcp",
      "utm_source=mcp%20",
      "utm_source=%20mcp",
      "utm_source=+mcp",
      "utm_source=mcp+",
      "utm_source=%6dcp",
      "utm_source=%6D%63%70",
      "utm_source=mcp%00",
      "utm_source=mcp&utm_source=mcp",
      "utm_source=mcp&utm_source=",
      "utm_source=mcp&utm_source=reddit",
      "utm_source=mcp&utm_source=newsletter",
      "utm_source=mcp&utm_source=google",
      "utm_source=mcp&utm_source=chatgpt.com&utm_source=mcp",
      "utm_source=mcp&utm_source=chatgpt.com&utm_source=%6dcp",
      "utm_source=mcp&utm_source=chatgpt.com&utm_source=",
      "utm_source=mcp&utm_source=chatgpt.com&utm_source=reddit",
      "utm_source=MCP&utm_source=chatgpt.com",
      "utm_source=mcp&utm_source=chatgpt.com.evil.example",
      "utm_source=mcp&utm_source=notchatgpt.com",
      "utm%5Fsource=mcp",
      "utm_source=mcp&utm%5Fsource=mcp",
      "UTM_SOURCE=mcp",
      "utm_source=mcp-link",
      "utm_source=mcp.example",
      "utm_source=mcpx",
      "utm_source=xmcp",
      "utm_source=mcp,mcp",
      "utm_source=mcp;utm_source=mcp",
      "utm_source[]=mcp",
      "utm_source==mcp",
      "utm_source",
      "utm_source=",
      "utm_medium=mcp",
      "xutm_source=mcp",
      `utm_source=${"mcp".repeat(2000)}`,
      `utm_source=mcp${"a".repeat(8000)}`,
      `utm_source=${"mcp%20".repeat(500)}`,
      "utm_source=%E0%A4%A",
      "utm_source=m%C2%ADcp",
      "utm_source=ｍｃｐ",
      "utm_source=mcp%0d%0a",
    ];
    for (const query of notTheMark) {
      for (const path of ["/check-flight/UA1", "/route-planner", "/", "/api/check-flight"]) {
        const got = source(`${path}?${query}`, { "Sec-Fetch-Site": "none" });
        expect(got, query).not.toBe("mcp-link");
        // A spelling of "mcp" names no assistant either.
        expect(got, query).not.toBe("assistant");
        expect(VISIT_SOURCES).toContain(got);
      }
    }
    // A fragment never reaches the server, and other parameters don't unmake the mark.
    for (const query of [
      "utm_source=mcp",
      "origin=SFO&destination=EWR&utm_source=mcp",
      "utm_source=mcp&utm_medium=anything&x=utm_source%3Dmcp",
      "&&utm_source=mcp&",
    ]) {
      expect(source(`/route-planner?${query}`), query).toBe("mcp-link");
    }
    // The mark in a path or a value is not the parameter.
    expect(source("/check-flight/utm_source=mcp")).toBe("none");
    expect(source("/?q=utm_source=mcp")).toBe("none");
    expect(source("/?next=%3Futm_source%3Dmcp")).toBe("none");
  });

  test("our mark beside an assistant's own utm_source is still our link, never other", () => {
    const decorated = [
      "utm_source=mcp&utm_source=chatgpt.com",
      "utm_source=chatgpt.com&utm_source=mcp",
      "utm_source=mcp&utm_source=ChatGPT",
      "utm_source=mcp&utm_source=perplexity",
      "utm_source=mcp&utm_source=claude.ai&utm_medium=referral",
      "origin=SFO&destination=EWR&utm_source=mcp&utm_source=chatgpt.com",
      "utm_source=mcp&utm_source=chatgpt.com&utm_source=openai",
    ];
    const settings: Array<Record<string, string>> = [
      {},
      { "Sec-Fetch-Site": "none" },
      { "Sec-Fetch-Site": "cross-site" },
      { Referer: "https://example.org/" },
      { Referer: "https://chatgpt.com/" },
    ];
    for (const query of decorated) {
      for (const path of ["/check-flight/UA1/2026-06-01", "/route-planner"]) {
        for (const headers of settings) {
          expect(source(`${path}?${query}`, headers), query).toBe("mcp-link");
        }
      }
    }
    // A named search, social or own referrer still outranks it, as it does the bare mark.
    const both = "/check-flight/UA1?utm_source=mcp&utm_source=chatgpt.com";
    expect(source(both, { Referer: "https://www.reddit.com/" })).toBe("social-reddit");
    expect(source(both, { Referer: "https://www.google.com/" })).toBe("search");
    expect(source(both, { Referer: `https://${UA_HOST}/` })).toBe("own");
    expect(source(both, { Referer: `https://${HUB_HOST}/` })).toBe("sister");
    expect(source(both, {}, "extension")).toBe("extension");
    // The mark replaced, not kept: nothing in the address says it was our link.
    expect(source("/check-flight/UA1?utm_source=chatgpt.com")).toBe("assistant");
    // Many repeats stay inside the set and cost one pass.
    const long = `utm_source=mcp${"&utm_source=chatgpt.com".repeat(3000)}`;
    expect(source(`/check-flight/UA1?${long}`)).toBe("mcp-link");
    expect(VISIT_SOURCES).toContain(source(`/check-flight/UA1?${long}&utm_source=x`));
  });

  test("fetch metadata splits a user-started visit from an unnamed outside one and from no signal", () => {
    expect(source("/", { "Sec-Fetch-Site": "none" })).toBe("direct");
    expect(source("/", { "Sec-Fetch-Site": "cross-site" })).toBe("other");
    expect(source("/")).toBe("none");
  });

  test("a user agent alone is never an assistant visit", () => {
    for (const ua of ["ChatGPT-User/1.0", "Claude-User", "Perplexity-User/1.0", CHROME_UA]) {
      expect(source("/", { "User-Agent": ua }), ua).toBe("none");
    }
  });

  test("junk input stays inside the set", () => {
    const junk = [
      "",
      "null",
      "not a url",
      "https://",
      "javascript:alert(1)",
      "//google.com",
      `https://${"a".repeat(5000)}.example/`,
      "https://[::1]/",
      "data:text/html,<script>",
      "android-app://constructor/",
      "android-app://__proto__/",
      "android-app://toString/",
      "android-app://hasOwnProperty",
    ];
    for (const value of junk) {
      for (const headers of [{ Referer: value }, { Origin: value }, { "Sec-Fetch-Site": value }]) {
        expect(VISIT_SOURCES).toContain(source("/", headers));
      }
      expect(VISIT_SOURCES).toContain(source(`/?utm_source=${encodeURIComponent(value)}`));
    }
  });

  test("a name every object inherits is an unknown source, not a tenth value", () => {
    const inherited = [
      "constructor",
      "__proto__",
      "prototype",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "isPrototypeOf",
      "toLocaleString",
      "propertyIsEnumerable",
      "__defineGetter__",
      "__lookupGetter__",
    ];
    for (const name of inherited) {
      for (const utm of [name, name.toUpperCase(), ` ${name} `]) {
        expect(source(`/?utm_source=${encodeURIComponent(utm)}`), `utm ${utm}`).toBe("other");
      }
      for (const header of ["Referer", "Origin"]) {
        for (const path of ["/", "/api/check-flight", "/mcp"]) {
          expect(source(path, { [header]: `android-app://${name}/` }), `${header} ${name}`).toBe(
            "other"
          );
          expect(source(path, { [header]: `https://${name}/` }), `${header} ${name}`).toBe("other");
        }
      }
    }
  });
});

/**
 * A social arrival carries its network's name, from a list of ten. What this
 * pins: each network is named by referrer and by link mark; the family is
 * exactly what read "social" before the networks were named, so
 * `visit_source:social*` sums to the old `visit_source:social`; and nothing a
 * caller sends can put a word outside the list on the counter.
 */
describe("the network behind a social arrival", () => {
  const NETWORKS = [
    "reddit",
    "x",
    "facebook",
    "instagram",
    "threads",
    "linkedin",
    "youtube",
    "bluesky",
    "hackernews",
    "flyertalk",
  ] as const;
  type Network = (typeof NETWORKS)[number];

  // The hosts, Android packages and bare utm words that read "social" before
  // this split, each with the network it now names (null: still plain "social").
  const SOCIAL_HOSTS: Array<[string, Network | null]> = [
    ["facebook.com", "facebook"],
    ["instagram.com", "instagram"],
    ["threads.net", "threads"],
    ["threads.com", "threads"],
    ["t.co", "x"],
    ["twitter.com", "x"],
    ["x.com", "x"],
    ["reddit.com", "reddit"],
    ["linkedin.com", "linkedin"],
    ["lnkd.in", "linkedin"],
    ["youtube.com", "youtube"],
    ["tiktok.com", null],
    ["bsky.app", "bluesky"],
    ["pinterest.com", null],
    ["news.ycombinator.com", "hackernews"],
    ["flyertalk.com", "flyertalk"],
  ];
  const SOCIAL_PACKAGES: Array<[string, Network]> = [
    ["com.reddit.frontpage", "reddit"],
    ["com.twitter.android", "x"],
    ["com.facebook.katana", "facebook"],
    ["com.linkedin.android", "linkedin"],
  ];
  const SOCIAL_UTM_WORDS: Array<[string, Network]> = [
    ["reddit", "reddit"],
    ["twitter", "x"],
    ["facebook", "facebook"],
    ["linkedin", "linkedin"],
  ];
  const word = (network: Network | null) => (network ? `social-${network}` : "social");
  const family = (value: string) => (value.startsWith("social") ? "social" : value);

  test("the set holds social, one value per network, and nothing else that starts with social", () => {
    const social = VISIT_SOURCES.filter((v) => v.startsWith("social"));
    expect([...social].sort()).toEqual(["social", ...NETWORKS.map((n) => `social-${n}`)].sort());
    expect(VISIT_SOURCES.length).toBe(23);
    for (const value of VISIT_SOURCES) expect(value).toMatch(/^[a-z-]{3,17}$/);
  });

  test("a referrer names its network: the host itself, a subdomain, any path, either header", () => {
    for (const [host, network] of SOCIAL_HOSTS) {
      const referrers = [
        `https://${host}/`,
        `https://www.${host}/some/post/123?share=abc`,
        `http://m.${host}`,
        `https://${host.toUpperCase()}/`,
      ];
      for (const referrer of referrers) {
        expect(source("/", { Referer: referrer }), referrer).toBe(word(network));
        expect(source("/", { Origin: referrer }), referrer).toBe(word(network));
      }
    }
    // The hosts real links come through: old and new Reddit, the click-through
    // hosts Facebook and Instagram put between a post and its link, X's t.co page,
    // Bluesky's redirect and LinkedIn's safety page.
    const seen: Array<[string, Network]> = [
      ["https://old.reddit.com/r/unitedairlines/", "reddit"],
      ["https://out.reddit.com/", "reddit"],
      ["https://l.facebook.com/l.php?u=x", "facebook"],
      ["https://lm.facebook.com/", "facebook"],
      ["https://l.instagram.com/", "instagram"],
      ["https://l.threads.com/", "threads"],
      ["https://t.co/AbCdEf", "x"],
      ["https://mobile.twitter.com/", "x"],
      ["https://go.bsky.app/redirect?u=x", "bluesky"],
      ["https://www.linkedin.com/safety/go?url=x", "linkedin"],
      ["https://lnkd.in/", "linkedin"],
      ["https://m.youtube.com/", "youtube"],
    ];
    for (const [referrer, network] of seen) {
      expect(source("/", { Referer: referrer }), referrer).toBe(`social-${network}`);
    }
  });

  test("an Android app's referrer names its network, and an unlisted app is still other", () => {
    for (const [pkg, network] of SOCIAL_PACKAGES) {
      expect(source("/", { Referer: `android-app://${pkg}/` }), pkg).toBe(`social-${network}`);
      expect(source("/", { Referer: `android-app://${pkg}` }), pkg).toBe(`social-${network}`);
    }
    const unlisted = [
      "com.instagram.android",
      "com.instagram.barcelona",
      "xyz.blueskyweb.app",
      "com.google.android.youtube",
      "com.reddit.frontpage.evil",
      "evil.com.reddit.frontpage",
      "reddit.com",
      "x.com",
    ];
    for (const pkg of unlisted) {
      expect(source("/", { Referer: `android-app://${pkg}/` }), pkg).toBe("other");
    }
  });

  test("a link's mark names its network when the app sends no referrer", () => {
    // What an in-app browser sends: a navigation with no Referer at all.
    const stripped = { "Sec-Fetch-Site": "none" };
    for (const [mark, network] of SOCIAL_UTM_WORDS) {
      expect(source(`/?utm_source=${mark}`, stripped), mark).toBe(`social-${network}`);
      expect(source(`/check-flight/UA1?utm_source=${mark.toUpperCase()}`), mark).toBe(
        `social-${network}`
      );
    }
    for (const [host, network] of SOCIAL_HOSTS) {
      expect(source(`/?utm_source=${host}`, stripped), host).toBe(word(network));
    }
  });

  test("every listed network can be reached both ways", () => {
    const byReferrer = new Set(
      SOCIAL_HOSTS.map(([host]) => source("/", { Referer: `https://${host}/` }))
    );
    const byMark = new Set(SOCIAL_HOSTS.map(([host]) => source(`/?utm_source=${host}`)));
    for (const network of NETWORKS) {
      expect(byReferrer.has(`social-${network}`), network).toBe(true);
      expect(byMark.has(`social-${network}`), network).toBe(true);
    }
  });

  test("a referrer outranks a mark, so a link copied from one network to another counts where it was clicked", () => {
    expect(source("/?utm_source=reddit", { Referer: "https://news.ycombinator.com/" })).toBe(
      "social-hackernews"
    );
    expect(source("/?utm_source=twitter", { Referer: "https://www.google.com/" })).toBe("search");
    // A repeated mark is read by its first value, as before.
    expect(source("/?utm_source=reddit&utm_source=facebook")).toBe("social-reddit");
  });

  const LOOKALIKE_REFERRERS = [
    "https://reddit.com.evil.example/",
    "https://www.reddit.com.evil.example/r/united",
    "https://notreddit.com/",
    "https://evilreddit.com/",
    "https://reddit.com-login.example/",
    "https://reddit.co/",
    "https://reddit.com./",
    "https://evil.example/reddit.com",
    "https://evil.example/?utm_source=reddit&ref=reddit.com",
    "https://evil.example/#reddit.com",
    "https://reddit.com@evil.example/",
    "https://reddit.com:pw@evil.example/",
    "https://evil.example\\@reddit.com.evil.example/",
    "https://xn--rddit-6of.com/",
    // A Cyrillic "е" as the bytes a header carries it in.
    "https://r\u00d0\u00b5ddit.com/",
    "https://ax.com/",
    "https://x.com.evil.example/",
    "https://x.co/",
    "https://xt.co/",
    "https://t.co.uk/",
    "https://t.com/",
    "https://bsky.app.evil.example/",
    "https://bsky.social/",
    "https://ycombinator.com/",
    "https://www.ycombinator.com/",
    "https://news.ycombinator.com.evil.example/",
    "https://fakenews.ycombinator.com.evil.example/",
    "https://facebook.com.evil.example/",
    "https://facebook.evil.example/",
    "https://fb.com/",
    "https://flyertalk.com.evil.example/",
    "https://flyertalk.org/",
    "https://linkedin.com.cn.evil.example/",
    "https://lnkd.in.evil.example/",
    "https://youtube.com.evil.example/",
    "https://threads.net.evil.example/",
    "https://instagram.com.evil.example/",
    "https://social-reddit/",
    "https://social-reddit.example/",
    "https://social/",
    "android-app://social-reddit/",
    "android-app://com.reddit.frontpage.evil/",
    "android-app://com.twitter.android.x/",
    "android-app://reddit/",
    "ftp://evil.example/reddit.com",
    "file:///reddit.com",
    "data:text/html,https://reddit.com/",
    "javascript:'https://reddit.com/'",
    "reddit.com",
    "//reddit.com/",
    "https:reddit",
    " https://reddit.com.evil.example/ ",
    `https://${"reddit.com.".repeat(40)}evil.example/`,
    `https://${"a".repeat(6000)}.reddit.com.evil.example/`,
    `https://evil.example/${"reddit.com/".repeat(2000)}`,
  ];

  test("a look-alike referrer names no network", () => {
    for (const referrer of LOOKALIKE_REFERRERS) {
      for (const header of ["Referer", "Origin"]) {
        const got = source("/", { [header]: referrer });
        expect(got.startsWith("social"), `${header} ${referrer.slice(0, 80)} -> ${got}`).toBe(
          false
        );
        expect(VISIT_SOURCES).toContain(got);
      }
    }
  });

  const HOSTILE_MARKS = [
    "social",
    "social-reddit",
    "social-x",
    "social-",
    "social-evil",
    "social-reddit.com",
    "x",
    "hn",
    "bluesky",
    "hackernews",
    "instagram",
    "threads",
    "youtube",
    "flyertalk",
    "tiktok",
    "redd.it",
    "reddit.com.evil.example",
    "notreddit.com",
    "reddit,facebook",
    "reddit facebook",
    "reddit/",
    "reddit.",
    "reddit.com.",
    "reddit.com/r/united",
    "https://reddit.com",
    "reddit\u0000",
    "\u0000reddit",
    "red\u0000dit",
    "reddit\u0007",
    "red­dit",
    "red​dit",
    "reddit‮",
    "rеddit",
    "ｒｅｄｄｉｔ",
    "REDDİT",
    "reddit\r\nX-Injected: 1",
    "reddit\nvisit_source:search",
    "reddit|visit_source:search",
    "reddit,visit_source:search",
    "reddit#visit_source:search",
    `${"reddit".repeat(3000)}`,
    `reddit${"a".repeat(9000)}`,
    `${"x.com.".repeat(500)}`,
    "constructor",
    "__proto__",
  ];

  test("a hostile mark names no network", () => {
    for (const mark of HOSTILE_MARKS) {
      for (const path of ["/", "/check-flight/UA1", "/api/check-flight"]) {
        const got = source(`${path}?utm_source=${encodeURIComponent(mark)}`);
        expect(got, JSON.stringify(mark.slice(0, 60))).toBe("other");
      }
    }
    // Only the first 64 characters are read, so a word pushed past them is no mark at all.
    expect(source(`/?utm_source=${" ".repeat(70)}reddit`)).toBe("none");
    // Not the parameter at all.
    for (const query of [
      "UTM_SOURCE=reddit",
      "utm_source[]=reddit",
      "utm_source%00=reddit",
      "xutm_source=reddit",
      "utm_medium=reddit",
      "ref=reddit",
      "source=reddit",
      "reddit",
      "utm_source",
    ]) {
      expect(source(`/?${query}`), query).toBe("none");
    }
    // A mark with padding or another case is the same word, and still only the word.
    for (const mark of [
      " reddit ",
      "Reddit",
      "REDDIT",
      "reddit\r\n",
      "\treddit",
      "X.com",
      "T.CO",
    ]) {
      const got = source(`/?utm_source=${encodeURIComponent(mark)}`);
      expect(VISIT_SOURCES).toContain(got);
      expect(got, JSON.stringify(mark)).toMatch(/^social-(reddit|x)$/);
    }
  });

  test("whatever is sent, the counter records a word from the list", async () => {
    const calls = captureIncrements();
    const hostile: Array<[string, Record<string, string>]> = [];
    for (const referrer of LOOKALIKE_REFERRERS) {
      hostile.push(["/", { Referer: referrer }]);
    }
    for (const mark of HOSTILE_MARKS)
      hostile.push([`/?utm_source=${encodeURIComponent(mark)}`, {}]);
    hostile.push([
      "/?utm_source=reddit",
      { Referer: "https://www.reddit.com/r/private/comments/SECRETPOST" },
    ]);
    hostile.push(["/?utm_source=bsky.app", {}]);
    for (const [path, headers] of hostile) {
      await app.dispatch(req(path, UA_HOST, { headers: { "User-Agent": CHROME_UA, ...headers } }));
    }
    const http = calls.filter((c) => c.name === "http.request");
    expect(http.length).toBe(hostile.length);
    for (const call of http) {
      expect(VISIT_SOURCES).toContain(call.tags.visit_source as (typeof VISIT_SOURCES)[number]);
    }
    expect(http.at(-2)?.tags.visit_source).toBe("social-reddit");
    expect(http.at(-1)?.tags.visit_source).toBe("social-bluesky");
    // Same tag keys on a named arrival as on any other: a value was added, not a key.
    expect(new Set(http.map((c) => Object.keys(c.tags).sort().join())).size).toBe(1);
    // landing.referrer names an "other" arrival's registrable domain on
    // purpose (a lookalike's is evil.example): that tag alone may hold a
    // host, and never more of the address than the domain.
    const referrers = calls
      .filter((c) => c.name === "landing.referrer")
      .map((c) => String(c.tags.referrer));
    for (const value of referrers) {
      expect(value).toMatch(/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$|^(?:none|utm|ip|invalid|unlisted)$/);
      for (const piece of ["SECRETPOST", "private", "utm_source", "united", "/", "@", ":"]) {
        expect(value.includes(piece), `${value} carries ${piece}`).toBe(false);
      }
    }
    const emitted = JSON.stringify(
      calls.map((c) =>
        c.name === "landing.referrer" ? { ...c, tags: { ...c.tags, referrer: "" } } : c
      )
    );
    for (const leak of ["SECRETPOST", "private", "evil", "utm_source", "reddit.com", "bsky.app"]) {
      expect(emitted.includes(leak), leak).toBe(false);
    }
  });

  test("the social family is what read social before: same inputs, one prefix", () => {
    // Every source that read "social" is in the family, and the family holds no other.
    for (const [host] of SOCIAL_HOSTS) {
      expect(family(source("/", { Referer: `https://${host}/` })), host).toBe("social");
      expect(family(source(`/?utm_source=${host}`)), host).toBe("social");
    }
    for (const [pkg] of SOCIAL_PACKAGES) {
      expect(family(source("/", { Referer: `android-app://${pkg}/` })), pkg).toBe("social");
    }
    for (const [mark] of SOCIAL_UTM_WORDS) {
      expect(family(source(`/?utm_source=${mark}`)), mark).toBe("social");
    }
    // Nothing that read another word moved into it.
    const others: Array<[string, Record<string, string>, string]> = [
      ["/", { Referer: "https://www.google.com/" }, "search"],
      ["/", { Referer: "https://chatgpt.com/" }, "assistant"],
      ["/check-flight/UA1?utm_source=mcp", {}, "mcp-link"],
      ["/?utm_source=cal", {}, "calendar"],
      ["/", { Referer: `https://${UA_HOST}/` }, "own"],
      ["/", { Referer: `https://${HUB_HOST}/` }, "sister"],
      ["/", { Referer: "https://www.milepoint.com/" }, "other"],
      ["/", { Referer: "https://www.airliners.net/forum/" }, "other"],
      ["/", { Referer: "https://mastodon.social/" }, "other"],
      ["/", { Referer: "https://www.messenger.com/" }, "other"],
      ["/", { Referer: "https://youtu.be/" }, "other"],
      ["/", { Referer: "https://redd.it/" }, "other"],
      ["/?fbclid=IwAR0abc", { "Sec-Fetch-Site": "none" }, "direct"],
      ["/", { "Sec-Fetch-Site": "none" }, "direct"],
      ["/", {}, "none"],
    ];
    for (const [path, headers, expected] of others) {
      expect(source(path, headers), `${path} ${JSON.stringify(headers)}`).toBe(expected);
    }
    // Our own MCP link beside a social word is still nobody's mark.
    expect(source("/check-flight/UA1?utm_source=mcp&utm_source=reddit")).toBe("other");
  });

  test("a marked link is the page itself and names the unmarked address as canonical", async () => {
    const marks = [
      "reddit",
      "twitter",
      "facebook",
      "linkedin",
      "bsky.app",
      "news.ycombinator.com",
      "flyertalk.com",
    ];
    const pages: Array<[string, string]> = [
      ["/", ""],
      ["/fleet", ""],
      ["/routes", ""],
      ["/check-flight", ""],
      ["/check-flight/UA1", ""],
      ["/route-planner", "origin=SFO&destination=EWR"],
    ];
    for (const [path, query] of pages) {
      const plain = await app.dispatch(req(query ? `${path}?${query}` : path, UA_HOST));
      const plainBody = await plain.text();
      const canonical = (html: string) => html.match(/<link rel="canonical"[^>]*>/)?.[0];
      const robots = (html: string) => html.match(/<meta name="robots"[^>]*>/)?.[0];
      expect(canonical(plainBody), path).toBeDefined();
      for (const mark of marks) {
        const marked = await app.dispatch(
          req(`${path}?${query ? `${query}&` : ""}utm_source=${mark}`, UA_HOST)
        );
        const markedBody = await marked.text();
        expect(marked.status, path).toBe(plain.status);
        expect(markedBody.includes("utm_source"), `${path} ${mark}`).toBe(false);
        expect(canonical(markedBody), `${path} ${mark}`).toBe(canonical(plainBody));
        expect(robots(markedBody), `${path} ${mark}`).toBe(robots(plainBody));
      }
    }
  });
});

describe("the request counter", () => {
  const SECRET_REFERER = "https://www.google.com/search?q=private+words&sxsrf=TOKEN123";

  test("carries exactly one visit_source from the set, on every kind of answer", async () => {
    const calls = captureIncrements();
    const headers = { "User-Agent": CHROME_UA, Referer: SECRET_REFERER };
    for (const path of ["/", "/api/check-flight?flight_number=UA1&date=2024-01-15", "/no-such"]) {
      await app.dispatch(req(path, UA_HOST, { headers }));
    }
    const http = calls.filter((c) => c.name === "http.request");
    expect(http.length).toBe(3);
    for (const call of http) {
      expect(VISIT_SOURCES).toContain(call.tags.visit_source as (typeof VISIT_SOURCES)[number]);
      expect(typeof call.tags.client_class).toBe("string");
    }
    expect(http.map((c) => c.tags.visit_source)).toEqual(["search", "other", "search"]);
  });

  test("emits nothing of the referrer but the word", async () => {
    const calls = captureIncrements();
    await app.dispatch(
      req("/?utm_source=some-private-campaign", UA_HOST, {
        headers: { "User-Agent": CHROME_UA, Referer: SECRET_REFERER },
      })
    );
    // The landing counter's engine is a closed word (classifySearchEngine):
    // the one piece of a search referrer that leaves, and never its host.
    const landing = calls.find((c) => c.name === "landing");
    expect(landing?.tags.engine).toBe("google");
    expect(JSON.stringify(calls).includes("google.com")).toBe(false);
    const emitted = JSON.stringify(
      calls.map((c) => ({ ...c, tags: { ...c.tags, engine: undefined } }))
    );
    for (const leak of ["google", "private", "TOKEN123", "sxsrf", "campaign"]) {
      expect(emitted.includes(leak), leak).toBe(false);
    }
  });

  test("the tag stays off every other metric", async () => {
    const calls = captureIncrements();
    await app.dispatch(
      req("/api/check-flight?flight_number=UA1&date=2024-01-15", UA_HOST, {
        headers: { "User-Agent": CHROME_UA, Referer: "https://chatgpt.com/" },
      })
    );
    for (const call of calls.filter((c) => c.name !== "http.request")) {
      expect("visit_source" in call.tags, call.name).toBe(false);
    }
  });

  test("an MCP link click and a citation click read apart on the counter, and only as words", async () => {
    const calls = captureIncrements();
    const browser = { "User-Agent": CHROME_UA, "Sec-Fetch-Site": "none" };
    await app.dispatch(req("/check-flight/UA1?utm_source=mcp", UA_HOST, { headers: browser }));
    await app.dispatch(
      req("/check-flight/UA1?utm_source=chatgpt.com", UA_HOST, { headers: browser })
    );
    await app.dispatch(
      req("/check-flight/UA1", UA_HOST, {
        headers: { ...browser, "Sec-Fetch-Site": "cross-site", Referer: "https://chatgpt.com/" },
      })
    );
    await app.dispatch(req("/check-flight/UA1?utm_source=MCP", UA_HOST, { headers: browser }));
    await app.dispatch(
      req("/check-flight/UA1?utm_source=mcp&utm_source=chatgpt.com", UA_HOST, { headers: browser })
    );
    const http = calls.filter((c) => c.name === "http.request");
    expect(http.map((c) => c.tags.visit_source)).toEqual([
      "mcp-link",
      "assistant",
      "assistant",
      "other",
      "mcp-link",
    ]);
    // Same tag keys with and without the mark: the split adds a value, not a key.
    const keys = http.map((c) => Object.keys(c.tags).sort().join());
    expect(new Set(keys).size).toBe(1);
    const emitted = JSON.stringify(calls);
    for (const leak of ["utm_source", "chatgpt", "=mcp"]) {
      expect(emitted.includes(leak), leak).toBe(false);
    }
  });

  test("a page reached by the MCP link is the page itself, with no mark in what it prints", async () => {
    const pages: Array<[string, string]> = [
      ["/check-flight/UA1", ""],
      ["/route-planner", "origin=SFO&destination=EWR"],
      ["/", ""],
    ];
    for (const [path, query] of pages) {
      const plain = await app.dispatch(req(query ? `${path}?${query}` : path, UA_HOST));
      const marked = await app.dispatch(
        req(`${path}?${query ? `${query}&` : ""}utm_source=mcp`, UA_HOST)
      );
      expect(marked.status, path).toBe(plain.status);
      const [plainBody, markedBody] = [await plain.text(), await marked.text()];
      expect(markedBody.includes("utm_source"), path).toBe(false);
      const canonical = (html: string) => html.match(/<link rel="canonical"[^>]*>/)?.[0];
      expect(canonical(markedBody), path).toBe(canonical(plainBody));
      expect(canonical(markedBody), path).toBeDefined();
      const robots = (html: string) => html.match(/<meta name="robots"[^>]*>/)?.[0];
      expect(robots(markedBody), path).toBe(robots(plainBody));
    }
  });

  test("no response changes with where the request came from", async () => {
    const paths: Array<[string, string]> = [
      ["/api/check-flight?flight_number=UA1&date=2024-01-15", UA_HOST],
      ["/api/check-any-flight?flight_number=HA50&date=2024-01-15", HUB_HOST],
    ];
    for (const [path, host] of paths) {
      const plain = await app.dispatch(req(path, host));
      const referred = await app.dispatch(
        req(path, host, {
          headers: { Referer: "https://www.google.com/", "Sec-Fetch-Site": "cross-site" },
        })
      );
      expect(referred.status).toBe(plain.status);
      expect(await referred.text()).toBe(await plain.text());
      expect([...referred.headers].sort()).toEqual([...plain.headers].sort());
    }
  });
});
