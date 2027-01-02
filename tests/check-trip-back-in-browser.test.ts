/**
 * /check-trip in Chromium, on a phone and a desktop: a visitor pastes a
 * booking, opens one of its flights and presses Back. The flights are there
 * again, with their answers, under an empty box. What the browser holds for
 * that is each flight's number, date and airports, in the visit's own history
 * entry: nothing else of the text, nothing in storage, a cookie, an address or
 * a request, and nothing for a new visit or another tab.
 *
 * The united and all-airlines sites run on loopback ports; no other host is
 * reachable.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, expect } from "bun:test";
import { type Browser, type BrowserContext, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { addFleet, addFlight, addPlane, closeBrowser, makeFreshDb } from "./helpers";

const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const SOON = new Date((now + 2 * DAY) * 1000).toISOString().slice(0, 10);
/** 18:00 UTC on SOON: the same calendar day at every airport used here. */
const SOON_DEP = Date.parse(`${SOON}T18:00:00Z`) / 1000;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
/** A person's Chrome: the headless build's own agent is a robot to the server. */
const PERSON =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

/** Made up. The first four must never leave the box. */
const SECRETS = ["QX7PLM", "Example", "jordan", "14C"];
const BOOKING = [
  "Confirmation QX7PLM",
  "Jordan Example, jordan@example.com, seat 14C",
  `UA1932 on ${SOON} DEN → ORD`,
  `UA1933 on ${SOON} ORD → DEN`,
].join("\n");

type SiteKey = "united" | "airline";
const SITE_KEYS: SiteKey[] = ["united", "airline"];

let db: Database;
let browser: Browser;
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const origin = {} as Record<SiteKey, string>;
/** Every request the servers were sent: its address, headers and body. */
let sent: string[] = [];
/** The bodies of the view beacons among them. */
let beacons: string[] = [];

