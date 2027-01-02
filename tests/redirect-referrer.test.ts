/**
 * A redirect to one of our own hosts sends no Referrer-Policy, so the Referer
 * a search engine, forum or assistant sent on the first hop reaches the page
 * the visitor lands on. Every other response keeps no-referrer.
 *
 * The browser part runs in Chromium against this process's own servers on
 * loopback: an outside page on `localhost` links to the www alias, which the
 * app 301s to the apex. The guard preloaded for every test
 * (tests/no-outside-hosts.ts) lets the browser resolve no other name.
 */

import { afterAll, beforeAll, expect } from "bun:test";
import type { Browser } from "playwright";
import { chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { baseHeadersFor, redirectsToOwnHost } from "../src/server/redirect-referrer";
import { BASE_RESPONSE_HEADERS } from "../src/utils/constants";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, describe, test } from "./browser";
import { closeBrowser, openSnapshot, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const AS = SITES.alaska.canonicalHost;

const redirectTo = (location: string, status = 301) =>
  new Response(null, { status, headers: { Location: location } });
const here = new URL(`http://${UA}/check-flight/UA1126/`);

describe("which redirects stay with us", () => {
  test("a relative Location, and one on this request's own origin", () => {
    expect(redirectsToOwnHost(redirectTo("/check-flight/UA1126"), here)).toBe(true);
    expect(redirectsToOwnHost(redirectTo("check-flight"), here)).toBe(true);
    expect(redirectsToOwnHost(redirectTo(`http://${UA}/fleet`), here)).toBe(true);
    const local = new URL("http://localhost:3000/fleet/");
    expect(redirectsToOwnHost(redirectTo("/fleet"), local)).toBe(true);
  });

  test("every https host of a live site, www aliases included, whatever the status", () => {
    for (const site of Object.values(SITES).filter((s) => s.live)) {
      for (const host of site.hosts) {
        for (const status of [301, 302, 303, 307, 308]) {
          expect(redirectsToOwnHost(redirectTo(`https://${host}/x?y=1`, status), here)).toBe(true);
        }
      }
    }
    expect(redirectsToOwnHost(redirectTo(`https://${HUB.toUpperCase()}/`), here)).toBe(true);
  });

  test("a site that is built but not live is not ours yet: no-referrer", () => {
    const notLive = Object.values(SITES).filter((s) => !s.live);
    expect(notLive.length).toBeGreaterThan(0);
    for (const site of notLive) {
      for (const host of site.hosts) {
        expect(redirectsToOwnHost(redirectTo(`https://${host}/x`), here), host).toBe(false);
      }
      // Its own www alias, from a request already on that host, still keeps
      // no-referrer: it is not this request's origin.
      const onIt = new URL(`http://www.${site.canonicalHost}/fleet`);
      expect(redirectsToOwnHost(redirectTo(`https://${site.canonicalHost}/fleet`), onIt)).toBe(
        false
      );
    }
  });

  test("anywhere else keeps no-referrer", () => {
    for (const location of [
      "https://example.com/",
      "//example.com/fleet",
      `https://${UA}.example.com/`,
      `https://example.com/${UA}`,
      `https://evil${UA}/`,
      // A downgrade, or another port, is not our https site.
      `http://${AS}/fleet`,
      `https://${AS}:8443/fleet`,
      "https://deltastarlinktracker.com/",
      "javascript:alert(1)",
    ]) {
      expect(redirectsToOwnHost(redirectTo(location), here), location).toBe(false);
      expect(baseHeadersFor(redirectTo(location), here)["Referrer-Policy"], location).toBe(
        "no-referrer"
      );
    }
  });

  test("a response that is not a redirect keeps no-referrer", () => {
    const withLocation = (status: number) =>
      new Response(null, { status, headers: { Location: "/fleet" } });
    for (const res of [
      new Response("ok"),
      withLocation(200),
      withLocation(201),
      new Response(null, { status: 304 }),
      new Response(null, { status: 301 }),
      withLocation(404),
    ]) {
      expect(redirectsToOwnHost(res, here)).toBe(false);
      expect(baseHeadersFor(res, here)).toBe(BASE_RESPONSE_HEADERS);
    }
    expect(baseHeadersFor(redirectTo("/fleet"), null)).toBe(BASE_RESPONSE_HEADERS);
  });

  test("an own redirect keeps every other base header", () => {
    const own = baseHeadersFor(redirectTo(`https://${UA}/fleet`), here);
    expect(own["Referrer-Policy"]).toBeUndefined();
    const { "Referrer-Policy": _, ...rest } = BASE_RESPONSE_HEADERS;
    expect(own).toEqual(rest);
  });
});

describe("redirects as the server sends them", () => {
  let app: ReturnType<typeof createApp>;
  beforeAll(() => {
    app = createApp(openSnapshot());
  });

  const get = (path: string, host: string) =>
    app.dispatch(req(path, host, { headers: { Accept: "text/html" } }));

  for (const [what, path, host, to] of [
    ["www to the apex", "/fleet", `www.${UA}`, `https://${UA}/fleet`],
    ["www to the apex, hub", "/airlines", `www.${HUB}`, `https://${HUB}/airlines`],
    ["www to the apex, Alaska", "/", `www.${AS}`, `https://${AS}/`],
    ["an old spelling", "/fleet/", UA, `https://${UA}/fleet`],
    ["a junk suffix", "/check-flight/UA1126/foo/bar", UA, `https://${UA}/check-flight/UA1126`],
    ["the extension's shorthand", "/extension", UA, `https://${UA}/chrome`],
    [
      "the hub's hand-off to an airline's site",
      "/check-flight?q=UA1126",
      HUB,
      `https://${UA}/check-flight/UA1126`,
    ],
    ["a parked domain", "/", "deltastarlinktracker.com", `https://${HUB}/airlines/delta`],
  ] as const) {
    test(`${what}: no Referrer-Policy, the other base headers kept`, async () => {
      const res = await get(path, host);
      expect(res.status === 301 || res.status === 302).toBe(true);
      expect(res.headers.get("location")).toBe(to);
      expect(res.headers.get("referrer-policy")).toBeNull();
      for (const name of Object.keys(BASE_RESPONSE_HEADERS)) {
        if (name !== "Referrer-Policy") expect(res.headers.get(name), name).toBeTruthy();
      }
    });
  }

  test("pages, 404s, the API and MCP keep no-referrer", async () => {
    for (const [path, host] of [
      ["/", UA],
      ["/fleet", UA],
      ["/no-such-page", UA],
      ["/airlines", HUB],
      ["/api/fleet-summary", UA],
      ["/robots.txt", AS],
    ] as const) {
      const res = await get(path, host);
      expect(res.status < 300 || res.status >= 400, path).toBe(true);
      expect(res.headers.get("referrer-policy"), `${host}${path}`).toBe("no-referrer");
    }
  });
});

// ── In Chromium ──────────────────────────────────────────────────────────────

/** A person's Chrome: the headless build's own agent names itself. */
const PERSON =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

browserDescribe(import.meta.path, NO_CHROMIUM, "a referrer through our www hop", () => {
  let app: ReturnType<typeof createApp>;
  let browser: Browser;
  const servers: Array<ReturnType<typeof Bun.serve>> = [];
  /** What the landing page's server was sent, request by request. */
  let landed: Array<{
    path: string;
    referer: string | null;
    site: string | null;
    user: string | null;
  }> = [];
  let apexOrigin = "";
  let outsideOrigin = "";
  let wwwOrigin = "";
  let oldWwwOrigin = "";

  /** The apex as it answers: the page and its requests, recorded. */
  function serveApex(): void {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (r) => {
        const url = new URL(r.url);
        if (url.pathname === "/fleet") {
          landed.push({
            path: url.pathname,
            referer: r.headers.get("referer"),
            site: r.headers.get("sec-fetch-site"),
            user: r.headers.get("sec-fetch-user"),
          });
        }
        return new Response("<!doctype html><title>landed</title>", {
          headers: { "Content-Type": "text/html", "Referrer-Policy": "no-referrer" },
        });
      },
    });
    servers.push(server);
    apexOrigin = `http://127.0.0.1:${server.port}`;
  }

  /** The www alias, answered by the app; its Location is pointed at the
   * loopback apex and nothing else is changed. `oldPolicy` puts back the
   * no-referrer every redirect used to carry. */
  function serveWww(oldPolicy: boolean): string {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (r) => {
        const url = new URL(r.url);
        const headers = new Headers(r.headers);
        headers.set("host", `www.${UA}`);
        const res = await app.dispatch(
          new Request(`http://x${url.pathname}${url.search}`, { headers })
        );
        const out = new Headers(res.headers);
        const location = out.get("location");
        if (location) out.set("location", location.replace(`https://${UA}`, apexOrigin));
        if (oldPolicy) out.set("Referrer-Policy", "no-referrer");
        return new Response(res.body, { status: res.status, headers: out });
      },
    });
    servers.push(server);
    return `http://127.0.0.1:${server.port}`;
  }

  /** Someone else's page, on a different site (localhost, not 127.0.0.1),
   * linking to our www address, with the browser's default referrer policy. */
  function serveOutside(): void {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (r) => {
        const to = new URL(r.url).searchParams.get("to") ?? "";
        return new Response(
          `<!doctype html><title>a forum</title><a id="go" href="${to}/fleet">tracker</a>`,
          { headers: { "Content-Type": "text/html" } }
        );
      },
    });
    servers.push(server);
    outsideOrigin = `http://localhost:${server.port}`;
  }

  beforeAll(async () => {
    app = createApp(openSnapshot());
    serveApex();
    wwwOrigin = serveWww(false);
    oldWwwOrigin = serveWww(true);
    serveOutside();
    browser = await chromium.launch({
      executablePath: CHROMIUM ?? undefined,
      timeout: 30_000,
      args: ["--disable-blink-features=AutomationControlled", `--user-agent=${PERSON}`],
    });
  }, 60_000);

  afterAll(async () => {
    await closeBrowser(browser);
    for (const s of servers) s.stop(true);
  }, 40_000);

  async function clickThrough(www: string) {
    landed = [];
    const context = await browser.newContext({ serviceWorkers: "block" });
    context.setDefaultTimeout(5_000);
    context.setDefaultNavigationTimeout(10_000);
    try {
      const page = await context.newPage();
      await page.goto(`${outsideOrigin}/thread?to=${encodeURIComponent(www)}`, {
        waitUntil: "load",
      });
      await Promise.all([page.waitForURL(`${apexOrigin}/fleet`), page.click("#go")]);
      expect(landed).toHaveLength(1);
      // What a page script such as the analytics one reads as the visit's source.
      const seen = await page.evaluate(() => document.referrer);
      return { ...landed[0], seen };
    } finally {
      await context.close();
    }
  }

  test("the click lands with the outside site's referrer, as a person's cross-site click", async () => {
    const arrival = await clickThrough(wwwOrigin);
    expect(arrival.referer).toBe(`${outsideOrigin}/`);
    expect(arrival.seen).toBe(`${outsideOrigin}/`);
    expect(arrival.site).toBe("cross-site");
    expect(arrival.user).toBe("?1");
  }, 30_000);

  test("with the old no-referrer on the redirect, the same click lands with none", async () => {
    const arrival = await clickThrough(oldWwwOrigin);
    expect(arrival.referer).toBeNull();
    expect(arrival.seen).toBe("");
    expect(arrival.site).toBe("cross-site");
    expect(arrival.user).toBe("?1");
  }, 30_000);
});
