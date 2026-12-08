/**
 * The newly-equipped log's view count in Chromium, as the server counts it:
 * once per fresh arrival, with the screen width, and no second view on a
 * reload. Served on a loopback port by createApp(db).dispatch, as
 * tests/fleet-hangar-in-browser.test.ts does; no other host is reachable.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { type Browser, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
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
      "no Chromium for tests/newly-equipped-in-browser.test.ts: install Playwright's browser"
    );
  }
  console.warn(
    "SKIPPED tests/newly-equipped-in-browser.test.ts: no Chromium. Run `bun run install-browser`, or set EXTENSION_TEST_CHROMIUM."
  );
}

/** A person's browser: the headless build's own agent names itself, and is a robot to the server. */
const PERSON =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

let db: Database;
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let origin = "";

const spy = spyOn(metrics, "increment");
afterAll(() => spy.mockRestore());
const logViews = () =>
  spy.mock.calls
    .filter(([n]) => n === COUNTERS.NEWLY_EQUIPPED_VIEW)
    .map(([, tags]) => tags as Record<string, unknown>);

async function open(viewport: { width: number; height: number }) {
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
  await page.goto(`${origin}/newly-equipped`, { waitUntil: "load" });
  return { page, close: () => context.close() };
}

describe.skipIf(!CHROMIUM)("the newly-equipped log in a browser", () => {
  const flow = (name: string, body: () => Promise<void>) => test(name, body, 30_000);

  beforeAll(async () => {
    db = makeFreshDb();
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet,
         verified_wifi, verified_at, airline)
       VALUES ('Boeing 737 MAX 9', 'StrLnk', '100', date('now', '-1 day'), 'N37620', 'United Airlines',
         'mainline', 'Starlink', 1, 'UA')`
    ).run();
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

  flow("a phone's arrival is one narrow view", async () => {
    const t = await open({ width: 375, height: 548 });
    try {
      await t.page.waitForTimeout(400);
      expect(logViews()).toEqual([{ airline: "united", screen: "narrow" }]);
    } finally {
      await t.close();
    }
  });

  flow("a desktop is counted as wide, and a reload is no second view", async () => {
    const t = await open({ width: 1280, height: 800 });
    try {
      await t.page.waitForTimeout(400);
      expect(logViews()).toEqual([{ airline: "united", screen: "wide" }]);
      spy.mockClear();
      await t.page.reload({ waitUntil: "load" });
      await t.page.waitForTimeout(400);
      expect(logViews()).toEqual([]);
    } finally {
      await t.close();
    }
  });
});
