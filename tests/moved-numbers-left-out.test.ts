/**
 * A flight whose number has left its route with United's monthly move of many
 * of them (tests/planner-moved-numbers.test.ts) is offered in no trip while
 * there is another, and stands last on its route's list. It counts as gone only
 * where the number is held on a route since that doesn't connect with this one.
 * A number we have no word of stays: a third to a half of those still fly.
 *
 * Seeded on a fresh database: no outside request is made.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { flightsCovered } from "../src/api/latest-flights";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { leftSinceListed } from "../src/scripts/starlink-predictor";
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

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
const MIDNIGHT = Date.parse("2027-01-04T00:00:00Z") / 1000;
const NOW = MIDNIGHT + 14 * HOUR;
const at = (n: number, hour: number) => MIDNIGHT + n * DAY + hour * HOUR;
/** The calendar date `n` days from today. */
const date = (n: number) => new Date(at(n, 0) * 1000).toISOString().slice(0, 10);

const PAIRS = ["DEN-BOI", "ORD-LGA", "IAH-MSY", "EWR-BOS", "SFO-GEG", "LGA-CLT", "MSY-MCO"];
/** Flight, pair, UTC hour it leaves, hours in the air: two ways from Los
 * Angeles to Washington, and two nonstops from San Francisco to Chicago. */
const FLIGHTS: Record<string, [pair: string, leaves: number, hours: number]> = {
  UA2210: ["LAX-SFO", 15, 1.2],
  UA2230: ["SFO-IAD", 18, 5],
  UA2260: ["LAX-DEN", 15, 2.3],
  UA2270: ["DEN-IAD", 19, 3.4],
  UA2220: ["SFO-ORD", 17.5, 4],
  UA2222: ["SFO-ORD", 21.5, 4],
};
const PLANE = "N111UA";

let db: Database;
const reader = () => createReaderFactory(db)("UA");
const left = (fn: string, day: string | null = date(3)) =>
  leftSinceListed(reader(), fn, FLIGHTS[fn][0], day, NOW);

function log(fn: string, pair: string, dep: number, hours: number, tail = PLANE) {
  const [from, to] = pair.split("-");
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
  ).run(fn, departureLocalDate(from, dep), from, to, tail, dep, dep + hours * HOUR, NOW, NOW);
}

/** Ten days of 330 numbers, a third of them on other routes from day `move`. */
function network(move: number | null) {
  db.transaction(() => {
    for (let d = -7; d <= 2; d++)
      for (let n = 0; n < 330; n++) {
        const moved = move !== null && d >= move && n % 3 === 0;
        log(`UA${3300 + n}`, PAIRS[(n + (moved ? 3 : 0)) % PAIRS.length], at(d, 19), 2, "N333UA");
      }
  })();
}

function seen(fn: string, n: number, from: string | null, to: string | null, hour = 12) {
  db.query(
    `INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen, origin, destination)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(fn, PLANE, at(n, hour), at(n, hour + 0.5), from, to);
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
    const [from, arrivalAirport] = pair.split("-");
    for (let d = -7; d <= -1; d++) log(fn, pair, at(d, leaves), hours);
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, ?, ?, ?, 20)`
    ).run(fn, from, arrivalAirport, hours * HOUR, NOW - 30 * DAY, NOW);
    // The planner connects the flights it holds a departure of: yesterday's here.
    addFlight(db, PLANE, fn, from, at(-1, leaves), { arrivalAirport, lastUpdated: NOW });
  }
});

type Trip = { legs: { flight_number: string }[] };
/** The trips of the API, as "UA2210 UA2230"; the page and the assistants'
 * answer must name the same flights. */
