/**
 * The planner's form in Chromium, on the page this process serves.
 *
 * Four small faults that only a browser shows: where a list lies, what a
 * finger's drag sends, what a dragged mouse never sends, and what a screen
 * reader's status line holds when the answer lands.
 *
 * No address is opened. Every request the page makes is answered here by
 * createApp(db).dispatch, a request for any other host is refused, and the
 * browser itself resolves no name. Each call has a deadline.
 *
 * Chromium comes from Playwright's own install (`bun run install-browser`),
 * or from EXTENSION_TEST_CHROMIUM. CI installs it; a machine without one
 * skips, and says so.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Browser, type BrowserContext, type Page, chromium } from "playwright";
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
      "no Chromium for tests/planner-in-browser.test.ts: install Playwright's browser"
    );
  }
  console.warn(
    "SKIPPED tests/planner-in-browser.test.ts: no Chromium. Run `bun run install-browser`, or set EXTENSION_TEST_CHROMIUM."
  );
}

const HOST = SITES.united.canonicalHost;
/** Pictures of each flow go here when set; the suite itself takes none. */
const SHOTS = process.env.PLANNER_SHOTS;

const PHONE = { width: 390, height: 844, touch: true };
const NARROW_WINDOW = { width: 390, height: 844, touch: false };
const AT_SM = { width: 640, height: 900, touch: false };
const DESKTOP = { width: 1280, height: 900, touch: false };
type Screen = typeof PHONE;

let browser: Browser;
let db: Database;
let app: ReturnType<typeof createApp>;

interface Opened {
  page: Page;
  context: BrowserContext;
  /** Clicks or taps the middle of the element, as the screen's pointer does. */
  press(selector: string): Promise<void>;
  /** Puts the text in the box by its keys, replacing what it held. */
  type(selector: string, text: string): Promise<void>;
  shot(name: string): Promise<void>;
}

/** The planner at `screen`, its plan call held for `holdMs` before it is answered. */
async function open(screen: Screen, holdMs = 0): Promise<Opened> {
  const context = await browser.newContext({
    viewport: { width: screen.width, height: screen.height },
    hasTouch: screen.touch,
    isMobile: screen.touch,
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.host !== HOST) return route.abort();
    if (url.pathname === "/api/plan-route" && holdMs) await Bun.sleep(holdMs);
    const res = await app.dispatch(
      new Request(`http://x${url.pathname}${url.search}`, { headers: { Host: HOST } })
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
  await page.goto(`http://${HOST}/route-planner`, { waitUntil: "load" });
  const middle = async (selector: string) => {
    const el = page.locator(selector).first();
    await el.scrollIntoViewIfNeeded();
    const b = await el.boundingBox();
    if (!b) throw new Error(`not on the page: ${selector}`);
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  };
  const press = async (selector: string) => {
    const at = await middle(selector);
    if (screen.touch) await page.touchscreen.tap(at.x, at.y);
    else await page.mouse.click(at.x, at.y);
    await page.waitForTimeout(150);
  };
  return {
    page,
    context,
    press,
    type: async (selector, text) => {
      await press(selector);
      await page.keyboard.press("Control+a");
      await page.keyboard.type(text, { delay: 20 });
      await page.waitForFunction(
        () => typeof (window as { attachAirportBox?: unknown }).attachAirportBox === "function"
      );
      await page.waitForTimeout(150);
    },
    shot: async (name) => {
      if (!SHOTS) return;
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, `${name}.png`), timeout: 5_000 });
    },
  };
}

const listOpen = (page: Page, box: "origin" | "destination") =>
  page.evaluate((id) => !document.getElementById(`${id}-list`)?.hidden, box);

/** Top of the answer on the screen: the nonstop board when it has rows, else the plan. */
const answerTop = (page: Page) =>
  page.evaluate(() => {
    const board = document.getElementById("route-flights");
    const out = document.getElementById("route-results");
    const shown = board?.childElementCount ? board : out;
    return Math.round(shown?.getBoundingClientRect().top ?? Number.NaN);
  });

const statusLine = (page: Page) =>
  page.evaluate(() => document.getElementById("airport-status")?.textContent ?? null);