async function visit(
  viewport: { width: number; height: number },
  look: (context: BrowserContext, page: Page) => Promise<void>
): Promise<void> {
  const phone = viewport.width < 640;
  const context = await browser.newContext({
    viewport,
    hasTouch: phone,
    isMobile: phone,
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  try {
    await context.route(
      (url) => url.hostname !== "127.0.0.1",
      (route) => route.abort()
    );
    await look(context, await context.newPage());
  } finally {
    await context.close();
  }
}

const openTrip = (page: Page, site: SiteKey) =>
  page.goto(`${origin[site]}/check-trip`, { waitUntil: "load" });
const answered = (page: Page) =>
  page.waitForFunction(() => {
    const out = document.getElementById("trip-result");
    return !!out?.querySelector("[data-trip-row]") && !out.hasAttribute("aria-busy");
  });
async function check(page: Page, text = BOOKING): Promise<void> {
  await page.locator("#trip-text").fill(text);
  await page.locator('#trip-check [type="submit"]').click();
  await answered(page);
}
/** The rows as a reader sees them, one string each. */
const rows = async (page: Page) =>
  (await page.locator("#trip-result [data-trip-row]").allInnerTexts()).map((t) =>
    t.replace(/\s+/g, " ").trim()
  );
const boxText = (page: Page) => page.locator("#trip-text").inputValue();
const isEmpty = async (page: Page) => {
  // Long enough for the page's script to have drawn a trip, had it one.
  await page.waitForTimeout(300);
  expect(await boxText(page)).toBe("");
  expect(await page.locator("#trip-result").innerText()).toBe("");
  expect(await page.evaluate(() => history.state)).toBeNull();
};
/** Everything a page can leave in a browser, as text. */
const heldBy = (page: Page) =>
  page.evaluate(() =>
    JSON.stringify([
      history.state,
      { ...localStorage },
      { ...sessionStorage },
      document.cookie,
      location.href,
      window.name,
    ])
  );

browserDescribe(import.meta.path, NO_CHROMIUM, "Back to a checked booking", () => {
  beforeAll(async () => {
    db = makeFreshDb();
    addPlane(db, "N37529", "Starlink", { aircraft: "Boeing 737 MAX 9" });
    addFleet(db, "N37529", "confirmed", {
      aircraftType: "Boeing 737 MAX 9",
      verifiedWifi: "Starlink",
      verifiedAt: now - DAY,
    });
    addFlight(db, "N37529", "UA1932", "DEN", SOON_DEP, { arrivalAirport: "ORD" });
    // Both on file: opening a flight that isn't sends the server to its vendor.
    addFlight(db, "N37529", "UA1933", "ORD", SOON_DEP + 4 * 3600, { arrivalAirport: "DEN" });
    const app = createApp(db);
    for (const site of SITE_KEYS) {
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (r) => {
          const url = new URL(r.url);
          const headers = new Headers(r.headers);
          headers.set("host", SITES[site].canonicalHost);
          const body = r.method === "GET" || r.method === "HEAD" ? undefined : await r.bytes();
          const said = body ? new TextDecoder().decode(body) : "";
          if (url.pathname === "/static/seen/tap") beacons.push(said);
          sent.push([r.url, JSON.stringify([...headers]), said].join("\n"));
          return app.dispatch(
            new Request(`http://x${url.pathname}${url.search}`, { method: r.method, headers, body })
          );
        },
      });
      servers.push(server);
      origin[site] = `http://127.0.0.1:${server.port}`;
    }
    browser = await chromium.launch({
      executablePath: CHROMIUM ?? undefined,
      timeout: 30_000,
      args: ["--disable-blink-features=AutomationControlled", `--user-agent=${PERSON}`],
    });
  }, 60_000);

  beforeEach(() => {
    sent = [];
    beacons = [];
  });

  afterAll(async () => {
    await closeBrowser(browser);
    for (const s of servers) s.stop(true);
    db?.close();
  }, 40_000);

  for (const viewport of [PHONE, DESKTOP]) {
    const size = viewport.width < 640 ? "a phone" : "a desktop";

    test(`on ${size}, Back from a flight shows the trip and its answers again`, async () => {
      await visit(viewport, async (_context, page) => {
        await openTrip(page, "united");
        await check(page);
        const before = await rows(page);
        expect(before).toHaveLength(2);
        expect(before[0]).toContain("UA1932");
        // Twice: the way back is still there after the first.
        for (const i of [0, 1]) {
          const row = page.locator("#trip-result [data-trip-row] a").nth(i);
          if (viewport === PHONE) await row.tap();
          else await row.click();
          await page.waitForURL(/\/check-flight\//);
          await page.goBack({ waitUntil: "load" });
          await answered(page);
          expect(await rows(page)).toEqual(before);
          expect(await boxText(page)).toBe("");
          expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe("/check-trip");
        }
      });
    }, 30_000);
  }

  test("on the all-airlines site too, from any page the visit went on to", async () => {
    await visit(PHONE, async (_context, page) => {
      await openTrip(page, "airline");
      await check(page);
      const before = await rows(page);
      // Its rows open the airline's own site, another host.
      await page.goto(`${origin.united}/check-flight/UA1932/${SOON}`, { waitUntil: "load" });
      await page.goBack({ waitUntil: "load" });
      await answered(page);
      expect(await rows(page)).toEqual(before);
    });
  }, 30_000);

  test("a reload shows it again; a new check takes its place, and one with no flight clears it", async () => {
    await visit(DESKTOP, async (_context, page) => {
      await openTrip(page, "united");
      await check(page);
      await page.reload({ waitUntil: "load" });
      await answered(page);
      expect(await rows(page)).toHaveLength(2);
      await check(page, `UA1933 on ${SOON} ORD → DEN`);
      await page.reload({ waitUntil: "load" });
      await answered(page);
      const only = await rows(page);
      expect(only).toHaveLength(1);
      expect(only[0]).toContain("UA1933");
      await page.locator("#trip-text").fill("Thanks for booking, Jordan.");
      await page.locator('#trip-check [type="submit"]').click();
      await page.reload({ waitUntil: "load" });
      await isEmpty(page);
    });
  }, 30_000);

  test("a new visit starts empty: in the same tab, in a new one, and in one the page opened", async () => {
    await visit(DESKTOP, async (context, page) => {
      await openTrip(page, "united");
      await check(page);
      const [flight] = await Promise.all([
        context.waitForEvent("page"),
        page
          .locator("#trip-result [data-trip-row] a")
          .first()
          .click({ modifiers: ["Control"] }),
      ]);
      await flight.waitForLoadState();
      await openTrip(flight, "united");
      await isEmpty(flight);
      const other = await context.newPage();
      await openTrip(other, "united");
      await isEmpty(other);
      // By the address the tab is already on, which leaves nothing for a reload
      // to bring back, then by a link from the home page.
      await openTrip(page, "united");
      await isEmpty(page);
      await page.reload({ waitUntil: "load" });
      await isEmpty(page);
      await check(page);
      await page.goto(`${origin.united}/`, { waitUntil: "load" });
      await page.locator("#home-trip-link").click();
      await page.waitForURL(/\/check-trip$/);
      await isEmpty(page);
    });
  }, 30_000);

  test("only numbers, dates and airports are held, and nothing of the rest is sent", async () => {
    for (const site of SITE_KEYS) {
      await visit(DESKTOP, async (_context, page) => {
        await openTrip(page, site);
        const fresh = await heldBy(page);
        await check(page);
        const trip = [
          { flight: "UA1932", dates: [SOON], airports: ["DEN", "ORD"] },
          { flight: "UA1933", dates: [SOON], airports: ["ORD", "DEN"] },
        ];
        // The visit's history entry is all that changed.
        const [state, ...rest] = JSON.parse(await heldBy(page));
        expect(state).toEqual({ trip });
        expect(rest).toEqual(JSON.parse(fresh).slice(1));
        await page.goto(`${origin.united}/check-flight/UA1932/${SOON}`, { waitUntil: "load" });
        const elsewhere = await heldBy(page);
        await page.goBack({ waitUntil: "load" });
        await answered(page);
        const back = await heldBy(page);
        for (const secret of SECRETS) {
          for (const held of [elsewhere, back, ...sent]) {
            expect(held.toLowerCase()).not.toContain(secret.toLowerCase());
          }
        }
      });
    }
  }, 30_000);

  test("a trip drawn again counts no check, and the button takes the next booking at once", async () => {
    await visit(DESKTOP, async (_context, page) => {
      await openTrip(page, "united");
      await check(page);
      await page.waitForTimeout(400);
      expect([...beacons].sort()).toEqual(["trip answered", "trip read", "trip shown"]);
      beacons = [];
      // Its answers held back, as on a slow line.
      await page.route("**/static/recent/**", async (route) => {
        await new Promise((done) => setTimeout(done, 1_500));
        await route.continue().catch(() => {});
      });
      await page.reload({ waitUntil: "load" });
      expect(await page.locator("#trip-result [data-trip-row]").count()).toBe(2);
      expect(await page.locator('#trip-check [type="submit"]').isEnabled()).toBe(true);
      await answered(page);
      await page.waitForTimeout(400);
      expect(beacons).toEqual([]);
    });
  }, 30_000);
});