async function trips(day: string | null, from = "LAX", to = "IAD"): Promise<string[]> {
  const query = `origin=${from}&destination=${to}${day ? `&date=${day}` : ""}`;
  const plan = await jsonOf(createApp(db), `/api/plan-route?${query}`, UA);
  const found = plan.itineraries.map((t: Trip) => t.legs.map((l) => l.flight_number).join(" "));
  const page = readableText((await bodyOf(createApp(db), `/route-planner?${query}`, UA)).text);
  const { text } = await mcpTool(createApp(db), UA, "plan_starlink_itinerary", {
    origin: from,
    destination: to,
    ...(day ? { date: day } : {}),
  });
  if (from === "LAX")
    for (const fn of ["UA2210", "UA2230", "UA2260", "UA2270"]) {
      const offered = found.join(" ").includes(fn);
      expect(page.includes(fn), `${fn} on the page`).toBe(offered);
      expect(text.includes(fn), `${fn} to an assistant`).toBe(offered);
    }
  return found;
}
const VIA_SFO = "UA2210 UA2230";
const VIA_DEN = "UA2260 UA2270";

describe("a trip on a flight whose number has left the route", () => {
  test("isn't offered, two days before the move and after it, beside another way", async () => {
    network(2);
    log("UA2230", "ORD-PHX", at(2, 18), 4);
    for (const n of [3, 9]) expect(await trips(date(n))).toEqual([VIA_DEN]);
    expect((await trips(null)).sort()).toEqual([VIA_SFO, VIA_DEN]);
    // The day before the move all four are still down to fly.
    for (const fn of ["UA2210", "UA2230", "UA2260", "UA2270"]) {
      const [pair, leaves, hours] = FLIGHTS[fn];
      const [from, arrivalAirport] = pair.split("-");
      log(fn, pair, at(1, leaves), hours);
      addFlight(db, PLANE, fn, from, at(1, leaves), { arrivalAirport, lastUpdated: NOW });
    }
    expect((await trips(date(1))).sort()).toEqual([VIA_SFO, VIA_DEN]);
    expect(await trips(date(3))).toEqual([VIA_DEN]);
  });

  test("nor on a search with no date, once the move has come", async () => {
    network(0);
    seen("UA2230", 0, "ORD", "PHX");
    expect(await trips(null)).toEqual([VIA_DEN]);
    expect(await trips(date(3))).toEqual([VIA_DEN]);
  });

  test("is offered where it is all there is, under the line that says why to check", async () => {
    network(2);
    log("UA2230", "ORD-PHX", at(2, 18), 4);
    log("UA2270", "MSY-CLE", at(2, 18), 3);
    // Not one completed by a flight nobody can name: by way of Chicago, which
    // UA2300 reaches with Starlink and from which we know of no flight to Washington.
    log("UA2300", "LAX-ORD", at(-1, 15), 4);
    addFlight(db, PLANE, "UA2300", "LAX", at(-1, 15), { arrivalAirport: "ORD", lastUpdated: NOW });
    expect((await trips(date(3))).sort()).toEqual([VIA_SFO, VIA_DEN]);
    const plan = await jsonOf(
      createApp(db),
      `/api/plan-route?origin=LAX&destination=IAD&date=${date(3)}`,
      UA
    );
    expect(plan.moved_note).toContain("the routes of many flight numbers on Jan 6");
  });
});

