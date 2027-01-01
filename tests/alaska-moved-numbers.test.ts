/**
 * About monthly Alaska gives 15% to 46% of its flight numbers to other routes.
 * A number the log has on another route since stands last on the list of the
 * route it left, on Alaska's site and the hub alike, as United's do
 * (tests/moved-numbers-left-out.test.ts). Its odds stay as they were.
 *
 * Hawaiian flies AS800 to AS1299, which keep their routes on such a day. They
 * are followed like the rest, but don't count when the day is judged.
 *
 * Seeded on a fresh database: no outside request is made.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { buildHubRouteBoard } from "../src/api/hub-route-board";
import { type RouteFlightRow, buildRouteFlightBoard } from "../src/api/route-flights";
import { validateChartAgainstRoster } from "../src/database/airline-count";
import { departureLocalDate } from "../src/database/assignment-log";
import { replaceFleetProgress } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { metrics } from "../src/observability/metrics";
import { type LoggedRoute, readRenumbering } from "../src/outlook/renumbering";
import { leftSinceListed, numbersMoved } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf, makeFreshDb, mcpTool, readableText } from "./helpers";

const AS = SITES.alaska.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
const MIDNIGHT = Date.parse("2027-01-04T00:00:00Z") / 1000;
const NOW = MIDNIGHT + 14 * HOUR;
const at = (n: number, hour: number) => MIDNIGHT + n * DAY + hour * HOUR;
/** The calendar date `n` days from today. */
const date = (n: number) => new Date(at(n, 0) * 1000).toISOString().slice(0, 10);

const PAIRS = ["SEA-PDX", "SEA-GEG", "PDX-BOI", "SEA-MSO", "PDX-SMF", "ANC-FAI", "SEA-BZN"];
const E175 = "N333AS";
const B737 = "N111AS";
const MAX9 = "N444AS";
const A330 = "N222HA";

let db: Database;
const reader = (code: "AS" | "HA" | "UA" = "AS") => createReaderFactory(db)(code);

function log(
  fn: string,
  pair: string,
  dep: number,
  { hours = 2, tail = B737, airline = "AS" } = {}
) {
  const [from, to] = pair.split("-");
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    airline,
    fn,
    departureLocalDate(from, dep),
    from,
    to,
    tail,
    tail === B737 ? 0 : 1,
    dep,
    dep + hours * HOUR,
    NOW,
    NOW
  );
}

/** Ten days of 330 numbers, `share` of them on other routes from day `move`. */
function network(move: number | null, share = 1 / 3, airline = "AS") {
  db.transaction(() => {
    for (let d = -7; d <= 2; d++)
      for (let n = 0; n < 330; n++) {
        const moved = move !== null && d >= move && n < share * 330;
        log(`${airline}${2000 + n}`, PAIRS[(n + (moved ? 3 : 0)) % PAIRS.length], at(d, 19), {
          tail: E175,
          airline,
        });
      }
  })();
}

