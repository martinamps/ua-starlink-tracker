/**
 * Tap targets a phone reader meets on the busiest pages, measured in Chromium.
 *
 * On a 390 px phone the flight form's day chips were 32 px tall and sat 6 px
 * above the date field, so a thumb aimed at Other day could open the date
 * picker; a fleet page's two answer links shared a seam with no gap; a route
 * page's Filter button stood 34 px beside a 44 px date field. On a phone each
 * is now a 44 px target, or 8 px clear of its neighbour. From 640 px up
 * nothing moves: the same boxes keep their desktop sizes.
 *
 * Served from the test snapshot by createApp(db).dispatch on a loopback port;
 * the guard preloaded for every test (tests/no-outside-hosts.ts) lets the
 * browser resolve no other name.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { type Browser, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { closeBrowser, openSnapshot } from "./helpers";

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };

type Box = {
  top: number;
  bottom: number;
  left: number;
  right: number;
  height: number;
  /** Computed, in px: what the page's own classes ask, whatever the fonts. */
  minHeight: number;
  marginBottom: number;
};

browserDescribe(import.meta.path, NO_CHROMIUM, "phone tap targets", () => {
  let db: Database;
  let browser: Browser;
  let server: ReturnType<typeof Bun.serve>;
  let origin = "";

  beforeAll(async () => {
    db = openSnapshot();
    const app = createApp(db);
    const host = SITES.united.canonicalHost;
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.set("host", host);
        return app.dispatch(new Request(`http://x${url.pathname}${url.search}`, { headers }));
      },
    });
    origin = `http://127.0.0.1:${server.port}`;
    browser = await chromium.launch({ executablePath: CHROMIUM ?? undefined, timeout: 30_000 });
  }, 60_000);

  afterAll(async () => {
    await closeBrowser(browser);
    server?.stop(true);
    db?.close();
  }, 40_000);

  /** The boxes of every element each selector matches, in page coordinates. */
  async function boxes(
    path: string,
    viewport: { width: number; height: number },
    selectors: string[]
  ): Promise<Box[][]> {
    const context = await browser.newContext({ viewport, serviceWorkers: "block" });
    context.setDefaultTimeout(5_000);
    await context.route(
      (url) => url.hostname !== "127.0.0.1",
      (route) => route.abort()
    );
    try {
      const page = await context.newPage();
      await page.goto(`${origin}${path}`, { waitUntil: "load" });
      return await page.evaluate(
        (sels) =>
          sels.map((sel) =>
            [...document.querySelectorAll(sel)].map((el) => {
              const r = el.getBoundingClientRect();
              const style = getComputedStyle(el);
              return {
                minHeight: Number.parseFloat(style.minHeight) || 0,
                marginBottom: Number.parseFloat(style.marginBottom) || 0,
                top: r.top + window.scrollY,
                bottom: r.bottom + window.scrollY,
                left: r.left,
                right: r.right,
                height: r.height,
              };
            })
          ),
        selectors
      );
    } finally {
      await context.close();
    }
  }

  const CHIPS = "#check-flight-form-days button";
  const DATE = "#check-flight-form-date";
  const DAYS = "#check-flight-form-days";

  test("the day chips are 44 px targets, 8 px above the date field, on a phone", async () => {
    const [chips, [date]] = await boxes("/check-flight", PHONE, [CHIPS, DATE]);
    expect(chips).toHaveLength(3);
    for (const c of chips) {
      expect(c.minHeight).toBe(44);
      expect(c.height).toBeGreaterThanOrEqual(44);
    }
    const lowest = Math.max(...chips.map((c) => c.bottom));
    expect(date.top - lowest).toBeGreaterThanOrEqual(8);
  }, 30_000);

  // Sizes asked, not drawn: a chip's word can wrap to a second line where the
  // machine's fonts run wider (a CI runner drew 40 px chips on main), and that
  // is the same on both sides of this change.
  test("a desktop keeps its 32 px chips, 6 px above the date field", async () => {
    const [chips, [days]] = await boxes("/check-flight", DESKTOP, [CHIPS, DAYS]);
    expect(chips).toHaveLength(3);
    for (const c of chips) expect(c.minHeight).toBe(32);
    expect(days.marginBottom).toBe(6);
  }, 30_000);

  test("a fleet page's two answer links stand 8 px apart on a phone", async () => {
    const [[free], [check]] = await boxes("/fleet", PHONE, [
      "#fleet-free-link",
      "#fleet-check-link",
    ]);
    expect(free.height).toBeGreaterThanOrEqual(24);
    expect(check.height).toBeGreaterThanOrEqual(24);
    expect(check.top - free.bottom).toBeGreaterThanOrEqual(8);
  }, 30_000);

  test("a route page's Filter button is as tall as its date field on a phone, not on a desktop", async () => {
    const path = "/route-planner/SEA/SFO";
    const sel = ["#board-date", 'form[aria-label="Filter by date"] button[type=submit]'];
    const [[date], [button]] = await boxes(path, PHONE, sel);
    expect(button.height).toBeGreaterThanOrEqual(44);
    expect(button.height).toBe(date.height);
    const [, [wide]] = await boxes(path, DESKTOP, sel);
    expect(wide.height).toBeLessThan(44);
  }, 30_000);
});