describe("a flight stays", () => {
  const both = async () => expect((await trips(date(3))).sort()).toEqual([VIA_SFO, VIA_DEN]);

  test("with no word of its number since: about half of those still fly", async () => {
    network(2);
    expect(left("UA2230")).toBeNull();
    await both();
  });

  test("where the number is on a route that connects: they may be one through flight", async () => {
    network(2);
    log("UA2230", "IAD-BOS", at(2, 24), 1.5);
    log("UA2270", "BOI-DEN", at(2, 16), 2);
    expect(left("UA2230")).toBeNull();
    expect(left("UA2270")).toBeNull();
    await both();
  });

  test("where it is on this route too, or seen on it since", async () => {
    network(0);
    for (const fn of ["UA2230", "UA2270"]) seen(fn, 0, "ORD", "PHX");
    expect(left("UA2230")).toBe(date(0));
    log("UA2230", "SFO-IAD", at(1, 18), 5);
    expect(left("UA2230")).toBeNull();
    db.query("DELETE FROM flight_assignment_log WHERE tail_number = ? AND dep_date = ?").run(
      PLANE,
      date(1)
    );
    expect(left("UA2230")).toBe(date(0));
    seen("UA2230", 0, "SFO", null, 13);
    seen("UA2270", 0, null, "IAD", 13);
    expect(left("UA2230")).toBeNull();
    expect(left("UA2270")).toBeNull();
    await both();
  });

  test("with a plane down for it here that the log hasn't yet", async () => {
    network(2);
    for (const fn of ["UA2230", "UA2270"]) log(fn, "ORD-PHX", at(2, 18), 4);
    expect(left("UA2230")).toBe(date(2));
    addFlight(db, PLANE, "UA2230", "SFO", at(3, 18), { arrivalAirport: "IAD", lastUpdated: NOW });
    addFlight(db, PLANE, "UA2270", "DEN", at(3, 19), { arrivalAirport: "IAD", lastUpdated: NOW });
    expect(left("UA2230")).toBeNull();
    await both();
  });

  test("where one airport is all we know of its number since", async () => {
    network(0);
    seen("UA2230", 0, "ORD", null);
    expect(left("UA2230")).toBeNull();
    await both();
  });

  test("in a week with no move, wherever its number has been", async () => {
    network(null);
    log("UA2230", "ORD-PHX", at(2, 18), 4);
    expect(left("UA2230")).toBeNull();
    await both();
  });
});

