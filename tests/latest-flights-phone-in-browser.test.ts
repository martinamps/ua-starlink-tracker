/**
 * A United flight page's latest departures on a phone and on a desktop.
 *
 * Under a forecast the list of departures the odds weigh comes straight after
 * the odds. On a 390 px phone its eight rows pushed the date box from the first
 * screen to the third, so there the list follows the form: the first screen
 * holds the answer, the odds and the date box. A desktop keeps the list above
 * the form. Each width's order is the markup's too: the keyboard and a screen
 * reader reach the date box before the list on a phone, and after it on a
 * desktop.
 *
 * Seeded on a fresh database; every request is answered by
 * createApp(db).dispatch, and no address is opened.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, setSystemTime } from "bun:test";
import { type Browser, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import { DAY_SEC, isoDateDaysAgo } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { addFleet, addPlane, closeBrowser, makeFreshDb } from "./helpers";

const UA = SITES.united.canonicalHost;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
const NOW_MS = Date.now();
const now = Math.floor(NOW_MS / 1000);
const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;

let browser: Browser;
let db: Database;
let app: ReturnType<typeof createApp>;

/** Page-top offsets, in CSS px, of the blocks whose order this file pins. */
interface Layout {
  listTop: number;
  listBottom: number;
  formTop: number;
  formBottom: number;
  dateBottom: number;
  listsShown: number;
  /** Where, among the page's tab stops inside <main>, focus first lands in each. */
  firstListStop: number;
  firstFormStop: number;
}

async function layout(path: string, viewport: { width: number; height: number }) {
  const phone = viewport.width < 640;
  const context = await browser.newContext({
    viewport,
    hasTouch: phone,
    isMobile: phone,
    locale: "en-US",
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  try {
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.host !== UA) return route.abort();
      const res = await app.dispatch(
        new Request(`http://x${url.pathname}${url.search}`, { headers: { Host: UA } })
      );
      return route
        .fulfill({
          status: res.status,
          headers: Object.fromEntries(res.headers),
          body: Buffer.from(await res.arrayBuffer()),
        })
        .catch(() => {});
    });
    const page = await context.newPage();
    await page.goto(`http://${UA}${path}`, { waitUntil: "load" });
    // Walk the real tab order: the sequence Tab gives, not the markup's guess.
    const stops: string[] = [];
    for (let i = 0; i < 60 && stops.length < 20; i++) {
      await page.keyboard.press("Tab");
      const where = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el?.closest("main") || el.dataset.stopSeen) return null;
        el.dataset.stopSeen = "1";
        if (el.closest('[id^="latest-flights"]')) return "list";
        if (el.closest("#check-flight-form")) return "form";
        return "other";
      });
      if (where) stops.push(where);
    }
    const measured = await page.evaluate((): Omit<Layout, "firstListStop" | "firstFormStop"> => {
      const shown = [...document.querySelectorAll('[id^="latest-flights"]')].filter(
        (el) => el.getBoundingClientRect().height > 0
      );
      const box = (sel: string) => {
        const el = sel === "list" ? shown[0] : document.querySelector(sel);
        if (!el) throw new Error(`no ${sel}`);
        const r = el.getBoundingClientRect();
        return { top: r.top + window.scrollY, bottom: r.bottom + window.scrollY };
      };
      const list = box("list");
      const form = box("#check-flight-form");
      return {
        listTop: list.top,
        listBottom: list.bottom,
        formTop: form.top,
        formBottom: form.bottom,
        dateBottom: box("#check-flight-form-date").bottom,
        listsShown: shown.length,
      };
    });
    return {
      ...measured,
      firstListStop: stops.indexOf("list"),
      firstFormStop: stops.indexOf("form"),
    };
  } finally {
    await context.close();
  }
}

const UNDATED = "/check-flight/UA600";
const dated = () => `/check-flight/UA600/${isoDateDaysAgo(-20, now)}`;

browserDescribe(import.meta.path, NO_CHROMIUM, "latest departures on a phone", () => {
  beforeAll(async () => {
    setSystemTime(new Date(NOW_MS));
    setAssignmentFetcher(async () => []);
    db = makeFreshDb();
    addPlane(db, "N111UA", "Starlink", { aircraft: "Airbus A321-271NX" });
    addFleet(db, "N111UA", "confirmed", {
      verifiedWifi: "Starlink",
      verifiedAt: now - DAY_SEC,
      aircraftType: "Airbus A321-271NX",
    });
    addFleet(db, "N222UA", "negative", { aircraftType: "Boeing 757-224" });
    // UA600 SFO-ORD, a sole leg: ten flown days, the Starlink plane on the last three.
    for (let d = -10; d <= -1; d++) {
      const dep = dayStart + d * DAY_SEC + 12 * 3600;
      db.query(
        `INSERT INTO flight_assignment_log
           (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
            starlink, departure_time, arrival_time, first_seen, last_seen)
         VALUES ('UA', 'UA600', ?, 'SFO', 'ORD', ?, NULL, ?, ?, ?, ?)`
      ).run(
        departureLocalDate("SFO", dep),
        d >= -3 ? "N111UA" : "N222UA",
        dep,
        dep + 4 * 3600,
        dep - DAY_SEC,
        dep - 3600
      );
    }
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES ('UA600', 'SFO', 'ORD', 14400, ?, ?, 10)`
    ).run(now - 90 * DAY_SEC, now - 3600);
    app = createApp(db);
    browser = await chromium.launch({
      executablePath: CHROMIUM ?? undefined,
      timeout: 30_000,
      args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
    });
  }, 40_000);

  afterAll(async () => {
    await closeBrowser(browser);
    db?.close();
    setSystemTime();
  }, 40_000);

  test("undated, on a phone: the date box is on the first screen and the list follows the form", async () => {
    const l = await layout(UNDATED, PHONE);
    expect(l.listsShown).toBe(1);
    expect(l.dateBottom).toBeLessThanOrEqual(PHONE.height);
    expect(l.listTop).toBeGreaterThan(l.formBottom);
  }, 30_000);

  test("on a phone the keyboard reaches the date box before the list, as it shows", async () => {
    for (const path of [UNDATED, dated()]) {
      const l = await layout(path, PHONE);
      expect(l.firstFormStop).toBeGreaterThan(-1);
      expect(l.firstListStop).toBeGreaterThan(l.firstFormStop);
    }
  }, 30_000);

  test("dated, on a phone: the form comes before the list", async () => {
    const l = await layout(dated(), PHONE);
    expect(l.listsShown).toBe(1);
    expect(l.listTop).toBeGreaterThan(l.formBottom);
  }, 30_000);

  test("on a desktop the list stays straight under the odds, above the form", async () => {
    for (const path of [UNDATED, dated()]) {
      const l = await layout(path, DESKTOP);
      expect(l.listsShown).toBe(1);
      expect(l.listBottom).toBeLessThan(l.formTop);
      expect(l.firstListStop).toBeGreaterThan(-1);
      expect(l.firstListStop).toBeLessThan(l.firstFormStop);
    }
  }, 30_000);
});
