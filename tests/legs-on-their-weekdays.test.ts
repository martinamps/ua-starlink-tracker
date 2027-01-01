/**
 * A flight number that flies one route most days and another on Saturdays
 * (fliesInstead): its page for a date, the calendar entry and the assistants'
 * answer give the odds of the route it flies on that weekday, and of both where
 * our records can't tell.
 *
 * Seeded on a fresh database: no outside request is made.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { departureLocalDate, pruneAssignmentLog } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import {
  askedLegs,
  fliesInstead,
  pairsOnDate,
  predictLeg,
} from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf, legRows, makeFreshDb, mcpTool, readableText } from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
/** Day 0 is a Saturday, far from any move of flight numbers. */
const SATURDAY = Date.parse("2027-02-13T00:00:00Z") / 1000;
const at = (n: number, hour: number) => SATURDAY + n * DAY + hour * HOUR;
const date = (n: number) => new Date(at(n, 0) * 1000).toISOString().slice(0, 10);
/** Asked on the Wednesday after, once that day's flights have left. */
const NOW = at(4, 23.5);
const THURSDAY = 5;
const NEXT_SATURDAY = 7;

const FN = "UA2220";
const DAILY = "EWR-ATL";
const WEEKLY = "SFO-ABQ";
/** Leaves from where the daily one lands. */
const ONWARD = "ATL-MSP";
/** Leaves from where the daily one leaves. */
const FROM_NEWARK = "EWR-MSP";
const LEAVES: Record<string, number> = {
  [DAILY]: 14,
  [WEEKLY]: 17,
  [ONWARD]: 20,
  [FROM_NEWARK]: 17,
};
const STARLINK = "N111UA";
const PLAIN = "N222UA";

let db: Database;
const reader = () => createReaderFactory(db)("UA");

function log(fn: string, pair: string, dep: number, tail: string) {
  const [from, to] = pair.split("-");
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
    tail === PLAIN ? 0 : 1,
    dep,
    dep + 2 * HOUR,
    Math.min(dep - DAY, NOW - HOUR),
    Math.min(dep, NOW - HOUR)
  );
}

/** The number on `pair` on each of `days`: logged, and seen at both ends. */
function flies(pair: string, tail: string, days: readonly number[]) {
  const [from, to] = pair.split("-");
  for (const day of days) {
    const dep = at(day, LEAVES[pair]);
    log(FN, pair, dep, tail);
    if (dep < NOW)
      db.query(
        `INSERT INTO adsb_flight_draws
           (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(FN, tail, dep, dep + 2 * HOUR, from, to, dep + 2 * HOUR);
  }
  // The page gives rows only for a number whose routes the cache holds.
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, ?, ?, ?, 5)`
  ).run(FN, from, to, 2 * HOUR, at(-30, 12), NOW - DAY);
}

const range = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, i) => first + i);
const but = (days: readonly number[], ...out: number[]) => days.filter((d) => !out.includes(d));
/** Three weeks up to today, without their Saturdays. */
const WEEKDAYS = but(range(-16, 4), -14, -7, 0);

const ask = () => {
  setSystemTime(new Date(NOW * 1000));
  pruneAssignmentLog(db, NOW);
};

const read = async (day: number, query = "") => {
  const app = createApp(db);
  const page = (await bodyOf(app, `/check-flight/${FN}/${date(day)}${query}`, UA)).text;
  const entry = (await bodyOf(app, `/cal/${FN}/${date(day)}.ics${query}`, UA)).text;
  return {
    legs: legRows(page).map((row) => row.replace(/.*\b([A-Z]{3}) → ([A-Z]{3}).*/, "$1-$2")),
    text: readableText(page),
    calendar: entry.replace(/\r?\n /g, ""),
  };
};
const instead = (pair: string, day: number) => fliesInstead(reader(), FN, pair, date(day), NOW);
const both = [DAILY, WEEKLY].sort();

afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
});
beforeEach(() => {
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  addPlane(db, STARLINK, "Starlink", { aircraft: "Airbus A321-271NX" });
  addFleet(db, STARLINK, "confirmed", { aircraftType: "Airbus A321-271NX" });
  addFleet(db, PLAIN, "negative", { aircraftType: "Boeing 757-224" });
});

