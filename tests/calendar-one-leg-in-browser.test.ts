/**
 * The calendar buttons on the page of one leg, pressed on a phone and on a
 * desktop. Each number flies ORD-DEN and then DEN-SFO on another plane. The
 * page is the second leg's and is sent before that plane is known, so what is
 * pressed is the card that the page's script drew from a later answer.
 *
 * Seeded on a fresh database and served from this machine, since a download
 * doesn't pass through Playwright's routes; nothing leaves it.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, setSystemTime } from "bun:test";
import { type Browser, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { updateFlights } from "../src/database/database";
import { DAY_SEC } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { addFleet, addPlane, bodyOf, closeBrowser, makeFreshDb } from "./helpers";

const UA = SITES.united.canonicalHost;
const SIZES = [
  { size: "phone", viewport: { width: 390, height: 844 }, fn: "UA540", tails: ["N1YES", "N2YES"] },
  {
    size: "desktop",
    viewport: { width: 1280, height: 900 },
    fn: "UA541",
    tails: ["N3YES", "N4YES"],
  },
];
type Case = (typeof SIZES)[number];
const NOW_MS = Date.now();
const now = Math.floor(NOW_MS / 1000);
const tomorrow = (Math.floor(now / DAY_SEC) + 1) * DAY_SEC;
const DATE = new Date(tomorrow * 1000).toISOString().slice(0, 10);
// Mid-morning in Chicago and mid-afternoon in Denver: the same date on both
// airports' clocks, in summer time too.
const FIRST = tomorrow + 16 * 3600;
const SECOND = tomorrow + 22 * 3600;
const LEG = "origin=DEN&destination=SFO";

let browser: Browser;
let db: Database;
let app: ReturnType<typeof createApp>;
let server: ReturnType<typeof Bun.serve>;

const line = (ics: string, name: string) =>
  ics
    .replace(/\r\n /g, "")
    .split("\r\n")
    .find((l) => l.startsWith(name))
    ?.replace(/^[^:]*:/, "");
const stamp = (at: number) =>
  `${new Date(at * 1000).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;

function expectSecondLeg(ics: string, { tails }: Case) {
  expect(line(ics, "DTSTART")).toBe(stamp(SECOND));
  expect(line(ics, "DTEND")).toBe(stamp(SECOND + 2 * 3600));
  expect(line(ics, "SUMMARY")).toContain(`DEN→SFO · Starlink ✅ ${tails[1]}`);
}

const flies = (tail: string, fn: string, from: string, to: string, departs: number) =>
  updateFlights(db, tail, [
    {
      flight_number: fn,
      departure_airport: from,
      arrival_airport: to,
      departure_time: departs,
      arrival_time: departs + 2 * 3600,
    },
  ]);

async function onLegPage(
  { viewport, fn, tails }: Case,
  look: (page: Page, opened: string[]) => Promise<void>
) {
  const phone = viewport.width < 640;
  const context = await browser.newContext({
    viewport,
    hasTouch: phone,
    isMobile: phone,
    acceptDownloads: true,
    locale: "en-US",
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  const opened: string[] = [];
  try {
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.host !== UA) {
        opened.push(url.href);
        return route.abort();
      }
      if (url.pathname === "/api/check-flight") flies(tails[1], fn, "DEN", "SFO", SECOND);
      return route.continue();
    });
    const page = await context.newPage();
    await page.goto(`http://${UA}/check-flight/${fn}/${DATE}?${LEG}`, { waitUntil: "load" });
    await page.locator("#flight-answer", { hasText: tails[1] }).waitFor();
    await look(page, opened);
  } finally {
    await context.close();
  }
}

browserDescribe(import.meta.path, NO_CHROMIUM, "the calendar buttons on one leg's page", () => {
  beforeAll(async () => {
    setSystemTime(new Date(NOW_MS));
    setAssignmentFetcher(async () => []);
    db = makeFreshDb();
    for (const { fn, tails } of SIZES) {
      for (const tail of tails) {
        addPlane(db, tail, "Starlink", { aircraft: "Boeing 737-900" });
        addFleet(db, tail, "confirmed", { verifiedWifi: "Starlink", verifiedAt: now - DAY_SEC });
      }
      flies(tails[0], fn, "ORD", "DEN", FIRST);
    }
    app = createApp(db);
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (r) => {
        const { pathname, search } = new URL(r.url);
        return app.dispatch(new Request(`http://x${pathname}${search}`, { headers: { Host: UA } }));
      },
    });
    browser = await chromium.launch({
      executablePath: CHROMIUM ?? undefined,
      timeout: 30_000,
      args: [`--host-resolver-rules=MAP ${UA} 127.0.0.1:${server.port}, MAP * ~NOTFOUND`],
    });
  }, 40_000);

  afterAll(async () => {
    await closeBrowser(browser);
    await server?.stop(true);
    db?.close();
    setSystemTime();
  }, 40_000);

  for (const at of SIZES) {
    const { size, fn } = at;
    const feed = `/cal/${fn}/${DATE}.ics?${LEG}`;
    test(`on a ${size} each brings the entry of the leg on the page`, async () => {
      await onLegPage(at, async (page, opened) => {
        const offer = page.locator("#flight-calendar");
        if (size === "phone") await offer.locator("summary").tap();

        const webcal = offer.getByRole("link", { name: "Apple Calendar or Outlook" });
        expect(await webcal.isVisible()).toBe(true);
        expect(await webcal.getAttribute("href")).toBe(`webcal://${UA}${feed}`);
        expectSecondLeg((await bodyOf(app, feed, UA)).text, at);

        await offer.getByRole("link", { name: "Add to Google Calendar" }).click();
        const deadline = Date.now() + 5_000;
        const google = () => opened.find((u) => u.startsWith("https://calendar.google.com/"));
        while (!google() && Date.now() < deadline) await page.waitForTimeout(20);
        expect(new URL(google() ?? "about:blank").searchParams.get("cid")).toBe(
          `webcal://${UA}${feed}`
        );

        const [file] = await Promise.all([
          page.waitForEvent("download"),
          offer.getByRole("link", { name: "download the event as a file" }).click(),
        ]);
        expect(file.suggestedFilename()).toBe(`starlink-watch-${fn}-${DATE}-DEN-SFO.ics`);
        expectSecondLeg(await Bun.file(await file.path()).text(), at);
      });
    }, 30_000);
  }
});
