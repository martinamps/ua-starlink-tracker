/**
 * The undated page looking its next departure up by itself, in Chromium.
 *
 * Every page is this process's own, on 127.0.0.1, and its look-up goes to this
 * process's own /api/check-flight, with a stand-in for the live schedule that
 * route reads. What the answers say is pinned in next-flight.test.ts; here is
 * when the page asks, what a screen shows and a screen reader is told, that
 * nothing below moves, and what is counted.
 *
 * Every flight number is used once: a plane found, with Starlink or without,
 * is kept, and the next page of that number opens on it.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, expect, setSystemTime, spyOn } from "bun:test";
import { type Browser, type BrowserContext, type Page, chromium } from "playwright";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { Fr24UnavailableError } from "../src/api/flightradar24-api";
import { noteLookupCancellations } from "../src/database/cancelled-departures";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { airportLocalDate, zonedWallTimeSec } from "../src/utils/airport-tz";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, describe, test } from "./browser";
import { addFleet, addFlight, addPlane, closeBrowser, makeSyntheticDb } from "./helpers";

const UA = "unitedstarlinktracker.com";
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
/** The departure no page holds a plane for; the next day's is held. */
const NEXT = now - (now % 300) + 2 * 3600;
/** NEXT as the look-up times it, ten minutes off and always on NEXT's own day
 * in Denver: the page asks about that day, and before midnight ten minutes
 * later is the next one. */
const RETIMED =
  airportLocalDate("DEN", NEXT + 600) === airportLocalDate("DEN", NEXT) ? NEXT + 600 : NEXT - 600;
const PERSON =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

type Legs = Awaited<ReturnType<NonNullable<Parameters<typeof setAssignmentFetcher>[0]>>>;
const on = (tail: string | null, more: object = {}) =>
  [
    {
      origin: "DEN",
      destination: "EWR",
      tail_number: tail,
      aircraft_model: tail === "N2846U" ? "Boeing 777-222(ER)" : "Embraer E175LR",
      departure_time: NEXT,
      arrival_time: NEXT + 3 * 3600,
      ...more,
    },
  ] as unknown as Legs;

let db: Database;
let browser: Browser;
let driven: Browser;
let server: ReturnType<typeof Bun.serve>;
let origin = "";
/** Look-ups the page made, by address. */
let asked: string[] = [];
/** Holds the look-up's answer back until it is called. */
let gate: Promise<void> | null = null;

const spy = spyOn(metrics, "increment");
afterAll(() => spy.mockRestore());
const views = () =>
  spy.mock.calls.filter(([n]) => n === COUNTERS.FLIGHT_ANSWER_VIEW).map(([, tags]) => tags);
const VIEW = { airline: "united", surface: "undated" };

let last = 5800;
/** A number of its own, flown DEN to EWR on N601UX a day after `next`. */
function flight(next = NEXT): string {
  const fn = `UA${++last}`;
  addFlight(db, "N601UX", fn, "DEN", next + DAY, {
    arrivalAirport: "EWR",
    lastUpdated: next - 2.5 * 3600,
  });
  return fn;
}

interface Opened {
  page: Page;
  context: BrowserContext;
  close(): Promise<void>;
}

async function open(
  fn: string,
  opts: {
    by?: Browser;
    width?: number;
    before?: () => void;
    js?: boolean;
    zone?: string;
    /** The browser's own clock, held under the test's hand. */
    clock?: number;
  } = {}
): Promise<Opened> {
  const width = opts.width ?? 390;
  const context = await (opts.by ?? browser).newContext({
    viewport: { width, height: 844 },
    hasTouch: width < 700,
    isMobile: width < 700,
    serviceWorkers: "block",
    javaScriptEnabled: opts.js ?? true,
    ...(opts.zone ? { timezoneId: opts.zone } : {}),
  });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  await context.route(
    (url) => url.hostname !== "127.0.0.1",
    (route) => route.abort()
  );
  // The web fonts are optional: a load that gets one late keeps the machine's
  // own, whose lines can stand a pixel off, and two loads are compared here.
  await context.route("**/static/fonts/**", (route) => route.abort());
  if (opts.before) await context.addInitScript(opts.before);
  const page = await context.newPage();
  if (opts.clock) await page.clock.install({ time: opts.clock * 1000 });
  await page.goto(`${origin}/check-flight/${fn}`, { waitUntil: "load" });
  return { page, context, close: () => context.close() };
}

