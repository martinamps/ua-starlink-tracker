/**
 * The home page's list of planes and an aircraft's own page, in Chromium: a
 * flight named with its day opens that day, however it is pressed, and until
 * a press every link stays the flight's undated address, which is the one a
 * crawler that runs the page's script should see
 * (links-keep-their-word.test.ts has the markup's half).
 *
 * Seeded on a fresh database, served on this machine's own address: a tab that
 * a press opens asks past Playwright's request handler. The browser resolves
 * no name, so nothing outside is asked.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { type Browser, type BrowserContext, type Locator, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { departureDay } from "../src/utils/airport-tz";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import {
  addFleet,
  addFlight,
  addIndexingHistory,
  addPlane,
  closeBrowser,
  makeFreshDb,
  req,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
const now = Math.floor(Date.now() / 1000);
/** UA600 flies today or tomorrow and again two days on, the pill under test. */
const LATER = now + 52 * 3600;
const UNDATED = "/check-flight/UA600";
const DATED = `${UNDATED}/${departureDay("DEN", LATER)}?origin=DEN&destination=ORD`;

let browser: Browser;
let db: Database;
let server: ReturnType<typeof Bun.serve>;

async function at(
  path: string,
  viewport: { width: number; height: number },
  look: (page: Page, context: BrowserContext) => Promise<void>
): Promise<void> {
  const phone = viewport.width < 640;
  const context = await browser.newContext({
    viewport,
    hasTouch: phone,
    isMobile: phone,
    locale: "en-US",
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  try {
    await context.route(
      (url) => url.hostname !== "127.0.0.1",
      (route) => route.abort()
    );
    const page = await context.newPage();
    await page.goto(new URL(path, server.url).href, { waitUntil: "load" });
    await look(page, context);
  } finally {
    await context.close();
  }
}

const addressOf = (page: Page) => {
  const { pathname, search } = new URL(page.url());
  return pathname + search;
};
/** The later UA600 pill, the second of the plane's two. */
const pill = (page: Page) => page.locator(`#flights-N600UA a[href^="${UNDATED}"]`).nth(1);
const opensDated = (page: Page) => page.waitForURL((url) => url.pathname + url.search === DATED);
/** The address a press opens in a tab of its own. */
async function tabOf(context: BrowserContext, press: () => Promise<void>): Promise<string> {
  const [tab] = await Promise.all([context.waitForEvent("page"), press()]);
  await tab.waitForLoadState();
  return addressOf(tab);
}
/** A finger held down on it, as long as a phone waits to show the link's menu. */
async function longPress(page: Page, link: Locator): Promise<void> {
  await link.scrollIntoViewIfNeeded();
  const box = await link.boundingBox();
  if (!box) throw new Error("the pill is not shown");
  const cdp = await page.context().newCDPSession(page);
  const touchPoints = [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints });
  await page.waitForTimeout(700);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
}

browserDescribe(import.meta.path, NO_CHROMIUM, "a flight listed with its day", () => {
  beforeAll(async () => {
    db = makeFreshDb();
    addPlane(db, "N600UA", "Starlink");
    addFleet(db, "N600UA", "confirmed", { verifiedWifi: "Starlink", verifiedAt: now });
    for (const leaves of [now + 4 * 3600, LATER]) {
      addFlight(db, "N600UA", "UA600", "DEN", leaves, { arrivalAirport: "ORD", lastUpdated: now });
    }
    addIndexingHistory(db, "N600UA", "DEN", "ORD", now);
    const app = createApp(db);
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (r) => {
        const { pathname, search } = new URL(r.url);
        return app.dispatch(req(pathname + search, UA));
      },
    });
    browser = await chromium.launch({
      executablePath: CHROMIUM ?? undefined,
      timeout: 30_000,
      args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
  }, 40_000);

  afterAll(async () => {
    await closeBrowser(browser);
    server?.stop(true);
    db?.close();
  }, 40_000);

  test("a click opens its day, and Back returns to a list that still does", async () => {
    await at("/", DESKTOP, async (page) => {
      for (let round = 0; round < 2; round++) {
        await pill(page).click();
        await opensDated(page);
        await page.goBack({ waitUntil: "load" });
      }
    });
  }, 30_000);

  test("Ctrl, the middle button and Shift open its day apart from the list", async () => {
    for (const press of [
      { modifiers: ["Control" as const] },
      { button: "middle" as const },
      { modifiers: ["Shift" as const] },
    ]) {
      await at("/", DESKTOP, async (page, context) => {
        expect(await tabOf(context, () => pill(page).click(press))).toBe(DATED);
        expect(addressOf(page)).toBe("/");
      });
    }
  }, 30_000);

  test("the keyboard opens its day, in place and in a tab", async () => {
    await at("/", DESKTOP, async (page, context) => {
      await pill(page).focus();
      expect(await tabOf(context, () => page.keyboard.press("Control+Enter"))).toBe(DATED);
    });
    await at("/", DESKTOP, async (page) => {
      await pill(page).focus();
      await page.keyboard.press("Enter");
      await opensDated(page);
    });
  }, 30_000);

  test("the menu that copies its address, by mouse or keyboard, is given the day's", async () => {
    await at("/", DESKTOP, async (page) => {
      await pill(page).click({ button: "right" });
      expect(await pill(page).getAttribute("href")).toBe(DATED);
    });
    await at("/", DESKTOP, async (page) => {
      await pill(page).focus();
      await page.keyboard.press("Shift+F10");
      expect(await pill(page).getAttribute("href")).toBe(DATED);
    });
  }, 30_000);

  test("on a phone, a tap opens its day and a long press's menu holds it", async () => {
    await at("/", PHONE, async (page) => {
      await longPress(page, pill(page));
      expect(addressOf(page)).toBe("/");
      expect(await pill(page).getAttribute("href")).toBe(DATED);
    });
    await at("/", PHONE, async (page) => {
      await pill(page).tap();
      await opensDated(page);
    });
  }, 30_000);

  test("a plane's own page opens the day it was flown, and the airport's page the day it leaves", async () => {
    for (const [path, list] of [
      ["/fleet/N600UA", "#recent"],
      ["/fleet/N600UA", "#upcoming"],
      ["/routes/DEN", "#destinations"],
    ]) {
      for (const viewport of [PHONE, DESKTOP]) {
        await at(path, viewport, async (page) => {
          for (const fold of await page.locator(`${list} summary`).all()) await fold.click();
          const link = page.locator(`${list} a[data-day]`).last();
          const [day, origin, destination] =
            (await link.getAttribute("data-day"))?.split(" ") ?? [];
          const undated = await link.getAttribute("href");
          await link.click();
          await page.waitForURL(/check-flight/);
          expect(addressOf(page)).toBe(
            `${undated}/${day}?origin=${origin}&destination=${destination}`
          );
        });
      }
    }
  }, 60_000);

  test("until a press, and for a reader that only scrolls and hovers, no link is dated", async () => {
    for (const path of ["/", "/fleet/N600UA", "/routes/DEN"]) {
      await at(path, DESKTOP, async (page) => {
        await page.mouse.wheel(0, 4_000);
        await page.locator("a[data-day]").first().hover();
        const dated = page.locator('a[href*="check-flight/UA"][href*="20"]');
        expect(
          await dated.evaluateAll((links) => links.map((a) => a.getAttribute("href")))
        ).toEqual(expect.not.arrayContaining([expect.stringMatching(/\d{4}-\d{2}-\d{2}/)]));
        expect(await page.locator("a[data-day]").count()).toBeGreaterThan(0);
      });
    }
  }, 30_000);
});
