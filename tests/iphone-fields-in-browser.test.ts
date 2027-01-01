/**
 * What an iPhone visitor met on a phone-wide page.
 *
 * Safari on an iPhone zooms the page in when a field whose text is under 16px
 * is tapped, and leaves it zoomed, so the page's edges are cut off. The home
 * page's aircraft search was 12px and the all-airlines site's route fields
 * 14px. Every field of every form is held to 16px.
 *
 * WebKit draws a search field its own way: in older builds /fleet's came out
 * white under the site's light text.
 *
 * On /live-tv the count ran into the next column: "120Possible".
 *
 * Only Chromium is driven here: it lays the pages out as WebKit does but never
 * zooms, so the size is what is checked. No address is opened: every request is
 * answered by createApp(db).dispatch.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { type Browser, type BrowserContext, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { closeBrowser, openSnapshot } from "./helpers";

const hosts = Object.values(SITES)
  .filter((s) => s.live)
  .map((s) => s.canonicalHost);
const PATHS = [
  "/",
  "/check-flight",
  "/check-trip",
  "/fleet",
  "/route-planner",
  "/routes",
  "/how-to-check",
  "/is-starlink-free",
  "/live-tv",
];

let browser: Browser;
let context: BrowserContext;
let db: Database;
let app: ReturnType<typeof createApp>;

const ask = (host: string, path: string) =>
  app.dispatch(new Request(`http://x${path}`, { headers: { Host: host } }));

async function open(host: string, path: string) {
  const page = await context.newPage();
  await page.goto(`http://${host}${path}`, { waitUntil: "load" });
  return page;
}

browserDescribe(import.meta.path, NO_CHROMIUM, "phone pages as an iPhone shows them", () => {
  beforeAll(async () => {
    db = openSnapshot();
    app = createApp(db);
    browser = await chromium.launch({
      executablePath: CHROMIUM ?? undefined,
      timeout: 30_000,
      args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
    });
    context = await browser.newContext({
      viewport: { width: 390, height: 664 },
      hasTouch: true,
      isMobile: true,
      locale: "en-US",
      serviceWorkers: "block",
    });
    context.setDefaultTimeout(5_000);
    context.setDefaultNavigationTimeout(10_000);
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (!hosts.includes(url.host)) return route.abort();
      const res = await ask(url.host, `${url.pathname}${url.search}`);
      return route
        .fulfill({
          status: res.status,
          headers: Object.fromEntries(res.headers),
          body: Buffer.from(await res.arrayBuffer()),
        })
        .catch(() => {});
    });
  }, 40_000);

  afterAll(async () => {
    await closeBrowser(browser);
    db?.close();
  }, 40_000);

  test.each(hosts)(
    "%s: no field is small enough to zoom the page",
    async (host) => {
      let fields = 0;
      for (const path of PATHS) {
        // A page this site lacks answers 404, or sends on to one that it has.
        if ((await ask(host, path)).status !== 200) continue;
        const page = await open(host, path);
        const sizes = await page.evaluate(() =>
          [...document.querySelectorAll("input, select, textarea")]
            .filter(
              (f) =>
                !/^(hidden|checkbox|radio|range|submit|button)$/.test(f.getAttribute("type") ?? "")
            )
            .map((f) => ({
              field: f.id || f.getAttribute("name") || f.outerHTML.slice(0, 80),
              px: Number.parseFloat(getComputedStyle(f).fontSize),
            }))
        );
        fields += sizes.length;
        expect({ path, small: sizes.filter((s) => s.px < 16) }).toEqual({ path, small: [] });
        await page.close();
      }
      expect(fields).toBeGreaterThan(0);
    },
    60_000
  );

  test("a search field is drawn by the site's own styles", async () => {
    const page = await open("unitedstarlinktracker.com", "/fleet");
    const drawn = await page.evaluate(() =>
      [...document.querySelectorAll('input[type="search"]')].map(
        (f) => getComputedStyle(f).appearance
      )
    );
    expect(drawn.length).toBeGreaterThan(0);
    expect(new Set(drawn)).toEqual(new Set(["none"]));
    await page.close();
  }, 30_000);

  test("the aircraft search still shows its whole hint", async () => {
    const page = await open("unitedstarlinktracker.com", "/");
    const room = await page.evaluate(() => {
      const f = document.getElementById("aircraft-search") as HTMLInputElement;
      const cs = getComputedStyle(f);
      const probe = document.createElement("span");
      probe.textContent = f.placeholder;
      probe.style.cssText = `position:absolute;white-space:pre;font-family:${cs.fontFamily};font-size:${getComputedStyle(f, "::placeholder").fontSize}`;
      document.body.append(probe);
      const hint = probe.getBoundingClientRect().width;
      probe.remove();
      const inner =
        f.getBoundingClientRect().width -
        2 * Number.parseFloat(cs.borderLeftWidth) -
        Number.parseFloat(cs.paddingLeft) -
        Number.parseFloat(cs.paddingRight);
      return { hint, inner };
    });
    expect(room.hint).toBeGreaterThan(0);
    expect(room.inner).toBeGreaterThanOrEqual(room.hint);
    await page.close();
  }, 30_000);

  test("/live-tv keeps a count apart from the word after it", async () => {
    const page = await open("unitedstarlinktracker.com", "/live-tv");
    const gaps = await page.evaluate(() => {
      const box = (el: Element) => {
        const r = document.createRange();
        r.selectNodeContents(el);
        return r.getBoundingClientRect();
      };
      return [...document.querySelectorAll("main table tbody tr")].map((row) => {
        const [, count, word] = row.querySelectorAll("td");
        return box(word).left - box(count).right;
      });
    });
    expect(gaps.length).toBeGreaterThan(0);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(8);
    await page.close();
  }, 30_000);
});