describe("the route's list", () => {
  const board = (day: string | null) =>
    buildRouteFlightBoard(AIRLINES.UA, reader(), "SFO", "ORD", { date: day, nowSec: NOW });
  const listed = (day: string | null) =>
    board(day).flights.map((f) => `${f.flight_number} · ${f.departure_label}`);

  test("puts it last and says which day its number moves, before the day and after", async () => {
    network(2);
    log("UA2220", "PHX-DFW", at(2, 18), 2.5);
    expect(listed(date(3))).toEqual([
      "UA2222 · usually 1:30 PM",
      "UA2220 · on another route from Jan 6",
    ]);
    const [, gone] = board(date(3)).flights;
    expect(gone.on_another_route_since).toBe(date(2));
    expect(gone.not_seen_since).toBe(date(-1));
    expect(gone.summary).toEndWith(" On another route from Jan 6.");
    // Until then it flies, and an undated list is about now.
    for (const day of [null, date(1)]) {
      expect(listed(day)).toEqual(["UA2220 · usually 9:30 AM", "UA2222 · usually 1:30 PM"]);
      expect(board(day).flights[0]).not.toHaveProperty("on_another_route_since");
    }

    setSystemTime(new Date((NOW + 3 * DAY) * 1000));
    const later = buildRouteFlightBoard(AIRLINES.UA, reader(), "SFO", "ORD", {
      nowSec: NOW + 3 * DAY,
    });
    expect(later.flights.at(-1)?.departure_label).toBe("on another route since Jan 6");
  });

  test("as the assistants get it, has the numbers that have gone last, each with the reason", async () => {
    // The nonstop that stays is on a plane without Starlink, so the odds alone would put it last.
    addFleet(db, "N900UA", "negative", { aircraftType: "Airbus A319-131" });
    db.query(
      "UPDATE flight_assignment_log SET tail_number = 'N900UA', starlink = 0 WHERE flight_number = 'UA2222'"
    ).run();
    const told = async (args: Record<string, unknown> = {}) => {
      const { text } = await mcpTool(createApp(db), UA, "predict_route_starlink", {
        origin: "SFO",
        destination: "ORD",
        ...args,
      });
      return { text, rows: text.split("\n").filter((l) => /^ {2}UA\d/.test(l)) };
    };
    network(0);
    const before = await told();
    expect(before.rows.map((r) => r.slice(2, 8))).toEqual(["UA2220", "UA2222"]);
    expect(before.text).toContain("(ranked highest-first):");

    log("UA2220", "PHX-DFW", at(0, 13), 2.5);
    const after = await told();
    expect(after.rows.map((r) => r.slice(2, 8))).toEqual(["UA2222", "UA2220"]);
    expect(after.rows[0]).not.toContain("another route");
    expect(after.rows[1]).toEndWith("[on another route since Jan 4]");
    expect(after.text).toContain("those that have left the route last");
    expect((await told({ limit: 1 })).rows.map((r) => r.slice(2, 8))).toEqual(["UA2222"]);
    // With one airport alone, each is held against its own route.
    expect((await told({ destination: undefined })).text).toContain(after.rows[1]);

    log("UA2222", "PHX-DFW", at(0, 23), 2.5);
    const none = await told();
    for (const row of none.rows) expect(row).toContain("[on another route since Jan 4]");
  });

  test("which has no date, tells an assistant of a move its records already show", async () => {
    const told = async () =>
      (
        await mcpTool(createApp(db), UA, "predict_route_starlink", {
          origin: "SFO",
          destination: "ORD",
        })
      ).text;
    const SAID = "the routes of many flight numbers on Jan 6, so some flights here";
    network(2);
    expect(await told()).toContain(`United is changing ${SAID}`);
    // Both are down to fly it after the move too: there is nothing to check.
    for (const fn of ["UA2220", "UA2222"]) log(fn, "SFO-ORD", at(2, FLIGHTS[fn][1]), 4);
    expect(await told()).not.toContain(SAID);
  });

  test("a flight still down to fly before the day is marked for a date after it", () => {
    network(2);
    log("UA2220", "PHX-DFW", at(2, 18), 2.5);
    log("UA2220", "SFO-ORD", at(1, 17.5), 4);
    expect(listed(date(3)).at(-1)).toBe("UA2220 · on another route from Jan 6");
    expect(listed(date(1))[0]).toStartWith("UA2220 · usually");
  });

  test("the nonstop a plan is measured against is one that stays", async () => {
    network(2);
    log("UA2220", "PHX-DFW", at(2, 18), 2.5);
    const plan = (day: string) =>
      jsonOf(createApp(db), `/api/plan-route?origin=SFO&destination=ORD&date=${day}`, UA);
    expect((await plan(date(3))).baseline.flight_number).toBe("UA2222");

    // With none that stays, the plan still names one, and says to check it.
    log("UA2222", "PHX-DFW", at(2, 23), 2.5);
    const none = await plan(date(3));
    expect(none.baseline.flight_number).toMatch(/^UA222[02]$/);
    expect(none.moved_note).toContain("the routes of many flight numbers on Jan 6");
  });

  test("nor is a connection dropped for a nonstop whose number has left", async () => {
    network(2);
    // By way of Denver, both flights at the nonstops' own odds.
    for (const [fn, pair, leaves] of [
      ["UA2280", "SFO-DEN", 15],
      ["UA2290", "DEN-ORD", 18.5],
    ] as const) {
      const [from, arrivalAirport] = pair.split("-");
      for (let d = -7; d <= -1; d++) log(fn, pair, at(d, leaves), 2.4);
      addFlight(db, PLANE, fn, from, at(-1, leaves), { arrivalAirport, lastUpdated: NOW });
    }
    const plan = () =>
      jsonOf(createApp(db), `/api/plan-route?origin=SFO&destination=ORD&date=${date(3)}`, UA);
    expect((await plan()).itineraries.map((t: Trip) => t.legs.length)).toEqual([1]);
    for (const fn of ["UA2220", "UA2222"]) log(fn, "PHX-DFW", at(2, 18), 2.5);
    const left = await plan();
    expect(left.itineraries.map((t: Trip) => t.legs.map((l) => l.flight_number))).toEqual([
      ["UA2280", "UA2290"],
    ]);
    expect(left.message ?? "").not.toContain("is the better trip");
  });

  test("its page for a date says what a plan for it does, while a listed number may have moved", async () => {
    network(2);
    const page = async (day: string | null) =>
      readableText(
        (await bodyOf(createApp(db), `/route-planner/SFO/ORD${day ? `?date=${day}` : ""}`, UA)).text
      );
    const plan = await jsonOf(
      createApp(db),
      `/api/plan-route?origin=SFO&destination=ORD&date=${date(3)}`,
      UA
    );
    expect(plan.moved_note).toContain("the routes of many flight numbers on Jan 6");
    expect(await page(date(3))).toContain(plan.moved_note);
    for (const day of [null, date(1)])
      expect(await page(day)).not.toContain("the routes of many flight numbers");
    // Both are down to fly it after the move too: there is nothing to check.
    for (const fn of ["UA2220", "UA2222"]) log(fn, "SFO-ORD", at(2, FLIGHTS[fn][1]), 4);
    expect(await page(date(3))).not.toContain("the routes of many flight numbers");
  });

  test("the page says so where every nonstop's number has moved", async () => {
    network(2);
    for (const fn of ["UA2220", "UA2222"]) log(fn, "PHX-DFW", at(2, 18), 2.5);
    const text = readableText(
      (await bodyOf(createApp(db), `/route-planner/SFO/ORD?date=${date(3)}`, UA)).text
    );
    expect(text).toContain(
      "We don't expect these flight numbers on this route on Jan 7. Others may fly it."
    );
    expect(text).not.toContain("We haven't seen");
  });
});

