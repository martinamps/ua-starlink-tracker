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
import { AIRLINE_FACTS } from "../src/airlines/rollout-facts";
import { untrackedAirlineInfo } from "../src/airlines/untracked-airline";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { closeBrowser, snapshotInMemory } from "./helpers";

const HUB = SITES.airline.canonicalHost;
// A flight of an airline the hub doesn't check but holds a dated fact for.
const OTHER_CODE =
  AIRLINE_FACTS.map((e) => e.iata).find((iata) => iata && untrackedAirlineInfo(`${iata}38`)) ?? "";
const OTHER = `${OTHER_CODE}38`;

/** The airport whose answers the test's server sends late. */
const SLOW_ORIGIN = "DUB";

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
    // An answer held back, to come in after a later search's.
    if (url.searchParams.get("origin") === SLOW_ORIGIN) await Bun.sleep(1_500);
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
  }, 40_000);

  test("a check on the home page names its answer's address, which serves the same words", async () => {
    const { page, context } = await open("/");
    try {
      const said = await check(page, "hub-check-flight", `${OTHER_CODE.toLowerCase()} 38`);
      const date = await page.inputValue("#hub-check-flight-date");
      expect(path(page)).toBe(`/check-flight/${OTHER}/${date}`);
      expect(said).toMatch(/^We don't check .+ flights\./);
      await page.reload({ waitUntil: "load" });
      expect(await page.textContent("#hub-answer-check-result")).toBe(said);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("the answer page's own box moves the address to each new answer", async () => {
    const { page, context } = await open(`/check-flight/${OTHER}`);
    try {
      expect(await page.inputValue("#hub-answer-check-number")).toBe(OTHER);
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

  test("a partner's number opens no airport fields, and closes the ones another opened", async () => {
    const { page, context } = await open("/");
    try {
      const airports = () => page.isVisible("#hub-check-flight-origin");
      await check(page, "hub-check-flight", "EI105");
      expect(await airports()).toBe(true);
      const said = await check(page, "hub-check-flight", "EI7113");
      expect(said).toContain("Partner airline's flight");
      expect(await airports()).toBe(false);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("a regional number's words have their address too; flight 0 has none", async () => {
    const { page, context } = await open("/");
    try {
      const said = await check(page, "hub-check-flight", "OO5212");
      const date = await page.inputValue("#hub-check-flight-date");
      expect(path(page)).toBe(`/check-flight/OO5212/${date}`);
      await page.reload({ waitUntil: "load" });
      expect(await page.textContent("#hub-answer-check-result")).toBe(said);
      // Flight 0's answer has no address: the bar leaves the last one for the form's own.
      await check(page, "hub-answer-check", "QR0");
      expect(path(page)).toBe("/");
    } finally {
      await context.close();
    }
  }, 30_000);

  test("an answer that comes back after a later search's changes neither the answer nor the address", async () => {
    // The route box sends outside the form's own button, which a search in
    // flight disables: two route checks can be out at once.
    const { page, context } = await open("/");
    try {
      await check(page, "hub-check-flight", "EI105");
      await page.fill("#hub-check-flight-origin", SLOW_ORIGIN);
      await page.fill("#hub-check-flight-destination", "JFK");
      await page.click("#hub-check-flight-route button[type=submit]");
      await page.fill("#hub-check-flight-origin", "SNN");
      await page.click("#hub-check-flight-route button[type=submit]");
      await page.waitForURL(/origin=SNN/);
      await page.waitForFunction(
        () => !document.getElementById("hub-check-flight-result")?.hasAttribute("aria-busy")
      );
      const shown = await page.textContent("#hub-check-flight-result");
      // The held-back answer arrives, and is dropped.
      await Bun.sleep(2_000);
      expect(path(page)).toMatch(/\/check-flight\/EI105\/[\d-]+\?origin=SNN&destination=JFK$/);
      expect(await page.textContent("#hub-check-flight-result")).toBe(shown);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("what has no address of its own takes the last one out of the bar, for the form's own", async () => {
    const { page, context } = await open("/");
    try {
      // A refusal that names no airline, an airport typed alone, and a
      // malformed number: each follows an answer that had an address.
      for (const typed of ["ZZ123", "SFO", "hello"]) {
        await check(page, "hub-check-flight", "QR9999");
        expect(path(page), typed).toMatch(/^\/check-flight\/QR9999\//);
        const said = await check(page, "hub-check-flight", typed);
        expect(said.length, typed).toBeGreaterThan(0);
        expect(path(page), typed).toBe("/");
      }
      await page.reload({ waitUntil: "load" });
      expect(await page.isVisible("#hub-check-flight-number")).toBe(true);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("a callsign typed in the box puts the number's one spelling in the bar", async () => {
    const { page, context } = await open("/");
    try {
      await check(page, "hub-check-flight", "qtr 1");
      const date = await page.inputValue("#hub-check-flight-date");
      expect(path(page)).toBe(`/check-flight/QR1/${date}`);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("an airline typed by its ICAO code gets its card, and its IATA number in the bar", async () => {
    const { page, context } = await open("/");
    try {
      const said = await check(page, "hub-check-flight", "swa 123");
      const date = await page.inputValue("#hub-check-flight-date");
      expect(said).toMatch(/^We don't check Southwest flights\./);
      expect(path(page)).toBe(`/check-flight/WN123/${date}`);
      await page.reload({ waitUntil: "load" });
      expect(await page.textContent("#hub-answer-check-result")).toBe(said);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("an airline typed by its ICAO code opens its own type box, with its own example", async () => {
    const { page, context } = await open("/airlines/sas");
    const box = () =>
      page.$eval("#airline-check-flight-type", (el) => ({
        for: (el as HTMLElement).dataset.routeFor,
        hidden: el.classList.contains("hidden"),
      }));
    try {
      const examples: Record<string, string> = JSON.parse(
        (await page.getAttribute("#airline-check-flight", "data-type-examples")) ?? "{}"
      );
      expect(examples.SK, "SAS has a type example of its own").toBeString();
      await check(page, "airline-check-flight", "SAS909");
      expect(await box()).toEqual({ for: "SK", hidden: false });
      expect(await page.getAttribute("#airline-check-flight-aircraft-type", "placeholder")).toBe(
        examples.SK
      );
      await check(page, "airline-check-flight", "VIR3");
      expect(await box()).toEqual({ for: "VS", hidden: false });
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
