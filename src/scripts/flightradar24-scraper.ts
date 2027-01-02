/**
 * FlightRadar24 Fleet Scraper
 * Exports United Airlines fleet data as a backup/verification source
 */

import type { Browser, BrowserContext, CDPSession, Page, Request } from "playwright";
import { chromium } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import { AIRLINES } from "../airlines/registry";
import { launchCheckingBrowser } from "../utils/checking-browser";
import { BROWSER_USER_AGENT } from "../utils/constants";
import { StepTimeoutError, withTimeout } from "../utils/sleep";

chromium.use(StealthPlugin());

export interface FR24Aircraft {
  registration: string;
  aircraftType: string;
}

export interface FR24ScrapeResult {
  success: boolean;
  aircraft: FR24Aircraft[];
  scrapedAt: string;
  error?: string;
}

export async function launchFR24Browser(): Promise<Browser> {
  return launchCheckingBrowser(chromium, {
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-blink-features=AutomationControlled",
    ],
  });
}

/** page.evaluate has no timeout. On 24 Nov (Qatar) and 3 Dec (Hawaiian, then
 * Qatar) one hung after the fleet page's ready signal until fleet-sync's 120 s
 * deadline closed the browser, and the log never said which call it was. */
const PAGE_STEP_TIMEOUT_MS = 20_000;
/** How long the fleet page gets to show its aircraft list. A healthy page shows
 * it in a few seconds; at 15 s, Alaska's timed out twice on 8 Dec, a minute
 * apart. fleet-sync's per-airline deadline (120 s) still bounds the whole try. */
const FLEET_LIST_WAIT_MS = 35_000;
const PAGE_CLOSE_TIMEOUT_MS = 10_000;
/** How often, and for how long, the list is looked for once the page's HTML is
 * in: about what this scrape used to wait before its first look. */
const EARLY_READ_GAP_MS = 250;
const EARLY_READS_FOR_MS = 5_000;
const STALL_FACTS_TIMEOUT_MS = 3_000;
const CONSENT_BOX = '.didomi-popup, [class*="consent"], [class*="cookie"]';

export interface FleetPageRow {
  links: { text: string; href: string }[];
  /** <td> or role="cell" texts; the type sits at index 1 in both layouts. */
  cells: string[];
}

export function parseExpectedFleetSize(pageText: string): number {
  const m = pageText.match(/Number of aircraft(?: in fleet)?:?\s*(\d[\d,]*)/i);
  return m ? Number.parseInt(m[1].replace(/,/g, ""), 10) : -1;
}

const lastSegment = (href: string) =>
  href
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .split("/")
    .pop()
    ?.toLowerCase() ?? "";

/**
 * One aircraft per row. A row links to /data/aircraft/ three ways: the
 * registration (/data/aircraft/n202ha, text "N202HA"), the type
 * (/data/aircraft/a21n, text "Airbus A321-271N") and "History". Only the
 * registration link's text matches its own URL slug, so that identity picks
 * it; reading every link's text as a registration is how the 2026-11-05
 * redesign put "Boeing 757-224" and "History" into united_fleet.
 */
export function parseFleetRows(rows: FleetPageRow[]): FR24Aircraft[] {
  const out: FR24Aircraft[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const reg = row.links.find((l) => l.text && l.text.toLowerCase() === lastSegment(l.href));
    if (!reg || seen.has(reg.text)) continue;
    seen.add(reg.text);
    const typeLink = row.links.find((l) => l.text && lastSegment(l.href) !== lastSegment(reg.href));
    const type = typeLink?.text ?? row.cells[1] ?? "";
    // Every aircraft type is named with a number. Text without one in its place
    // ("-", "Loading...") is a type still to come, and an empty type never
    // replaces a stored one.
    out.push({ registration: reg.text, aircraftType: /\d/.test(type) ? type : "" });
  }
  return out;
}

/** Runs in the page: its text and its rows, in one answer. */
export function readFleetPage(): { text: string; rows: FleetPageRow[] } {
  const rows = Array.from(document.querySelectorAll('tr, [role="row"]'))
    .map((row) => ({
      links: Array.from(row.querySelectorAll('a[href*="/data/aircraft/"]')).map((a) => ({
        text: a.textContent?.trim() ?? "",
        href: a.getAttribute("href") ?? "",
      })),
      cells: Array.from(row.querySelectorAll('td, [role="cell"]')).map(
        (td) => td.textContent?.trim() ?? ""
      ),
    }))
    .filter((r) => r.links.length > 0);
  return { text: document.body?.textContent ?? "", rows };
}

