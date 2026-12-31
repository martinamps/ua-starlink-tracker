/**
 * The year on /check-trip's rows, in Chromium on the visitor's own clock.
 *
 * A date pasted without its year is settled by the visitor's calendar day
 * (localDay), and its row shows the year wherever a bare month and day would
 * read as another date: a year other than the visitor's, or a weekday that
 * put the date a year back ("Mon, Jan 5" in Dec 2026 is 5 Jan 2026, which
 * bare would read as the Jan 5 ahead). On a US New Year's Eve the UTC year is
 * already the next one; the rows follow the visitor's.
 *
 * The united site is served on a loopback port by createApp(db).dispatch;
 * the browser reaches no other host. Only the rows' own lines are read, so
 * the answers' lookups don't matter here.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { type Browser, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { closeBrowser, makeFreshDb } from "./helpers";

let db: Database;
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;

browserDescribe(import.meta.path, NO_CHROMIUM, "the year on the booking checker's rows", () => {
  beforeAll(async () => {
    db = makeFreshDb();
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
    browser = await chromium.launch({ executablePath: CHROMIUM ?? undefined, timeout: 30_000 });
  }, 60_000);

  afterAll(async () => {
    await closeBrowser(browser);
    server?.stop(true);
    db?.close();
  }, 40_000);

  /** Each row's line ("UA1 · Jan 5, 2026 · SFO → EWR") for `text`, pasted in
   * Los Angeles at `at`. */
  async function rows(at: string, text: string): Promise<string[]> {
    const context = await browser.newContext({
      timezoneId: "America/Los_Angeles",
      serviceWorkers: "block",
    });
    context.setDefaultTimeout(5_000);
    await context.route(
      (url) => url.hostname !== "127.0.0.1",
      (route) => route.abort()
    );
    try {
      const page = await context.newPage();
      await page.clock.setFixedTime(at);
      await page.goto(`http://127.0.0.1:${server.port}/check-trip`, { waitUntil: "load" });
      await page.locator("#trip-text").fill(text);
      await page.locator('#trip-check [type="submit"]').click();
      const lines = page.locator("#trip-result [data-trip-row] .font-mono");
      await lines.first().waitFor();
      return (await lines.allTextContents()).map((t) => t.trim());
    } finally {
      await context.close();
    }
  }

  test("a weekday that puts a date a year back shows that year", async () => {
    // Noon on 19 Dec 2026 in Los Angeles.
    expect(
      await rows(
        "2026-12-19T20:00:00Z",
        "UA 1 Mon, Jan 5 SFO-EWR\nUA 2 Jan 5 EWR-SFO\nUA 3 Dec 23 SFO-ORD"
      )
    ).toEqual([
      "UA1 · Jan 5, 2026 · SFO → EWR",
      "UA2 · Jan 5, 2027 · EWR → SFO",
      "UA3 · Dec 23 · SFO → ORD",
    ]);
  }, 30_000);

  test("on New Year's Eve evening the rows keep the visitor's year, not UTC's", async () => {
    // 21:30 on 31 Dec 2026 in Los Angeles: 05:30 on 1 Jan 2027 in UTC.
    expect(await rows("2027-01-01T05:30:00Z", "UA 1 Dec 31 SFO-EWR\nUA 2 Jan 6 EWR-SFO")).toEqual([
      "UA1 · Dec 31 · SFO → EWR",
      "UA2 · Jan 6, 2027 · EWR → SFO",
    ]);
  }, 30_000);
});
