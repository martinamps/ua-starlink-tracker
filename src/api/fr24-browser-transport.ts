/**
 * FR24 browser-routed transport.
 */

import type { Browser, Page } from "playwright";
import { COUNTERS, metrics, normalizeScopeTag } from "../observability";

// The transport is shared by every airline's FR24 traffic.
const TRANSPORT_AIRLINE = normalizeScopeTag("ALL");
import { launchCheckingBrowser } from "../utils/checking-browser";
import { BROWSER_USER_AGENT } from "../utils/constants";
import { error, info, warn } from "../utils/logger";
import { StepTimeoutError, withTimeout } from "../utils/sleep";

type ChromiumLauncher = typeof import("playwright-extra")["chromium"];
let chromiumLauncher: ChromiumLauncher | null = null;

async function getChromium(): Promise<ChromiumLauncher> {
  if (!chromiumLauncher) {
    const { chromium } = await import("playwright-extra");
    const { default: StealthPlugin } = await import("puppeteer-extra-plugin-stealth");
    chromium.use(StealthPlugin());
    chromiumLauncher = chromium;
  }
  return chromiumLauncher;
}

// Bootstrap to a same-origin URL so subsequent fetch() calls are same-origin —
// no CORS dependency, plausible Referer. Cheap (~1KB) since the tail is fake.
const BOOTSTRAP_URL =
  "https://api.flightradar24.com/common/v1/flight/list.json?query=ZZZZZ&fetchBy=reg&page=1&limit=1";

// Module-scope singleton — multiple FlightRadar24API instances share one browser,
// matching the existing module-scope rate-limit clock.
let browser: Browser | null = null;
let page: Page | null = null;
let launching: Promise<Page> | null = null;
let consecutiveFailures = 0;
// Bumped to disown an in-flight launch; a disowned launch must not publish to
// module state or tear it down — it closes whatever it created and bails.
let launchGen = 0;
// Browser an in-flight launch() has spawned but not yet published. Lets the
// launch deadline kill a Chromium whose setup calls never settle, instead of
// leaking one orphaned process per abandoned launch.
let pendingBrowser: Browser | null = null;

// A launch that neither resolves nor rejects would leave `launching` set forever
// and wedge every FR24 caller (19h flight-data outage on 2026-05-20).
const LAUNCH_TIMEOUT_MS = 60_000;

export interface FR24FetchResult {
  status: number;
  ok: boolean;
  body: string;
}

function isAlive(): boolean {
  return !!browser?.isConnected() && !!page && !page.isClosed();
}

// Named so teardown() can take off this listener and no other. Playwright's
// close() resolves from a once("disconnected") listener of its own on the same
// emitter: removeAllListeners("disconnected") took that one too, and the close
// of a live browser then never returned, though its process exited.
function onDisconnected(): void {
  warn("FR24 browser disconnected");
  browser = null;
  page = null;
}

// A browser that does not act on the close is killed by Playwright itself, but
// only after 30 s. No caller of teardown() waits that long: the close goes on
// behind them and still ends in Playwright's kill. A healthy close returns in
// well under a second.
const CLOSE_WAIT_MS = 3_000;

async function teardown(): Promise<void> {
  const b = browser;
  browser = null;
  page = null;
  if (!b) return;
  b.off("disconnected", onDisconnected);
  try {
    await withTimeout(b.close(), CLOSE_WAIT_MS, "FR24 browser close");
  } catch (err) {
    if (err instanceof StepTimeoutError) {
      warn(`${err.message}; going on, Playwright kills the process if it stays up`);
    }
  }
}