/**
 * What the browser says of a page that stopped answering, for the log: numbers
 * only, no address and no page content. Chromium answers this while the page's
 * script runs, and while the page waits for another to replace it; it can't
 * while the page lays itself out or waits on a synchronous request. So "script"
 * near the page's age means its script holds it, no answer means one of the
 * last two, and little of either with a page on its way means the page is
 * leaving.
 */
async function stallFacts(cdp: CDPSession | null, leaving: boolean): Promise<string> {
  const next = leaving ? "another page on its way" : "no other page on its way";
  if (!cdp) return `no numbers kept, ${next}`;
  try {
    const { metrics } = await withTimeout(
      cdp.send("Performance.getMetrics"),
      STALL_FACTS_TIMEOUT_MS,
      "metrics"
    );
    const of = (name: string) => metrics.find((m) => m.name === name)?.value ?? 0;
    const s = (name: string) => `${of(name).toFixed(1)}s`;
    const age = (of("Timestamp") - of("NavigationStart")).toFixed(1);
    return `page ${age}s old, busy ${s("TaskDuration")}: script ${s("ScriptDuration")}, layout ${s("LayoutDuration")}, style ${s("RecalcStyleDuration")}; heap ${Math.round(of("JSHeapUsedSize") / 1e6)} MB, ${of("Nodes")} nodes; ${next}`;
  } catch (err) {
    return err instanceof StepTimeoutError
      ? `the browser gave no numbers in ${STALL_FACTS_TIMEOUT_MS / 1000}s, ${next}`
      : `the browser refused the numbers, ${next}`;
  }
}

/**
 * Scrape an airline's fleet roster from FlightRadar24.
 * Pass `sharedBrowser` when calling sequentially for multiple slugs — repeated
 * launches in one process are unreliable under playwright-extra+stealth.
 */
