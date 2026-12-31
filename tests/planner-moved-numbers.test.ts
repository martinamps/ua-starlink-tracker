/**
 * About once a month United moves many of its flight numbers to other routes,
 * and our log shows the day some two days ahead (tests/renumbering.test.ts). The
 * planner names flights by what they flew before, so for a date from that day on
 * it says so: one line above the plan, in place of the one about a schedule that
 * isn't in, and the same line in the API and in the assistants' answer.
 *
 * The other half of the rule is where nothing changes: a normal week, a date
 * before the day, flights on the day's own schedule or seen on their route since.
 *
 * Seeded on a fresh database: no outside request is made.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { movedPlanNote } from "../src/outlook/renumbering";
import { movedSinceListed, numbersMoved, renumberedSince } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  jsonOf,
  makeFreshDb,
  mcpTool,
  readableText,
} from "./helpers";
import { sendPlannerSearch } from "./planner-form";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
const MIDNIGHT = Date.parse("2026-12-23T00:00:00Z") / 1000;
const NOW = MIDNIGHT + 14 * HOUR;
const at = (n: number, hour: number) => MIDNIGHT + n * DAY + hour * HOUR;
/** The calendar date `n` days from today. */
const date = (n: number) => new Date(at(n, 0) * 1000).toISOString().slice(0, 10);

const NOTE = (day: string, changes = "is changing") =>
  `Our records show that United ${changes} the routes of many flight numbers on ${day}, so some flights here may not fly the route shown. Check yours on united.com before you book.`;
const MOVED = "the routes of many flight numbers";
const SCHEDULE = /schedule (yet|so far)/;
/** Where the first connection is drawn. */
const CARD = 'class="itin-card';

const PAIRS = ["DEN-BOI", "ORD-LGA", "IAH-MSY", "EWR-BOS", "SFO-GEG", "LGA-CLT", "MSY-MCO"];
/** Flight, pair, UTC hour it leaves, hours in the air. LAX-IAD has only the
 * connection via SFO; SFO-ORD has a nonstop alone. */
const FLIGHTS: Record<string, [pair: string, leaves: number, hours: number]> = {
  UA2210: ["LAX-SFO", 15, 1.2],
  UA2230: ["SFO-IAD", 18, 5],
  UA2220: ["SFO-ORD", 17.5, 4],
  // Nine in the evening at LAX, and half past midnight at SFO.
  UA2250: ["LAX-SFO", 29, 1.2],
  UA2240: ["SFO-BOS", 32.5, 5.3],
};
const TRIP = ["UA2210", "UA2230"];
const NIGHT_TRIP = ["UA2250", "UA2240"];
const PLANE = "N111UA";

let db: Database;
const reader = () => createReaderFactory(db)("UA");

function log(fn: string, pair: string, dep: number, hours: number, tail = PLANE) {
  const [from, to] = pair.split("-");
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
  ).run(fn, departureLocalDate(from, dep), from, to, tail, dep, dep + hours * HOUR, NOW, NOW);
}

/** A week and two days of 330 numbers, a third of them on other routes from day `move`. */
function network(move: number | null) {
  db.transaction(() => {
    for (let d = -7; d <= 2; d++)
      for (let n = 0; n < 330; n++) {
        const moved = move !== null && d >= move && n % 3 === 0;
        log(`UA${3300 + n}`, PAIRS[(n + (moved ? 3 : 0)) % PAIRS.length], at(d, 19), 2, "N333UA");
      }
  })();
}

function upcoming(fn: string, n: number) {
  const [pair, leaves] = FLIGHTS[fn];
  const [from, arrivalAirport] = pair.split("-");
  addFlight(db, PLANE, fn, from, at(n, leaves), { arrivalAirport, lastUpdated: NOW });
}

/** The flight down to fly on day `n`, as a read of its plane's schedule stores it. */
function planned(fn: string, n: number) {
  const [pair, leaves, hours] = FLIGHTS[fn];
  upcoming(fn, n);
  log(fn, pair, at(n, leaves), hours);
}

/** The trip's flights, not seen from day `n` on. */
function unseenFrom(n: number) {
  db.query("DELETE FROM flight_assignment_log WHERE tail_number = ? AND dep_date >= ?").run(
    PLANE,
    date(n)
  );
}
const noNetwork = () =>
  db.query("DELETE FROM flight_assignment_log WHERE tail_number = 'N333UA'").run();

