/**
 * The counts a browser sends, in Chromium, against this process's own server.
 *
 * Each site is served on its own loopback port by createApp(db).dispatch, with
 * the browser's request passed on whole: its method, its body and every header
 * it set, Sec-Fetch-Site among them. So what is counted here is what the
 * server counts for a visitor, not what a test wrote into a request.
 *
 * No address is opened but 127.0.0.1: the guard preloaded for every test
 * (tests/no-outside-hosts.ts) lets the browser resolve no other name and
 * fails the test on any attempt. The home form sends today's date, which no
 * row here answers, so the server's live plane lookup gets a stand-in.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, expect, spyOn } from "bun:test";
import { type Browser, type BrowserContext, type Page, type Route, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, describe, test } from "./browser";
import { addFleet, addFlight, addPlane, closeBrowser, makeFreshDb } from "./helpers";

const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const isoDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
const SOON = isoDay(now + 2 * DAY);
const FAR = isoDay(now + 40 * DAY);
/** 18:00 UTC on SOON: the same calendar day at every airport used here. */
const SOON_DEP = Date.parse(`${SOON}T18:00:00Z`) / 1000;

/** A person's Chrome: the headless build's own agent names itself, and is a robot to the server. */
const PERSON =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

type SiteKey = "united" | "alaska" | "airline";

let db: Database;
let app: ReturnType<typeof createApp>;
let browser: Browser;
/** The same build with the flag an automated browser carries left on. */
let driven: Browser;
/** The same build under its own agent, which names it as headless. */
let headless: Browser;
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const origin = {} as Record<SiteKey, string>;

const spy = spyOn(metrics, "increment");
afterAll(() => spy.mockRestore());
const counted = (name: string) =>
  spy.mock.calls.filter(([n]) => n === name).map(([, tags]) => tags as Record<string, unknown>);
/** Every request the servers were sent, as "METHOD path". */
let asked: string[] = [];
/** The headers of the last view beacon a server was sent. */
let lastBeacon: Headers | undefined;

function serve(site: SiteKey): void {
  const host = SITES[site].canonicalHost;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      asked.push(`${req.method} ${url.pathname}`);
      if (url.pathname === "/static/seen/tap") lastBeacon = new Headers(req.headers);
      const headers = new Headers(req.headers);
      headers.set("host", host);
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.bytes();
      return app.dispatch(
        new Request(`http://x${url.pathname}${url.search}`, { method: req.method, headers, body })
      );
    },
  });
  servers.push(server);
  origin[site] = `http://127.0.0.1:${server.port}`;
}

interface Opened {
  page: Page;
  context: BrowserContext;
  close(): Promise<void>;
}

