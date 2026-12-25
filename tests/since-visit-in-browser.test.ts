/**
 * The "since your last visit" line in Chromium, at a phone's width and a
 * desktop's: nothing on a first visit, the log's new planes on a return, the
 * same line on /fleet within that visit, nothing when nothing is new, and no
 * request beyond the page's own. Followed, the line's link counts the log's
 * view as `via:since`, one word and nothing the browser kept; a view of the
 * log by any other way carries no `via`. Served on a loopback port by
 * createApp(db).dispatch, as tests/newly-equipped-in-browser.test.ts does.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, expect, spyOn } from "bun:test";
import { type Browser, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { SINCE_KEY, type SinceState } from "../src/client/since-visit";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { closeBrowser, makeFreshDb } from "./helpers";

const PERSON =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

const DAY_MS = 86_400_000;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The day of `ms` as the line prints it to a browser on UTC: "Dec 19", with
 * its year on a visit from the year before ("Dec 30, 2026" read in January). */
const saidDay = (ms: number, nowMs: number) => {
  const then = new Date(ms);
  const otherYear = then.getUTCFullYear() !== new Date(nowMs).getUTCFullYear();
  return then
    .toLocaleDateString("en-US", {
      timeZone: "UTC",
      month: "short",
      day: "numeric",
      ...(otherYear ? { year: "numeric" } : {}),
    })
    .replaceAll(" ", "\u00a0");
};

let db: Database;
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let origin = "";
/** The body of every view beacon the server was sent. */
let beacons: string[] = [];
/** Every address the server was asked for, as it saw it. */
let served: string[] = [];

const spy = spyOn(metrics, "increment");
afterAll(() => spy.mockRestore());
const logViews = () =>
  spy.mock.calls
    .filter(([n]) => n === COUNTERS.NEWLY_EQUIPPED_VIEW)
    .map(([, tags]) => tags as Record<string, unknown>);

const line = (page: Page) => page.locator("#since-visit");

async function stored(page: Page): Promise<SinceState | null> {
  const raw = await page.evaluate((k) => localStorage.getItem(k), SINCE_KEY);
  return raw ? (JSON.parse(raw) as SinceState) : null;
}

async function setStored(page: Page, state: SinceState) {
  await page.evaluate(([k, v]) => localStorage.setItem(k, v), [SINCE_KEY, JSON.stringify(state)]);
}