export async function scrapeFlightRadar24Fleet(
  slug = AIRLINES.UA.fr24Slug as string,
  sharedBrowser?: Browser,
  {
    stepTimeoutMs = PAGE_STEP_TIMEOUT_MS,
    listWaitMs = FLEET_LIST_WAIT_MS,
  }: { stepTimeoutMs?: number; listWaitMs?: number } = {}
): Promise<FR24ScrapeResult> {
  const result: FR24ScrapeResult = {
    success: false,
    aircraft: [],
    scrapedAt: new Date().toISOString(),
  };

  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  const ownsBrowser = !sharedBrowser;

  // Every page call that takes no timeout of its own goes through this, so a
  // stalled renderer fails the scrape by name instead of running to
  // fleet-sync's 120 s deadline.
  const step = <T>(label: string, p: Promise<T>) =>
    withTimeout(p, stepTimeoutMs, `FR24 ${slug} ${label}`);

  /** The page's list if it holds as many aircraft as the page's own count says. */
  const wholeList = async (from: Page): Promise<FR24Aircraft[] | null> => {
    const { text, rows } = await step("whole list", from.evaluate(readFleetPage));
    const aircraft = parseFleetRows(rows);
    return aircraft.length > 0 && aircraft.length === parseExpectedFleetSize(text)
      ? aircraft
      : null;
  };
  let loadedAt = 0;
  const sinceLoad = () => `${((Date.now() - loadedAt) / 1000).toFixed(1)}s after the page loaded`;
  const useWhole = (aircraft: FR24Aircraft[]): FR24ScrapeResult => {
    const untyped = aircraft.filter((a) => !a.aircraftType).length;
    console.log(
      `FR24 ${slug}: whole list, ${aircraft.length} aircraft (${untyped} without a type), ${sinceLoad()}`
    );
    result.aircraft = aircraft;
    result.success = true;
    return result;
  };

  let cdp: CDPSession | null = null;
  // Set while the page has asked for another page in its place. Until that one
  // answers, no read of this one returns.
  let leaving = false;
  /** Beside a wait that ran out on a loaded page, what the page was doing. */
  const logStall = async (err: unknown) => {
    const ranOut =
      err instanceof StepTimeoutError || (err instanceof Error && err.name === "TimeoutError");
    if (!ranOut || !loadedAt) return;
    console.warn(
      `FR24 ${slug} page ${sinceLoad()} (${err.message.split("\n")[0]}): ${await stallFacts(cdp, leaving)}`
    );
  };

  try {
    console.log("Starting FlightRadar24 fleet scrape...");

    browser = sharedBrowser ?? (await launchFR24Browser());

    context = await step(
      "new context",
      browser.newContext({
        userAgent: BROWSER_USER_AGENT,
        viewport: { width: 1920, height: 1080 },
        locale: "en-US",
      })
    );

    page = await step("new page", context.newPage());
    const frame = page.mainFrame();
    const isLeaving = (r: Request) => r.isNavigationRequest() && r.frame() === frame;
    page.on("request", (r) => {
      if (isLeaving(r)) leaving = true;
    });
    const arrived = (r: Request) => {
      if (isLeaving(r)) leaving = false;
    };
    page.on("requestfinished", arrived);
    page.on("requestfailed", arrived);
    try {
      cdp = await withTimeout(context.newCDPSession(page), STALL_FACTS_TIMEOUT_MS, "metrics");
      await withTimeout(cdp.send("Performance.enable"), STALL_FACTS_TIMEOUT_MS, "metrics");
    } catch {
      cdp = null;
    }

    // Navigate to fleet page
    console.log("Navigating to FlightRadar24...");
    const response = await page.goto(`https://www.flightradar24.com/data/airlines/${slug}/fleet`, {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    });
    loadedAt = Date.now();
    // A Cloudflare challenge answers 403 with cf-mitigated and "Just a moment...".
    const title = await withTimeout(page.title(), stepTimeoutMs, "title").catch(() => "(no title)");
    console.log(
      `FR24 ${slug} page: HTTP ${response?.status() ?? "none"}, cf-mitigated ${response?.headers()["cf-mitigated"] ?? "none"}, title ${JSON.stringify(title)}`
    );

    // The list is read as soon as it is whole. Some seconds after the load the
    // page can stop answering for 20 s and more, and no read returns until it
    // answers again: the first read used to come 7 s after the load, and about
    // one load in nine was lost or held up there in late December. A list with
    // a type missing is used only if the page then stalls.
    // A page that came as a refusal or a challenge, or that asks for consent,
    // is not read early: it takes the slower steps below, as it always did.
    let untyped: FR24Aircraft[] | null = null;
    let seen = "";
    const until = Date.now() + (response?.ok() ? EARLY_READS_FOR_MS : 0);
    if (!response?.ok()) await page.waitForTimeout(3000);
    while (Date.now() < until) {
      try {
        // Several matches at once throw, and count as no box, as below.
        const box = await step("consent check", page.locator(CONSENT_BOX).isVisible()).catch(
          (err) => {
            if (err instanceof StepTimeoutError) throw err;
            return false;
          }
        );
        if (box) break;
        const list = await wholeList(page);
        // The same list twice in a row: a count that grows with its rows
        // matches them at every step.
        const now = JSON.stringify(list);
        if (list && now === seen) {
          if (list.every((a) => a.aircraftType)) return useWhole(list);
          untyped = list;
        }
        seen = now;
      } catch (err) {
        await logStall(err);
        if (err instanceof StepTimeoutError) {
          if (untyped) return useWhole(untyped);
          // The stall may end, so the slower steps below still get their try.
          break;
        }
        // Anything else is a page that replaced itself: it is read again.
      }
      await page.waitForTimeout(EARLY_READ_GAP_MS);
    }

    // Handle consent popups - try multiple times
    console.log("Handling consent popups...");
    for (let i = 0; i < 5; i++) {
      try {
        // isVisible ignores its timeout option and answers at once, unless the
        // renderer is stuck.
        const hasPopup = await step("consent check", page.locator(CONSENT_BOX).isVisible());
        if (hasPopup) {
          await step("consent escape", page.keyboard.press("Escape"));
          await page.waitForTimeout(500);
          try {
            await page.click('button:has-text("Save")', { timeout: 1000 });
          } catch {}
          try {
            await page.click('button:has-text("Do not share")', { timeout: 1000 });
          } catch {}
          try {
            await page.click('[aria-label="Close"]', { timeout: 1000 });
          } catch {}
        } else {
          break;
        }
      } catch {
        break;
      }
    }

    await page.waitForTimeout(2000);

    // FR24 can report a 0-aircraft roster (e.g. a regional whose tails are listed
    // under the parent), so accept the fleet-count header as a ready signal too.
    console.log("Waiting for fleet data...");
    await page.waitForFunction(
      () =>
        document.querySelectorAll('a[href*="/data/aircraft/"]').length > 0 ||
        /Number of aircraft/i.test(document.body?.textContent ?? ""),
      undefined,
      { timeout: listWaitMs }
    );
    const late = await wholeList(page);
    if (late) return useWhole(late);

    // Scroll to load all content
    await step(
      "scroll",
      page.evaluate(() => window.scrollTo(0, 500))
    );
    await page.waitForTimeout(1000);

    // "Number of aircraft in fleet: 1644" before the 2026-11 redesign,
    // "Number of aircraft1644" after.
    const totalExpected = parseExpectedFleetSize(
      await step(
        "page text",
        page.evaluate(() => document.body?.textContent ?? "")
      )
    );
    console.log(`Expected fleet size: ${totalExpected}`);

    // The old table hid each type's tails behind a clickable header row; the
    // redesign renders every row up front, collapsed panels included.
    const visible = await step("count", page.locator('a[href*="/data/aircraft/"]').count());
    if (totalExpected > 0 && visible < totalExpected) {
      // Each read is bounded on its own; click carries Playwright's 30 s default.
      for (const row of await step("expand rows", page.$$("table tbody tr"))) {
        const tds = await step("expand cells", row.$$("td"));
        const secondCell =
          tds.length >= 2 ? await step("expand cell text", tds[1].textContent()) : null;
        if (secondCell && /^\d+$/.test(secondCell.trim())) {
          await row.click();
          await page.waitForTimeout(500);
        }
      }
      await page.waitForTimeout(2000);
    }

    console.log("Extracting aircraft data...");
    const { rows } = await step("row extraction", page.evaluate(readFleetPage));
    const aircraft = parseFleetRows(rows);
    if (totalExpected > 0 && aircraft.length !== totalExpected) {
      console.warn(`FR24 ${slug}: parsed ${aircraft.length} of ${totalExpected} aircraft`);
    }

    result.aircraft = aircraft;
    result.success = aircraft.length > 0 || totalExpected === 0;

    console.log(`Successfully scraped ${aircraft.length} aircraft`);
  } catch (error) {
    await logStall(error);
    result.error = error instanceof Error ? error.message : String(error);
    console.error("Scrape error:", result.error);
  } finally {
    // A hung renderer can hold a close too; fleet-sync's deadline is the backstop.
    const close = (p: Promise<void>) =>
      withTimeout(p, Math.min(stepTimeoutMs, PAGE_CLOSE_TIMEOUT_MS), "close").catch(() => {});
    if (page) await close(page.close());
    // A shared browser outlives this call: without this, every slug's context
    // stays open in it until the whole fleet sync ends.
    if (context) await close(context.close());
    if (browser && ownsBrowser) await close(browser.close());
  }

  return result;
}

