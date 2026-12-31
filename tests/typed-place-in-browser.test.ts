/**
 * The search boxes in Chromium, on a phone and a desktop window: what a
 * traveller types that is no flight number reaches its answer from the box
 * they typed it in (typed-place.test.ts has the server's half).
 *
 * No address is opened. Every request the pages make is answered here by
 * createApp(db).dispatch, a request for any other host is refused, and the
 * browser itself resolves no name. Each call has a deadline.
 *
 * A redirect answered from a route handler sends Chromium's next hop past
 * the handler (it fails to resolve, then retries), so a flow that ends in a
 * redirect is checked on the hop the box's page asked for and what we
 * answered, which is what the box decides.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { type Browser, type BrowserContext, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { addFlight, closeBrowser, snapshotInMemory } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;

const SCREENS = {
  phone: { width: 390, height: 844, touch: true },
  desktop: { width: 1280, height: 900, touch: false },
} as const;
type Screen = (typeof SCREENS)[keyof typeof SCREENS];

let browser: Browser;
let db: Database;
let app: ReturnType<typeof createApp>;

type Hop = { from: string; status: number; to: string | null };

async function open(
  screen: Screen,
  host: string,
  path: string,
  javaScriptEnabled = true
): Promise<{
  page: Page;
  context: BrowserContext;
  hops: Hop[];
}> {
  const hops: Hop[] = [];
  const context = await browser.newContext({
    viewport: { width: screen.width, height: screen.height },
    hasTouch: screen.touch,
    isMobile: screen.touch,
    serviceWorkers: "block",
    javaScriptEnabled,
  });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.host !== UA && url.host !== HUB) return route.abort();
    const res = await app.dispatch(
      new Request(`http://x${url.pathname}${url.search}`, { headers: { Host: url.host } })
    );
    // The browser here speaks http; HSTS would upgrade its next request.
    const headers = Object.fromEntries(
      [...res.headers].filter(([name]) => name !== "strict-transport-security")
    );
    if (route.request().isNavigationRequest()) {
      hops.push({
        from: `${url.host}${url.pathname}${url.search}`,
        status: res.status,
        to: headers.location ?? null,
      });
    }
    return route
      .fulfill({ status: res.status, headers, body: Buffer.from(await res.arrayBuffer()) })
      .catch(() => {});
  });
  const page = await context.newPage();
  await page.goto(`http://${host}${path}`, { waitUntil: "load" });
  return { page, context, hops };
}

/** Types into the box as a person does, and sends the form with Enter. */
async function typeAndSend(page: Page, selector: string, text: string): Promise<void> {
  await page.locator(selector).first().click();
  await page.keyboard.press("Control+a");
  await page.keyboard.type(text, { delay: 10 });
  await page.keyboard.press("Enter");
}

/** The redirect the page's navigation got, once it has one. */
async function redirected(hops: Hop[], to: RegExp): Promise<Hop> {
  const end = Date.now() + 5_000;
  while (Date.now() < end) {
    const hop = hops.find((h) => h.status >= 300 && h.status < 400 && h.to && to.test(h.to));
    if (hop) return hop;
    await Bun.sleep(50);
  }
  throw new Error(`no redirect to ${to} in ${JSON.stringify(hops)}`);
}