/** What the header and the next departure's row say, as read on screen. */
const read = (page: Page) =>
  page.evaluate(() => {
    const said = (sel: string) =>
      document.querySelector(sel)?.textContent?.replace(/\s+/g, " ").trim() ?? null;
    return {
      opening: said("#next-flight"),
      word: said("#next-flight-word"),
      note: said("#next-flight-note"),
      trust: said("#next-flight-trust"),
      link: said("#check-unheld-date"),
      time: said("#next-flight-time"),
      state: said("#next-flight-state"),
      kind: document.getElementById("next-flight")?.dataset.verdict,
      green: !!document.querySelector("header .text-success"),
    };
  });
const settle = (page: Page) => page.waitForTimeout(400);
const LOOKING = "or wait: we're looking now.";
const found = (page: Page) =>
  page.waitForFunction(
    () => !/^Not known yet/.test(document.getElementById("next-flight")?.textContent ?? "")
  );
const looking = (page: Page) =>
  page.waitForFunction(
    (words) => document.getElementById("next-flight-note")?.textContent === words,
    LOOKING
  );
/** Where the link and the parts under the header stand, from the page's top. */
const below = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("#check-unheld-date, header ~ *, header ~ * *")]
      .filter((el) => el.getBoundingClientRect().height > 0)
      .map(
        (el) =>
          `${el.tagName} ${el.id || el.className} ${Math.round(el.getBoundingClientRect().top + scrollY)}`
      )
  );
/** A look-up that waits, and the call that lets it go. */
function hold(): () => void {
  let go = () => {};
  gate = new Promise((done) => {
    go = done;
  });
  return go;
}

