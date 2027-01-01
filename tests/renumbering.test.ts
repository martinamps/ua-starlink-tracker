/**
 * About once a month United gives a quarter to half of its flight numbers to
 * other routes. The assignment log shows the day; from two days before it, a
 * number that hasn't flown since has its odds leaned to the average on every
 * surface alike, and its dated page says why.
 *
 * The other half of the rule is where nothing may change: a normal week, a
 * date before the day, a number that kept its route, a log too thin to judge,
 * another airline.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { metrics } from "../src/observability/metrics";
import {
  type LoggedRoute,
  NEW_ROUTE_DAYS,
  lastMove,
  leanWeight,
  newRouteNote,
  readRenumbering,
  renumberedNote,
  stillUnsettled,
} from "../src/outlook/renumbering";
import {
  legOddsOnDate,
  planRoute,
  predictLeg,
  predictLegOrFlight,
  renumberedSince,
} from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { flightDateWindow } from "../src/utils/airport-tz";
import { addFleet, addPlane, jsonOf, makeFreshDb, mcpTool, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
const MIDNIGHT = Date.parse("2026-12-23T00:00:00Z") / 1000;
const NOW = MIDNIGHT + 14 * HOUR;
/** The calendar date `n` days from today. */
const date = (n: number) => new Date((MIDNIGHT + n * DAY) * 1000).toISOString().slice(0, 10);

const NETWORK = 330;
const PAIRS = ["DEN-SFO", "ORD-LGA", "IAH-MSY", "EWR-BOS", "IAD-CLT", "LAX-PHX", "SFO-SEA"];
const routeOf = (n: number, moved: boolean) => PAIRS[(n + (moved ? 3 : 0)) % PAIRS.length];

