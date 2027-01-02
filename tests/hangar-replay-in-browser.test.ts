/**
 * The hangar's replay on United's fleet list, in Chromium, on a phone: Play,
 * the slider, the end on today's count, Done, reduced motion's month steps,
 * a data import's day marked and held, and the counts the page sends, as
 * the server counts them. The flows for a pressed Play open in a browser that
 * played the replay a moment ago, so it never starts on its own under them;
 * the start on its own has its flows at the end.
 *
 * Served on a loopback port by createApp(db).dispatch, as
 * tests/fleet-hangar-in-browser.test.ts does; no other host is reachable.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, expect, spyOn } from "bun:test";
import { type Browser, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import {
  AUTO_AGAIN_MS,
  AUTO_DWELL_MS,
  AUTO_SEEN_KEY,
  AUTO_SETTLE_MS,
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
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { seedFullFleet } from "./fixtures/full-fleet";
import { closeBrowser, makeFreshDb } from "./helpers";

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
  rewrite?: (html: string) => string,
  opts: {
    /** When this browser last played the replay, ms before now; null for never. */
    playedAgo?: number | null;
    viewport?: { width: number; height: number };
    /** Leave the hangar where the page puts it, rather than scroll to it. */
    stay?: boolean;
    scale?: number;
    /** Leave the page its own clock. Otherwise moveOn and playOnTo can move it:
     * it keeps real time, and a run that takes 20 s to watch is over in one. */
    ownClock?: boolean;
  } = {}
) {
  const desktop = (opts.viewport?.width ?? PHONE.width) >= 768;
  const context = await browser.newContext({
    viewport: opts.viewport ?? PHONE,
    hasTouch: !desktop,
    isMobile: !desktop,
    serviceWorkers: "block",
    reducedMotion,
  });
  const ago = opts.playedAgo === undefined ? 1_000 : opts.playedAgo;
  if (ago !== null) {
    // Timed by the browser's own clock, which a faked test clock may not move.
    await context.addInitScript(
      ([key, before]) => {
        if (!localStorage.getItem(key)) localStorage.setItem(key, String(Date.now() - before));
      },
      [AUTO_SEEN_KEY, ago] as const
    );
  }
  if (!opts.ownClock) await context.clock.install();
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
  if (opts.scale) {
    await page.evaluate((pct) => {
      document.documentElement.style.fontSize = `${pct}%`;
    }, opts.scale * 100);
  }
  if (path === "/fleet" && !opts.stay) {
    await page.evaluate((id) => document.getElementById(id)?.scrollIntoView(), HANGAR_ID);
  }
  return { page, close: () => context.close() };
}

/**
 * Moves the page's clock on by `ms`, firing every timer and animation
 * frame (one each 16 ms) that falls due on the way, in order.
 */
const moveOn = (page: Page, ms: number) => page.clock.runFor(ms);

/** Moves the page on until `there` holds in it, for at most `ms` on its clock. */
async function playOnTo(page: Page, there: () => boolean, ms: number): Promise<void> {
  for (let gone = 0; gone < ms; gone += 120) {
    if (await page.evaluate(there)) return;
    await moveOn(page, 120);
  }
  throw new Error(`not there ${ms} ms on: ${there}`);
}
const atReplay = () => document.querySelector(".js-replay-label")?.textContent === "Replay";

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

