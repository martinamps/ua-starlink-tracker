/**
 * The legs of a number after the browser's own look-up. Beside odds, a leg that
 * no Starlink plane is down to fly was sent with lowered ones; a look-up that
 * ran and found no plane brings its usual ones back, as on the leg's own page.
 * Beside one leg's known plane, the other leg is looked up and answered in its
 * row, dated page or not. One that didn't run changes nothing. Nothing leaves
 * this machine.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, expect } from "bun:test";
import { type Browser, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { setUnitedChecksStop } from "../src/airlines/united-checks";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { FR24_SHED_NOTE } from "../src/api/lookup-notes";
import type { CheckFlightBody } from "../src/client/flight-answer";
import { departureLocalDate } from "../src/database/assignment-log";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, describe, test } from "./browser";
import { addFleet, addFlight, addPlane, bodyOf, closeBrowser, makeFreshDb } from "./helpers";

const UA = SITES.united.canonicalHost;
const now = unixNow();
const today = Math.floor(now / DAY_SEC) * DAY_SEC;
const PATH = `/check-flight/UA837/${new Date((today + DAY_SEC) * 1000).toISOString().slice(0, 10)}`;

/** When UA839 leaves SFO each day and, minutes later, LAX: on one date there. */
const SOON = now + 2 * 3600;
const LEAVES =
  departureLocalDate("SFO", SOON) === departureLocalDate("SFO", SOON + 300) ? SOON : SOON - 600;
/** Its one departure whose plane we know, a day ahead. */
const KNOWN = LEAVES + DAY_SEC + 300;

const ODDS: CheckFlightBody = {
  hasStarlink: null,
  flights: [],
  confidence: "predicted",
  prediction: { probability: 0.3, n_observations: 12 },
  message: "~30% Starlink probability.",
};

