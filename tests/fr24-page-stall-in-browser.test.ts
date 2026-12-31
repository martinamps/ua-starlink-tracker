/**
 * A fleet page that stops answering seconds after it loads, in Chromium: its
 * script holds it, or it waits for another page in its place. A read made then
 * hangs, which is how the daily fleet read lost an airline for the day; the
 * list has to be in hand by then. Where it can't be, the log says which it was.
 *
 * No address is opened: every request is answered here, and the pages are made
 * up. Their stalls outlast every wait in the test.
 */

import { afterAll, beforeAll, expect, spyOn } from "bun:test";
import { type Browser, type Route, chromium } from "playwright";
import { scrapeFlightRadar24Fleet } from "../src/scripts/flightradar24-scraper";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { closeBrowser } from "./helpers";

const TAILS = ["n202ha", "n204ha", "n205ha"];
const LIST = `<div>Number of aircraft<span>${TAILS.length}</span></div><table><tbody>${TAILS.map(
  (t) =>
    `<tr><td><a href="/data/aircraft/${t}">${t.toUpperCase()}</a></td><td><a href="/data/aircraft/a21n">Airbus A321-271N</a></td><td><a href="/data/aircraft/${t}">History</a></td></tr>`
).join("")}</tbody></table>`;

const HOLD = "const end = Date.now() + 60000; while (Date.now() < end) {}";
const LEAVE = "location.href = '/data/never';";
const at = (ms: number, js: string) => `<script>setTimeout(() => { ${js} }, ${ms});</script>`;

let browser: Browser;

/** The scrape, with `html` as the fleet page and nothing else behind any address. */
async function scrape(html: string, stepTimeoutMs = 10_000) {
  const answer = (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/fleet")) {
      const body = `<!doctype html><title>Fleet</title><body>${html}</body>`;
      return route.fulfill({ contentType: "text/html", body });
    }
    // Held for good, as a page whose server never answers.
    if (path !== "/data/never") return route.abort();
  };
  const shared = {
    newContext: async (options: Parameters<Browser["newContext"]>[0]) => {
      const context = await browser.newContext(options);
      await context.route("**/*", answer);
      return context;
    },
  } as unknown as Browser;
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const result = await scrapeFlightRadar24Fleet("ha-hal", shared, {
      stepTimeoutMs,
      listWaitMs: 1_000,
    });
    return { result, log: warned.mock.calls.map((c) => String(c[0])).join("\n") };
  } finally {
    warned.mockRestore();
  }
}

browserDescribe(import.meta.path, NO_CHROMIUM, "a fleet page that stops answering", () => {
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: CHROMIUM ?? undefined, timeout: 30_000 });
  }, 40_000);

  afterAll(async () => {
    await closeBrowser(browser);
  }, 40_000);

  const stalls: Array<[string, string]> = [
    ["its script holds it", HOLD],
    ["it waits for another page", LEAVE],
  ];

  for (const [why, js] of stalls) {
    test(`the list is read before ${why}`, async () => {
      const { result, log } = await scrape(LIST + at(3_000, js));
      expect(result.error).toBeUndefined();
      expect(result.aircraft).toEqual(
        TAILS.map((t) => ({ registration: t.toUpperCase(), aircraftType: "Airbus A321-271N" }))
      );
      expect(log).toBe("");
    }, 20_000);
  }

  test("a list the page's script draws later is read once it is there", async () => {
    const draw = `document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(LIST)});`;
    const { result } = await scrape(at(1_000, draw) + at(3_000, HOLD));
    expect(result.aircraft).toHaveLength(TAILS.length);
  }, 20_000);

  test("with no list in time, the log says its script held the page", async () => {
    const { result, log } = await scrape(at(300, HOLD), 2_000);
    expect(result.success).toBe(false);
    expect(log).toMatch(
      /^FR24 ha-hal page [\d.]+s after the page loaded \(FR24 ha-hal whole list did not return in 2s\): /
    );
    const script = Number(/script ([\d.]+)s/.exec(log)?.[1]);
    const age = Number(/page ([\d.]+)s old/.exec(log)?.[1]);
    expect(script).toBeGreaterThan(0.5);
    expect(script).toBeLessThanOrEqual(age);
    expect(log).toContain("no other page on its way");
  }, 60_000);

  test("with no list in time, the log says the page was leaving, and not for where", async () => {
    const { result, log } = await scrape(at(300, LEAVE), 2_000);
    expect(result.success).toBe(false);
    // Its script did little, and it answered with numbers all the same.
    expect(Number(/script ([\d.]+)s/.exec(log)?.[1])).toBeLessThan(1);
    expect(log).toContain("; another page on its way");
    expect(log).not.toContain("never");
  }, 60_000);
});
