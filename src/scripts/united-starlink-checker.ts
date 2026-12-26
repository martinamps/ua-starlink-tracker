import fs from "node:fs";
import path from "node:path";
import { type Browser, type Page, chromium } from "playwright";
import { looksLikeValidTailNumber } from "../airlines/registry";
import { assertUnitedCheckAllowed } from "../airlines/united-checks";
import { launchCheckingBrowser } from "../utils/checking-browser";
import { LOG_DIR, info, warn } from "../utils/logger";
import { sleep } from "../utils/sleep";

/**
 * Every request a check sends to United carries this, and nothing that says
 * otherwise: no borrowed browser identity, no stealth plug-in, no hidden
 * automation mark. The owner chose that the checker name itself (20 Dec
 * 2026), knowing United may refuse a named robot; a refusal is an error,
 * never a "no", so the tracker then leans on its other sources.
 */
export const UNITED_CHECKER_USER_AGENT =
  "ua-starlink-tracker-united-check (+https://unitedstarlinktracker.com/methodology; https://github.com/martinamps/ua-starlink-tracker)";

// Raw HTML debug output directory
const RAW_LOG_DIR = path.join(LOG_DIR, "raw");

// Only a test passes another address: a stand-in on this machine.
export const UNITED_SITE = "https://www.united.com";

export function flightStatusUrl(
  flightNumber: string,
  date: string,
  origin: string,
  destination: string,
  site = UNITED_SITE
): string {
  return `${site}/en/us/flightstatus/details/${flightNumber}/${date}/${origin}/${destination}/UA`;
}

export interface StarlinkCheckResult {
  // null when error is set — the page produced no observation
  hasStarlink: boolean | null;
  tailNumber: string | null;
  shipNumber: string | null;
  aircraftType: string | null;
  wifiProvider: string | null;
  // Where the provider came from: united's flight-status XHR or scraped page text
  providerSource?: "status_api" | "page";
  flightNumber: string;
  date: string;
  origin: string;
  destination: string;
  error?: string;
  debugFile?: string;
}

export interface StatusApiEquipment {
  wifiProvider: string | null;
  tailNumber: string | null;
  shipNumber: string | null;
  aircraftType: string | null;
}

// Same bounded vocabulary the page scrape produces, so downstream string
// matching (consensus, mismatch exclusion) never sees raw vendor spellings.
const PROVIDER_PATTERNS: Array<[RegExp, string]> = [
  [/starlink/i, "Starlink"],
  [/panasonic/i, "Panasonic"],
  [/viasat/i, "Viasat"],
  [/thales/i, "Thales"],
  [/gogo/i, "Gogo"],
  [/^(none|not offered|no ?wi-?fi)$/i, "None"],
];

function canonicalProvider(raw: string): string | null {
  if (!raw) return null;
  for (const [pattern, name] of PROVIDER_PATTERNS) {
    if (pattern.test(raw)) return name;
  }
  return raw;
}

/**
 * Extract the Equipment block from united's /api/flightstatus/status response.
 * WifiPrvdr there drives the page's Starlink banner; the "Inflight amenities"
 * text comes from a separate aircraft-amenities feed that lags retrofits.
 */
