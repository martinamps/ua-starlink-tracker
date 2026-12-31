/**
 * A flight in the home page's aircraft list stays inside its box, departure
 * time and all, on a phone with text at twice its size.
 *
 * The number, the route and the time stood on one line that could not wrap, so
 * at 200% on a 390px phone "TUE 10:00 PM MST" broke into four pieces and ran
 * past the edge of the list. The list scrolls by itself, so the page's own
 * width (tests/large-text-overflow-in-browser.test.ts) never showed it.
 *
 * The clock is fixed, so the time always has its two-digit hour.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, setSystemTime } from "bun:test";
import { type Browser, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { addFleet, addFlight, addPlane, closeBrowser, makeFreshDb, utc } from "./helpers";

const NOW = utc("2026-12-30T01:00:00Z");
/** Tuesday, 10 PM on each airport's own clock. */
const TEN_PM_DENVER = utc("2026-12-30T05:00:00Z");
const TEN_PM_SEATTLE = utc("2026-12-30T06:00:00Z");

let browser: Browser;
let db: Database;
let app: ReturnType<typeof createApp>;

browserDescribe(import.meta.path, NO_CHROMIUM, "a flight in the home page's list", () => {
  beforeAll(async () => {
    setSystemTime(new Date(NOW * 1000));
    db = makeFreshDb();
    for (const [airline, tail, number, from, departs] of [
      ["UA", "N127SY", "UA5991", "DEN", TEN_PM_DENVER],
      ["AS", "N654QX", "AS2304", "SEA", TEN_PM_SEATTLE],
    ] as const) {
      addPlane(db, tail, "Starlink", { airline });
      addFleet(db, tail, "confirmed", { airline, verifiedWifi: "Starlink" });
      addFlight(db, tail, number, from, departs, { airline, arrivalAirport: "ORD" });
    }
    app = createApp(db);
    browser = await chromium.launch({ executablePath: CHROMIUM ?? undefined, timeout: 30_000 });
  }, 40_000);

  afterAll(async () => {
    setSystemTime();
    await closeBrowser(browser);
    db?.close();
  }, 40_000);

  for (const [name, site] of [
    ["United", SITES.united],
    ["Alaska", SITES.alaska],
    ["the all-airlines site", SITES.airline],
  ] as const) {
    test(`${name}: whole at twice the text size, on one line at the usual size`, async () => {
      const host = site.canonicalHost;
      const context = await browser.newContext({ serviceWorkers: "block", timezoneId: "UTC" });
      context.setDefaultTimeout(5_000);
      try {
        await context.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          if (url.host !== host || url.pathname.startsWith("/api/")) return route.abort();
          const res = await app.dispatch(
            new Request(`http://x${url.pathname}`, { headers: { Host: host } })
          );
          return route.fulfill({
            status: res.status,
            contentType: res.headers.get("content-type") ?? undefined,
            body: Buffer.from(await res.arrayBuffer()),
          });
        });
        const page = await context.newPage();
        await page.clock.setFixedTime(NOW * 1000);
        await page.goto(`https://${host}/`, { waitUntil: "load" });
        // The box eases into a new size, so it is measured without its transition.
        await page.addStyleTag({ content: "*{transition:none!important}" });

        const pills = async (width: number, size: number) => {
          await page.setViewportSize({ width, height: 900 });
          return page.evaluate((size) => {
            document.documentElement.style.fontSize = `${size}%`;
            const shown = [...document.querySelectorAll<HTMLElement>(".flight-pill")].filter(
              (pill) => pill.offsetParent
            );
            return shown.map((pill) => {
              const box = pill.getBoundingClientRect();
              const row = (pill.parentElement as HTMLElement).getBoundingClientRect();
              const rects = (node: Element) => {
                const range = document.createRange();
                range.selectNodeContents(node);
                return [...range.getClientRects()].filter((r) => r.width > 0);
              };
              const time = pill.lastElementChild as HTMLElement;
              return {
                time: time.textContent,
                pastRow: box.right > row.right + 0.5,
                pastBox: rects(pill).some((r) => r.right > box.right + 0.5),
                timeLines: new Set(rects(time).map((r) => Math.round(r.top))).size,
                height: box.height,
              };
            });
          }, size);
        };

        for (const width of [320, 360, 390]) {
          const large = await pills(width, 200);
          expect(large.length).toBeGreaterThan(0);
          for (const pill of large) {
            expect(pill.time).toMatch(/^TUE 10:00 PM [MP]ST$/);
            expect({ width, ...pill }).toMatchObject({ width, pastRow: false, pastBox: false });
          }
        }
        // The time goes to a line of its own before it breaks.
        for (const pill of await pills(360, 130)) expect(pill.timeLines).toBe(1);
        // A line is 16px, in 10px of padding and border.
        for (const pill of await pills(360, 100)) expect(pill.height).toBe(26);
      } finally {
        await context.close();
      }
    }, 30_000);
  }
});
