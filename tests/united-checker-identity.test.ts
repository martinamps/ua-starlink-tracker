/**
 * What the United check says about itself to united.com
 * (src/scripts/united-starlink-checker.ts). The owner chose that it name
 * itself: one user agent naming the tracker and where to read about it, the
 * browser's own client hints and automation mark left as they are, and no
 * stealth plug-in. Nothing here opens united.com: the pages are stand-ins
 * served from this machine.
 */

import { afterAll, beforeAll, expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  DESKTOP_USER_AGENT,
  NAMED_CITATION_USER_AGENT,
  citationUserAgent,
  isUnitedHost,
} from "../scripts/citations/agent";
import { UNITED_CHECKER_USER_AGENT } from "../src/scripts/united-starlink-checker";
import { checkStarlinkStatusSubprocess } from "../src/scripts/united-starlink-checker-subprocess";
import { readHostFacts } from "../src/utils/checking-browser";
import { type WhyNot, browserDescribe, describe, test } from "./browser";
import { closeBrowser } from "./helpers";

const ROOT = path.join(import.meta.dir, "..");

// Without comments, so a sentence about a disguise is not one.
const code = (file: string) =>
  new Bun.Transpiler({ loader: "ts" }).transformSync(
    fs.readFileSync(path.join(ROOT, file), "utf8")
  );
const checkerCode = code("src/scripts/united-starlink-checker.ts");

describe("the United check's name", () => {
  test("names the tracker, its page on how checks work, and its repository", () => {
    expect(UNITED_CHECKER_USER_AGENT).toBe(
      "ua-starlink-tracker-united-check (+https://unitedstarlinktracker.com/methodology; https://github.com/martinamps/ua-starlink-tracker)"
    );
  });

  test("borrows no browser's product names and carries no personal address", () => {
    expect(UNITED_CHECKER_USER_AGENT).not.toMatch(
      /Mozilla|AppleWebKit|KHTML|Gecko|Chrome|Safari|Firefox|Edg/i
    );
    expect(UNITED_CHECKER_USER_AGENT).not.toContain("@");
  });
});

