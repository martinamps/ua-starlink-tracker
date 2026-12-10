/**
 * The day chips before the flight form's date: Today, Tomorrow and Other day.
 *
 * The markup half holds which forms carry them and what a page arrives with.
 * The browser half runs the served bundle in Chromium, in Los Angeles at
 * 21:30, when the UTC day is already the next one: Today must be the
 * viewer's own day. That evening is set 40 days out, where an answer page is
 * an estimate and the server looks nothing up. Each site is served on a loopback port by
 * createApp(db).dispatch; the guard preloaded for every test
 * (tests/no-outside-hosts.ts) lets the browser resolve no other name.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { type Browser, type Page, chromium } from "playwright";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import { dayChipFor, localDay } from "../src/client/flight-search";
import { FlightSearchForm } from "../src/components/flight-search-form";
import { createApp } from "../src/server/app";
import { bodyOf, closeBrowser, openSnapshot } from "./helpers";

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
    throw new Error("no Chromium for tests/day-chips.test.ts: install Playwright's browser");
  }
  console.warn(
    "SKIPPED tests/day-chips.test.ts (browser half): no Chromium. Run `bun run install-browser`, or set EXTENSION_TEST_CHROMIUM."
  );
}

const form = (props: Partial<Parameters<typeof FlightSearchForm>[0]> = {}) =>
  renderToStaticMarkup(
    FlightSearchForm({ site: SITES.united, id: "f", withScript: false, ...props })
  );
const pressed = (html: string) =>
  [...html.matchAll(/data-day="(\w+)" aria-pressed="true"/g)].map((m) => m[1]);

describe("which forms carry the day chips", () => {
  test("a date form has three, in front of its date, in one labelled group", () => {
    const html = form({ prefillDate: true });
    const chips = html.match(/<fieldset id="f-days"[\s\S]*?<\/fieldset>/)?.[0] ?? "";
    expect(chips).toContain('<legend class="sr-only">Day</legend>');
    expect([...chips.matchAll(/data-day="(\w+)"/g)].map((m) => m[1])).toEqual([
      "today",
      "tomorrow",
      "other",
    ]);
    expect(chips).not.toContain('type="submit"');
    expect(html.indexOf('id="f-days"')).toBeLessThan(html.indexOf('id="f-date"'));
  });

  test("a browser that runs no scripts is not shown them", () => {
    expect(form()).toContain("[@media(scripting:none)]:hidden");
  });

  test("the onboard report form and a flown-flight form have none", () => {
    expect(form({ mode: "report" })).not.toContain("data-day-chips");
    expect(form({ requireDate: true })).not.toContain("data-day-chips");
  });

  // Air France's form shares its row with an aircraft-type select: a wider date
  // there squeezed the flight number to 45 px at 640.
  test("the date column widens for the chips only where no other field shares the row", () => {
    const dateColumn = (html: string) =>
      html.match(/<div class="([^"]*)"><label for="f-date"/)?.[1] ?? "";
    expect(dateColumn(form())).toContain("sm:w-52");
    const withExtra = form({ extra: <select name="x" /> });
    expect(withExtra).toContain("data-day-chips");
    expect(dateColumn(withExtra)).toBe("sm:w-44");
  });

  test("Today arrives pressed only where the page fills in the viewer's today", () => {
    expect(pressed(form({ prefillDate: true }))).toEqual(["today"]);
    expect(pressed(form({ prefillDate: true, date: "2026-12-20" }))).toEqual([]);
    expect(pressed(form())).toEqual([]);
  });

  test("the forms of the United, Alaska and hub homes all carry them", async () => {
    const db = openSnapshot();
    const app = createApp(db);
    for (const host of [
      SITES.united.canonicalHost,
      SITES.alaska.canonicalHost,
      SITES.airline.canonicalHost,
    ]) {
      const { status, text } = await bodyOf(app, "/", host);
      expect(status, host).toBe(200);
      expect(text, host).toMatch(/<fieldset id="[a-z-]+-days" data-day-chips=""/);
    }
    db.close();
  });
});

describe("dayChipFor", () => {
  // 23:30 local on the last day of a month: tomorrow is the next month.
  const night = new Date(2026, 10, 30, 23, 30);
  test("names the chip a date is, by the local calendar", () => {
    expect(localDay(0, night)).toBe("2026-11-30");
    expect(localDay(1, night)).toBe("2026-12-01");
    expect(dayChipFor("2026-11-30", night)).toBe("today");
    expect(dayChipFor("2026-12-01", night)).toBe("tomorrow");
    expect(dayChipFor("2026-12-02", night)).toBe("other");
    expect(dayChipFor("2026-11-29", night)).toBe("other");
    expect(dayChipFor("", night)).toBeNull();
  });
});

const DAY_MS = 86_400_000;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** 05:30 UTC, 40 days out: 21:30 the evening before in Los Angeles. */
const UTC_DAY = utcDay(Date.now() + 40 * DAY_MS);
const EVENING = new Date(`${UTC_DAY}T05:30:00Z`);
const TODAY = utcDay(EVENING.getTime() - DAY_MS);
const TOMORROW = UTC_DAY;
const LATER = utcDay(EVENING.getTime() + 10 * DAY_MS);