browserDescribe(import.meta.path, NO_CHROMIUM, "the undated page's own look-up", () => {
  beforeAll(async () => {
    db = makeSyntheticDb();
    for (const tail of ["N601UX", "N602UX"]) {
      addPlane(db, tail, "Starlink", { aircraft: "ERJ-175" });
      addFleet(db, tail, "confirmed", {
        aircraftType: "ERJ-175",
        verifiedWifi: "Starlink",
        verifiedAt: now - DAY,
      });
      for (const days of [1, 3, 5]) {
        db.query(
          `INSERT INTO starlink_verification_log
             (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, tail_confirmed, airline)
           VALUES (?, 'united', ?, 1, 'Starlink', 'UA900', 1, 'UA')`
        ).run(tail, now - days * DAY);
      }
    }
    addFleet(db, "N2846U", "negative", {
      aircraftType: "Boeing 777-200",
      verifiedWifi: "Panasonic",
      verifiedAt: now - DAY,
    });
    const app = createApp(db);
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 60,
      fetch: async (req) => {
        const url = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.set("host", UA);
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.bytes();
        if (url.pathname === "/api/check-flight") {
          asked.push(url.search);
          await gate;
        }
        return app.dispatch(
          new Request(`http://x${url.pathname}${url.search}`, { method: req.method, headers, body })
        );
      },
    });
    origin = `http://127.0.0.1:${server.port}`;
    const launch = (args: string[]) =>
      chromium.launch({ executablePath: CHROMIUM ?? undefined, timeout: 30_000, args });
    const asPerson = `--user-agent=${PERSON}`;
    browser = await launch(["--disable-blink-features=AutomationControlled", asPerson]);
    driven = await launch([asPerson]);
  }, 60_000);

  afterEach(() => {
    spy.mockClear();
    asked = [];
    gate = null;
    setAssignmentFetcher(null);
  });

  afterAll(async () => {
    await closeBrowser(browser);
    await closeBrowser(driven);
    server?.stop(true);
    db?.close();
  }, 40_000);

  const flow = (name: string, body: () => Promise<void>) => test(name, body, 40_000);

  describe("an answer found", () => {
    flow("a yes takes the opening's place with the row, in no color, and is one view", async () => {
      setAssignmentFetcher(async () => on("N602UX", { departure_time: RETIMED }));
      const fn = flight();
      const t = await open(fn);
      try {
        await found(t.page);
        const r = await read(t.page);
        expect(r.opening).toStartWith(`Yes for ${fn} from DEN to EWR on `);
        expect(r.opening).toContain(": it is assigned N602UX, an E175 with Starlink Wi-Fi.");
        expect(r).toMatchObject({ kind: "yes", green: false, state: "N602UX · E175 · Starlink" });
        expect(r.word).toBe("Yes");
        expect(r.link).toStartWith("See ");
        expect(r.time).not.toContain("about");
        expect(asked).toHaveLength(1);
        expect(asked[0]).toMatch(/^\?flight_number=UA\d+&date=[\d-]+&origin=DEN&destination=EWR$/);
        await settle(t.page);
        expect(views()).toEqual([{ ...VIEW, answer: "yes", action: "looked_up" }]);
      } finally {
        await t.close();
      }
    });

    flow("a plane leaving soon can be swapped, and the caveat is about it", async () => {
      for (const [tail, width] of [
        ["N2846U", 320],
        ["N2846U", 390],
        ["N602UX", 390],
        ["N602UX", 1280],
      ] as const) {
        setAssignmentFetcher(async () => on(tail));
        const t = await open(flight(), { width });
        try {
          await found(t.page);
          expect((await read(t.page)).trust, `${tail} at ${width}`).toBe(
            "Aircraft can be swapped before departure."
          );
        } finally {
          await t.close();
        }
      }
    });

    for (const [word, tail] of [
      ["yes", "N602UX"],
      ["no", "N2846U"],
    ]) {
      flow(`a reload and the back button after a ${word} stay on that flight`, async () => {
        setAssignmentFetcher(async () => on(tail));
        const fn = flight();
        const t = await open(fn);
        const header = () => t.page.locator("header:has(h1)").innerText();
        try {
          await found(t.page);
          await settle(t.page);
          const stays = (text: string) => {
            expect(text).toMatch(new RegExp(`${word}: as of`, "i"));
            expect(text).toContain(`is assigned ${tail}`);
          };
          await t.page.reload({ waitUntil: "load" });
          stays(await header());
          await t.page.goto(`${origin}/fleet`, { waitUntil: "load" });
          await t.page.goBack({ waitUntil: "load" });
          stays(await header());
          expect(asked).toHaveLength(1);
        } finally {
          await t.close();
        }
      });
    }

    flow(
      "large text on a narrow phone: whole sentences, and none about an unnamed day",
      async () => {
        for (const legs of [on("N2846U"), on(null, { cancelled: true })]) {
          setAssignmentFetcher(async () => legs);
          const go = hold();
          const t = await open(flight(), { width: 320 });
          try {
            await looking(t.page);
            await t.page.addStyleTag({ content: "html{font-size:24px !important}" });
            await settle(t.page);
            go();
            await found(t.page);
            await settle(t.page);
            const r = await read(t.page);
            const caveat = await t.page.locator("#assignment-caveat").innerText();
            if (r.note === null) expect(caveat).toMatch(/^See \w+ \d+\. (Aircraft|Add) /);
            const later = await t.page.locator("#next-flight-later").count();
            if (later === 0) expect(caveat).not.toMatch(/day's plane/);
            if (legs[0].tail_number) expect(r.trust).toStartWith("Aircraft can be swapped");
          } finally {
            await t.close();
          }
        }
      }
    );

    flow("a no comes first; the later day's yes stays behind it", async () => {
      setAssignmentFetcher(async () => on("N2846U"));
      const fn = flight();
      const t = await open(fn, { width: 1280 });
      try {
        await found(t.page);
        const r = await read(t.page);
        expect(r.opening).toStartWith(`No for ${fn} from DEN to EWR on `);
        expect(r.opening).toContain("N2846U, a 777 with Panasonic Wi-Fi, not Starlink.");
        expect(r).toMatchObject({ kind: "no", green: false, state: "N2846U · 777 · Panasonic" });
        expect(r.word).toBe("No");
        const yes = r.opening?.indexOf("with Starlink Wi-Fi") ?? -1;
        if (yes >= 0) expect(yes).toBeGreaterThan(r.opening?.indexOf("not Starlink.") ?? 0);
        await settle(t.page);
        expect(views()).toEqual([{ ...VIEW, answer: "no", action: "looked_up" }]);
      } finally {
        await t.close();
      }
    });

    flow("the link that was focused stays focused, and still opens the day", async () => {
      setAssignmentFetcher(async () => on("N602UX"));
      const go = hold();
      const t = await open(flight());
      try {
        await looking(t.page);
        const href = await t.page.getAttribute("#check-unheld-date", "href");
        await t.page.focus("#check-unheld-date");
        go();
        await found(t.page);
        expect(await t.page.evaluate(() => document.activeElement?.id)).toBe("check-unheld-date");
        expect(await t.page.getAttribute("#check-unheld-date", "href")).toBe(href);
      } finally {
        await t.close();
      }
    });
  });

  describe("the day beside each answer", () => {
    const named = (page: Page) =>
      page.evaluate(() =>
        [...document.querySelectorAll("#flight-days [data-day]")].map((el) => el.textContent)
      );
    // Noon in Denver on NEXT's day, whatever hour the test runs at.
    const date = airportLocalDate("DEN", NEXT) ?? "";
    const noon = [18, 19]
      .map((h) => Date.parse(`${date}T${h}:00:00Z`) / 1000)
      .find((t) =>
        new Date(t * 1000)
          .toLocaleTimeString("en-US", { timeZone: "America/Denver" })
          .startsWith("12")
      );
    const clock = noon ?? 0;

    flow("is today and tomorrow, and still true after midnight", async () => {
      setAssignmentFetcher(async () => on(null));
      const t = await open(flight(), { zone: "America/Denver", clock });
      try {
        expect(await named(t.page)).toEqual(["Today", "Tomorrow"]);
        await t.page.clock.fastForward("13:00:00");
        expect(await named(t.page)).toEqual(["Yesterday", "Today"]);
      } finally {
        await t.close();
      }
    });

    flow("is the weekday where the reader's date is another than the airport's", async () => {
      setAssignmentFetcher(async () => on(null));
      const t = await open(flight(), { zone: "Asia/Tokyo", clock });
      try {
        const said = await named(t.page);
        expect(said).toHaveLength(2);
        for (const day of said) expect(day).toMatch(/^[A-Z][a-z]+day$/);
        expect(said).not.toContain("Today");
      } finally {
        await t.close();
      }
    });
  });

  describe("nothing below moves", () => {
    for (const [what, tail] of [
      ["a yes", "N602UX"],
      ["a no", "N2846U"],
    ] as const) {
      for (const width of [320, 360, 390, 414, 768, 1280]) {
        flow(`${what}, ${width} wide`, async () => {
          setAssignmentFetcher(async () => on(tail));
          const go = hold();
          const fn = flight();
          // The same page in the browser that looks nothing up.
          const plain = await open(fn, { width, by: driven });
          const sent = await below(plain.page);
          await plain.close();
          const t = await open(fn, { width });
          try {
            await looking(t.page);
            const before = await below(t.page);
            expect(before).toEqual(sent);
            expect(before.length).toBeGreaterThan(5);
            go();
            await found(t.page);
            await settle(t.page);
            expect(await below(t.page)).toEqual(before);
            const wide = await t.page.evaluate(
              () => document.documentElement.scrollWidth - innerWidth
            );
            expect(wide).toBeLessThanOrEqual(0);
          } finally {
            await t.close();
          }
        });
      }
    }

    // At the one width where the row's time only just takes, or misses, a second
    // line: there any change of its length shows, in any font, on any date.
    for (const [what, leaves, found, maybeOff] of [
      ["“about” goes, and the time just missed the line before", "1:55 PM", "1:55 PM", false],
      ["a wider time comes, and the old one just fitted", "1:10 PM", "12:40 PM", true],
    ] as const) {
      flow(`${what}: the time stays on its line`, async () => {
        const date = airportLocalDate("DEN", now) ?? "";
        const at = (time: string) => {
          const [h, m] = time.split(/\D/).map(Number);
          return zonedWallTimeSec(date, ((h % 12) + 12) * 60 + m, "America/Denver");
        };
        const clock = at("12:00 PM");
        setSystemTime(new Date(clock * 1000));
        const go = hold();
        const contexts: Opened[] = [];
        const opened = async (by: Browser, width: number) => {
          const t = await open(fn, { by, width, clock });
          contexts.push(t);
          return t.page;
        };
        const row = (page: Page) =>
          page.evaluate(() => {
            const time = document.getElementById("next-flight-time");
            const line = time?.parentElement?.parentElement?.getBoundingClientRect();
            const top = time?.getBoundingClientRect().top ?? 0;
            return {
              said: time?.textContent?.replace(/ M[SD]T$/, ""),
              second: top > (line?.top ?? 0) + 10,
            };
          });
        const fn = flight(at(leaves));
        if (maybeOff) {
          const leg = { origin: "DEN", destination: "EWR", departure_time: at(leaves) } as const;
          const off = { ...leg, arrival_time: at(leaves) + 3 * 3600, cancelled: true } as const;
          noteLookupCancellations(db, ["UA"], fn, [off], clock - 600);
          db.query("UPDATE cancelled_departures SET confirmed_at = 0").run();
        }
        setAssignmentFetcher(async () => on("N2846U", { departure_time: at(found) }));
        try {
          const plain = await opened(driven, 480);
          let width = 480;
          while (width > 320 && !(await row(plain)).second) {
            await plain.setViewportSize({ width: --width, height: 844 });
          }
          expect(width).toBeGreaterThan(320);
          const page = await opened(browser, maybeOff ? width + 1 : width);
          await looking(page);
          const second = !maybeOff;
          expect(await row(page)).toEqual({ said: maybeOff ? leaves : `about ${leaves}`, second });
          const before = await below(page);
          go();
          await page.waitForFunction(() =>
            /^No for/.test(document.getElementById("next-flight")?.textContent ?? "")
          );
          await settle(page);
          expect(await row(page)).toEqual({ said: found, second });
          expect(await below(page)).toEqual(before);
        } finally {
          go();
          setSystemTime();
          for (const t of contexts) await t.close();
        }
      });
    }

    flow("a phone turned on its side gets no empty room under the answer", async () => {
      setAssignmentFetcher(async () => on("N602UX"));
      const t = await open(flight());
      try {
        await found(t.page);
        const held = () =>
          t.page.evaluate(
            () => document.querySelectorAll('[style*="height"], [style*="width"]').length
          );
        // The day's line, the opening, the caveat, the departure's row and its time.
        expect(await held()).toBe(5);
        await t.page.setViewportSize({ width: 844, height: 390 });
        await settle(t.page);
        expect(await held()).toBe(0);
      } finally {
        await t.close();
      }
    });
  });

  describe("a screen reader", () => {
    flow("is told the new answer whole, once, and not that we are looking", async () => {
      setAssignmentFetcher(async () => on("N2846U"));
      const go = hold();
      const t = await open(flight());
      try {
        await looking(t.page);
        const live = await t.page.evaluate(() => {
          const el = document.getElementById("next-flight");
          const w = window as unknown as { told: string[] };
          w.told = [];
          if (el) {
            new MutationObserver(() => w.told.push(el.textContent ?? "")).observe(el, {
              childList: true,
              characterData: true,
              subtree: true,
            });
          }
          return {
            live: el?.getAttribute("aria-live"),
            whole: el?.getAttribute("aria-atomic"),
            // Neither a second region nor the note inside this one.
            nested: el?.querySelectorAll("[aria-live], #next-flight-note").length,
            outer: !!el?.parentElement?.closest("[aria-live]"),
          };
        });
        expect(live).toEqual({ live: "polite", whole: "true", nested: 0, outer: false });
        go();
        await found(t.page);
        await settle(t.page);
        const told = await t.page.evaluate(() => (window as unknown as { told: string[] }).told);
        expect(told).toHaveLength(1);
        expect(told[0]).toStartWith("No for UA");
      } finally {
        await t.close();
      }
    });
  });

  describe("nothing found: the page as it was sent", () => {
    const cases: [string, () => Promise<Legs>][] = [
      [
        "refused",
        async () => {
          throw new Fr24UnavailableError("shed: queue");
        },
      ],
      ["no plane yet", async () => on(null)],
      ["empty", async () => [] as unknown as Legs],
    ];
    for (const [what, fetcher] of cases) {
      flow(what, async () => {
        setAssignmentFetcher(fetcher);
        const fn = flight();
        const plain = await open(fn, { js: false });
        const sent = await read(plain.page);
        await plain.close();
        const go = hold();
        const t = await open(fn);
        try {
          await looking(t.page);
          const meanwhile = await read(t.page);
          expect(sent.word).toMatch(/^About \d+% chance$/);
          expect(meanwhile.word).toBe("Looking it up…");
          expect({ ...meanwhile, note: sent.note, word: sent.word }).toEqual(sent);
          go();
          await t.page.waitForFunction(
            (words) => document.getElementById("next-flight-note")?.textContent !== words,
            LOOKING
          );
          expect(await read(t.page)).toEqual(sent);
          await settle(t.page);
          expect(views()).toEqual([{ ...VIEW, answer: "unknown", action: "looked_up" }]);
        } finally {
          await t.close();
        }
      });
    }

    flow("the server fails or can't be reached", async () => {
      for (const how of ["500", "dropped"]) {
        const t = await open(flight(), { by: driven });
        await t.close();
        const context = await browser.newContext({ serviceWorkers: "block" });
        try {
          await context.route(
            (url) => url.hostname !== "127.0.0.1",
            (route) => route.abort()
          );
          await context.route("**/api/check-flight?*", (route) =>
            how === "500" ? route.fulfill({ status: 500, body: "no" }) : route.abort()
          );
          const page = await context.newPage();
          await page.goto(`${origin}/check-flight/${flight()}`, { waitUntil: "load" });
          await settle(page);
          await page.waitForFunction(
            (words) => document.getElementById("next-flight-note")?.textContent !== words,
            LOOKING,
            { timeout: 15_000 }
          );
          const r = await read(page);
          expect(r.opening, how).toStartWith("Not known yet for UA");
          expect(r.note, how).toBe("and we'll look for its plane right away.");
        } finally {
          await context.close();
        }
      }
    });

    flow("slow: today's words stand meanwhile, and leaving counts them", async () => {
      setAssignmentFetcher(async () => on("N602UX"));
      const go = hold();
      const t = await open(flight());
      try {
        await looking(t.page);
        await t.page.waitForTimeout(1500);
        expect((await read(t.page)).opening).toStartWith("Not known yet for UA");
        expect(views()).toEqual([]);
        await t.page.goto(`${origin}/fleet`, { waitUntil: "load" });
        await settle(t.page);
        expect(views()).toEqual([{ ...VIEW, answer: "unknown" }]);
      } finally {
        go();
        await t.close();
      }
    });
  });

  describe("a next flight that only may be cancelled", () => {
    for (const later of [true, false]) {
      const beside = later ? "a later plane assigned" : "no later plane";
      flow(`${beside}: looked up as well, one answer at a time, nothing moved`, async () => {
        const go = hold();
        setAssignmentFetcher(async () => on("N2846U"));
        const fn = later ? flight() : `UA${++last}`;
        if (!later) {
          addFlight(db, "N601UX", fn, "DEN", NEXT - 3 * DAY, { arrivalAirport: "EWR" });
        }
        const off = { origin: "DEN", destination: "EWR", departure_time: NEXT, cancelled: true };
        const leg = { ...off, arrival_time: NEXT + 3 * 3600 } as const;
        noteLookupCancellations(db, ["UA"], fn, [{ ...leg, cancelled: true }], now - 600);
        db.query("UPDATE cancelled_departures SET confirmed_at = 0").run();
        const t = await open(fn);
        try {
          await looking(t.page);
          const sent = await read(t.page);
          expect(sent.opening).toContain(" may be cancelled. ");
          expect(sent.link).toStartWith("Check ");
          const before = await below(t.page);
          go();
          await t.page.waitForFunction(() =>
            /^No for/.test(document.getElementById("next-flight")?.textContent ?? "")
          );
          const r = await read(t.page);
          expect(r.opening).toContain(": it is assigned N2846U, a 777 with Panasonic Wi-Fi");
          expect(r.opening).not.toContain("cancelled");
          expect(r.link).toStartWith("See ");
          expect(await below(t.page)).toEqual(before);
          expect(await t.page.locator("#check-unheld-date").count()).toBe(1);
          await settle(t.page);
          expect(views()).toEqual([{ ...VIEW, answer: "no", action: "looked_up" }]);
        } finally {
          await t.close();
        }
      });
    }

    flow("a look-up that names no plane leaves it at that, with no chance beside it", async () => {
      const go = hold();
      setAssignmentFetcher(async () => on(null));
      const fn = flight();
      const leg = { origin: "DEN", destination: "EWR", departure_time: NEXT } as const;
      const off = { ...leg, arrival_time: NEXT + 3 * 3600, cancelled: true } as const;
      noteLookupCancellations(db, ["UA"], fn, [off], now - 600);
      db.query("UPDATE cancelled_departures SET confirmed_at = 0").run();
      const t = await open(fn);
      try {
        await looking(t.page);
        go();
        await settle(t.page);
        const r = await read(t.page);
        expect(r.word).toBe("May be cancelled");
        expect(r.opening).toContain(" may be cancelled. ");
        expect(r.note).not.toBe(LOOKING);
      } finally {
        await t.close();
      }
    });
  });

  describe("who asks", () => {
    flow("no page without scripts, and none that a program says it drives", async () => {
      setAssignmentFetcher(async () => on("N602UX"));
      const fn = flight();
      for (const opts of [{ js: false }, { by: driven }]) {
        const t = await open(fn, opts);
        try {
          await settle(t.page);
          const r = await read(t.page);
          expect(r.opening).toStartWith(`Not known yet for ${fn}`);
          expect(r.note).toBe("and we'll look for its plane right away.");
        } finally {
          await t.close();
        }
      }
      expect(asked).toEqual([]);
      expect(views()).toEqual([]);
    });

    flow("no page drawn ahead of a tap or behind another, until it is shown", async () => {
      setAssignmentFetcher(async () => on("N602UX"));
      const t = await open(flight(), {
        before: () => {
          const w = window as unknown as { shown: boolean };
          w.shown = false;
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            get: () => (w.shown ? "visible" : "hidden"),
          });
        },
      });
      try {
        await settle(t.page);
        expect(asked).toEqual([]);
        await t.page.evaluate(() => {
          (window as unknown as { shown: boolean }).shown = true;
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await found(t.page);
        expect(asked).toHaveLength(1);
        // Its view count is sent after the answer shows. Closed before that, it
        // would arrive in the next test, which counts none.
        await settle(t.page);
        expect(views()).toEqual([{ ...VIEW, answer: "yes", action: "looked_up" }]);
      } finally {
        await t.close();
      }
    });

    flow("a page that holds the next departure's plane asks for nothing", async () => {
      setAssignmentFetcher(async () => on("N602UX"));
      const fn = flight();
      addFlight(db, "N602UX", fn, "DEN", NEXT, { arrivalAirport: "EWR", lastUpdated: now - 1800 });
      const t = await open(fn);
      try {
        await settle(t.page);
        expect(asked).toEqual([]);
        expect(await t.page.$("#next-flight")).toBeNull();
        expect(views()).toEqual([{ ...VIEW, answer: "yes" }]);
      } finally {
        await t.close();
      }
    });

    flow("a reload looks again after a miss, and is no second view", async () => {
      setAssignmentFetcher(async () => [] as unknown as Legs);
      const t = await open(flight());
      try {
        await settle(t.page);
        await t.page.reload({ waitUntil: "load" });
        await settle(t.page);
        expect(asked).toHaveLength(2);
        expect(views()).toEqual([{ ...VIEW, answer: "unknown", action: "looked_up" }]);
      } finally {
        await t.close();
      }
    });
  });
});
