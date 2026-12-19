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
import { type CheckTripConfig, legRowHtml, tripResultHtml } from "../src/client/check-trip";
import { checkTripConfig } from "../src/components/check-trip-page";
import { createApp } from "../src/server/app";
import { tripReadRules } from "../src/server/check-trip";
import { bodyOf, elementAttrs, jsonIsland, openSnapshot, readableText, utc } from "./helpers";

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
  const NOW = utc("2026-12-16T12:00:00Z");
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
    const html = legRowHtml(leg("UA1234", "2026-12-23", "SFO", "EWR"), 0, ua, NOW);
    expect(html).toContain('href="/check-flight/UA1234/2026-12-23?origin=SFO&amp;destination=EWR"');
    expect(html).toContain('rel="nofollow"');
    expect(html).toContain("data-trip-answer");
    expect(readableText(html)).toContain("UA1234 · Dec 23 · SFO → EWR");
  });

  test("a hub row waits for its answer, which brings the airline's link", () => {
    const html = legRowHtml(leg("SK925", "2027-01-07"), 2, hub, NOW);
    expect(html).toContain('data-trip-row="2"');
    expect(html).toContain("data-trip-answer");
    expect(html).not.toContain("<a ");
  });

  test("a row with no date asks nothing and links a page that asks for one", () => {
    const html = legRowHtml(leg("UA1234", null), 0, ua, NOW);
    expect(html).not.toContain("data-trip-answer");
    expect(html).toContain('href="/check-flight/UA1234"');
    expect(readableText(html)).toContain("couldn't read this flight's date");
  });

  test("a date that reads two ways is asked for each day, each answer under its day", () => {
    const both: TripLeg = {
      ...leg("QR701", null, "DOH", "JFK"),
      dates: ["2027-01-05", "2027-05-01"],
    };
    const html = legRowHtml(both, 0, hub, NOW);
    const words = readableText(html);
    expect(words).toContain("QR701 · Jan 5, 2027 or May 1, 2027 · DOH → JFK");
    expect(words).toContain("could be Jan 5, 2027 or May 1, 2027");
    expect(words.indexOf("If Jan 5, 2027:")).toBeLessThan(words.indexOf("If May 1, 2027:"));
    expect(html).toContain('data-trip-day="2027-01-05"');
    expect(html).toContain('data-trip-day="2027-05-01"');
    // One answer slot per day, never the single-date slot.
    expect(html).not.toContain("data-trip-answer");

    const onUa = legRowHtml({ ...both, flight: "UA701", carrier: "UA" }, 0, ua, NOW);
    expect(onUa).toContain('href="/check-flight/UA701/2027-01-05?origin=DOH&amp;destination=JFK"');
    expect(onUa).toContain('href="/check-flight/UA701/2027-05-01?origin=DOH&amp;destination=JFK"');
  });

  test("text with no flight says so, with a hint, and no row", () => {
    const html = tripResultHtml(result([]), ua, NOW);
    expect(readableText(html)).toContain("We found no United flight in that text.");
    expect(html).toContain('href="/check-flight"');
    expect(html).not.toContain("<li");
    const onHub = tripResultHtml(result([]), hub, NOW);
    expect(readableText(onHub)).toContain("We found no flight in that text.");
    expect(onHub).toContain('href="/#check"');
  });

  test("the count, the cap and another airline's flights are each said", () => {
    const legs = Array.from({ length: TRIP_MAX_LEGS }, (_, i) => leg(`UA${100 + i}`, "2026-12-23"));
    const html = tripResultHtml(result(legs, [leg("AS1100", "2026-12-28")], 3), ua, NOW);
    const words = readableText(html);
    expect(words).toContain(`Found ${TRIP_MAX_LEGS} United flights in your text`);
    expect(words).toContain(`checks the first ${TRIP_MAX_LEGS} and leaves 3 out`);
    expect(words).toContain("AS1100 · Dec 28 (Alaska)");
    expect(html).toContain(`href="https://${SITES.airline.canonicalHost}/check-trip"`);
    expect(html.match(/<li /g)?.length).toBe(TRIP_MAX_LEGS);
  });

  test("what the text says is escaped, never markup", () => {
    const html = legRowHtml(leg("UA1234", "2026-12-23", "<b>", "x&y"), 0, ua, NOW);
    expect(html).not.toContain("<b>");
  });
});