export function parseStatusApiResponse(
  json: unknown,
  origin: string,
  destination: string
): StatusApiEquipment | null {
  const legs = (json as any)?.data?.flightLegs;
  if (!Array.isArray(legs)) return null;
  const segments: any[] = legs.flatMap((leg) => leg?.OperationalFlightSegments ?? []);
  // Require a leg match when the payload has several segments — falling back to
  // an arbitrary leg would attribute another aircraft's provider to this one.
  const segment =
    segments.find(
      (s) => s?.DepartureAirport?.IATACode === origin && s?.ArrivalAirport?.IATACode === destination
    ) ?? (segments.length === 1 ? segments[0] : undefined);
  const equipment = segment?.Equipment;
  if (!equipment) return null;

  const rawProvider =
    typeof equipment.Amenities?.WifiPrvdr === "string" ? equipment.Amenities.WifiPrvdr.trim() : "";
  const tail = typeof equipment.TailNumber === "string" ? equipment.TailNumber.toUpperCase() : "";
  const ship = equipment.NoseNumber ?? equipment.ShipNumber;
  return {
    wifiProvider: canonicalProvider(rawProvider),
    tailNumber: looksLikeValidTailNumber(tail) ? tail : null,
    shipNumber: ship != null && /^\d{3,4}$/.test(String(ship)) ? String(ship) : null,
    aircraftType:
      typeof equipment.Model?.Description === "string" ? equipment.Model.Description : null,
  };
}

/**
 * Save HTML debug output for later analysis
 */
