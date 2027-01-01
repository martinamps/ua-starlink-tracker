/**
 * The year of a date typed around New Year.
 *
 * The flight forms open on today, so a month and day typed there keep today's
 * year: on 31 Dec 2026 "01/02" made 2 Jan 2026, and the page said the flight
 * was "before our aircraft records begin"; on 1 Jan 2027 "12/30" made 30 Dec
 * 2027. As the form is sent, the date becomes the near one (settleTypedYear),
 * in the box and in what is asked. And an answer about a day that is truly a
 * year off says its year, where a bare "Jan 2" was read as the one coming.
 *
 * The browser half runs the served bundle on a loopback port with the
 * visitor's clock at the turn; only the address and the box are read, so no
 * answer's data matters.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, expect, setSystemTime } from "bun:test";
import { type Browser, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { settleTypedYear } from "../src/client/day-chips";
import { monthDay } from "../src/components/ui/format";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, describe, test } from "./browser";
import { bodyOf, closeBrowser, makeFreshDb, utc } from "./helpers";

describe("the year of a typed month and day", () => {
  const [EVE, NEW_YEAR] = ["2026-12-31", "2027-01-01"];

  test("is the near one, either side of the turn", () => {
    expect(settleTypedYear("2026-01-02", EVE, EVE)).toBe("2027-01-02");
    expect(settleTypedYear("2026-03-30", EVE, EVE)).toBe("2027-03-30");
    expect(settleTypedYear("2027-12-30", NEW_YEAR, NEW_YEAR)).toBe("2026-12-30");
    // On the page of a flight already flown, whose box holds last year.
    expect(settleTypedYear("2026-01-05", EVE, "2027-01-04")).toBe("2027-01-05");
  });

  test("stays where the date is one someone could mean", () => {
    for (const [value, today] of [
      [EVE, EVE],
      ["2026-12-30", EVE],
      ["2026-06-01", EVE],
      ["2027-12-05", NEW_YEAR],
      ["2027-01-02", NEW_YEAR],
    ]) {
      expect(settleTypedYear(value, today, today)).toBe(value);
    }
  });

  test("stays where the year was chosen, or the field held none", () => {
    expect(settleTypedYear("2025-12-31", EVE, EVE)).toBe("2025-12-31");
    expect(settleTypedYear("2026-01-02", "2027-01-02", EVE)).toBe("2026-01-02");
    expect(settleTypedYear("2026-01-02", "", EVE)).toBe("2026-01-02");
    expect(settleTypedYear("", EVE, EVE)).toBe("");
    // The page's own date, sent again untouched.
    expect(settleTypedYear("2026-01-02", "2026-01-02", EVE)).toBe("2026-01-02");
  });

  test("stays on a February 29 the next year hasn't got", () => {
    expect(settleTypedYear("2028-02-29", "2028-12-31", "2028-12-31")).toBe("2028-02-29");
  });
});

describe("a day a year off says its year", () => {
  afterEach(() => setSystemTime());

  test("in a month and day", () => {
    const eve = utc("2026-12-31T20:00:00Z");
    expect(monthDay("2026-01-02", eve)).toBe("Jan 2, 2026");
    expect(monthDay("2026-12-29", eve)).toBe("Dec 29");
    expect(monthDay("2027-01-02", eve)).toBe("Jan 2, 2027");
    const newYear = utc("2027-01-01T18:00:00Z");
    expect(monthDay("2027-12-30", newYear)).toBe("Dec 30, 2027");
    expect(monthDay("2027-01-02", newYear)).toBe("Jan 2");
  });

  test.each([
    ["2026-12-31T20:00:00Z", "2026-01-02", "Jan 2"],
    ["2027-01-01T18:00:00Z", "2027-12-30", "Dec 30"],
  ])("in the title of a flight's page read %s for %s", async (now, date, bare) => {
    setSystemTime(new Date(now));
    const db = makeFreshDb();
    try {
      const { text: html } = await bodyOf(
        createApp(db),
        `/check-flight/UA532/${date}`,
        SITES.united.canonicalHost
      );
      const title = html.match(/<title>([^<]*)/)?.[1] ?? "";
      expect(title).toContain(`${bare}, ${date.slice(0, 4)}`);
    } finally {
      db.close();
    }
  });
});

browserDescribe(import.meta.path, NO_CHROMIUM, "a date typed at the turn of the year", () => {
  let db: Database;
  let browser: Browser;
  const servers: Array<ReturnType<typeof Bun.serve>> = [];
  const origin: Record<string, string> = {};

  beforeAll(async () => {
    db = makeFreshDb();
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
  }, 40_000);

  /** Types `keys` over the month and day of the form's date at `at` in Los
   * Angeles and sends it: the box before and after, and the address asked. */
  async function send(site: string, path: string, at: string, flight: string, keys: string) {
    const context = await browser.newContext({
      timezoneId: "America/Los_Angeles",
      locale: "en-US",
      serviceWorkers: "block",
    });
    context.setDefaultTimeout(5_000);
    const asked: string[] = [];
    await context.route(
      (url) => url.hostname !== "127.0.0.1",
      (route) => route.abort()
    );
    // Only what is asked matters: an empty answer (204) leaves the page as it is.
    await context.route(/\/api\/check-any-flight\?|\/check-flight\/[^/]+\/\d{4}-/, (route) => {
      const url = new URL(route.request().url());
      asked.push(url.pathname + url.search);
      return route.fulfill({ status: 204 });
    });
    try {
      const page = await context.newPage();
      await page.clock.setFixedTime(at);
      await page.goto(`${origin[site]}${path}`, { waitUntil: "load" });
      const form = page.locator("form[data-flight-search]").first();
      const date = form.locator('input[name="date"]');
      const opened = await date.inputValue();
      await form.locator('input[name="flight_number"]').fill(flight);
      await date.focus();
      await page.keyboard.type(keys);
      const typed = await date.inputValue();
      const request = page.waitForRequest(/check-any-flight\?|\/check-flight\/[^/]+\/\d{4}-/);
      await page.keyboard.press("Enter");
      await request;
      return { opened, typed, sent: await date.inputValue(), asked: asked[0] };
    } finally {
      await context.close();
    }
  }

  test("United's form on New Year's Eve asks for the January ahead", async () => {
    const r = await send("united", "/check-flight", "2026-12-31T20:00:00Z", "UA532", "0102");
    expect(r).toEqual({
      opened: "2026-12-31",
      typed: "2026-01-02",
      sent: "2027-01-02",
      asked: "/check-flight/UA532/2027-01-02",
    });
  }, 30_000);

  test("and on New Year's Day for the December just gone", async () => {
    const r = await send("united", "/check-flight", "2027-01-01T18:00:00Z", "UA532", "1230");
    expect(r).toEqual({
      opened: "2027-01-01",
      typed: "2027-12-30",
      sent: "2026-12-30",
      asked: "/check-flight/UA532/2026-12-30",
    });
  }, 30_000);

  test("so does the all-airlines form, which answers in place", async () => {
    const r = await send("airline", "/", "2026-12-31T20:00:00Z", "AS330", "0102");
    expect(r.typed).toBe("2026-01-02");
    expect(r.sent).toBe("2027-01-02");
    expect(r.asked).toContain("date=2027-01-02");
  }, 30_000);
});
