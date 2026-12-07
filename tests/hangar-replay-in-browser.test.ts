/**
 * The hangar's replay on United's fleet list, in Chromium, on a phone: Play,
 * the slider, the end on today's count, Done, reduced motion's month steps,
 * a data import's day marked and held, and the two counts the page sends, as
 * the server counts them.
 *
 * Served on a loopback port by createApp(db).dispatch, as
 * tests/fleet-hangar-in-browser.test.ts does; no other host is reachable.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { type Browser, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import {
  HANGAR_REPLAY_DATA_ID,
  type HangarReplayData,
  REPLAY_PATH,
  litThrough,
  playEnd,
  replayDate,
  spanDays,
} from "../src/client/hangar-replay";
import { HANGAR_ID } from "../src/client/view-count";
import { type ReplayYear, replayYear } from "../src/components/fleet/replay";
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
    throw new Error("no Chromium for tests/hangar-replay-in-browser.test.ts");
  }
  console.warn("SKIPPED tests/hangar-replay-in-browser.test.ts: no Chromium.");
}

const PERSON =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const PHONE = { width: 375, height: 548 };
const DAY_MS = 86_400_000;
/** One day takes this many listings at once, as an import does. */
const IMPORTED = 120;
const IMPORT_DAY = new Date(Date.now() - 200 * DAY_MS).toISOString().slice(0, 10);

let db: Database;
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let origin = "";

const spy = spyOn(metrics, "increment");
afterAll(() => spy.mockRestore());
const plays = () =>
  spy.mock.calls
    .filter(([n]) => n === COUNTERS.HANGAR_REPLAY)
    .map(([, tags]) => (tags as Record<string, unknown>).action);

async function open(
  reducedMotion: "reduce" | "no-preference" = "no-preference",
  path = "/fleet",
  rewrite?: (html: string) => string
) {
  const context = await browser.newContext({
    viewport: PHONE,
    hasTouch: true,
    isMobile: true,
    serviceWorkers: "block",
    reducedMotion,
  });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  await context.route(
    (url) => url.hostname !== "127.0.0.1",
    (route) => route.abort()
  );
  if (rewrite) {
    await context.route(`${origin}${path}`, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: rewrite(await response.text()) });
    });
  }
  const page = await context.newPage();
  await page.goto(`${origin}${path}`, { waitUntil: "load" });
  if (path === "/fleet") {
    await page.evaluate((id) => document.getElementById(id)?.scrollIntoView(), HANGAR_ID);
  }
  return { page, close: () => context.close() };
}

const state = (page: Page) =>
  page.evaluate((id) => {
    const q = (s: string) => document.querySelector<HTMLElement>(s);
    const hangar = document.getElementById(id);
    const grid = hangar?.querySelector(".fam-container");
    return {
      shown: !q(".js-replay")?.hidden,
      replaying: !!grid?.classList.contains("replaying"),
      lit: grid?.querySelectorAll(".replay-lit").length ?? -1,
      starlinkSquares:
        grid?.querySelectorAll(".fam-grid > a.wifi-starlink, .fam-grid > a.wifi-starlink-listed")
          .length ?? -1,
      count: q(".js-replay-count")?.textContent ?? "",
      date: q(".js-replay-date")?.textContent ?? "",
      noun: q(".js-replay-noun")?.textContent ?? "",
      importNote: q(".js-replay-import")?.hidden ? "" : (q(".js-replay-import")?.textContent ?? ""),
      onImport: !!q(".js-replay-import")?.classList.contains("is-import"),
      label: q(".js-replay-label")?.textContent ?? "",
      done: !q(".js-replay-done")?.hidden,
      scrub: Number((q(".js-replay-scrub") as HTMLInputElement | null)?.value),
      max: Number((q(".js-replay-scrub") as HTMLInputElement | null)?.max),
      blockFigure: q(".js-fam-replay")?.textContent ?? "",
      blockFigureShown: q(".js-fam-replay")
        ? getComputedStyle(q(".js-fam-replay") as Element).display !== "none"
        : false,
    };
  }, HANGAR_ID);

