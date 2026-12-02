/**
 * The stated-counts chart on /airlines, drawn in Chromium with made-up
 * United counts: every word of each drawing has to stay inside its drawing.
 * Text left of the viewBox is cut off, whatever size the drawing is shown at,
 * so each of the three drawings is measured in its own units (getBBox); the
 * stylesheet shows the phone one at 320 and 360 px, the tablet one at 768 px
 * and the desktop one at 1280 px.
 *
 * The page is set from markup, so no address is opened at all; the guard
 * preloaded for every test (tests/no-outside-hosts.ts) holds that.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { type Browser, chromium } from "playwright";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type CountPoint, statedCountSeries } from "../src/airlines/count-history";
import { StatedCountsSection } from "../src/components/charts/count-lines";
import { closeBrowser } from "./helpers";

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
      "no Chromium for tests/stated-counts-in-browser.test.ts: install Playwright's browser"
    );
  }
  console.warn(
    "SKIPPED tests/stated-counts-in-browser.test.ts: no Chromium. Run `bun run install-browser`, or set EXTENSION_TEST_CHROMIUM."
  );
}

/** The site's own body face (index.html's --font-body), and two that set
 * figures wider, for a reader whose system lacks it. */
const FACES = [
  'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
  "serif",
  "monospace",
];

/** NOT real counts: United's next statement, as high as it may plausibly go. */
function withUnitedAt(count: number) {
  return statedCountSeries().map((s) =>
    s.slug === "united"
      ? {
          ...s,
          points: [
            ...s.points,
            { ...(s.points.at(-1) as CountPoint), on: "2026-12-10", count, atLeast: true },
          ],
        }
      : s
  );
}

let browser: Browser;

beforeAll(async () => {
  if (CHROMIUM) browser = await chromium.launch({ executablePath: CHROMIUM, timeout: 30_000 });
});
afterAll(async () => {
  await closeBrowser(browser);
});

describe.skipIf(!CHROMIUM)("the stated-counts chart in a browser", () => {
  for (const count of [700, 1200]) {
    test(`with United at ${count}, every word of every drawing is inside it`, async () => {
      const markup = renderToStaticMarkup(
        createElement(StatedCountsSection, { series: withUnitedAt(count) })
      );
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      try {
        for (const face of FACES) {
          await page.setContent(
            `<!doctype html><html><body style="margin:0;font-family:${face.replace(/"/g, "&quot;")}">${markup}</body></html>`
          );
          const outside = await page.evaluate(() =>
            [...document.querySelectorAll<SVGSVGElement>("svg[data-count-chart]")].flatMap(
              (svg) => {
                const { width, height } = svg.viewBox.baseVal;
                return [...svg.querySelectorAll<SVGTextElement>("text")].flatMap((t) => {
                  const b = t.getBBox();
                  const over = Math.max(-b.x, b.x + b.width - width, -b.y, b.y + b.height - height);
                  return over > 0.01
                    ? [`${svg.dataset.countChart}: "${t.textContent}" by ${over.toFixed(1)}`]
                    : [];
                });
              }
            )
          );
          const scale = await page.evaluate(
            () => document.querySelectorAll('svg[data-count-chart] text[text-anchor="end"]').length
          );
          expect(scale, face).toBeGreaterThan(0);
          expect(outside, face).toEqual([]);
        }
      } finally {
        await page.close();
      }
    });
  }
});