describe("the day, read from the log", () => {
  /** `size` numbers a day from day `from` to `to`; from `move` on, `share` of them on other routes. */
  const week = (opts: { from?: number; to?: number; move?: number; share?: number } = {}) => {
    const { from = -7, to = 2, move, share = 0.4 } = opts;
    const legs: LoggedRoute[] = [];
    for (let d = from; d <= to; d++)
      for (let n = 0; n < NETWORK; n++) {
        const pair = routeOf(n, move !== undefined && d >= move && n < share * NETWORK);
        const [departure_airport, arrival_airport] = pair.split("-");
        legs.push({
          flight_number: `UA${3300 + n}`,
          departure_airport,
          arrival_airport,
          dep_date: date(d),
        });
      }
    return legs;
  };
  const without = (legs: LoggedRoute[], day: number, keepOneIn: number) =>
    legs.filter((l, i) => l.dep_date !== date(day) || i % keepOneIn === 0);

  test("none in a normal week, whose days all count as read", () => {
    expect(readRenumbering(week())).toEqual({ day: null, kept: 1, judged: 7 });
  });

  test("the first day of it, still to come, today or gone, and no later day", () => {
    for (const move of [2, 1, 0, -1, -4]) {
      const read = readRenumbering(week({ move }));
      expect(read.day).toBe(date(move));
      expect(read.kept).toBeCloseTo(0.6, 2);
    }
  });

  test("a tenth of the numbers moving is an ordinary change", () => {
    const read = readRenumbering(week({ move: 1, share: 0.1 }));
    expect(read.day).toBeNull();
    expect(read.kept).toBeCloseTo(0.9, 2);
  });

  test("a move of a fifth of the numbers holds from build to build", () => {
    // 25 June 2026 read 78 to 80.2%, by the hour.
    for (const [moved, day] of [
      [0.198, date(0)],
      [0.21, date(0)],
      [0.15, null],
    ] as const) {
      const legs = [-3, -2, -1, 0].flatMap((d) =>
        Array.from({ length: 1000 }, (_, n) => {
          const [from, to] = routeOf(n, d === 0 && n < moved * 1000).split("-");
          return {
            flight_number: `UA${n + 1}`,
            departure_airport: from,
            arrival_airport: to,
            dep_date: date(d),
          };
        })
      );
      expect(readRenumbering(legs).day).toBe(day);
    }
  });

  test("a number that adds a route still counts for the one it kept", () => {
    const legs = week();
    const more = week({ from: 1, to: 1, move: 1, share: 0.2 }).filter((_, n) => n < NETWORK * 0.2);
    expect(readRenumbering([...legs, ...more]).day).toBeNull();
  });

  test("a day is judged only against three full days right before it", () => {
    // The log's own first three days, whatever they hold.
    expect(readRenumbering(week({ move: -5 })).day).toBeNull();
    expect(readRenumbering(week({ move: -4 })).day).toBe(date(-4));
    expect(readRenumbering(week({ from: 0 }))).toEqual({ day: null, kept: null, judged: 0 });
    // Any of them missing or half read, as after a stop.
    for (const gap of [-1, 0, 1]) {
      expect(readRenumbering(without(week({ move: 2 }), gap, 2)).day).toBeNull();
      expect(readRenumbering(without(week({ move: 2 }), gap, 9999)).day).toBeNull();
    }
  });

  test("a quiet holiday is judged, against its fuller days before", () => {
    const read = readRenumbering(without(week(), 0, 1).filter((l) => l.dep_date !== date(2)));
    expect(read.judged).toBe(6);
    const few = week().filter((l, i) => l.dep_date !== date(2) || i % 11 !== 0);
    expect(readRenumbering(few)).toEqual({ day: null, kept: 1, judged: 7 });
  });

  test("in a longer record, the newest move of the last four weeks", () => {
    const read = (move?: number) => lastMove(week({ from: -NEW_ROUTE_DAYS - 7, move }), NOW);
    expect(read()).toBeNull();
    for (const move of [0, -5, -NEW_ROUTE_DAYS]) expect(read(move)).toBe(date(move));
    for (const move of [1, -NEW_ROUTE_DAYS - 1]) expect(read(move)).toBeNull();
    // A second one takes over on its day, not when the log first shows it.
    const again = week({ from: 1, move: 1, share: 0.4 }).map((l) => ({
      ...l,
      arrival_airport: l.departure_airport === "DEN" ? "SFO" : "DEN",
    }));
    const both = [...week({ from: -21, to: 0, move: -12 }), ...again];
    expect(lastMove(both, NOW)).toBe(date(-12));
    expect(lastMove(both, NOW + DAY)).toBe(date(1));
  });

  test("a move that goes on the next day is one, from its first day", () => {
    // A fifth of the numbers move a day after the others, as on 12 August 2026.
    const legs = Array.from({ length: 24 }, (_, i) => i - 21).flatMap((d) =>
      Array.from({ length: 1000 }, (_, n) => {
        const moved = (n < 400 && d >= -6) || (n >= 400 && n < 600 && d >= -5);
        const [departure_airport, arrival_airport] = routeOf(n, moved).split("-");
        return {
          flight_number: `UA${n + 1}`,
          departure_airport,
          arrival_airport,
          dep_date: date(d),
        };
      })
    );
    expect(lastMove(legs, NOW)).toBe(date(-6));
    // Gone from reach, its second day doesn't stand for it.
    expect(lastMove(legs, NOW + (NEW_ROUTE_DAYS - 6 + 1) * DAY)).toBeNull();
  });

  test("too few flights say nothing", () => {
    expect(readRenumbering(week({ move: 1 }).filter((_, i) => i % 2 === 0))).toEqual({
      day: null,
      kept: null,
      judged: 0,
    });
  });
});

describe("the weight and the sentence", () => {
  test("on its new route, it counts the flights the odds rest on", () => {
    const leg = { origin: "DEN", destination: "MOT" };
    const said = (flights: number, planned: number, on: typeof leg | null, more = false) =>
      newRouteNote(
        "2027-01-06",
        flights,
        planned,
        on ? [on] : [],
        "UA5382",
        "United",
        NOW + 14 * DAY,
        more
      );
    const move =
      "United moved many flight numbers to other routes on Jan 6, and UA5382 looks like one of them.";
    expect(said(1, 0, leg)).toBe(
      `${move} These odds rest on the one flight from DEN to MOT we know of since then.`
    );
    expect(said(3, 2, null)).toBe(
      `${move} These odds rest on the 3 flights we know of since then, 2 of them still to come.`
    );
    expect(said(1, 1, null)).toEndWith(
      "rest on the one flight we know of since then, still to come."
    );
    expect(said(3, 2, leg, true)).toEndWith(
      "rest on the flights from DEN to MOT we know of since then."
    );
    expect(said(1, 1, null, true)).toEndWith(
      "rest on the flights we know of since then, still to come."
    );
  });

  test("a new route in the log leans the odds mostly up, no word of the number only down", () => {
    const weights = (["planned", "unknown", "seen"] as const).map((since) => [
      leanWeight(since, true),
      leanWeight(since, false),
    ]);
    expect(weights).toEqual([
      [0.8, 0.2],
      [0, 0.7],
      [0, 0.7],
    ]);
  });

  test("it ends five days after the day, whatever the log still holds", () => {
    expect(stillUnsettled(date(0), NOW + 4 * DAY)).toBe(true);
    expect(stillUnsettled(date(0), NOW + 5 * DAY)).toBe(false);
  });

  test("it says is moving until the day has come, and claims only what we hold", () => {
    const note = (since: "planned" | "seen" | "unknown", begun: boolean) =>
      renumberedNote({ day: "2027-01-06", since }, "UA4634", "United", begun, NOW + 14 * DAY);
    expect(note("unknown", false)).toBe(
      "United is moving many flight numbers to other routes on Jan 6, and we don't know yet whether UA4634 is one of them. These odds may be for its old route."
    );
    for (const since of ["planned", "seen"] as const)
      expect(note(since, true)).toBe(
        "United moved many flight numbers to other routes on Jan 6, and UA4634 looks like one of them. These odds may be for its old route."
      );
  });
});

