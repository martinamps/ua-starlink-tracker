/**
 * A connection that hangs, in Chromium: each look-up a visitor waits on, and
 * each script a page needs, is held back for good, as an airport's Wi-Fi does.
 * The page must then say what happened, in a region a screen reader hears, and
 * let the visitor try again with what they typed still there.
 *
 * No address is opened. Every request the pages make is answered here by
 * createApp(db).dispatch, the visitor counter's script by a stand-in that
 * keeps the address it finds, a request for any other host is refused, and the
 * browser itself resolves no name. The browser's clock is moved by the tests.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, expect } from "bun:test";
import { type Browser, type BrowserContext, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { ANSWER_TIMEOUT_MS } from "../src/client/timed-fetch";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { addFlight, closeBrowser, snapshotInMemory } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const COUNTER = new URL(SITES.united.analytics?.scriptSrc ?? "http://none.invalid");
const PERSON =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const isoDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
const TRIP = ["UA1932", "UA4421", "UA881"].map((fn) => `${fn} on ${isoDay(now + 5 * DAY)}`);

let browser: Browser;
let db: Database;
let app: ReturnType<typeof createApp>;
const contexts: BrowserContext[] = [];

interface Line {
  /** What is held back: matched against the path, or the whole address on another host. */
  held: RegExp | null;
  /** Each request held, as what sends it on after all. */
  waiting: Array<() => Promise<void>>;
  /** A plan to answer with in place of the app's own. */
  plan?: object;
}

async function open(host: string, path: string, held: RegExp, width = 1280) {
  const line: Line = { held, waiting: [] };
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    serviceWorkers: "block",
    userAgent: PERSON,
  });
  contexts.push(context);
  context.setDefaultTimeout(5_000);
  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const own = url.host === UA || url.host === HUB;
    const answer = async () => {
      if (url.host === COUNTER.host) {
        const body = "window.counted = location.href; window.plausible = () => {};";
        return route.fulfill({ contentType: "text/javascript", body });
      }
      if (!own) return route.abort();
      if (line.plan && url.pathname === "/api/plan-route") {
        return route.fulfill({ json: line.plan });
      }
      const res = await app.dispatch(
        new Request(`http://x${url.pathname}${url.search}`, {
          headers: { ...req.headers(), "sec-fetch-site": "same-origin", host: url.host },
        })
      );
      // Playwright shows no route the address a redirect leads to, so the page goes there itself.
      const to = res.headers.get("location");
      if (to) {
        const body = `<script>location.replace(${JSON.stringify(to)})</script>`;
        return route.fulfill({ contentType: "text/html", body });
      }
      const headers = Object.fromEntries(
        [...res.headers].filter(([name]) => name !== "strict-transport-security")
      );
      return route
        .fulfill({ status: res.status, headers, body: Buffer.from(await res.arrayBuffer()) })
        .catch(() => {});
    };
    if (line.held?.test(own ? url.pathname : url.href)) line.waiting.push(answer);
    else await answer();
  });
  const page = await context.newPage();
  await page.clock.install();
  await page.goto(`http://${host}${path}`, { waitUntil: "commit" });
  return { page, line };
}

/** The page as its script leaves it, whether or not the load event ever comes. */
const ready = (page: Page) => page.waitForFunction(() => document.readyState !== "loading");
const held = async (line: Line, count: number) => {
  for (let i = 0; i < 250 && line.waiting.length < count; i++) await Bun.sleep(20);
  expect(line.waiting.length).toBeGreaterThanOrEqual(count);
};
const giveUp = async (page: Page, line: Line) => {
  await held(line, 1);
  await page.clock.fastForward(ANSWER_TIMEOUT_MS);
};
const said = (page: Page, id: string) =>
  page.evaluate((id) => {
    const el = document.getElementById(id);
    return (el?.textContent ?? "").replace(/\s+/g, " ").trim();
  }, id);
