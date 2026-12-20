/**
 * /check-trip, the paste-a-booking page: served on every airline site and the
 * hub, the pasted text never part of a request, and the rows its script draws
 * (src/client/check-trip.ts). Shapes, not counts: the page holds no data.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TRIP_MAX_LEGS, type TripLeg, type TripRead } from "../src/airlines/booking-text";
import { SITES } from "../src/airlines/registry";
import {
  type CheckTripConfig,
  legRowHtml,
  tripDay,
  tripResultHtml,
} from "../src/client/check-trip";
import { checkTripConfig } from "../src/components/check-trip-page";
import { createApp } from "../src/server/app";
import { tripReadRules } from "../src/server/check-trip";
import { bodyOf, elementAttrs, jsonIsland, openSnapshot, readableText } from "./helpers";

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

const hosts = Object.values(SITES).map((s) => [s.key, s.canonicalHost] as const);
const airlineHosts = Object.values(SITES)
  .filter((s) => s.features.checkFlightPage)
  .map((s) => [s.key, s.canonicalHost] as const);

describe("the page", () => {
  test.each(hosts)("%s serves it, indexable, with its box and script", async (key, host) => {
    const { status, text } = await bodyOf(app, "/check-trip", host);
    expect(status).toBe(200);
    expect(text).toContain('<meta name="robots" content="index, follow"');
    expect(text).toContain('id="trip-check"');
    expect(text).toMatch(/<script[^>]+src="\/static\/check-trip\.[0-9a-z]+\.js"/);
    const config = jsonIsland<CheckTripConfig>(text, "check-trip-config");
    expect(config.rules).toEqual(tripReadRules(SITES[key as keyof typeof SITES]));
    expect(config.hub).toBe(key === "airline");
  });

  test.each(hosts)("%s: the text can't reach a request without the script", async (_k, host) => {
    const { text } = await bodyOf(app, "/check-trip", host);
    const form = text.match(/<form id="trip-check"[\s\S]*?<\/form>/)?.[0] ?? "";
    expect(form).toContain("<textarea");
    // No named field: a submit without the script sends nothing.
    expect(form).not.toMatch(/\sname="/);
    const box = elementAttrs(text, "trip-text");
    expect(box.name).toBeUndefined();
    expect(box["aria-describedby"]).toBe("trip-privacy");
  });

  test.each(hosts)("%s says in one line that the text stays on the device", async (_k, host) => {
    const { text } = await bodyOf(app, "/check-trip", host);
    const line = text.match(/<p id="trip-privacy"[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? "";
    expect(readableText(line)).toMatch(/read on this device and never sent/);
  });

  test("an airline site names its airline; the hub, every one it checks", async () => {
    const ua = await bodyOf(app, "/check-trip", SITES.united.canonicalHost);
    expect(ua.text).toContain("Check every flight on your United booking");
    const hub = await bodyOf(app, "/check-trip", SITES.airline.canonicalHost);
    expect(hub.text).toContain("Check every flight on your booking");
    const config = jsonIsland<CheckTripConfig>(hub.text, "check-trip-config");
    expect(Object.keys(config.pages).length).toBeGreaterThan(0);
    expect(config.elsewhere).toBeUndefined();
  });

  test("it is not in the sitemap: without a paste it holds no answers", async () => {
    for (const [, host] of hosts) {
      const { status, text } = await bodyOf(app, "/sitemap.xml", host);
      if (status !== 200) continue;
      expect(text).not.toContain("/check-trip");
    }
  });

  test("the page's script reads and writes no storage, address or cookie", () => {
    const src = readFileSync(join(import.meta.dir, "../src/client/check-trip.ts"), "utf8");
    expect(src).not.toMatch(/localStorage|sessionStorage|history\.|location\.|document\.cookie/);
  });
});

describe("links to it", () => {
  test.each(airlineHosts)("%s: the home flight box and a flight page link it", async (_k, host) => {
    const home = await bodyOf(app, "/", host);
    expect(elementAttrs(home.text, "home-trip-link").href).toBe("/check-trip");
    const page = await bodyOf(app, "/check-flight", host);
    expect(elementAttrs(page.text, "check-flight-trip-link").href).toBe("/check-trip");
  });

  test("the hub's flight box links it", async () => {
    const { text } = await bodyOf(app, "/", SITES.airline.canonicalHost);
    expect(elementAttrs(text, "hub-trip-link").href).toBe("/check-trip");
  });
});

describe("the rows the script draws", () => {
  /** The visitor's own calendar day. */
  const TODAY = "2026-12-16";
  const ua = checkTripConfig(SITES.united);
  const hub = checkTripConfig(SITES.airline);
  const leg = (flight: string, date: string | null, o?: string, a?: string): TripLeg => ({
    flight,
    carrier: flight.slice(0, 2),
    date,
    ...(o && a ? { origin: o, destination: a } : {}),
  });
  const result = (legs: TripLeg[], elsewhere: TripLeg[] = [], over = 0): TripRead => ({
    legs,
    elsewhere,
    over,
  });

  test("an airline site's row links the flight's page for that date and leg", () => {
    const html = legRowHtml(leg("UA1234", "2026-12-23", "SFO", "EWR"), 0, ua, TODAY);
    expect(html).toContain('href="/check-flight/UA1234/2026-12-23?origin=SFO&amp;destination=EWR"');
    expect(html).toContain('rel="nofollow"');
    expect(html).toContain("data-trip-answer");
    expect(readableText(html)).toContain("UA1234 · Dec 23 · SFO → EWR");
  });

  test("a hub row waits for its answer, which brings the airline's link", () => {
    const html = legRowHtml(leg("SK925", "2027-01-07"), 2, hub, TODAY);
    expect(html).toContain('data-trip-row="2"');
    expect(html).toContain("data-trip-answer");
    expect(html).not.toContain("<a ");
  });

  test("a row with no date asks nothing and links a page that asks for one", () => {
    const html = legRowHtml(leg("UA1234", null), 0, ua, TODAY);
    expect(html).not.toContain("data-trip-answer");
    expect(html).toContain('href="/check-flight/UA1234"');
    expect(readableText(html)).toContain("couldn't read this flight's date");
  });

  test("on the hub, an undated row links its airline's own page, else the hub's", () => {
    const own = legRowHtml(leg("UA1234", null), 0, hub, TODAY);
    expect(own).toContain(`href="https://${SITES.united.canonicalHost}/check-flight/UA1234"`);
    for (const fn of ["SK925", "QR701"]) {
      const html = legRowHtml(leg(fn, null), 0, hub, TODAY);
      expect(html, fn).toContain(`href="/check-flight/${fn}"`);
      expect(readableText(html), fn).toContain(`Check ${fn} with a date`);
    }
  });

  test("each undated hub row's link lands on a page that asks for the day", async () => {
    for (const fn of ["SK925", "QR701", "EK215"]) {
      const href = legRowHtml(leg(fn, null), 0, hub, TODAY).match(/href="([^"]+)"/)?.[1] ?? "";
      const { status, text } = await bodyOf(app, href, SITES.airline.canonicalHost);
      expect(status, fn).toBe(200);
      expect(readableText(text), fn).toContain(`Does ${fn} have Starlink?`);
    }
  });

  test("a date that reads two ways is asked for each day, each answer under its day", () => {
    const both: TripLeg = {
      ...leg("QR701", null, "DOH", "JFK"),
      dates: ["2027-01-05", "2027-05-01"],
    };
    const html = legRowHtml(both, 0, hub, TODAY);
    const words = readableText(html);
    expect(words).toContain("QR701 · Jan 5, 2027 or May 1, 2027 · DOH → JFK");
    expect(words).toContain("could be Jan 5, 2027 or May 1, 2027");
    expect(words.indexOf("If Jan 5, 2027:")).toBeLessThan(words.indexOf("If May 1, 2027:"));
    expect(html).toContain('data-trip-day="2027-01-05"');
    expect(html).toContain('data-trip-day="2027-05-01"');
    // One answer slot per day, never the single-date slot.
    expect(html).not.toContain("data-trip-answer");

    const onUa = legRowHtml({ ...both, flight: "UA701", carrier: "UA" }, 0, ua, TODAY);
    expect(onUa).toContain('href="/check-flight/UA701/2027-01-05?origin=DOH&amp;destination=JFK"');
    expect(onUa).toContain('href="/check-flight/UA701/2027-05-01?origin=DOH&amp;destination=JFK"');
  });

  test("text with no flight says so, with a hint, and no row", () => {
    const html = tripResultHtml(result([]), ua, TODAY);
    expect(readableText(html)).toContain("We found no United flight in that text.");
    expect(html).toContain('href="/check-flight"');
    expect(html).not.toContain("<li");
    const onHub = tripResultHtml(result([]), hub, TODAY);
    expect(readableText(onHub)).toContain("We found no flight in that text.");
    expect(onHub).toContain('href="/#check"');
  });

  test("the count, the cap and another airline's flights are each said", () => {
    const legs = Array.from({ length: TRIP_MAX_LEGS }, (_, i) => leg(`UA${100 + i}`, "2026-12-23"));
    const html = tripResultHtml(result(legs, [leg("AS1100", "2026-12-28")], 3), ua, TODAY);
    const words = readableText(html);
    expect(words).toContain(`Found ${TRIP_MAX_LEGS} United flights in your text`);
    expect(words).toContain(`checks the first ${TRIP_MAX_LEGS} and leaves 3 out`);
    expect(words).toContain("AS1100 · Dec 28 (Alaska)");
    expect(html).toContain(`href="https://${SITES.airline.canonicalHost}/check-trip"`);
    expect(html.match(/<li /g)?.length).toBe(TRIP_MAX_LEGS);
  });

  test("a date's year is shown where a bare month and day would read as another", () => {
    // Bare, each reads back as itself: a day ahead, one just flown.
    expect(tripDay("2026-12-23", TODAY)).toBe("Dec 23");
    expect(tripDay("2026-12-10", TODAY)).toBe("Dec 10");
    // Another year than the visitor's.
    expect(tripDay("2027-01-05", TODAY)).toBe("Jan 5, 2027");
    // "Mon, Jan 5": the weekday put it a year back; bare, it would read as
    // the Jan 5 ahead.
    expect(tripDay("2026-01-05", TODAY)).toBe("Jan 5, 2026");
    // New Year's Eve in the visitor's own calendar, whatever UTC's year.
    expect(tripDay("2026-12-31", "2026-12-31")).toBe("Dec 31");
    expect(tripDay("2027-01-06", "2026-12-31")).toBe("Jan 6, 2027");
    expect(tripDay("2027-01-06", "2027-01-01")).toBe("Jan 6");
    expect(tripDay("2026-12-31", "2027-01-01")).toBe("Dec 31, 2026");
  });

  test("what the text says is escaped, never markup", () => {
    const html = legRowHtml(leg("UA1234", "2026-12-23", "<b>", "x&y"), 0, ua, TODAY);
    expect(html).not.toContain("<b>");
  });
});
