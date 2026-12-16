/**
 * No page scrolls sideways on a phone with text at twice its size.
 *
 * On a 320px phone with the root font at 200%, the site bar's name, buttons
 * that could not wrap, a slashed path, a status row and a plain table each
 * pushed the page wider than the screen (47 px on every page, up to 162 px on
 * /live-tv). The fixes sit mostly in layout.tsx's shared pieces, so a sample
 * of pages stands for the rest: each page here held one of those faults.
 * Every disclosure is opened first, since a closed one hides its table.
 *
 * The root font is raised the way a reader's browser setting raises it: rem
 * grows, and so does every container query written in rem.
 *
 * No address is opened: every request is answered by createApp(db).dispatch.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { type Browser, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { closeBrowser, openSnapshot } from "./helpers";

const host = (scope: string) => {
  const site = Object.values(SITES).find((s) => s.scope === scope);
  if (!site) throw new Error(`no site for ${scope}`);
  return site.canonicalHost;
};
const UA = host("UA");
const HUB = host("ALL");
const AS = host("AS");

const cases: Array<readonly [string, string, number]> = [
  [UA, "/", 320],
  [UA, "/fleet/replay", 320],
  [UA, "/methodology", 320],
  [UA, "/live-tv", 320],
  [UA, "/chrome", 320],
  [UA, "/mcp", 320],
  [UA, "/install-rate", 320],
  [UA, "/route-planner/DCA/EWR", 320],
  [UA, "/no-such-page", 320],
  [HUB, "/", 320],
  [HUB, "/timeline", 320],
  [HUB, "/compare/alaska-vs-united", 320],
  [HUB, "/routes/SFO-HNL", 640],
  [HUB, "/airlines", 768],
  [AS, "/", 320],
  [AS, "/methodology", 320],
];

let browser: Browser;
let db: Database;
let app: ReturnType<typeof createApp>;

/** How far the page scrolls sideways, and what sticks out past the screen. */
async function sideways(
  host: string,
  path: string,
  width: number
): Promise<{ over: number; past: string[] }> {
  const context = await browser.newContext({
    viewport: { width, height: 800 },
    hasTouch: width < 640,
    isMobile: width < 640,
    locale: "en-US",
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  try {
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.host !== host) return route.abort();
      const res = await app.dispatch(
        new Request(`http://x${url.pathname}${url.search}`, { headers: { Host: host } })
      );
      return route
        .fulfill({
          status: res.status,
          headers: Object.fromEntries(res.headers),
          body: Buffer.from(await res.arrayBuffer()),
        })
        .catch(() => {});
    });
    const page = await context.newPage();
    await page.goto(`http://${host}${path}`, { waitUntil: "load" });
    return await page.evaluate(async () => {
      document.documentElement.style.fontSize = "200%";
      for (const d of document.querySelectorAll("details")) d.open = true;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const root = document.documentElement;
      const screen = root.clientWidth;
      const past: string[] = [];
      for (const el of document.body.querySelectorAll("*")) {
        const right = el.getBoundingClientRect().right;
        const parent = el.parentElement?.getBoundingClientRect().right ?? 0;
        if (right > screen + 0.5 && parent <= screen + 0.5 && past.length < 5) {
          const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
          past.push(`<${el.tagName.toLowerCase()}> "${text}" +${Math.round(right - screen)}px`);
        }
      }
      return { over: root.scrollWidth - screen, past };
    });
  } finally {
    await context.close();
  }
}

browserDescribe(import.meta.path, NO_CHROMIUM, "pages at twice the text size", () => {
  beforeAll(async () => {
    db = openSnapshot();
    app = createApp(db);
    browser = await chromium.launch({
      executablePath: CHROMIUM ?? undefined,
      timeout: 30_000,
      args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
    });
  }, 40_000);

  afterAll(async () => {
    await closeBrowser(browser);
    db?.close();
  });

  test.each(cases)(
    "%s%s at %ipx: nothing scrolls sideways",
    async (host, path, width) => {
      const { over, past } = await sideways(host, path, width);
      // What sticks out is in the diff, so a failure says where to look;
      // something past the screen inside a box that scrolls is no fault.
      expect({ over, past: over > 0 ? past : [] }).toEqual({ over: 0, past: [] });
    },
    30_000
  );
});