async function open(
  site: SiteKey,
  path: string,
  opts: {
    by?: Browser;
    touch?: boolean;
    /** Runs in the page before any of its scripts. */
    before?: () => void;
    /** Answers the page's live re-check in place of the server's lookup. */
    recheck?: (route: Route) => Promise<void>;
    /** The page that sent the visitor, as the browser's Referer. */
    referer?: string;
  } = {}
): Promise<Opened> {
  const context = await (opts.by ?? browser).newContext({
    viewport: opts.touch ? { width: 390, height: 844 } : { width: 1280, height: 900 },
    hasTouch: !!opts.touch,
    isMobile: !!opts.touch,
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  // The pages name one outside address, the analytics script: it is never asked for.
  await context.route(
    (url) => url.hostname !== "127.0.0.1",
    (route) => route.abort()
  );
  if (opts.recheck) await context.route("**/api/check-flight?*", opts.recheck);
  if (opts.before) await context.addInitScript(opts.before);
  const page = await context.newPage();
  await page.goto(`${origin[site]}${path}`, { waitUntil: "load", referer: opts.referer });
  return { page, context, close: () => context.close() };
}

const VIEW_TAP = "POST /static/seen/tap";
const answers = () => counted(COUNTERS.FLIGHT_ANSWER_VIEW);
const plans = () => counted(COUNTERS.PLAN_VIEW);
/** The extension line beside a United answer, which a desktop screen shows. */
const extensionLines = () => counted(COUNTERS.FLIGHT_ANSWER_EXTENSION_LINE);
const UNITED_LINE = [{ airline: "united", action: "shown" }];

/** Long enough for a beacon sent on this machine to arrive. */
const settle = (page: Page) => page.waitForTimeout(400);

browserDescribe(import.meta.path, NO_CHROMIUM, "counts sent by a browser", () => {
  beforeAll(async () => {
    setAssignmentFetcher(async () => []);
    db = makeFreshDb();
    addPlane(db, "N37529", "Starlink", { aircraft: "Boeing 737 MAX 9" });
    addFleet(db, "N37529", "confirmed", {
      aircraftType: "Boeing 737 MAX 9",
      verifiedWifi: "Starlink",
      verifiedAt: now - DAY,
    });
    addFlight(db, "N37529", "UA1932", "DEN", SOON_DEP, { arrivalAirport: "ORD" });
    // A week out: SOON_DEP is under 48 hours away from 18:00 UTC on, and an
    // undated page then opens on that departure, not on the number's estimate.
    addFlight(db, "N37529", "UA1934", "DEN", SOON_DEP + 5 * DAY, { arrivalAirport: "ORD" });
    addPlane(db, "N644AS", "Starlink", { airline: "AS", aircraft: "737-700" });
    addFleet(db, "N644AS", "confirmed", {
      airline: "AS",
      aircraftType: "737-700",
      verifiedWifi: "Starlink",
    });
    addFlight(db, "N644AS", "AS12", "SEA", SOON_DEP, { arrivalAirport: "SFO", airline: "AS" });
    app = createApp(db);
    for (const site of ["united", "alaska", "airline"] as const) serve(site);
    const launch = (args: string[]) =>
      chromium.launch({ executablePath: CHROMIUM ?? undefined, timeout: 30_000, args });
    // Without this flag off, Chromium tells every page it is automated. The
    // agent is set for the whole browser: one set per context is dropped from
    // a beacon sent while its page is being left.
    const asPerson = `--user-agent=${PERSON}`;
    browser = await launch(["--disable-blink-features=AutomationControlled", asPerson]);
    driven = await launch([asPerson]);
    headless = await launch(["--disable-blink-features=AutomationControlled"]);
  }, 60_000);

  afterEach(() => {
    spy.mockClear();
    asked = [];
  });

  afterAll(async () => {
    setAssignmentFetcher(null);
    await closeBrowser(browser);
    await closeBrowser(driven);
    await closeBrowser(headless);
    for (const s of servers) s.stop(true);
    db?.close();
  }, 40_000);

  const flow = (name: string, body: () => Promise<void>) => test(name, body, 30_000);

  describe("a dated flight answer", () => {
    for (const [name, site, path, tags] of [
      ["a yes", "united", `/check-flight/UA1932/${SOON}`, { airline: "united", answer: "yes" }],
      [
        "an estimate",
        "united",
        `/check-flight/UA1932/${FAR}`,
        { airline: "united", answer: "likely", reason: "none_likely" },
      ],
      ["Alaska's", "alaska", `/check-flight/AS12/${SOON}`, { airline: "alaska", answer: "yes" }],
    ] as const) {
      flow(`${name} is counted once, as the site and one word`, async () => {
        const t = await open(site, path);
        try {
          await settle(t.page);
          expect(answers()).toEqual([tags]);
          // One line for the answer, and one for the extension line beside it on United's site.
          expect(extensionLines()).toEqual(site === "united" ? UNITED_LINE : []);
          expect(asked.filter((a) => a === VIEW_TAP)).toHaveLength(site === "united" ? 2 : 1);
          expect(plans()).toEqual([]);
        } finally {
          await t.close();
        }
      });
    }

    flow("the beacon is one short line: no flight, date, address or cookie in it", async () => {
      const context = await browser.newContext({ serviceWorkers: "block" });
      try {
        await context.route(
          (url) => url.hostname !== "127.0.0.1",
          (route) => route.abort()
        );
        const page = await context.newPage();
        const sent = page.waitForRequest((r) => r.url().endsWith("/static/seen/tap"));
        await page.goto(`${origin.united}/check-flight/UA1932/${SOON}`, { waitUntil: "load" });
        const beacon = await sent;
        expect(beacon.method()).toBe("POST");
        expect(beacon.postData()).toBe("answer yes");
        expect(new URL(beacon.url()).search).toBe("");
        const headers = await beacon.allHeaders();
        await settle(page);
        // As the server received it: the mark only a browser's own request carries.
        expect(lastBeacon?.get("sec-fetch-site")).toBe("same-origin");
        expect(lastBeacon?.get("cookie")).toBeNull();
        expect(lastBeacon?.get("referer")).toBeNull();
        expect(headers.cookie).toBeUndefined();
        // Referrer-Policy: no-referrer, so the page's address does not ride along.
        expect(headers.referer).toBeUndefined();
        expect(JSON.stringify(headers)).not.toContain("UA1932");
      } finally {
        await context.close();
      }
    });

    flow("a reload and a step back show the same answer and are no second view", async () => {
      const t = await open("united", `/check-flight/UA1932/${SOON}`);
      try {
        await settle(t.page);
        await t.page.reload({ waitUntil: "load" });
        await settle(t.page);
        await t.page.goto(`${origin.united}/check-flight/UA1932/${FAR}`, { waitUntil: "load" });
        await settle(t.page);
        await t.page.goBack({ waitUntil: "load" });
        await settle(t.page);
        expect(answers()).toEqual([
          { airline: "united", answer: "yes" },
          { airline: "united", answer: "likely", reason: "none_likely" },
        ]);
      } finally {
        await t.close();
      }
    });

    flow("a page drawn ahead of a tap is counted when it is shown, not before", async () => {
      const t = await open("united", `/check-flight/UA1932/${SOON}`, {
        before: () => {
          Object.defineProperty(document, "prerendering", { configurable: true, get: () => true });
        },
      });
      try {
        await settle(t.page);
        expect(answers()).toEqual([]);
        expect(asked).not.toContain(VIEW_TAP);
        await t.page.evaluate(() => {
          Object.defineProperty(document, "prerendering", { get: () => false });
          document.dispatchEvent(new Event("prerenderingchange"));
        });
        await settle(t.page);
        expect(answers()).toEqual([{ airline: "united", answer: "yes" }]);
      } finally {
        await t.close();
      }
    });

    flow("a tab opened behind another is counted when it is brought forward", async () => {
      const t = await open("united", `/check-flight/UA1932/${SOON}`, {
        before: () => {
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            get: () => "hidden",
          });
        },
      });
      try {
        await settle(t.page);
        expect(answers()).toEqual([]);
        await t.page.evaluate(() => {
          Object.defineProperty(document, "visibilityState", { get: () => "visible" });
          document.dispatchEvent(new Event("visibilitychange"));
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await settle(t.page);
        expect(answers()).toEqual([{ airline: "united", answer: "yes" }]);
      } finally {
        await t.close();
      }
    });

    const firmYes = {
      hasStarlink: true,
      confidence: "verified",
      flights: [
        {
          tail_number: "N37529",
          aircraft_type: "Boeing 737 MAX 9",
          flight_number: "UA777",
          departure_airport: "DEN",
          arrival_airport: "ORD",
          departure_time: SOON_DEP,
        },
      ],
    };

    flow("an answer its live re-check replaced is counted once, as what it became", async () => {
      const t = await open("united", `/check-flight/UA777/${SOON}`, {
        recheck: async (route) => {
          await Bun.sleep(600);
          await route.fulfill({ json: firmYes });
        },
      });
      try {
        // Still asking: nothing is counted for an answer that may yet change.
        expect(answers()).toEqual([]);
        await t.page.waitForSelector('#flight-answer [data-tone="yes"]');
        await settle(t.page);
        expect(answers()).toEqual([{ airline: "united", answer: "yes" }]);
        expect(extensionLines()).toEqual(UNITED_LINE);
        expect(asked.filter((a) => a === VIEW_TAP)).toHaveLength(2);
      } finally {
        await t.close();
      }
    });

    flow("a re-check that draws a no says why its own card has no route line", async () => {
      const t = await open("united", `/check-flight/UA777/${SOON}`, {
        recheck: (route) =>
          route.fulfill({
            json: {
              hasStarlink: false,
              flights: [],
              fallback: {
                segments: [
                  {
                    tail_number: "N12345",
                    hasStarlink: false,
                    origin: "DEN",
                    destination: "ORD",
                    verified_wifi: "Viasat",
                  },
                ],
              },
            },
          }),
      });
      try {
        await t.page.waitForSelector('#flight-answer [data-tone="no"]');
        await settle(t.page);
        // The served odds read no route; the re-check's plane flies one the page never read.
        expect(answers()).toEqual([{ airline: "united", answer: "no", reason: "other_route" }]);
      } finally {
        await t.close();
      }
    });

    flow("a re-check that brings nothing leaves the count with the answer as sent", async () => {
      const t = await open("united", `/check-flight/UA777/${SOON}`, {
        recheck: (route) => route.fulfill({ status: 503, body: "" }),
      });
      try {
        await settle(t.page);
        expect(answers()).toEqual([{ airline: "united", answer: "likely", reason: "no_route" }]);
      } finally {
        await t.close();
      }
    });

    flow(
      "a visitor who leaves before the re-check ends is counted with what they saw",
      async () => {
        const t = await open("united", `/check-flight/UA777/${SOON}`, {
          recheck: async (route) => {
            await Bun.sleep(5_000);
            await route.abort().catch(() => {});
          },
        });
        try {
          expect(answers()).toEqual([]);
          await t.page.goto(`${origin.united}/methodology`, { waitUntil: "load" });
          await settle(t.page);
          expect(answers()).toEqual([{ airline: "united", answer: "likely", reason: "no_route" }]);
        } finally {
          await t.close();
        }
      }
    );

    flow('a "Your flights" row\'s answer is a view of its own, once per arrival', async () => {
      const t = await open("united", `/check-flight/UA1932/${SOON}`);
      try {
        await settle(t.page);
        await t.page.goto(`${origin.united}/`, { waitUntil: "load" });
        await t.page.waitForSelector(
          "#recent-checks [data-recent-answer]:not(:has([data-recent-wait]))"
        );
        await settle(t.page);
        await t.page.reload({ waitUntil: "load" });
        await settle(t.page);
        // The list was drawn, and its row's answer asked for.
        expect(counted(COUNTERS.RECENT_CHECKS)).toContainEqual({
          airline: "united",
          action: "shown",
        });
        // The flight's page, then its row on the homepage; the reload is no second view.
        expect(answers()).toEqual([
          { airline: "united", answer: "yes" },
          { airline: "united", answer: "yes", surface: "recent" },
        ]);
        expect(await t.page.locator("[data-recent-row]").count()).toBe(1);
      } finally {
        await t.close();
      }
    });

    flow("an undated page's verdict is counted once, under its own surface", async () => {
      const t = await open("united", "/check-flight/UA1934");
      try {
        await settle(t.page);
        await t.page.reload({ waitUntil: "load" });
        await settle(t.page);
        // No history of its own: the new-number estimate, counted as odds.
        expect(answers()).toEqual([{ airline: "united", answer: "likely", surface: "undated" }]);
        expect(asked.filter((a) => a === VIEW_TAP)).toHaveLength(1);
      } finally {
        await t.close();
      }
    });

    flow("the hub's form counts each answered search, under the hub", async () => {
      const t = await open("airline", "/");
      try {
        const form = t.page.locator('form[data-flight-search="check-any"]').first();
        const check = async (flight: string) => {
          await form.locator('input[name="flight_number"]').fill(flight);
          await form.locator('input[name="date"]').fill(SOON);
          await form.locator('button[type="submit"]').click();
          await t.page.waitForFunction(
            (id) => {
              const el = document.getElementById(id);
              return !!el && !el.hasAttribute("aria-busy") && el.textContent !== "Checking…";
            },
            `${await form.getAttribute("id")}-result`
          );
          await settle(t.page);
        };
        await check("UA1932");
        await check("ZZ1");
        expect(answers()).toEqual([
          { airline: "all", answer: "yes" },
          { airline: "all", answer: "not_found" },
        ]);
      } finally {
        await t.close();
      }
    });

    flow("the hub's form says whether a statement's box was left or filled", async () => {
      const t = await open("airline", "/");
      try {
        const form = t.page.locator('form[data-flight-search="check-any"]').first();
        const id = (await form.getAttribute("id")) as string;
        const answered = async (button: string) => {
          await t.page.locator(`button[form="${id}"]`, { hasText: button }).first().click();
          await t.page.waitForFunction((resultId) => {
            const el = document.getElementById(resultId);
            return !!el && !el.hasAttribute("aria-busy") && el.textContent !== "Checking…";
          }, `${id}-result`);
          await settle(t.page);
        };
        const ask = async (flight: string) => {
          await form.locator('input[name="flight_number"]').fill(flight);
          await form.locator('input[name="date"]').fill(SOON);
          await form.locator('button[type="submit"]').first().click();
          await t.page.waitForFunction((resultId) => {
            const el = document.getElementById(resultId);
            return !!el && !el.hasAttribute("aria-busy") && el.textContent !== "Checking…";
          }, `${id}-result`);
          await settle(t.page);
        };
        // Virgin Atlantic's statement is about one type: the box opens, then is filled.
        await ask("VS3");
        expect(await t.page.locator(`#${id}-type`).isVisible()).toBe(true);
        await t.page.locator(`#${id}-aircraft-type`).fill("A350-1000");
        await answered("Check this aircraft type");
        // Aer Lingus's is about routes: the airports' box, then both filled.
        await ask("EI105");
        expect(await t.page.locator(`#${id}-route`).isVisible()).toBe(true);
        const route = t.page.locator(`#${id}-route`);
        await route.locator('input[name="origin"]').fill("DUB");
        await route.locator('input[name="destination"]').fill("JFK");
        await answered("Check this route");
        const seen = answers();
        expect(seen.map((v) => v.action)).toEqual([
          "type_asked",
          "type_entered",
          "route_asked",
          "route_entered",
        ]);
        for (const v of seen) {
          expect(Object.keys(v).sort()).toEqual(["action", "airline", "answer"]);
          expect(v.airline).toBe("all");
        }
        // The box's own question has no yes or odds: nothing was given to answer it.
        expect(seen[0].answer).toBe("unknown");
        expect(seen[2].answer).toBe("unknown");
        // One beacon per answer: the step rides the answer's own view.
        expect(asked.filter((a) => a === VIEW_TAP)).toHaveLength(4);
      } finally {
        await t.close();
      }
    });
  });

  describe("the extension offer beside a United answer", () => {
    const line = (page: Page) => page.locator("#extension-line");

    flow("a desktop shows it, counts it with the answer, and counts its button once", async () => {
      const t = await open("united", `/check-flight/UA1932/${SOON}`);
      try {
        await settle(t.page);
        expect(await line(t.page).isVisible()).toBe(true);
        expect(extensionLines()).toEqual(UNITED_LINE);
        const store = line(t.page).locator('a[data-ext="opened"]');
        expect(await store.getAttribute("href")).toStartWith("https://chromewebstore.google.com/");
        // A right click only shows the menu; a middle click opens a new tab,
        // whose outside address the test never lets load.
        await store.click({ button: "right" });
        await t.page.keyboard.press("Escape");
        await settle(t.page);
        expect(extensionLines()).toEqual(UNITED_LINE);
        await store.click({ button: "middle" });
        await store.click();
        await settle(t.page);
        expect(extensionLines()).toEqual([...UNITED_LINE, { airline: "united", action: "opened" }]);
        spy.mockClear();
        // A reload shows the same answer again: neither shown nor opened is a second count.
        await t.page.reload({ waitUntil: "load" });
        await settle(t.page);
        await store.click();
        await settle(t.page);
        expect(extensionLines()).toEqual([]);
      } finally {
        await t.close();
      }
    });

    flow("its link to the extension's page is counted apart from the store, once", async () => {
      const t = await open("united", `/check-flight/UA1932/${SOON}`);
      try {
        await settle(t.page);
        const about = line(t.page).locator('a[data-ext="about"]');
        expect(await about.getAttribute("href")).toBe("/chrome");
        // A middle click opens a new tab and leaves this page, so the same view can follow it twice.
        await about.click({ button: "middle" });
        await about.click({ button: "middle" });
        await settle(t.page);
        expect(extensionLines()).toEqual([...UNITED_LINE, { airline: "united", action: "about" }]);
        // The picture beside the words is a link to nothing: a click on it counts nothing.
        await line(t.page).locator("img").click();
        await settle(t.page);
        expect(extensionLines()).toHaveLength(2);
      } finally {
        await t.close();
      }
    });

    flow("its picture is fetched where the offer shows and nowhere else", async () => {
      const desktop = await open("united", `/check-flight/UA1932/${SOON}`);
      const phone = await open("united", `/check-flight/UA1932/${SOON}`, { touch: true });
      try {
        await desktop.page.locator("#extension-line img").scrollIntoViewIfNeeded();
        await settle(desktop.page);
        await phone.page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await settle(phone.page);
        const picture = "GET /static/chrome-badges-united.webp";
        expect(asked.filter((a) => a === picture)).toHaveLength(1);
        expect(
          await desktop.page
            .locator("#extension-line img")
            .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)
        ).toBe(true);
      } finally {
        await desktop.close();
        await phone.close();
      }
    });

    flow("the second mention lower on the page is hidden while the offer shows", async () => {
      const t = await open("united", `/check-flight/UA1932/${SOON}`);
      try {
        const lower = t.page.locator('main li:has(a[href="/chrome"])');
        expect(await lower.isVisible()).toBe(false);
      } finally {
        await t.close();
      }
    });

    flow("a phone is never shown it, and sends no count for it", async () => {
      const t = await open("united", `/check-flight/UA1932/${SOON}`, { touch: true });
      try {
        await settle(t.page);
        expect(await line(t.page).isVisible()).toBe(false);
        expect(await t.page.locator('main li:has(a[href="/chrome"])').isVisible()).toBe(true);
        expect(answers()).toEqual([{ airline: "united", answer: "yes" }]);
        expect(extensionLines()).toEqual([]);
      } finally {
        await t.close();
      }
    });

    flow("a wide touch tablet, which cannot add a Chrome extension, is not shown it", async () => {
      const context = await browser.newContext({
        viewport: { width: 1366, height: 1024 },
        hasTouch: true,
        isMobile: true,
        serviceWorkers: "block",
      });
      try {
        await context.route(
          (url) => url.hostname !== "127.0.0.1",
          (route) => route.abort()
        );
        const page = await context.newPage();
        await page.goto(`${origin.united}/check-flight/UA1932/${SOON}`, { waitUntil: "load" });
        await settle(page);
        expect(await line(page).isVisible()).toBe(false);
        expect(extensionLines()).toEqual([]);
      } finally {
        await context.close();
      }
    });
  });

  describe("a search that was refused or failed", () => {
    const formAnswered = async (page: Page, id: string) => {
      await page.waitForFunction((resultId) => {
        const el = document.getElementById(resultId);
        return !!el && !el.hasAttribute("aria-busy") && el.textContent !== "Checking…";
      }, `${id}-result`);
      await settle(page);
    };

    flow(
      "the hub's form counts neither as 'not found', and still counts the next answer",
      async () => {
        const t = await open("airline", "/");
        try {
          let status = 429;
          await t.context.route("**/api/check-any-flight?*", async (route) => {
            if (status === 200) return route.fallback();
            await route.fulfill({
              status,
              contentType: "application/json",
              body: JSON.stringify({
                error: status === 429 ? "rate limit exceeded" : "Internal error",
              }),
            });
          });
          const form = t.page.locator('form[data-flight-search="check-any"]').first();
          const id = (await form.getAttribute("id")) as string;
          const check = async (flight: string) => {
            await form.locator('input[name="flight_number"]').fill(flight);
            await form.locator('input[name="date"]').fill(SOON);
            await form.locator('button[type="submit"]').click();
            await formAnswered(t.page, id);
          };
          await check("UA1932");
          // The refusal's own words are on the screen: the page is unchanged by this.
          expect(await t.page.locator(`#${id}-result`).textContent()).toContain(
            "rate limit exceeded"
          );
          status = 500;
          await check("UA1932");
          expect(answers()).toEqual([]);
          expect(asked).not.toContain(VIEW_TAP);
          status = 200;
          await check("ZZ1");
          expect(answers()).toEqual([{ airline: "all", answer: "not_found" }]);
        } finally {
          await t.close();
        }
      }
    );

    flow("a plan whose nonstop board was refused is not counted as 'none'", async () => {
      const t = await open("united", "/route-planner");
      try {
        let refuse = true;
        await t.context.route("**/api/route-flights?*", async (route) => {
          if (!refuse) return route.fallback();
          await route.fulfill({
            status: 429,
            contentType: "application/json",
            body: JSON.stringify({ error: "rate limit exceeded" }),
          });
        });
        const search = async (from: string, to: string) => {
          await t.page.locator("#origin").fill(from);
          await t.page.locator("#destination").fill(to);
          await t.page.keyboard.press("Enter");
          await t.page.waitForFunction(
            () => !document.getElementById("route-results")?.textContent?.includes("Finding")
          );
          await settle(t.page);
        };
        await search("IAH", "EWR");
        expect(plans()).toEqual([]);
        refuse = false;
        await search("IAH", "EWR");
        expect(plans()).toEqual([{ airline: "united", via: "form", found: "none" }]);
      } finally {
        await t.close();
      }
    });
  });

  describe("a plan", () => {
    flow("opened by its address, it is counted once as a link", async () => {
      const t = await open("united", "/route-planner?origin=DEN&destination=ORD");
      try {
        await settle(t.page);
        expect(plans()).toEqual([{ airline: "united", via: "link", found: "found" }]);
        expect(asked.filter((a) => a === VIEW_TAP)).toHaveLength(1);
        // The server drew it: the count did not need the plan API to be asked.
        expect(asked).not.toContain("GET /api/plan-route");
        await t.page.reload({ waitUntil: "load" });
        await settle(t.page);
        expect(plans()).toHaveLength(1);
        expect(answers()).toEqual([]);
      } finally {
        await t.close();
      }
    });

    flow("a search from the planner's form is counted once each, as a form", async () => {
      const t = await open("united", "/route-planner");
      try {
        await settle(t.page);
        expect(plans()).toEqual([]);
        const search = async (from: string, to: string) => {
          await t.page.locator("#origin").fill(from);
          await t.page.locator("#destination").fill(to);
          await t.page.keyboard.press("Enter");
          await t.page.waitForFunction(
            () => !document.getElementById("route-results")?.textContent?.includes("Finding")
          );
          await settle(t.page);
        };
        await search("DEN", "ORD");
        expect(asked).toContain("GET /api/plan-route");
        expect(plans()).toEqual([{ airline: "united", via: "form", found: "found" }]);
        await search("IAH", "EWR");
        expect(plans()).toHaveLength(2);
        expect(plans()[1]).toMatchObject({ airline: "united", via: "form" });
        // The address now names the search; reloading it is no new view.
        await t.page.reload({ waitUntil: "load" });
        await settle(t.page);
        expect(plans()).toHaveLength(2);
      } finally {
        await t.close();
      }
    });

    flow("the homepage's two-airport search lands on a counted plan", async () => {
      const t = await open("united", "/");
      try {
        await t.page.locator("#home-route-origin").fill("DEN");
        await t.page.locator("#home-route-destination").fill("ORD");
        await Promise.all([
          t.page.waitForURL(/\/route-planner\?/),
          t.page.locator("#home-route-search").locator('[type="submit"]').click(),
        ]);
        await t.page.waitForLoadState("load");
        await settle(t.page);
        expect(plans()).toEqual([{ airline: "united", via: "link", found: "found" }]);
      } finally {
        await t.close();
      }
    });

    flow(
      "the bare planner, and one that asks for two different airports, are no plan",
      async () => {
        for (const path of [
          "/route-planner",
          "/route-planner?origin=DEN",
          "/route-planner?origin=DEN&destination=DEN",
        ]) {
          const t = await open("united", path);
          try {
            await settle(t.page);
          } finally {
            await t.close();
          }
        }
        expect(plans()).toEqual([]);
        expect(asked).not.toContain(VIEW_TAP);
      }
    );
  });

  describe("what is not a person", () => {
    flow("a browser that says a program drives it sends nothing", async () => {
      for (const path of [
        `/check-flight/UA1932/${SOON}`,
        "/route-planner?origin=DEN&destination=ORD",
      ]) {
        const t = await open("united", path, { by: driven });
        try {
          expect(await t.page.evaluate(() => navigator.webdriver)).toBe(true);
          await settle(t.page);
        } finally {
          await t.close();
        }
      }
      expect(asked).not.toContain(VIEW_TAP);
      expect(answers()).toEqual([]);
      expect(plans()).toEqual([]);
    });

    flow("a headless browser under its own name runs the script and is not counted", async () => {
      const context = await headless.newContext({ serviceWorkers: "block" });
      try {
        await context.route(
          (url) => url.hostname !== "127.0.0.1",
          (route) => route.abort()
        );
        const page = await context.newPage();
        await page.goto(`${origin.united}/check-flight/UA1932/${SOON}`, { waitUntil: "load" });
        expect(await page.evaluate(() => navigator.userAgent)).toContain("Headless");
        await settle(page);
        // The beacon went out, and the server took its agent for a robot's.
        expect(asked).toContain(VIEW_TAP);
        expect(answers()).toEqual([]);
      } finally {
        await context.close();
      }
    });

    test("a plain fetch of the pages runs no script, so nothing is sent", async () => {
      for (const path of [
        `/check-flight/UA1932/${SOON}`,
        "/route-planner?origin=DEN&destination=ORD",
      ]) {
        const res = await fetch(`${origin.united}${path}`, { headers: { "user-agent": PERSON } });
        expect(res.status).toBe(200);
        await res.text();
      }
      expect(asked).toHaveLength(2);
      expect(answers()).toEqual([]);
      expect(plans()).toEqual([]);
    });
  });

  describe("the share control", () => {
    flow("a mouse's click on a dated answer is counted as a copy", async () => {
      const t = await open("united", `/check-flight/UA1932/${SOON}`);
      try {
        const link = t.page.locator("#flight-answer a[data-share]");
        const box = await link.boundingBox();
        if (!box) throw new Error("no share control on the page");
        await t.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await settle(t.page);
        expect(asked).toContain("POST /static/share/tap");
        expect(counted(COUNTERS.SHARE_CONTROL)).toEqual([
          { airline: "united", action: "shown" },
          { airline: "united", action: "copy" },
        ]);
        // The click stayed on the page: the control is a link to this address.
        expect(new URL(t.page.url()).pathname).toBe(`/check-flight/UA1932/${SOON}`);
      } finally {
        await t.close();
      }
    });

    flow("a finger's tap on a phone is counted, as a sheet where the browser has one", async () => {
      const t = await open("alaska", `/check-flight/AS12/${SOON}`, { touch: true });
      try {
        const hasSheet = await t.page.evaluate(() => typeof navigator.share === "function");
        const link = t.page.locator("#flight-answer a[data-share]");
        await link.scrollIntoViewIfNeeded();
        const box = await link.boundingBox();
        if (!box) throw new Error("no share control on the page");
        await t.page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
        await settle(t.page);
        expect(counted(COUNTERS.SHARE_CONTROL)).toEqual([
          { airline: "alaska", action: "shown" },
          { airline: "alaska", action: hasSheet ? "sheet" : "copy" },
        ]);
      } finally {
        await t.close();
      }
    });
  });

  describe("a homepage visit's first steps", () => {
    const steps = () => counted(COUNTERS.HOME_PAGE_STEP);
    // An address opened by the test is one typed in: no referrer, Sec-Fetch-Site none.
    const step = (airline: string, action: string, screen: string, source = "direct") => ({
      airline,
      action,
      screen,
      source,
    });

    flow("on a phone: the page, the field, a number and the form sent, each once", async () => {
      const t = await open("united", "/", { touch: true });
      try {
        await settle(t.page);
        expect(steps()).toEqual([step("united", "shown", "narrow")]);
        const field = t.page.locator("#home-flight-search-number");
        const check = t.page.locator("#home-flight-search").locator('[type="submit"]');
        await field.tap();
        await settle(t.page);
        // Check with nothing typed: the browser asks for a number, nothing is sent.
        await check.tap();
        await settle(t.page);
        expect(new URL(t.page.url()).pathname).toBe("/");
        await field.pressSequentially("1932");
        await t.page.locator("h1").tap();
        await field.tap();
        await field.pressSequentially("0");
        await field.fill("1932");
        await settle(t.page);
        expect(steps()).toEqual([
          step("united", "shown", "narrow"),
          step("united", "focused", "narrow"),
          step("united", "typed", "narrow"),
        ]);
        await Promise.all([t.page.waitForURL(/\/check-flight\/UA1932\//), check.tap()]);
        await t.page.waitForLoadState("load");
        await settle(t.page);
        expect(steps()).toEqual([
          step("united", "shown", "narrow"),
          step("united", "focused", "narrow"),
          step("united", "typed", "narrow"),
          step("united", "sent", "narrow"),
        ]);
        // The answer the form led to is counted on its own, as before.
        expect(answers()).toHaveLength(1);
        expect(answers()[0]).toMatchObject({ airline: "united" });
        // Nothing of what was typed went to the server but the step's word.
        expect(asked.filter((a) => a.includes("1932") && a.startsWith("POST"))).toEqual([]);
      } finally {
        await t.close();
      }
    });

    flow("on a desktop: half a screen down is reading on; a reload sends nothing", async () => {
      const t = await open("united", "/");
      try {
        await settle(t.page);
        await t.page.evaluate(() => window.scrollTo(0, window.innerHeight * 0.4));
        await settle(t.page);
        expect(steps()).toEqual([step("united", "shown", "wide")]);
        await t.page.evaluate(() => window.scrollTo(0, window.innerHeight * 0.6));
        await settle(t.page);
        await t.page.evaluate(() => window.scrollTo(0, window.innerHeight * 3));
        await settle(t.page);
        expect(steps()).toEqual([
          step("united", "shown", "wide"),
          step("united", "scrolled", "wide"),
        ]);
        spy.mockClear();
        await t.page.reload({ waitUntil: "load" });
        await t.page.locator("#home-flight-search-number").click();
        await t.page.locator("#home-flight-search-number").pressSequentially("1932");
        await t.page.evaluate(() => window.scrollTo(0, window.innerHeight * 2));
        await settle(t.page);
        expect(steps()).toEqual([]);
      } finally {
        await t.close();
      }
    });

    flow(
      "Alaska's homepage is its own site's count; the hub's answers in place and sends none",
      async () => {
        const as = await open("alaska", "/");
        try {
          await settle(as.page);
          expect(steps()).toEqual([step("alaska", "shown", "wide")]);
        } finally {
          await as.close();
        }
        spy.mockClear();
        const hub = await open("airline", "/");
        try {
          await settle(hub.page);
          await hub.page.evaluate(() => window.scrollTo(0, window.innerHeight * 2));
          await settle(hub.page);
          expect(steps()).toEqual([]);
        } finally {
          await hub.close();
        }
      }
    );

    flow("a visit from a search engine carries search on every step", async () => {
      const t = await open("united", "/", { referer: "https://www.google.com/" });
      try {
        await t.page.locator("#home-flight-search-number").click();
        await t.page.locator("#home-flight-search-number").pressSequentially("1932");
        await settle(t.page);
        expect(steps()).toEqual([
          step("united", "shown", "wide", "search"),
          step("united", "focused", "wide", "search"),
          step("united", "typed", "wide", "search"),
        ]);
        // The browser sent its referrer to the page, never to the count.
        expect(lastBeacon?.get("referer") ?? null).toBeNull();
      } finally {
        await t.close();
      }
    });

    flow("a click from one of the site's own pages is own", async () => {
      const t = await open("united", "/methodology");
      try {
        await Promise.all([
          t.page.waitForURL(`${origin.united}/`),
          t.page.evaluate(() => window.location.assign("/")),
        ]);
        await t.page.waitForLoadState("load");
        await settle(t.page);
        expect(steps()).toEqual([step("united", "shown", "wide", "own")]);
      } finally {
        await t.close();
      }
    });

    flow(
      "United's route search: a box taken up, then the search sent with both filled",
      async () => {
        const t = await open("united", "/", { touch: true });
        try {
          const from = t.page.locator("#home-route-origin");
          const to = t.page.locator("#home-route-destination");
          const find = t.page.locator("#home-route-search").locator('[type="submit"]');
          await from.scrollIntoViewIfNeeded();
          await from.tap();
          await to.tap();
          await settle(t.page);
          expect(steps()).toEqual([
            step("united", "shown", "narrow"),
            step("united", "route_focused", "narrow"),
          ]);
          // One box empty: not sent.
          await from.fill("DEN");
          await find.tap();
          await settle(t.page);
          expect(steps()).toHaveLength(2);
          await to.fill("ORD");
          await find.tap();
          await settle(t.page);
          expect(steps()).toEqual([
            step("united", "shown", "narrow"),
            step("united", "route_focused", "narrow"),
            step("united", "route_sent", "narrow"),
          ]);
          // The flight form's steps are its own: none of them was sent.
          expect(steps().filter((s) => s.action === "focused" || s.action === "sent")).toEqual([]);
          expect(asked.filter((a) => /DEN|ORD/.test(a) && a.startsWith("POST"))).toEqual([]);
        } finally {
          await t.close();
        }
      }
    );

    flow("a route search sent with a day picked is also route_dated", async () => {
      const t = await open("united", "/", { touch: true });
      try {
        const search = t.page.locator("#home-route-search");
        await t.page.locator("#home-route-origin").scrollIntoViewIfNeeded();
        await t.page.locator("#home-route-origin").fill("DEN");
        await t.page.locator("#home-route-destination").fill("ORD");
        await search.getByRole("button", { name: "Tomorrow" }).tap();
        const day = await t.page.locator("#home-route-date").inputValue();
        expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        await Promise.all([
          t.page.waitForURL(/\/route-planner\?/),
          search.locator('[type="submit"]').tap(),
        ]);
        await settle(t.page);
        expect(steps().filter((s) => s.action.startsWith("route_"))).toEqual([
          step("united", "route_focused", "narrow"),
          step("united", "route_sent", "narrow"),
          step("united", "route_dated", "narrow"),
        ]);
        expect(new URL(t.page.url()).searchParams.get("date")).toBe(day);
      } finally {
        await t.close();
      }
    });

    // Alaska's search counts under Alaska, so a read tells its sends from
    // United's; its plan lands as a link, where the planner's own form (the
    // text link's way before the search) counts as a form.
    flow("Alaska's route search counts its steps and its plan under Alaska", async () => {
      const t = await open("alaska", "/", { touch: true });
      try {
        const search = t.page.locator("#home-route-search");
        await t.page.locator("#home-route-origin").scrollIntoViewIfNeeded();
        await t.page.locator("#home-route-origin").tap();
        await t.page.locator("#home-route-origin").fill("SEA");
        await t.page.locator("#home-route-destination").fill("SFO");
        await search.getByRole("button", { name: "Tomorrow" }).tap();
        await Promise.all([
          t.page.waitForURL(/\/route-planner\?/),
          search.locator('[type="submit"]').tap(),
        ]);
        await t.page.waitForLoadState("load");
        await settle(t.page);
        expect(steps()).toEqual([
          step("alaska", "shown", "narrow"),
          step("alaska", "route_focused", "narrow"),
          step("alaska", "route_sent", "narrow"),
          step("alaska", "route_dated", "narrow"),
        ]);
        expect(plans()).toEqual([{ airline: "alaska", via: "link", found: "found" }]);
      } finally {
        await t.close();
      }
    });

    flow("a browser that says a program drives it sends no step", async () => {
      const t = await open("united", "/", { by: driven });
      try {
        await t.page.locator("#home-flight-search-number").click();
        await t.page.locator("#home-flight-search-number").pressSequentially("1932");
        await settle(t.page);
        expect(steps()).toEqual([]);
      } finally {
        await t.close();
      }
    });
  });
});
