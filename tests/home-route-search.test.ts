/**
 * The From/To search on United's and Alaska's homepages: the planner's own
 * boxes under the flight form, sending the two fields the planner reads to
 * the planner's address, and a day where one is picked. Shapes only, against
 * the snapshot.
 *
 * The browser half runs the served bundles in Chromium, in Los Angeles, on a
 * day 40 days out (as tests/day-chips.test.tsx does, for the same reason);
 * each site is served on a loopback port by createApp(db).dispatch.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Browser, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, describe, test } from "./browser";
import { addPlane, bodyOf, closeBrowser, makeSyntheticDb, openSnapshot } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS_HOST = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;

/** Each site with the search, and the two airports its empty boxes show. */
const SEARCH_SITES = [
  { name: "United", host: UA, placeholders: ["SFO", "EWR"], route: ["DEN", "ORD"] },
  { name: "Alaska", host: AS_HOST, placeholders: ["SEA", "SAN"], route: ["SEA", "SAN"] },
] as const;
const routeOf = (host: string) =>
  SEARCH_SITES.find((s) => s.host === host)?.route ?? SEARCH_SITES[0].route;

let db: Database;
let app: ReturnType<typeof createApp>;
const homes = new Map<string, string>();
const planners = new Map<string, string>();

beforeAll(async () => {
  db = openSnapshot();
  app = createApp(db);
  for (const { host } of SEARCH_SITES) {
    homes.set(host, (await bodyOf(app, "/", host)).text);
    planners.set(host, (await bodyOf(app, "/route-planner", host)).text);
  }
});
afterAll(() => db.close());

const formOf = (html: string, id: string) =>
  html.match(new RegExp(`<form id="${id}"[\\s\\S]*?</form>`))?.[0] ?? "";
const openTag = (form: string) => form.slice(0, form.indexOf(">") + 1);
const attr = (tag: string, name: string) => tag.match(new RegExp(` ${name}="([^"]*)"`))?.[1];
const inputs = (form: string) => form.match(/<input [^>]*>/g) ?? [];

