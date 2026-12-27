/**
 * The odds of each leg after the browser's own look-up of the flight. As sent,
 * a leg that no Starlink plane is down to fly has lowered odds; a look-up that
 * ran and found no plane brings its usual ones back, as on the leg's own page,
 * and one that didn't run changes nothing. Nothing leaves this machine.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { type Browser, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { FR24_SHED_NOTE } from "../src/api/lookup-notes";
import type { CheckFlightBody } from "../src/client/flight-answer";
import { departureLocalDate } from "../src/database/assignment-log";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { addFleet, addPlane, bodyOf, closeBrowser, makeFreshDb } from "./helpers";

const UA = SITES.united.canonicalHost;
const now = unixNow();
const today = Math.floor(now / DAY_SEC) * DAY_SEC;
const PATH = `/check-flight/UA837/${new Date((today + DAY_SEC) * 1000).toISOString().slice(0, 10)}`;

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

  beforeAll(async () => {
    setAssignmentFetcher(async () => []);
    db = makeFreshDb();
    addPlane(db, "N1YES", "Starlink", { aircraft: "Boeing 737 MAX 8" });
    addFleet(db, "N1YES", "confirmed", { aircraftType: "Boeing 737 MAX 8" });
    addFleet(db, "N1NOT", "negative", { aircraftType: "Boeing 777-222", verifiedWifi: "None" });
    for (const [from, to, hour, tail] of [
      ["SFO", "NRT", 20, "N1NOT"],
      ["NRT", "KHH", 9, "N1YES"],
    ] as const) {
      db.query(
        `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
         VALUES ('UA837', ?, ?, 14400, ?, ?, 20)`
      ).run(from, to, now - 30 * DAY_SEC, now - 3600);
      for (let d = 1; d <= 6; d++) {
        const dep = today - d * DAY_SEC + hour * 3600;
        db.query(
          `INSERT INTO flight_assignment_log
             (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
              starlink, departure_time, arrival_time, first_seen, last_seen)
           VALUES ('UA', 'UA837', ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
        ).run(departureLocalDate(from, dep), from, to, tail, dep, dep + 14400, dep, dep);
      }
    }
    html = (await bodyOf(createApp(db), PATH, UA)).text;
    browser = await chromium.launch({ executablePath: CHROMIUM ?? undefined, timeout: 30_000 });
  }, 40_000);

  afterAll(async () => {
    setAssignmentFetcher(null);
    await closeBrowser(browser);
    db?.close();
  });

  /** The list once the page's own look-up has answered `body`. The page as sent
   * has the first leg lowered to 4%, from its usual 20%. */
  async function listAfter(body: CheckFlightBody): Promise<string[]> {
    const sent = html.replace(
      /(id="check-flight-config"[^>]*>)([\s\S]*?)(<\/script>)/,
      (_, open, json, close) => {
        const config = JSON.parse(json);
        const [first, ...rest] = config.legOdds;
        config.legOdds = [{ ...first, probability: 0.04, usual: 0.2 }, ...rest];
        return `${open}${JSON.stringify(config)}${close}`;
      }
    );
    const context = await browser.newContext({ serviceWorkers: "block" });
    context.setDefaultTimeout(5_000);
    try {
      const app = createApp(db);
      await context.route("**/*", async (route) => {
        const { host, pathname } = new URL(route.request().url());
        if (host !== UA) return route.abort();
        if (pathname === "/api/check-flight") return route.fulfill({ json: body });
        if (pathname === PATH) return route.fulfill({ contentType: "text/html", body: sent });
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
      await page.goto(`https://${UA}${PATH}`);
      await page.locator("#flight-answer:not([aria-busy])", { hasText: "30% chance" }).waitFor();
      return await page.locator("#flight-answer [data-leg-odds] li").allInnerTexts();
    } finally {
      await context.close();
    }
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

  test("one that finds a leg cancelled takes its odds off", async () => {
    const off = [{ origin: "SFO", destination: "NRT", confirmed: true }];
    const rows = about(await listAfter({ ...ODDS, cancelled_legs: off }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toStartWith("NRT → KHH");
  }, 20_000);
});
