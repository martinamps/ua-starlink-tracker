/**
 * The onboard speed check in a real browser: the banner's button runs
 * nothing until it is tapped, then shows the passenger a result at once and
 * stores one row tied to the plane our schedule has on the flight they sent.
 * The server sees every request as coming from a Starlink address (its
 * wrapper writes the header Cloudflare would). No outside request is made.
 * Then the banner across pages: it follows the visitor past the home page,
 * asks only about speed once a flight is sent, keeps a close for the day,
 * comes back the next, and stays up while the flight lookup is slow. Where
 * United's onboard portal can't be reached (Starlink at home) later pages
 * leave it out, until the portal is reached; where it only answers slowly,
 * for a day.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { type Browser, type BrowserContext, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import {
  HOLD_MS,
  LEGACY_KEY,
  MISSES_TO_QUIET,
  NO_ANSWER_QUIET_MS,
  type OnboardState,
  PORTAL_GLOBAL,
  QUIET_KEY,
  type QuietState,
  STATE_KEY,
} from "../src/client/passenger-banner";
import { replaceStarlinkPrefixes } from "../src/database/database";
import { parseGeofeed } from "../src/scripts/starlink-geofeed";
import { createApp } from "../src/server/app";
import { PROBE_CONNECT_ORIGINS } from "../src/utils/constants";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { addFleet, addPlane, closeBrowser, makeFreshDb } from "./helpers";

const NOW = Math.floor(Date.now() / 1000);
/**
 * The server's clock for the speed check: this file's start, moved on by real
 * elapsed time. A sample is held against the time since its download went
 * out, and a clock the runner freezes would read that as 0 ms and turn away
 * any download slower than a second.
 */
const speedClock = (() => {
  const start = Date.now();
  const t0 = performance.now();
  return () => start + (performance.now() - t0);
})();
/**
 * The browser's own clock. What the page stores is read against it, and a
 * clock this file's runner fakes doesn't reach Chromium.
 */
const pageNow = (page: Page) => page.evaluate(() => Date.now());
const ONBOARD_IP = "74.244.242.158";
/** A person's Chrome: the headless build's own agent names itself, and is a robot to the server. */
const PERSON =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

const SAVED = "Saved, but a check this small doesn't count toward a speed figure.";

let db: Database;
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
const asked: string[] = [];