browserDescribe(import.meta.path, NO_CHROMIUM, "each leg's odds after the live look-up", () => {
  let browser: Browser;
  let db: Database;
  let html = "";
  /** Flown at `time` on each of the `days` before, on `tail`: "N1YES" once where it is "mostly not". */
  const fly = (
    [fn, from, to]: string[],
    time: number,
    tail: "N1YES" | "N1NOT" | "mostly not",
    days = [1, 2, 3, 4, 5, 6]
  ) => {
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, 14400, ?, ?, 20)`
    ).run(fn, from, to, now - 30 * DAY_SEC, now - 3600);
    for (const d of days) {
      const dep = time - d * DAY_SEC;
      const plane = tail !== "mostly not" ? tail : d === 6 ? "N1YES" : "N1NOT";
      db.query(
        `INSERT INTO flight_assignment_log
           (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
            starlink, departure_time, arrival_time, first_seen, last_seen)
         VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
      ).run(fn, departureLocalDate(from, dep), from, to, plane, dep, dep + 14400, dep, dep);
    }
  };

  beforeAll(async () => {
    setAssignmentFetcher(async () => []);
    db = makeFreshDb();
    addPlane(db, "N1YES", "Starlink", { aircraft: "Boeing 737 MAX 8" });
    addFleet(db, "N1YES", "confirmed", { aircraftType: "Boeing 737 MAX 8" });
    addFleet(db, "N1NOT", "negative", { aircraftType: "Boeing 777-222", verifiedWifi: "None" });
    fly(["UA837", "SFO", "NRT"], today + 20 * 3600, "N1NOT");
    fly(["UA837", "NRT", "KHH"], today + 9 * 3600, "N1YES");
    fly(["UA839", "SFO", "LAX"], LEAVES, "mostly not");
    fly(["UA839", "LAX", "SEA"], LEAVES + 300, "N1YES");
    addFlight(db, "N1YES", "UA839", "LAX", KNOWN, { arrivalAirport: "SEA", lastUpdated: now });
    // One route on one day, another on the next.
    fly(["UA841", "SFO", "LAX"], LEAVES, "N1NOT", [1, 3, 5]);
    fly(["UA841", "SEA", "DEN"], LEAVES, "N1YES", [2, 4, 6]);
    addFlight(db, "N1YES", "UA841", "SEA", LEAVES + DAY_SEC, {
      arrivalAirport: "DEN",
      lastUpdated: now,
    });
    html = (await bodyOf(createApp(db), PATH, UA)).text;
    browser = await chromium.launch({ executablePath: CHROMIUM ?? undefined, timeout: 30_000 });
  }, 40_000);

  afterAll(async () => {
    setAssignmentFetcher(null);
    await closeBrowser(browser);
    db?.close();
  });

  /** The page at `path` as `sent`, its look-ups answered by `answer`; what `read` finds on it. */
  async function open<T>(
    path: string,
    sent: string,
    answer: (query: URLSearchParams) => CheckFlightBody,
    read: (page: Page) => Promise<T>,
    /** The browser says that no program drives it, as a visitor's does. */
    visitor = false
  ): Promise<T> {
    const context = await browser.newContext({ serviceWorkers: "block" });
    context.setDefaultTimeout(5_000);
    if (visitor) {
      await context.addInitScript(() =>
        Object.defineProperty(navigator, "webdriver", { get: () => false })
      );
    }
    try {
      const app = createApp(db);
      await context.route("**/*", async (route) => {
        const { host, pathname, searchParams } = new URL(route.request().url());
        if (host !== UA) return route.abort();
        if (pathname === "/api/check-flight") return route.fulfill({ json: answer(searchParams) });
        if (pathname === path) return route.fulfill({ contentType: "text/html", body: sent });
        const file = await app.dispatch(
          new Request(`http://x${pathname}`, { headers: { Host: UA } })
        );
        return route.fulfill({
          status: file.status,
          contentType: file.headers.get("content-type") ?? undefined,
          body: Buffer.from(await file.arrayBuffer()),
        });
      });
      const page = await context.newPage();
      await page.goto(`https://${UA}${path}`);
      return await read(page);
    } finally {
      await context.close();
    }
  }

  /** The list once the page's own look-up has answered `body`. The page as sent
   * has the first leg lowered to 4%, from its usual 20%. */
  function listAfter(body: CheckFlightBody): Promise<string[]> {
    const sent = html.replace(
      /(id="check-flight-config"[^>]*>)([\s\S]*?)(<\/script>)/,
      (_, open, json, close) => {
        const config = JSON.parse(json);
        const [first, ...rest] = config.legOdds;
        config.legOdds = [{ ...first, probability: 0.04, usual: 0.2 }, ...rest];
        return `${open}${JSON.stringify(config)}${close}`;
      }
    );
    return open(
      PATH,
      sent,
      () => body,
      async (page) => {
        await page.locator("#flight-answer:not([aria-busy])", { hasText: "Based on" }).waitFor();
        return page.locator("#flight-answer [data-legs] li").allInnerTexts();
      }
    );
  }
  const about = (rows: string[]) =>
    rows.map((r) => r.match(/[A-Z]{3} → [A-Z]{3}|\d+%/g)?.join(" "));

  test("one that ran gives a leg its usual odds back", async () => {
    const rows = about(await listAfter(ODDS));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toBe("SFO → NRT 20%");
  }, 20_000);

  test("one that didn't run leaves them as sent", async () => {
    const rows = about(await listAfter({ ...ODDS, message: `${ODDS.message} ${FR24_SHED_NOTE}` }));
    expect(rows[0]).toBe("SFO → NRT 4%");
  }, 20_000);

  test("one that finds a leg cancelled says so in its odds' place", async () => {
    const off = [{ origin: "SFO", destination: "NRT", confirmed: true }];
    const rows = await listAfter({ ...ODDS, cancelled_legs: off });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatch(/SFO → NRT\s+Cancelled$/);
    expect(about(rows)[1]).toMatch(/^NRT → KHH \d+%$/);
  }, 20_000);

  const NO: CheckFlightBody = {
    hasStarlink: false,
    flights: [],
    fallback: {
      segments: [
        {
          tail_number: "N1NOT",
          aircraft_model: "Boeing 777-222",
          origin: "SFO",
          destination: "LAX",
          departure_time: null,
          hasStarlink: false,
        },
      ],
    },
  };
  /** The page of the day whose Los Angeles to Seattle plane we know. */
  const partial = async (body: CheckFlightBody, visitor: boolean) => {
    const path = `/check-flight/UA839/${departureLocalDate("LAX", KNOWN)}`;
    const sent = (await bodyOf(createApp(db), path, UA)).text;
    const asked: string[] = [];
    const rows = await open(
      path,
      sent,
      (query) => {
        asked.push(`${query.get("origin")}-${query.get("destination")}`);
        return body;
      },
      async (page) => {
        await page.waitForLoadState("networkidle");
        return page.locator("#flight-answer [data-legs] li").allInnerTexts();
      },
      visitor
    );
    return { asked, rows: rows.map((r) => r.replace(/\s+/g, " ")) };
  };

  test("a leg beside a known one gets its own look-up's answer in its row", async () => {
    const { asked, rows } = await partial(NO, true);
    expect(asked).toEqual(["SFO-LAX"]);
    expect(rows[0]).toBe("San Francisco → Los Angeles SFO → LAX · 777 No");
    expect(rows[1]).toMatch(/^Los Angeles → Seattle.* LAX → SEA · .* (Yes|Planned can change)$/);
  }, 20_000);

  test("its row stays as sent where none ran, and no program asks", async () => {
    const shed = await partial({ ...ODDS, message: FR24_SHED_NOTE }, true);
    const robot = await partial(NO, false);
    expect(shed.asked).toHaveLength(1);
    expect(robot.asked).toEqual([]);
    expect(shed.rows).toEqual(robot.rows);
    expect(shed.rows[0]).toMatch(/no schedule or plane yet (About )?[<\d]+% chance$/);
  }, 20_000);

  describe("while our checks of united.com are stopped", () => {
    const OLD_NO = /so a newer Starlink install may not show/g;
    beforeEach(() => setUnitedChecksStop({ lastAnsweredAt: now - 40 * 3600 }));
    afterEach(() => setUnitedChecksStop(null));

    test("a no found for one flight says once that it may be old, under them all", async () => {
      const path = `/check-flight/UA839/${departureLocalDate("LAX", KNOWN)}`;
      const sent = (await bodyOf(createApp(db), path, UA)).text;
      const card = (body: CheckFlightBody) =>
        open(
          path,
          sent,
          () => body,
          async (page) => {
            await page.waitForLoadState("networkidle");
            return page.locator("#flight-answer").innerText();
          },
          true
        );
      expect((await card(NO)).match(OLD_NO)).toHaveLength(1);
      expect((await card({ ...ODDS, message: FR24_SHED_NOTE })).match(OLD_NO)).toBeNull();
    }, 20_000);

    test("the undated page keeps it through every shortening of its lines", async () => {
      const path = "/check-flight/UA839";
      const sent = (await bodyOf(createApp(db), path, UA)).text;
      const [, origin, destination] =
        sent
          .split("<li ")
          .find((li) => li.includes('id="next-flight"'))
          ?.match(/data-leg="(\w+)-(\w+)"/) ?? [];
      const [segment] = NO.fallback?.segments ?? [];
      const far = { aircraft_model: "Boeing 737-824", departure_time: now + 30 * 3600 };
      for (const plane of [{}, far]) {
        const said = await open(
          path,
          sent,
          () => ({
            ...NO,
            fallback: { segments: [{ ...segment, origin, destination, ...plane }] },
          }),
          async (page) => {
            const seen: string[] = [];
            for (const width of [360, 1280]) {
              await page.setViewportSize({ width, height: 800 });
              await page.reload();
              await page.locator("#next-flight strong", { hasText: /^No/ }).waitFor();
              seen.push(await page.locator("#assignment-caveat").innerText());
            }
            return seen;
          },
          true
        );
        for (const text of said) expect(text.match(OLD_NO)).toHaveLength(1);
      }
    }, 30_000);
  });

  test("the undated page's look-up answers in the row of the leg it is for", async () => {
    const path = "/check-flight/UA839";
    const sent = (await bodyOf(createApp(db), path, UA)).text;
    const row = sent.split("<li ").find((li) => li.includes('id="next-flight"')) ?? "";
    const [, origin, destination] = row.match(/data-leg="(\w+)-(\w+)"/) ?? [];
    expect(row).toContain("Not known yet");
    const [segment] = NO.fallback?.segments ?? [];
    const said = await open(
      path,
      sent,
      () => ({ ...NO, fallback: { segments: [{ ...segment, origin, destination }] } }),
      async (page) => {
        await page.locator("#next-flight strong", { hasText: /^No$/ }).waitFor();
        return page.locator("#next-flight").innerText();
      },
      true
    );
    expect(said).toBe("No");
  }, 20_000);

  test("a found plane's share of changes isn't said of every flight", async () => {
    const path = "/check-flight/UA839";
    const sent = (await bodyOf(createApp(db), path, UA)).text;
    const [, origin, destination] =
      sent
        .split("<li ")
        .find((li) => li.includes('id="next-flight"'))
        ?.match(/data-leg="(\w+)-(\w+)"/) ?? [];
    const [segment] = NO.fallback?.segments ?? [];
    const far = { aircraft_model: "Boeing 737-824", departure_time: now + 30 * 3600 };
    const said = await open(
      path,
      sent,
      () => ({ ...NO, fallback: { segments: [{ ...segment, origin, destination, ...far }] } }),
      async (page) => {
        const trust = new Set<string>();
        for (const width of [360, 390, 600, 1280]) {
          await page.setViewportSize({ width, height: 800 });
          await page.reload();
          await page.locator("#next-flight strong", { hasText: "so far" }).waitFor();
          trust.add((await page.locator("#next-flight-trust").innerText()).trim());
        }
        return [...trust];
      },
      true
    );
    expect(said).toEqual(["Aircraft can be swapped before departure."]);
  }, 20_000);

  test("and in the sentence of a departure whose route varies by day", async () => {
    const path = "/check-flight/UA841";
    const sent = (await bodyOf(createApp(db), path, UA)).text;
    expect(sent).toMatch(/<p id="next-flight"[^>]*><strong[^>]*>Not known yet for UA841 on /);
    const said = await open(
      path,
      sent,
      () => NO,
      async (page) => {
        await page
          .locator("#next-flight strong", { hasText: /^No for UA841 from SFO to LAX on / })
          .waitFor();
        return page.locator("#next-flight").innerText();
      },
      true
    );
    expect(said).toContain("N1NOT");
  }, 20_000);
});
