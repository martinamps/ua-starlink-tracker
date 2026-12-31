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
import { type Browser, type Page, chromium } from "playwright";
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
async function onHub<T>(width: number, look: (page: Page) => Promise<T>): Promise<T> {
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
    return await look(page);
  } finally {
    await context.close();
  }
}

async function rosterFaults(width: number): Promise<Record<number, string[]>> {
  return onHub(width, async (page) => {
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
  });
}

/** At one width and text size, what reads wrong though nothing is cut off:
 * the tracker link's arrow alone on a line, a stage pill drawn as strips of
 * highlight (an inline span on several lines) or on more lines than `lines`,
 * a heading hidden while the column shows, and a stacked count or date with
 * nothing to say what it is. With `lines` 1, a pill whose one line is wider
 * than its column may take two: whether it fits rests on the font, and the
 * page's is the reader's own sans-serif (CI's is DejaVu Sans, wider than
 * Inter). */
async function blemishes(
  width: number,
  size: number,
  { lines, columns }: { lines: number; columns?: string[] }
): Promise<string[]> {
  return onHub(width, (page) =>
    page.evaluate(
      async ({ size, lines, columns }) => {
        document.documentElement.style.fontSize = `${size}%`;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const out: string[] = [];
        const shown = (el: Element) => el.getBoundingClientRect().width > 0;
        const lineTops = (el: Element) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
        };
        // Measured on a copy outside the table, which a pill held to one line
        // would widen.
        const fitsOneLine = (pill: Element) => {
          const box = pill.parentElement as HTMLElement;
          const style = getComputedStyle(box);
          const room =
            box.clientWidth -
            Number.parseFloat(style.paddingLeft) -
            Number.parseFloat(style.paddingRight);
          const copy = pill.cloneNode(true) as HTMLElement;
          copy.style.position = "absolute";
          copy.style.visibility = "hidden";
          copy.style.whiteSpace = "nowrap";
          copy.style.maxWidth = "none";
          document.body.append(copy);
          const need = copy.getBoundingClientRect().width;
          copy.remove();
          return need <= room + 0.5;
        };
        const tables = [...document.querySelectorAll("main section table")].filter(
          (t) => !t.closest("[data-count-table]")
        );
        for (const table of tables) {
          const title = (table.closest("section")?.querySelector("h2")?.textContent ?? "?").trim();
          const heads = [...table.querySelectorAll("thead th")];
          const stacked =
            getComputedStyle(table.querySelector("thead") as Element).position === "absolute";
          if (title === "Tracked here" && columns) {
            for (const name of columns) {
              const th = heads.find((h) => h.textContent?.trim() === name);
              if (!th || getComputedStyle(th).display === "none")
                out.push(`${title}: no ${name} column`);
            }
          }
          for (const a of table.querySelectorAll("a")) {
            const words = (a.textContent ?? "").trim();
            if (!words.endsWith("→")) continue;
            const node = [...a.childNodes].find((n) => n.textContent?.includes("→")) as Text;
            const at = node.data.indexOf("→");
            const arrow = document.createRange();
            arrow.setStart(node, at);
            arrow.setEnd(node, at + 1);
            const before = document.createRange();
            before.setStart(node, at - 2);
            before.setEnd(node, at - 1);
            if (arrow.getBoundingClientRect().top > before.getBoundingClientRect().top + 2)
              out.push(`${title}: "${words}" has its arrow alone on a line`);
          }
          for (const pill of table.querySelectorAll("td span[style]")) {
            if (!shown(pill)) continue;
            const label = (pill.textContent ?? "").trim();
            if (pill.getClientRects().length > 1)
              out.push(
                `${title}: "${label}" is ${pill.getClientRects().length} strips, not one pill`
              );
            const n = lineTops(pill);
            const allowed = lines === 1 && !fitsOneLine(pill) ? 2 : lines;
            if (n > allowed) out.push(`${title}: "${label}" takes ${n} lines`);
          }
          if (!stacked) continue;
          for (const row of table.querySelectorAll("tbody tr")) {
            [...row.querySelectorAll("td")].forEach((td, i) => {
              if (i === 0 || !shown(td) || td.querySelector("[data-row-date-label]")) return;
              const label = getComputedStyle(td, "::before").content;
              if (!label || label === "none" || label === "normal")
                out.push(`${title}: a stacked ${heads[i]?.textContent?.trim()} shows no heading`);
            });
          }
        }
        return [...new Set(out)];
      },
      { size, lines, columns }
    )
  );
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
  }, 40_000);

  test.each(WIDTHS)(
    "at %ipx, text at 100-200 percent: every roster cell shows whole, nothing scrolls",
    async (width) => {
      const faults = await rosterFaults(width);
      expect(faults).toEqual(Object.fromEntries(TEXT_SIZES.map((s) => [s, []])));
    },
    60_000
  );

  // Phones most readers use: at the default text the rosters read as they did
  // before the fit, each stage pill and tracker link on one line, wherever
  // that line fits. A long one that fits at 360px in Inter may not in DejaVu
  // Sans: there it takes two lines rather than push the date past the frame.
  test.each([360, 375, 390])(
    "at %ipx, default text: every pill and tracker link keeps one line where it fits",
    async (width) => {
      expect(await blemishes(width, 100, { lines: 1 })).toEqual([]);
    },
    30_000
  );

  // Wider, a pill may break before its scope ("Complete" over "(first 8
  // 787s)"), but as one box of two lines, never strips of highlight.
  test.each([320, 640, 1024, 1280])(
    "at %ipx, default text: a stage pill is one box of at most two lines",
    async (width) => {
      expect(await blemishes(width, 100, { lines: 2 })).toEqual([]);
    },
    30_000
  );

  // A tablet at a larger text size has room for Tracked here's five columns
  // (about 20.5rem); they used to fold away with the rosters' (30rem).
  test.each([
    [640, 125],
    [768, 150],
    [1024, 200],
  ])(
    "at %ipx, text at %i percent: Tracked here keeps its method and 30-day columns",
    async (width, size) => {
      const columns = ["Status", "Method", "Last 30 days"];
      expect(await blemishes(width, size, { lines: 2, columns })).toEqual([]);
    },
    30_000
  );

  // Stacked rows hide the headings, so a count or date must carry its own.
  test.each([
    [320, 150],
    [390, 125],
    [280, 200],
  ])(
    "at %ipx, text at %i percent: each stacked count and date says what it is",
    async (width, size) => {
      expect(await blemishes(width, size, { lines: 9 })).toEqual([]);
    },
    30_000
  );
});
