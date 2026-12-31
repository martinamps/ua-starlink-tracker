/**
 * The extension badge's link to the flight's page (chrome-extension/lib.js,
 * flightPageUrl) and the site's count of the people who follow it.
 *
 * What this pins: the link goes to the page the site itself would mint for
 * that flight (the same spelling rules, the same site per airline, dated only
 * by a real date), every address it builds is a page that answers 200, and a
 * browser's arrival on it reads `extension-link` on `http.request` and
 * `extension` on `starlink.landing`, while any other spelling of the mark
 * does not. The click itself, in a page, is in extension-page.test.ts.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import extLib from "../chrome-extension/lib.js";
import { canonicalFlightFor, flightInputRules } from "../src/airlines/flight-number";
import { AIRLINES, siteForAirline } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { LANDING_SOURCES, landingSource } from "../src/observability/landing";
import {
  OWN_EXTENSION_LINK_UTM,
  VISIT_SOURCES,
  classifyVisitSource,
  metrics,
} from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { addFlight, addPlane, makeFreshDb } from "./helpers";

const UA_SITE = "https://unitedstarlinktracker.com";
const AS_SITE = "https://alaskastarlinktracker.com";
const MARK = `utm_source=${OWN_EXTENSION_LINK_UTM}`;
const CHROME_UA = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/128 Safari/537.36";

describe("the badge link's address", () => {
  test("a United flight opens its dated page on United's site, marked", () => {
    expect(extLib.flightPageUrl("UA544", "2026-12-02")).toBe(
      `${UA_SITE}/check-flight/UA544/2026-12-02?${MARK}`
    );
    expect(extLib.flightPageUrl("UA544", "2026-12-02", { origin: "ORD", destination: "DEN" })).toBe(
      `${UA_SITE}/check-flight/UA544/2026-12-02?origin=ORD&destination=DEN&${MARK}`
    );
  });

  test("an Alaska flight opens on Alaska's site", () => {
    expect(extLib.flightPageUrl("AS835", "2026-12-02", { origin: "HNL", destination: "LAX" })).toBe(
      `${AS_SITE}/check-flight/AS835/2026-12-02?origin=HNL&destination=LAX&${MARK}`
    );
  });

  test("with no date, or no real one, the undated page", () => {
    for (const date of [
      null,
      undefined,
      "",
      "2026-02-30",
      "2026-13-01",
      "02/12/2026",
      "2026-1-2",
    ]) {
      expect(extLib.flightPageUrl("UA544", date), String(date)).toBe(
        `${UA_SITE}/check-flight/UA544?${MARK}`
      );
    }
    expect(extLib.flightPageUrl("AS835", null)).toBe(`${AS_SITE}/check-flight/AS835?${MARK}`);
  });

  test("odd spellings land on the one permalink spelling", () => {
    for (const raw of ["UA544", "ua544", " UA 544 ", "UA-544", "UA.544", "UA0544", "UA00544"]) {
      expect(extLib.flightPageUrl(raw, "2026-12-02"), raw).toBe(
        `${UA_SITE}/check-flight/UA544/2026-12-02?${MARK}`
      );
    }
    expect(extLib.permalinkFlightNumber("UA0007")).toBe("UA7");
  });

  test("no link for what no page answers", () => {
    for (const raw of ["UA0", "UA0000", "UA12345", "UAL544", "544", "", null, 544, "DL544"]) {
      expect(extLib.flightPageUrl(raw, "2026-12-02"), String(raw)).toBeNull();
    }
  });

  test("an airline with no flight pages gets no link: the hub has none", () => {
    for (const fn of ["HA50", "QR701", "EI105", "VS3", "SK903"]) {
      expect(extLib.flightPageUrl(fn, "2026-12-02"), fn).toBeNull();
    }
  });

  test("a leg goes in only with both airports, as the page reads it", () => {
    const url = (leg: unknown) => extLib.flightPageUrl("UA544", "2026-12-02", leg);
    const bare = `${UA_SITE}/check-flight/UA544/2026-12-02?${MARK}`;
    expect(url({ origin: "ORD" })).toBe(bare);
    expect(url({ origin: "ORD", destination: "ORD" })).toBe(bare);
    expect(url({ origin: "ord", destination: "den" })).toBe(bare);
    expect(url({ origin: "ORD&x=1", destination: "DEN" })).toBe(bare);
    expect(url("ORD-DEN")).toBe(bare);
  });

  test("a card of several legs links the leg that set its badge", () => {
    const legs = [
      { status: "verified", flightNumber: "UA544", segment: 0 },
      {
        status: "predicted",
        probability: 0.9,
        predictionConfidence: "high",
        flightNumber: "UA1",
        segment: 1,
      },
      {
        status: "predicted",
        probability: 0.85,
        predictionConfidence: "high",
        flightNumber: "UA2",
        segment: 2,
      },
    ];
    expect(extLib.combineClaims(legs).segment).toBe(2);
    expect(extLib.combineClaims([legs[0], { ...legs[0], segment: 1 }]).segment).toBe(0);
  });

  test("the tooltip names the site the link opens", () => {
    const href = extLib.flightPageUrl("UA544", "2026-12-02");
    expect(extLib.linkTitle("Starlink verified.", href)).toBe(
      "Starlink verified.\n\nSee this flight on unitedstarlinktracker.com (opens in a new tab)."
    );
    expect(extLib.linkTitle("Starlink verified.", null)).toBe("Starlink verified.");
  });
});

describe("the badge link agrees with the site", () => {
  test("each covered airline links the site the registry serves its flight pages on", () => {
    for (const code of Object.keys(extLib.TRACKED_CARRIERS)) {
      const site = siteForAirline(code, true);
      const want = site?.features.checkFlightPage ? site.canonicalHost : undefined;
      expect(extLib.FLIGHT_PAGE_HOSTS[code], code).toBe(want);
    }
  });

  test("its spelling is the site's own permalink spelling", () => {
    const spellings = ["544", "0544", "1", "0001", "9999", "0", "000", "12345"];
    for (const code of Object.keys(extLib.FLIGHT_PAGE_HOSTS)) {
      const rules = flightInputRules(AIRLINES[code]);
      for (const digits of spellings) {
        for (const raw of [
          `${code}${digits}`,
          `${code.toLowerCase()} ${digits}`,
          `${code}-${digits}`,
        ]) {
          const site = canonicalFlightFor(rules, raw);
          const ours = extLib.permalinkFlightNumber(raw);
          // Flight 0 fits the shape, but the site's pages 404 it.
          expect(ours, raw).toBe(site && !/^[A-Z]+0$/.test(site) ? site : null);
        }
      }
    }
  });

  test("the mark is the one the site counts", () => {
    expect(extLib.LINK_UTM_SOURCE).toBe(OWN_EXTENSION_LINK_UTM);
  });
});

describe("the site counts a click on the badge as its own source", () => {
  const CLOCK = new Date("2026-12-01T12:00:00Z");
  const DEPARTS = Date.parse("2026-12-02T18:00:00Z") / 1000;
  let db: Database;
  let app: ReturnType<typeof createApp>;
  let restore: (() => void) | null = null;

  beforeAll(() => {
    setAssignmentFetcher(() => Promise.resolve([]));
    db = makeFreshDb();
    addPlane(db, "N544UA", "Starlink");
    addFlight(db, "N544UA", "UA544", "ORD", DEPARTS, { arrivalAirport: "DEN" });
    addPlane(db, "N644AS", "Starlink", { airline: "AS", aircraft: "Boeing 737-800" });
    addFlight(db, "N644AS", "AS835", "HNL", DEPARTS, { arrivalAirport: "LAX", airline: "AS" });
    app = createApp(db);
  });

  afterAll(() => {
    setAssignmentFetcher(null);
    db?.close();
  });

  afterEach(() => {
    restore?.();
    restore = null;
    setSystemTime();
  });

  function captureIncrements() {
    const calls: Array<{ name: string; tags: Record<string, unknown> }> = [];
    const original = metrics.increment;
    metrics.increment = (name, tags) => {
      calls.push({ name, tags: (tags ?? {}) as Record<string, unknown> });
      original(name, tags);
    };
    restore = () => {
      metrics.increment = original;
    };
    return calls;
  }

  // A link with target=_blank and rel=noreferrer, clicked on google.com: a
  // top-level navigation the browser calls cross-site, with no Referer.
  const clicked = (url: string, extra: Record<string, string> = {}) =>
    new Request(url, {
      headers: {
        host: new URL(url).host,
        "User-Agent": CHROME_UA,
        "Sec-Fetch-Site": "cross-site",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-User": "?1",
        ...extra,
      },
    });

  test("every address the badge builds is a page, counted as an extension landing", async () => {
    setSystemTime(CLOCK);
    const links: Array<[string, string]> = [
      [extLib.flightPageUrl("UA544", "2026-12-02", { origin: "ORD", destination: "DEN" }), "dated"],
      [extLib.flightPageUrl("UA544", "2026-12-02"), "dated"],
      [extLib.flightPageUrl("UA544", null), "undated"],
      [extLib.flightPageUrl("AS835", "2026-12-02", { origin: "HNL", destination: "LAX" }), "dated"],
      [extLib.flightPageUrl("AS835", null), "undated"],
    ];
    for (const [url, page] of links) {
      const calls = captureIncrements();
      const res = await app.dispatch(clicked(url));
      expect(res.status, url).toBe(200);
      // The page prints no mark: it is the page itself.
      expect((await res.text()).includes(OWN_EXTENSION_LINK_UTM), url).toBe(false);
      const http = calls.filter((c) => c.name === "http.request");
      expect(
        http.map((c) => c.tags.visit_source),
        url
      ).toEqual(["extension-link"]);
      const landing = calls.filter((c) => c.name === "landing");
      expect(landing.length, url).toBe(1);
      expect(landing[0].tags.source, url).toBe("extension");
      expect(landing[0].tags.page, url).toBe(page);
      expect(landing[0].tags.family, url).toBe("/check-flight");
      const emitted = JSON.stringify(calls);
      for (const leak of ["UA544", "AS835", "2026-12-02", OWN_EXTENSION_LINK_UTM]) {
        expect(emitted.includes(leak), `${url} ${leak}`).toBe(false);
      }
      restore?.();
      restore = null;
    }
  });

  test("extension-link is a closed-set word, and lands as extension", () => {
    expect(VISIT_SOURCES).toContain("extension-link");
    expect(LANDING_SOURCES).toContain("extension");
    expect(landingSource("extension-link")).toBe("extension");
    // The extension's own lookups are no landing.
    expect(landingSource("extension")).toBeNull();
  });

  test("only the mark exactly as the badge writes it, alone, is extension-link", () => {
    const source = (query: string, headers: Record<string, string> = {}, clientClass = "browser") =>
      classifyVisitSource(
        new Request(`https://unitedstarlinktracker.com/check-flight/UA544?${query}`, { headers }),
        new URL(`https://unitedstarlinktracker.com/check-flight/UA544?${query}`),
        clientClass
      );
    expect(source(MARK)).toBe("extension-link");
    expect(source(MARK, { "Sec-Fetch-Site": "cross-site" })).toBe("extension-link");
    expect(source(MARK, { "Sec-Fetch-Site": "none" })).toBe("extension-link");
    expect(source(`origin=ORD&destination=DEN&${MARK}`)).toBe("extension-link");
    // An unnamed referrer says nothing against it.
    expect(source(MARK, { Referer: "https://example.org/" })).toBe("extension-link");
    for (const notTheMark of [
      "utm_source=Chrome-Extension",
      "utm_source=chrome-extension%20",
      "utm_source=%63hrome-extension",
      "utm_source=chrome_extension",
      "utm_source=extension",
      `${MARK}&${MARK}`,
      `${MARK}&utm_source=chatgpt.com`,
      `${MARK}&utm_source=`,
    ]) {
      expect(source(notTheMark), notTheMark).not.toBe("extension-link");
    }
    // Copied on: a named referrer outranks the mark, as it does any utm.
    expect(source(MARK, { Referer: "https://www.reddit.com/" })).toBe("social-reddit");
    expect(source(MARK, { Referer: "https://unitedstarlinktracker.com/" })).toBe("own");
    // The extension's own request stays extension, mark or not.
    expect(source(MARK, {}, "extension")).toBe("extension");
  });
});