describe.skipIf(!CHROMIUM)("the chips in a browser", () => {
  let db: Database;
  let browser: Browser;
  const servers: Array<ReturnType<typeof Bun.serve>> = [];
  const origin: Record<string, string> = {};

  beforeAll(async () => {
    db = openSnapshot();
    const app = createApp(db);
    for (const key of ["united", "airline"] as const) {
      const host = SITES[key].canonicalHost;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (req) => {
          const url = new URL(req.url);
          const headers = new Headers(req.headers);
          headers.set("host", host);
          return app.dispatch(new Request(`http://x${url.pathname}${url.search}`, { headers }));
        },
      });
      servers.push(server);
      origin[key] = `http://127.0.0.1:${server.port}`;
    }
    browser = await chromium.launch({ executablePath: CHROMIUM ?? undefined, timeout: 30_000 });
  }, 60_000);

  afterAll(async () => {
    await closeBrowser(browser);
    for (const s of servers) s.stop(true);
    db?.close();
  });

  async function open(site: string, path: string, javaScriptEnabled = true) {
    const context = await browser.newContext({
      timezoneId: "America/Los_Angeles",
      viewport: { width: 390, height: 844 },
      javaScriptEnabled,
      serviceWorkers: "block",
    });
    context.setDefaultTimeout(5_000);
    await context.route(
      (url) => url.hostname !== "127.0.0.1",
      (route) => route.abort()
    );
    const page = await context.newPage();
    if (javaScriptEnabled) {
      await page.clock.setFixedTime(EVENING);
      // Plausible's own script is never fetched; this stands in for it, and
      // keeps what it was sent across a page change.
      await page.addInitScript(() => {
        Object.assign(window, {
          plausible: (
            name: string,
            options: { props: Record<string, string>; callback?: () => void }
          ) => {
            const sent = JSON.parse(sessionStorage.getItem("sent") ?? "[]");
            sent.push({ name, options: { props: options.props } });
            sessionStorage.setItem("sent", JSON.stringify(sent));
            options.callback?.();
          },
        });
      });
    }
    await page.goto(`${origin[site]}${path}`, { waitUntil: "load" });
    return { page, close: () => context.close() };
  }

  const states = (page: Page, id: string) =>
    page.$$eval(`#${id}-days button`, (bs) =>
      Object.fromEntries(
        bs.map((b) => [b.getAttribute("data-day"), b.getAttribute("aria-pressed")])
      )
    );
  const sent = (page: Page) =>
    page.evaluate(() => JSON.parse(sessionStorage.getItem("sent") ?? "[]"));

  test("Today is the viewer's own day, and Tomorrow the next, at a US evening", async () => {
    const { page, close } = await open("united", "/check-flight");
    const date = page.locator("#check-flight-form-date");
    expect(await date.inputValue()).toBe(TODAY);
    expect(await states(page, "check-flight-form")).toEqual({
      today: "true",
      tomorrow: "false",
      other: "false",
    });
    await page.getByRole("button", { name: "Tomorrow" }).click();
    expect(await date.inputValue()).toBe(TOMORROW);
    expect(await states(page, "check-flight-form")).toEqual({
      today: "false",
      tomorrow: "true",
      other: "false",
    });
    expect(await sent(page)).toEqual([
      { name: "Day chip", options: { props: { day: "tomorrow", form: "check-flight-form" } } },
    ]);
    // And the form goes to that day's answer.
    await page.locator("#check-flight-form-number").fill("ua 544");
    await Promise.all([
      page.waitForURL(new RegExp(`/check-flight/UA544/${TOMORROW}$`)),
      page.locator("#check-flight-form button[type=submit]").click(),
    ]);
    expect((await sent(page)).at(-1)).toEqual({
      name: "Check",
      options: { props: { form: "check-flight-form", day: "tomorrow" } },
    });
    await close();
  }, 30_000);

  test("works from the keyboard, and Other day hands over to the date field", async () => {
    const { page, close } = await open("united", "/check-flight");
    const date = page.locator("#check-flight-form-date");
    await page.getByRole("button", { name: "Tomorrow" }).focus();
    await page.keyboard.press("Enter");
    expect(await date.inputValue()).toBe(TOMORROW);
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Space");
    expect(await date.inputValue()).toBe(TODAY);
    await page.getByRole("button", { name: "Other day" }).click();
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("check-flight-form-date");
    // The picker closed with nothing picked: the field, and so the form, still
    // say today, and so does the pressed chip.
    await page.keyboard.press("Escape");
    expect(await date.inputValue()).toBe(TODAY);
    expect(await states(page, "check-flight-form")).toEqual({
      today: "true",
      tomorrow: "false",
      other: "false",
    });
    // An empty field has no day yet: Other day stays pressed after its tap.
    await date.fill("");
    expect(await states(page, "check-flight-form")).toEqual({
      today: "false",
      tomorrow: "false",
      other: "false",
    });
    await page.getByRole("button", { name: "Other day" }).click();
    expect((await states(page, "check-flight-form")).other).toBe("true");
    // A date set in the field presses the chip it is.
    await date.fill(LATER);
    expect(await states(page, "check-flight-form")).toEqual({
      today: "false",
      tomorrow: "false",
      other: "true",
    });
    await date.fill(TOMORROW);
    expect((await states(page, "check-flight-form")).tomorrow).toBe("true");
    await close();
  }, 30_000);

  test("a dated answer page presses the chip its date is", async () => {
    const { page, close } = await open("united", `/check-flight/UA544/${TOMORROW}`);
    expect((await states(page, "check-flight-form")).tomorrow).toBe("true");
    await close();
  }, 30_000);

  test("the hub's form asks for the day the chip picked", async () => {
    const { page, close } = await open("airline", "/");
    let asked = "";
    await page.route("**/api/check-any-flight?*", (route) => {
      asked = new URL(route.request().url()).searchParams.get("date") ?? "";
      return route.fulfill({ json: { hasStarlink: null, error: "test" } });
    });
    await page.locator("#hub-check-flight-number").fill("UA544");
    await page.locator("#hub-check-flight").getByRole("button", { name: "Tomorrow" }).click();
    await Promise.all([
      page.waitForRequest("**/api/check-any-flight?*"),
      page.locator("#hub-check-flight button[type=submit]").first().click(),
    ]);
    expect(asked).toBe(TOMORROW);
    expect((await sent(page)).at(-1)).toEqual({
      name: "Check",
      options: { props: { form: "hub-check-flight", day: "tomorrow" } },
    });
    await close();
  }, 30_000);

  test("with scripts off, the chips are hidden and the date field remains", async () => {
    const { page, close } = await open("united", "/check-flight", false);
    expect(await page.locator("#check-flight-form-days").isVisible()).toBe(false);
    expect(await page.locator("#check-flight-form-date").isVisible()).toBe(true);
    await close();
  }, 30_000);
});