function seen(fn: string, hour: number, from: string | null, to: string | null) {
  db.query(
    `INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen, origin, destination)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(fn, PLANE, at(0, hour), at(0, hour + 1), from, to);
}

afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
});
beforeEach(() => {
  setSystemTime(new Date(NOW * 1000));
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  addPlane(db, PLANE, "Starlink", { aircraft: "Airbus A321-271NX" });
  addFleet(db, PLANE, "confirmed", { aircraftType: "Airbus A321-271NX" });
  addPlane(db, "N333UA", "Starlink", { aircraft: "Embraer E175LR" });
  addFleet(db, "N333UA", "confirmed", { aircraftType: "Embraer E175LR" });
  for (const [fn, [pair, leaves, hours]] of Object.entries(FLIGHTS)) {
    for (let d = -7; d <= -1; d++) log(fn, pair, at(d, leaves), hours);
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, ?, ?, ?, 20)`
    ).run(fn, ...(pair.split("-") as [string, string]), hours * HOUR, NOW - 30 * DAY, NOW);
  }
  // The planner connects the flights it holds a departure of: yesterday's here.
  for (const fn of [...TRIP, ...NIGHT_TRIP]) upcoming(fn, -1);
});

const trips = async (day: string, from = "LAX", to = "IAD") =>
  jsonOf(createApp(db), `/api/plan-route?origin=${from}&destination=${to}&date=${day}`, UA);
const page = async (day: string, from = "LAX", to = "IAD") =>
  readableText(
    (await bodyOf(createApp(db), `/route-planner?origin=${from}&destination=${to}&date=${day}`, UA))
      .text
  );
const tool = async (day: string, from = "LAX", to = "IAD") =>
  (
    await mcpTool(createApp(db), UA, "plan_starlink_itinerary", {
      origin: from,
      destination: to,
      date: day,
    })
  ).text;

describe("a plan for the day of a move, or later", () => {
  test("one line above the trips, in place of the schedule's, wherever the plan is read", async () => {
    network(2);
    for (const n of [2, 3, 9]) {
      const note = NOTE("Dec 25");
      const text = await page(date(n));
      expect(text.split(note)).toHaveLength(2);
      expect(text).toContain(CARD);
      expect(text.indexOf(note)).toBeLessThan(text.indexOf(CARD));
      expect(text).not.toMatch(SCHEDULE);

      const plan = await trips(date(n));
      expect(plan.moved_note).toBe(note);
      expect(plan.itineraries.length).toBeGreaterThan(0);

      const sent = await sendPlannerSearch(createApp(db), UA, "LAX", "IAD", date(n));
      expect(sent.board.split(note)).toHaveLength(2);
      expect(`${sent.board} ${sent.plan}`).not.toMatch(SCHEDULE);
      expect(sent.said).toStartWith(note);

      const said = await tool(date(n));
      expect(said.split(note)).toHaveLength(2);
      expect(said.indexOf(note)).toBeLessThan(said.indexOf("UA2210"));
    }
  });

  test("nonstops alone: above their list, from the day on", async () => {
    network(2);
    for (const text of [
      await page(date(3), "SFO", "ORD"),
      (await sendPlannerSearch(createApp(db), UA, "SFO", "ORD", date(3))).board,
    ]) {
      expect(text.split(NOTE("Dec 25"))).toHaveLength(2);
      expect(text.indexOf(MOVED)).toBeLessThan(text.indexOf("UA2220"));
      expect(text).not.toMatch(SCHEDULE);
    }
    expect(await tool(date(3), "SFO", "ORD")).toContain(NOTE("Dec 25"));
  });

  test("the day come, the line says changed; five days after it, nothing", async () => {
    network(0);
    expect((await trips(date(3))).moved_note).toBe(NOTE("Dec 23", "changed"));
    noNetwork();
    unseenFrom(-4);
    network(-4);
    expect((await trips(date(3))).moved_note).toBe(NOTE("Dec 19", "changed"));
    unseenFrom(-5);
    noNetwork();
    network(-5);
    expect(await trips(date(3))).not.toHaveProperty("moved_note");
  });

  test("one flight of a trip still known only from before is enough", async () => {
    network(2);
    planned("UA2210", 2);
    expect((await trips(date(2))).moved_note).toBe(NOTE("Dec 25"));
    expect(await page(date(2))).not.toMatch(SCHEDULE);
  });

  test("a trip of the night before, whose second flight leaves on the day", async () => {
    network(2);
    const plan = await trips(date(1), "LAX", "BOS");
    expect(plan.itineraries[0].legs.map((l: { date: string }) => l.date)).toEqual([
      date(1),
      date(2),
    ]);
    expect(plan.moved_note).toBe(NOTE("Dec 25"));
    expect(await trips(date(0), "LAX", "BOS")).not.toHaveProperty("moved_note");
  });

  test("a number down for another route since is settled, and its old trip is not", async () => {
    network(-1);
    db.query(
      "DELETE FROM flight_assignment_log WHERE flight_number = 'UA2230' AND dep_date >= ?"
    ).run(date(-1));
    log("UA2230", "SFO-BOS", at(-1, 18), 5);
    expect(renumberedSince(reader(), "UA2230", date(3), NOW)).toBeNull();
    expect(movedSinceListed(reader(), "UA2230", "SFO-IAD", date(3), NOW)).toBe(date(-1));
    expect(movedSinceListed(reader(), "UA2230", "SFO-BOS", date(3), NOW)).toBeNull();
    expect((await trips(date(3))).moved_note).toBe(NOTE("Dec 22", "changed"));
  });
});