for (const { name, host, placeholders } of SEARCH_SITES) {
  describe(`${name}'s homepage route search`, () => {
    const home = () => homes.get(host) ?? "";
    const planner = () => planners.get(host) ?? "";

    test("with no script it sends origin and destination to the planner's address", () => {
      const form = formOf(home(), "home-route-search");
      expect(form).not.toBe("");
      const tag = openTag(form);
      expect(attr(tag, "action")).toBe("/route-planner");
      expect((attr(tag, "method") ?? "GET").toUpperCase()).toBe("GET");
      // Nothing but the two airports goes in the address: the date has no name,
      // and its script adds a picked day.
      expect(inputs(form).map((i) => attr(i, "name"))).toEqual([
        "origin",
        "destination",
        undefined,
      ]);
      expect(form).toContain('type="submit"');
      // The address the form builds is one the planner serves, and its script reads.
      const source = readFileSync(join(import.meta.dir, "../src/client/route-planner.ts"), "utf8");
      expect(source).toContain('params.get("origin") && params.get("destination")');
    });

    test("its boxes are the planner's: same fields, same lazy names file, same airport order", () => {
      const search = formOf(home(), "home-route-search");
      const own = formOf(planner(), "route-form");
      const [searchTag, ownTag] = [openTag(search), openTag(own)];
      expect(attr(searchTag, "data-picker-src")).toBeTruthy();
      expect(attr(searchTag, "data-picker-src")).toBe(attr(ownTag, "data-picker-src"));
      expect(attr(searchTag, "data-busy-airports")).toBe(attr(ownTag, "data-busy-airports"));
      const textBoxes = (form: string) => inputs(form).filter((i) => attr(i, "type") === "text");
      for (const [i, box] of textBoxes(search).entries()) {
        const theirs = textBoxes(own)[i];
        for (const name of ["name", "maxLength", "autoComplete"]) {
          expect(attr(box, name), name).toBe(attr(theirs, name));
        }
        expect(box).toContain("required");
        // What the names script looks up beside each box.
        const id = attr(box, "id");
        expect(search).toContain(`id="${id}-hint"`);
        expect(search).toContain(`id="${id}-list"`);
        expect(search).toContain(`for="${id}"`);
      }
      expect(search).toContain('id="airport-status"');
    });

    test("it replaces the text link, under the flight form, and loads no names file itself", () => {
      expect(home()).not.toContain('id="home-route-board-link"');
      expect(home()).not.toContain("Or see which flights on a route have Starlink");
      expect(home().indexOf('id="home-flight-search"')).toBeGreaterThan(-1);
      expect(home().indexOf('id="home-flight-search"')).toBeLessThan(
        home().indexOf('id="home-route-search"')
      );
      const scripts = home().match(/<script [^>]*src="[^"]*"[^>]*>/g) ?? [];
      expect(scripts.some((s) => s.includes("/static/home-route-search."))).toBe(true);
      expect(scripts.some((s) => s.includes("airport-picker"))).toBe(false);
      for (const s of scripts.filter((s) => s.includes("/static/"))) expect(s).toContain("defer");
    });

    test("under the boxes, the flight form's day chips and a date, none picked at load", () => {
      const form = formOf(home(), "home-route-search");
      const chips =
        form.match(/<fieldset id="home-route-search-days"[\s\S]*?<\/fieldset>/)?.[0] ?? "";
      expect(chips).toContain("data-day-chips");
      expect(chips).toContain('<legend class="sr-only">Day</legend>');
      expect(
        [...chips.matchAll(/data-day="(\w+)"[^>]*>([^<]+)</g)].map((m) => [m[1], m[2]])
      ).toEqual([
        ["today", "Today"],
        ["tomorrow", "Tomorrow"],
        ["other", "Other day"],
      ]);
      expect(chips).not.toContain('aria-pressed="true"');
      // The same chips as the flight form above, word for word.
      const flightChips =
        home().match(/<fieldset id="home-flight-search-days"[\s\S]*?<\/fieldset>/)?.[0] ?? "";
      const buttons = (html: string) => html.match(/<button [\s\S]*?<\/button>/g) ?? [];
      expect(buttons(chips)).toEqual(
        buttons(flightChips).map((b) => b.replace('aria-pressed="true"', 'aria-pressed="false"'))
      );
      const date = inputs(form).find((i) => attr(i, "type") === "date") ?? "";
      expect(attr(date, "id")).toBe("home-route-date");
      expect(attr(date, "value")).toBeUndefined();
      expect(form).toContain('for="home-route-date"');
      // Like the flight form's date: any day may be picked, and the planner
      // answers one outside its window undated, as for its own form.
      for (const limit of ["min", "max", "required"]) expect(attr(date, limit)).toBeUndefined();
      // With no script the chips can't set a day, and a typed one would not be
      // sent: both are hidden, the button is not.
      const hidden = "[@media(scripting:none)]:hidden";
      expect(chips.slice(0, chips.indexOf(">"))).toContain(hidden);
      const dateBox = form.slice(form.lastIndexOf("<div", form.indexOf('for="home-route-date"')));
      expect(dateBox.slice(0, dateBox.indexOf(">"))).toContain(hidden);
      const submit = form.match(/<button type="submit"[^>]*>/)?.[0] ?? "";
      expect(submit).not.toContain(hidden);
    });

    test("its empty boxes show two airports the airline flies", () => {
      const form = formOf(home(), "home-route-search");
      const shown = inputs(form)
        .filter((i) => attr(i, "type") === "text")
        .map((i) => attr(i, "placeholder"));
      expect(shown).toEqual([...placeholders]);
    });
  });
}

test("the hub's homepage keeps its own form, with no route search", async () => {
  const hub = (await bodyOf(app, "/", HUB)).text;
  expect(hub).not.toContain('id="home-route-search"');
  expect(hub).not.toContain('id="home-route-date"');
  expect(hub).not.toContain("/static/home-route-search.");
});