/**
 * Get aircraft registrations by type pattern
 */
export function filterByType(aircraft: FR24Aircraft[], typePattern: RegExp): FR24Aircraft[] {
  return aircraft.filter((a) => typePattern.test(a.aircraftType));
}

/**
 * Get E175 aircraft (common Starlink-equipped type)
 */
export function getE175Aircraft(aircraft: FR24Aircraft[]): FR24Aircraft[] {
  return filterByType(aircraft, /E175|ERJ.?175/i);
}

/**
 * Get CRJ-550 aircraft
 */
export function getCRJ550Aircraft(aircraft: FR24Aircraft[]): FR24Aircraft[] {
  return filterByType(aircraft, /CRJ.?550/i);
}

// CLI usage
if (import.meta.main) {
  const args = process.argv.slice(2);
  const outputFile = args[0] || "./tmp/flightradar24-fleet.json";

  scrapeFlightRadar24Fleet()
    .then((result) => {
      if (result.success) {
        const fs = require("node:fs");
        fs.writeFileSync(outputFile, JSON.stringify(result, null, 2));
        console.log(`\nSaved ${result.aircraft.length} aircraft to ${outputFile}`);

        // Summary by type
        const byType: Record<string, number> = {};
        for (const a of result.aircraft) {
          const type = a.aircraftType || "Unknown";
          byType[type] = (byType[type] || 0) + 1;
        }

        console.log("\nFleet by type:");
        const topTypes = Object.entries(byType)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10);
        for (const [type, count] of topTypes) {
          console.log(`  ${type}: ${count}`);
        }

        // E175 summary (likely Starlink candidates)
        const e175 = getE175Aircraft(result.aircraft);
        console.log(`\nE175 variants (potential Starlink): ${e175.length}`);
      } else {
        console.error("Scrape failed:", result.error);
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error("Fatal error:", err);
      process.exit(1);
    });
}
