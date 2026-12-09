/**
 * The onboard speed check in a real browser: the banner's button runs
 * nothing until it is tapped, then shows the passenger a result at once and
 * stores one row tied to the plane our schedule has on the flight they sent.
 * The server sees every request as coming from a Starlink address (its
 * wrapper writes the header Cloudflare would). No outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { type Browser, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { replaceStarlinkPrefixes } from "../src/database/database";
import { parseGeofeed } from "../src/scripts/starlink-geofeed";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, closeBrowser, makeFreshDb } from "./helpers";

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
    throw new Error(
      "no Chromium for tests/speed-check-in-browser.test.ts: install Playwright's browser"
    );
  }
  console.warn(
    "SKIPPED tests/speed-check-in-browser.test.ts: no Chromium. Run `bun run install-browser`, or set EXTENSION_TEST_CHROMIUM."
  );
}

const NOW = Math.floor(Date.now() / 1000);
const ONBOARD_IP = "74.244.242.158";
/** A person's Chrome: the headless build's own agent names itself, and is a robot to the server. */
const PERSON =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

let db: Database;
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
const asked: string[] = [];

describe.skipIf(!CHROMIUM)("the speed check in a browser", () => {
  beforeAll(async () => {
    db = makeFreshDb();
    replaceStarlinkPrefixes(db, parseGeofeed("74.244.242.0/24,US,US-IL,Chicago,\n"));
    addPlane(db, "N37530", "Starlink", { aircraft: "Boeing 737 MAX 9" });
    addFleet(db, "N37530", "confirmed", {
      aircraftType: "Boeing 737 MAX 9",
      verifiedWifi: "Starlink",
      verifiedAt: NOW - 86400,
    });
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
       VALUES ('N37530', 'UA2030', 'ORD', 'DEN', ?, ?, ?, 'UA')`
    ).run(NOW - 3600, NOW + 2 * 3600, NOW - 1800);
    const app = createApp(db);
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        asked.push(`${req.method} ${url.pathname}`);
        const headers = new Headers(req.headers);
        headers.set("host", SITES.united.canonicalHost);
        headers.set("cf-connecting-ip", ONBOARD_IP);
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.bytes();
        return app.dispatch(
          new Request(`http://x${url.pathname}${url.search}`, { method: req.method, headers, body })
        );
      },
    });
    browser = await chromium.launch({
      executablePath: CHROMIUM ?? undefined,
      timeout: 30_000,
      args: ["--disable-blink-features=AutomationControlled", `--user-agent=${PERSON}`],
    });
  }, 60_000);

  afterAll(async () => {
    await closeBrowser(browser);
    server?.stop(true);
    db?.close();
  });

  test("nothing runs until the tap; then the result shows and one row is kept for the plane", async () => {
    const context = await browser.newContext({ serviceWorkers: "block" });
    context.setDefaultTimeout(15_000);
    await context.route(
      (url) => url.hostname !== "127.0.0.1",
      (route) => route.abort()
    );
    const page = await context.newPage();
    // A plane's link, not this machine's loopback: past 600 Mbps a result
    // is turned away as no Starlink plane's.
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 30,
      downloadThroughput: (40 * 1e6) / 8,
      uploadThroughput: (10 * 1e6) / 8,
    });
    await page.goto(`http://127.0.0.1:${server.port}/`, { waitUntil: "load" });
    await page.locator("#psgr-banner").waitFor({ state: "visible" });
    await page.waitForTimeout(300);
    expect(asked.filter((a) => a.includes("/static/speed/"))).toEqual([]);

    await page.locator("#psgr-form input[name=flight_number]").fill("UA2030");
    await page.locator("#psgr-form button[type=submit]").click();
    await page.locator("#psgr-answer").waitFor({ state: "visible" });

    await page.locator("#psgr-speed-run").click();
    const saved = page.locator("#psgr-speed-saved");
    await saved.waitFor({ state: "visible" });
    const shown = (await page.locator("#psgr-speed-result").textContent()) ?? "";
    expect(shown).toMatch(/^Download [\d.,]+ Mbps · Round trip [\d,]+ ms$/);
    // The link was held to 40 Mbps, so the reading lands under the server's
    // ceiling; how far under depends on how busy the machine is.
    const mbps = Number(shown.match(/Download ([\d.]+) Mbps/)?.[1]);
    expect(mbps).toBeGreaterThan(1);
    expect(mbps).toBeLessThan(600);
    expect(await saved.textContent()).toContain("counts toward your plane type's figure");
    expect(asked.filter((a) => a.includes("/static/speed/ping"))).toHaveLength(5);
    expect(asked.filter((a) => a.includes("/static/speed/down"))).toHaveLength(1);
    expect(asked.filter((a) => a === "POST /static/speed/sample")).toHaveLength(1);

    const rows = db
      .query("SELECT tail_number, our_answer, device, down_bytes FROM speed_samples")
      .all() as { tail_number: string; our_answer: string; device: string; down_bytes: number }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tail_number: "N37530", our_answer: "yes", device: "computer" });
    expect(rows[0].down_bytes).toBeGreaterThan(64 * 1024);
    await context.close();
  }, 45_000);
});