describe("a number with another route on Saturdays", () => {
  beforeEach(() => {
    flies(DAILY, PLAIN, WEEKDAYS);
    flies(WEEKLY, STARLINK, [-14, -7, 0]);
    ask();
  });

  const one = (pair: string) => {
    const [origin, destination] = pair.split("-");
    return Math.round((predictLeg(reader(), FN, origin, destination, NOW)?.probability ?? 0) * 100);
  };

  test("gives one leg's odds on each date, on the page, in the calendar and to assistants", async () => {
    expect(one(WEEKLY) - one(DAILY)).toBeGreaterThan(30);
    for (const [day, pair] of [
      [THURSDAY, DAILY],
      [NEXT_SATURDAY, WEEKLY],
    ] as const) {
      const [origin, destination] = pair.split("-");
      expect(askedLegs(reader(), FN, null, null, NOW, date(day))).toEqual([
        { origin, destination },
      ]);
      const whole = await read(day);
      const scoped = await read(day, `?origin=${origin}&destination=${destination}`);
      expect(whole.legs).toEqual([]);
      const figure = /(?:About |Over |Under )?\d+% chance/;
      const said = whole.text.match(figure)?.[0] ?? "none";
      expect(scoped.text.match(figure)?.[0]).toBe(said);
      expect(whole.calendar.toLowerCase()).toContain(said.replace(" chance", "").toLowerCase());
      const { text } = await mcpTool(createApp(db), UA, "predict_flight_starlink", {
        flight_number: FN,
        date: date(day),
      });
      expect(text).toContain(/\d+%/.exec(said)?.[0] ?? "none");
    }
  });

  test("keeps both without a date, and past two weeks ahead", async () => {
    expect(askedLegs(reader(), FN, null, null, NOW)).toHaveLength(2);
    expect((await read(4 + 14)).legs).toEqual([]);
    expect([...(await read(4 + 15)).legs].sort()).toEqual(both);
  });

  test("still answers for a leg asked by its airport", () => {
    expect(askedLegs(reader(), FN, "SFO", null, NOW, date(THURSDAY))).toEqual([
      { origin: "SFO", destination: "ABQ" },
    ]);
  });

  test("names that day's route in the page's data", async () => {
    const page = async (day: number) =>
      (await bodyOf(createApp(db), `/check-flight/${FN}/${date(day)}`, UA)).text;
    const from = (text: string) =>
      /"departureAirport":\{[^}]*"iataCode":"([A-Z]{3})"/.exec(text)?.[1];
    expect(from(await page(THURSDAY))).toBe("EWR");
    expect(from(await page(NEXT_SATURDAY))).toBe("SFO");
  });

  test.each([
    ["on that day's route", []],
    ["also where only the other is stored", [DAILY]],
  ])("offers better flights %s", async (_, missing) => {
    for (const pair of missing) {
      const [origin, destination] = pair.split("-");
      db.query("DELETE FROM flight_routes WHERE origin = ? AND destination = ?").run(
        origin,
        destination
      );
    }
    for (const [fn, pair] of [
      ["UA1901", DAILY],
      ["UA1902", WEEKLY],
    ])
      for (const day of range(-3, 4)) log(fn, pair, at(day, 15), STARLINK);
    const { text } = await read(THURSDAY);
    expect(text).toContain("See the EWR → ATL flight with better Starlink odds");
    expect(text).not.toContain("SFO → ABQ flight");
  });

  test("gives assistants that day's route where only the other is stored", () => {
    expect(pairsOnDate(reader(), FN, [WEEKLY], date(THURSDAY), NOW)).toEqual([DAILY]);
    expect(pairsOnDate(reader(), FN, [WEEKLY], date(NEXT_SATURDAY), NOW)).toEqual([WEEKLY]);
  });

  test("says nothing of another airline's flights", () => {
    db.exec("UPDATE flight_assignment_log SET airline = 'AS'");
    const alaska = createReaderFactory(db)("AS");
    expect(fliesInstead(alaska, FN, DAILY, date(NEXT_SATURDAY), NOW)).toBe(false);
  });
});

test("one airport asked gives the leg from there that is flown that day", () => {
  flies(DAILY, PLAIN, WEEKDAYS);
  flies(FROM_NEWARK, STARLINK, [-14, -7, 0]);
  ask();
  const from = (origin: string, day: number) =>
    askedLegs(reader(), FN, origin, null, NOW, date(day)).map((l) => l.destination);
  expect(from("EWR", THURSDAY)).toEqual(["ATL"]);
  expect(from("EWR", NEXT_SATURDAY)).toEqual(["MSP"]);
  // An airport none of them has reads as no airport.
  expect(from("ORD", THURSDAY)).toEqual(["ATL"]);
});

