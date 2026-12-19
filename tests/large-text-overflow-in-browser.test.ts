/**
 * No page scrolls sideways on a phone with text at twice its size.
 *
 * On a 320px phone with the root font at 200%, the site bar's name, buttons
 * that could not wrap, a slashed path, a status row and a plain table each
 * pushed the page wider than the screen (47 px on every page, up to 162 px on
 * /live-tv). The fixes sit mostly in layout.tsx's shared pieces, so a sample
 * of pages stands for the rest: each page here held one of those faults.
 * Every disclosure is opened first, since a closed one hides its table.
 *
 * The root font is raised the way a reader's browser setting raises it: rem
 * grows, and so does every container query written in rem.
 *
 * The hub's "All N counts" table is held tighter, at every text size: no cell
 * may be wider than its content box, or reach past the table's frame. A frame
 * that scrolled sideways once hid the end of its sources at normal text on a
 * 320px phone, where main had shown them over the panel's margin; a box
 * compare can't see that, since clipping leaves every box where it was.
 *
 * No address is opened: every request is answered by createApp(db).dispatch.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { type Browser, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { closeBrowser, openSnapshot } from "./helpers";

const host = (scope: string) => {
  const site = Object.values(SITES).find((s) => s.scope === scope);
  if (!site) throw new Error(`no site for ${scope}`);
  return site.canonicalHost;
};
const UA = host("UA");
const HUB = host("ALL");
const AS = host("AS");

const cases: Array<readonly [string, string, number]> = [
  [UA, "/", 320],
  [UA, "/fleet/replay", 320],
  [UA, "/methodology", 320],
  [UA, "/live-tv", 320],
  [UA, "/chrome", 320],
  [UA, "/mcp", 320],
  [UA, "/install-rate", 320],
  [UA, "/route-planner/DCA/EWR", 320],
  [UA, "/no-such-page", 320],
  // These two overflowed only where the body falls back to a wide sans
  // (DejaVu Sans, on CI's runner), as did / and /chrome by a few px.
  [UA, "/how-to-check", 320],
  [HUB, "/chrome", 320],
  [HUB, "/", 320],
  [HUB, "/timeline", 320],
  [HUB, "/compare/alaska-vs-united", 320],
  [HUB, "/routes/SFO-HNL", 640],
  [HUB, "/airlines", 768],
  [AS, "/", 320],
  [AS, "/methodology", 320],
];

let browser: Browser;
let db: Database;
let app: ReturnType<typeof createApp>;

/** Opens a page answered by the app, at a width, and hands it to `read`. */
async function onPage<T>(
  host: string,
  path: string,
  width: number,
  read: (page: Page) => Promise<T>
): Promise<T> {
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
    return await read(page);
  } finally {
    await context.close();
  }
}

/** How far the page scrolls sideways, and what sticks out past the screen. */
function sideways(
  host: string,
  path: string,
  width: number
): Promise<{ over: number; past: string[] }> {
  return onPage(host, path, width, (page) =>
    page.evaluate(async () => {
      document.documentElement.style.fontSize = "200%";
      for (const d of document.querySelectorAll("details")) d.open = true;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const root = document.documentElement;
      const screen = root.clientWidth;
      const past: string[] = [];
      // The phone menu's links, or a row of cards, run on past the screen
      // inside a box that scrolls them; naming them would crowd out what
      // widens the page.
      const inScroller = (el: Element) => {
        for (let up = el.parentElement; up; up = up.parentElement) {
          if (getComputedStyle(up).overflowX !== "visible") return true;
        }
        return false;
      };
      for (const el of document.body.querySelectorAll("*")) {
        const right = el.getBoundingClientRect().right;
        const parent = el.parentElement?.getBoundingClientRect().right ?? 0;
        if (right > screen + 0.5 && parent <= screen + 0.5 && !inScroller(el) && past.length < 5) {
          const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
          past.push(`<${el.tagName.toLowerCase()}> "${text}" +${Math.round(right - screen)}px`);
        }
      }
      return { over: root.scrollWidth - screen, past };
    })
  );
}

/** Each cell of the hub's counts table, opened, that its text overflows, that
 * reaches past the table's frame, or that sits in a box that clips. */
function countsTableFaults(width: number, textSize: number): Promise<string[]> {
  return onPage(HUB, "/airlines", width, (page) =>
    page.evaluate(async (textSize) => {
      document.documentElement.style.fontSize = `${textSize}%`;
      const table = document.querySelector("[data-count-table] table");
      if (!table?.parentElement) return ["no counts table"];
      (table.closest("details") as HTMLDetailsElement).open = true;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const frame = table.parentElement;
      const edge = frame.getBoundingClientRect().right;
      const faults: string[] = [];
      for (let box: Element | null = frame; box && box !== document.body; box = box.parentElement) {
        if (getComputedStyle(box).overflowX !== "visible" && box.scrollWidth > box.clientWidth) {
          faults.push(
            `<${box.tagName.toLowerCase()}> clips ${box.scrollWidth - box.clientWidth}px`
          );
        }
      }
      for (const cell of table.querySelectorAll("td, th")) {
        // Stacked rows keep their headings for screen readers only, in a 1px box.
        const head = cell.closest("thead");
        if (head && getComputedStyle(head).position === "absolute") continue;
        if (getComputedStyle(cell).display === "none") continue;
        const text = (cell.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 30);
        if (cell.scrollWidth > cell.clientWidth + 1) {
          faults.push(`"${text}" overflows its cell by ${cell.scrollWidth - cell.clientWidth}px`);
        }
        const right = cell.getBoundingClientRect().right;
        if (right > edge + 0.5)
          faults.push(`"${text}" ends ${Math.round(right - edge)}px past the frame`);
      }
      return faults;
    }, textSize)
  );
}

// 320px at normal text is the case that clipped; the rest are where the
// "Whose figure" column comes and goes, and where the table stacks.
const countsTableCases: Array<readonly [number, number]> = [
  [320, 100],
  [360, 100],
  [414, 100],
  [640, 100],
  [1280, 100],
  [640, 150],
  [768, 175],
  [640, 175],
  [768, 200],
  [320, 200],
];

browserDescribe(import.meta.path, NO_CHROMIUM, "pages at twice the text size", () => {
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

  test.each(cases)(
    "%s%s at %ipx: nothing scrolls sideways",
    async (host, path, width) => {
      const { over, past } = await sideways(host, path, width);
      // What sticks out is in the diff, so a failure says where to look;
      // something past the screen inside a box that scrolls is no fault.
      expect({ over, past: over > 0 ? past : [] }).toEqual({ over: 0, past: [] });
    },
    30_000
  );

  test.each(countsTableCases)(
    "hub /airlines counts table at %ipx, text at %i percent: every cell shows whole",
    async (width, textSize) => {
      expect(await countsTableFaults(width, textSize)).toEqual([]);
    },
    30_000
  );
});