browserDescribe(
  import.meta.path,
  NO_CHROMIUM,
  "the since-your-last-visit line in a browser",
  () => {
    beforeAll(async () => {
      db = makeFreshDb();
      const insert = db.query(
        `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy,
         fleet, verified_wifi, verified_at, airline)
       VALUES ('Boeing 737 MAX 9', 'StrLnk', '100', date('now', ?), ?, 'United Airlines',
         'mainline', 'Starlink', 1, 'UA')`
      );
      const days = ["-0 day", "-0 day", "-0 day", "-1 day", "-1 day", "-3 day", "-3 day", "-9 day"];
      days.forEach((d, i) => insert.run(d, `N3762${i}`));
      const app = createApp(db);
      const host = SITES.united.canonicalHost;
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (req) => {
          const url = new URL(req.url);
          served.push(req.url);
          const headers = new Headers(req.headers);
          headers.set("host", host);
          const body =
            req.method === "GET" || req.method === "HEAD" ? undefined : await req.bytes();
          if (url.pathname === "/static/seen/tap" && body) {
            beacons.push(new TextDecoder().decode(body));
          }
          return app.dispatch(
            new Request(`http://x${url.pathname}${url.search}`, {
              method: req.method,
              headers,
              body,
            })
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

    afterEach(() => {
      spy.mockClear();
      beacons = [];
      served = [];
    });

    afterAll(async () => {
      await closeBrowser(browser);
      server?.stop(true);
      db?.close();
    });

    for (const viewport of [
      { width: 390, height: 844 },
      { width: 1280, height: 800 },
    ]) {
      test(`${viewport.width}px: first visit, a return, /fleet in the same visit, nothing new`, async () => {
        const phone = viewport.width < 768;
        const context = await browser.newContext({
          viewport,
          timezoneId: "UTC",
          hasTouch: phone,
          isMobile: phone,
          serviceWorkers: "block",
        });
        context.setDefaultTimeout(5_000);
        const asked: string[] = [];
        await context.route(
          (url) => url.hostname !== "127.0.0.1",
          (route) => route.abort()
        );
        const page = await context.newPage();
        page.on("request", (r) => {
          const u = new URL(r.url());
          // The site's own view counts post to /static/seen; the line adds none.
          if (u.pathname.startsWith("/api/") || /since|visit|newly/i.test(r.postData() ?? "")) {
            asked.push(`${r.method()} ${u.hostname}${u.pathname} ${r.postData() ?? ""}`);
          }
        });
        try {
          await page.goto(`${origin}/`, { waitUntil: "load" });
          await expect(line(page).isHidden()).resolves.toBe(true);
          const first = await stored(page);
          expect(first?.prev).toBeUndefined();
          expect(first?.cur.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);

          // The same browser, back two hours later, having last come three days ago.
          const now = Date.now();
          const before = now - 3 * DAY_MS;
          await setStored(page, {
            cur: { day: dayOf(before), n: 1, at: before },
            last: now - 2 * 3_600_000,
          });
          await page.reload({ waitUntil: "load" });
          await expect(line(page).isVisible()).resolves.toBe(true);
          const words = (await line(page).innerText()).trim();
          // One more on that day, two the day after it, three today.
          expect(words).toBe(
            `6 more planes got Starlink since your last visit on ${saidDay(before, now)}.`
          );
          await expect(line(page).locator("a").getAttribute("href")).resolves.toBe(
            "/newly-equipped#since"
          );

          await page.goto(`${origin}/fleet`, { waitUntil: "load" });
          await expect(line(page).isVisible()).resolves.toBe(true);
          await expect(line(page).innerText()).resolves.toBe(words);

          // A new visit with nothing found since the last: no line.
          const state = await stored(page);
          if (!state) throw new Error("no stored visit");
          await setStored(page, { ...state, last: Date.now() - 2 * 3_600_000 });
          await page.goto(`${origin}/`, { waitUntil: "load" });
          await expect(line(page).isHidden()).resolves.toBe(true);

          // Nothing about the line was sent: no API call, no count naming it.
          expect(asked).toEqual([]);
        } finally {
          await context.close();
        }
      }, 30_000);

      test(`${viewport.width}px: the line's link counts the log's view as via:since, and only it`, async () => {
        const phone = viewport.width < 768;
        const screen = phone ? "narrow" : "wide";
        const context = await browser.newContext({
          viewport,
          hasTouch: phone,
          isMobile: phone,
          serviceWorkers: "block",
        });
        context.setDefaultTimeout(5_000);
        await context.route(
          (url) => url.hostname !== "127.0.0.1",
          (route) => route.abort()
        );
        const page = await context.newPage();
        try {
          // A direct visit to the log: its view, with no via.
          await page.goto(`${origin}/newly-equipped`, { waitUntil: "load" });
          await page.waitForTimeout(400);
          expect(logViews()).toEqual([{ airline: "united", screen }]);
          spy.mockClear();
          beacons = [];

          // A return three days on: the line, then its link followed.
          await page.goto(`${origin}/`, { waitUntil: "load" });
          const now = Date.now();
          const before = now - 3 * DAY_MS;
          await setStored(page, {
            cur: { day: dayOf(before), n: 1, at: before },
            last: now - 2 * 3_600_000,
          });
          await page.reload({ waitUntil: "load" });
          await expect(line(page).isVisible()).resolves.toBe(true);
          await page.waitForTimeout(400);
          spy.mockClear();
          beacons = [];
          const link = line(page).locator("a");
          await Promise.all([
            page.waitForURL(/\/newly-equipped/),
            phone ? link.tap() : link.click(),
          ]);
          await page.waitForLoadState("load");
          await page.waitForTimeout(400);
          expect(logViews()).toEqual([{ airline: "united", screen, via: "since" }]);
          // One fixed word went: no date, no time, no count the browser kept.
          expect(beacons).toEqual([`installs ${screen} since`]);
          // The log's request, as the server got it, has no mark; the
          // address bar has lost it too.
          const logs = served.filter((u) => new URL(u).pathname === "/newly-equipped");
          expect(logs.length).toBeGreaterThan(0);
          expect(logs.filter((u) => u.includes("since"))).toEqual([]);
          expect(new URL(page.url()).hash).toBe("");

          // A reload is no second view, and the address carries no mark.
          spy.mockClear();
          await page.reload({ waitUntil: "load" });
          await page.waitForTimeout(400);
          expect(logViews()).toEqual([]);

          // The log reached any other way carries no via.
          await page.goto(`${origin}/`, { waitUntil: "load" });
          await page.goto(`${origin}/newly-equipped`, { waitUntil: "load" });
          await page.waitForTimeout(400);
          expect(logViews()).toEqual([{ airline: "united", screen }]);
        } finally {
          await context.close();
        }
      }, 30_000);
    }
  }
);