describe("where nothing is said", () => {
  test("a date before the day, and a week without one: the schedule's line stands", async () => {
    network(2);
    const before = [await trips(date(1)), await page(date(1)), await tool(date(1))];
    expect(before[0]).not.toHaveProperty("moved_note");
    expect(before[1]).toMatch(SCHEDULE);
    for (const text of before.slice(1)) expect(text).not.toContain(MOVED);

    noNetwork();
    network(null);
    expect(await trips(date(3))).not.toHaveProperty("moved_note");
    expect(await page(date(3))).toMatch(SCHEDULE);
    expect(await tool(date(3))).not.toContain(MOVED);
    expect(await page(date(3), "SFO", "ORD")).not.toContain(MOVED);
  });

  test("no date: the line about that, alone", async () => {
    network(0);
    const text = await page("");
    expect(text).toContain("No date chosen");
    expect(text).not.toContain(MOVED);
    expect(
      await jsonOf(createApp(db), "/api/plan-route?origin=LAX&destination=IAD", UA)
    ).not.toHaveProperty("moved_note");
  });

  test("every flight on the day's own schedule", async () => {
    network(1);
    for (const fn of TRIP) planned(fn, 1);
    const plan = await trips(date(1));
    expect(plan.itineraries[0].legs.map((l: { seen_on_date: boolean }) => l.seen_on_date)).toEqual([
      true,
      true,
    ]);
    expect(plan).not.toHaveProperty("moved_note");
    expect(await page(date(1))).not.toContain(MOVED);
    expect(await tool(date(1))).not.toContain(MOVED);
    // On its route since the day, it is back to what it usually does.
    expect(await page(date(4))).not.toContain(MOVED);
    expect(await page(date(4))).toMatch(SCHEDULE);

    planned("UA2220", 1);
    expect(await page(date(1), "SFO", "ORD")).not.toContain(MOVED);
  });

  test("an answer to an assistant whose one flight has its plane, where another nonstop hasn't", async () => {
    network(2);
    // UA2220 is the pair's usual nonstop; only UA2222 is on the day's schedule.
    addFlight(db, PLANE, "UA2222", "SFO", at(2, 20), { arrivalAirport: "ORD", lastUpdated: NOW });
    log("UA2222", "SFO-ORD", at(2, 20), 4);
    const said = await tool(date(2), "SFO", "ORD");
    expect(said).toContain("UA2222");
    expect(said).not.toContain("UA2220");
    expect(said).not.toContain(MOVED);
    // The page lists both, and says so.
    expect(await page(date(2), "SFO", "ORD")).toContain(NOTE("Dec 25"));
  });

  test("a plane down for the day is enough, should the log miss it", async () => {
    network(1);
    for (const fn of [...TRIP, "UA2220"]) upcoming(fn, 1);
    expect(await trips(date(1))).not.toHaveProperty("moved_note");
    expect(await page(date(1), "SFO", "ORD")).not.toContain(MOVED);
    expect((await trips(date(2))).moved_note).toBe(NOTE("Dec 24"));
  });

  test("every flight seen on its route since, though none is on a schedule", async () => {
    network(-1);
    unseenFrom(-1);
    expect((await trips(date(3))).moved_note).toBe(NOTE("Dec 22", "changed"));
    seen("UA2210", 8, "LAX", null);
    // At an airport of no route it is listed on, it stays in doubt.
    seen("UA2230", 9, "BOS", null);
    expect((await trips(date(3))).moved_note).toBe(NOTE("Dec 22", "changed"));
    seen("UA2230", 10, "SFO", "IAD");
    expect(await trips(date(3))).not.toHaveProperty("moved_note");
  });
});

test("United's log speaks for United alone", () => {
  network(0);
  expect(numbersMoved(reader(), date(3), NOW)).toBe(date(0));
  for (const code of ["AS", "HA"] as const)
    expect(numbersMoved(createReaderFactory(db)(code), date(3), NOW)).toBeNull();
});

test("the airline, its site and the day are the caller's", () => {
  expect(movedPlanNote(AIRLINES.UA, "2027-01-06", false, NOW)).toBe(NOTE("Jan 6, 2027"));
});
