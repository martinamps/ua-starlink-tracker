/**
 * The Chrome extension offer beside a United flight answer: where the page
 * draws it, what it claims, and the words its count takes. What a real
 * browser shows and sends is in tests/view-counts-in-browser.test.ts.
 *
 * Pinned here: the offer is page HTML on United's dated answer alone, never
 * in an API or MCP answer; its button links the store listing from the
 * repository's one constant; it claims United flights only, no odds and no
 * other airline, since the published extension answers no more; and it is
 * drawn hidden, shown only on a desktop screen.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import React from "react";
import ReactDOMServer from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import CheckFlightPage from "../src/components/check-flight-page";
import { ExtensionLine, extensionTimingWords } from "../src/components/check-flight/extension-line";
import { COUNTERS, metrics, normalizeExtensionLineAction } from "../src/observability/metrics";
import { EXTENSION_LINE_ACTIONS } from "../src/observability/view-words";
import { createApp } from "../src/server/app";
import { VIEW_TAP_PATH, readViewLine } from "../src/server/view-count";
import { CHROME_EXTENSION_URL } from "../src/utils/chrome-extension";
import { addFleet, addFlight, addPlane, makeFreshDb, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const isoDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
const SOON = isoDay(now + 2 * DAY);
const FAR = isoDay(now + 40 * DAY);
const SOON_DEP = Date.parse(`${SOON}T18:00:00Z`) / 1000;
const BROWSER =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

let db: Database;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  db = makeFreshDb();
  addPlane(db, "N37529", "Starlink", { aircraft: "Boeing 737 MAX 9" });
  addFleet(db, "N37529", "confirmed", {
    aircraftType: "Boeing 737 MAX 9",
    verifiedWifi: "Starlink",
    verifiedAt: now - DAY,
  });
  addFlight(db, "N37529", "UA1932", "DEN", SOON_DEP, { arrivalAirport: "ORD" });
  addPlane(db, "N644AS", "Starlink", { airline: "AS", aircraft: "737-700" });
  addFleet(db, "N644AS", "confirmed", {
    airline: "AS",
    aircraftType: "737-700",
    verifiedWifi: "Starlink",
  });
  addFlight(db, "N644AS", "AS12", "SEA", SOON_DEP, { arrivalAirport: "SFO", airline: "AS" });
  app = createApp(db);
});

afterAll(() => db?.close());

const get = (host: string, path: string) =>
  app.dispatch(req(path, host, { headers: { "user-agent": BROWSER } }));
const html = async (host: string, path: string) => (await get(host, path)).text();

/** The offer's own markup, its div and all it holds, or null where the page has none. */
function lineOf(page: string): string | null {
  const start = page.indexOf('<div id="extension-line"');
  if (start < 0) return null;
  const tags = /<(\/?)div\b[^>]*>/g;
  tags.lastIndex = start;
  let depth = 0;
  for (let m = tags.exec(page); m; m = tags.exec(page)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return page.slice(start, m.index + m[0].length);
  }
  return null;
}

/** The value of `attr` on the offer's first element matching `tag` and `has`. */
const attrOf = (markup: string, tag: string, has: string, attr: string) =>
  markup
    .match(new RegExp(`<${tag}\\b[^>]*${has}[^>]*>`))?.[0]
    .match(new RegExp(`\\b${attr}="([^"]*)"`))?.[1];

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, "")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();