let db: Database;

function log(fn: string, pair: string, offset: number, tail: string, airline = "UA") {
  const [from, to] = pair.split("-");
  const dep = MIDNIGHT + offset * DAY + 19 * HOUR;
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
    tail === "N900UA" ? 0 : 1,
    dep,
    dep + 2 * HOUR,
    NOW - DAY,
    NOW - HOUR
  );
}

/** A sighting in the air, `daysAgo` before now or, below 0, after. */
function sight(
  fn: string,
  tail: string,
  daysAgo: number,
  at: [string | null, string | null] = [null, null]
) {
  const t = NOW - daysAgo * DAY;
  db.query(
    `INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen, origin, destination)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(fn, tail, t, t + 2 * HOUR, ...at);
}

/** The network's log a week back and two days on, a third of it on other routes from `move`. */
function network(move: number | null, airline = "UA", days: [number, number] = [-7, 2]) {
  db.transaction(() => {
    for (let d = days[0]; d <= days[1]; d++)
      for (let n = 0; n < NETWORK; n++)
        log(
          `${airline}${3300 + n}`,
          routeOf(n, move !== null && d >= move && n % 3 === 0),
          d,
          "N333UA",
          airline
        );
  })();
}

const MAIN = "UA1003";
const EXPRESS = "UA4003";
/** An Express number the tests put on planes without Starlink. */
const LOW = "UA4005";
const OLD = "SLC-SEA";
const NEW = "SFO-SEA";
/** A quarter of the week's mainline sightings are on Starlink planes, and half of Express's. */
const AVERAGE = { [MAIN]: 0.25, [EXPRESS]: 0.5, [LOW]: 0.5 };

/** Two days before it by default: a move the log shows for the day after tomorrow. */
function seed(move: number | null, days?: [number, number]) {
  network(move, "UA", days);
  for (let d = -10; d <= -1; d++) {
    log(MAIN, OLD, d, d % 3 === 0 ? "N900UA" : "N111UA");
    log(EXPRESS, OLD, d, d % 5 === 0 ? "N901UA" : "N333UA");
    log(LOW, OLD, d, d % 5 === 0 ? "N333UA" : "N901UA");
  }
}

const reader = () => createReaderFactory(db)("UA");
const since = (fn: string, day: string, now = NOW) =>
  renumberedSince(reader(), fn, day, now)?.since ?? null;
/** The leg's odds two or more days ahead, as the boards and the planner price them. */
const odds = (fn: string, daysOut: number, now = NOW) => {
  const [from, to] = OLD.split("-");
  const leg = predictLeg(reader(), fn, from, to, now);
  return legOddsOnDate(reader(), leg, fn, from, to, daysOut, now).probability;
};
const usual = (fn: string) => predictLeg(reader(), fn, "SLC", "SEA", NOW).probability;
const leaned = (fn: string, weight: number, from = usual(fn)) =>
  from + weight * (AVERAGE[fn] - from);

afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
});
beforeEach(() => {
  setSystemTime(new Date(NOW * 1000));
  // No test here may look a flight up outside.
  setAssignmentFetcher(async () => {
    throw new Error("unexpected live lookup");
  });
  db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
    new Date((NOW - HOUR) * 1000).toISOString()
  );
  addPlane(db, "N111UA", "Starlink", { aircraft: "Boeing 737-900" });
  addFleet(db, "N111UA", "confirmed", { aircraftType: "Boeing 737-900" });
  addPlane(db, "N333UA", "Starlink", { aircraft: "Embraer E175LR" });
  addFleet(db, "N333UA", "confirmed", { aircraftType: "Embraer E175LR" });
  for (const [tail, aircraftType] of [
    ["N900UA", "Airbus A319-131"],
    ["N901UA", "Embraer E175LR"],
  ])
    addFleet(db, tail, "negative", { aircraftType, verifiedWifi: "None", verifiedAt: NOW - DAY });
  db.transaction(() => {
    for (let n = 0; n < 60; n++)
      for (let d = 1; d <= 6; d++) {
        sight(`UA${2001 + n}`, n % 4 === 0 ? "N111UA" : "N900UA", d);
        sight(`UA${5001 + n}`, n % 2 === 0 ? "N333UA" : "N901UA", d);
      }
  })();
});

describe("a number's odds around the day", () => {
  test("a normal week changes nothing", () => {
    seed(null);
    for (const fn of [MAIN, EXPRESS]) {
      expect(since(fn, date(3))).toBeNull();
      expect(odds(fn, 3)).toBe(usual(fn));
    }
  });

  test("two days before it: a date before the day keeps its odds, the day and later lean", () => {
    const AHEAD = [2, 3, 7, 20];
    seed(null);
    const quiet = AHEAD.map((n) => ({ main: odds(MAIN, n), express: odds(EXPRESS, n) }));
    db.query("DELETE FROM flight_assignment_log").run();
    seed(2);
    expect(since(MAIN, date(1))).toBeNull();
    expect(odds(MAIN, 1)).toBe(usual(MAIN));
    for (const [i, n] of AHEAD.entries()) {
      expect(since(MAIN, date(n))).toBe("unknown");
      expect(odds(MAIN, n)).toBeCloseTo(leaned(MAIN, 0.7, quiet[i].main), 9);
      expect(odds(EXPRESS, n)).toBeCloseTo(leaned(EXPRESS, 0.7, quiet[i].express), 9);
    }
  });

  test("a move tomorrow leaves tomorrow's own odds as they are", () => {
    seed(1);
    expect(since(MAIN, date(1))).toBe("unknown");
    expect(odds(MAIN, 1)).toBe(usual(MAIN));
    expect(odds(MAIN, 2)).toBeCloseTo(leaned(MAIN, 0.7), 9);
  });

  test("down for a new route: low odds go up to the average, high ones a little down", () => {
    for (const move of [2, 0]) {
      db.query("DELETE FROM flight_assignment_log").run();
      seed(move);
      db.query(
        "UPDATE flight_assignment_log SET tail_number = 'N901UA' WHERE flight_number = ?"
      ).run(LOW);
      for (const fn of [EXPRESS, LOW]) log(fn, NEW, 2, "N333UA");
      expect(since(EXPRESS, date(3))).toBe("planned");
      expect(odds(EXPRESS, 3)).toBeCloseTo(leaned(EXPRESS, 0.2), 9);
      expect(usual(LOW)).toBeLessThan(AVERAGE[LOW]);
      expect(odds(LOW, 3)).toBeCloseTo(leaned(LOW, 0.8), 9);
    }
  });

  test("a new route on a plane without Starlink never leans the odds up", () => {
    seed(2);
    db.query("UPDATE flight_assignment_log SET tail_number = 'N901UA' WHERE flight_number = ?").run(
      LOW
    );
    for (const fn of [EXPRESS, LOW]) log(fn, NEW, 2, "N901UA");
    for (const fn of [EXPRESS, LOW]) expect(since(fn, date(3))).toBe("seen");
    expect(odds(LOW, 3)).toBe(usual(LOW));
    expect(odds(EXPRESS, 3)).toBeCloseTo(leaned(EXPRESS, 0.7), 9);
    // Another plane down for it, with Starlink, speaks for it again.
    log(LOW, NEW, 2, "N333UA");
    expect(since(LOW, date(4))).toBe("planned");
  });

  test("low odds of a number we hold nothing of stay as they are", () => {
    seed(2);
    db.query("UPDATE flight_assignment_log SET tail_number = 'N901UA' WHERE flight_number = ?").run(
      LOW
    );
    expect(since(LOW, date(3))).toBe("unknown");
    expect(odds(LOW, 3)).toBe(usual(LOW));
  });

  test("down to fly its own route again, it keeps its odds", () => {
    seed(2);
    log(MAIN, OLD, 2, "N111UA");
    expect(since(MAIN, date(3))).toBeNull();
    expect(odds(MAIN, 3)).toBe(usual(MAIN));
  });

  test("on the day and after it, one we hold nothing of still leans down", () => {
    for (const move of [0, -2]) {
      db.query("DELETE FROM flight_assignment_log").run();
      seed(move);
      db.query("DELETE FROM flight_assignment_log WHERE flight_number = ? AND dep_date >= ?").run(
        MAIN,
        date(move)
      );
      expect(since(MAIN, date(3))).toBe("unknown");
      expect(odds(MAIN, 3)).toBeCloseTo(leaned(MAIN, 0.7), 9);
    }
  });

  test("one logged leaving since the day is settled, on whichever route", () => {
    for (const pair of [OLD, NEW]) {
      db.query("DELETE FROM flight_assignment_log").run();
      seed(-2);
      db.query("DELETE FROM flight_assignment_log WHERE flight_number = ? AND dep_date >= ?").run(
        EXPRESS,
        date(-2)
      );
      log(EXPRESS, pair, -1, "N333UA");
      expect(since(EXPRESS, date(3))).toBeNull();
    }
  });

  test("a sighting since the day settles it at an airport of its route, and moves it at others", () => {
    seed(0);
    setSystemTime(new Date((NOW + DAY) * 1000));
    sight(MAIN, "N900UA", -0.5, ["SLC", null]);
    sight(EXPRESS, "N901UA", -0.5, ["GRB", "ORD"]);
    expect(since(MAIN, date(3), NOW + DAY)).toBeNull();
    expect(since(EXPRESS, date(3), NOW + DAY)).toBe("seen");
    expect(odds(EXPRESS, 2, NOW + DAY)).toBeLessThan(
      predictLeg(reader(), EXPRESS, "SLC", "SEA", NOW + DAY).probability
    );
  });

  test("a sighting that names no airport, or from before the day, settles nothing", () => {
    seed(1);
    sight(MAIN, "N900UA", 0.1, ["SLC", "SEA"]);
    expect(since(MAIN, date(3))).toBe("unknown");
  });

  test("a weekly number that skipped the log's week is known by its older sightings", () => {
    seed(2);
    for (const fn of ["UA1777", "UA1778"]) sight(fn, "N111UA", 20, ["DEN", "SFO"]);
    log("UA1777", "DEN-SFO", 2, "N111UA");
    log("UA1778", "LAX-PHX", 2, "N111UA");
    expect(since("UA1777", date(3))).toBeNull();
    expect(since("UA1778", date(3))).toBe("planned");
  });

  test("it ends: five days after the day, and with the day at the log's edge", () => {
    seed(-4);
    db.query("DELETE FROM flight_assignment_log WHERE flight_number = ? AND dep_date >= ?").run(
      MAIN,
      date(-4)
    );
    expect(since(MAIN, date(3))).toBe("unknown");
    db.query("DELETE FROM flight_assignment_log").run();
    seed(-5);
    expect(since("UA1999", date(3))).toBeNull();
    db.query("DELETE FROM flight_assignment_log").run();
    seed(-7);
    expect(since("UA1999", date(3))).toBeNull();
  });

  test("a log a day old, or with a day missing, finds no move", () => {
    seed(1, [0, 2]);
    expect(since(MAIN, date(3))).toBeNull();
    db.query("DELETE FROM flight_assignment_log").run();
    seed(2);
    db.query("DELETE FROM flight_assignment_log WHERE dep_date = ?").run(date(0));
    expect(since(MAIN, date(3))).toBeNull();
    expect(odds(MAIN, 3)).toBe(usual(MAIN));
  });

  test("too few sightings to say an average: the odds stay", () => {
    seed(2);
    db.query("DELETE FROM adsb_flight_draws").run();
    expect(since(MAIN, date(3))).toBe("unknown");
    expect(odds(MAIN, 3)).toBe(usual(MAIN));
  });

  test("another airline's log is never read for one", () => {
    network(2, "HA");
    const hawaiian = createReaderFactory(db)("HA");
    expect(renumberedSince(hawaiian, "HA3300", date(3), NOW)).toBeNull();
    const pred = predictLegOrFlight(hawaiian, "HA3300", null, null, NOW);
    expect(legOddsOnDate(hawaiian, pred, "HA3300", "DEN", "SFO", 3, NOW)).toBe(pred);
  });
});

describe("what a reader sees", () => {
  beforeEach(() => {
    // A live lookup that lists nothing yet.
    setAssignmentFetcher(async () => []);
  });
  const pct = (p: number) => `${Math.round(p * 100)}%`;
  const html = async (path: string, host = UA) =>
    (await (await createApp(db).dispatch(req(path, host))).text()) as string;
  const NOTE = `${MAIN} is one of them. These odds may be for its old route.`;

  test("one number for one flight: its page, the APIs, the board, the planner and the tool", async () => {
    seed(2);
    const day = date(3);
    const want = leaned(MAIN, 0.7);
    expect(pct(want)).not.toBe(pct(usual(MAIN)));
    const app = createApp(db);
    for (const leg of ["", "&origin=SLC&destination=SEA"]) {
      expect(readableText(await html(`/check-flight/${MAIN}/${day}?${leg.slice(1)}`))).toContain(
        `About ${pct(want)} chance`
      );
      const said = await jsonOf(
        app,
        `/api/check-flight?flight_number=${MAIN}&date=${day}${leg}`,
        UA
      );
      expect(said.prediction.probability).toBeCloseTo(want, 3);
      expect(said.hasStarlink).toBeNull();
      expect(said.confidence).toBe("predicted");
      const any = await jsonOf(
        app,
        `/api/check-any-flight?flight_number=${MAIN}&date=${day}${leg}`,
        HUB
      );
      expect(any.probability).toBeCloseTo(want, 3);
      expect(any.hasStarlink).toBeNull();
    }
    const board = buildRouteFlightBoard(AIRLINES.UA, reader(), "SLC", "SEA", {
      date: day,
      nowSec: NOW,
    });
    const onBoard = (fn: string) => board.flights.find((f) => f.flight_number === fn)?.probability;
    expect(onBoard(MAIN)).toBeCloseTo(want, 3);
    // The planner weighs a route by its best nonstop, the Express flight here.
    const plan = planRoute(reader(), "SLC", "SEA", { targetDateUnix: flightDateWindow(day)!.mid });
    expect(plan.baseline?.flight_number).toBe(EXPRESS);
    expect(plan.baseline?.probability).toBeCloseTo(leaned(EXPRESS, 0.7), 9);
    // "projected" would say that installs were counted, and no Express figure counts any.
    expect(plan.baseline?.on_date).toBeUndefined();
    expect(onBoard(EXPRESS)).toBeCloseTo(leaned(EXPRESS, 0.7), 3);
    const tool = await mcpTool(app, UA, "predict_flight_starlink", {
      flight_number: MAIN,
      date: day,
    });
    expect(tool.text).toContain(`${pct(want)} Starlink probability`);
  });

  test("a look-up that finds a plane without Starlink on the new route raises no later day", async () => {
    seed(1);
    db.query("UPDATE flight_assignment_log SET tail_number = 'N901UA' WHERE flight_number = ?").run(
      LOW
    );
    const ask = async (n: number) =>
      jsonOf(createApp(db), `/api/check-flight?flight_number=${LOW}&date=${date(n)}`, UA);
    const before = (await ask(3)).prediction.probability;
    const dep = MIDNIGHT + DAY + 19 * HOUR;
    setAssignmentFetcher(async () => [
      {
        origin: "SFO",
        destination: "SEA",
        departure_time: dep,
        arrival_time: dep + 2 * HOUR,
        tail_number: "N901UA",
        aircraft_model: null,
      },
    ]);
    expect((await ask(1)).hasStarlink).toBe(false);
    setAssignmentFetcher(async () => []);
    const found = db
      .query(
        "SELECT tail_number FROM flight_assignment_log WHERE flight_number = ? AND dep_date = ?"
      )
      .all(LOW, date(1));
    expect(found).toEqual([{ tail_number: "N901UA" }]);
    expect((await ask(3)).prediction.probability).toBeLessThanOrEqual(before);
  });

  test("the sentence stands under the odds from today on, never before the day", async () => {
    seed(1);
    for (const n of [1, 2, 9]) {
      const page = await html(`/check-flight/${MAIN}/${date(n)}`);
      expect(readableText(page)).toContain(
        `United is moving many flight numbers to other routes on Dec 24, and we don't know yet whether ${NOTE}`
      );
    }
    for (const path of [`/check-flight/${MAIN}/${date(0)}`, `/check-flight/${MAIN}`])
      expect(await html(path)).not.toContain("flight numbers to other routes");
  });

  test("every other answer that gives the odds says it too, and none before the day", async () => {
    seed(1);
    const app = createApp(db);
    const calendar = async (day: string) =>
      (await html(`/cal/${MAIN}/${day}.ics`)).replace(/\r?\n /g, "").replaceAll("\\,", ",");
    const tool = async (name: string, args: Record<string, string> = {}) =>
      (await mcpTool(app, UA, name, { flight_number: MAIN, ...args })).text;
    const any = (day: string) =>
      jsonOf(app, `/api/check-any-flight?flight_number=${MAIN}&date=${day}`, HUB);
    const SAID = `United is moving many flight numbers to other routes on Dec 24, and we don't know yet whether ${NOTE}`;
    for (const day of [date(1), date(9)]) {
      expect((await any(day)).moved_note).toBe(SAID);
      expect(await calendar(day)).toContain(SAID);
      expect(await tool("check_flight", { date: day })).toContain(`\n\n${SAID}`);
      expect(await tool("predict_flight_starlink", { date: day })).toContain(`\n\n${SAID}`);
    }
    const silent = [
      JSON.stringify(await any(date(0))),
      await calendar(date(0)),
      await tool("check_flight", { date: date(0) }),
      await tool("predict_flight_starlink", { date: date(0) }),
      await tool("predict_flight_starlink"),
    ];
    for (const text of silent) {
      expect(text).toContain(MAIN);
      expect(text).not.toContain("flight numbers to other routes");
    }
  });

  test("past tense on the day, and for today's own flight", async () => {
    seed(0);
    const page = readableText(await html(`/check-flight/${MAIN}/${date(0)}`));
    expect(page).toContain("United moved many flight numbers to other routes on Dec 23");
  });

  test("a firm answer, a flight gone by, a number with no history and a normal week have none", async () => {
    seed(0);
    log(MAIN, NEW, 1, "N900UA");
    const said = async (path: string) => {
      const page = await html(path);
      const card = page.match(/<div id="flight-answer"[^>]*>(.*?)<\/div><\/section>/s)?.[1] ?? "";
      expect(card).not.toBe("");
      return card.includes("flight numbers to other routes");
    };
    expect(await said(`/check-flight/${MAIN}/${date(2)}`)).toBe(true);
    expect(await said(`/check-flight/${MAIN}/${date(1)}`)).toBe(false);
    expect(await said(`/check-flight/${MAIN}/${date(-1)}`)).toBe(false);
    expect(await said(`/check-flight/UA1998/${date(2)}`)).toBe(false);
    db.query("DELETE FROM flight_assignment_log").run();
    seed(null);
    expect(await said(`/check-flight/${MAIN}/${date(2)}`)).toBe(false);
  });

  test("an answer's shape is a normal week's", async () => {
    seed(null);
    const path = `/api/check-flight?flight_number=${MAIN}&date=${date(3)}`;
    const quiet = await jsonOf(createApp(db), path, UA);
    db.query("DELETE FROM flight_assignment_log").run();
    seed(2);
    const moved = await jsonOf(createApp(db), path, UA);
    expect(moved.prediction.probability).not.toBe(quiet.prediction.probability);
    const share = /\d+(\.\d+)?%/g;
    expect({ ...moved, message: moved.message.replace(share, "") }).toEqual({
      ...quiet,
      message: quiet.message.replace(share, ""),
      prediction: { ...quiet.prediction, probability: moved.prediction.probability },
    });
  });
});

describe("what we see of it", () => {
  test("each build sends the lowest share and, while there is one, the day's distance", () => {
    const sent: Record<string, number> = {};
    const original = metrics.gauge;
    metrics.gauge = (name, value, tags) => {
      if (!name.startsWith("renumbering.")) return;
      expect(tags).toEqual({ airline: "united" });
      sent[name] = value;
    };
    try {
      seed(2);
      since(MAIN, date(3));
      expect(sent["renumbering.kept_share"]).toBeCloseTo(2 / 3, 2);
      expect(sent["renumbering.judged_days"]).toBe(7);
      expect(sent["renumbering.days_since"]).toBe(-2);
    } finally {
      metrics.gauge = original;
    }
  });
});