describe("the United check hides nothing about itself", () => {
  test("drives plain Playwright, with no stealth plug-in", () => {
    expect(checkerCode).toMatch(/from\s+"playwright"/);
    expect(checkerCode).not.toContain("playwright-extra");
    expect(checkerCode).not.toMatch(/puppeteer-extra|StealthPlugin/);
    expect(checkerCode).not.toMatch(/\.use\s*\(/);
  });

  test("keeps the browser's own mark of automation", () => {
    expect(checkerCode).not.toContain("AutomationControlled");
    expect(checkerCode).not.toContain("--disable-blink-features");
  });

  test("sends its name and no browser's identity", () => {
    expect(checkerCode).not.toContain("BROWSER_USER_AGENT");
    // Playwright's own option would make up client hints to match the name.
    expect(checkerCode).not.toMatch(/\buserAgent\s*:/);
    expect(checkerCode).toMatch(
      /extraHTTPHeaders:\s*\{\s*"User-Agent":\s*UNITED_CHECKER_USER_AGENT\s*\}/
    );
    // A service worker's requests would go out without the header list.
    expect(checkerCode).toMatch(/serviceWorkers:\s*"block"/);
    // One header list for the whole browser: no per-page imitation of Chrome's.
    expect(checkerCode).not.toContain("setExtraHTTPHeaders");
    expect(checkerCode).not.toContain("Upgrade-Insecure-Requests");
  });
});

describe("verify-citations at United's hosts", () => {
  test("United's site and newsroom count as United's, other airlines' newsrooms do not", () => {
    for (const host of [
      "united.com",
      "www.united.com",
      "onboard.united.com",
      "WWW.UNITED.COM.",
      "united.mediaroom.com",
    ]) {
      expect({ host, united: isUnitedHost(host) }).toEqual({ host, united: true });
    }
    for (const host of [
      "westjet.mediaroom.com",
      "mediaroom.com",
      "notunited.com",
      "united.com.example.org",
      "news.alaskaair.com",
    ]) {
      expect({ host, united: isUnitedHost(host) }).toEqual({ host, united: false });
    }
  });

  test("a United citation is fetched under the tracker's name, others as before", () => {
    expect(
      citationUserAgent(
        "https://united.mediaroom.com/2025-09-26-United-Receives-FAA-Certification-for-First-Starlink-Equipped-Mainline-Aircraft"
      )
    ).toBe(NAMED_CITATION_USER_AGENT);
    expect(citationUserAgent("https://westjet.mediaroom.com/2026-08-18-x")).toBe(
      DESKTOP_USER_AGENT
    );
    expect(NAMED_CITATION_USER_AGENT).toMatch(/^ua-starlink-tracker-citation-check \(\+https:\/\//);
    expect(NAMED_CITATION_USER_AGENT).not.toMatch(/Mozilla|Chrome|Safari|Gecko|@/);
  });

  test("the script's one fetch takes its agent from the per-host rule", () => {
    const script = code("scripts/verify-citations.ts");
    expect(script.match(/"User-Agent":/g)).toHaveLength(1);
    expect(script).toMatch(/"User-Agent":\s*citationUserAgent\(url\)/);
    expect(script).not.toContain("Mozilla/5.0");
  });
});

/** Why the check's browser can't run here, or null when it can. */
const NO_LAUNCH: WhyNot =
  process.platform !== "linux"
    ? `not Linux (${process.platform}): the client hints below are pinned to the Linux the server runs`
    : readHostFacts().binaries.length === 1
      ? null
      : "no headless shell at the revision Playwright pins under PLAYWRIGHT_BROWSERS_PATH (the check runs only that build)";

browserDescribe(import.meta.path, NO_LAUNCH, "every request of a check, at a stand-in", () => {
  const PAGE = "/en/us/flightstatus/details/4680/2026-01-01/AUS/DEN/UA";
  const STATUS = "/api/flightstatus/status/4680";
  const seen = new Map<string, Headers>();
  let facts: URLSearchParams | undefined;
  let site: ReturnType<typeof Bun.serve>;
  let result: Awaited<ReturnType<typeof checkStarlinkStatusSubprocess>>;

  beforeAll(async () => {
    site = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        seen.set(url.pathname, req.headers);
        if (url.pathname === STATUS) {
          return Response.json({
            data: {
              flightLegs: [
                {
                  OperationalFlightSegments: [
                    {
                      DepartureAirport: { IATACode: "AUS" },
                      ArrivalAirport: { IATACode: "DEN" },
                      Equipment: {
                        Amenities: { WifiPrvdr: "Starlink" },
                        TailNumber: "N12345",
                        Model: { Description: "Boeing 737-800" },
                      },
                    },
                  ],
                },
              ],
            },
          });
        }
        if (url.pathname === "/facts") {
          facts = url.searchParams;
          return new Response(null, { status: 204 });
        }
        if (url.pathname === "/app.js") {
          return new Response(
            `fetch("${STATUS}").catch(() => {});
             const q = new URLSearchParams({
               webdriver: String(navigator.webdriver),
               ua: navigator.userAgent,
               brands: (navigator.userAgentData?.brands ?? []).map((b) => b.brand).join(","),
             });
             fetch("/facts?" + q).catch(() => {});`,
            { headers: { "content-type": "text/javascript" } }
          );
        }
        if (url.pathname === "/pic.png") return new Response(null, { status: 204 });
        return new Response(
          `<html><body><div class="AircraftDetails">Aircraft details<br>Boeing 737-800 | #N12345</div>
           <img src="/pic.png"><div>Wi-Fi: Internet by Starlink</div>
           <script src="/app.js"></script></body></html>`,
          { headers: { "content-type": "text/html" } }
        );
      },
    });
    result = await checkStarlinkStatusSubprocess(
      "4680",
      "2026-01-01",
      "AUS",
      "DEN",
      `http://127.0.0.1:${site.port}`
    );
    await closeBrowser(undefined);
  }, 90_000);

  afterAll(() => site?.stop(true));

  test("the check still reads the page", () => {
    expect(result.error).toBeUndefined();
    expect(result.wifiProvider).toBe("Starlink");
    expect(result.tailNumber).toBe("N12345");
  });

  test("the page, its script, its image and its background calls all carry the name", () => {
    // At least these; a browser's own extra asks (a favicon, say) are checked below too.
    expect([...seen.keys()]).toEqual(
      expect.arrayContaining([PAGE, "/app.js", "/pic.png", STATUS, "/facts"])
    );
    for (const [where, headers] of seen) {
      expect({ where, ua: headers.get("user-agent") }).toEqual({
        where,
        ua: UNITED_CHECKER_USER_AGENT,
      });
    }
  });

  test("client hints are the browser's own: headless Chromium on Linux", () => {
    for (const [where, headers] of seen) {
      const brands = headers.get("sec-ch-ua") ?? "";
      expect({ where, headless: brands.includes('"HeadlessChrome"') }).toEqual({
        where,
        headless: true,
      });
      expect(brands).not.toContain("Google Chrome");
      expect({ where, platform: headers.get("sec-ch-ua-platform") }).toEqual({
        where,
        platform: '"Linux"',
      });
    }
  });

  test("the page sees an automated headless browser", () => {
    expect(facts?.get("webdriver")).toBe("true");
    expect(facts?.get("ua")).toContain("HeadlessChrome");
    expect(facts?.get("ua")).not.toContain("Windows");
    expect(facts?.get("brands")).toContain("HeadlessChrome");
    expect(facts?.get("brands")).not.toContain("Google Chrome");
  });
});
