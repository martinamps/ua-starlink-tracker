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
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, isoDateDaysAgo } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, readableText, req, sectionOf } from "./helpers";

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

function log(fn: string, tail: string, dep: number, pair: [string, string] = ["SFO", "ORD"]) {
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
    dep - DAY_SEC,
    dep - 3600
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
  addRoute("UA600", "SFO", "ORD");
  addRoute("UA700", "SFO", "ORD");
  addRoute("UA700", "ORD", "IAD");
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

describe("on the flight page", () => {
  test("the undated page lists them with the number's history, counted", async () => {
    const html = await page("/check-flight/UA600");
    expect(html.match(/id="latest-flights"/g)?.length).toBe(1);
    expect(html).toContain("Latest UA600 flights");
    expect(html).toContain(
      `3 of the last ${LATEST_FLIGHTS_SHOWN} UA600 departures we saw were on a plane that has Starlink now.`
    );
    expect(html).not.toContain("The odds above weigh");
    // A Starlink plane links to its page; the other is named, unlinked.
    expect(html).toContain('href="/fleet/N111UA"');
    expect(html).not.toContain('href="/fleet/N222UA"');
    expect(html.indexOf("UA600 Starlink history")).toBeLessThan(
      html.indexOf('id="latest-flights"')
    );
  });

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

  test("a leg-scoped page lists that leg alone", async () => {
    const html = await page("/check-flight/UA700?origin=ORD&destination=IAD");
    const list = sectionOf(html, "Latest UA700 flights");
    expect(list).toContain(
      `${LATEST_FLIGHTS_SHOWN} of the last ${LATEST_FLIGHTS_SHOWN} UA700 departures`
    );
    expect(list).not.toContain("SFO → ORD");
  });

  test("a whole-leg dated page, priced from that leg, prints them under the answer", async () => {
    const date = isoDateDaysAgo(-20, now);
    const html = await page(`/check-flight/UA600/${date}?origin=SFO&destination=ORD`);
    expect(html).toContain("The odds above weigh these and earlier departures, the latest most.");
    expect(html.indexOf('id="latest-flights"')).toBeLessThan(
      html.indexOf("Check another date or flight")
    );
  });

  // A through flight's unscoped odds, and an origin-only page's, come from the
  // number's own checks (predictLegOrFlight → predictFlight), not from these
  // departures: the list may not sit under them claiming to be what they weigh.
  for (const [what, path] of [
    ["a two-leg number's dated forecast", "/check-flight/UA700/DATE"],
    ["an origin-only dated forecast", "/check-flight/UA700/DATE?origin=ORD"],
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
    expect(oddsFromLatestFlights(r, AIRLINES.UA, "UA700", { origin: "ORD" }, now)).toBe(false);
    expect(
      oddsFromLatestFlights(r, AIRLINES.UA, "UA700", { origin: "ORD", destination: "IAD" }, now)
    ).toBe(true);
    expect(oddsFromLatestFlights(r, AIRLINES.AS, "AS600", undefined, now)).toBe(false);
  });

  test("Alaska's pages, priced on Alaska's chart, show no such list", async () => {
    const html = await page("/check-flight/AS1", AS_HOST);
    expect(html).not.toContain('id="latest-flights"');
  });
});
