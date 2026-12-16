/**
 * The hub /airlines rosters ("Tracked here", "Other Starlink airlines",
 * "Airlines without Starlink") show every cell whole, at every phone, tablet
 * and desktop width and text size from 100% to 200%.
 *
 * They once sat in boxes that scrolled sideways. At normal text on a 320px
 * phone the roster was 36px wider than its box, so the "As of" date and its
 * heading were cut ("Jul 29," showed half) with nothing to say the box
 * scrolled; at 150-200% text that happened at most widths under 768px. A
 * page-width check can't see it, since clipping leaves every box where it
 * was: so each roster's own boxes and cells are measured here.
 *
 * The root font is raised the way a reader's browser setting raises it: rem
 * grows, and so does every container query written in rem.
 *
 * The "All N counts" table further down the page has its own test, and is
 * left out here. No address is opened: every request is answered by
 * createApp(db).dispatch.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { type Browser, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { closeBrowser, openSnapshot } from "./helpers";

const HUB = (() => {
  const site = Object.values(SITES).find((s) => s.scope === "ALL");
  if (!site) throw new Error("no hub site");
  return site.canonicalHost;
})();

const WIDTHS = [320, 360, 390, 414, 640, 768, 1024, 1280];
const TEXT_SIZES = [100, 150, 175, 200];

let browser: Browser;
let db: Database;
let app: ReturnType<typeof createApp>;

/** At one width, each text size's faults: a roster box that clips, a cell
 * whose text overflows it, a cell past its table's frame, and a frame past its
 * panel or the screen. Whether anything else on the page (the site bar's
 * name, say) pushes it sideways is the large-text sweep's to say. */
async function rosterFaults(width: number): Promise<Record<number, string[]>> {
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
      if (url.host !== HUB) return route.abort();
      const res = await app.dispatch(
        new Request(`http://x${url.pathname}${url.search}`, { headers: { Host: HUB } })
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
    await page.goto(`http://${HUB}/airlines`, { waitUntil: "load" });
    const out: Record<number, string[]> = {};
    for (const size of TEXT_SIZES) {
      out[size] = await page.evaluate(async (size) => {
        document.documentElement.style.fontSize = `${size}%`;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const faults: string[] = [];
        const tables = [...document.querySelectorAll("main section table")].filter(
          (t) => !t.closest("[data-count-table]")
        );
        if (tables.length < 3) faults.push(`${tables.length} rosters found, expected 3`);
        for (const table of tables) {
          const title = (table.closest("section")?.querySelector("h2")?.textContent ?? "?").trim();
          const frame = table.parentElement as HTMLElement;
          const edge = frame.getBoundingClientRect().right;
          for (
            let box: Element | null = frame;
            box && box !== document.body;
            box = box.parentElement
          ) {
            if (
              getComputedStyle(box).overflowX !== "visible" &&
              box.scrollWidth > box.clientWidth
            ) {
              faults.push(
                `${title}: <${box.tagName.toLowerCase()}> clips ${box.scrollWidth - box.clientWidth}px`
              );
            }
          }
          if (table.getBoundingClientRect().right > edge + 0.5) {
            faults.push(
              `${title}: table ends ${Math.round(table.getBoundingClientRect().right - edge)}px past its frame`
            );
          }
          for (const cell of table.querySelectorAll("td, th")) {
            // Stacked rows keep their headings for screen readers only, in a 1px box.
            const head = cell.closest("thead");
            if (head && getComputedStyle(head).position === "absolute") continue;
            if (getComputedStyle(cell).display === "none") continue;
            const text = (cell.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 30);
            if (cell.scrollWidth > cell.clientWidth + 1) {
              faults.push(
                `${title}: "${text}" overflows its cell by ${cell.scrollWidth - cell.clientWidth}px`
              );
            }
            const right = cell.getBoundingClientRect().right;
            if (right > edge + 0.5) {
              faults.push(`${title}: "${text}" ends ${Math.round(right - edge)}px past the frame`);
            }
          }
        }
        const screen = document.documentElement.clientWidth;
        for (const table of tables) {
          const title = (table.closest("section")?.querySelector("h2")?.textContent ?? "?").trim();
          const frame = (table.parentElement as HTMLElement).getBoundingClientRect().right;
          const panel = (table.parentElement?.parentElement as HTMLElement).getBoundingClientRect();
          if (frame > panel.right + 0.5)
            faults.push(`${title}: ends ${Math.round(frame - panel.right)}px past its panel`);
          if (frame > screen + 0.5)
            faults.push(`${title}: ends ${Math.round(frame - screen)}px past the screen`);
        }
        return faults;
      }, size);
    }
    return out;
  } finally {
    await context.close();
  }
}

browserDescribe(import.meta.path, NO_CHROMIUM, "hub /airlines rosters", () => {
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

  test.each(WIDTHS)(
    "at %ipx, text at 100-200 percent: every roster cell shows whole, nothing scrolls",
    async (width) => {
      const faults = await rosterFaults(width);
      expect(faults).toEqual(Object.fromEntries(TEXT_SIZES.map((s) => [s, []])));
    },
    60_000
  );
});
