/**
 * United's fleet list on a phone and on a desktop, in Chromium, at full size
 * (tests/fixtures/full-fleet.ts): where the hangar lands, what folds, and the
 * two counts the page sends, as the server counts them.
 *
 * The site is served on a loopback port by createApp(db).dispatch with the
 * browser's request passed on whole, as tests/view-counts-in-browser.test.ts
 * does; no other host is reachable.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { type Browser, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { HANGAR_ID } from "../src/client/view-count";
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
      "no Chromium for tests/fleet-hangar-in-browser.test.ts: install Playwright's browser"
    );
  }
  console.warn(
    "SKIPPED tests/fleet-hangar-in-browser.test.ts: no Chromium. Run `bun run install-browser`, or set EXTENSION_TEST_CHROMIUM."
  );
}

/** A person's browser: the headless build's own agent names itself, and is a robot to the server. */
const PERSON =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
/** An iPhone SE with Safari's bars up, and a desktop. */
const PHONE = { width: 375, height: 548 };
const DESKTOP = { width: 1280, height: 800 };
/** Where the hangar may start on that phone, in screens: it stood at 10.5 here
 * (14.4 on the live page) under the install pipeline. */
const PHONE_SCREENS = 3.5;

let db: Database;
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let origin = "";

const spy = spyOn(metrics, "increment");
afterAll(() => spy.mockRestore());
const fleetViews = () =>
  spy.mock.calls
    .filter(([n]) => n === COUNTERS.FLEET_PAGE_VIEW)
    .map(([, tags]) => tags as Record<string, unknown>);

/** Long enough for a beacon sent on this machine to arrive. */
const settle = (page: Page) => page.waitForTimeout(400);

