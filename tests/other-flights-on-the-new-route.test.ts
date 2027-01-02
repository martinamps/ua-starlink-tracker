/**
 * The other flights a page offers are on the route the number flies on its date.
 * UA366 had flown San Francisco-Newark since December on planes without Starlink,
 * which the route cache doesn't follow. So its page for 5 January answered for San
 * Francisco-Newark, and offered "3 PNS → IAH flights with better Starlink odds"
 * and "Other PNS → IAH flights", a route it last flew on 17 December.
 *
 * Made-up numbers on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { departureLocalDate, logFlightAssignments } from "../src/database/assignment-log";
import { updateFlights } from "../src/database/database";
import { DAY_SEC } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf, makeFreshDb, readableText, utc } from "./helpers";

type Pair = [from: string, to: string];

const HOUR = 3600;
const now = utc("2027-01-02T15:00:00Z");
const MOVED = "UA566";
const OLD: Pair = ["PNS", "IAH"];
const NEW: Pair = ["SFO", "EWR"];
const STARLINK = ["N111UA", "N112UA"] as const;
const WITHOUT = "N777NO";

let db: Database;

beforeEach(() => {
  setSystemTime(new Date(now * 1000));
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  for (const tail of STARLINK) {
    addPlane(db, tail, "Starlink", { aircraft: "Airbus A321-271NX" });
    addFleet(db, tail, "confirmed", { aircraftType: "Airbus A321-271NX" });
  }
  addFleet(db, WITHOUT, "negative", {
    aircraftType: "Boeing 757-224",
    verifiedWifi: "Viasat",
    verifiedAt: now - DAY_SEC,
  });
});
afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

/** On the route cache, which follows Starlink planes. */
function cached(fn: string, [from, to]: Pair, seen: number, times = 20) {
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 5400, ?, ?, ?)`
  ).run(fn, from, to, seen - 90 * DAY_SEC, seen, times);
}

/** Departed on each of the days `ago`, by our log. */
function flown(fn: string, [from, to]: Pair, tail: string, ago: number[], hour = 0) {
  for (const d of ago) {
    const dep = now - d * DAY_SEC + hour * HOUR;
    db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      fn,
      departureLocalDate(from, dep),
      from,
      to,
      tail,
      tail === WITHOUT ? null : 1,
      dep,
      dep + 5 * HOUR,
      dep - DAY_SEC,
      dep
    );
  }
}

/** To come on a plane without Starlink, as looked up for a reader. */
function lookedUp(fn: string, [from, to]: Pair, hours: number[]) {
  logFlightAssignments(
    db,
    "UA",
    WITHOUT,
    hours.map((h) => ({
      flight_number: fn,
      departure_airport: from,
      arrival_airport: to,
      departure_time: now + h * HOUR,
      arrival_time: now + (h + 5) * HOUR,
    })),
    now - HOUR,
    now - HOUR,
    "lookup"
  );
}

const days = (from: number, to: number) =>
  Array.from({ length: from - to + 1 }, (_, i) => from - i);

/** Two numbers that fly a route daily on a plane with Starlink. */
function neighbours(pair: Pair, numbers: [string, string], tail: string) {
  const legs = numbers.flatMap((fn, i) => {
    flown(fn, pair, tail, days(21, 1), 2 + 8 * i);
    cached(fn, pair, now - DAY_SEC);
    return [20 + 8 * i, 44 + 8 * i].map((h) => ({
      flight_number: fn,
      departure_airport: pair[0],
      arrival_airport: pair[1],
      departure_time: now + h * HOUR,
      arrival_time: now + (h + 5) * HOUR,
    }));
  });
  updateFlights(db, tail, legs);
}

/** The routes whose other flights a page offers, and their numbers. */
async function offered(path: string) {
  const { status, text } = await bodyOf(
    createApp(db),
    `/check-flight/${path}`,
    SITES.united.canonicalHost
  );
  expect(status).toBe(200);
  const html = readableText(text.replace(/<!-- -->/g, ""));
  const others = html.slice(html.search(/Other \w{3} → \w{3} flights/));
  return {
    list: /Other (\w{3} → \w{3}) flights/.exec(html)?.[1],
    odds: /See (?:\d+ )?(\w{3} → \w{3}) flights? with better Starlink odds/.exec(html)?.[1],
    numbers: ["UA701", "UA702", "UA801", "UA802"].filter((fn) =>
      new RegExp(`href="/check-flight/${fn}[/"]`).test(others)
    ),
  };
}

beforeEach(() => {
  neighbours(OLD, ["UA701", "UA702"], STARLINK[0]);
  neighbours(NEW, ["UA801", "UA802"], STARLINK[1]);
});

describe("a number that has moved to planes we don't follow", () => {
  // The old route on the cache alone, the new one on our log alone.
  beforeEach(() => {
    cached(MOVED, OLD, now - 16 * DAY_SEC);
    flown(MOVED, OLD, STARLINK[0], days(40, 16));
    flown(MOVED, NEW, WITHOUT, days(14, 1));
  });

  test("offers the flights of its new route, for a date", async () => {
    expect(await offered(`${MOVED}/2027-01-08`)).toEqual({
      list: "SFO → EWR",
      odds: "SFO → EWR",
      numbers: ["UA801", "UA802"],
    });
  });

  test("and on the page without a date", async () => {
    const page = await offered(MOVED);
    expect(page.list).toBe("SFO → EWR");
    expect(page.numbers).toEqual(["UA801", "UA802"]);
  });

  test("a page opened for the old route keeps that one's", async () => {
    expect((await offered(`${MOVED}?origin=PNS&destination=IAH`)).list).toBe("PNS → IAH");
  });

  test("a page of a day gone by keeps what it had", async () => {
    expect((await offered(`${MOVED}/2026-12-10`)).list).toBe("PNS → IAH");
  });
});

test("one on its new route in two days offers the old route's until then", async () => {
  cached(MOVED, OLD, now - DAY_SEC);
  flown(MOVED, OLD, STARLINK[0], days(40, 1));
  lookedUp(MOVED, OLD, [4]);
  lookedUp(MOVED, NEW, [52, 76]);
  expect((await offered(`${MOVED}/2027-01-02`)).list).toBe("PNS → IAH");
  expect((await offered(`${MOVED}/2027-01-05`)).list).toBe("SFO → EWR");
});

test("one that flies both keeps the first", async () => {
  cached(MOVED, OLD, now - DAY_SEC);
  flown(MOVED, OLD, STARLINK[0], days(40, 1));
  flown(MOVED, NEW, WITHOUT, days(40, 1), 8);
  expect((await offered(`${MOVED}/2027-01-08`)).list).toBe("PNS → IAH");
});
