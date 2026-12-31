/**
 * check_trip.step in Chromium: what the paste-a-booking page (/check-trip)
 * sends when a visitor checks a booking, as the server counts it.
 *
 * Each site is served on its own loopback port by createApp(db).dispatch with
 * the browser's request passed on whole, as tests/view-counts-in-browser.test.ts
 * does; no other host is reachable.
 *
 * Pinned: each step goes at most once a page view; a page loaded and left,
 * or checked with an empty box, sends nothing; a paste of another airline's
 * flights alone is read; a row that fails is no answer; nothing pasted (text,
 * flight, date) reaches the server, only the step's word; an automated
 * browser sends nothing. The hub's rows ask /static/trip/check, never
 * /api/check-any-flight, so they move no single flight check's count.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, expect, spyOn } from "bun:test";
import { type Browser, type BrowserContext, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { FAILED, FAILED_OPEN } from "../src/client/recent-checks";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { CHECK_TRIP_STEPS } from "../src/observability/view-words";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { addFleet, addFlight, addPlane, closeBrowser, makeFreshDb } from "./helpers";

const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const isoDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
const SOON = isoDay(now + 2 * DAY);
/** 18:00 UTC on SOON: the same calendar day at every airport used here. */
const SOON_DEP = Date.parse(`${SOON}T18:00:00Z`) / 1000;

/** A person's Chrome: the headless build's own agent names itself, and is a robot to the server. */
const PERSON =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

type SiteKey = "united" | "airline";

let db: Database;
let app: ReturnType<typeof createApp>;
let browser: Browser;
/** The same build with the flag an automated browser carries left on. */
let driven: Browser;
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const origin = {} as Record<SiteKey, string>;
/** The body of every view beacon the servers were sent. */
let beacons: string[] = [];
/** The path of every request the servers were sent. */
let paths: string[] = [];

const spy = spyOn(metrics, "increment");
afterAll(() => spy.mockRestore());
const steps = () =>
  spy.mock.calls
    .filter(([n]) => n === COUNTERS.CHECK_TRIP_STEP)
    .map(([, tags]) => tags as Record<string, unknown>);
const step = (airline: string, action: string) => ({ airline, action });
/** The steps counted, in the funnel's order: `shown` and `read` go as two
 * beacons in one moment and may be counted in either order. */
const ORDER = ["shown", "read", "answered"];
const inOrder = () =>
  steps().sort((a, b) => ORDER.indexOf(String(a.action)) - ORDER.indexOf(String(b.action)));
const inOrderBodies = () =>
  [...beacons].sort((a, b) => ORDER.indexOf(a.split(" ")[1]) - ORDER.indexOf(b.split(" ")[1]));

function serve(site: SiteKey): void {
  const host = SITES[site].canonicalHost;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const headers = new Headers(req.headers);
      headers.set("host", host);
      paths.push(url.pathname);
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.bytes();
      if (url.pathname === "/static/seen/tap" && body) {
        beacons.push(new TextDecoder().decode(body));
      }
      return app.dispatch(
        new Request(`http://x${url.pathname}${url.search}`, { method: req.method, headers, body })
      );
    },
  });
  servers.push(server);
  origin[site] = `http://127.0.0.1:${server.port}`;
}

interface Opened {
  page: Page;
  context: BrowserContext;
  close(): Promise<void>;
}