async function open(viewport: { width: number; height: number }, path = "/fleet") {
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

const layout = (page: Page) =>
  page.evaluate((id) => {
    const top = (el: Element | null) =>
      el ? Math.round(el.getBoundingClientRect().top + window.scrollY) : -1;
    const h2 = (t: string) =>
      [...document.querySelectorAll("h2")].find((h) => h.textContent?.trim() === t) ?? null;
    return {
      screen: window.innerHeight,
      hangar: top(document.getElementById(id)),
      pipeline: top(h2("Install pipeline")),
      folds: [...document.querySelectorAll<HTMLDetailsElement>("details[data-fold-narrow]")].map(
        (d) => ({
          title: (d.querySelector("summary")?.textContent ?? "").trim(),
          open: d.open,
          rows: d.querySelectorAll("a[href^='#t-'], a[id^='t-']").length,
        })
      ),
    };
  }, HANGAR_ID);

const scrollToHangar = (page: Page) =>
  page.evaluate((id) => document.getElementById(id)?.scrollIntoView(), HANGAR_ID);

describe.skipIf(!CHROMIUM)("the fleet list in a browser", () => {
  beforeAll(async () => {
    db = makeFreshDb();
    seedFullFleet(db);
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

  flow("on a phone the hangar is within a few screens, above the folded pipeline", async () => {
    const t = await open(PHONE);
    try {
      const l = await layout(t.page);
      expect(l.hangar).toBeGreaterThan(0);
      expect(l.hangar / l.screen).toBeLessThan(PHONE_SCREENS);
      expect(l.pipeline).toBeGreaterThan(l.hangar);
      // The registry and the pipeline's two lists, each shut, rows and all.
      expect(l.folds.map((f) => f.open)).toEqual([false, false, false]);
      expect(l.folds.every((f) => f.rows > 0)).toBe(true);
      expect(l.folds.some((f) => f.title.startsWith("In the hangar"))).toBe(true);
      expect(l.folds.some((f) => f.title.startsWith("Last 14 days"))).toBe(true);
    } finally {
      await t.close();
    }
  });

  flow("a tap on a folded list's heading opens it", async () => {
    const t = await open(PHONE);
    try {
      const summary = t.page.locator("details[data-fold-narrow] > summary", {
        hasText: "In the hangar",
      });
      await summary.scrollIntoViewIfNeeded();
      await summary.tap();
      const l = await layout(t.page);
      expect(l.folds.find((f) => f.title.startsWith("In the hangar"))?.open).toBe(true);
    } finally {
      await t.close();
    }
  });

  flow("a desktop keeps every list open", async () => {
    const t = await open(DESKTOP);
    try {
      const l = await layout(t.page);
      expect(l.folds.map((f) => f.open)).toEqual([true, true, true]);
      expect(l.pipeline).toBeGreaterThan(l.hangar);
    } finally {
      await t.close();
    }
  });

  /** What a fold heading shows on screen: a count of its rows, and a marker
   * (the browser's own triangle, or the drawn plus) that says it opens.
   *
   * The count is read from its own element, never from the heading as a
   * whole: "Last 14 days" carries digits in its title, so a heading-wide
   * search passed with the count itself hidden (#573). A panel heading's
   * count is the `.tabular-nums` span beside the plus; the registry's heading
   * is one line of text with its number inside, so that text is its count. */
  const headingCues = (page: Page) =>
    page.evaluate(() =>
      [...document.querySelectorAll<HTMLDetailsElement>("details[data-fold-narrow]")].map((d) => {
        const summary = d.querySelector("summary");
        const shown = (el: Element) => {
          const box = el.getBoundingClientRect();
          const css = getComputedStyle(el);
          return (
            css.display !== "none" && css.visibility !== "hidden" && box.width > 0 && box.height > 0
          );
        };
        const span = summary?.lastElementChild?.querySelector(".tabular-nums") ?? null;
        const countEl = span ?? (summary && summary.children.length === 0 ? summary : null);
        const counts = !!countEl && shown(countEl) && /\d/.test(countEl.textContent ?? "");
        const nativeMarker = !!summary && getComputedStyle(summary).display === "list-item";
        const drawnMarker = [...(summary?.querySelectorAll("svg") ?? [])].some(shown);
        return {
          title: (summary?.textContent ?? "").trim(),
          open: d.open,
          countFrom: span ? "span" : countEl ? "heading" : "none",
          counts,
          marker: nativeMarker || drawnMarker,
        };
      })
    );

  for (const [name, viewport] of [
    ["phone", PHONE],
    ["desktop", DESKTOP],
  ] as const) {
    flow(
      `on a ${name}, every fold heading shows its count and a marker, shut or open`,
      async () => {
        const t = await open(viewport);
        try {
          const summaries = t.page.locator("details[data-fold-narrow] > summary");
          const n = await summaries.count();
          expect(n).toBe(3);
          const before = await headingCues(t.page);
          for (let i = 0; i < n; i++) {
            await summaries.nth(i).scrollIntoViewIfNeeded();
            await summaries.nth(i).click();
          }
          const after = await headingCues(t.page);
          // The pipeline's two lists keep their count in its own span.
          for (const t of ["In the hangar", "Last 14 days"]) {
            expect(before.find((f) => f.title.startsWith(t))?.countFrom).toBe("span");
          }
          // Every heading changed state, and both states show the cue.
          expect(after.map((f) => f.open)).toEqual(before.map((f) => !f.open));
          for (const f of [...before, ...after]) {
            expect({ title: f.title, counts: f.counts, marker: f.marker }).toEqual({
              title: f.title,
              counts: true,
              marker: true,
            });
          }
        } finally {
          await t.close();
        }
      }
    );
  }

  flow("the page is counted on arrival; the hangar once, when it comes on the screen", async () => {
    const t = await open(PHONE);
    try {
      await settle(t.page);
      // The hangar starts below a phone's first screen: only the page so far.
      expect(fleetViews()).toEqual([{ airline: "united", part: "fleet", screen: "narrow" }]);
      await scrollToHangar(t.page);
      await settle(t.page);
      await t.page.evaluate(() => window.scrollTo(0, 0));
      await settle(t.page);
      await scrollToHangar(t.page);
      await settle(t.page);
      expect(fleetViews()).toEqual([
        { airline: "united", part: "fleet", screen: "narrow" },
        { airline: "united", part: "hangar", screen: "narrow" },
      ]);
    } finally {
      await t.close();
    }
  });

  flow("a desktop is counted as wide, and a reload is no second view", async () => {
    const t = await open(DESKTOP);
    try {
      await scrollToHangar(t.page);
      await settle(t.page);
      expect(fleetViews()).toEqual([
        { airline: "united", part: "fleet", screen: "wide" },
        { airline: "united", part: "hangar", screen: "wide" },
      ]);
      spy.mockClear();
      await t.page.reload({ waitUntil: "load" });
      await scrollToHangar(t.page);
      await settle(t.page);
      expect(fleetViews()).toEqual([]);
    } finally {
      await t.close();
    }
  });

  flow("a visit for a registry row opens the registry, and the lists stay shut", async () => {
    const t = await open(PHONE, "/fleet#t-N10001");
    try {
      const l = await layout(t.page);
      const registry = l.folds.find((f) => f.title.startsWith("All"));
      expect(registry?.open).toBe(true);
      expect(l.folds.filter((f) => f.open)).toHaveLength(1);
    } finally {
      await t.close();
    }
  });
});
