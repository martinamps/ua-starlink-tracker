/**
 * fleet_page.step in Chromium: what United's fleet list sends when a visit
 * takes a step from it (a type chip, "Check your flight", "Starlink is free",
 * the find box), as the server counts it, on the full-size fleet
 * (tests/fixtures/full-fleet.ts).
 *
 * The site is served on a loopback port by createApp(db).dispatch with the
 * browser's request passed on whole, as tests/fleet-hangar-in-browser.test.ts
 * does; no other host is reachable, so a link that leaves for the canonical
 * host goes nowhere, after its beacon is sent.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, expect, spyOn } from "bun:test";
import { type Browser, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { seedFullFleet } from "./fixtures/full-fleet";
import { closeBrowser, makeFreshDb } from "./helpers";

/** A person's browser: the headless build's own agent names itself, and is a robot to the server. */
const PERSON =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
/** An iPhone 13 with Safari's bars up, and a desktop. */
const PHONE = { width: 390, height: 664 };
const DESKTOP = { width: 1280, height: 800 };

let db: Database;
let browser: Browser;
/** The same build with the flag an automated browser carries left on. */
let driven: Browser;
let server: ReturnType<typeof Bun.serve>;
let origin = "";
/** Every request the server was sent, as "METHOD path?query". */
let asked: string[] = [];

const spy = spyOn(metrics, "increment");
afterAll(() => spy.mockRestore());
const counted = (name: string) =>
  spy.mock.calls.filter(([n]) => n === name).map(([, tags]) => tags as Record<string, unknown>);
const steps = () => counted(COUNTERS.FLEET_PAGE_STEP);
const views = () => counted(COUNTERS.FLEET_PAGE_VIEW).filter((t) => t.part === "fleet");
const step = (action: string, screen: string) => ({ airline: "united", action, screen });

/** Long enough for a beacon sent on this machine to arrive. */
const settle = (page: Page) => page.waitForTimeout(400);