async function open(
  site: SiteKey,
  opts: { by?: Browser; failHub?: boolean; failFlight?: string } = {}
): Promise<Opened> {
  const context = await (opts.by ?? browser).newContext({
    viewport: { width: 1280, height: 900 },
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  await context.route(
    (url) => url.hostname !== "127.0.0.1",
    (route) => route.abort()
  );
  if (opts.failHub) {
    await context.route("**/static/trip/check?*", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"x"}' })
    );
  }
  if (opts.failFlight) {
    await context.route(`**/static/recent/${opts.failFlight}/**`, (route) =>
      route.fulfill({ status: 500, contentType: "text/plain", body: "x" })
    );
  }
  const page = await context.newPage();
  await page.goto(`${origin[site]}/check-trip`, { waitUntil: "load" });
  return { page, context, close: () => context.close() };
}

/** Paste `text` and press Check; then wait until the rows stop asking. */
async function check(page: Page, text: string): Promise<void> {
  await page.locator("#trip-text").fill(text);
  await page.locator('#trip-check [type="submit"]').click();
  await page.waitForFunction(() => {
    const out = document.getElementById("trip-result");
    return !!out && !out.classList.contains("hidden") && !out.hasAttribute("aria-busy");
  });
}

/** Long enough for a beacon sent on this machine to arrive. */
const settle = (page: Page) => page.waitForTimeout(400);

/** A United booking's one flight, on file in the test database. */
const UA_TRIP = `UA1932 on ${SOON} DEN → ORD`;

browserDescribe(import.meta.path, NO_CHROMIUM, "the paste-a-booking page's steps", () => {
  beforeAll(async () => {
    db = makeFreshDb();
    addPlane(db, "N37529", "Starlink", { aircraft: "Boeing 737 MAX 9" });
    addFleet(db, "N37529", "confirmed", {
      aircraftType: "Boeing 737 MAX 9",
      verifiedWifi: "Starlink",
      verifiedAt: now - DAY,
    });
    addFlight(db, "N37529", "UA1932", "DEN", SOON_DEP, { arrivalAirport: "ORD" });
    app = createApp(db);
    for (const site of ["united", "airline"] as const) serve(site);
    const launch = (args: string[]) =>
      chromium.launch({ executablePath: CHROMIUM ?? undefined, timeout: 30_000, args });
    const asPerson = `--user-agent=${PERSON}`;
    browser = await launch(["--disable-blink-features=AutomationControlled", asPerson]);
    driven = await launch([asPerson]);
  }, 60_000);

  afterEach(() => {
    spy.mockClear();
    beacons = [];
    paths = [];
  });

  afterAll(async () => {
    await closeBrowser(browser);
    await closeBrowser(driven);
    for (const s of servers) s.stop(true);
    db?.close();
  }, 40_000);

  const flow = (name: string, body: () => Promise<void>) => test(name, body, 30_000);

  flow("a page loaded and left, or checked with an empty box, sends nothing", async () => {
    const t = await open("united");
    try {
      await settle(t.page);
      await t.page.locator("#trip-text").fill("   ");
      await t.page.locator('#trip-check [type="submit"]').click();
      await settle(t.page);
      expect(steps()).toEqual([]);
      expect(beacons).toEqual([]);
    } finally {
      await t.close();
    }
  });

  flow(
    "a read and answered booking sends each step once, however often it is checked",
    async () => {
      const t = await open("united");
      try {
        await check(t.page, UA_TRIP);
        await settle(t.page);
        expect(await t.page.locator("#trip-result [data-trip-row]").count()).toBe(1);
        expect(inOrder()).toEqual([
          step("united", "shown"),
          step("united", "read"),
          step("united", "answered"),
        ]);
        await check(t.page, UA_TRIP);
        await check(t.page, "nothing to read here");
        await settle(t.page);
        expect(steps()).toHaveLength(3);
        // Only the step's word went: no text, flight or date.
        expect(inOrderBodies()).toEqual(["trip shown", "trip read", "trip answered"]);
      } finally {
        await t.close();
      }
    }
  );

  flow(
    "text with no flight is shown and no more; a flight with no date is read, not answered",
    async () => {
      const t = await open("united");
      try {
        await check(t.page, "Thanks for booking. See you soon.");
        await settle(t.page);
        expect(steps()).toEqual([step("united", "shown")]);
        await check(t.page, "UA1932");
        await settle(t.page);
        expect(inOrder()).toEqual([step("united", "shown"), step("united", "read")]);
      } finally {
        await t.close();
      }
    }
  );

  flow("another airline's flights alone, named and left out, are read", async () => {
    const t = await open("united");
    try {
      await check(t.page, `AS1100 on ${SOON} SEA → SFO`);
      await settle(t.page);
      expect(await t.page.locator("#trip-result [data-trip-row]").count()).toBe(0);
      expect(await t.page.locator("#trip-result").textContent()).toContain("AS1100");
      expect(inOrder()).toEqual([step("united", "shown"), step("united", "read")]);
      expect(inOrderBodies()).toEqual(["trip shown", "trip read"]);
    } finally {
      await t.close();
    }
  });

  flow(
    "an airline site: a failed row among good ones says so, and the good one answers",
    async () => {
      const t = await open("united", { failFlight: "UA1933" });
      try {
        await check(t.page, `${UA_TRIP}\nUA1933 on ${SOON} ORD → DEN`);
        await settle(t.page);
        const rows = t.page.locator("#trip-result [data-trip-row]");
        expect(await rows.count()).toBe(2);
        const failed = (await rows.nth(1).textContent()) ?? "";
        expect(failed).toContain("UA1933");
        expect(failed).toContain(FAILED_OPEN);
        // The failed row still links the flight's own page, which has the answer.
        expect(await rows.nth(1).locator("a").getAttribute("href")).toContain("/UA1933/");
        const good = (await rows.nth(0).textContent()) ?? "";
        expect(good).not.toContain(FAILED);
        expect(good).not.toContain("Checking…");
        expect(inOrder()).toEqual([
          step("united", "shown"),
          step("united", "read"),
          step("united", "answered"),
        ]);
      } finally {
        await t.close();
      }
    }
  );

  flow("an airline site: a booking whose only row fails is not answered", async () => {
    const t = await open("united", { failFlight: "UA1932" });
    try {
      await check(t.page, UA_TRIP);
      await settle(t.page);
      const row = t.page.locator("#trip-result [data-trip-row]");
      expect(await row.count()).toBe(1);
      expect(await row.textContent()).toContain(FAILED_OPEN);
      expect(inOrder()).toEqual([step("united", "shown"), step("united", "read")]);
    } finally {
      await t.close();
    }
  });

  flow("a new page view counts again", async () => {
    const t = await open("united");
    try {
      await check(t.page, "UA1932");
      await t.page.reload({ waitUntil: "load" });
      await check(t.page, "UA1932");
      await settle(t.page);
      expect(inOrder()).toEqual([
        step("united", "shown"),
        step("united", "shown"),
        step("united", "read"),
        step("united", "read"),
      ]);
    } finally {
      await t.close();
    }
  });

  flow("the hub counts as all; a row whose lookup failed is no answer", async () => {
    const t = await open("airline", { failHub: true });
    try {
      await check(t.page, UA_TRIP);
      await settle(t.page);
      expect(await t.page.locator("#trip-result [data-trip-row]").count()).toBe(1);
      expect(inOrder()).toEqual([step("all", "shown"), step("all", "read")]);
    } finally {
      await t.close();
    }
  });

  flow("the hub's answered row is counted", async () => {
    const t = await open("airline");
    try {
      await check(t.page, UA_TRIP);
      await settle(t.page);
      expect(inOrder()).toEqual([
        step("all", "shown"),
        step("all", "read"),
        step("all", "answered"),
      ]);
      for (const body of beacons) {
        expect(CHECK_TRIP_STEPS.map((s) => `trip ${s}`)).toContain(body);
      }
      // The row asked its own address: the flight box's counts never saw it.
      expect(paths).toContain("/static/trip/check");
      expect(paths).not.toContain("/api/check-any-flight");
      const lookups = spy.mock.calls.filter(([n]) => n === COUNTERS.FLIGHT_LOOKUP_RESULT);
      expect(lookups).toEqual([]);
    } finally {
      await t.close();
    }
  });

  flow("an automated browser sends nothing", async () => {
    const t = await open("united", { by: driven });
    try {
      await check(t.page, UA_TRIP);
      await settle(t.page);
      expect(steps()).toEqual([]);
      expect(beacons).toEqual([]);
    } finally {
      await t.close();
    }
  });
});