describe("where the offer is drawn", () => {
  test("beside United's dated answer, a yes and an estimate alike", async () => {
    for (const date of [SOON, FAR]) {
      const page = await html(UA, `/check-flight/UA1932/${date}`);
      const line = lineOf(page);
      expect(line, date).not.toBeNull();
      // Right after the answer card, before anything else the page says.
      const answerAt = page.indexOf('id="flight-answer"');
      expect(answerAt).toBeGreaterThan(-1);
      expect(page.indexOf('id="extension-line"')).toBeGreaterThan(answerAt);
      expect(page.indexOf('id="extension-line"')).toBeLessThan(
        page.indexOf("Check another date or flight")
      );
    }
  });

  test("once on the page", async () => {
    const page = await html(UA, `/check-flight/UA1932/${SOON}`);
    expect(page.match(/id="extension-line"/g)).toHaveLength(1);
  });

  test("nowhere without an answer: the undated page, the empty form, an unknown flight", async () => {
    for (const path of ["/check-flight/UA1932", "/check-flight", `/check-flight/ZZ1/${SOON}`]) {
      expect(lineOf(await html(UA, path)), path).toBeNull();
    }
  });

  test("nowhere under a flight-not-found answer", () => {
    // The server's own page bodies carry no error today, so the card is drawn
    // straight from a body that does, beside the same body without it.
    const page = (body: { hasStarlink: boolean | null; error?: string; flights: [] }) =>
      ReactDOMServer.renderToString(
        React.createElement(CheckFlightPage, {
          site: SITES.united,
          dated: { flightNumber: "UA9999", date: SOON, daysOut: 2, body },
        })
      );
    const notFound = page({ hasStarlink: false, error: "Flight not found", flights: [] });
    expect(notFound).toContain('id="flight-answer"');
    expect(text(notFound)).toContain("We couldn't check UA9999");
    expect(lineOf(notFound)).toBeNull();
    expect(lineOf(page({ hasStarlink: null, flights: [] }))).not.toBeNull();
  });

  test("on no other site: the published extension answers United flights alone", async () => {
    expect(lineOf(await html(AS, `/check-flight/AS12/${SOON}`))).toBeNull();
    expect(lineOf(await html(HUB, "/"))).toBeNull();
    expect(lineOf(await html(HUB, "/check-flight"))).toBeNull();
  });

  test("in no API answer", async () => {
    for (const path of [
      `/api/check-flight?flight_number=UA1932&date=${SOON}`,
      `/api/predict-flight?flight_number=UA1932&date=${FAR}`,
    ]) {
      const body = await (await get(UA, path)).text();
      expect(body, path).not.toContain("extension-line");
      expect(body, path).not.toContain("chromewebstore");
    }
    const any = await (
      await get(HUB, `/api/check-any-flight?flight_number=UA1932&date=${SOON}`)
    ).text();
    expect(any).not.toContain("chromewebstore");
  });
});

describe("what the offer says", () => {
  const offer = async () => lineOf(await html(UA, `/check-flight/UA1932/${SOON}`)) ?? "";

  test("its button opens the store listing, in a new tab, from the repository's one constant", async () => {
    const line = await offer();
    expect(attrOf(line, "a", 'data-ext="opened"', "href")).toBe(CHROME_EXTENSION_URL);
    expect(attrOf(line, "a", 'data-ext="opened"', "target")).toBe("_blank");
    expect(attrOf(line, "a", 'data-ext="opened"', "rel")).toBe("noopener noreferrer");
    expect(text(line)).toContain("Add to Chrome — free");
    // The store is linked once: a second store link would split the count.
    expect(line.match(/chromewebstore/g)).toHaveLength(1);
  });

  test("its second link is the site's own page on the extension", async () => {
    const line = await offer();
    expect(attrOf(line, "a", 'data-ext="about"', "href")).toBe("/chrome");
    expect(line.match(/<a\b/g)).toHaveLength(2);
  });

  test("claims United flights and a mark in Google Flights, no odds, no other airline", async () => {
    const said = text(await offer());
    expect(said).toContain("Google Flights");
    expect(said).toContain("Free Chrome extension");
    expect(said).toContain("United result whose assigned aircraft has Starlink");
    expect(said).toContain("United flights only");
    expect(said).toContain("Chrome on a computer");
    expect(said).not.toMatch(/%|odds|chance|likel|Alaska|Hawaiian|Qatar|new version|update/i);
    // No count of users or installs, and no clock: the offer can show neither.
    expect(said).not.toMatch(/\b\d[\d,]*\s*(users|people|installs|travellers|travelers)\b/i);
    expect(said).not.toMatch(/today only|limited|hurry|now\b/i);
    // A short offer, not a pitch.
    expect(said.split(/\s+/).length).toBeLessThan(75);
  });

  test("says why a flight further out shows no badge while the published build shows no odds", () => {
    const said = (live: boolean) =>
      text(ReactDOMServer.renderToString(React.createElement(ExtensionLine, { live })));
    const timing = extensionTimingWords(false) ?? "";
    expect(timing).toContain("about 2 days before departure");
    expect(said(false)).toContain(timing);
    // A build that shows odds before an aircraft is assigned drops the sentence.
    expect(extensionTimingWords(true)).toBeNull();
    expect(said(true)).not.toContain("no badge yet");
  });

  test("its picture is the store build's own badges, described, and loaded only when shown", async () => {
    const line = await offer();
    expect(attrOf(line, "img", "", "src")).toBe("/static/chrome-badges-united.webp");
    expect(attrOf(line, "img", "", "loading")).toBe("lazy");
    const alt = attrOf(line, "img", "", "alt") ?? "";
    expect(alt).toContain("Google Flights");
    expect(alt).toContain("Starlink badge");
    expect(alt).toContain("has none");
  });

  test("is drawn hidden, and shown only on a wide screen with a fine pointer", async () => {
    const line = await offer();
    const cls = line.match(/class="([^"]+)"/)?.[1].split(" ") ?? [];
    expect(cls).toContain("hidden");
    expect(cls).toContain("lg:pointer-fine:block");
  });

  test("is kept out of search snippets, on a div, where Google honours it", async () => {
    expect(await offer()).toStartWith('<div id="extension-line" data-nosnippet=""');
  });

  test("the lower mention of the extension steps aside where the offer shows, and only there", async () => {
    // The "Other ways to check" item, not the site menu's link.
    const lower = (page: string) =>
      page
        .slice(page.indexOf("Other ways to check"))
        .match(/<li[^>]*>(?:(?!<\/li>)[\s\S])*?href="\/chrome"[\s\S]*?<\/li>/)?.[0] ?? "";
    expect(lower(await html(UA, `/check-flight/UA1932/${SOON}`))).toContain(
      "lg:pointer-fine:hidden"
    );
    const undated = lower(await html(UA, "/check-flight/UA1932"));
    expect(undated).toContain("Chrome extension");
    expect(undated).not.toContain("lg:pointer-fine:hidden");
  });
});

