/**
 * The likely list (planes seen leaving a fit line that no list names) on
 * United's /fleet and /newly-equipped, in Chromium, at full size
 * (tests/fixtures/full-fleet.ts): each page counts the list once, when it
 * comes on a screen, as the server counts it.
 *
 * The site is served on a loopback port by createApp(db).dispatch with the
 * browser's request passed on whole, as tests/fleet-hangar-in-browser.test.ts
 * does; no other host is reachable.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { type Browser, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { LIKELY_ID } from "../src/client/view-count";
import { noteShopExit } from "../src/database/shop-exit";
import { unixNow } from "../src/database/sql/windows";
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
    throw new Error(
      "no Chromium for tests/likely-shop-exit-in-browser.test.ts: install Playwright's browser"
    );
  }
  console.warn(
    "SKIPPED tests/likely-shop-exit-in-browser.test.ts: no Chromium. Run `bun run install-browser`, or set EXTENSION_TEST_CHROMIUM."
  );
}

const PERSON =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const PHONE = { width: 375, height: 548 };
const DESKTOP = { width: 1280, height: 800 };
const NOW = unixNow();

let db: Database;
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let origin = "";

const spy = spyOn(metrics, "increment");
afterAll(() => spy.mockRestore());
const views = (name: string) =>
  spy.mock.calls.filter(([n]) => n === name).map(([, tags]) => tags as Record<string, unknown>);

const settle = (page: Page) => page.waitForTimeout(400);

async function open(viewport: { width: number; height: number }, path: string) {
  const phone = viewport.width < 768;
  const context = await browser.newContext({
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
  return { page, close: () => context.close() };
}

const scrollToLikely = (page: Page) =>
  page.evaluate((id) => document.getElementById(id)?.scrollIntoView(), LIKELY_ID);

/** An unlisted United 737 MAX 9 whose ferry left Melbourne 10 hours ago. */
function seedLikely(d: Database) {
  d.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
       fleet, operated_by, starlink_status, verified_wifi, airline)
     VALUES ('N37731', 'Boeing 737 MAX 9', 'test', 1, 1, 'mainline', 'United Airlines', 'negative', 'Viasat', 'UA')`
  ).run();
  noteShopExit(
    d,
    "N37731",
    "UA",
    [
      {
        flight_number: "UA3875",
        departure_airport: "KMLB",
        arrival_airport: "KIAH",
        departure_time: NOW - 10 * 3600,
      },
    ],
    NOW - 20 * 3600
  );
}

describe.skipIf(!CHROMIUM)("the likely list in a browser", () => {
  beforeAll(async () => {
    db = makeFreshDb();
    seedFullFleet(db);
    seedLikely(db);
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

  afterEach(() => spy.mockClear());

  afterAll(async () => {
    await closeBrowser(browser);
    server?.stop(true);
    db?.close();
  });

  const flow = (name: string, body: () => Promise<void>) => test(name, body, 30_000);

  flow("/fleet counts its likely list once, when it comes on a phone's screen", async () => {
    const t = await open(PHONE, "/fleet");
    try {
      await settle(t.page);
      const parts = () => views(COUNTERS.FLEET_PAGE_VIEW).map((v) => v.part);
      expect(parts()).toEqual(["fleet"]);
      // Folded on a phone, its heading still says what it holds.
      const fold = await t.page.evaluate((id) => {
        const d = document.getElementById(id) as HTMLDetailsElement | null;
        return d ? { open: d.open, summary: d.querySelector("summary")?.textContent ?? "" } : null;
      }, LIKELY_ID);
      expect(fold?.open).toBe(false);
      expect(fold?.summary).toContain("Likely Starlink, not counted yet");
      expect(fold?.summary).toContain("1 aircraft");
      await scrollToLikely(t.page);
      await settle(t.page);
      await t.page.evaluate(() => window.scrollTo(0, 0));
      await settle(t.page);
      await scrollToLikely(t.page);
      await settle(t.page);
      expect(views(COUNTERS.FLEET_PAGE_VIEW).filter((v) => v.part === "likely")).toEqual([
        { airline: "united", part: "likely", screen: "narrow" },
      ]);
    } finally {
      await t.close();
    }
  });

  flow("/newly-equipped counts its likely list as the log's view, part:likely", async () => {
    const t = await open(DESKTOP, "/newly-equipped");
    try {
      await settle(t.page);
      await scrollToLikely(t.page);
      await settle(t.page);
      expect(views(COUNTERS.NEWLY_EQUIPPED_VIEW)).toEqual([
        { airline: "united", screen: "wide" },
        { airline: "united", part: "likely", screen: "wide" },
      ]);
    } finally {
      await t.close();
    }
  });
});
