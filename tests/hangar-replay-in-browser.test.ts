/**
 * The hangar's replay on United's fleet list, in Chromium, on a phone: Play,
 * the slider, the end on today's count, Done, reduced motion's month steps,
 * and the two counts the page sends, as the server counts them.
 *
 * Served on a loopback port by createApp(db).dispatch, as
 * tests/fleet-hangar-in-browser.test.ts does; no other host is reachable.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { type Browser, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { HANGAR_ID } from "../src/client/view-count";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { seedFullFleet } from "./fixtures/full-fleet";
import { closeBrowser, makeFreshDb } from "./helpers";

function chromiumPath(): string | null {
  const named = process.env.EXTENSION_TEST_CHROMIUM;
  if (named) return named;
  try {
    const own = chromium.executablePath();
    return existsSync(own) ? own : null;
  } catch {
    return null;
  }
}

const CHROMIUM = chromiumPath();
if (!CHROMIUM) {
  if (process.env.CI) {
    throw new Error("no Chromium for tests/hangar-replay-in-browser.test.ts");
  }
  console.warn("SKIPPED tests/hangar-replay-in-browser.test.ts: no Chromium.");
}

const PERSON =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const PHONE = { width: 375, height: 548 };
const DAY_MS = 86_400_000;

let db: Database;
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let origin = "";

const spy = spyOn(metrics, "increment");
afterAll(() => spy.mockRestore());
const plays = () =>
  spy.mock.calls
    .filter(([n]) => n === COUNTERS.HANGAR_REPLAY)
    .map(([, tags]) => (tags as Record<string, unknown>).action);

async function open(reducedMotion: "reduce" | "no-preference" = "no-preference") {
  const context = await browser.newContext({
    viewport: PHONE,
    hasTouch: true,
    isMobile: true,
    serviceWorkers: "block",
    reducedMotion,
  });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  await context.route(
    (url) => url.hostname !== "127.0.0.1",
    (route) => route.abort()
  );
  const page = await context.newPage();
  await page.goto(`${origin}/fleet`, { waitUntil: "load" });
  await page.evaluate((id) => document.getElementById(id)?.scrollIntoView(), HANGAR_ID);
  return { page, close: () => context.close() };
}

const state = (page: Page) =>
  page.evaluate((id) => {
    const q = (s: string) => document.querySelector<HTMLElement>(s);
    const hangar = document.getElementById(id);
    const grid = hangar?.querySelector(".fam-container");
    return {
      shown: !q(".js-replay")?.hidden,
      replaying: !!grid?.classList.contains("replaying"),
      lit: grid?.querySelectorAll(".replay-lit").length ?? -1,
      starlinkSquares:
        grid?.querySelectorAll(".fam-grid > a.wifi-starlink, .fam-grid > a.wifi-starlink-listed")
          .length ?? -1,
      count: q(".js-replay-count")?.textContent ?? "",
      date: q(".js-replay-date")?.textContent ?? "",
      label: q(".js-replay-label")?.textContent ?? "",
      done: !q(".js-replay-done")?.hidden,
      scrub: Number((q(".js-replay-scrub") as HTMLInputElement | null)?.value),
      max: Number((q(".js-replay-scrub") as HTMLInputElement | null)?.max),
      blockFigure: q(".js-fam-replay")?.textContent ?? "",
      blockFigureShown: q(".js-fam-replay")
        ? getComputedStyle(q(".js-fam-replay") as Element).display !== "none"
        : false,
    };
  }, HANGAR_ID);

describe.skipIf(!CHROMIUM)("the hangar's replay in a browser", () => {
  beforeAll(async () => {
    db = makeFreshDb();
    seedFullFleet(db);
    // Spread the listing days over the 400 days to today, tail by tail.
    const tails = db
      .query("SELECT TailNumber AS t FROM starlink_planes WHERE airline = 'UA' ORDER BY t")
      .all() as Array<{ t: string }>;
    const set = db.query("UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = ?");
    tails.forEach(({ t }, i) => {
      const back = Math.floor(((tails.length - i) * 400) / tails.length);
      set.run(new Date(Date.now() - back * DAY_MS).toISOString().slice(0, 10), t);
    });
    const app = createApp(db);
    const host = SITES.united.canonicalHost;
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.set("host", host);
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.bytes();
        return app.dispatch(
          new Request(`http://x${url.pathname}${url.search}`, { method: req.method, headers, body })
        );
      },
    });
    origin = `http://127.0.0.1:${server.port}`;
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
  });
  afterEach(() => spy.mockClear());

  const flow = (name: string, body: () => Promise<void>) => test(name, body, 30_000);

  flow("shown by the script, at today's count, and the squares as they are", async () => {
    const t = await open();
    try {
      const s = await state(t.page);
      expect(s.shown).toBe(true);
      expect(s.replaying).toBe(false);
      expect(s.date).toBe("Today");
      expect(s.count).toBe(s.starlinkSquares.toLocaleString("en-US"));
      expect(s.scrub).toBe(s.max);
      expect(s.blockFigureShown).toBe(false);
    } finally {
      await t.close();
    }
  });

  flow("Play starts from no plane lit and is counted once", async () => {
    const t = await open();
    try {
      await t.page.click(".js-replay-play");
      await t.page.waitForTimeout(150);
      const s = await state(t.page);
      expect(s.replaying).toBe(true);
      expect(s.label).toBe("Pause");
      expect(s.lit).toBeLessThan(s.starlinkSquares / 4);
      expect(s.blockFigureShown).toBe(true);
      expect(s.blockFigure).toMatch(/^\d+\/\d+$/);
      // Paused, then played on: the same replay, not a second start.
      await t.page.click(".js-replay-play");
      expect((await state(t.page)).label).toBe("Play");
      await t.page.click(".js-replay-play");
      await t.page.waitForTimeout(400);
      expect(plays()).toEqual(["started"]);
    } finally {
      await t.close();
    }
  });

  flow("the slider jumps to a day; played on, it ends on today's count", async () => {
    const t = await open();
    try {
      const scrub = t.page.locator(".js-replay-scrub");
      const max = Number(await scrub.getAttribute("max"));
      await scrub.fill(String(Math.floor(max / 2)));
      const mid = await state(t.page);
      expect(mid.replaying).toBe(true);
      expect(mid.lit).toBeGreaterThan(0);
      expect(mid.lit).toBeLessThan(mid.starlinkSquares);
      expect(mid.date).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{4}$/);
      expect(mid.count).toBe(mid.lit.toLocaleString("en-US"));
      // A scrub is not a play: nothing was counted.
      await t.page.waitForTimeout(200);
      expect(plays()).toEqual([]);

      await scrub.fill(String(max - 10));
      await t.page.click(".js-replay-play");
      await t.page.waitForFunction(
        () => document.querySelector(".js-replay-label")?.textContent === "Replay",
        undefined,
        { timeout: 5_000 }
      );
      const end = await state(t.page);
      expect(end.date).toBe("Today");
      expect(end.lit).toBe(end.starlinkSquares);
      expect(end.count).toBe(end.starlinkSquares.toLocaleString("en-US"));
      await t.page.waitForTimeout(400);
      expect(plays()).toEqual(["finished"]);

      await t.page.click(".js-replay-done");
      const after = await state(t.page);
      expect(after.replaying).toBe(false);
      expect(after.lit).toBe(0);
      expect(after.done).toBe(false);
      expect(after.label).toBe("Play");
    } finally {
      await t.close();
    }
  });

  flow("with reduced motion, Play steps a month at a time", async () => {
    const t = await open("reduce");
    try {
      await t.page.click(".js-replay-play");
      await t.page.waitForTimeout(2_100);
      const s = await state(t.page);
      expect(s.replaying).toBe(true);
      expect(s.date).toMatch(/^[A-Z][a-z]{2} 1, \d{4}$/);
      const animated = await t.page.evaluate(() => {
        const lit = document.querySelector(".replay-lit");
        return lit ? getComputedStyle(lit).animationName : "none";
      });
      expect(animated).toBe("none");
    } finally {
      await t.close();
    }
  });
});
