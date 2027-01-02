/**
 * The year's play-back in Chromium, on a phone: Play and Pause, the chart and
 * the slider as one control, a plane's own card, the start by itself, reduced
 * motion, no script, 320 px and 200% text. Served on a loopback port by
 * createApp(db).dispatch; no other host is reachable. Times here are waits for
 * a state, never a measured speed.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { type Browser, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { setMeta } from "../src/database/database";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { YEAR, seedYear, yearRows } from "./fixtures/year";
import { closeBrowser, makeFreshDb } from "./helpers";

const PHONE = { width: 375, height: 700 };
const TOTAL = String(yearRows().length);

let db: Database;
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;

async function open(
  opts: {
    calm?: boolean;
    script?: boolean;
    width?: number;
    text?: number;
  } = {}
) {
  const context = await browser.newContext({
    viewport: { ...PHONE, width: opts.width ?? PHONE.width },
    hasTouch: true,
    isMobile: true,
    serviceWorkers: "block",
    reducedMotion: opts.calm === false ? "no-preference" : "reduce",
    javaScriptEnabled: opts.script !== false,
  });
  context.setDefaultTimeout(5_000);
  await context.route(
    (url) => url.hostname !== "127.0.0.1",
    (route) => route.abort()
  );
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.port}/timeline/${YEAR}`, { waitUntil: "load" });
  if (opts.text) {
    await page.addStyleTag({ content: `html { font-size: ${opts.text}% !important; }` });
  }
  return { page, errors, close: () => context.close() };
}

const state = (page: Page) =>
  page.evaluate(() => {
    const text = (name: string) => document.querySelector(`.js-year-${name}`)?.textContent ?? "";
    const scrub = document.querySelector<HTMLInputElement>(".js-year-scrub");
    const lit = [...document.querySelectorAll(".js-year-lit")];
    return {
      count: text("count"),
      date: text("date"),
      label: text("label"),
      note: text("note"),
      day: Number(scrub?.value),
      last: Number(scrub?.max),
      lit: String(lit.reduce((n, el) => n + Number(el.textContent), 0)),
      sideways: document.documentElement.scrollWidth - window.innerWidth,
    };
  });

const until = (page: Page, label: string) =>
  page.waitForFunction(
    (want) => document.querySelector(".js-year-label")?.textContent === want,
    label,
    { timeout: 10_000 }
  );

browserDescribe(import.meta.path, NO_CHROMIUM, "the year's play-back in a browser", () => {
  beforeAll(async () => {
    db = makeFreshDb();
    seedYear(db);
    setMeta(db, "lastUpdated", new Date().toISOString(), "UA");
    const app = createApp(db);
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.set("host", SITES.united.canonicalHost);
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.bytes();
        return app.dispatch(
          new Request(`http://x${url.pathname}${url.search}`, { method: req.method, headers, body })
        );
      },
    });
    browser = await chromium.launch({ executablePath: CHROMIUM ?? undefined, timeout: 30_000 });
  }, 60_000);

  afterAll(async () => {
    await closeBrowser(browser);
    server?.stop(true);
    db?.close();
  }, 40_000);

  test("the slider and the chart set the day, and every figure follows", async () => {
    const { page, errors, close } = await open();
    const end = await state(page);
    expect(end).toMatchObject({ count: TOTAL, lit: TOTAL, label: "Play", sideways: 0 });
    expect(end.day).toBe(end.last);

    await page.focus(".js-year-scrub");
    await page.keyboard.press("Home");
    expect(await state(page)).toMatchObject({ count: "273", lit: "273", day: 0 });
    expect((await state(page)).date).toStartWith("Jan 1");
    await page.keyboard.press("ArrowRight");
    expect((await state(page)).day).toBe(1);

    const box = await page.locator(".js-year-chart").boundingBox();
    if (!box) throw new Error("no chart");
    await page.mouse.move(box.x + box.width * 0.2, box.y + 20);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.5, box.y + 20, { steps: 4 });
    await page.mouse.up();
    const mid = await state(page);
    expect(mid.day).toBeGreaterThan(170);
    expect(mid.day).toBeLessThan(195);
    expect(mid.count).toBe(mid.lit);

    await page.keyboard.press("End");
    expect(await state(page)).toMatchObject({ count: TOTAL, lit: TOTAL });
    expect(errors).toEqual([]);
    await close();
  }, 30_000);

  test("a tapped plane names itself, with a link to its page", async () => {
    const { page, close } = await open();
    const block = page.locator(".js-year-ramp svg[data-type='0']");
    await block.scrollIntoViewIfNeeded();
    await block.tap({ position: { x: 4, y: 4 } });
    const link = page.locator(".js-year-tip a");
    const tail = await link.textContent();
    expect(tail).toMatch(/^N[0-9A-Z]+$/);
    expect(await link.getAttribute("href")).toBe(`/fleet/${tail}`);
    expect(await page.locator(".js-year-tip").textContent()).toContain("listed by Jan 1");
    await close();
  }, 30_000);

  test("reduced motion steps by month, flies nothing and never starts by itself", async () => {
    const { page, close } = await open();
    await page.waitForTimeout(1_600);
    expect(await state(page)).toMatchObject({ label: "Play", count: TOTAL });
    await page.click(".js-year-play");
    expect(await state(page)).toMatchObject({ label: "Pause", day: 0, count: "273" });
    await page.waitForFunction(
      () => document.querySelector(".js-year-count")?.textContent !== "273"
    );
    expect(await page.locator(".year-plane").count()).toBe(0);
    await page.click(".js-year-play");
    const held = await state(page);
    expect(held.label).toBe("Play");
    await page.waitForTimeout(1_300);
    expect(await state(page)).toEqual(held);
    await close();
  }, 30_000);

  test("with motion it starts once by itself, planes flying, and a drag stops it", async () => {
    const { page, errors, close } = await open({ calm: false });
    await until(page, "Pause");
    await page.waitForSelector(".year-plane", { state: "attached", timeout: 15_000 });
    await page.focus(".js-year-scrub");
    await page.keyboard.press("End");
    expect(await state(page)).toMatchObject({ count: TOTAL, lit: TOTAL, label: "Replay" });
    expect(await page.locator(".year-plane").count()).toBe(0);
    await page.waitForTimeout(1_500);
    expect((await state(page)).label).toBe("Replay");
    expect(errors).toEqual([]);
    await close();
  }, 40_000);

  test("without script the still and the table stand, and no dead control shows", async () => {
    const { page, close } = await open({ script: false });
    expect(await page.locator(".js-year-count").textContent()).toBe(TOTAL);
    expect(await page.locator(".js-year-play").isVisible()).toBe(false);
    expect(await page.locator(".js-year-scrub").isVisible()).toBe(false);
    expect(await page.locator(".js-year-ramp svg").first().isVisible()).toBe(true);
    expect(await page.locator("table tbody tr").count()).toBe(12);
    await close();
  }, 30_000);

  test("nothing runs off the side at 320 px, nor at 200% text", async () => {
    for (const opts of [{ width: 320 }, { text: 200 }]) {
      const { page, close } = await open(opts);
      expect((await state(page)).sideways, JSON.stringify(opts)).toBeLessThanOrEqual(0);
      await close();
    }
  }, 30_000);
});
