/**
 * "Not seen on Tuesdays" is said of a flight only where our records show it.
 *
 * On 27 Dec 2026 the planner said it of thirteen flights, and twelve of them
 * had flown on Tuesday the 22nd: it read one week of a log that follows the
 * Starlink planes, so a day flown on another plane was a day "not seen". The
 * same guess put a sure flight behind another, on the route pages too. The
 * ADS-B sweep covers every plane for six weeks, but sees some airports poorly.
 * The line: seen on that weekday by either is a yes; a no needs three misses
 * where a flight would have been seen; anything else is said of nobody.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { renderResults } from "../src/client/route-planner";
import { boardDek } from "../src/components/route-flights-copy";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { legWeekdays, planRoute } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, mcpTool, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
/** Monday 28 December 2026, early. */
const NOW = Date.parse("2026-12-28T03:00:00Z") / 1000;
const TUESDAY = "2027-01-05";
const STARLINK = ["N401YX", "N402YX", "N403YX"];
const OTHER = "N404YX";

let db: Database;
const at = (date: string, hour = 16) => Date.parse(`${date}T00:00:00Z`) / 1000 + hour * HOUR;
/** The dates of the last `n` days before NOW that `keep` passes, newest first. */
const days = (n: number, keep: (weekday: string, date: string) => boolean = () => true) =>
  Array.from({ length: n }, (_, i) => new Date((NOW - (i + 1) * DAY) * 1000))
    .map((d) => [d.toUTCString().slice(0, 3), d.toISOString().slice(0, 10)])
    .filter(([weekday, date]) => keep(weekday, date))
    .map(([, date]) => date);