test("a leg flown today stays for this weekday", () => {
  // Today is a Wednesday, and last Wednesday it flew the other one alone.
  flies(DAILY, PLAIN, but(WEEKDAYS, -3, -10));
  flies(WEEKLY, STARLINK, [-10, -3]);
  ask();
  expect(instead(DAILY, 4 + 7)).toBe(false);
  expect(instead(WEEKLY, THURSDAY)).toBe(true);
});

test("both stay where the other route wasn't seen on that weekday", async () => {
  // Not seen on Thursday the 11th: neither was the other.
  flies(DAILY, PLAIN, but(WEEKDAYS, -2));
  flies(WEEKLY, STARLINK, [-14, -7, 0]);
  ask();
  expect([...(await read(THURSDAY)).legs].sort()).toEqual(both);
});

test("a leg flown on that weekday a week earlier stays", () => {
  flies(DAILY, PLAIN, [...WEEKDAYS, -7]);
  flies(WEEKLY, STARLINK, [0]);
  ask();
  expect(instead(DAILY, NEXT_SATURDAY)).toBe(false);
  expect(instead(WEEKLY, THURSDAY)).toBe(true);
});

test("two routes flown on one day are no replacement for each other", () => {
  flies(DAILY, PLAIN, WEEKDAYS);
  flies(WEEKLY, STARLINK, [-1, 0]);
  ask();
  expect(instead(DAILY, NEXT_SATURDAY)).toBe(false);
  expect(instead(WEEKLY, THURSDAY)).toBe(false);
});

test("a leg that connects with the one seen may be its other half", () => {
  flies(DAILY, PLAIN, but(WEEKDAYS, 1));
  flies(ONWARD, STARLINK, [0, 1]);
  ask();
  expect(instead(DAILY, NEXT_SATURDAY)).toBe(false);
  expect(instead(ONWARD, THURSDAY)).toBe(false);
});

test("a leg with a plane down to fly it that day stays", () => {
  flies(DAILY, PLAIN, WEEKDAYS);
  flies(WEEKLY, STARLINK, [0, THURSDAY]);
  ask();
  expect(instead(WEEKLY, THURSDAY)).toBe(false);
  expect(instead(WEEKLY, THURSDAY + 1)).toBe(true);
  // Its plane taken off again leaves the flight as it was.
  db.query("UPDATE flight_assignment_log SET withdrawn_at = ? WHERE departure_time > ?").run(
    NOW - 60,
    NOW
  );
  expect(instead(WEEKLY, THURSDAY)).toBe(false);
});

test("a number that switched for good keeps its new route", () => {
  // Since Sunday it flies the other one: last Saturday says nothing of the next.
  flies(DAILY, PLAIN, range(-16, 0));
  flies(WEEKLY, STARLINK, range(1, 4));
  ask();
  expect(instead(WEEKLY, NEXT_SATURDAY)).toBe(false);
  expect(instead(WEEKLY, THURSDAY)).toBe(false);
});

test("a weekday from before the airline's move of many numbers says nothing after it", () => {
  // 330 other numbers, a third of them on other routes from Monday on.
  const pairs = ["DEN-BOI", "ORD-LGA", "IAH-MSY", "EWR-BOS", "SFO-GEG", "LGA-CLT", "MSY-MCO"];
  const network = (moves: boolean) =>
    db.transaction(() => {
      for (const day of range(-6, 6))
        for (let n = 0; n < 330; n++) {
          const moved = moves && day >= 2 && n % 3 === 0;
          log(`UA${3300 + n}`, pairs[(n + (moved ? 3 : 0)) % pairs.length], at(day, 19), STARLINK);
        }
    })();
  const seed = () => {
    flies(DAILY, PLAIN, WEEKDAYS);
    flies(WEEKLY, STARLINK, [-14, -7, 0]);
  };
  seed();
  network(false);
  ask();
  expect(instead(DAILY, NEXT_SATURDAY)).toBe(true);
  db.exec(
    "DELETE FROM flight_assignment_log; DELETE FROM adsb_flight_draws; DELETE FROM flight_routes"
  );
  seed();
  network(true);
  ask();
  expect(instead(DAILY, NEXT_SATURDAY)).toBe(false);
  expect(instead(WEEKLY, THURSDAY)).toBe(false);
});
