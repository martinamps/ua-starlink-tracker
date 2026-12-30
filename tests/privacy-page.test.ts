/**
 * /privacy: on every host, linked from every footer, and each number and
 * promise on it held to the code that makes it true. What only a reading of
 * our Datadog account can show is not tested here.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES, type SiteConfig } from "../src/airlines/registry";
import { keptTrip } from "../src/client/kept-trip";
import { RECENT_MAX } from "../src/client/recent-checks";
import { CHROME_PAGE_URL, privacyLines } from "../src/components/chrome-page";
import { PRIVACY_PAGE_UPDATED } from "../src/components/privacy-page";
import { NOTICE_SWITCH_KEY } from "../src/database/flight-notice";
import { FETCH_PLUGIN_OPTIONS, TRACER_OPTIONS } from "../src/observability/tracer";
import { createApp } from "../src/server/app";
import { PROBE_SNIPPET } from "../src/server/passenger-detect";
import {
  DEDUPE_KEY_MAX_LIFE_SEC,
  ONBOARD_PORTAL_HOST,
  PASSENGER_REPORT_COLUMNS,
  REPORT_FLIGHT_MAX_LIFE_SEC,
} from "../src/server/passenger-report-fields";
import { SPEED_HOLD_MAX_LIFE_SEC, SPEED_KEEP_DAYS } from "../src/server/speed-check";
import { readViewLine } from "../src/server/view-count";
import { watchFeedEnabled } from "../src/utils/ics";
import { bodyOf, openSnapshot, readableText, req, snapshotInMemory } from "./helpers";

const DAY = 86400;
const sites = Object.values(SITES);
const named = sites.map((s) => [s.key, s] as const);
const db = openSnapshot();
let app: ReturnType<typeof createApp>;
const pages = new Map<string, string>();

/** The page's own words, without the site bar and the footer. */
const words = (html: string) =>
  readableText(
    (html.match(/<main[\s\S]*?<\/main>/)?.[0] ?? "").replace(/<!--.*?-->|<[^>]+>/g, "")
  ).replace(/\s+/g, " ");
