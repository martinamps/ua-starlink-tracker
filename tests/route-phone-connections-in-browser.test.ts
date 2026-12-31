/**
 * A route page with no likely Starlink nonstop, measured in Chromium.
 *
 * On a 390 px phone the way to the pair's connections sits in the first
 * screen, under the answer, and one tap opens the planner on the same pair.
 * From 640 px up the block is not drawn, so the page lays out as before.
 *
 * Seeded on a fresh database; every request is answered by
 * createApp(db).dispatch, and no address is opened.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, setSystemTime } from "bun:test";
import { type Browser, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import { DAY_SEC } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { addFleet, closeBrowser, makeFreshDb } from "./helpers";

const UA = SITES.united.canonicalHost;
const PHONE = { width: 390, height: 844 };
const NOW_MS = Date.now();
const now = Math.floor(NOW_MS / 1000);
const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
const ROUTE = "/route-planner/SFO/EWR";

let browser: Browser;
let db: Database;
let app: ReturnType<typeof createApp>;

async function open(
  path: string,
  viewport: { width: number; height: number },
  use: (page: Page) => Promise<void>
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
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.host !== UA) return route.abort();
      const res = await app.dispatch(
        new Request(`http://x${url.pathname}${url.search}`, {
          headers: { Host: UA, "x-forwarded-for": "127.0.0.1" },
        })
      );
      return route
        .fulfill({
          status: res.status,
          headers: Object.fromEntries(res.headers),
          body: Buffer.from(await res.arrayBuffer()),
        })
        .catch(() => {});
    });
    const page = await context.newPage();
    await page.goto(`http://${UA}${path}`, { waitUntil: "load" });
    await use(page);
  } finally {
    await context.close();
  }
}

const box = (page: Page, sel: string) =>
  page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { top: r.top + window.scrollY, bottom: r.bottom + window.scrollY, height: r.height };
  }, sel);

browserDescribe(import.meta.path, NO_CHROMIUM, "connections from a route page on a phone", () => {
  beforeAll(async () => {
    setSystemTime(new Date(NOW_MS));
    setAssignmentFetcher(async () => []);
    db = makeFreshDb();
    // Two SFO-EWR nonstops, each flown ten days on a plane without Starlink.
    addFleet(db, "N222UA", "negative", {
      aircraftType: "Boeing 777-222",
      verifiedWifi: "Panasonic",
    });
    addFleet(db, "N333UA", "negative", {
      aircraftType: "Boeing 777-222",
      verifiedWifi: "Panasonic",
    });
    for (const [fn, tail, hour] of [
      ["UA1642", "N222UA", 16],
      ["UA649", "N333UA", 23],
    ] as const) {
      for (let d = -10; d <= -1; d++) {
        const dep = dayStart + d * DAY_SEC + hour * 3600;
        db.query(
          `INSERT INTO flight_assignment_log
             (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
              starlink, departure_time, arrival_time, first_seen, last_seen)
           VALUES ('UA', ?, ?, 'SFO', 'EWR', ?, NULL, ?, ?, ?, ?)`
        ).run(
          fn,
          departureLocalDate("SFO", dep),
          tail,
          dep,
          dep + 5 * 3600,
          dep - DAY_SEC,
          dep - 3600
        );
      }
      db.query(
        `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
         VALUES (?, 'SFO', 'EWR', 19800, ?, ?, 10)`
      ).run(fn, now - 90 * DAY_SEC, now - 3600);
    }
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
    setSystemTime();
  }, 40_000);

  test("at 390 px the connections link is in the first screen, before the board", async () => {
    await open(ROUTE, PHONE, async (page) => {
      const link = await box(page, "#phone-connections a");
      const board = await box(page, "#all-flights");
      expect(link).not.toBeNull();
      expect(link?.height).toBeGreaterThanOrEqual(44);
      expect(link?.bottom).toBeLessThanOrEqual(PHONE.height);
      expect(link?.top).toBeLessThan(board?.top ?? 0);
    });
  }, 30_000);

  test("one tap opens the planner on the same pair", async () => {
    await open(ROUTE, PHONE, async (page) => {
      await Promise.all([page.waitForURL(/\/route-planner\?/), page.tap("#phone-connections a")]);
      const url = new URL(page.url());
      expect(url.pathname).toBe("/route-planner");
      expect(url.searchParams.get("origin")).toBe("SFO");
      expect(url.searchParams.get("destination")).toBe("EWR");
    });
  }, 30_000);

  test("from 640 px up the block is not drawn", async () => {
    for (const viewport of [
      { width: 640, height: 900 },
      { width: 1280, height: 900 },
    ]) {
      await open(ROUTE, viewport, async (page) => {
        const block = await box(page, "#phone-connections");
        expect(block).not.toBeNull();
        expect(block?.height).toBe(0);
        const display = await page.evaluate(
          () => getComputedStyle(document.querySelector("#phone-connections") as Element).display
        );
        expect(display).toBe("none");
      });
    }
  }, 30_000);
});
