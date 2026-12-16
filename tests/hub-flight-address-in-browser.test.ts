/**
 * The hub's flight box in Chromium: an answer puts its own address in the
 * address bar, and that address, opened again, serves the same answer
 * (hub-flight-address.test.ts has the server's half).
 *
 * No address is opened. Every request the pages make is answered here by
 * createApp(db).dispatch, a request for any other host is refused, and the
 * browser itself resolves no name.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { type Browser, type BrowserContext, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { closeBrowser, snapshotInMemory } from "./helpers";

const HUB = SITES.airline.canonicalHost;

let browser: Browser;
let db: Database;
let app: ReturnType<typeof createApp>;

async function open(path: string): Promise<{ page: Page; context: BrowserContext }> {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.host !== HUB) return route.abort();
    const res = await app.dispatch(
      new Request(`http://x${url.pathname}${url.search}`, { headers: { Host: url.host } })
    );
    const headers = Object.fromEntries(
      [...res.headers].filter(([name]) => name !== "strict-transport-security")
    );
    return route
      .fulfill({ status: res.status, headers, body: Buffer.from(await res.arrayBuffer()) })
      .catch(() => {});
  });
  const page = await context.newPage();
  await page.goto(`http://${HUB}${path}`, { waitUntil: "load" });
  return { page, context };
}

/** Types a number into a form's box, sends it, and waits for the answer. */
async function check(page: Page, form: string, typed: string): Promise<string> {
  await page.locator(`#${form}-number`).click();
  await page.keyboard.press("Control+a");
  await page.keyboard.type(typed, { delay: 5 });
  await page.keyboard.press("Enter");
  await page.waitForFunction((id) => {
    const out = document.getElementById(`${id}-result`);
    return (
      !!out &&
      !out.classList.contains("hidden") &&
      !out.hasAttribute("aria-busy") &&
      !/Checking/.test(out.textContent ?? "")
    );
  }, form);
  return (await page.textContent(`#${form}-result`)) ?? "";
}

const path = (page: Page) => {
  const u = new URL(page.url());
  return `${u.pathname}${u.search}`;
};

browserDescribe(import.meta.path, NO_CHROMIUM, "the hub answer's address", () => {
  beforeAll(async () => {
    db = snapshotInMemory();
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

  test("a check on the home page names its answer's address, which serves the same words", async () => {
    const { page, context } = await open("/");
    try {
      const said = await check(page, "hub-check-flight", "lx 38");
      const date = await page.inputValue("#hub-check-flight-date");
      expect(path(page)).toBe(`/check-flight/LX38/${date}`);
      expect(said).toContain("We don't check SWISS flights.");
      // A refusal that names no airline has no address: the bar keeps the last one.
      await check(page, "hub-check-flight", "ZZ123");
      expect(path(page)).toBe(`/check-flight/LX38/${date}`);

      await page.reload({ waitUntil: "load" });
      expect(await page.textContent("#hub-answer-check-result")).toBe(said);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("the answer page's own box moves the address to each new answer", async () => {
    const { page, context } = await open("/check-flight/LX38");
    try {
      expect(await page.inputValue("#hub-answer-check-number")).toBe("LX38");
      await check(page, "hub-answer-check", "QR9999");
      const date = await page.inputValue("#hub-answer-check-date");
      expect(path(page)).toBe(`/check-flight/QR9999/${date}`);
      // The share control names the same address.
      expect(await page.getAttribute("#hub-answer-check-result a[data-share]", "href")).toBe(
        `http://${HUB}/check-flight/QR9999/${date}`
      );
    } finally {
      await context.close();
    }
  }, 30_000);

  test("a route the statement asked for rides in the address", async () => {
    const { page, context } = await open("/");
    try {
      await check(page, "hub-check-flight", "EI105");
      await page.fill("#hub-check-flight-origin", "DUB");
      await page.fill("#hub-check-flight-destination", "JFK");
      await page.click("#hub-check-flight-route button[type=submit]");
      await page.waitForURL(/origin=DUB&destination=JFK/);
      const date = await page.inputValue("#hub-check-flight-date");
      expect(path(page)).toBe(`/check-flight/EI105/${date}?origin=DUB&destination=JFK`);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("an airline page's box leaves its own address alone", async () => {
    const { page, context } = await open("/airlines/sas");
    try {
      await check(page, "airline-check-flight", "SK925");
      expect(path(page)).toBe("/airlines/sas");
    } finally {
      await context.close();
    }
  }, 30_000);
});