const said = (site: SiteConfig) => words(pages.get(site.key) ?? "");
const starlinkSection = (site: SiteConfig) =>
  said(site).match(/When you're on Starlink.*?(?=The extension and AI assistants)/)?.[0] ?? "";

beforeAll(async () => {
  app = createApp(db);
  for (const s of sites) {
    const { status, text } = await bodyOf(app, "/privacy", s.canonicalHost);
    expect(status, s.key).toBe(200);
    pages.set(s.key, text);
  }
});

describe("where it is", () => {
  test.each(named)("%s: its own address, indexable, dated by its words", (_key, site) => {
    const html = pages.get(site.key) ?? "";
    expect(html).toContain(`<link rel="canonical" href="https://${site.canonicalHost}/privacy"`);
    expect(html).toContain('<meta name="robots" content="index, follow"');
    expect(html).toContain(`"dateModified":"${PRIVACY_PAGE_UPDATED}"`);
  });

  test.each(named)("%s: every page's footer links it", async (_key, site) => {
    for (const path of ["/", "/chrome", "/privacy", "/no-such-page"]) {
      const { text } = await bodyOf(app, path, site.canonicalHost);
      const footer = text.match(/<footer[\s\S]*?<\/footer>/)?.[0] ?? "";
      expect(footer.split('href="/privacy"').length - 1, path).toBe(1);
    }
  });

  test.each(named)("%s: the sitemap and llms.txt list it once", async (_key, site) => {
    const host = site.canonicalHost;
    const map = (await bodyOf(app, "/sitemap.xml", host)).text;
    expect(map.split(`<loc>https://${host}/privacy</loc>`).length - 1).toBe(1);
    const llms = (await bodyOf(app, "/llms.txt", host)).text;
    expect(llms.split(`https://${host}/privacy)`).length - 1).toBe(1);
  });

  test("it is a route of its own that only reads", async () => {
    expect(app.routeTags).toContain("/privacy");
    const post = await app.dispatch(
      new Request(`https://${SITES.united.canonicalHost}/privacy`, {
        method: "POST",
        headers: { host: SITES.united.canonicalHost },
      })
    );
    expect(post.status).toBe(405);
  });
});

describe("a site says only what it runs", () => {
  test.each(named)("%s", (_key, site) => {
    const text = said(site);
    const { features, scope } = site;
    expect(text.includes(ONBOARD_PORTAL_HOST)).toBe(scope === "UA");
    expect(starlinkSection(site) !== "").toBe(scope === "UA");
    // The mark is on every host's traces, not only where the checks run.
    expect(text).toContain("A request from a Starlink connection is marked as one");
    expect(text.includes("Your calendar.")).toBe(watchFeedEnabled(site));
    expect(text.includes("Did it have Starlink?")).toBe(features.flownReports);
    expect(text.includes("any airports or aircraft type you give")).toBe(scope === "ALL");
    const bookings = features.checkFlightPage || scope === "ALL";
    expect(text.includes("A whole booking.")).toBe(bookings);
    expect(text.includes("The booking checker's flights are kept with their tab")).toBe(bookings);
    expect(text.includes("A route.")).toBe(features.routePlannerPage || scope === "ALL");
    expect(text.includes("the flight you named on board")).toBe(scope === "UA");
    expect(text).not.toContain("Flight notices.");
  });

  test("the notices' sentence comes and goes with their switch", async () => {
    const own = snapshotInMemory();
    const on = createApp(own);
    own.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')").run(NOTICE_SWITCH_KEY);
    own
      .query(
        "INSERT OR REPLACE INTO flight_notice_keys (id, public_key, private_jwk, created_at) VALUES (1, 'k', '{}', 0)"
      )
      .run();
    for (const site of [SITES.united, SITES.alaska, SITES.airline]) {
      const { text } = await bodyOf(on, "/privacy", site.canonicalHost);
      expect(words(text).includes("Flight notices."), site.key).toBe(site.features.checkFlightPage);
      expect(words(text).includes("the flights you asked for notices on"), site.key).toBe(
        site.features.checkFlightPage
      );
    }
  });
});

describe("its promises are the code's", () => {
  test("how long the Starlink checks keep things", () => {
    const text = starlinkSection(SITES.united);
    expect(REPORT_FLIGHT_MAX_LIFE_SEC).toBe(2 * DAY);
    expect(text).toContain("erase the flight number within two days");
    // airborne_match, which stays when the number goes.
    expect(text).toContain("whether our schedule had the flight in the air");
    expect(DEDUPE_KEY_MAX_LIFE_SEC).toBe(DAY);
    expect(text).toContain("erase it within a day");
    expect(SPEED_HOLD_MAX_LIFE_SEC).toBe(2 * DAY);
    expect(text).toContain("for at most two days, then erase them");
    // speed_samples' aircraft_family and our_answer.
    expect(text).toContain("the plane, its type, what we had said of its Wi-Fi");
    expect(SPEED_KEEP_DAYS).toBe(365);
    expect(text).toContain("for up to a year");
  });

  test("no table a visitor's tap or check writes has a filled address column", () => {
    for (const column of ["ip", "router_id", "ua_hash"]) {
      expect(PASSENGER_REPORT_COLUMNS[column]?.kind, column).toBe("blank");
    }
    const columns = (table: string) =>
      (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    for (const table of ["flown_reports", "speed_samples", "speed_unplaced_flights"]) {
      expect(columns(table).length, table).toBeGreaterThan(0);
      expect(columns(table).filter((c) => /ip|addr|agent|cookie|user|prefix|hash/.test(c))).toEqual(
        []
      );
    }
    // Every column of a flown answer is in its sentence: a new one needs a word.
    expect(columns("flown_reports").sort()).toEqual(
      [
        "id",
        "airline",
        "flight_number",
        "dep_date",
        "origin",
        "destination",
        "tail_number",
        "our_answer",
        "said",
        "reported_hour",
      ].sort()
    );
  });

  test("what a visitor would not expect is said: steps on a page, and United's view", () => {
    for (const line of ["answer no", "homesent narrow", "homedown narrow"]) {
      expect(readViewLine(line), line).not.toBeNull();
    }
    for (const site of sites) {
      expect(said(site)).toContain("an answer shown, a form used or the page scrolled");
      // More than flight pages: the booking checker's rows ask at an address
      // with the flight in it too (starlink-paths.test.ts lists them).
      expect(said(site)).toContain(
        "which can name the flight, plane, date or airports you look up"
      );
    }
    // The browser itself asks the portal, so United gets the visitor's address.
    expect(PROBE_SNIPPET).toContain(`fetch("https://${ONBOARD_PORTAL_HOST}/`);
    expect(starlinkSection(SITES.united)).toContain("United can then see your internet address");
  });

  test("traces take no address and no header", () => {
    expect(TRACER_OPTIONS.clientIpEnabled).toBe(false);
    expect(TRACER_OPTIONS.headerTags).toEqual([]);
    expect(FETCH_PLUGIN_OPTIONS.hooks.request).toBeFunction();
  });

  test.each(named)("%s: no cookie, no outside script, no field for a person", async (_k, site) => {
    for (const path of ["/", "/privacy", "/check-trip", "/check-flight", "/chrome"]) {
      const res = await app.dispatch(req(path, site.canonicalHost));
      expect(res.headers.get("set-cookie"), path).toBeNull();
      const html = await res.text();
      if (res.status !== 200) continue;
      const own = new Set(["'self'", "'unsafe-inline'", new URL(site.analytics.scriptSrc).origin]);
      const policy = res.headers.get("content-security-policy") ?? "";
      const scripts = policy.match(/script-src ([^;]+)/)?.[1].split(" ") ?? ["none"];
      expect(
        scripts.filter((s) => !own.has(s)),
        path
      ).toEqual([]);
      expect(html, path).not.toMatch(/<input[^>]+(?:type|name|autocomplete)="(?:email|tel|name)"/);
    }
  });

  test("the booking checker keeps a flight's number, dates and airports, never its text", () => {
    const leg = { flight: "UA1932", carrier: "UA", date: "2027-01-05" };
    const read = {
      legs: [{ ...leg, origin: "DEN", destination: "ORD" }],
      elsewhere: [],
      over: 0,
    };
    expect(keptTrip(read)).toEqual({
      trip: [{ flight: "UA1932", dates: ["2027-01-05"], airports: ["DEN", "ORD"] }],
    });
    expect(said(SITES.united)).toContain(
      "Only the flight numbers, dates and airports found in it are looked up, one flight at a time. Your browser keeps those flights with that tab, so they show again on Back, or if you reopen the tab after closing it."
    );
  });

  test("the browser's list holds as many flights as it says", () => {
    expect(said(SITES.united)).toContain(`the last ${RECENT_MAX} flights you checked`);
  });

  test.each(named)("%s: the extension's lines are its own page's", async (_key, site) => {
    const chrome = words((await bodyOf(app, "/chrome", site.canonicalHost)).text);
    for (const line of privacyLines()) {
      expect(said(site)).toContain(line);
      expect(chrome).toContain(line);
    }
    const href = site.key === "united" ? "/chrome" : CHROME_PAGE_URL;
    expect(pages.get(site.key)).toContain(`<a href="${href}" class="text-accent hover:underline"`);
  });
});

test.each(named)("%s names no person and only the public repository to ask", (_key, site) => {
  const main = pages.get(site.key)?.match(/<main[\s\S]*?<\/main>/)?.[0] ?? "";
  expect(said(site)).not.toMatch(/martin|@/i);
  expect(main).not.toContain("mailto:");
  const outside = [...main.matchAll(/href="(https?:[^"]+)"/g)].map((m) => m[1]);
  const repo = "https://github.com/martinamps/ua-starlink-tracker";
  expect(outside).toContain(repo);
  expect(outside.filter((h) => h !== repo && h !== CHROME_PAGE_URL)).toEqual([]);
});