const DAY_MS = 86_400_000;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

describe("a day sent on a red-eye route", () => {
  // The day a person picks is the day they leave, by their own calendar, as
  // the flight box's is: the planner reads it as the first leg's origin-local
  // day, so a flight that leaves late and lands after midnight links the day
  // it leaves.
  test("its flight links the day it leaves, not the day it lands", async () => {
    const db = makeSyntheticDb();
    const day = utcDay(Date.now() + 40 * DAY_MS);
    // 22:00 at UTC-8 is 22:00 in a Los Angeles winter and 23:00 in its
    // summer: the evening of `day` either way, landing in Houston after midnight.
    const leaves = Date.parse(`${day}T22:00:00-08:00`) / 1000;
    const lands = leaves + 3.5 * 3600;
    expect(
      new Date(lands * 1000).toLocaleDateString("en-CA", { timeZone: "America/Chicago" })
    ).not.toBe(day);
    addPlane(db, "N70001", "Starlink");
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
       VALUES ('N70001', 'UA6021', 'LAX', 'IAH', ?, ?, ?, 'UA')`
    ).run(leaves, lands, leaves);
    const app = createApp(db);
    const { status, text } = await bodyOf(
      app,
      `/route-planner?${new URLSearchParams({ origin: "LAX", destination: "IAH", date: day })}`,
      UA
    );
    expect(status).toBe(200);
    const links = [...text.matchAll(/\/check-flight\/UA6021(\/[\d-]+)?/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) expect(link).toBe(`/${day}`);
    expect(text).toMatch(new RegExp(`id="travel-date"[^>]*value="${day}"`));
    db.close();
  });
});

/** 05:30 UTC, 40 days out: 21:30 the evening before in Los Angeles, 22:30 in
 * its summer. */
const UTC_DAY = utcDay(Date.now() + 40 * DAY_MS);
const EVENING = new Date(`${UTC_DAY}T05:30:00Z`);
const TODAY = utcDay(EVENING.getTime() - DAY_MS);
const TOMORROW = UTC_DAY;
/** When UTC_DAY begins in Los Angeles: 07:00 UTC in its summer, 08:00 in its
 * winter. Typed as 08:00 alone, this failed on every day whose 40th day ahead
 * was in summer time, from February 3, 2027. */
const PACIFIC_MIDNIGHT = [7, 8]
  .map((hour) => Date.parse(`${UTC_DAY}T0${hour}:00:00Z`))
  .find(
    (ms) =>
      new Date(ms).toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" }) === UTC_DAY
  ) as number;

browserDescribe(import.meta.path, NO_CHROMIUM, "the day choice in a browser", () => {
  let browserDb: Database;
  let browser: Browser;
  const servers: Array<ReturnType<typeof Bun.serve>> = [];
  /** Each site's loopback address, by its host. */
  const bases = new Map<string, string>();

  beforeAll(async () => {
    browserDb = openSnapshot();
    const site = createApp(browserDb);
    for (const { host } of SEARCH_SITES) {
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (req) => {
          const url = new URL(req.url);
          const headers = new Headers(req.headers);
          headers.set("host", host);
          return site.dispatch(new Request(`http://x${url.pathname}${url.search}`, { headers }));
        },
      });
      servers.push(server);
      bases.set(host, `http://127.0.0.1:${server.port}`);
    }
    browser = await chromium.launch({ executablePath: CHROMIUM ?? undefined, timeout: 30_000 });
  }, 60_000);

  afterAll(async () => {
    await closeBrowser(browser);
    for (const server of servers) server.stop(true);
    browserDb?.close();
  }, 40_000);

  async function open(javaScriptEnabled = true, at = EVENING, width = 390, host: string = UA) {
    const base = bases.get(host) ?? "";
    const context = await browser.newContext({
      timezoneId: "America/Los_Angeles",
      viewport: { width, height: 844 },
      javaScriptEnabled,
      serviceWorkers: "block",
    });
    context.setDefaultTimeout(5_000);
    context.setDefaultNavigationTimeout(10_000);
    await context.route(
      (url) => url.hostname !== "127.0.0.1",
      (route) => route.abort()
    );
    const page = await context.newPage();
    if (javaScriptEnabled) {
      await page.clock.setFixedTime(at);
      // Plausible's own script is never fetched; this stands in for it.
      await page.addInitScript(() => {
        const sent: unknown[] = [];
        Object.assign(window, {
          sent,
          plausible: (name: string, options: unknown) => sent.push({ name, options }),
        });
      });
    }
    await page.goto(`${base}/`, { waitUntil: "load" });
    const [origin, destination] = routeOf(host);
    await page.locator("#home-route-origin").fill(origin);
    await page.locator("#home-route-destination").fill(destination);
    return { page, close: () => context.close() };
  }

  const search = (page: Page) => page.locator("#home-route-search");
  const chip = (page: Page, name: string) => search(page).getByRole("button", { name });
  const pressed = (page: Page) =>
    page.$$eval("#home-route-search-days button", (bs) =>
      bs.filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.dataset.day)
    );
  /** Sends the search and waits for the planner's address. */
  async function send(page: Page): Promise<URL> {
    await Promise.all([
      page.waitForURL(/\/route-planner\?/),
      search(page).locator('[type="submit"]').click(),
    ]);
    await page.waitForLoadState("load");
    return new URL(page.url());
  }

  test("with no day picked the address is the two codes alone, as before", async () => {
    const { page, close } = await open();
    expect(await pressed(page)).toEqual([]);
    expect(await page.locator("#home-route-date").inputValue()).toBe("");
    const url = await send(page);
    expect(`${url.pathname}${url.search}`).toBe("/route-planner?origin=DEN&destination=ORD");
    await close();
  }, 30_000);

  test("Tomorrow at a US evening is the viewer's tomorrow, and the planner keeps it", async () => {
    const { page, close } = await open();
    await chip(page, "Tomorrow").click();
    expect(await page.locator("#home-route-date").inputValue()).toBe(TOMORROW);
    expect(await pressed(page)).toEqual(["tomorrow"]);
    expect(await page.evaluate(() => (window as unknown as { sent: unknown[] }).sent)).toEqual([
      { name: "Day chip", options: { props: { day: "tomorrow", form: "home-route-search" } } },
    ]);
    const url = await send(page);
    expect(`${url.pathname}${url.search}`).toBe(
      `/route-planner?origin=DEN&destination=ORD&date=${TOMORROW}`
    );
    // The planner's own form holds the day, and a search from it keeps it.
    const date = page.locator("#travel-date");
    expect(await date.inputValue()).toBe(TOMORROW);
    await page.locator("#destination").fill("LAX");
    await page.locator("#route-form button[type=submit]").click();
    await page.waitForURL(/destination=LAX/);
    expect(new URL(page.url()).searchParams.get("date")).toBe(TOMORROW);
    expect(await date.inputValue()).toBe(TOMORROW);
    await close();
  }, 30_000);

  test("near midnight, Today is the day of the tap, by the viewer's clock", async () => {
    // 23:59:30 in Los Angeles, already the next day in UTC.
    const lateEvening = new Date(PACIFIC_MIDNIGHT - 30_000);
    const { page, close } = await open(true, lateEvening);
    await chip(page, "Today").click();
    expect(await page.locator("#home-route-date").inputValue()).toBe(TODAY);
    // Past midnight, the page still open: Today is now the new day, and the
    // day picked before it says Other day.
    await page.clock.setFixedTime(new Date(PACIFIC_MIDNIGHT + 30_000));
    await page.locator("#home-route-date").dispatchEvent("change");
    expect(await pressed(page)).toEqual(["other"]);
    await chip(page, "Today").click();
    expect(await page.locator("#home-route-date").inputValue()).toBe(TOMORROW);
    const url = await send(page);
    expect(url.searchParams.get("date")).toBe(TOMORROW);
    await close();
  }, 30_000);

  test("Other day hands over to the date, which goes as picked, past or far ahead", async () => {
    const { page, close } = await open();
    await chip(page, "Other day").click();
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("home-route-date");
    await page.keyboard.press("Escape");
    expect(await pressed(page)).toEqual(["other"]);
    // As the flight box: no limit on the field; the planner answers a day
    // outside its window as an undated plan, as it does for its own form.
    for (const day of [
      utcDay(EVENING.getTime() - 30 * DAY_MS),
      utcDay(EVENING.getTime() + 400 * DAY_MS),
    ]) {
      if (!page.url().endsWith("/")) await page.goto(`${bases.get(UA)}/`, { waitUntil: "load" });
      await page.locator("#home-route-origin").fill("DEN");
      await page.locator("#home-route-destination").fill("ORD");
      await page.locator("#home-route-date").fill(day);
      expect(await pressed(page)).toEqual(["other"]);
      const url = await send(page);
      expect(url.searchParams.get("date")).toBe(day);
      expect(await page.locator("#origin").inputValue()).toBe("DEN");
    }
    await close();
  }, 30_000);

  // The field reads empty with part of a date in it, so the plan came back with
  // no date and no word about it.
  for (const width of [390, 1280]) {
    test(`a date typed in part stops at its box at ${width}px, and goes once it is whole`, async () => {
      const { page, close } = await open(true, EVENING, width);
      const date = page.locator("#home-route-date");
      const asked = page.locator("#home-route-date:focus");
      await page.evaluate(() => {
        const field = document.getElementById("home-route-date") as HTMLInputElement;
        field.addEventListener("invalid", () => field.setAttribute("data-said", ""));
      });
      const [, month, day] = TOMORROW.split("-");
      await date.focus();
      await page.keyboard.type(`${month}${day}`);
      expect(await date.inputValue()).toBe("");
      await search(page).locator('[type="submit"]').click();
      // Said by the browser, at the box, which takes the focus back.
      await page.locator("#home-route-date[data-said]").waitFor();
      expect(await asked.count()).toBe(1);
      expect(await date.evaluate((d: HTMLInputElement) => d.validationMessage)).not.toBe("");
      expect(new URL(page.url()).pathname).toBe("/");
      // The boxes keep their airports, and a whole date sends it.
      await date.fill(TOMORROW);
      const url = await send(page);
      expect(`${url.pathname}${url.search}`).toBe(
        `/route-planner?origin=DEN&destination=ORD&date=${TOMORROW}`
      );
      await close();
    }, 30_000);
  }

  test("part of a date taken out again is no date: the search goes as it always did", async () => {
    const { page, close } = await open();
    const date = page.locator("#home-route-date");
    await date.focus();
    await page.keyboard.type("0");
    await page.keyboard.press("Backspace");
    const url = await send(page);
    expect(`${url.pathname}${url.search}`).toBe("/route-planner?origin=DEN&destination=ORD");
    await close();
  }, 30_000);

  const box = async (page: Page, selector: string) => {
    const b = await page.locator(selector).boundingBox();
    if (!b) throw new Error(`${selector} is not on the page`);
    return b;
  };
  const submit = "#home-route-search button[type=submit]";

  for (const { name, host, route } of SEARCH_SITES) {
    const plain = `/route-planner?origin=${route[0]}&destination=${route[1]}`;

    test(`${name}: on a phone the date shares its row with the button, under the chips`, async () => {
      const { page, close } = await open(true, EVENING, 390, host);
      const [to, chips, date, button] = await Promise.all(
        ["#home-route-destination", "#home-route-search-days", "#home-route-date", submit].map(
          (s) => box(page, s)
        )
      );
      expect(chips.y).toBeGreaterThan(to.y + to.height);
      expect(date.y).toBeGreaterThan(chips.y + chips.height);
      expect(Math.abs(button.y - date.y)).toBeLessThan(2);
      await close();
    }, 30_000);

    // An airport box's list floats over what is under it from sm up: the button
    // stays beside the boxes, where no list covers it.
    test(`${name}: on a desktop the button stays beside the boxes, the day under them`, async () => {
      const { page, close } = await open(true, EVENING, 1280, host);
      const [to, chips, button] = await Promise.all(
        ["#home-route-destination", "#home-route-search-days", submit].map((s) => box(page, s))
      );
      expect(Math.abs(button.y - to.y)).toBeLessThan(2);
      expect(button.x).toBeGreaterThan(to.x + to.width);
      expect(chips.y).toBeGreaterThan(to.y + to.height);
      // Its list open, the button still takes the click.
      await page.locator("#home-route-destination").fill(route[1]);
      await page.locator("#home-route-destination-list").waitFor({ state: "visible" });
      const url = await send(page);
      expect(`${url.pathname}${url.search}`).toBe(plain);
      await close();
    }, 30_000);

    // With fixed widths side by side, the chips and the date once made the
    // page scroll sideways under large text from sm up: 233px at 200% and
    // 640px, 121px at 768px. Large text is a root font size, as a browser's
    // own text setting gives one. On a phone (390px) the parts stack.
    for (const [width, scale] of [
      [390, 2],
      [640, 1.5],
      [640, 2],
      [768, 1],
      [768, 2],
      [820, 2],
    ] as const) {
      test(`${name}: at ${scale * 100}% text and ${width}px the page doesn't scroll sideways`, async () => {
        const { page, close } = await open(true, EVENING, width, host);
        const overflow = await page.evaluate((s) => {
          const root = document.documentElement;
          root.style.fontSize = `${s * 100}%`;
          return root.scrollWidth - root.clientWidth;
        }, scale);
        expect(overflow).toBe(0);
        const [form, to, chips, date, button] = await Promise.all(
          [
            "#home-route-search",
            "#home-route-destination",
            "#home-route-search-days",
            "#home-route-date",
            submit,
          ].map((s) => box(page, s))
        );
        for (const b of [to, chips, date, button]) {
          expect(b.x).toBeGreaterThanOrEqual(form.x - 0.5);
          expect(b.x + b.width).toBeLessThanOrEqual(form.x + form.width + 0.5);
        }
        if (width >= 640) expect(Math.abs(button.y - to.y)).toBeLessThan(2);
        expect(chips.y).toBeGreaterThan(to.y + to.height);
        await close();
      }, 30_000);
    }

    test(`${name}: with scripts off, no chips or date show, and the address is as before`, async () => {
      const { page, close } = await open(false, EVENING, 390, host);
      expect(await page.locator("#home-route-search-days").isVisible()).toBe(false);
      expect(await page.locator("#home-route-date").isVisible()).toBe(false);
      // The button keeps a row of its own on a phone, as before.
      const [to, button] = await Promise.all([
        box(page, "#home-route-destination"),
        box(page, submit),
      ]);
      expect(button.y).toBeGreaterThan(to.y + to.height);
      const url = await send(page);
      expect(`${url.pathname}${url.search}`).toBe(plain);
      await close();
    }, 30_000);
  }

  test("Alaska: a day picked goes to Alaska's planner, which plans the two airports on it", async () => {
    const { page, close } = await open(true, EVENING, 390, AS_HOST);
    await chip(page, "Tomorrow").click();
    expect(await page.locator("#home-route-date").inputValue()).toBe(TOMORROW);
    const url = await send(page);
    expect(`${url.pathname}${url.search}`).toBe(
      `/route-planner?origin=SEA&destination=SAN&date=${TOMORROW}`
    );
    expect(new URL(page.url()).origin).toBe(bases.get(AS_HOST));
    expect(await page.locator("#origin").inputValue()).toBe("SEA");
    expect(await page.locator("#destination").inputValue()).toBe("SAN");
    expect(await page.locator("#travel-date").inputValue()).toBe(TOMORROW);
    await close();
  }, 30_000);
});