// Builds the browser in locals and publishes to module state only once fully
// ready, so a concurrent teardown() can never strand a half-initialized launch.
async function launch(): Promise<Page> {
  const gen = ++launchGen;
  await teardown();
  info("Launching FR24 browser transport...");
  const t0 = Date.now();

  let b: Browser | null = null;
  try {
    const chromium = await getChromium();
    b = await launchCheckingBrowser(chromium, {
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-blink-features=AutomationControlled",
        "--disable-dev-shm-usage",
        // Trim resource use — we only ever fetch JSON.
        "--disable-gpu",
        "--disable-extensions",
        "--mute-audio",
        "--no-first-run",
        "--js-flags=--max-old-space-size=128",
      ],
    });
    if (gen === launchGen) pendingBrowser = b;

    const ctx = await b.newContext({
      userAgent: BROWSER_USER_AGENT,
      locale: "en-US",
      viewport: { width: 1280, height: 720 },
    });
    const pg = await ctx.newPage();
    await pg.goto(BOOTSTRAP_URL, { waitUntil: "domcontentloaded", timeout: 30000 });

    if (gen !== launchGen) throw new Error("launch superseded");

    b.on("disconnected", onDisconnected);
    browser = b;
    page = pg;
    pendingBrowser = null;

    info(`FR24 browser transport ready in ${Date.now() - t0}ms`);
    metrics.increment(COUNTERS.VENDOR_REQUEST, {
      vendor: "fr24",
      type: "browser_launch",
      status: "success",
      airline: TRANSPORT_AIRLINE,
    });
    return pg;
  } catch (err) {
    metrics.increment(COUNTERS.VENDOR_REQUEST, {
      vendor: "fr24",
      type: "browser_launch",
      status: "error",
      airline: TRANSPORT_AIRLINE,
    });
    if (pendingBrowser === b) pendingBrowser = null;
    if (b) await b.close().catch(() => {});
    throw err;
  }
}

async function ensurePage(): Promise<Page> {
  if (isAlive()) return page as Page;
  if (!launching) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        error(`FR24 browser launch exceeded ${LAUNCH_TIMEOUT_MS}ms, abandoning it`);
        launchGen++;
        // Closing the half-built browser also rejects its hung setup calls,
        // letting the abandoned launch promise settle.
        void pendingBrowser?.close().catch(() => {});
        pendingBrowser = null;
        reject(new Error("fr24 browser launch timeout"));
      }, LAUNCH_TIMEOUT_MS);
    });
    launching = Promise.race([launch(), deadline]).finally(() => {
      clearTimeout(timer);
      launching = null;
    });
  }
  return launching;
}

// A lookup that waited for its place has as little as a second left to fetch
// (flight-verdict.ts, FR24_REQUEST_DEADLINE_MS). Cut off that soon, it says
// that FR24 was slow, not that the browser is broken. Three in a row used to
// relaunch the browser that every lookup and the flight updater share. Any
// other caller's lookup has just under five seconds at least, and counts.
const FAIR_FETCH_MS = 4_500;

function cutOffEarly(err: unknown, timeoutMs: number): boolean {
  return timeoutMs < FAIR_FETCH_MS && String(err).includes("AbortError");
}

/**
 * Fetch a URL via the headless browser's network stack. Returns the response
 * status and body text. Throws on browser/protocol failures (caller's existing
 * retry-with-backoff handles those).
 */
export async function fr24Fetch(url: string, timeoutMs = 15000): Promise<FR24FetchResult> {
  const p = await ensurePage();

  // page.evaluate has no built-in timeout — race it so a hung renderer
  // can't wedge the flight-updater loop indefinitely.
  const evalPromise = p.evaluate(
    async ([u, tmo]) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), tmo as number);
      try {
        const r = await fetch(u as string, {
          headers: { Accept: "application/json" },
          signal: ctrl.signal,
        });
        return { status: r.status, ok: r.ok, body: await r.text() };
      } finally {
        clearTimeout(timer);
      }
    },
    [url, timeoutMs] as const
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("fr24 browser evaluate timeout")), timeoutMs + 5000);
  });

  try {
    const result = await Promise.race([evalPromise, guard]);
    consecutiveFailures = 0;
    return result;
  } catch (err) {
    if (!cutOffEarly(err, timeoutMs)) consecutiveFailures++;
    // Likely a dead/navigated/hung page. Tear down so the next call relaunches —
    // unless a relaunch is already underway (teardown would be a no-op anyway).
    if ((consecutiveFailures >= 3 || !isAlive()) && !launching) {
      error("FR24 browser transport unhealthy, tearing down", err);
      metrics.increment(COUNTERS.VENDOR_REQUEST, {
        vendor: "fr24",
        type: "browser_launch",
        status: "relaunch",
        airline: TRANSPORT_AIRLINE,
      });
      // Before the wait: a browser launched meanwhile keeps its own count.
      consecutiveFailures = 0;
      await teardown();
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Graceful shutdown — call on process exit. */
export async function closeFR24Transport(): Promise<void> {
  await teardown();
}
