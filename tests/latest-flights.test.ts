/**
 * A flight page's latest departures: the planes a United number's odds rest
 * on, one row each, newest first, counted in a sentence. Under a forecast on
 * a dated page they come straight after the answer; on other pages they sit
 * with the number's history. Only where the odds come from the number's own
 * departures (United), and never a figure of their own.
 *
 * Seeded on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import {
  LATEST_FLIGHTS_SHOWN,
  latestFlights,
  oddsFromLatestFlights,
} from "../src/api/latest-flights";
import { oddsWeighAll, oddsWeighNote } from "../src/components/check-flight/latest-flights";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, isoDateDaysAgo } from "../src/database/sql/windows";
import { predictLegDraws } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  makeFreshDb,
  readableText,
  req,
  sectionOf,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const AS_HOST = SITES.alaska.canonicalHost;
const NOW_MS = Date.now();
beforeAll(() => setSystemTime(new Date(NOW_MS)));
afterAll(() => setSystemTime());
const now = Math.floor(NOW_MS / 1000);
const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
// 14:00Z falls on the same local date at SFO and ORD in any season.
const at = (offsetDays: number, hourZ = 14) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;

let db: Database;
let app: ReturnType<typeof createApp>;

function log(
  fn: string,
  tail: string,
  dep: number,
  pair: [string, string] = ["SFO", "ORD"],
  seenBefore = 3600
) {
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  ).run(
    fn,
    departureLocalDate(pair[0], dep),
    pair[0],
    pair[1],
    tail,
    dep,
    dep + 4 * 3600,
    dep - 3 * DAY_SEC,
    dep - seenBefore
  );
}

function addRoute(fn: string, origin: string, destination: string) {
  db.query(
    `INSERT OR REPLACE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 14400, ?, ?, 10)`
  ).run(fn, origin, destination, now - 90 * DAY_SEC, now - 3600);
}

const page = async (path: string, host = UA) =>
  readableText(
    await (
      await app.dispatch(
        req(path, host, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
      )
    ).text()
  );

beforeAll(() => {
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  addPlane(db, "N111UA", "Starlink", { aircraft: "Airbus A321-271NX" });
  addFleet(db, "N111UA", "confirmed", {
    verifiedWifi: "Starlink",
    verifiedAt: now - DAY_SEC,
    aircraftType: "Airbus A321-271NX",
  });
  addFleet(db, "N222UA", "negative", { aircraftType: "Boeing 757-224" });
  // UA600 SFO-ORD: ten flown days, the Starlink A321neo on the last three.
  for (let d = -10; d <= -1; d++) log("UA600", d >= -3 ? "N111UA" : "N222UA", at(d, 12));
  // UA700: a through flight, SFO-ORD on the 757 then ORD-IAD on the A321neo,
  // ten days. Its unscoped odds come from the number's checks, not one leg.
  for (let d = -10; d <= -1; d++) {
    log("UA700", "N222UA", at(d, 13));
    log("UA700", "N111UA", at(d, 19), ["ORD", "IAD"]);
  }
  // United.com checks of the planes on UA700: its unscoped odds, from the
  // number's own history, quote these and not either leg's departures.
  for (const [d, tail, on] of [
    [-6, "N222UA", 0],
    [-4, "N111UA", 1],
    [-2, "N222UA", 0],
  ] as const) {
    db.query(
      `INSERT INTO starlink_verification_log
         (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, error,
          tail_confirmed, airline)
       VALUES (?, 'united', ?, ?, ?, 'UA700', NULL, 1, 'UA')`
    ).run(tail, at(d, 20), on, on ? "Starlink" : "Viasat");
  }
  // UA800 SFO-ORD: two flown days, too few for the leg's own rate, so its
  // odds are the share of its aircraft types.
  for (const d of [-2, -1]) log("UA800", "N111UA", at(d, 15));
  // UA900 SFO-ORD: three days in the predictor's window, five more long before
  // it. Priced from the three; the list would reach back past them.
  for (const d of [-3, -2, -1]) log("UA900", "N111UA", at(d, 16));
  for (let d = -130; d <= -126; d++) log("UA900", "N222UA", at(d, 16));
  // UA910 SFO-ORD: a new leg, four departures ever, all of them listed.
  for (let d = -4; d <= -1; d++) log("UA910", d >= -2 ? "N111UA" : "N222UA", at(d, 18));
  // UA920 SFO-ORD: exactly a list's worth in the window, older days past it.
  for (let d = -8; d <= -1; d++) log("UA920", d >= -2 ? "N111UA" : "N222UA", at(d, 11));
  for (let d = -130; d <= -126; d++) log("UA920", "N222UA", at(d, 11));
  // UA650 SFO-ORD: UA600's days, and tomorrow's departure assigned to a
  // plane, which leads the page; the odds stand as "On other dates".
  for (let d = -10; d <= -1; d++) log("UA650", d >= -3 ? "N111UA" : "N222UA", at(d, 17));
  addFlight(db, "N111UA", "UA650", "SFO", now + 20 * 3600, {
    arrivalAirport: "ORD",
    lastUpdated: now - 600,
  });
  // UA660 SFO-ORD: tomorrow's departure is assigned too, and today's, on no
  // plane we know, is still two hours off: it opens the page.
  for (let d = -10; d <= -1; d++) {
    log("UA660", d >= -3 ? "N111UA" : "N222UA", now + d * DAY_SEC + 2 * 3600);
  }
  addFlight(db, "N111UA", "UA660", "SFO", now + 26 * 3600, {
    arrivalAirport: "ORD",
    lastUpdated: now - 600,
  });
  // UA670 SFO-ORD: UA600's days, but yesterday's Starlink plane was last seen
  // on it 45 hours before it left, and the day before's a second past two.
  // UA680: every one of its days was assigned long before.
  // UA690: one day, assigned long before.
  for (let d = -10; d <= -1; d++) {
    const seenBefore = d === -1 ? 45 * 3600 : d === -2 ? 2 * 3600 + 1 : 2 * 3600;
    log("UA670", d >= -3 ? "N111UA" : "N222UA", at(d, 10), ["SFO", "ORD"], seenBefore);
    log("UA680", "N222UA", at(d, 9), ["SFO", "ORD"], 45 * 3600);
  }
  log("UA690", "N111UA", at(-1, 8), ["SFO", "ORD"], 45 * 3600);
  for (const fn of ["UA670", "UA680", "UA690"]) addRoute(fn, "SFO", "ORD");
  addRoute("UA660", "SFO", "ORD");
  addRoute("UA600", "SFO", "ORD");
  addRoute("UA910", "SFO", "ORD");
  addRoute("UA920", "SFO", "ORD");
  addRoute("UA650", "SFO", "ORD");
  addRoute("UA700", "SFO", "ORD");
  addRoute("UA700", "ORD", "IAD");
  addRoute("UA800", "SFO", "ORD");
  addRoute("UA900", "SFO", "ORD");
  app = createApp(db);
});

describe("latestFlights", () => {
  const reader = () => createReaderFactory(db)("UA");

  test("newest first, at most a page's worth, and only flown departures", () => {
    const rows = latestFlights(
      reader(),
      AIRLINES.UA,
      "UA600",
      [{ departure_airport: "SFO", arrival_airport: "ORD" }],
      now
    );
    expect(rows.length).toBe(LATEST_FLIGHTS_SHOWN);
    expect(rows[0]).toEqual({
      date: departureLocalDate("SFO", at(-1, 12)),
      origin: "SFO",
      destination: "ORD",
      tail: "N111UA",
      type: expect.any(String),
      starlink: true,
    });
    const dates = rows.map((r) => r.date);
    expect([...dates].sort().reverse()).toEqual(dates);
    expect(rows.filter((r) => r.starlink).length).toBe(3);
  });

  test("a through flight's legs merge by departure; ICAO codes read as IATA", () => {
    const rows = latestFlights(
      reader(),
      AIRLINES.UA,
      "UA700",
      [
        { departure_airport: "KSFO", arrival_airport: "KORD" },
        { departure_airport: "ORD", arrival_airport: "IAD" },
      ],
      now
    );
    expect(rows.length).toBe(LATEST_FLIGHTS_SHOWN);
    expect(rows.slice(0, 4).map((r) => `${r.origin}-${r.destination}`)).toEqual([
      "ORD-IAD",
      "SFO-ORD",
      "ORD-IAD",
      "SFO-ORD",
    ]);
  });

  test("an airline not priced from its own departures gets none", () => {
    const rows = latestFlights(
      createReaderFactory(db)("AS"),
      AIRLINES.AS,
      "AS600",
      [{ departure_airport: "SFO", arrival_airport: "ORD" }],
      now
    );
    expect(rows).toEqual([]);
  });
});

describe("a plane last seen on the flight long before it left", () => {
  const rows = (fn: string) =>
    latestFlights(
      createReaderFactory(db)("UA"),
      AIRLINES.UA,
      fn,
      [{ departure_airport: "SFO", arrival_airport: "ORD" }],
      now
    );

  test("is one the flight was assigned; two hours before still flew it", () => {
    expect(rows("UA670").map((r) => r.assigned ?? false)).toEqual([
      true,
      true,
      ...Array(LATEST_FLIGHTS_SHOWN - 2).fill(false),
    ]);
    expect(rows("UA600").some((r) => "assigned" in r)).toBe(false);
  });

  test("its row says so in the dated page's words, and it counts on neither side", async () => {
    const list = sectionOf(await page("/check-flight/UA670"), "Latest UA670 flights");
    expect(list.match(/was assigned /g)).toHaveLength(2);
    expect(list).toContain(
      `1 of the last ${LATEST_FLIGHTS_SHOWN} UA670 departures we saw was on a plane that has Starlink now; for 2 we can't confirm which plane flew.`
    );
    // The day before yesterday's: yesterday isn't over in San Francisco until 08:00Z.
    const day = departureLocalDate("SFO", at(-2, 10));
    expect(await page(`/check-flight/UA670/${day}`)).toContain("was assigned ");
    expect(await page(`/check-flight/UA680/${day}`)).toContain("We can't confirm which plane flew");
    // A yes in green is for a plane that flew it.
    expect(list.match(/text-success/g)).toHaveLength(1);
  });

  test("a list of nothing else counts nothing", async () => {
    const all = sectionOf(await page("/check-flight/UA680"), "Latest UA680 flights");
    expect(all).toContain(
      `We can't confirm which plane flew the last ${LATEST_FLIGHTS_SHOWN} UA680 departures we saw.`
    );
    const one = await page("/check-flight/UA690");
    expect(one).toContain("We can't confirm which plane flew the last UA690 departure we saw.");
  });

  test("the odds weigh it as before", () => {
    const reader = createReaderFactory(db)("UA");
    const odds = (fn: string) => {
      const draws = predictLegDraws(reader, fn, "SFO", "ORD", now);
      return draws?.map((d) => [d.tail, d.equipped]);
    };
    expect(odds("UA670")).toEqual(odds("UA600"));
  });

  test("seen in the air on it, it flew it", () => {
    const own = makeFreshDb();
    const shared = db;
    db = own;
    try {
      addPlane(db, "N111UA", "Starlink", { aircraft: "Airbus A321-271NX" });
      addFleet(db, "N111UA", "confirmed", { verifiedWifi: "Starlink", verifiedAt: now - DAY_SEC });
      for (const d of [-2, -1]) log("UA670", "N111UA", at(d, 10), ["SFO", "ORD"], 45 * 3600);
      db.query(
        `INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen)
         VALUES ('UA670', 'N111UA', ?, ?)`
      ).run(at(-1, 10) + 600, at(-1, 10) + 3.5 * 3600);
      expect(rows("UA670").map((r) => r.assigned ?? false)).toEqual([false, true]);
    } finally {
      db = shared;
      own.close();
    }
  });
});

describe("on the flight page", () => {
  test("a sole-leg number's undated odds, priced from that leg, have them straight under", async () => {
    const html = await page("/check-flight/UA600");
    expect(html).toContain("Starlink odds, weighted to recent UA600 flights");
    expect(html.match(/id="latest-flights"/g)?.length).toBe(1);
    expect(html).toContain("Latest UA600 flights");
    expect(html).toContain(
      `3 of the last ${LATEST_FLIGHTS_SHOWN} UA600 departures we saw were on a plane that has Starlink now.`
    );
    expect(html).toContain("The odds above weigh these and earlier departures, the latest most.");
    // A Starlink plane links to its page; the other is named, unlinked.
    expect(html).toContain('href="/fleet/N111UA"');
    expect(html).not.toContain('href="/fleet/N222UA"');
    const formAt = html.indexOf('id="check-flight-form"');
    expect(formAt).toBeGreaterThan(-1);
    expect(html.indexOf('id="latest-flights"')).toBeLessThan(formAt);
  });

  test("a phone's copy of the list follows the form in the markup, as it shows", async () => {
    const html = await page("/check-flight/UA600");
    const formAt = html.indexOf('id="check-flight-form"');
    const wide = html.indexOf('id="latest-flights"');
    const phone = html.indexOf('id="latest-flights-phone"');
    expect(wide).toBeLessThan(formAt);
    expect(phone).toBeGreaterThan(formAt);
    expect(html.slice(wide, wide + 200)).toContain("max-sm:hidden");
    expect(html.slice(phone, phone + 200)).toContain("sm:hidden");
    expect(html.slice(phone, phone + 200)).not.toContain("max-sm:hidden");
  });

  // Each keeps its odds on the page, priced from something other than the
  // listed departures, so the list stays with the history, uncounted.
  for (const [what, path] of [
    ["a two-leg number's undated odds, from its checks", "/check-flight/UA700"],
    ["a sole leg too thin for its own rate, priced by type", "/check-flight/UA800"],
    ["a sole leg whose list reaches past the odds' window", "/check-flight/UA900"],
  ] as const) {
    test(`${what} keeps the list in the history section`, async () => {
      const html = await page(path);
      const fn = path.slice("/check-flight/".length, "/check-flight/".length + 5);
      expect(html).toContain(`Starlink odds, weighted to recent ${fn} flights`);
      expect(html.match(/id="latest-flights"/g)?.length).toBe(1);
      expect(html).not.toContain("The odds above weigh");
      const formAt = html.indexOf('id="check-flight-form"');
      expect(formAt).toBeGreaterThan(-1);
      expect(html.indexOf('id="latest-flights"')).toBeGreaterThan(formAt);
    });
  }

  test("under an assigned departure's lead, the list follows the other dates' odds", async () => {
    const html = await page("/check-flight/UA650");
    expect(html).toContain('id="assignment-caveat"');
    expect(html).toContain("On other dates:");
    expect(html).toContain("The odds above weigh these and earlier departures, the latest most.");
    expect(html.indexOf('id="latest-flights"')).toBeGreaterThan(
      html.indexOf('id="assignment-caveat"')
    );
    expect(html.indexOf('id="latest-flights"')).toBeLessThan(
      html.indexOf('id="check-flight-form"')
    );
  });

  test("under an opening that names two days, the other dates' odds stand with the list", async () => {
    const html = await page("/check-flight/UA660");
    const caveat = html.slice(
      html.indexOf('id="assignment-caveat"'),
      html.indexOf('id="latest-flights"')
    );
    expect(caveat).toContain('id="check-unheld-date"');
    expect(caveat).not.toContain("On other dates:");
    expect(sectionOf(html, "Latest UA660 flights")).toMatch(
      /Starlink now\.<span data-odds-note=""> (<!-- -->)?On other dates: about \d+% Starlink odds, /
    );
    expect(html).not.toContain("The odds above");
  });

  // The odds weigh only the window's departures: where the list holds all of
  // them, there are no earlier ones to speak of, dated or not.
  for (const [what, fn, shown] of [
    ["a new leg's every departure", "UA910", 4],
    ["a list's worth in the window, older days past it", "UA920", LATEST_FLIGHTS_SHOWN],
  ] as const) {
    for (const dated of [false, true]) {
      test(`${what}${dated ? ", dated" : ""}: the odds weigh these, not earlier ones`, async () => {
        const path = dated
          ? `/check-flight/${fn}/${isoDateDaysAgo(-20, now)}`
          : `/check-flight/${fn}`;
        const list = sectionOf(await page(path), `Latest ${fn} flights`);
        expect(list).toContain(`2 of the last ${shown} ${fn} departures we saw were`);
        expect(list).toContain(oddsWeighNote(false));
        expect(list).not.toContain("and earlier departures");
      });
    }
  }

  test("oddsWeighNote speaks of earlier departures only when told to", () => {
    expect(oddsWeighNote(true)).toBe(
      "The odds above weigh these and earlier departures, the latest most."
    );
    expect(oddsWeighNote(false)).toBe("The odds above weigh these departures, the latest most.");
  });

  // An origin on one of the through flight's legs is that leg (soleLeg),
  // priced from its departures as the whole pair is.
  for (const path of [
    "/check-flight/UA700?origin=ORD&destination=IAD",
    "/check-flight/UA700?origin=ORD",
  ]) {
    test(`a whole-leg undated page lists that leg under its odds: ${path}`, async () => {
      const html = await page(path);
      expect(html).toContain("The odds above weigh these and earlier departures, the latest most.");
      expect(html.indexOf('id="latest-flights"')).toBeLessThan(
        html.indexOf('id="check-flight-form"')
      );
    });
  }

  test("a dated forecast prints them straight under the answer, once", async () => {
    const date = isoDateDaysAgo(-20, now);
    const html = await page(`/check-flight/UA600/${date}`);
    expect(html).toMatch(/chance UA600 on [A-Z][a-z]{2} \d+(, \d{4})? has Starlink/);
    expect(html.match(/id="latest-flights"/g)?.length).toBe(1);
    expect(html).toContain("The odds above weigh these and earlier departures, the latest most.");
    const answerAt = html.indexOf('id="flight-answer"');
    const listAt = html.indexOf('id="latest-flights"');
    expect(answerAt).toBeGreaterThan(-1);
    expect(listAt).toBeGreaterThan(answerAt);
    expect(listAt).toBeLessThan(html.indexOf("Check another date or flight"));
  });

  test("a list of several flights counts each apart, never all in one share", async () => {
    const list = sectionOf(await page("/check-flight/UA700"), "Latest UA700 flights");
    expect(list).toContain("SFO → ORD");
    const counts =
      list.match(/(?:\d of the last \d|The last) UA700[^.]*Starlink now[^.]*\./g) ?? [];
    expect(counts.length).toBeGreaterThan(1);
    for (const count of counts) expect(count).toMatch(/UA700 [A-Z]{3} → [A-Z]{3} departures? we/);
  });

  test("a leg-scoped page lists that leg alone", async () => {
    const html = await page("/check-flight/UA700?origin=ORD&destination=IAD");
    const list = sectionOf(html, "Latest UA700 flights");
    expect(list).toContain(
      `${LATEST_FLIGHTS_SHOWN} of the last ${LATEST_FLIGHTS_SHOWN} UA700 ORD → IAD departures`
    );
    expect(list).not.toContain("SFO → ORD");
  });

  test("an origin-only dated forecast on one leg prints that leg under the answer", async () => {
    const date = isoDateDaysAgo(-20, now);
    const html = await page(`/check-flight/UA700/${date}?origin=ORD`);
    expect(html).toMatch(/chance UA700 on [A-Z][a-z]{2} \d+(, \d{4})? has Starlink/);
    expect(html.match(/id="latest-flights"/g)?.length).toBe(1);
    expect(html).toContain("The odds above weigh these and earlier departures, the latest most.");
    const listAt = html.indexOf('id="latest-flights"');
    expect(listAt).toBeGreaterThan(html.indexOf('id="flight-answer"'));
    expect(listAt).toBeLessThan(html.indexOf("Check another date or flight"));
    expect(sectionOf(html, "Latest UA700 flights")).not.toContain("SFO → ORD");
  });

  test("a whole-leg dated page, priced from that leg, prints them under the answer", async () => {
    const date = isoDateDaysAgo(-20, now);
    const html = await page(`/check-flight/UA600/${date}?origin=SFO&destination=ORD`);
    expect(html).toContain("The odds above weigh these and earlier departures, the latest most.");
    expect(html.indexOf('id="latest-flights"')).toBeLessThan(
      html.indexOf("Check another date or flight")
    );
  });

  // A through flight's unscoped odds weigh both its legs together, or the
  // number's own checks, never one leg's departures alone (soleLeg is null):
  // the list may not sit under them claiming to be what they weigh.
  for (const [what, path] of [
    ["a two-leg number's dated forecast", "/check-flight/UA700/DATE"],
  ] as const) {
    test(`${what} keeps the list off the answer and says nothing of the odds`, async () => {
      const date = isoDateDaysAgo(-20, now);
      const html = await page(path.replace("DATE", date));
      expect(html).toMatch(/chance UA700 on [A-Z][a-z]{2} \d+(, \d{4})? has Starlink/);
      expect(html.match(/id="latest-flights"/g)?.length).toBe(1);
      expect(html).not.toContain("The odds above weigh");
      expect(html.indexOf('id="latest-flights"')).toBeGreaterThan(
        html.indexOf("Check another date or flight")
      );
    });
  }

  test("oddsFromLatestFlights follows the predictor's choice of leg", () => {
    const r = createReaderFactory(db)("UA");
    expect(oddsFromLatestFlights(r, AIRLINES.UA, "UA600", undefined, now)).toBe(true);
    expect(oddsFromLatestFlights(r, AIRLINES.UA, "UA700", undefined, now)).toBe(false);
    // One end on one leg is that leg; an end on none narrows nothing.
    expect(oddsFromLatestFlights(r, AIRLINES.UA, "UA700", { origin: "ORD" }, now)).toBe(true);
    expect(oddsFromLatestFlights(r, AIRLINES.UA, "UA700", { destination: "ORD" }, now)).toBe(true);
    expect(oddsFromLatestFlights(r, AIRLINES.UA, "UA700", { origin: "LAX" }, now)).toBe(false);
    expect(
      oddsFromLatestFlights(r, AIRLINES.UA, "UA700", { origin: "ORD", destination: "IAD" }, now)
    ).toBe(true);
    expect(oddsFromLatestFlights(r, AIRLINES.AS, "AS600", undefined, now)).toBe(false);
    expect(oddsFromLatestFlights(r, AIRLINES.UA, "UA800", undefined, now)).toBe(false);
    // Priced from its leg, but the list holds days the odds no longer weigh.
    expect(oddsFromLatestFlights(r, AIRLINES.UA, "UA900", undefined, now)).toBe(true);
  });

  test("oddsWeighAll: one pair, every day inside the odds' window", () => {
    const row = (date: string, origin = "SFO", destination = "ORD") => ({
      date,
      origin,
      destination,
      tail: "N111UA",
      type: null,
      starlink: true,
    });
    const recent = isoDateDaysAgo(1, now);
    expect(oddsWeighAll([], now)).toBe(false);
    expect(oddsWeighAll([row(recent), row(isoDateDaysAgo(80, now))], now)).toBe(true);
    expect(oddsWeighAll([row(recent), row(isoDateDaysAgo(95, now))], now)).toBe(false);
    expect(oddsWeighAll([row(recent), row(recent, "ORD", "IAD")], now)).toBe(false);
  });

  test("Alaska's pages, priced on Alaska's chart, show no such list", async () => {
    const html = await page("/check-flight/AS1", AS_HOST);
    expect(html).not.toContain('id="latest-flights"');
  });
});
