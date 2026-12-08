/**
 * The flight form's date field on a 360 px phone with text at twice its size.
 *
 * The field held 164 px for a date that needs 174 px, and the calendar mark
 * sat on top, so the year was cut off. Below 9rem the field now drops the mark
 * and some side padding (DATE_NARROW in flight-search-form.tsx). At normal size
 * nothing moves: the padding is the form's own, on a phone and on a desktop.
 *
 * Only Chromium is driven here; the mark is a WebKit/Blink pseudo-element.
 * No address is opened: every request is answered by createApp(db).dispatch.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { type Browser, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { closeBrowser, openSnapshot } from "./helpers";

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
      "no Chromium for tests/date-field-large-text-in-browser.test.ts: install Playwright's browser"
    );
  }
  console.warn(
    "SKIPPED tests/date-field-large-text-in-browser.test.ts: no Chromium. Run `bun run install-browser`, or set EXTENSION_TEST_CHROMIUM."
  );
}

const pages = Object.values(SITES)
  .filter((s) => s.live)
  .flatMap((s) => [
    [s.canonicalHost, "/"] as const,
    ...(s.features.checkFlightPage ? [[s.canonicalHost, "/check-flight"] as const] : []),
  ]);

let browser: Browser;
let db: Database;
let app: ReturnType<typeof createApp>;

interface Field {
  padding: number;
  rootPx: number;
  inner: number;
  /** The width the picked date's digits take in the field's own font. */
  date: number;
}

async function dateField(
  host: string,
  path: string,
  width: number,
  rootScale: number
): Promise<Field> {
  const context = await browser.newContext({
    viewport: { width, height: 800 },
    hasTouch: width < 640,
    isMobile: width < 640,
    locale: "en-US",
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  try {
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.host !== host) return route.abort();
      const res = await app.dispatch(
        new Request(`http://x${url.pathname}${url.search}`, { headers: { Host: host } })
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
    await page.goto(`http://${host}${path}`, { waitUntil: "load" });
    return await page.evaluate((scale) => {
      document.documentElement.style.fontSize = `${scale * 100}%`;
      const input = document.querySelector<HTMLInputElement>('input[type="date"]');
      if (!input) throw new Error("no date field");
      input.value = "2026-12-08";
      const cs = getComputedStyle(input);
      const probe = document.createElement("span");
      probe.textContent = "12/08/2026";
      probe.style.cssText = `position:absolute;white-space:pre;font:${cs.font}`;
      document.body.append(probe);
      const date = probe.getBoundingClientRect().width;
      probe.remove();
      const padding = Number.parseFloat(cs.paddingLeft);
      return {
        padding,
        rootPx: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
        inner: input.clientWidth - padding - Number.parseFloat(cs.paddingRight),
        date,
      };
    }, rootScale);
  } finally {
    await context.close();
  }
}

describe.skipIf(!CHROMIUM)("the flight form's date field at large text", () => {
  beforeAll(async () => {
    db = openSnapshot();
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
  });

  test.each(pages)(
    "%s%s: at 360 px and twice the text size the whole date fits",
    async (host, path) => {
      const f = await dateField(host, path, 360, 2);
      // px-1.5, not the form's px-3: the field gave up padding for the digits.
      expect(f.padding).toBe(f.rootPx * 0.375);
      expect(f.inner).toBeGreaterThanOrEqual(f.date);
    },
    30_000
  );

  test.each(pages)(
    "%s%s: at normal size, phone and desktop, the field keeps the form's padding",
    async (host, path) => {
      for (const width of [360, 1280]) {
        const f = await dateField(host, path, width, 1);
        expect(f.padding).toBe(f.rootPx * 0.75);
      }
    },
    30_000
  );
});