browserDescribe(import.meta.path, NO_CHROMIUM, "the speed check in a browser", () => {
  beforeAll(async () => {
    db = makeFreshDb();
    replaceStarlinkPrefixes(db, parseGeofeed("74.244.242.0/24,US,US-IL,Chicago,\n"));
    addPlane(db, "N37530", "Starlink", { aircraft: "Boeing 737 MAX 9" });
    addFleet(db, "N37530", "confirmed", {
      aircraftType: "Boeing 737 MAX 9",
      verifiedWifi: "Starlink",
      verifiedAt: NOW - 86400,
    });
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
       VALUES ('N37530', 'UA2030', 'ORD', 'DEN', ?, ?, ?, 'UA')`
    ).run(NOW - 3600, NOW + 2 * 3600, NOW - 1800);
    const app = createApp(db, { speedClock });
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        asked.push(`${req.method} ${url.pathname}`);
        const headers = new Headers(req.headers);
        headers.set("host", SITES.united.canonicalHost);
        headers.set("cf-connecting-ip", ONBOARD_IP);
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.bytes();
        return app.dispatch(
          new Request(`http://x${url.pathname}${url.search}`, { method: req.method, headers, body })
        );
      },
    });
    browser = await chromium.launch({
      executablePath: CHROMIUM ?? undefined,
      timeout: 30_000,
      args: ["--disable-blink-features=AutomationControlled", `--user-agent=${PERSON}`],
    });
  }, 60_000);

  afterAll(async () => {
    await closeBrowser(browser);
    server?.stop(true);
    db?.close();
  }, 40_000);

  test("nothing runs until the tap; then the result shows and one row is kept for the plane", async () => {
    const context = await browser.newContext({ serviceWorkers: "block" });
    context.setDefaultTimeout(15_000);
    await context.route(
      (url) => url.hostname !== "127.0.0.1",
      (route) => route.abort()
    );
    const page = await context.newPage();
    // A plane's link, not this machine's loopback: past 600 Mbps a result
    // is turned away as no Starlink plane's.
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 30,
      downloadThroughput: (40 * 1e6) / 8,
      uploadThroughput: (10 * 1e6) / 8,
    });
    await page.goto(`http://127.0.0.1:${server.port}/`, { waitUntil: "load" });
    await page.locator("#psgr-banner").waitFor({ state: "visible" });
    await page.waitForTimeout(300);
    expect(asked.filter((a) => a.includes("/static/speed/"))).toEqual([]);

    await page.locator("#psgr-form input[name=flight_number]").fill("UA2030");
    await page.locator("#psgr-form button[type=submit]").click();
    await page.locator("#psgr-answer").waitFor({ state: "visible" });

    await page.locator("#psgr-speed-run").click();
    const saved = page.locator("#psgr-speed-saved");
    await saved.waitFor({ state: "visible" });
    const shown = (await page.locator("#psgr-speed-result").textContent()) ?? "";
    expect(shown).toMatch(/^Download [\d.,]+ Mbps · Round trip [\d,]+ ms$/);
    // The link was held to 40 Mbps, so the reading lands under the server's
    // ceiling; how far under depends on how busy the machine is.
    const mbps = Number(shown.match(/Download ([\d.]+) Mbps/)?.[1]);
    expect(mbps).toBeGreaterThan(1);
    expect(mbps).toBeLessThan(600);
    expect(await page.locator("#psgr-speed-short").textContent()).toBe(
      "A check this short can't show the full speed. The plane's Wi-Fi is probably faster."
    );
    expect(await saved.textContent()).toBe(SAVED);
    expect(asked.filter((a) => a.includes("/static/speed/ping"))).toHaveLength(5);
    expect(asked.filter((a) => a.includes("/static/speed/down"))).toHaveLength(1);
    expect(asked.filter((a) => a === "POST /static/speed/sample")).toHaveLength(1);

    const rows = db
      .query("SELECT tail_number, our_answer, device, down_bytes FROM speed_samples")
      .all() as { tail_number: string; our_answer: string; device: string; down_bytes: number }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tail_number: "N37530", our_answer: "yes", device: "computer" });
    expect(rows[0].down_bytes).toBeGreaterThan(64 * 1024);
    await context.close();
  }, 45_000);

  const PORTAL = new URL(PROBE_CONNECT_ORIGINS[0]).hostname;
  /** On a United plane the page-load check reaches the onboard portal; at
   * home it can't. */
  const portal = (context: BrowserContext, reached: boolean) =>
    context.route(
      (url) => url.hostname === PORTAL,
      (route) => (reached ? route.fulfill({ status: 200, body: "" }) : route.abort())
    );

  async function onboardPage(
    reached = true,
    mbps = 40
  ): Promise<{ context: BrowserContext; page: Page }> {
    const context = await browser.newContext({ serviceWorkers: "block" });
    context.setDefaultTimeout(15_000);
    await context.route(
      (url) => url.hostname !== "127.0.0.1",
      (route) => route.abort()
    );
    await portal(context, reached);
    const page = await context.newPage();
    // A plane's link, as above.
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 30,
      downloadThroughput: (mbps * 1e6) / 8,
      uploadThroughput: (10 * 1e6) / 8,
    });
    return { context, page };
  }
  const at = (path: string) => `http://127.0.0.1:${server.port}${path}`;
  const state = async (page: Page) =>
    page.evaluate(
      (key) => JSON.parse(localStorage.getItem(key) ?? "null"),
      STATE_KEY
    ) as Promise<OnboardState | null>;
  const quiet = async (page: Page) =>
    page.evaluate(
      (key) => JSON.parse(localStorage.getItem(key) ?? "null"),
      QUIET_KEY
    ) as Promise<QuietState | null>;

  test("past the home page: a sent flight turns later pages to its speed check, and a saved check ends the offer for it", async () => {
    const { context, page } = await onboardPage();
    await page.goto(at("/fleet"), { waitUntil: "load" });
    const banner = page.locator("#psgr-banner");
    await banner.waitFor({ state: "visible" });
    await page.locator("#psgr-form input[name=flight_number]").fill("UA2030");
    await page.locator("#psgr-form button[type=submit]").click();
    await page.locator("#psgr-answer").waitFor({ state: "visible" });
    expect((await state(page))?.flight).toBe("UA2030");

    await page.goto(at("/check-flight"), { waitUntil: "load" });
    await banner.waitFor({ state: "visible" });
    expect(await page.locator("#psgr-title").textContent()).toBe(
      "How fast is the Wi-Fi on UA2030?"
    );
    expect(await page.locator("#psgr-ask").isVisible()).toBe(false);
    expect(await page.locator("#psgr-on").isVisible()).toBe(true);
    // Nothing ran on its own on either page.
    expect(asked.filter((a) => a === "POST /static/speed/sample")).toHaveLength(1);

    await page.locator("#psgr-speed-run").click();
    await page.locator("#psgr-speed-saved").waitFor({ state: "visible" });
    expect(await page.locator("#psgr-speed-saved").textContent()).toBe(SAVED);
    expect((await state(page))?.tested).toBe(true);

    await page.goto(at("/fleet"), { waitUntil: "load" });
    await page.waitForTimeout(300);
    expect(await banner.isVisible()).toBe(false);

    // Another flight, sent after "Change flight", is offered afresh.
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
      STATE_KEY,
      JSON.stringify({ ...(await state(page)), tested: false }),
    ] as const);
    await page.goto(at("/fleet"), { waitUntil: "load" });
    await banner.waitFor({ state: "visible" });
    await page.locator("#psgr-change").click();
    expect(await page.locator("#psgr-title").textContent()).toBe(
      "How fast is the Wi-Fi on your flight?"
    );
    await page.locator("#psgr-form input[name=flight_number]").fill("UA1");
    await page.locator("#psgr-form button[type=submit]").click();
    await page
      .locator("#psgr-wait, #psgr-thanks, #psgr-answer")
      .filter({ visible: true })
      .first()
      .waitFor();
    expect(await state(page)).toMatchObject({ flight: "UA1", tested: false, closed: false });
    await context.close();
  }, 60_000);

  test("a number typed but not sent goes with the check, which names its plane, sends no report, and leaves the report asked for", async () => {
    const { context, page } = await onboardPage();
    const reports: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("/api/passenger-probe")) reports.push(r.postData() ?? "");
    });
    await page.goto(at("/fleet"), { waitUntil: "load" });
    await page.locator("#psgr-banner").waitFor({ state: "visible" });
    // What the box says before a tap, the count with it, and no word on a result.
    expect(await page.locator("#psgr-speed-progress").isVisible()).toBe(true);
    expect(await page.locator("#psgr-ask-why").textContent()).toContain("count toward");
    expect(await page.locator("#psgr-speed-short").isVisible()).toBe(false);
    await page.locator("#psgr-form input[name=flight_number]").fill("ua 2030");
    const kept = db.query("SELECT COUNT(*) AS n FROM speed_samples").get() as { n: number };

    await page.locator("#psgr-speed-run").scrollIntoViewIfNeeded();
    const runAt = (await page.locator("#psgr-speed-run").boundingBox())?.y;
    await page.locator("#psgr-speed-run").click();
    const saved = page.locator("#psgr-speed-saved");
    await saved.waitFor({ state: "visible" });
    expect(await saved.textContent()).toBe(SAVED);
    expect(reports.filter((r) => r.includes("manual_report"))).toEqual([]);
    const rows = db
      .query("SELECT tail_number, our_answer FROM speed_samples ORDER BY id DESC LIMIT 1")
      .all() as { tail_number: string; our_answer: string }[];
    expect(rows[0]).toMatchObject({ tail_number: "N37530", our_answer: "yes" });
    expect((db.query("SELECT COUNT(*) AS n FROM speed_samples").get() as { n: number }).n).toBe(
      kept.n + 1
    );
    // No count toward a figure stands beside a result that can't count.
    expect(await page.locator("#psgr-speed-progress").isVisible()).toBe(false);
    expect(await page.locator("#psgr-ask-why").textContent()).not.toContain("count toward");
    expect((await page.locator("#psgr-speed-run").boundingBox())?.y).toBe(runAt);
    // Kept as checked, not sent: a later page still asks for the flight's
    // report, with the number already in the box, and sends nothing itself.
    expect(await state(page)).toMatchObject({
      flight: null,
      tested: false,
      checked: "UA2030",
      closed: false,
    });
    await page.goto(at("/check-flight"), { waitUntil: "load" });
    await page.locator("#psgr-banner").waitFor({ state: "visible" });
    expect(await page.locator("#psgr-ask").isVisible()).toBe(true);
    const field = page.locator("#psgr-form input[name=flight_number]");
    expect(await field.inputValue()).toBe("UA2030");
    await page.waitForTimeout(300);
    expect(reports.filter((r) => r.includes("manual_report"))).toEqual([]);

    // Sent now: the report goes, and the flight is both sent and tested, so
    // the next page offers nothing more for it.
    await page.locator("#psgr-form button[type=submit]").click();
    await page
      .locator("#psgr-wait, #psgr-thanks, #psgr-answer")
      .filter({ visible: true })
      .first()
      .waitFor();
    expect(reports.filter((r) => r.includes('"claimed_flight":"UA2030"'))).toHaveLength(1);
    expect(await state(page)).toMatchObject({ flight: "UA2030", tested: true, checked: null });
    await page.goto(at("/fleet"), { waitUntil: "load" });
    await page.waitForTimeout(300);
    expect(await page.locator("#psgr-banner").isVisible()).toBe(false);
    await context.close();
  }, 60_000);

  test("a slow link's result, which the check had time to read, isn't called too low", async () => {
    const { context, page } = await onboardPage(true, 4);
    await page.goto(at("/fleet"), { waitUntil: "load" });
    await page.locator("#psgr-banner").waitFor({ state: "visible" });
    await page.locator("#psgr-speed-run").click();
    await page.locator("#psgr-speed-saved").waitFor({ state: "visible", timeout: 25_000 });
    expect(await page.locator("#psgr-speed-result").textContent()).toMatch(/^Download [\d.]+ Mbps/);
    expect(await page.locator("#psgr-speed-short").isVisible()).toBe(false);
    await context.close();
  }, 60_000);

  test("on a phone the button fills the box's width and sits on the first screen; the full note waits behind a tap", async () => {
    const context = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 360, height: 740 },
      isMobile: true,
      hasTouch: true,
    });
    context.setDefaultTimeout(15_000);
    await context.route(
      (url) => url.hostname !== "127.0.0.1" && url.hostname !== PORTAL,
      (route) => route.abort()
    );
    await portal(context, true);
    const page = await context.newPage();
    await page.goto(at("/"), { waitUntil: "load" });
    await page.locator("#psgr-banner").waitFor({ state: "visible" });
    const run = await page.locator("#psgr-speed-run").boundingBox();
    const form = await page.locator("#psgr-form").boundingBox();
    expect(run).not.toBeNull();
    expect(form).not.toBeNull();
    if (!run || !form) throw new Error("not drawn");
    expect(run.y + run.height).toBeLessThanOrEqual(740);
    expect(run.height).toBeGreaterThanOrEqual(44);
    expect(Math.abs(run.width - form.width)).toBeLessThan(2);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
    ).toBe(true);
    const checks = () => asked.filter((a) => a.includes("/static/speed/")).length;
    const ran = checks();
    const note = page.locator("#psgr-speed-privacy p");
    expect(await note.isVisible()).toBe(false);
    await page.locator("#psgr-speed-privacy summary").tap();
    expect(await note.isVisible()).toBe(true);
    // Looking costs nothing: no check ran.
    expect(checks()).toBe(ran);
    await context.close();
  }, 60_000);

  test("a close holds for the day and lapses on the next; a slow lookup keeps the box and its speed check", async () => {
    const { context, page } = await onboardPage();
    await page.goto(at("/fleet"), { waitUntil: "load" });
    const banner = page.locator("#psgr-banner");
    await banner.waitFor({ state: "visible" });
    await page.locator("#psgr-dismiss").click();
    expect(await banner.isVisible()).toBe(false);
    await page.goto(at("/"), { waitUntil: "load" });
    await page.waitForTimeout(300);
    expect(await banner.isVisible()).toBe(false);

    const closed = (await state(page)) as OnboardState;
    expect(closed.closed).toBe(true);
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
      STATE_KEY,
      JSON.stringify({ ...closed, at: (await pageNow(page)) - HOLD_MS - 86_400_000 }),
    ] as const);
    await page.goto(at("/fleet"), { waitUntil: "load" });
    await banner.waitFor({ state: "visible" });

    // The lookup answers late, and with nothing: the box stays, and so does its check.
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    await page.route("**/api/passenger-probe", async (route) => {
      await held;
      await route.fulfill({ status: 202, body: "" });
    });
    await page.locator("#psgr-form input[name=flight_number]").fill("UA2030");
    await page.locator("#psgr-form button[type=submit]").click();
    await page.locator("#psgr-wait").waitFor({ state: "visible" });
    expect(await page.locator("#psgr-speed-run").isEnabled()).toBe(true);
    release();
    await page.locator("#psgr-thanks").waitFor({ state: "visible" });
    await page.waitForTimeout(3000);
    expect(await banner.isVisible()).toBe(true);
    expect(await page.locator("#psgr-wait").isVisible()).toBe(false);
    expect(await page.locator("#psgr-speed-run").isVisible()).toBe(true);
    expect(await page.locator("#psgr-form button[type=submit]").isEnabled()).toBe(true);
    await context.close();
  }, 60_000);

  test("at home: a portal not reached leaves it out of later pages, and reaching it brings it back", async () => {
    const { context, page } = await onboardPage(false);
    const banner = page.locator("#psgr-banner");
    await page.goto(at("/fleet"), { waitUntil: "load" });
    await banner.waitFor({ state: "visible" });
    await page.waitForFunction((key) => localStorage.getItem(key) !== null, QUIET_KEY);
    expect((await quiet(page))?.home).toBe(true);
    // The box on this page stays put; later pages leave it out.
    expect(await banner.isVisible()).toBe(true);
    await page.goto(at("/check-flight"), { waitUntil: "load" });
    await page.waitForTimeout(500);
    expect(await banner.isVisible()).toBe(false);

    // Boarding: the portal answers, and the box comes up on that same page.
    await context.unroute((url) => url.hostname === PORTAL);
    await portal(context, true);
    await page.goto(at("/fleet"), { waitUntil: "load" });
    await banner.waitFor({ state: "visible" });
    expect(await quiet(page)).toBeNull();
    await context.close();
  }, 60_000);

  test("a portal that only answers slowly leaves it out for a day, not four weeks", async () => {
    const { context, page } = await onboardPage();
    await context.unroute((url) => url.hostname === PORTAL);
    // Never answers: the page-load check's four seconds run out.
    await context.route(
      (url) => url.hostname === PORTAL,
      () => new Promise<void>(() => {})
    );
    const banner = page.locator("#psgr-banner");
    await page.goto(at("/fleet"), { waitUntil: "load" });
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
      QUIET_KEY,
      JSON.stringify({
        at: await pageNow(page),
        misses: MISSES_TO_QUIET - 1,
        home: false,
        runs: 0,
      }),
    ] as const);
    await page.goto(at("/check-flight"), { waitUntil: "load" });
    // Leaving /fleet cut its check short: that is no answer at all, not "not reached".
    expect(await quiet(page)).toMatchObject({ misses: MISSES_TO_QUIET - 1, home: false });
    await banner.waitFor({ state: "visible" });
    await page.waitForFunction(
      ([key, n]) => JSON.parse(localStorage.getItem(key) ?? "null")?.misses === n,
      [QUIET_KEY, MISSES_TO_QUIET] as const,
      { timeout: 8_000 }
    );
    expect(await quiet(page)).toMatchObject({ home: false, runs: 1 });
    await page.goto(at("/fleet"), { waitUntil: "load" });
    await page.waitForTimeout(500);
    expect(await banner.isVisible()).toBe(false);

    // A day on, the box is back for the next flight.
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
      QUIET_KEY,
      JSON.stringify({
        ...(await quiet(page)),
        at: (await pageNow(page)) - NO_ANSWER_QUIET_MS[0] - 60_000,
      }),
    ] as const);
    await page.goto(at("/"), { waitUntil: "load" });
    await banner.waitFor({ state: "visible" });
    await context.close();
  }, 60_000);

  test("a page back from the back/forward cache doesn't count its cut-short check as no answer", async () => {
    // The suite's own browser runs as Playwright launches it, with the
    // back/forward cache off; a visitor's has it on.
    const cached = await chromium.launch({
      executablePath: CHROMIUM ?? undefined,
      timeout: 30_000,
      ignoreDefaultArgs: ["--disable-back-forward-cache"],
      args: ["--disable-blink-features=AutomationControlled", `--user-agent=${PERSON}`],
    });
    try {
      const context = await cached.newContext({ serviceWorkers: "block" });
      context.setDefaultTimeout(15_000);
      await context.route(
        (url) => url.hostname !== "127.0.0.1",
        (route) => route.abort()
      );
      // A portal that never answers, as above.
      await context.route(
        (url) => url.hostname === PORTAL,
        () => new Promise<void>(() => {})
      );
      await context.addInitScript(() => {
        addEventListener("pageshow", (e) => {
          (window as unknown as { restored?: boolean }).restored = e.persisted;
        });
      });
      const page = await context.newPage();
      await page.goto(at("/fleet"), { waitUntil: "load" });
      await page.locator("#psgr-banner").waitFor({ state: "visible" });
      // Away well inside the check's four seconds, to a page without one, and back.
      await page.goto(at("/robots.txt"), { waitUntil: "load" });
      await page.goBack({ waitUntil: "commit" });
      await page.waitForFunction(() => document.readyState === "complete");
      // Restored, not loaded again: a build with no back/forward cache (the
      // headless shell) fails here rather than passing on a fresh load.
      expect(
        await page.evaluate(() => (window as unknown as { restored?: boolean }).restored)
      ).toBe(true);
      await page.waitForTimeout(5_000);
      // No answer of any kind reached the banner, and none was kept.
      expect(
        await page.evaluate(
          (key) => (window as unknown as Record<string, unknown>)[key],
          PORTAL_GLOBAL
        )
      ).toBeUndefined();
      expect(await quiet(page)).toBeNull();
      await context.close();
    } finally {
      await closeBrowser(cached);
    }
  }, 60_000);

  test("a close kept from before per-day state stays away at home, and gives way on board", async () => {
    const { context, page } = await onboardPage(false);
    await context.addInitScript((key) => {
      if (!sessionStorage.getItem("seeded")) {
        sessionStorage.setItem("seeded", "1");
        localStorage.setItem(key, "dismissed");
      }
    }, LEGACY_KEY);
    const banner = page.locator("#psgr-banner");
    await page.goto(at("/fleet"), { waitUntil: "load" });
    await page.waitForTimeout(500);
    expect(await banner.isVisible()).toBe(false);
    expect((await quiet(page))?.home).toBe(true);

    await context.unroute((url) => url.hostname === PORTAL);
    await portal(context, true);
    await page.goto(at("/"), { waitUntil: "load" });
    await banner.waitFor({ state: "visible" });
    await context.close();
  }, 60_000);

  test("a browser that can't keep a close is never shown the box", async () => {
    const { context, page } = await onboardPage();
    await context.addInitScript(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException("full", "QuotaExceededError");
      };
    });
    await page.goto(at("/fleet"), { waitUntil: "load" });
    await page.waitForTimeout(500);
    expect(await page.locator("#psgr-banner").isVisible()).toBe(false);
    await context.close();
  }, 60_000);
});
