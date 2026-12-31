/**
 * The calendar offer on a dated flight page, on a phone and on a desktop.
 *
 * Drawn whole, the offer made a dated forecast's answer card 611 px tall on a
 * 390 px phone and pushed the form's date box to the second screen. There it
 * folds to one row, so the first screen holds the answer, the odds and the
 * date box, and a tap opens it in place. A desktop draws it open, as before,
 * and a link to the offer opens the fold on arrival.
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
import { DAY_SEC, isoDateDaysAgo } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { addFleet, addPlane, closeBrowser, makeFreshDb } from "./helpers";

const UA = SITES.united.canonicalHost;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
const NOW_MS = Date.now();
const now = Math.floor(NOW_MS / 1000);
const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;

let browser: Browser;
let db: Database;
let app: ReturnType<typeof createApp>;

/**
 * Stands in for a browser that can't style ::details-content (Chrome before
 * 131, Firefox before 143, Safari before 18.4): the served stylesheet loses
 * the fold's two rules, the content reveal and the row's @supports hiding.
 */
function withoutDetailsContent(css: string): string {
  const out = css
    .replace(/[^{}]*::details-content\{content-visibility:visible\}/g, "")
    .replace(/@supports selector\(::details-content\)\{[^{}]*\{[^{}]*\}\}/g, "");
  if (out.includes("details-content")) throw new Error("stand-in left a ::details-content rule");
  if (out === css) throw new Error("stand-in removed nothing");
  return out;
}

async function withPage<T>(
  path: string,
  viewport: { width: number; height: number },
  look: (page: Page) => Promise<T>,
  oldBrowser = false
): Promise<T> {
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
        new Request(`http://x${url.pathname}${url.search}`, { headers: { Host: UA } })
      );
      const body =
        oldBrowser && url.pathname.endsWith(".css")
          ? Buffer.from(withoutDetailsContent(await res.text()))
          : Buffer.from(await res.arrayBuffer());
      // A rewritten stylesheet is shorter than the length the server sent.
      const headers = Object.fromEntries(
        [...res.headers].filter(([name]) => name !== "content-length")
      );
      return route.fulfill({ status: res.status, headers, body }).catch(() => {});
    });
    const page = await context.newPage();
    await page.goto(`http://${UA}${path}`, { waitUntil: "load" });
    return await look(page);
  } finally {
    await context.close();
  }
}

const bottomOf = (page: Page, sel: string) =>
  page.locator(sel).evaluate((el) => el.getBoundingClientRect().bottom + window.scrollY);

const googleLink = (page: Page) =>
  page.locator("#flight-calendar").getByRole("link", { name: "Add to Google Calendar" });

// Twenty days out: a forecast, with the calendar offer under it.
const dated = () => `/check-flight/UA600/${isoDateDaysAgo(-20, now)}`;

browserDescribe(import.meta.path, NO_CHROMIUM, "calendar offer on a phone", () => {
  beforeAll(async () => {
    setSystemTime(new Date(NOW_MS));
    setAssignmentFetcher(async () => []);
    db = makeFreshDb();
    addPlane(db, "N111UA", "Starlink", { aircraft: "Airbus A321-271NX" });
    addFleet(db, "N111UA", "confirmed", {
      verifiedWifi: "Starlink",
      verifiedAt: now - DAY_SEC,
      aircraftType: "Airbus A321-271NX",
    });
    addFleet(db, "N222UA", "negative", { aircraftType: "Boeing 757-224" });
    // UA600 SFO-ORD, a sole leg: ten flown days, the Starlink plane on the last three.
    for (let d = -10; d <= -1; d++) {
      const dep = dayStart + d * DAY_SEC + 12 * 3600;
      db.query(
        `INSERT INTO flight_assignment_log
           (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
            starlink, departure_time, arrival_time, first_seen, last_seen)
         VALUES ('UA', 'UA600', ?, 'SFO', 'ORD', ?, NULL, ?, ?, ?, ?)`
      ).run(
        departureLocalDate("SFO", dep),
        d >= -3 ? "N111UA" : "N222UA",
        dep,
        dep + 4 * 3600,
        dep - DAY_SEC,
        dep - 3600
      );
    }
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES ('UA600', 'SFO', 'ORD', 14400, ?, ?, 10)`
    ).run(now - 90 * DAY_SEC, now - 3600);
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

  test("on a phone the offer is one row and the date box is on the first screen", async () => {
    await withPage(dated(), PHONE, async (page) => {
      expect(await page.locator("#flight-answer [data-tone]").isVisible()).toBe(true);
      const odds = page.locator('#flight-answer [role="img"][aria-label$="chance of Starlink"]');
      expect(await odds.isVisible()).toBe(true);
      expect(await bottomOf(page, "#check-flight-form-date")).toBeLessThanOrEqual(PHONE.height);
      expect(await googleLink(page).isVisible()).toBe(false);
      const row = page.locator("#flight-calendar summary");
      expect(await row.textContent()).toBe("Add this flight to your calendar");
      await row.tap();
      expect(await googleLink(page).isVisible()).toBe(true);
    });
  }, 30_000);

  test("a link to the offer opens it on a phone", async () => {
    await withPage(`${dated()}#flight-calendar`, PHONE, async (page) => {
      await googleLink(page).waitFor({ state: "visible" });
      expect(
        await page.locator("#flight-calendar details").evaluate((d) => d.hasAttribute("open"))
      ).toBe(true);
    });
  }, 30_000);

  test("a browser that can't style ::details-content shows the title once on a desktop, as a current one does", async () => {
    const height = (page: Page) =>
      page.locator("#flight-calendar").evaluate((el) => el.getBoundingClientRect().height);
    const current = await withPage(dated(), DESKTOP, height);
    await withPage(
      dated(),
      DESKTOP,
      async (page) => {
        await page.waitForFunction(() =>
          document.querySelector("#flight-calendar details")?.hasAttribute("open")
        );
        expect(await page.locator("#flight-calendar summary").isVisible()).toBe(false);
        expect(
          await page.getByRole("heading", { name: "Add this flight to your calendar" }).isVisible()
        ).toBe(true);
        expect(await googleLink(page).isVisible()).toBe(true);
        expect(await height(page)).toBe(current);
      },
      true
    );
  }, 30_000);

  test("on a desktop the offer is drawn open, with no fold row", async () => {
    await withPage(dated(), DESKTOP, async (page) => {
      expect(await googleLink(page).isVisible()).toBe(true);
      expect(
        await page.getByRole("heading", { name: "Add this flight to your calendar" }).isVisible()
      ).toBe(true);
      expect(await page.locator("#flight-calendar summary").isVisible()).toBe(false);
      // The page script sets the fold open, so its state matches what is shown.
      await page.waitForFunction(() =>
        document.querySelector("#flight-calendar details")?.hasAttribute("open")
      );
    });
  }, 30_000);
});