function log(fn: string, t: number, tail = STARLINK[0], pair = ["OMA", "DEN"], airline = "UA") {
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    airline,
    fn,
    departureLocalDate(pair[0], t),
    ...pair,
    tail,
    tail === OTHER ? 0 : 1,
    t,
    t + 1.5 * HOUR,
    t,
    t
  );
}
function seen(fn: string, t: number, tail = STARLINK[0], pair: string[] | null = ["OMA", "DEN"]) {
  db.query(
    `INSERT INTO adsb_flight_draws
       (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(fn, tail, t, t + 1.3 * HOUR, pair?.[0] ?? null, pair?.[1] ?? null, pair && t + 1.3 * HOUR);
}
/** Down to fly today, which puts it on the planner's map. */
function due(fn: string, hour = 16, pair = ["OMA", "DEN"]) {
  const t = at("2026-12-28", hour);
  db.query(
    `INSERT INTO upcoming_flights
       (tail_number, flight_number, departure_airport, arrival_airport, departure_time,
        arrival_time, last_updated, airline)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'UA')`
  ).run(STARLINK[0], fn, ...pair, t, t + 1.5 * HOUR, NOW - HOUR);
  log(fn, t, STARLINK[0], pair);
}
/** The rest of United's day, a departure an hour: what says the sweep was working. */
function sweep(keep: (t: number) => boolean = () => true) {
  for (let t = NOW - 45 * DAY; t < NOW; t += HOUR)
    if (keep(t)) seen(`UA${1000 + (Math.floor(t / HOUR) % 24)}`, t, OTHER, null);
}

const reader = (airline = "UA") => createReaderFactory(db)(airline as "UA");
const weekdays = (fn: string, airline?: string) =>
  legWeekdays(reader(airline), fn, "OMA", "DEN", NOW);
const tuesday = (from = "OMA", to = "DEN") =>
  planRoute(reader(), from, to, {
    maxItineraries: 12,
    targetDateUnix: at(TUESDAY, 12),
  }).itineraries;
/** What the planner's page and its tool say of Omaha to Denver on the Tuesday. */
async function said() {
  const app = createApp(db);
  const ask = { origin: "OMA", destination: "DEN", date: TUESDAY };
  const res = await app.dispatch(req(`/api/plan-route?${new URLSearchParams(ask)}`, UA));
  const out = { innerHTML: "" };
  renderResults(out, (await res.json()) as Parameters<typeof renderResults>[1], false);
  return { page: out.innerHTML, tool: await mcpTool(app, UA, "plan_starlink_itinerary", ask) };
}
const board = (date = TUESDAY) =>
  buildRouteFlightBoard(AIRLINES.UA, reader(), "OMA", "DEN", { nowSec: NOW, date });

beforeAll(() => setSystemTime(new Date(NOW * 1000)));
afterAll(() => {
  setSystemTime();
});
beforeEach(() => {
  db = makeFreshDb();
  for (const t of STARLINK) {
    addPlane(db, t, "Starlink", { aircraft: "Embraer E175LR", fleet: "express" });
    addFleet(db, t, "confirmed", { aircraftType: "Embraer E175LR", fleet: "express" });
  }
  addFleet(db, OTHER, "negative", { aircraftType: "Bombardier CRJ-700", fleet: "express" });
});

/** Daily; on Tuesdays on a plane we don't follow, so the log's week has none. */
function offTheLogOnTuesdays(fn: string, hour = 16) {
  for (const date of days(40)) {
    const tue = new Date(`${date}T12:00:00Z`).getUTCDay() === 2;
    seen(fn, at(date, hour), tue ? OTHER : STARLINK[0]);
    if (!tue && at(date) > NOW - 7 * DAY) log(fn, at(date, hour));
  }
  due(fn, hour);
}

/** UA6114 as our records had it on 28 Dec 2026: Wednesdays and Saturdays. */
function wednesdaysAndSaturdays(fn: string, hour = 16) {
  for (const date of ["2026-11-21", "2026-12-19", "2026-12-23", "2026-12-26"]) {
    seen(fn, at(date, hour));
    if (at(date) > NOW - 7 * DAY) log(fn, at(date, hour));
  }
}

describe("a flight that flew on Tuesdays on a plane we don't follow", () => {
  beforeEach(() => {
    sweep();
    offTheLogOnTuesdays("UA6100");
  });

  test("the plan doesn't say it wasn't seen, on the page or to an assistant", async () => {
    const its = tuesday();
    expect(its[0].legs[0]).toMatchObject({ flight_number: "UA6100", runs_on_date: true });
    const { page, tool } = await said();
    expect(page).toContain("UA6100");
    expect(page).not.toContain("not seen on");
    expect(tool.text).toContain("UA6100");
    expect(tool.text).not.toContain("not seen flying");
  });

  test("the route's list doesn't mark it, or say that any is marked", () => {
    const b = board();
    expect(b.flights[0]).toMatchObject({ flight_number: "UA6100", operates_on_date: true });
    expect(b.flights[0].weekdays).toContain("Tue");
    expect(boardDek(b)).not.toContain("not seen on");
  });

  test("a surer flight isn't put behind one that is only in the log", () => {
    // Both on to Seattle in time; the later one has a Tuesday in the log.
    const on = ["DEN", "SEA"];
    for (const [fn, hour] of [
      ["UA6201", 19],
      ["UA6202", 21],
    ] as const) {
      for (const date of days(40)) {
        seen(fn, at(date, hour), STARLINK[1], on);
        if (at(date) > NOW - 7 * DAY && (fn === "UA6202" || date !== "2026-12-22"))
          log(fn, at(date, hour), STARLINK[1], on);
      }
      due(fn, hour, on);
    }
    const [it] = tuesday("OMA", "SEA");
    expect(it.legs.map((l) => l.flight_number)).toEqual(["UA6100", "UA6201"]);
  });
});

describe("a flight that truly doesn't fly on Tuesdays", () => {
  beforeEach(() => {
    sweep();
    wednesdaysAndSaturdays("UA6114");
    due("UA6114");
    db.query("DELETE FROM flight_assignment_log WHERE departure_time > ?").run(NOW);
  });

  test("still says so in the plan, on the page and to an assistant", async () => {
    const its = tuesday();
    expect(its[0].legs[0]).toMatchObject({ flight_number: "UA6114", runs_on_date: false });
    const { page, tool } = await said();
    expect(page).toContain("not seen on Tuesdays");
    expect(tool.text).toContain("not seen flying on a Tuesday, check it runs");
  });

  test("gives way to a later flight that may fly", () => {
    const on = ["DEN", "SEA"];
    offTheLogOnTuesdays("UA6100");
    for (const date of ["2026-11-21", "2026-12-19", "2026-12-23", "2026-12-26"]) {
      seen("UA6301", at(date, 19), STARLINK[1], on);
      if (at(date) > NOW - 7 * DAY) log("UA6301", at(date, 19), STARLINK[1], on);
    }
    // New this week: too few Tuesdays to say anything of.
    for (const date of days(4)) log("UA6302", at(date, 21), STARLINK[1], on);
    due("UA6301", 19, on);
    due("UA6302", 21, on);
    const [it] = tuesday("OMA", "SEA");
    expect(it.legs.map((l) => [l.flight_number, l.runs_on_date])).toEqual([
      ["UA6100", true],
      ["UA6302", undefined],
    ]);
  });

  test("is listed last on the route's page, which says why", () => {
    offTheLogOnTuesdays("UA6100", 18);
    const b = board();
    expect(b.flights.map((f) => [f.flight_number, f.operates_on_date])).toEqual([
      ["UA6100", true],
      ["UA6114", false],
    ]);
    expect(boardDek(b)).toContain("Flights not seen on a Tuesday are listed last.");
  });
});

describe("a flight that stopped flying on a weekday", () => {
  /** UA635's dates, Dulles to Cleveland, as its live page had them on 28 Dec
   * 2026, on an Express number, since every plane here is an Express jet. */
  function noSundaySinceNovember(fn: string, tail = OTHER, hour = 16, pair = ["OMA", "DEN"]) {
    for (const date of ["2026-11-26", "2026-11-27", "2026-11-29", "2026-11-30", "2026-12-19"])
      seen(fn, at(date, hour), tail, pair);
    seen(fn, at("2026-12-26", hour), STARLINK[0], pair);
    log(fn, at("2026-12-26", hour), STARLINK[0], pair);
  }

  test("isn't said to fly on it, nor to miss it where the sweep saw little", () => {
    sweep();
    noSundaySinceNovember("UA6115");
    const week = weekdays("UA6115");
    for (const day of ["Sun", "Mon", "Fri"]) expect(week.get(day), day).toBeUndefined();
    expect(week.get("Sat")).toBe(true);
  });

  test("doesn't go before a daily flight", () => {
    const on = ["DEN", "SEA"];
    sweep();
    offTheLogOnTuesdays("UA6100");
    noSundaySinceNovember("UA6115", STARLINK[1], 19, on);
    for (const date of days(40)) {
      seen("UA6302", at(date, 20), STARLINK[1], on);
      if (at(date) > NOW - 7 * DAY) log("UA6302", at(date, 20), STARLINK[1], on);
    }
    due("UA6115", 19, on);
    due("UA6302", 20, on);
    const [it] = planRoute(reader(), "OMA", "SEA", {
      targetDateUnix: at("2027-01-03", 12),
    }).itineraries;
    expect(it.legs.map((l) => l.flight_number)).toEqual(["UA6100", "UA6302"]);
  });

  test("is said to miss it where the sweep sees it well", () => {
    sweep();
    const weekend = (d: string) => d === "Sat" || d === "Sun";
    for (const date of days(40, (d, date) => date <= "2026-12-04" || weekend(d)))
      seen("UA6116", at(date));
    for (const date of ["2026-12-26", "2026-12-27"]) log("UA6116", at(date));
    expect(weekdays("UA6116").get("Tue")).toBe(false);
    expect(weekdays("UA6116").get("Sun")).toBe(true);
  });

  test("still flies on it after two misses", () => {
    sweep();
    for (const date of days(40, (d, date) => date <= "2026-12-11" || d === "Sat"))
      seen("UA6116", at(date));
    log("UA6116", at("2026-12-26"));
    expect(weekdays("UA6116").get("Tue")).toBe(true);
  });

  test("a flight that rested at Christmas and New Year needs two more misses", () => {
    const fridayIfLastFlown = (last: string, nowDate: string) => {
      const now = at(nowDate, 3);
      db.run("DELETE FROM adsb_flight_draws");
      log("UA6120", now - DAY + 13 * HOUR);
      for (let t = now - 45 * DAY; t < now; t += HOUR) seen("UA1000", t, OTHER, null);
      for (let t = now - 40 * DAY + 13 * HOUR; t < now; t += DAY) {
        const d = new Date(t * 1000);
        if (d.getUTCDay() !== 5 || d.toISOString().slice(0, 10) <= last) seen("UA6120", t);
      }
      setSystemTime(new Date(now * 1000));
      return legWeekdays(reader(), "UA6120", "OMA", "DEN", now).get("Fri");
    };
    try {
      // Missed on 25 December and 1 and 8 January, then on the 15th too.
      expect(fridayIfLastFlown("2026-12-18", "2027-01-11")).toBe(true);
      expect(fridayIfLastFlown("2026-12-18", "2027-01-18")).toBe(false);
    } finally {
      setSystemTime(new Date(NOW * 1000));
    }
  });
});

describe("what our records can and can't say", () => {
  test("a flight the sweep sees well, on any planes, is missing where it was missed", () => {
    sweep();
    for (const date of days(40, (d) => d === "Sat" || d === "Sun"))
      seen("UA6114", at(date), at(date) % (2 * DAY) ? OTHER : STARLINK[0]);
    for (const date of ["2026-12-26", "2026-12-27"]) log("UA6114", at(date), OTHER);
    expect(Object.fromEntries(weekdays("UA6114"))).toEqual({
      Mon: false,
      Tue: false,
      Wed: false,
      Thu: false,
      Fri: false,
      Sat: true,
      Sun: true,
    });
  });

  test("one it sees two days in five is not", () => {
    sweep();
    for (const [i, date] of days(40, (d) => d !== "Tue").entries())
      if (i % 5 < 2) seen("UA6114", at(date), i % 5 ? OTHER : STARLINK[0]);
    for (const date of ["2026-12-26", "2026-12-27"]) log("UA6114", at(date), OTHER);
    expect(weekdays("UA6114").get("Sat")).toBe(true);
    expect(weekdays("UA6114").get("Tue")).toBeUndefined();
  });

  test("a sweep that was down on Tuesdays missed nothing", () => {
    sweep((t) => new Date(t * 1000).getUTCDay() !== 2);
    wednesdaysAndSaturdays("UA6114");
    expect(weekdays("UA6114").get("Mon")).toBe(false);
    expect(weekdays("UA6114").get("Tue")).toBeUndefined();
  });

  test("a new flight that skipped both holidays is still open", () => {
    const now = at("2027-01-04", 3);
    setSystemTime(new Date(now * 1000));
    try {
      for (let t = now - 45 * DAY; t < now; t += HOUR) seen("UA1000", t, OTHER, null);
      for (let d = at("2026-12-19"); d < now; d += DAY) {
        const date = new Date(d * 1000).toISOString().slice(0, 10);
        if (date === "2026-12-25" || date === "2027-01-01") continue;
        seen("UA6120", d);
        if (d > now - 7 * DAY) log("UA6120", d);
      }
      const week = legWeekdays(reader(), "UA6120", "OMA", "DEN", now);
      expect(week.get("Thu")).toBe(true);
      expect(week.get("Fri")).toBeUndefined();
    } finally {
      setSystemTime(new Date(NOW * 1000));
    }
  });

  test("one seen at another hour on Tuesdays may be the same flight", () => {
    sweep();
    wednesdaysAndSaturdays("UA6114");
    for (const date of days(40, (d) => d === "Tue")) seen("UA6114", at(date, 21), OTHER, null);
    expect(weekdays("UA6114").get("Mon")).toBe(false);
    expect(weekdays("UA6114").get("Tue")).toBeUndefined();
  });

  test("a late flight that left after midnight keeps the day it was due", () => {
    // Due 11:50 PM in Omaha on Mondays; the night's planes leave from 12:10 AM.
    sweep();
    for (const date of days(40, (d) => d === "Tue")) seen("UA6114", at(date, 6 + 1 / 6));
    log("UA6114", at("2026-12-22", 5 + 5 / 6));
    expect(weekdays("UA6114").get("Mon")).toBe(true);
    expect(weekdays("UA6114").get("Tue")).not.toBe(true);
    expect(weekdays("UA6114").get("Wed")).toBe(false);
  });

  test("an airline whose flights the sweep doesn't keep is never said to miss a day", () => {
    sweep();
    log("AS700", at("2026-12-26"), OTHER, ["OMA", "DEN"], "AS");
    expect([...weekdays("AS700", "AS").values()]).not.toContain(false);
  });
});