/** A flight's last week on its route, and the route cache's row for it. */
function fliesOn(fn: string, pair: string, leaves: number) {
  const [from, to] = pair.split("-");
  for (let d = -7; d <= -1; d++) log(fn, pair, at(d, leaves));
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 7200, ?, ?, 20)`
  ).run(fn, from, to, NOW - 30 * DAY, NOW);
}

afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
});
beforeEach(() => {
  setSystemTime(new Date(NOW * 1000));
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  for (const [tail, aircraft, airline, status] of [
    [E175, "Embraer E175LR", "AS", "confirmed"],
    [B737, "Boeing 737-990(ER)", "AS", "negative"],
    [MAX9, "Boeing 737-9", "AS", "confirmed"],
    [A330, "Airbus A330-243", "HA", "confirmed"],
  ] as const) {
    if (status === "confirmed") addPlane(db, tail, "Starlink", { aircraft, airline });
    addFleet(db, tail, status, { aircraftType: aircraft, airline });
  }
  // Two each way between Los Angeles and San Francisco.
  for (const [fn, pair, leaves] of [
    ["AS520", "LAX-SFO", 17.5],
    ["AS522", "LAX-SFO", 21.5],
    ["AS521", "SFO-LAX", 17],
    ["AS523", "SFO-LAX", 22],
  ] as const)
    fliesOn(fn, pair, leaves);
});

type Pair = [origin: string, destination: string];
const THERE: Pair = ["LAX", "SFO"];
const BACK: Pair = ["SFO", "LAX"];
const own = ([from, to]: Pair, day: string | null, nowSec = NOW): RouteFlightRow[] =>
  buildRouteFlightBoard(AIRLINES.AS, reader(), from, to, { date: day, nowSec }).flights;
const hub = ([from, to]: Pair, day: string | null, nowSec = NOW): RouteFlightRow[] =>
  buildHubRouteBoard(createReaderFactory(db), from, to, { date: day, nowSec }).rows.map(
    (r) => r.row
  );
const listed = (rows: RouteFlightRow[]) =>
  rows.map((f) => `${f.flight_number} · ${f.departure_label}`);

describe("a flight whose number moves with Alaska's timetable", () => {
  test("stands last, with the day, on the lists of both directions and both sites", () => {
    network(2);
    log("AS520", "SEA-DEN", at(2, 18));
    log("AS521", "DEN-SEA", at(2, 23));
    for (const list of [own, hub]) {
      expect(listed(list(THERE, date(3)))).toEqual([
        "AS522 · usually 1:30 PM",
        "AS520 · on another route from Jan 6",
      ]);
      expect(listed(list(BACK, date(3)))).toEqual([
        "AS523 · usually 2:00 PM",
        "AS521 · on another route from Jan 6",
      ]);
      // Until the day it flies, and an undated list is about now.
      for (const day of [null, date(1)]) {
        expect(list(THERE, day).map((f) => f.flight_number)).toEqual(["AS520", "AS522"]);
        for (const row of list(THERE, day))
          expect(row).not.toHaveProperty("on_another_route_since");
      }
    }

    const after = NOW + 3 * DAY;
    setSystemTime(new Date(after * 1000));
    for (const list of [own, hub])
      expect(listed(list(THERE, null, after)).at(-1)).toBe("AS520 · on another route since Jan 6");
  });

  test("keeps its odds: only where it stands and what is said of it change", () => {
    network(2);
    // Alaska's own chart prices the 737s: a line for each plane of the list.
    const chart = (segment: string, type_code: string, starlink_complete: number) => ({
      segment,
      type_code,
      total: 1,
      starlink_complete,
      in_mod: null,
      verification_needed: null,
      sheet_updated: date(-3),
    });
    const lines = [
      chart("express", "E175", 1),
      chart("mainline_nb", "739", 0),
      chart("mainline_nb", "39M", 1),
      chart("partner", "332", 1),
    ];
    replaceFleetProgress(db, "AS", lines, { wholeAirline: true });
    expect(validateChartAgainstRoster(db, "AS")).toBeNull();
    // A Starlink plane flew one of AS520's departures this week, and two of AS522's.
    for (const [fn, n] of [
      ["AS520", -2],
      ["AS522", -3],
      ["AS522", -4],
    ] as const)
      db.query(
        "UPDATE flight_assignment_log SET tail_number = ?, starlink = 1 WHERE flight_number = ? AND dep_date = ?"
      ).run(MAX9, fn, date(n));
    const oddsOf = (rows: RouteFlightRow[]) =>
      rows.map((r) => [r.flight_number, r.probability, r.confidence, r.aircraft_model]).sort();
    for (const list of [own, hub]) {
      const before = list(THERE, date(3));
      for (const row of before) expect(row.probability).toBeNumber();
      log("AS520", "SEA-DEN", at(2, 18));
      const moved = list(THERE, date(3));
      expect(moved.at(-1)?.on_another_route_since).toBe(date(2));
      expect(oddsOf(moved)).toEqual(oddsOf(before));
      db.query("DELETE FROM flight_assignment_log WHERE arrival_airport = 'DEN'").run();
    }
  });

  test("the page says so where every nonstop's number has moved", async () => {
    network(2);
    for (const fn of ["AS520", "AS522"]) log(fn, "SEA-DEN", at(2, 18));
    const path = `/route-planner/LAX/SFO?date=${date(3)}`;
    const text = readableText((await bodyOf(createApp(db), path, AS)).text);
    expect(text).toContain(
      "We don't expect these flight numbers on this route on Jan 7. Others may fly it."
    );
  });

  test("stays with no word of its number since", () => {
    network(2);
    for (const row of own(THERE, date(3))) expect(row).not.toHaveProperty("on_another_route_since");
  });

  test("stays in a week without a move, wherever its number has been", () => {
    network(null);
    log("AS520", "SEA-DEN", at(2, 18));
    for (const row of own(THERE, date(3))) expect(row).not.toHaveProperty("on_another_route_since");
  });

  test("one of many stops stays while only its first legs are in the log", () => {
    network(1);
    const legs = ["SEA-KTN", "KTN-WRG", "WRG-PSG", "PSG-JNU", "JNU-ANC"];
    for (const [i, pair] of legs.entries()) fliesOn("AS65", pair, 15 + i * 1.5);
    log("AS65", legs[0], at(1, 15));
    log("AS520", "SEA-DEN", at(1, 18));
    const marked = (pair: Pair, nowSec = NOW) =>
      own(pair, date(3), nowSec).some((r) => r.on_another_route_since === date(1));
    expect(marked(["PSG", "JNU"])).toBe(false);
    expect(marked(THERE)).toBe(true);

    // Once the day is over, its other legs would have been seen.
    const after = NOW + 2 * DAY;
    setSystemTime(new Date(after * 1000));
    expect(marked(["PSG", "JNU"], after)).toBe(true);
  });

  test("no answer says the odds may be for an old route: Alaska's go by the plane type", async () => {
    network(0);
    log("AS520", "SEA-DEN", at(0, 18));
    const app = createApp(db);
    const answers = [
      (await bodyOf(app, "/check-flight/AS520", AS)).text,
      (await bodyOf(app, `/check-flight/AS520/${date(3)}`, AS)).text,
      (await bodyOf(app, `/route-planner/LAX/SFO?date=${date(3)}`, AS)).text,
      (await mcpTool(app, AS, "check_flight", { flight_number: "AS520", date: date(3) })).text,
    ];
    for (const text of answers) {
      expect(text).toContain("AS520");
      expect(readableText(text)).not.toMatch(/many (of its )?flight numbers|its old route/);
    }
  });
});

describe("the numbers Hawaiian flies for Alaska", () => {
  /** `n` of them, on one route all week. */
  const hawaiian = (n: number) =>
    db.transaction(() => {
      for (let d = -7; d <= 2; d++)
        for (let i = 0; i < n; i++)
          log(`AS${1000 + i}`, "HNL-OGG", at(d, 20), { tail: A330, airline: "HA" });
    })();

  test("don't hide a move of a fifth of Alaska's", () => {
    network(2, 0.2);
    hawaiian(110);
    // Counted with the rest, they bring the share that stayed to 85%.
    const all = db
      .query<LoggedRoute, []>(
        "SELECT flight_number, departure_airport, arrival_airport, dep_date FROM flight_assignment_log"
      )
      .all();
    expect(readRenumbering(all).day).toBeNull();
    expect(numbersMoved(reader(), date(3), NOW)).toBe(date(2));

    // Nor once the day has left the log's week and is read from the flights before it.
    log("AS520", "SEA-DEN", at(2, 18));
    db.exec(`INSERT INTO flown_assignments (airline, flight_number, dep_date, departure_airport,
        arrival_airport, tail_number, starlink, departure_time, arrival_time, first_seen, last_seen)
      SELECT airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen FROM flight_assignment_log;
      DELETE FROM flight_assignment_log`);
    const later = NOW + 10 * DAY;
    setSystemTime(new Date(later * 1000));
    expect(numbersMoved(reader(), date(10), later)).toBeNull();
    expect(leftSinceListed(reader(), "AS520", "LAX-SFO", null, later)).toBe(date(2));
  });

  test("are marked like the rest when one is on another route since", () => {
    network(2);
    fliesOn("AS840", "LAX-HNL", 18);
    fliesOn("AS842", "LAX-HNL", 20);
    log("AS840", "SEA-OGG", at(2, 20), { tail: A330, airline: "HA" });
    expect(own(["LAX", "HNL"], date(3)).map((r) => r.on_another_route_since ?? null)).toEqual([
      null,
      date(2),
    ]);
  });

  test("Hawaiian's own log is read for no move", () => {
    network(2, 1 / 3, "HA");
    const legs = db
      .query<LoggedRoute, []>(
        "SELECT flight_number, departure_airport, arrival_airport, dep_date FROM flight_assignment_log WHERE airline = 'HA'"
      )
      .all();
    expect(readRenumbering(legs).day).toBe(date(2));
    expect(numbersMoved(reader("HA"), date(3), NOW)).toBeNull();
    expect(leftSinceListed(reader("HA"), "HA2000", PAIRS[0], date(3), NOW)).toBeNull();
  });
});

test("what was read is measured under Alaska's own name", () => {
  network(2);
  const sent = spyOn(metrics, "gauge");
  try {
    numbersMoved(reader(), date(3), NOW);
    const tags = sent.mock.calls
      .filter(([name]) => String(name).includes("renumbering."))
      .map(([, , t]) => t);
    expect(tags.length).toBe(3);
    for (const t of tags) expect(t).toEqual({ airline: "alaska" });
  } finally {
    sent.mockRestore();
  }
});