async function open(viewport: { width: number; height: number }, path = "/fleet", by = browser) {
  const phone = viewport.width < 768;
  const context = await by.newContext({
    viewport,
    hasTouch: phone,
    isMobile: phone,
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  await context.route(
    (url) => url.hostname !== "127.0.0.1",
    (route) => route.abort()
  );
  const page = await context.newPage();
  await page.goto(`${origin}${path}`, { waitUntil: "load" });
  return { page, context, close: () => context.close() };
}

browserDescribe(import.meta.path, NO_CHROMIUM, "a fleet list's next steps in a browser", () => {
  beforeAll(async () => {
    db = makeFreshDb();
    seedFullFleet(db);
    const app = createApp(db);
    const host = SITES.united.canonicalHost;
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        asked.push(`${req.method} ${url.pathname}${url.search}`);
        const headers = new Headers(req.headers);
        headers.set("host", host);
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.bytes();
        return app.dispatch(
          new Request(`http://x${url.pathname}${url.search}`, { method: req.method, headers, body })
        );
      },
    });
    origin = `http://127.0.0.1:${server.port}`;
    const launch = (args: string[]) =>
      chromium.launch({ executablePath: CHROMIUM ?? undefined, timeout: 30_000, args });
    browser = await launch([
      "--disable-blink-features=AutomationControlled",
      `--user-agent=${PERSON}`,
    ]);
    driven = await launch([`--user-agent=${PERSON}`]);
  }, 60_000);

  afterEach(() => {
    spy.mockClear();
    asked = [];
  });

  afterAll(async () => {
    await closeBrowser(browser);
    await closeBrowser(driven);
    server?.stop(true);
    db?.close();
  }, 40_000);

  const flow = (name: string, body: () => Promise<void>) => test(name, body, 30_000);

  flow("on a phone: a type chip is one step, and the page is counted as before", async () => {
    const t = await open(PHONE);
    try {
      await settle(t.page);
      expect(views()).toEqual([{ airline: "united", part: "fleet", screen: "narrow" }]);
      expect(steps()).toEqual([]);
      const chip = t.page.locator("#fleet-types a[href^='/fleet/']").first();
      const href = await chip.getAttribute("href");
      await Promise.all([t.page.waitForURL(`**${href}`), chip.tap()]);
      await settle(t.page);
      expect(steps()).toEqual([step("chip", "narrow")]);
    } finally {
      await t.close();
    }
  });

  flow("the box: taken up, sent, and a search that found nothing, each once", async () => {
    const t = await open(PHONE);
    try {
      const box = t.page.locator("#fleet-q");
      await box.tap();
      await t.page.locator("h1").tap();
      await box.tap();
      await settle(t.page);
      expect(steps()).toEqual([step("focused", "narrow")]);
      await box.pressSequentially("ZQXJ");
      await Promise.all([t.page.waitForURL(/\/fleet\?q=ZQXJ/), box.press("Enter")]);
      await t.page.waitForLoadState("load");
      await settle(t.page);
      expect(steps()).toEqual([
        step("focused", "narrow"),
        step("sent", "narrow"),
        step("missed", "narrow"),
      ]);
      // The answer page is a fresh view of the list too.
      expect(views()).toHaveLength(2);
      // Nothing typed went to the server but in the search's own address.
      expect(asked.filter((a) => a.startsWith("POST") && a.includes("ZQXJ"))).toEqual([]);
    } finally {
      await t.close();
    }
  });

  flow("a box sent empty is no search; a match leaves at once, after its step", async () => {
    const t = await open(PHONE);
    try {
      const box = t.page.locator("#fleet-q");
      await box.tap();
      await Promise.all([t.page.waitForURL(/\/fleet\?q=$/), box.press("Enter")]);
      await t.page.waitForLoadState("load");
      await settle(t.page);
      // Focused on the first page; the empty answer is no miss and sends no sent.
      expect(steps()).toEqual([step("focused", "narrow")]);
      spy.mockClear();
      const again = t.page.locator("#fleet-q");
      await again.fill("N10001");
      // A single match is a redirect to the canonical host, which goes nowhere here.
      await again.press("Enter");
      await settle(t.page);
      expect(steps()).toEqual([step("focused", "narrow"), step("sent", "narrow")]);
    } finally {
      await t.close();
    }
  });

  flow("on a desktop: the answer line's two links, a middle click too, each once", async () => {
    const t = await open(DESKTOP);
    try {
      await settle(t.page);
      await t.page.locator("#fleet-free-link").click({ button: "middle" });
      await t.page.locator("#fleet-free-link").click({ button: "middle" });
      await t.page.locator("#fleet-types a").first().click({ button: "middle" });
      await settle(t.page);
      expect(steps()).toEqual([step("free", "wide"), step("chip", "wide")]);
      await Promise.all([
        t.page.waitForURL("**/check-flight"),
        t.page.locator("#fleet-check-link").click(),
      ]);
      await settle(t.page);
      expect(steps()).toEqual([step("free", "wide"), step("chip", "wide"), step("check", "wide")]);
    } finally {
      await t.close();
    }
  });

  flow("a reload is no fresh arrival, and sends no step", async () => {
    const t = await open(PHONE);
    try {
      await t.page.reload({ waitUntil: "load" });
      spy.mockClear();
      await t.page.locator("#fleet-q").tap();
      await t.page.locator("#fleet-free-link").click({ button: "middle" });
      await settle(t.page);
      expect(steps()).toEqual([]);
    } finally {
      await t.close();
    }
  });

  flow("a browser that says a program drives it sends no step", async () => {
    const t = await open(PHONE, "/fleet", driven);
    try {
      await t.page.locator("#fleet-q").tap();
      await t.page.locator("#fleet-free-link").click({ button: "middle" });
      await settle(t.page);
      expect(steps()).toEqual([]);
    } finally {
      await t.close();
    }
  });
});