describe.skipIf(!CHROMIUM)("the planner's form in a browser", () => {
  beforeAll(async () => {
    db = openSnapshot();
    app = createApp(db);
    browser = await chromium.launch({
      executablePath: CHROMIUM ?? undefined,
      timeout: 30_000,
      // Belt and braces: a request that slipped past the route would find no host.
      args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
    });
  }, 40_000);

  afterAll(async () => {
    await closeBrowser(browser);
    db?.close();
  });

  const flow = (name: string, body: () => Promise<void>) => test(name, body, 30_000);

  flow(
    "a mouse drag that ends with no click leaves no press behind: Tab still closes the list",
    async () => {
      const t = await open(NARROW_WINDOW);
      try {
        await t.type("#destination", "lax");
        await t.page.keyboard.press("Escape");
        await t.type("#origin", "san");
        expect(await listOpen(t.page, "origin")).toBe(true);
        // Pressed on a link, dragged off it: Chromium starts a drag, and sends
        // neither the mouseup nor the click.
        const under = t.page.locator("#route-results ~ * a[href]").first();
        await under.scrollIntoViewIfNeeded();
        const link = await under.boundingBox();
        if (!link) throw new Error("no link under the form");
        await t.page.evaluate(() => {
          const w = window as unknown as { __sent: string[] };
          w.__sent = [];
          for (const type of ["mousedown", "mouseup", "click", "dragstart"]) {
            addEventListener(type, () => w.__sent.push(type), true);
          }
        });
        const x = link.x + Math.min(link.width / 2, 60);
        const y = link.y + link.height / 2;
        await t.page.mouse.move(x, y);
        await t.page.mouse.down();
        await t.page.mouse.move(x + 30, y + 60, { steps: 6 });
        await t.page.waitForTimeout(100);
        await t.page.mouse.up();
        await t.page.waitForTimeout(300);
        // The press this flow is about: without it the test would prove nothing.
        expect(
          await t.page.evaluate(() => (window as unknown as { __sent: string[] }).__sent)
        ).toEqual(["mousedown", "dragstart"]);
        await t.page.focus("#origin");
        await t.page.keyboard.press("Control+a");
        await t.page.keyboard.type("san", { delay: 20 });
        await t.page.waitForTimeout(200);
        expect(await listOpen(t.page, "origin")).toBe(true);
        await t.page.keyboard.press("Tab");
        await t.page.waitForTimeout(200);
        await t.shot("1-drag-then-tab-390");
        expect(await listOpen(t.page, "origin")).toBe(false);
      } finally {
        await t.context.close();
      }
    }
  );

  flow(
    "a finger scroll begun on the form is no return to it: the late answer is still brought up",
    async () => {
      const t = await open(PHONE, 1_500);
      try {
        await t.type("#origin", "sea");
        await t.page.keyboard.press("Escape");
        await t.type("#destination", "sfo");
        await t.page.keyboard.press("Escape");
        await t.press('#route-form [type="submit"]');
        const from = await t.page.locator("#origin").boundingBox();
        if (!from) throw new Error("no From box");
        const cdp = await t.context.newCDPSession(t.page);
        await cdp.send("Input.synthesizeScrollGesture", {
          x: from.x + from.width / 2,
          y: from.y + from.height / 2,
          yDistance: -40,
          gestureSourceType: "touch",
          speed: 800,
        });
        await t.page.waitForTimeout(2_500);
        await t.shot("2-finger-scroll-390");
        // Left where the visitor's own scroll put it, it sat at 747 of 844.
        expect(await answerTop(t.page)).toBeLessThan(PHONE.height * 0.25);
      } finally {
        await t.context.close();
      }
    }
  );

  flow("a tap into a box while the answer is out still keeps the page still", async () => {
    const t = await open(PHONE, 1_500);
    try {
      await t.type("#origin", "sea");
      await t.page.keyboard.press("Escape");
      await t.type("#destination", "sfo");
      await t.page.keyboard.press("Escape");
      await t.press('#route-form [type="submit"]');
      await t.press("#origin");
      const before = await t.page.locator("#origin").boundingBox();
      await t.page.waitForTimeout(2_500);
      const after = await t.page.locator("#origin").boundingBox();
      expect(after?.y).toBe(before?.y as number);
    } finally {
      await t.context.close();
    }
  });

  for (const screen of [PHONE, DESKTOP]) {
    flow(`the status line says the answer has come (${screen.width} wide)`, async () => {
      const t = await open(screen, 600);
      try {
        await t.type("#origin", "sea");
        await t.page.keyboard.press("Escape");
        await t.type("#destination", "sfo");
        await t.page.keyboard.press("Escape");
        await t.press('#route-form [type="submit"]');
        await t.page.waitForTimeout(200);
        // The status line is in the page before the answer: a region that
        // arrives with its text is not spoken.
        expect(
          await t.page.evaluate(() => {
            const s = document.getElementById("airport-status");
            return s?.getAttribute("role") === "status" && s.getClientRects().length > 0;
          })
        ).toBe(true);
        await t.page.waitForTimeout(1_500);
        await t.shot(`3-status-line-${screen.width}`);
        const said = await statusLine(t.page);
        expect(said).toMatch(/SEA/);
        expect(said).toMatch(/SFO/);
      } finally {
        await t.context.close();
      }
    });
  }

  for (const screen of [AT_SM, DESKTOP]) {
    for (const [box, other] of [
      ["origin", "destination"],
      ["destination", "origin"],
    ] as const) {
      flow(
        `the open ${box} list leaves the search button free (${screen.width} wide)`,
        async () => {
          const t = await open(screen);
          try {
            await t.type(`#${other}`, "lax");
            await t.page.keyboard.press("Escape");
            await t.type(`#${box}`, "san");
            expect(await listOpen(t.page, box)).toBe(true);
            await t.shot(`4-${box}-list-and-button-${screen.width}`);
            // What a press would land on, at both ends of the button and its middle.
            const hits = await t.page.evaluate(() => {
              const button = document.querySelector('#route-form [type="submit"]');
              const b = button?.getBoundingClientRect();
              if (!button || !b) return [];
              return [b.left + 10, b.left + b.width / 2, b.right - 10].map((x) => {
                const at = document.elementFromPoint(x, b.top + b.height / 2);
                return button.contains(at) ? "button" : (at?.closest("[id]")?.id ?? "?");
              });
            });
            expect(hits).toEqual(["button", "button", "button"]);
            // The press the earlier looks made: 60 px in from the button's left.
            const b = await t.page.locator('#route-form [type="submit"]').boundingBox();
            if (!b) throw new Error("no search button");
            await t.page.mouse.click(b.x + Math.min(60, b.width / 2), b.y + b.height / 2);
            await t.page.waitForTimeout(800);
            const sent = new URL(t.page.url()).searchParams;
            expect([sent.get(box), sent.get(other)]).toEqual(["SAN", "LAX"]);
          } finally {
            await t.context.close();
          }
        }
      );
    }
  }
});