describe.skipIf(!CHROMIUM)("the hangar's replay in a browser", () => {
  beforeAll(async () => {
    db = makeFreshDb();
    seedFullFleet(db);
    // Spread the listing days over the 400 days to today, tail by tail.
    const tails = db
      .query("SELECT TailNumber AS t FROM starlink_planes WHERE airline = 'UA' ORDER BY t")
      .all() as Array<{ t: string }>;
    const set = db.query("UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = ?");
    tails.forEach(({ t }, i) => {
      const back = Math.floor(((tails.length - i) * 400) / tails.length);
      set.run(new Date(Date.now() - back * DAY_MS).toISOString().slice(0, 10), t);
    });
    for (const { t } of tails.slice(300, 300 + IMPORTED)) set.run(IMPORT_DAY, t);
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

  afterAll(async () => {
    await closeBrowser(browser);
    server?.stop(true);
    db?.close();
  });
  afterEach(() => spy.mockClear());

  const flow = (name: string, body: () => Promise<void>) => test(name, body, 30_000);

  flow("shown by the script, at today's count, and the squares as they are", async () => {
    const t = await open();
    try {
      const s = await state(t.page);
      expect(s.shown).toBe(true);
      expect(s.replaying).toBe(false);
      expect(s.date).toBe("Today");
      expect(s.count).toBe(s.starlinkSquares.toLocaleString("en-US"));
      expect(s.scrub).toBe(s.max);
      expect(s.blockFigureShown).toBe(false);
    } finally {
      await t.close();
    }
  });

  flow("Play starts from no plane lit and is counted once", async () => {
    const t = await open();
    try {
      await t.page.click(".js-replay-play");
      await t.page.waitForTimeout(150);
      const s = await state(t.page);
      expect(s.replaying).toBe(true);
      expect(s.label).toBe("Pause");
      expect(s.lit).toBeLessThan(s.starlinkSquares / 4);
      expect(s.blockFigureShown).toBe(true);
      expect(s.blockFigure).toMatch(/^\d+\/\d+$/);
      // Paused, then played on: the same replay, not a second start.
      await t.page.click(".js-replay-play");
      expect((await state(t.page)).label).toBe("Play");
      await t.page.click(".js-replay-play");
      await t.page.waitForTimeout(400);
      expect(plays()).toEqual(["started"]);
    } finally {
      await t.close();
    }
  });

  flow("the slider jumps to a day; played on, it ends on today's count", async () => {
    const t = await open();
    try {
      const scrub = t.page.locator(".js-replay-scrub");
      const max = Number(await scrub.getAttribute("max"));
      await scrub.fill(String(Math.floor(max / 2)));
      const mid = await state(t.page);
      expect(mid.replaying).toBe(true);
      expect(mid.lit).toBeGreaterThan(0);
      expect(mid.lit).toBeLessThan(mid.starlinkSquares);
      expect(mid.date).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{4}$/);
      expect(mid.count).toBe(mid.lit.toLocaleString("en-US"));
      // A jump lights its squares without the pop: no flash of hundreds at once.
      const popping = await t.page.evaluate(
        () =>
          [...document.querySelectorAll(".replay-lit")].filter(
            (el) => getComputedStyle(el).animationName === "replay-pop"
          ).length
      );
      expect(popping).toBe(0);
      // A scrub is not a play: nothing was counted.
      await t.page.waitForTimeout(200);
      expect(plays()).toEqual([]);

      await scrub.fill(String(max - 10));
      await t.page.click(".js-replay-play");
      await t.page.waitForFunction(
        () => document.querySelector(".js-replay-label")?.textContent === "Replay",
        undefined,
        { timeout: 5_000 }
      );
      const end = await state(t.page);
      expect(end.date).toBe("Today");
      expect(end.lit).toBe(end.starlinkSquares);
      expect(end.count).toBe(end.starlinkSquares.toLocaleString("en-US"));
      await t.page.waitForTimeout(400);
      expect(plays()).toEqual(["finished"]);

      await t.page.click(".js-replay-done");
      const after = await state(t.page);
      expect(after.replaying).toBe(false);
      expect(after.lit).toBe(0);
      expect(after.done).toBe(false);
      expect(after.label).toBe("Play");
    } finally {
      await t.close();
    }
  });

  flow("an import's day: still to come before it, then Play holds on it, labelled", async () => {
    const t = await open();
    try {
      const marks = await t.page.locator(".hangar-replay-mark").count();
      expect(marks).toBe(1);
      const scrub = t.page.locator(".js-replay-scrub");
      await scrub.fill("10");
      const before = await state(t.page);
      expect(before.noun).toBe("listed");
      expect(before.importNote).toMatch(
        new RegExp(`^${IMPORTED} more come in a data import on [A-Z][a-z]{2} \\d{1,2}, \\d{4}$`)
      );
      expect(before.onImport).toBe(false);

      await scrub.fill("0");
      await t.page.click(".js-replay-play");
      await t.page.waitForFunction(
        () => document.querySelector(".js-replay-import")?.classList.contains("is-import"),
        undefined,
        { timeout: 10_000 }
      );
      const on = await state(t.page);
      expect(on.importNote).toBe(`Data import: ${IMPORTED} listed at once, fitted earlier`);
      expect(on.count).toBe(on.lit.toLocaleString("en-US"));
      // Held long enough to read: a second on, still that day.
      await t.page.waitForTimeout(1_000);
      const held = await state(t.page);
      expect(held.date).toBe(on.date);
      expect(held.onImport).toBe(true);
      expect(held.label).toBe("Pause");
      // Then on to today, on the hangar's own count.
      await t.page.waitForFunction(
        () => document.querySelector(".js-replay-label")?.textContent === "Replay",
        undefined,
        { timeout: 20_000 }
      );
      const end = await state(t.page);
      expect(end.date).toBe("Today");
      expect(end.noun).toBe("with Starlink");
      expect(end.importNote).toBe("");
      expect(end.lit).toBe(end.starlinkSquares);
      expect(end.count).toBe(end.starlinkSquares.toLocaleString("en-US"));
    } finally {
      await t.close();
    }
  });

  flow("with reduced motion, an import's day is a step of its own", async () => {
    const t = await open("reduce");
    try {
      const imp = Math.round(
        (Date.parse(IMPORT_DAY) -
          Date.parse(
            await t.page.evaluate(
              () =>
                (
                  JSON.parse(
                    document.getElementById("hangar-replay-data")?.textContent ?? "{}"
                  ) as { from: string }
                ).from
            )
          )) /
          DAY_MS
      );
      await t.page.locator(".js-replay-scrub").fill(String(imp - 1));
      await t.page.click(".js-replay-play");
      await t.page.waitForTimeout(1_200);
      const s = await state(t.page);
      expect(s.scrub).toBe(imp);
      expect(s.onImport).toBe(true);
      const animated = await t.page.evaluate(() => {
        const lit = document.querySelector(".replay-imported.replay-lit");
        return lit ? getComputedStyle(lit).animationName : "missing";
      });
      expect(animated).toBe("none");
    } finally {
      await t.close();
    }
  });

  flow("the replay's address opens on its year's first frame and waits for Play", async () => {
    for (const motion of ["no-preference", "reduce"] as const) {
      const t = await open(motion, REPLAY_PATH);
      try {
        const data = await t.page.evaluate(
          (id) => JSON.parse(document.getElementById(id)?.textContent ?? "{}") as HangarReplayData,
          HANGAR_REPLAY_DATA_ID
        );
        const year = replayYear(data) as ReplayYear;
        expect(data.cue).toBe(year.cue);
        // Scrolled to the hangar, the bar on the year's first frame, nothing moving.
        const bar = await t.page.locator(".js-replay").boundingBox();
        expect(bar?.y ?? -1).toBeGreaterThanOrEqual(0);
        expect(bar?.y ?? Number.POSITIVE_INFINITY).toBeLessThan(548);
        const first = await state(t.page);
        expect(first.replaying).toBe(true);
        expect(first.label).toBe("Play");
        expect(first.scrub).toBe(year.cue);
        expect(first.date).toBe(replayDate(data.from, year.cue));
        expect(first.count).toBe(year.atCue.toLocaleString("en-US"));
        expect(first.lit).toBe(year.atCue);
        await t.page.waitForTimeout(1_200);
        expect(await state(t.page)).toEqual(first);
        expect(plays()).toEqual([]);

        // Play goes on from that frame, counted apart from a play on /fleet.
        await t.page.click(".js-replay-play");
        await t.page.waitForTimeout(400);
        const on = await state(t.page);
        expect(on.label).toBe("Pause");
        expect(on.scrub).toBeGreaterThanOrEqual(year.cue);
        expect(plays()).toEqual(["linked"]);
      } finally {
        await t.close();
        spy.mockClear();
      }
    }
  });

  // January's address plays the year just ended: the server sets a stop on
  // Dec 31 only then, so the page here is today's with a stop written in.
  flow("with a stop, Play ends on the stop's count, not today's", async () => {
    for (const motion of ["no-preference", "reduce"] as const) {
      let stop = -1;
      const t = await open(motion, REPLAY_PATH, (html) =>
        html.replace(
          new RegExp(`(<script type="application/json" id="${HANGAR_REPLAY_DATA_ID}">)([^<]*)`),
          (_, open: string, json: string) => {
            const data = JSON.parse(json) as HangarReplayData;
            stop = spanDays(data.from, data.to) - 20;
            return `${open}${JSON.stringify({ ...data, stop })}`;
          }
        )
      );
      try {
        const data = await t.page.evaluate(
          (id) => JSON.parse(document.getElementById(id)?.textContent ?? "{}") as HangarReplayData,
          HANGAR_REPLAY_DATA_ID
        );
        expect(data.stop).toBe(stop);
        expect(stop).toBeGreaterThan(data.cue ?? 0);
        const dayAt = data.days.flatMap(([d, tails]) => tails.split(" ").map(() => d));
        await t.page.locator(".js-replay-scrub").fill(String(stop - 40));
        await t.page.click(".js-replay-play");
        await t.page.waitForFunction(
          () => document.querySelector(".js-replay-label")?.textContent === "Replay",
          null,
          { timeout: 10_000 }
        );
        const s = await state(t.page);
        expect(s.scrub).toBe(stop);
        expect(s.max).toBe(spanDays(data.from, data.to));
        expect(s.date).toBe(replayDate(data.from, stop));
        expect(s.noun).toBe("listed");
        expect(s.count).toBe(litThrough(dayAt, stop).toLocaleString("en-US"));
        expect(s.lit).toBe(litThrough(dayAt, stop));
        expect(s.lit).toBeLessThan(s.starlinkSquares);
        // Replay starts over and ends on the same frame.
        await t.page.click(".js-replay-play");
        await t.page.waitForTimeout(300);
        expect((await state(t.page)).scrub).toBeLessThan(stop);
      } finally {
        await t.close();
        spy.mockClear();
      }
    }
  });

  // The frame Play's press draws first, read before the next animation frame
  // or step can move it on.
  const pressPlay = (page: Page) =>
    page.evaluate(() => {
      document.querySelector<HTMLButtonElement>(".js-replay-play")?.click();
      return {
        scrub: Number(document.querySelector<HTMLInputElement>(".js-replay-scrub")?.value),
        count: document.querySelector(".js-replay-count")?.textContent ?? "",
        lit: document.querySelectorAll(".replay-lit").length,
      };
    });
  const toEnd = async (page: Page, from: number) => {
    await page.locator(".js-replay-scrub").fill(String(from));
    await page.click(".js-replay-play");
    await page.waitForFunction(
      () => document.querySelector(".js-replay-label")?.textContent === "Replay",
      null,
      { timeout: 10_000 }
    );
  };
  const withStop = (html: string) =>
    html.replace(
      new RegExp(`(<script type="application/json" id="${HANGAR_REPLAY_DATA_ID}">)([^<]*)`),
      (_, open: string, json: string) => {
        const data = JSON.parse(json) as HangarReplayData;
        return `${open}${JSON.stringify({ ...data, stop: spanDays(data.from, data.to) - 20 })}`;
      }
    );

  // A second play from the shared link tells the year's story again, from
  // Jan 1, not from the first listing a year before it. A stop written in
  // stands for January's page, which plays the year just ended to Dec 31.
  test("the replay's address: Replay starts over on the year's first frame and ends where Play did", async () => {
    for (const motion of ["no-preference", "reduce"] as const) {
      for (const injectStop of [false, true]) {
        const t = await open(motion, REPLAY_PATH, injectStop ? withStop : undefined);
        try {
          const data = await t.page.evaluate(
            (id) =>
              JSON.parse(document.getElementById(id)?.textContent ?? "{}") as HangarReplayData,
            HANGAR_REPLAY_DATA_ID
          );
          const y = replayYear(data) as ReplayYear;
          const cue = data.cue ?? -1;
          const end = playEnd(data);
          const dayAt = data.days.flatMap(([d, tails]) => tails.split(" ").map(() => d));
          const where = `${motion}, ${data.stop === undefined ? "to today" : "with a stop"}`;
          expect(cue, where).toBe(y.cue);
          expect(cue, where).toBeGreaterThan(0);

          await toEnd(t.page, end - 5);
          expect((await state(t.page)).scrub, where).toBe(end);
          const again = await pressPlay(t.page);
          expect(again.scrub, where).toBe(cue);
          expect(again.count, where).toBe(y.atCue.toLocaleString("en-US"));
          expect(again.lit, where).toBe(y.atCue);

          // Played through once, January's in full: the same last frame.
          if (data.stop !== undefined) {
            await t.page.waitForFunction(
              () => document.querySelector(".js-replay-label")?.textContent === "Replay",
              null,
              { timeout: 25_000 }
            );
            const s = await state(t.page);
            expect(s.scrub, where).toBe(end);
            expect(s.lit, where).toBe(litThrough(dayAt, end));
          }

          // Done, then Play: the year again, as the link opened it.
          await t.page.click(".js-replay-done");
          expect((await pressPlay(t.page)).scrub, where).toBe(cue);
          expect(plays(), where).toEqual(["finished", "linked"]);
        } finally {
          await t.close();
          spy.mockClear();
        }
      }
    }
  }, 90_000);

  flow("/fleet: Replay starts over on the first listing, as Play does", async () => {
    for (const motion of ["no-preference", "reduce"] as const) {
      const t = await open(motion);
      try {
        const first = await pressPlay(t.page);
        expect(first.scrub, motion).toBe(0);
        await toEnd(t.page, (await state(t.page)).max - 5);
        const again = await pressPlay(t.page);
        expect(again.scrub, motion).toBe(0);
        expect(again.lit, motion).toBe(first.lit);
      } finally {
        await t.close();
        spy.mockClear();
      }
    }
  });

  flow("with reduced motion, Play steps a month at a time", async () => {
    const t = await open("reduce");
    try {
      await t.page.click(".js-replay-play");
      await t.page.waitForTimeout(2_100);
      const s = await state(t.page);
      expect(s.replaying).toBe(true);
      expect(s.date).toMatch(/^[A-Z][a-z]{2} 1, \d{4}$/);
      const animated = await t.page.evaluate(() => {
        const lit = document.querySelector(".replay-lit");
        return lit ? getComputedStyle(lit).animationName : "none";
      });
      expect(animated).toBe("none");
    } finally {
      await t.close();
    }
  });
});
