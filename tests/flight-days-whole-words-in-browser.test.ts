/**
 * The days on an undated flight page, one flight's and two legs', on a phone
 * and in a wide font: no word is cut in two and nothing runs off the page.
 *
 * "Wednesday" is the longest name, and the page says it for a few hours a week:
 * it writes "Today" and "Tomorrow" unless the reader's date is ahead of the
 * airport's. So the clock stands at 00:30 UTC on a Wednesday, Tuesday evening
 * at each airport here. Letters are spaced until the name is as wide as in
 * DejaVu Sans, whichever fonts the machine has.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, setSystemTime } from "bun:test";
import { type Browser, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import { DAY_SEC } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { addFleet, addFlight, addPlane, closeBrowser, makeFreshDb, utc } from "./helpers";

const UA = SITES.united.canonicalHost;
const NOW = utc("2026-12-30T00:30:00Z");
/** "Wednesday" at the lines' weight, over the size of its letters: 103.3px at 16px. */
const WIDE = 6.46;

let browser: Browser;
let db: Database;
let app: ReturnType<typeof createApp>;

browserDescribe(import.meta.path, NO_CHROMIUM, "the days on a flight page, in a wide font", () => {
  beforeAll(async () => {
    setSystemTime(new Date(NOW * 1000));
    setAssignmentFetcher(async () => []);
    db = makeFreshDb();
    addPlane(db, "N1YES", "Starlink", { aircraft: "Boeing 737 MAX 8" });
    addFleet(db, "N1YES", "confirmed", { aircraftType: "Boeing 737 MAX 8" });
    const tomorrow = NOW + DAY_SEC;
    addFlight(db, "N1YES", "UA5991", "DEN", tomorrow, { arrivalAirport: "EWR", lastUpdated: NOW });
    // Two legs with a record of six days each, and a plane for one of them tomorrow.
    for (const [from, to] of [
      ["SFO", "LAX"],
      ["LAX", "DEN"],
    ]) {
      db.query(
        `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
         VALUES ('UA839', ?, ?, 7200, ?, ?, 20)`
      ).run(from, to, NOW - 30 * DAY_SEC, NOW - 3600);
      for (let d = 1; d <= 6; d++) {
        const dep = NOW + 7200 - d * DAY_SEC;
        db.query(
          `INSERT INTO flight_assignment_log
             (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
              starlink, departure_time, arrival_time, first_seen, last_seen)
           VALUES ('UA', 'UA839', ?, ?, ?, 'N1YES', NULL, ?, ?, ?, ?)`
        ).run(departureLocalDate(from, dep), from, to, dep, dep + 7200, dep, dep);
      }
    }
    addFlight(db, "N1YES", "UA839", "LAX", tomorrow + 7200, {
      arrivalAirport: "DEN",
      lastUpdated: NOW,
    });
    app = createApp(db);
    browser = await chromium.launch({ executablePath: CHROMIUM ?? undefined, timeout: 30_000 });
  }, 40_000);

  afterAll(async () => {
    setSystemTime();
    setAssignmentFetcher(null);
    await closeBrowser(browser);
    db?.close();
  }, 40_000);

  const LISTS = [
    ["one flight", "UA5991", "#flight-days"],
    ["two legs", "UA839", "[data-legs]"],
  ];
  const SIZES = [320, 360, 390, 1280].flatMap((width) => [
    [width, 100],
    [width, 200],
  ]);

  for (const [name, fn, list] of LISTS) {
    test(`${name}: whole words on phones and a desktop, at once and twice the text size`, async () => {
      const context = await browser.newContext({ serviceWorkers: "block", timezoneId: "UTC" });
      context.setDefaultTimeout(5_000);
      try {
        await context.route("**/*", async (route) => {
          const { host, pathname } = new URL(route.request().url());
          if (host !== UA || pathname.startsWith("/api/")) return route.abort();
          const res = await app.dispatch(
            new Request(`http://x${pathname}`, { headers: { Host: UA } })
          );
          return route.fulfill({
            status: res.status,
            contentType: res.headers.get("content-type") ?? undefined,
            body: Buffer.from(await res.arrayBuffer()),
          });
        });
        const page = await context.newPage();
        await page.clock.setFixedTime(NOW * 1000);
        await page.goto(`https://${UA}/check-flight/${fn}`, { waitUntil: "load" });
        for (const [width, size] of SIZES) {
          await page.setViewportSize({ width, height: 900 });
          const seen = await page.evaluate(
            ({ list, size, wide }) => {
              document.documentElement.style.fontSize = `${size}%`;
              const box = document.querySelector(list) as HTMLElement;
              const word = document.createElement("span");
              word.style.cssText = "position:absolute;font-size:100px;font-weight:600";
              word.textContent = "Wednesday";
              const style = document.createElement("style");
              document.head.append(style);
              box.append(word);
              const short = wide * 100 - word.getBoundingClientRect().width;
              const space = Math.max(0, short) / word.textContent.length / 100;
              style.textContent = `${list} * { letter-spacing: ${space}em }`;
              const width = word.getBoundingClientRect().width / 100;
              word.remove();

              const cut: string[] = [];
              const outside: string[] = [];
              const edge = box.getBoundingClientRect().right;
              const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
              for (let n = walk.nextNode(); n; n = walk.nextNode()) {
                if (n.parentElement?.closest(".sr-only")) continue;
                for (const m of (n.textContent ?? "").matchAll(/[A-Za-z]{2,}/g)) {
                  const r = document.createRange();
                  r.setStart(n, m.index);
                  r.setEnd(n, m.index + m[0].length);
                  const parts = [...r.getClientRects()];
                  if (new Set(parts.map((b) => Math.round(b.top))).size > 1) cut.push(m[0]);
                  if (parts.some((b) => b.right > edge)) outside.push(m[0]);
                }
              }
              const past = document.documentElement.scrollWidth - window.innerWidth;
              const text = box.innerText.replace(/\s+/g, " ");
              style.remove();
              return { width, text, cut, outside, past: Math.max(0, past) };
            },
            { list, size, wide: WIDE }
          );
          const at = `${width}px, ${size}%`;
          expect(seen.width).toBeGreaterThan(WIDE - 0.02);
          expect(seen.text).toMatch(/Tuesday Dec 29.*Wednesday Dec 30.*Other dates/);
          expect({ at, cut: seen.cut }).toEqual({ at, cut: [] });
          expect({ at, outside: seen.outside }).toEqual({ at, outside: [] });
          expect({ at, past: seen.past }).toEqual({ at, past: 0 });
        }
      } finally {
        await context.close();
      }
    }, 30_000);
  }
});