describe("the count", () => {
  const spy = spyOn(metrics, "increment");
  afterEach(() => spy.mockClear());
  afterAll(() => spy.mockRestore());
  const counted = () =>
    spy.mock.calls
      .filter(([n]) => n === COUNTERS.FLIGHT_ANSWER_EXTENSION_LINE)
      .map(([, tags]) => tags);
  const tap = (host: string, body: string, headers: Record<string, string> = {}) =>
    app.dispatch(
      req(VIEW_TAP_PATH, host, {
        method: "POST",
        body,
        headers: { "sec-fetch-site": "same-origin", "user-agent": BROWSER, ...headers },
      })
    );

  test("takes three words, each within the beacon's sixteen bytes", () => {
    for (const action of EXTENSION_LINE_ACTIONS) {
      expect(readViewLine(`ext ${action}`)).toEqual({
        counter: COUNTERS.FLIGHT_ANSWER_EXTENSION_LINE,
        tags: { action },
      });
      expect(`ext ${action}`.length).toBeLessThanOrEqual(16);
    }
    expect(EXTENSION_LINE_ACTIONS).toEqual(["shown", "opened", "about"]);
    for (const bad of ["ext", "ext clicked", "ext shown no", "ext  shown", "Ext shown", "ext "]) {
      expect(readViewLine(bad), bad).toBeNull();
    }
    for (const bad of [null, undefined, "", "Shown", "constructor", "opened "]) {
      expect(normalizeExtensionLineAction(bad)).toBeNull();
    }
  });

  test("is the site and the word, from our own page in a browser alone", async () => {
    expect((await tap(UA, "ext shown")).status).toBe(202);
    expect((await tap(UA, "ext opened")).status).toBe(202);
    expect((await tap(UA, "ext about")).status).toBe(202);
    expect(counted()).toEqual([
      { airline: "united", action: "shown" },
      { airline: "united", action: "opened" },
      { airline: "united", action: "about" },
    ]);
    spy.mockClear();
    const refused = await tap(UA, "ext opened", { "sec-fetch-site": "cross-site" });
    expect(refused.status).toBe(202);
    expect(counted()).toEqual([]);
  });
});