browserDescribe(import.meta.path, NO_CHROMIUM, "search boxes read what is typed", () => {
  beforeAll(async () => {
    db = snapshotInMemory();
    // A route to an airport only the register places (Cordova), flown by an
    // airline we track: the hub's box learns such airports from these rows.
    const soon = Math.floor(Date.now() / 1000) + 5 * 3600;
    addFlight(db, "N7AS", "AS65", "SEA", soon, { arrivalAirport: "CDV", airline: "AS" });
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

  for (const [name, screen] of Object.entries(SCREENS)) {
    test(`${name}: United's flight box takes a route as people type it`, async () => {
      const { page, context, hops } = await open(screen, UA, "/");
      try {
        await typeAndSend(page, "#home-flight-search-number", "ord to lax");
        const hop = await redirected(hops, /\/route-planner\/ORD\/LAX/);
        expect(hop.from).toMatch(
          new RegExp(`^${UA}/check-flight/ORD-LAX(?:/\\d{4}-\\d\\d-\\d\\d)?$`)
        );
        // The day the box holds (today, at load) rides along.
        expect(new URL(hop.to ?? "").pathname + new URL(hop.to ?? "").search).toMatch(
          /^\/route-planner\/ORD\/LAX(?:\?date=\d{4}-\d\d-\d\d)?$/
        );
      } finally {
        await context.close();
      }
    }, 30_000);

    test(`${name}: the planner splits a route typed in one box, and names an empty one`, async () => {
      const { page, context } = await open(screen, UA, "/route-planner");
      try {
        await typeAndSend(page, "#origin", "ORD");
        await page.waitForFunction(() =>
          /flying to/.test(document.getElementById("destination-hint")?.textContent ?? "")
        );
        expect(await page.locator("#destination").getAttribute("aria-invalid")).toBe("true");
        await typeAndSend(page, "#origin", "ord to lax");
        await page.waitForURL(/origin=ORD&destination=LAX/);
        expect(await page.inputValue("#origin")).toBe("ORD");
        expect(await page.inputValue("#destination")).toBe("LAX");
      } finally {
        await context.close();
      }
    }, 30_000);

    test(`${name}: the hub's flight box sends a route to the comparer and a tail to its plane`, async () => {
      const { page, context, hops } = await open(screen, HUB, "/");
      try {
        await typeAndSend(page, "#hub-check-flight-number", "ORD LAX");
        await page.waitForFunction(
          () => !document.getElementById("hub-compare-result")?.classList.contains("hidden")
        );
        const field = (n: string) => page.inputValue(`#hub-compare-route input[name="${n}"]`);
        expect([await field("origin"), await field("destination")]).toEqual(["ORD", "LAX"]);
        expect(await page.textContent("#hub-check-flight-result")).toContain(
          "comparing airlines on ORD → LAX"
        );

        await typeAndSend(page, "#hub-check-flight-number", "SFO");
        await page.waitForFunction(() =>
          /airport code/.test(document.getElementById("hub-check-flight-result")?.textContent ?? "")
        );

        await typeAndSend(page, "#hub-check-flight-number", "N130SY");
        const hop = await redirected(hops, /\/fleet\/N130SY$/);
        expect(hop.from).toBe(`${HUB}/fleet?q=N130SY`);
        expect(new URL(hop.to ?? "").host).toBe(UA);
      } finally {
        await context.close();
      }
    }, 30_000);

    test(`${name}: the hub's flight box calls only a real airport one, and K/P codes compare`, async () => {
      const { page, context, hops } = await open(screen, HUB, "/");
      const result = () => page.textContent("#hub-check-flight-result");
      try {
        await typeAndSend(page, "#hub-check-flight-number", "KORD KLAX");
        await page.waitForFunction(() =>
          /ORD → LAX/.test(document.getElementById("hub-check-flight-result")?.textContent ?? "")
        );
        const field = (n: string) => page.inputValue(`#hub-compare-route input[name="${n}"]`);
        expect([await field("origin"), await field("destination")]).toEqual(["ORD", "LAX"]);

        // A type, a word and a flight coded N and a digit go to the flight
        // API, which answers; none is an airport, none leaves the page.
        for (const typed of ["MAX", "PATH", "N8 123"]) {
          await typeAndSend(page, "#hub-check-flight-number", typed);
          await page.waitForFunction(() => {
            const out = document.getElementById("hub-check-flight-result");
            return (
              !!out && !out.hasAttribute("aria-busy") && !/Checking/.test(out.textContent ?? "")
            );
          });
          expect(await result(), typed).not.toContain("looks like an airport code");
          expect(await result(), typed).not.toContain("comparing airlines");
        }
        expect(hops.filter((h) => h.from.includes("/fleet"))).toEqual([]);
      } finally {
        await context.close();
      }
    }, 30_000);

    test(`${name}: United's flight box sends a GoJet number to United's, and keeps a flight coded N8 a flight`, async () => {
      const { page, context, hops } = await open(screen, UA, "/");
      try {
        await typeAndSend(page, "#home-flight-search-number", "G7 4174");
        const hop = await redirected(hops, /\/check-flight\/UA4174/);
        expect(hop.from).toMatch(
          new RegExp(`^${UA}/check-flight/G74174(?:/\\d{4}-\\d\\d-\\d\\d)?$`)
        );
      } finally {
        await context.close();
      }
      const again = await open(screen, UA, "/");
      try {
        await typeAndSend(again.page, "#home-flight-search-number", "N8 123");
        await again.page.waitForURL(/\/check-flight\/N8-123/);
        expect(await again.page.textContent("h1")).toContain("Not a United flight");
        await typeAndSend(again.page, "#check-flight-form-number", "path");
        await again.page.waitForURL(/\/check-flight\/PATH/);
        expect(await again.page.textContent("h1")).toContain("isn't a flight number");
        expect(again.hops.filter((h) => h.status >= 300 && h.status < 400)).toEqual([]);
      } finally {
        await again.context.close();
      }
    }, 30_000);

    test(`${name}: with scripts off, United's flight box keeps a flight coded N8 a flight`, async () => {
      const { page, context, hops } = await open(screen, UA, "/", false);
      try {
        await typeAndSend(page, "#home-flight-search-number", "N8 123");
        const hop = await redirected(hops, /\/check-flight\/N8-123$/);
        expect(hop.from).toMatch(new RegExp(`^${UA}/check-flight\\?flight_number=N8\\+123`));
        expect(hops.some((h) => /\/check-flight\/N8123/.test(h.to ?? ""))).toBe(false);
      } finally {
        await context.close();
      }
    }, 30_000);

    test(`${name}: the hub's flight box compares a route to an airport only the register places`, async () => {
      const { page, context } = await open(screen, HUB, "/");
      try {
        await typeAndSend(page, "#hub-check-flight-number", "SEA CDV");
        await page.waitForFunction(
          () => !document.getElementById("hub-compare-result")?.classList.contains("hidden")
        );
        const field = (n: string) => page.inputValue(`#hub-compare-route input[name="${n}"]`);
        expect([await field("origin"), await field("destination")]).toEqual(["SEA", "CDV"]);
        expect(await page.textContent("#hub-check-flight-result")).toContain(
          "comparing airlines on SEA → CDV"
        );
        await page.waitForFunction(
          () => !/Comparing/.test(document.getElementById("hub-compare-result")?.textContent ?? "")
        );
        expect(await page.textContent("#hub-compare-result")).toContain("Alaska");
        // The day in the flight box goes along to the route's list, once.
        const list = page.locator('#hub-compare-result a[href^="/routes/SEA-CDV"]');
        const day = await page.inputValue('#hub-check-flight input[name="date"]');
        expect(day).toMatch(/^\d{4}-\d\d-\d\d$/);
        expect(await list.getAttribute("href")).toBe(`/routes/SEA-CDV?date=${day}`);
      } finally {
        await context.close();
      }
    }, 30_000);

    test(`${name}: the hub's flight box sends GoJet and ship numbers to United's answer`, async () => {
      const { page, context, hops } = await open(screen, HUB, "/");
      try {
        await typeAndSend(page, "#hub-check-flight-number", "G7 4174");
        const flight = await redirected(hops, /\/check-flight\/UA4174\/\d{4}-\d\d-\d\d$/);
        expect(flight.from).toMatch(new RegExp(`^${UA}/check-flight/G74174/\\d{4}-\\d\\d-\\d\\d$`));
      } finally {
        await context.close();
      }
      for (const typed of ["#4041", "ship 4041"]) {
        const again = await open(screen, HUB, "/");
        try {
          await typeAndSend(again.page, "#hub-check-flight-number", typed);
          const plane = await redirected(again.hops, /\/fleet\/N841UA$/);
          expect(plane.from, typed).toBe(`${UA}/check-flight/%234041`);
        } finally {
          await again.context.close();
        }
      }
      const shared = await open(screen, HUB, "/");
      try {
        await typeAndSend(shared.page, "#hub-check-flight-number", "SKW5366");
        await shared.page.waitForFunction(() =>
          /regional airline/.test(
            document.getElementById("hub-check-flight-result")?.textContent ?? ""
          )
        );
        expect(await shared.page.textContent("#hub-check-flight-result")).toContain(
          "Type the number on your booking"
        );
        expect(shared.hops.filter((h) => !h.from.startsWith(`${HUB}/`))).toEqual([]);
      } finally {
        await shared.context.close();
      }
    }, 30_000);

    test(`${name}: an airport typed with a day its page doesn't show says so`, async () => {
      const { page, context, hops } = await open(screen, UA, "/");
      try {
        const later = new Date(Date.now() + 9 * 86_400_000).toISOString().slice(0, 10);
        await page.locator("#home-flight-search-date").fill(later);
        await typeAndSend(page, "#home-flight-search-number", "den");
        await page.waitForURL(new RegExp(`/check-flight/DEN/${later}`));
        expect(await page.textContent("body")).toContain(
          "lists United departures for today and tomorrow"
        );
        expect(await page.getAttribute('a[href$="/routes/DEN"]', "href")).toContain("/routes/DEN");
        expect(hops.filter((h) => h.status >= 300 && h.status < 400)).toEqual([]);
      } finally {
        await context.close();
      }
    }, 30_000);
  }
});