function saveDebugHtml(
  tailNumber: string,
  flightNumber: string,
  html: string,
  bodyText: string
): string {
  try {
    if (!fs.existsSync(RAW_LOG_DIR)) {
      fs.mkdirSync(RAW_LOG_DIR, { recursive: true });
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const filename = `${tailNumber}-${flightNumber}-${timestamp}.html`;
    const filepath = path.join(RAW_LOG_DIR, filename);

    // Add debug info header to the HTML
    const debugHtml = `<!--
DEBUG INFO
==========
Tail: ${tailNumber}
Flight: ${flightNumber}
Timestamp: ${new Date().toISOString()}

BODY TEXT EXTRACT:
${bodyText.slice(0, 2000)}
-->
${html}`;

    fs.writeFileSync(filepath, debugHtml);
    return filepath;
  } catch (err) {
    warn("Failed to save debug HTML", err);
    return "";
  }
}

export async function checkStarlinkStatus(
  flightNumber: string,
  date: string, // YYYY-MM-DD
  origin: string,
  destination: string,
  site = UNITED_SITE
): Promise<StarlinkCheckResult> {
  assertUnitedCheckAllowed(site);
  const result: StarlinkCheckResult = {
    hasStarlink: null,
    tailNumber: null,
    shipNumber: null,
    aircraftType: null,
    wifiProvider: null,
    flightNumber,
    date,
    origin,
    destination,
  };

  let browser: Browser | null = null;
  let page: Page | null = null;

  try {
    browser = await launchCheckingBrowser(chromium, {
      headless: true,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    // The name goes in the header alone. Playwright's `userAgent` option would
    // also make up client hints for it (platform "Windows" for a name it can't
    // parse), so the page and its hints see the browser as it is: headless
    // Chromium on Linux. Viewport, locale and clock are as they were: they
    // shape how the page renders, not who is asking. No service worker: its
    // requests would not carry the page's header list, so every request comes
    // from the page itself.
    const context = await browser.newContext({
      extraHTTPHeaders: { "User-Agent": UNITED_CHECKER_USER_AGENT },
      serviceWorkers: "block",
      viewport: { width: 1920, height: 1080 },
      locale: "en-US",
      timezoneId: "America/Chicago",
    });

    page = await context.newPage();

    const url = flightStatusUrl(flightNumber, date, origin, destination, site);
    // Only log when running directly, not as subprocess (parent already logs context)
    if (process.env.SUBPROCESS_MODE !== "1") {
      info(`Fetching: ${url}`);
    }

    // Capture the flight-status XHR the page makes for itself; registered
    // before goto so the response can't be missed.
    const statusApiPromise: Promise<StatusApiEquipment | null> = page
      .waitForResponse((r) => r.url().includes("/api/flightstatus/status/"), { timeout: 25000 })
      .then((r) => r.json())
      .then((json) => parseStatusApiResponse(json, origin, destination))
      .catch(() => null);

    // Navigate with a longer timeout
    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });

    // Wait for the page to load - look for aircraft details or error message
    try {
      await page.waitForSelector('[class*="Aircraft"], [class*="error"], .atm-c-alert', {
        timeout: 15000,
      });
    } catch {
      // Continue anyway, page might have loaded differently
    }

    // Scroll to load amenities section and wait for dynamic content
    await page.evaluate(() => window.scrollTo(0, 1000));
    await page.waitForTimeout(2000);

    // Try to expand inflight amenities if collapsed
    try {
      const amenitiesBtn = await page.locator("text=Inflight amenities").first();
      if (await amenitiesBtn.isVisible()) {
        await amenitiesBtn.click({ timeout: 3000 });
        await page.waitForTimeout(1000);
      }
    } catch {
      // Amenities might already be expanded or not present
    }

    // Check if flight was found
    const pageContent = await page.content();
    const bodyTextForErrors = await page.evaluate(() => document.body.innerText);

    // If United redirected to the search page, the flight wasn't found
    // (too far in future, wrong date, or no longer scheduled)
    const redirectedToSearch =
      bodyTextForErrors.includes("Search by Route or Flight Number") ||
      bodyTextForErrors.includes("Flight status\nSearch by");

    if (
      pageContent.includes("We couldn't find") ||
      pageContent.includes("No flights found") ||
      redirectedToSearch
    ) {
      result.error = redirectedToSearch
        ? "Flight not found (redirected to search page)"
        : "No upcoming flights available";
      result.debugFile = saveDebugHtml("unknown", flightNumber, pageContent, bodyTextForErrors);
      return result;
    }

    // Extract data from the page
    const data = await page.evaluate(() => {
      // Check for Starlink component
      const starlinkComponent = document.querySelector('[class*="Starlink"]');
      const hasStarlinkComponent = starlinkComponent !== null;

      // Check for WiFi provider text in page
      const bodyText = document.body.innerText;
      const hasStarlinkText =
        bodyText.includes("Internet by Starlink") || bodyText.includes("Starlink");
      const hasPanasonicText =
        bodyText.includes("Internet by Panasonic") || bodyText.includes("by Panasonic");
      const hasViasatText =
        bodyText.includes("Internet by Viasat") || bodyText.includes("by Viasat");
      const hasThalesText =
        bodyText.includes("Internet by Thales") || bodyText.includes("by Thales");
      const hasGogoText = bodyText.includes("by Gogo") || bodyText.includes("Gogo Wi-Fi");

      // Check for no WiFi. Whitespace between the label and value varies
      // (single vs double newline depending on render timing), so match loosely.
      const hasNoWifi = /Wi-?Fi[\s:]*Not offered/i.test(bodyText);

      // Determine WiFi provider
      let wifiProvider: string | null = null;
      if (hasStarlinkText || hasStarlinkComponent) {
        wifiProvider = "Starlink";
      } else if (hasPanasonicText) {
        wifiProvider = "Panasonic";
      } else if (hasViasatText) {
        wifiProvider = "Viasat";
      } else if (hasThalesText) {
        wifiProvider = "Thales";
      } else if (hasGogoText) {
        wifiProvider = "Gogo";
      } else if (hasNoWifi) {
        wifiProvider = "None";
      }

      // Extract tail number from "Aircraft details" section
      // Express planes show registration directly: "Embraer E-175 | #N164SY"
      // Mainline planes show ship number: "Boeing 737-700 | #3731" — captured
      // separately so callers can resolve via the ship→tail map.
      let tailNumber: string | null = null;
      let shipNumber: string | null = null;
      const tailMatch = bodyText.match(/\|\s*#([A-Z0-9]+)/);
      if (tailMatch) {
        const extracted = tailMatch[1];
        if (/^N[0-9][0-9A-Z]{1,4}$/.test(extracted)) {
          tailNumber = extracted;
        } else if (/^\d{3,4}$/.test(extracted)) {
          shipNumber = extracted;
        }
      }

      // Extract aircraft type from the "Aircraft details" section
      let aircraftType: string | null = null;
      // Ordered most-specific to least. "Boeing 737 MAX 9" must match the MAX
      // pattern before the bare "Boeing 737" fallback or we lose the variant.
      const typePatterns = [
        /Boeing \d{3} MAX \d+/i,
        /Boeing \d{3}-\d+\w*/i,
        /Embraer E-?\d+\w*/i,
        /Airbus A\d+\w*/i,
        /(?:Mitsubishi |Bombardier )?CRJ[- ]?\d+/i,
        /Boeing \d{3}/i,
      ];
      for (const pattern of typePatterns) {
        const match = bodyText.match(pattern);
        if (match) {
          aircraftType = match[0];
          break;
        }
      }

      return {
        hasStarlink: hasStarlinkComponent || hasStarlinkText,
        tailNumber,
        shipNumber,
        aircraftType,
        wifiProvider,
        bodyText,
      };
    });

    result.hasStarlink = data.hasStarlink;
    result.tailNumber = data.tailNumber;
    result.shipNumber = data.shipNumber;
    result.aircraftType = data.aircraftType;
    result.wifiProvider = data.wifiProvider;

    // The status XHR drives the page's own banner — prefer it over scraped text.
    const statusApi = await statusApiPromise;
    if (statusApi) {
      if (statusApi.wifiProvider) {
        result.hasStarlink = statusApi.wifiProvider === "Starlink";
        result.wifiProvider = statusApi.wifiProvider;
      }
      result.tailNumber = statusApi.tailNumber || result.tailNumber;
      result.shipNumber = statusApi.shipNumber || result.shipNumber;
      result.aircraftType = statusApi.aircraftType || result.aircraftType;
    }
    if (result.wifiProvider) {
      result.providerSource = statusApi?.wifiProvider ? "status_api" : "page";
    }

    if (!result.wifiProvider) {
      result.debugFile = saveDebugHtml(
        result.tailNumber || "unknown",
        flightNumber,
        pageContent,
        data.bodyText
      );
    }

    return result;
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    return result;
  } finally {
    try {
      if (page) {
        await page.close();
        await sleep(100);
      }
    } catch {}
    try {
      if (browser) {
        await browser.close();
        await sleep(100);
      }
    } catch {}
  }
}

// CLI usage: bun run src/api/united-starlink-checker.ts <flightNumber> <date> <origin> <destination>
if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length < 4) {
    console.log(
      "Usage: bun run src/api/united-starlink-checker.ts <flightNumber> <date> <origin> <destination>"
    );
    console.log("Example: bun run src/api/united-starlink-checker.ts 4680 2026-01-01 AUS DEN");
    process.exit(1);
  }

  const [flightNumber, date, origin, destination, site] = args;
  // The subprocess parent reads result.error from stdout JSON. A non-zero exit
  // makes it discard that JSON and surface only "Process exited with code 1",
  // hiding the real reason (e.g. "Flight not found"). Reserve exit 1 for the
  // direct-CLI case where a human reads $?.
  const isSubprocess = process.env.SUBPROCESS_MODE === "1";
  const emptyResult = (errorMsg: string): StarlinkCheckResult => ({
    hasStarlink: null,
    tailNumber: null,
    shipNumber: null,
    aircraftType: null,
    wifiProvider: null,
    flightNumber,
    date,
    origin,
    destination,
    error: errorMsg,
  });
  checkStarlinkStatus(flightNumber, date, origin, destination, site)
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(isSubprocess ? 0 : result.error ? 1 : 0);
    })
    .catch((err) => {
      // checkStarlinkStatus catches its own errors; this only fires on
      // module-level/launch failures. Still emit JSON so the parent gets a
      // string instead of an opaque exit code.
      const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      console.log(JSON.stringify(emptyResult(`Unhandled: ${message}`), null, 2));
      console.error(err);
      process.exit(isSubprocess ? 0 : 1);
    });
}
