/**
 * /check-trip, the paste-a-booking page: served on every airline site and the
 * hub, the pasted text never part of a request, and the rows its script draws
 * (src/client/check-trip.ts). Shapes, not counts: the page holds no data.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  TRIP_MAX_LEGS,
  type TripLeg,
  type TripRead,
  readBookingText,
} from "../src/airlines/booking-text";
import { SITES } from "../src/airlines/registry";
import {
  type CheckTripConfig,
  legRowHtml,
  tripDay,
  tripResultHtml,
} from "../src/client/check-trip";
import { keptTrip, tripFrom } from "../src/client/kept-trip";
import { checkTripConfig } from "../src/components/check-trip-page";
import { createApp } from "../src/server/app";
import { tripReadRules } from "../src/server/check-trip";
import { airportReaderFrom } from "../src/utils/typed-route";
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

  test.each(hosts)("%s says what the browser keeps with the tab", async (_k, host) => {
    const { text } = await bodyOf(app, "/check-trip", host);
    const line = text.match(/<p id="trip-privacy"[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? "";
    expect(readableText(line)).toContain(
      "Your browser keeps those flights with this tab, so they show again on Back, or if you reopen the tab after closing it."
    );
  });

  test("the page's script uses no storage, address or cookie; its history entry takes the flights alone", () => {
    const src = ["check-trip", "kept-trip"]
      .map((f) => readFileSync(join(import.meta.dir, `../src/client/${f}.ts`), "utf8"))
      .join("\n");
    expect(src).not.toMatch(/localStorage|sessionStorage|indexedDB|location\.|document\.cookie/);
    // One write, with no address beside it: what keptTrip made of the read, or nothing.
    expect(src.match(/history\.\w+\([^\n]*/g)).toEqual(['history.replaceState(state, "");']);
    expect(src.match(/\bkeep\([^\n]*/g)).toEqual(["keep(keptTrip(read));", "keep(null);"]);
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
    // "Dec 5" pasted in January is read as the one ahead, eleven months on:
    // the same year, and nobody's first reading of a bare Dec 5.
    expect(tripDay("2027-12-05", "2027-01-02")).toBe("Dec 5, 2027");
  });

  test("what the text says is escaped, never markup", () => {
    const html = legRowHtml(leg("UA1234", "2026-12-23", "<b>", "x&y"), 0, ua, TODAY);
    expect(html).not.toContain("<b>");
  });
});

describe("what a visit keeps of a check", () => {
  const TODAY = "2026-12-16";
  const ua = tripReadRules(SITES.united);
  const hub = tripReadRules(SITES.airline);
  const airport = airportReaderFrom("SFO EWR SEA DOH JFK");
  /** A made-up booking, with all that must not be kept. */
  const BOOKING = [
    "Confirmation: QX7PLM   Ticket 0162345678901",
    "Traveler: Jordan Example, jordan@example.com, MileagePlus XY123456, seat 14C",
    "UA 1234 Wed, Dec 23, 2026 San Francisco (SFO) to Newark (EWR) $412.30",
    "UA 77 (no day given)",
    "AS 1100 Mon, Dec 28, 2026 Seattle (SEA) to San Francisco (SFO)",
  ].join("\n");
  const readOn = (rules: typeof ua, text = BOOKING) => readBookingText(text, rules, TODAY, airport);

  test("the flights' numbers, dates and airports, and nothing else of the text", () => {
    const kept = keptTrip(readOn(ua, BOOKING.replace("UA 77 (no day given)\n", "")));
    expect(kept).toEqual({
      trip: [
        { flight: "UA1234", dates: ["2026-12-23"], airports: ["SFO", "EWR"] },
        { flight: "AS1100", dates: ["2026-12-28"], airports: ["SEA", "SFO"] },
      ],
    });
    // Nor how many flights a long text had past the ones checked.
    const over = { ...readOn(ua), over: 3 };
    expect(JSON.stringify(keptTrip(over))).toBe(JSON.stringify(keptTrip(readOn(ua))));
  });

  test("it comes back as it was read, on an airline site and on the hub", () => {
    const texts = [BOOKING, "QR 701 05/01/2027 DOH-JFK", "UA1234"];
    for (const rules of [ua, hub]) {
      for (const text of texts) {
        const read = readOn(rules, text);
        const back = tripFrom(JSON.parse(JSON.stringify(keptTrip(read))), rules);
        expect(back, text).toEqual(read);
      }
    }
    // The case that reads two ways is really among them.
    expect(readOn(hub, texts[1]).legs[0].dates).toHaveLength(2);
  });

  test("a check that found no flight keeps nothing", () => {
    expect(keptTrip(readOn(ua, "Thanks for booking, Jordan."))).toBeNull();
  });

  test("an entry that holds no trip, or a misshapen one, draws nothing", () => {
    const flight = { flight: "UA1234", dates: ["2026-12-23"] };
    for (const state of [
      null,
      undefined,
      {},
      "trip",
      { trip: "UA1234" },
      { trip: [] },
      { trip: [null, 5, "UA1234", {}] },
      { trip: [{ ...flight, flight: "<b>UA1</b>" }] },
      { trip: [{ ...flight, flight: "ZZ1234" }] },
      { trip: [{ ...flight, dates: ["2026-02-30"] }] },
      { trip: [{ ...flight, dates: "2026-12-23" }] },
      { trip: [{ ...flight, dates: Array(3).fill("2026-12-23") }] },
    ]) {
      expect(tripFrom(state, ua), JSON.stringify(state)).toBeNull();
    }
    // Airports go only as a pair, so one bad code leaves the flight without.
    const one = tripFrom({ trip: [{ ...flight, airports: ["SFO", "<i>"] }] }, ua);
    expect(one?.legs).toEqual([{ flight: "UA1234", carrier: "UA", date: "2026-12-23" }]);
    const many = tripFrom({ trip: Array(40).fill(flight) }, ua);
    expect(many?.legs).toHaveLength(TRIP_MAX_LEGS);
  });

  test("drawn again, the trip says where it is from, and that a full list may be cut", () => {
    const config = checkTripConfig(SITES.united);
    const leg = { flight: "UA1234", carrier: "UA", date: "2026-12-23" };
    const line = (n: number) =>
      readableText(
        tripResultHtml({ legs: Array(n).fill(leg), elsewhere: [], over: 0 }, config, TODAY, true)
      ).replace(/<[^>]+>/g, "");
    expect(line(1)).toStartWith("From the text you checked: 1 United flight.");
    expect(line(2)).toStartWith("From the text you checked: 2 United flights.");
    expect(line(TRIP_MAX_LEGS)).toStartWith(
      `From the text you checked: ${TRIP_MAX_LEGS} United flights, the most that one check takes.`
    );
  });
});