browserDescribe(import.meta.path, NO_CHROMIUM, "the hangar's replay in a browser", () => {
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
  }, 40_000);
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
      await playOnTo(
        t.page,
        () => !!document.querySelector(".js-replay-import")?.classList.contains("is-import"),
        10_000
      );
      const on = await state(t.page);
      expect(on.importNote).toBe(`Data import: ${IMPORTED} listed at once, fitted earlier`);
      expect(on.count).toBe(on.lit.toLocaleString("en-US"));
      // Held long enough to read: a second on, still that day.
      await moveOn(t.page, 1_000);
      const held = await state(t.page);
      expect(held.date).toBe(on.date);
      expect(held.onImport).toBe(true);
      expect(held.label).toBe("Pause");
      // Then on to today, on the hangar's own count.
      await playOnTo(t.page, atReplay, 20_000);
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
            await playOnTo(t.page, atReplay, 25_000);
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

  // The start on its own: what a reader who never presses Play sees.
  const label = (page: Page) =>
    page.evaluate(() => document.querySelector(".js-replay-label")?.textContent ?? "");
  const waitLabel = (page: Page, text: string, timeout: number) =>
    page.waitForFunction(
      (t) => document.querySelector(".js-replay-label")?.textContent === t,
      text,
      {
        timeout,
      }
    );
  const spoken = (page: Page) =>
    page.evaluate(() => document.querySelector(".js-replay-status")?.textContent ?? "");
  const toHangar = (page: Page) =>
    page.evaluate((id) => document.getElementById(id)?.scrollIntoView(), HANGAR_ID);
  /** Moves past the dwell, once the page has been told what is in view: a
   * clock moved before its observer speaks would find no wait to end. */
  const settleBeyondDwell = async (page: Page) => {
    await page.evaluate(
      (id) =>
        new Promise<void>((told) => {
          const grid = document.querySelector(`#${id} .fam-container`) as Element;
          const mine = new IntersectionObserver(() => {
            mine.disconnect();
            told();
          });
          mine.observe(grid);
        }),
      HANGAR_ID
    );
    await moveOn(page, AUTO_DWELL_MS + 1_000);
  };

  test("off screen at load, it waits; scrolled into view, it plays once on its own and hands the hangar back", async () => {
    // The one whole run on the browser's own clock and frames, start to end.
    const t = await open("no-preference", "/fleet", undefined, {
      playedAgo: null,
      stay: true,
      ownClock: true,
    });
    const settleBeyondDwell = (page: Page) => page.waitForTimeout(AUTO_DWELL_MS + 1_000);
    try {
      const grid = await t.page.locator(`#${HANGAR_ID} .fam-container`).boundingBox();
      expect(grid?.y ?? 0).toBeGreaterThan(PHONE.height);
      await settleBeyondDwell(t.page);
      expect((await state(t.page)).replaying).toBe(false);
      expect(plays()).toEqual([]);

      await toHangar(t.page);
      await waitLabel(t.page, "Pause", AUTO_DWELL_MS + 2_000);
      const going = await state(t.page);
      expect(going.replaying).toBe(true);
      expect(going.lit).toBeLessThan(going.starlinkSquares);
      // Done waits until the reader takes it over: unasked, the bar adds no line.
      expect(going.done).toBe(false);
      // Nothing said to a screen reader that nobody asked to hear.
      expect(await spoken(t.page)).toBe("");
      expect(
        await t.page.evaluate((k) => Date.now() - Number(localStorage.getItem(k)), AUTO_SEEN_KEY)
      ).toBeLessThan(60_000);

      // Through the import's hold to today, then the hangar as the page drew it.
      await t.page.waitForFunction(
        () =>
          document.querySelector(".js-replay-label")?.textContent === "Replay" &&
          !document.querySelector("#hangar .fam-container")?.classList.contains("replaying"),
        null,
        { timeout: 30_000 }
      );
      const after = await state(t.page);
      expect(after.lit).toBe(0);
      expect(after.done).toBe(false);
      expect(after.date).toBe("Today");
      expect(after.count).toBe(after.starlinkSquares.toLocaleString("en-US"));
      expect(await spoken(t.page)).toBe("");
      expect(plays()).toEqual(["auto", "autoend"]);
      // Focus stays where the reader had it.
      expect(
        await t.page.evaluate(() => document.activeElement?.classList.contains("js-replay-play"))
      ).toBe(false);

      // Replay pressed afterwards is a pressed Play from the first day.
      const again = await pressPlay(t.page);
      expect(again.scrub).toBe(0);
      await t.page.waitForTimeout(300);
      expect(plays()).toEqual(["auto", "autoend", "started"]);

      // Back another time: already played, so it waits for Play.
      spy.mockClear();
      await t.page.reload({ waitUntil: "load" });
      await toHangar(t.page);
      await settleBeyondDwell(t.page);
      expect((await state(t.page)).replaying).toBe(false);
      expect(await label(t.page)).toBe("Play");
      expect(plays()).toEqual([]);
    } finally {
      await t.close();
    }
  }, 90_000);

  flow("Pause, tapped, stops it: counted as stopped, never as a press of Play", async () => {
    const t = await open("no-preference", "/fleet", undefined, { playedAgo: null });
    try {
      await waitLabel(t.page, "Pause", AUTO_DWELL_MS + 2_000);
      // Named for what it does now, the glyph left out.
      expect(
        await t.page
          .getByRole("button", { name: "Pause the rollout, aircraft by aircraft", exact: true })
          .count()
      ).toBe(1);
      await t.page.tap(".js-replay-play");
      const paused = await state(t.page);
      expect(paused.label).toBe("Play");
      expect(paused.replaying).toBe(true);
      // Theirs now: Done is offered, as for a pressed Play.
      expect(paused.done).toBe(true);
      // Stopped by the reader, so now it is spoken.
      expect(await spoken(t.page)).toMatch(/aircraft (listed|with Starlink)\./);
      await moveOn(t.page, AUTO_SETTLE_MS);
      expect((await state(t.page)).scrub).toBe(paused.scrub);

      // Played on by hand to today: a pressed play that finished, and it stays.
      await toEnd(t.page, paused.max - 5);
      await moveOn(t.page, AUTO_SETTLE_MS + 300);
      const end = await state(t.page);
      expect(end.replaying).toBe(true);
      expect(end.done).toBe(true);
      expect(plays()).toEqual(["auto", "autostop", "finished"]);
    } finally {
      await t.close();
    }
  });

  flow(
    "never on its own with reduced motion, on the replay's address, or soon after a play",
    async () => {
      const cases = [
        { motion: "reduce", path: "/fleet", ago: null },
        { motion: "no-preference", path: REPLAY_PATH, ago: null },
        { motion: "no-preference", path: "/fleet", ago: AUTO_AGAIN_MS - DAY_MS },
      ] as const;
      for (const c of cases) {
        const t = await open(c.motion, c.path, undefined, { playedAgo: c.ago });
        const where = `${c.motion} ${c.path} ${c.ago}`;
        try {
          const first = await state(t.page);
          await settleBeyondDwell(t.page);
          expect(await state(t.page), where).toEqual(first);
          expect(first.label, where).toBe("Play");
          expect(plays(), where).toEqual([]);
        } finally {
          await t.close();
          spy.mockClear();
        }
      }
      // A month on, it plays on its own again.
      const t = await open("no-preference", "/fleet", undefined, {
        playedAgo: AUTO_AGAIN_MS + DAY_MS,
      });
      try {
        await waitLabel(t.page, "Pause", AUTO_DWELL_MS + 2_000);
        await t.page.waitForTimeout(300);
        expect(plays()).toEqual(["auto"]);
      } finally {
        await t.close();
      }
    }
  );

  flow(
    "at 320 px with text at 200%, a large phone and a desktop: no sideways scroll; Done hands it back",
    async () => {
      const screens = [
        { viewport: { width: 320, height: 568 }, scale: 2 },
        { viewport: { width: 412, height: 915 } },
        { viewport: { width: 1280, height: 800 } },
      ];
      for (const sc of screens) {
        const t = await open("no-preference", "/fleet", undefined, { playedAgo: null, ...sc });
        const where = `${sc.viewport.width}px${sc.scale ? " 200%" : ""}`;
        try {
          // At 200% text the bar, legend and note fill a small screen: the
          // squares themselves are what must come into view.
          await t.page.evaluate(
            (id) => document.querySelector(`#${id} .fam-container`)?.scrollIntoView(),
            HANGAR_ID
          );
          await waitLabel(t.page, "Pause", AUTO_DWELL_MS + 2_000);
          // A press of Pause, by mouse or by tap, pauses: the focus it brings is no second act.
          await t.page.click(".js-replay-play");
          expect(await label(t.page), where).toBe("Play");
          await t.page.waitForTimeout(300);
          expect(await label(t.page), where).toBe("Play");
          // Nothing of the hangar or its bar reaches past the screen's edge.
          // (The site's header is the header's own matter, not the replay's.)
          const past = await t.page.evaluate((id) => {
            const edge = document.documentElement.clientWidth + 0.5;
            return [...(document.getElementById(id)?.querySelectorAll("*") ?? [])]
              .filter((el) => el.getBoundingClientRect().right > edge)
              .map((el) => el.className);
          }, HANGAR_ID);
          expect(past, where).toEqual([]);
          const done = await t.page.locator(".js-replay-done").boundingBox();
          expect(done?.width ?? 0, where).toBeGreaterThan(0);
          await t.page.click(".js-replay-done");
          await t.page.waitForTimeout(300);
          const s = await state(t.page);
          expect(s.replaying, where).toBe(false);
          expect(s.label, where).toBe("Play");
          expect(plays(), where).toEqual(["auto", "autostop"]);
        } finally {
          await t.close();
          spy.mockClear();
        }
      }
    }
  );

  // Keyboard focus and the bar's size under an unasked run: the three
  // faults a separate check found in the first build of the start on its own.

  /** Tab from the last control before the bar, `n` times. */
  const tabIntoBar = async (page: Page, n: number) => {
    await page.evaluate(() => {
      const play = document.querySelector(".js-replay-play");
      const all = [...document.querySelectorAll<HTMLElement>("a[href], button, input, select")];
      const before = all
        .slice(0, all.indexOf(play as HTMLElement))
        .filter((el) => el.offsetParent !== null);
      before[before.length - 1]?.focus();
    });
    for (let i = 0; i < n; i++) await page.keyboard.press("Tab");
    return page.evaluate(() => document.activeElement?.className ?? "");
  };
  const valueTexts = async (page: Page, ms: number) => {
    const seen = new Set<string>();
    for (let at = 0; at <= ms; at += 100) {
      seen.add(
        await page.evaluate(
          () => document.querySelector(".js-replay-scrub")?.getAttribute("aria-valuetext") ?? ""
        )
      );
      await moveOn(page, 100);
    }
    return seen;
  };

  test("keyboard focus in the bar when an unasked run would end stays on a control", async () => {
    const t = await open("no-preference", "/fleet", undefined, { playedAgo: null });
    try {
      await waitLabel(t.page, "Pause", AUTO_DWELL_MS + 2_000);
      // Tab in, on past Play, to Done where it is offered.
      expect(await tabIntoBar(t.page, 1)).toContain("js-replay-play");
      expect(await tabIntoBar(t.page, 2)).toContain("js-replay-done");
      // Long enough for a run left to itself to end and hand the hangar back.
      await moveOn(t.page, 24_000);
      const focus = await t.page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        return {
          inBar: !!el?.closest(".js-replay"),
          shown: !!el && el.offsetParent !== null,
          tag: el?.tagName ?? "",
        };
      });
      expect(focus).toEqual({ inBar: true, shown: true, tag: "BUTTON" });
      expect(plays()).toEqual(["auto", "autostop"]);
    } finally {
      await t.close();
    }
  }, 45_000);

  flow(
    "keyboard focus in the bar: never starts under it, stops a run, and the slider's value holds",
    async () => {
      // On the slider before the squares come into view: it never starts.
      const before = await open("no-preference", "/fleet", undefined, {
        playedAgo: null,
        stay: true,
      });
      try {
        expect(await tabIntoBar(before.page, 2)).toContain("js-replay-scrub");
        await before.page.evaluate(
          (id) => document.querySelector(`#${id} .fam-container`)?.scrollIntoView(),
          HANGAR_ID
        );
        await settleBeyondDwell(before.page);
        const heard = await valueTexts(before.page, 1_500);
        expect(heard.size).toBe(1);
        expect((await state(before.page)).replaying).toBe(false);
        expect(await label(before.page)).toBe("Play");
        expect(plays()).toEqual([]);
      } finally {
        await before.close();
        spy.mockClear();
      }

      // Tabbed onto during a run: stopped where it was, spoken once, and the
      // slider reached next holds still under the reader.
      const during = await open("no-preference", "/fleet", undefined, { playedAgo: null });
      try {
        await waitLabel(during.page, "Pause", AUTO_DWELL_MS + 2_000);
        expect(await tabIntoBar(during.page, 1)).toContain("js-replay-play");
        expect(await label(during.page)).toBe("Play");
        expect(await spoken(during.page)).toMatch(/aircraft (listed|with Starlink)\./);
        await during.page.keyboard.press("Tab");
        await during.page.keyboard.press("Tab");
        expect(await during.page.evaluate(() => document.activeElement?.className ?? "")).toContain(
          "js-replay-scrub"
        );
        expect((await valueTexts(during.page, 1_500)).size).toBe(1);
        expect(plays()).toEqual(["auto", "autostop"]);
      } finally {
        await during.close();
      }
    }
  );

  test("unasked, the bar keeps its size and the squares hold still, on any screen", async () => {
    const screens = [
      { viewport: { width: 320, height: 568 }, scale: 2, whole: true },
      { viewport: { width: 320, height: 568 } },
      { viewport: { width: 320, height: 568 }, scale: 1.5 },
      { viewport: { width: 375, height: 667 }, scale: 1.25 },
      { viewport: { width: 412, height: 915 }, scale: 1.5 },
      { viewport: { width: 1280, height: 800 } },
    ];
    for (const sc of screens) {
      const t = await open("no-preference", "/fleet", undefined, {
        playedAgo: null,
        stay: true,
        viewport: sc.viewport,
        scale: sc.scale,
      });
      const where = `${sc.viewport.width}px${sc.scale ? ` ${sc.scale * 100}%` : ""}`;
      try {
        const measure = () =>
          t.page.evaluate((id) => {
            const bar = document.querySelector(".js-replay") as HTMLElement;
            const grid = document.querySelector(`#${id} .fam-container`) as HTMLElement;
            const date = document.querySelector(".js-replay-date") as HTMLElement;
            const squares = grid.querySelectorAll(".fam-grid > a");
            return {
              bar: Math.round(bar.getBoundingClientRect().height),
              grid: Math.round(grid.getBoundingClientRect().top),
              // The last square stands under every type's heading.
              last: Math.round(squares[squares.length - 1].getBoundingClientRect().top),
              replaying: grid.classList.contains("replaying"),
              date: date.textContent ?? "",
              cut: date.scrollWidth > date.clientWidth,
              line: !(document.querySelector(".js-replay-import") as HTMLElement).hidden,
            };
          }, HANGAR_ID);
        await t.page.evaluate(
          (id) => document.querySelector(`#${id} .fam-container`)?.scrollIntoView(),
          HANGAR_ID
        );
        const rest = await measure();
        await waitLabel(t.page, "Pause", AUTO_DWELL_MS + 2_000);
        const samples = [];
        for (let gone = 0; gone < (sc.whole ? 28_000 : 1_500); gone += 120) {
          const m = await measure();
          samples.push(m);
          if (sc.whole && samples.length > 3 && !m.replaying) break;
          await moveOn(t.page, 120);
        }
        for (const m of samples) {
          expect(
            { bar: m.bar, grid: m.grid, last: m.last, line: m.line, cut: m.cut },
            where
          ).toEqual({
            bar: rest.bar,
            grid: rest.grid,
            last: rest.last,
            line: false,
            cut: false,
          });
        }
        if (sc.whole) {
          // Played to the end and handed back, the import's day named on the
          // date's line, in fewer words where the full ones don't fit.
          expect(
            samples.some((m) => / · (data )?import$/.test(m.date)),
            where
          ).toBe(true);
          expect(samples[samples.length - 1].replaying, where).toBe(false);
          expect(plays(), where).toEqual(["auto", "autoend"]);
        }
      } finally {
        await t.close();
        spy.mockClear();
      }
    }
  }, 90_000);
  test("unasked, the type headings keep today's figures until the reader takes over", async () => {
    const t = await open("no-preference", "/fleet", undefined, {
      playedAgo: null,
      stay: true,
      viewport: { width: 320, height: 568 },
      scale: 2,
    });
    await t.page.evaluate(
      (id) => document.querySelector(`#${id} .fam-container`)?.scrollIntoView(),
      HANGAR_ID
    );
    const heads = () =>
      t.page.evaluate((id) => {
        const head = document.querySelector(`#${id} .fam-title`) as HTMLElement;
        const today = head.querySelector(".fam-figure") as HTMLElement;
        const running = head.querySelector(".js-fam-replay") as HTMLElement;
        return {
          today: today.offsetParent !== null,
          running: running.offsetParent !== null,
          text: running.textContent ?? "",
        };
      }, HANGAR_ID);
    try {
      await waitLabel(t.page, "Pause", AUTO_DWELL_MS + 2_000);
      await t.page.waitForTimeout(800);
      expect(await heads()).toMatchObject({ today: true, running: false });
      await t.page.locator(".js-replay-play").click();
      const theirs = await heads();
      expect(theirs).toMatchObject({ today: false, running: true });
      expect(theirs.text).toMatch(/^[\d,]+\/[\d,]+$/);
      expect(await label(t.page)).toBe("Play");
      expect(plays()).toEqual(["auto", "autostop"]);
    } finally {
      await t.close();
      spy.mockClear();
    }
  }, 30_000);
});