const heard = (page: Page, id: string) =>
  page.evaluate(
    (id) => !!document.getElementById(id)?.closest('[aria-live="polite"],[role="alert"]'),
    id
  );

browserDescribe(import.meta.path, NO_CHROMIUM, "a connection that hangs", () => {
  beforeAll(async () => {
    db = snapshotInMemory();
    app = createApp(db);
    browser = await chromium.launch({
      executablePath: CHROMIUM ?? undefined,
      timeout: 30_000,
      args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
    });
  }, 40_000);

  afterEach(async () => {
    for (const c of contexts.splice(0)) await c.close();
  });

  afterAll(async () => {
    await closeBrowser(browser);
    db?.close();
  });

  test("the hub's flight box says so and takes the same flight again", async () => {
    const { page, line } = await open(HUB, "/", /^\/api\/check-any-flight/);
    await ready(page);
    await page.fill("#hub-check-flight-number", "QR9999");
    await page.keyboard.press("Enter");
    await giveUp(page, line);
    await page.waitForFunction(
      () => !document.getElementById("hub-check-flight-result")?.hasAttribute("aria-busy")
    );
    expect(await said(page, "hub-check-flight-result")).toMatch(/Check your connection.*try again/);
    expect(await heard(page, "hub-check-flight-result")).toBe(true);
    line.held = null;
    await page.click('#hub-check-flight [type="submit"]');
    await page.waitForFunction(() =>
      /QR9999/.test(document.getElementById("hub-check-flight-result")?.textContent ?? "")
    );
  }, 30_000);

  test("the hub's route comparer says so aloud, and a late failure leaves a newer answer be", async () => {
    const { page, line } = await open(HUB, "/", /^\/api\/compare-route/);
    await ready(page);
    const compare = () => page.click('#hub-compare-route [type="submit"]');
    await page.fill('#hub-compare-route [name="origin"]', "SFO");
    await page.fill('#hub-compare-route [name="destination"]', "HNL");
    await compare();
    await giveUp(page, line);
    await page.waitForFunction(() =>
      /Check your connection/.test(document.getElementById("hub-compare-result")?.textContent ?? "")
    );
    expect(await heard(page, "hub-compare-result")).toBe(true);

    await compare();
    await held(line, 2);
    line.held = null;
    await compare();
    const answered = () =>
      page.waitForFunction(
        () => !document.getElementById("hub-compare-footer")?.classList.contains("hidden")
      );
    await answered();
    const answer = await said(page, "hub-compare-result");
    await page.clock.fastForward(ANSWER_TIMEOUT_MS);
    await page.waitForTimeout(100);
    expect(await said(page, "hub-compare-result")).toBe(answer);
  }, 30_000);

  for (const [host, asks] of [
    [UA, /^\/static\/recent\/UA/],
    [HUB, /^\/static\/trip\/check/],
  ] as const) {
    test(`a booking on ${host} asks past one slow flight, and gives up after two`, async () => {
      const { page, line } = await open(host, "/check-trip", asks);
      await ready(page);
      await page.fill("#trip-text", TRIP.join("\n"));
      await page.click('#trip-check [type="submit"]');
      const settled = () =>
        page.waitForFunction(
          () => !document.getElementById("trip-result")?.hasAttribute("aria-busy")
        );
      await giveUp(page, line);
      await held(line, 2);
      await page.clock.fastForward(ANSWER_TIMEOUT_MS);
      await settled();
      const text = await said(page, "trip-result");
      expect(text.match(/Couldn't get the answer here/g)).toHaveLength(TRIP.length);
      expect(text).not.toContain("Checking…");
      // The rest were not held one by one.
      expect(line.waiting).toHaveLength(2);
      expect(await page.inputValue("#trip-text")).toBe(TRIP.join("\n"));
      expect(await page.isEnabled('#trip-check [type="submit"]')).toBe(true);

      // One flight alone is slow: the others are asked for, and answered.
      await page.click('#trip-check [type="submit"]');
      await held(line, 3);
      line.held = null;
      await page.clock.fastForward(ANSWER_TIMEOUT_MS);
      await settled();
      const again = await said(page, "trip-result");
      expect(again.match(/Couldn't get the answer here/g)).toHaveLength(1);
    }, 30_000);
  }

  test("the route planner says so in an alert", async () => {
    const { page, line } = await open(UA, "/route-planner", /^\/api\/plan-route/);
    await ready(page);
    await page.fill("#origin", "DEN");
    await page.fill("#destination", "IAH");
    await page.click('#route-form [type="submit"]');
    await giveUp(page, line);
    await page.waitForSelector('#route-results [role="alert"]');
    expect(await said(page, "route-results")).toMatch(/Check your connection and try again/);
  }, 30_000);

  // Jacksonville to Chicago: the next nonstop has Starlink, and no connection
  // is worth offering, so the plan alone says that no flight has it.
  const nonstopAlone = async (held: RegExp, plan?: object) => {
    const tail = db
      .query<{ t: string }, []>(
        "SELECT TailNumber t FROM starlink_planes WHERE airline = 'UA' AND verified_wifi = 'Starlink' LIMIT 1"
      )
      .get()?.t as string;
    addFlight(db, tail, "UA1500", "JAX", now + DAY, {
      arrivalAirport: "ORD",
      lastUpdated: now - 1800,
    });
    const { page, line } = await open(UA, "/route-planner", held);
    line.plan = plan;
    await ready(page);
    await page.fill("#origin", "JAX");
    await page.fill("#destination", "ORD");
    await page.evaluate(() => {
      const json = Response.prototype.json;
      Response.prototype.json = async function () {
        const body = await json.call(this);
        document.body.dataset.read = "";
        return body;
      };
    });
    await page.click('#route-form [type="submit"]');
    // The clock moves only once the page has read the other half: before that,
    // both would be lost.
    await page.waitForSelector("body[data-read]");
    await giveUp(page, line);
    await page.waitForFunction(
      () => !/Finding flights/.test(document.getElementById("route-results")?.textContent ?? "")
    );
    return { page, line };
  };
  const NONE = "No flights with Starlink odds of 30% or more connect these airports";

  test("the planner never takes a lost list of nonstops for a route with no Starlink", async () => {
    const plan = { itineraries: [], baseline: null, message: NONE, page: null };
    const { page, line } = await nonstopAlone(/^\/api\/route-flights/, plan);
    expect(await said(page, "route-results")).toMatch(/Couldn't get the flights/);
    expect(await page.locator('#route-results [role="alert"]').count()).toBe(1);
    expect(await page.textContent("body")).not.toContain(NONE);
    line.held = null;
    await page.click('#route-form [type="submit"]');
    await page.waitForFunction(() =>
      /UA1500/.test(document.getElementById("route-flights")?.textContent ?? "")
    );
  }, 30_000);

  test("the planner says that nonstops are missing above the connections it has", async () => {
    const leg = { probability: 0.9, confidence: "high", n_observations: 9, duration_hours: 2 };
    const trip = {
      legs: [
        { ...leg, route: "JAX-IAH", flight_number: "UA1501" },
        { ...leg, route: "IAH-ORD", flight_number: "UA1502" },
      ],
      via: ["IAH"],
      coverage: "full",
      joint_probability: 0.81,
      at_least_one_probability: 0.99,
    };
    const plan = { itineraries: [trip], baseline: null, page: null };
    const { page } = await nonstopAlone(/^\/api\/route-flights/, plan);
    expect(await said(page, "route-results")).toMatch(/UA1501/);
    const missing = /couldn't get the list of nonstops.*may be missing/;
    expect(await said(page, "route-flights")).toMatch(missing);
    expect(await said(page, "airport-status")).toMatch(missing);
  }, 30_000);

  test("the planner lists the nonstops it has when the connections are lost", async () => {
    const { page } = await nonstopAlone(/^\/api\/plan-route/);
    expect(await said(page, "route-flights")).toMatch(/UA1500/);
    expect(await said(page, "route-results")).toMatch(/Couldn't get the connections/);
    expect(await page.locator('#route-results [role="alert"]').count()).toBe(1);
  }, 30_000);

  test("a code that is no airport's is still said to be, though it has no list of nonstops", async () => {
    const { page } = await open(UA, "/route-planner?origin=XQZ&destination=ORD", /^$/);
    await page.waitForFunction(() =>
      /No airport on record/.test(document.getElementById("route-results")?.textContent ?? "")
    );
  }, 30_000);

  const counted = (page: Page) =>
    page
      .waitForFunction(() => (window as unknown as { counted?: string }).counted)
      .then((address) => address.jsonValue());

  test("a planner link by city name is counted where the visitor arrived, then takes the codes", async () => {
    const path = "/route-planner?origin=Denver&destination=IAH&utm_source=friend";
    const { page, line } = await open(UA, path, new RegExp(COUNTER.host));
    await held(line, 1);
    await page.waitForFunction(
      () => !/Finding|^$/.test(document.getElementById("route-results")?.textContent ?? "")
    );
    await line.waiting[0]();
    expect(await counted(page)).toBe(`http://${UA}${path}`);
    await page.waitForFunction(() => window.location.search === "?origin=DEN&destination=IAH");
  }, 30_000);

  test("a flight checked before the counter came is counted on the page it was checked on", async () => {
    const { page, line } = await open(HUB, "/?utm_source=friend", new RegExp(COUNTER.host));
    await held(line, 1);
    await ready(page);
    const check = async (fn: string) => {
      await page.fill("#hub-check-flight-number", fn);
      await page.fill("#hub-check-flight-date", isoDay(now + 5 * DAY));
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        (fn) =>
          (document.getElementById("hub-check-flight-result")?.textContent ?? "").includes(fn),
        fn
      );
    };
    await check("UA1932");
    expect(new URL(page.url()).search).toBe("?utm_source=friend");
    await line.waiting[0]();
    expect(await counted(page)).toBe(`http://${HUB}/?utm_source=friend`);
    await page.waitForURL(/\/UA1932/, { waitUntil: "commit" });
  }, 30_000);

  test("the address waits no longer than ten seconds, or a link pressed, for a counter that hangs", async () => {
    const { page, line } = await open(UA, "/route-planner", new RegExp(COUNTER.host));
    await held(line, 1);
    await ready(page);
    const search = async (from: string) => {
      await page.fill("#origin", from);
      await page.fill("#destination", "IAH");
      await page.click('#route-form [type="submit"]');
      await page.waitForFunction(
        () => !/Finding/.test(document.getElementById("route-results")?.textContent ?? "")
      );
      await page.waitForTimeout(50);
    };
    await search("DEN");
    expect(new URL(page.url()).search).toBe("");
    await page.evaluate(() => {
      const link = document.createElement("a");
      link.href = "/fleet";
      link.addEventListener("click", (e) => e.preventDefault());
      document.body.append(link);
      link.click();
    });
    expect(new URL(page.url()).search).toBe("?origin=DEN&destination=IAH");
    await search("SFO");
    expect(new URL(page.url()).search).toBe("?origin=DEN&destination=IAH");
    await page.clock.fastForward(10_000);
    await page.waitForFunction(() => window.location.search === "?origin=SFO&destination=IAH");
  }, 30_000);

  test("the planner's list of cities gives up, and loads on the next try", async () => {
    const { page, line } = await open(UA, "/route-planner", /airport-picker/);
    await ready(page);
    await page.fill("#origin", "Denver");
    await page.fill("#destination", "IAH");
    await page.click('#route-form [type="submit"]');
    await giveUp(page, line);
    await page.waitForFunction(() =>
      /did not load.*try again/.test(document.getElementById("origin-hint")?.textContent ?? "")
    );
    line.held = null;
    await page.click('#route-form [type="submit"]');
    await page.waitForFunction(() => /origin=DEN/.test(window.location.search));
  }, 30_000);

  test("the visitor counter's script holds none of ours up", async () => {
    const { page, line } = await open(UA, "/check-trip", new RegExp(COUNTER.host));
    await held(line, 1);
    await page.fill("#trip-text", TRIP[0]);
    await page.click('#trip-check [type="submit"]');
    await page.waitForFunction(
      () =>
        (document.querySelector("[data-trip-answer]")?.textContent ?? "Checking…") !== "Checking…"
    );
  }, 30_000);

  test("a booking pasted before the page's script has come stays, with a line saying so", async () => {
    const { page, line } = await open(UA, "/check-trip", /^\/static\/check-trip/);
    await held(line, 1);
    const note = page.locator("#trip-loading");
    expect(await note.isVisible()).toBe(false);
    await page.fill("#trip-text", TRIP[0]);
    await page.click('#trip-check [type="submit"]');
    await page.waitForTimeout(300);
    expect(page.url()).toBe(`http://${UA}/check-trip`);
    expect(await page.inputValue("#trip-text")).toBe(TRIP[0]);
    expect(await note.isVisible()).toBe(true);
    expect(await heard(page, "trip-loading")).toBe(true);
    await line.waiting[0]();
    await note.waitFor({ state: "hidden" });
    await page.click('#trip-check [type="submit"]');
    await page.waitForSelector("[data-trip-row]");
  }, 30_000);

  test("the hub's flight box answers though the page's script never came", async () => {
    const { page, line } = await open(HUB, "/", /^\/static\/hub/);
    await held(line, 1);
    const day = isoDay(now + 5 * DAY);
    await page.fill("#hub-check-flight-number", "qr 9999");
    await page.fill("#hub-check-flight-date", day);
    await page.click('#hub-check-flight [type="submit"]', { noWaitAfter: true });
    await page.waitForURL(`http://${HUB}/check-flight/QR9999/${day}`, { waitUntil: "commit" });
    await page.waitForSelector("#hub-answer-check-result");
    expect(await said(page, "hub-answer-check-result")).toMatch(/QR9999/);
  }, 30_000);

  test("an undated page's answer keeps its words whole on a phone at twice the text size", async () => {
    const tail = db
      .query<{ t: string }, []>(
        "SELECT TailNumber t FROM starlink_planes WHERE airline = 'UA' AND verified_wifi = 'Starlink' LIMIT 1"
      )
      .get()?.t as string;
    addFlight(db, tail, "UA5991", "DEN", now + DAY, {
      arrivalAirport: "EWR",
      lastUpdated: now - 1800,
    });
    const { page } = await open(UA, "/check-flight/UA5991", /^$/, 390);
    await page.waitForLoadState("load");
    const broken = await page.evaluate(() => {
      document.documentElement.style.fontSize = "200%";
      const cut: string[] = [];
      let words = 0;
      const list = document.querySelector("main ul");
      const walk = document.createTreeWalker(list as Node, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        for (const m of (n.textContent ?? "").matchAll(/[A-Za-z]{2,}/g)) {
          words++;
          const r = document.createRange();
          r.setStart(n, m.index);
          r.setEnd(n, m.index + m[0].length);
          if (new Set([...r.getClientRects()].map((b) => Math.round(b.top))).size > 1) {
            cut.push(m[0]);
          }
        }
      }
      return { cut, words, text: list?.textContent };
    });
    expect(broken.text).toMatch(/Other dates/);
    expect(broken.words).toBeGreaterThan(5);
    expect(broken.cut).toEqual([]);
  }, 30_000);
});