describe("the flight's own page, beside the plans and the route's list", () => {
  const MOVED = "UA2220 looks like one of them. These odds may be for its old route.";
  const read = async (path: string) => {
    const html = (await bodyOf(createApp(db), `/check-flight/UA2220${path}`, UA)).text;
    return { title: html.match(/<title>(.*?)<\/title>/)?.[1] ?? "", text: readableText(html) };
  };
  const covers = () =>
    flightsCovered(reader(), "UA2220", reader().getFlightRoutePairs(["UA2220"]), NOW).map(
      (l) => `${l.origin}-${l.destination}`
    );

  test("doesn't count the route its number has left among those it flies", async () => {
    network(0);
    expect(covers()).toEqual(["SFO-ORD"]);
    log("UA2220", "PHX-DFW", at(0, 13), 2.5);
    expect(left("UA2220", null)).toBe(date(0));
    expect(covers()).toEqual(["PHX-DFW"]);
    expect((await read("")).text).not.toContain("UA2220 covers two flights");
    // A route that connects can be the other half of one flight.
    log("UA2220", "ORD-BOS", at(0, 12), 2);
    expect(covers()).toContain("SFO-ORD");
  });

  test("says it has moved where it is opened for that route, on any date", async () => {
    network(0);
    expect((await read("?origin=SFO&destination=ORD")).title).toContain("SFO → ORD");
    log("UA2220", "PHX-DFW", at(0, 13), 2.5);
    for (const path of ["", `/${date(5)}`]) {
      const page = await read(`${path}?origin=SFO&destination=ORD`);
      expect(page.text).toContain(MOVED);
      expect(page.title).not.toContain("SFO → ORD");
    }
    // On the new one it is where we hold it.
    expect((await read("?origin=PHX&destination=DFW")).text).not.toContain(MOVED);
  });

  test("leads with the new route where only a sighting shows it", async () => {
    network(0);
    seen("UA2220", 0, "PHX", "DFW");
    expect(covers()).toEqual([]);
    // The route cache follows the Starlink planes, and may not have it yet.
    for (const path of ["", "?origin=SFO&destination=ORD", "?origin=SFO"])
      expect((await read(path)).title).toBe("Does UA2220 Have Starlink Wi-Fi?");
    db.query("DELETE FROM flight_assignment_log WHERE flight_number = 'UA2220'").run();
    expect(left("UA2220", null)).toBe(date(0));
    expect(covers()).toEqual([]);
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES ('UA2220', 'PHX', 'DFW', 9000, ?, ?, 1)`
    ).run(NOW, NOW);
    expect((await read("")).title).toContain("PHX → DFW");
  });

  test("still names both before the day", async () => {
    network(2);
    log("UA2220", "PHX-DFW", at(2, 18), 2.5);
    expect(covers()).toEqual(["SFO-ORD"]);
    expect((await read("?origin=SFO&destination=ORD")).text).not.toContain(MOVED);
    expect((await read(`/${date(5)}?origin=SFO&destination=ORD`)).text).toContain(MOVED);
  });
});
