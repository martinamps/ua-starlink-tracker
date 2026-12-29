/**
 * A route board says when a number no longer flies there.
 *
 * Seen live on 22 Dec 2026: United changed its timetable on 16-17 December,
 * and a third of its route pages still listed numbers that had moved to other
 * routes, "last seen 5:45 PM" with no date and mostly above flights that go.
 * A flight page counted them too: "See 11 ORD → GRR flights likely to have
 * Starlink", four of them gone. Pinned on a seeded database: a number that
 * missed four departures the ADS-B sweep saw it make the week before goes
 * last with its date, a flight that may only be pausing goes last as "last seen
 * Dec 23", and one that still goes is never marked.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { askedLegFlown } from "../src/api/flight-legs";
import { buildHubRouteBoard } from "../src/api/hub-route-board";
import { type RouteFlightBoard, buildRouteFlightBoard } from "../src/api/route-flights";
import { routeNextFor } from "../src/api/route-next";
import { renderRouteFlights } from "../src/client/route-flights";
import { bestOddsRow, oddsTone } from "../src/components/route-flights-copy";
import { monthDay, probTier } from "../src/components/ui/format";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC } from "../src/database/sql/windows";
import { legStoppedAt, legsFlownNow } from "../src/scripts/starlink-predictor";
import { createApp, routeLead } from "../src/server/app";
import { addFleet, addFlight, addPlane, jsonOf, makeFreshDb, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const STARLINK = ["N401YX", "N402YX", "N403YX", "N407YX", "N408YX", "N409YX", "N410YX", "N411YX"];
const OTHER = ["N404YX", "N405YX", "N406YX"];
// The day it was seen, not today's date: a flight last seen in Christmas week reads otherwise.
const now = Date.parse("2026-12-22T18:00:00Z") / 1000;
beforeAll(() => setSystemTime(new Date(now * 1000)));
afterAll(() => setSystemTime());
/** `n` days before now, `h` hours later: every flight here has flown by then. */
const ago = (n: number, h = 0) => now - n * DAY_SEC + Math.round(h * 3600);
const day = (t: number, origin = "ORD") => departureLocalDate(origin, t);

/** What a reader sees of some markup. */
const words = (html: string) =>
  html
    .replace(/<!--[^>]*-->/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ");

type Ends = { origin?: string; destination?: string; landedAfter?: number };

/** One flight, by default an hour and a half up on ORD-GRR. */
function flights(db: Database) {
  const log = (fn: string, t: number, pair: [string, string] = ["ORD", "GRR"], tail = OTHER[0]) =>
    db
      .query(
        `INSERT INTO flight_assignment_log
           (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
            starlink, departure_time, arrival_time, first_seen, last_seen)
         VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
      )
      .run(fn, day(t, pair[0]), ...pair, tail, t, t + 5400, t, t);
  const seen = (fn: string, t: number, ends: Ends = {}, tail = STARLINK[0], hours = 1.2) =>
    db
      .query(
        `INSERT INTO adsb_flight_draws
           (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        fn,
        tail,
        t,
        t + hours * 3600,
        ends.origin ?? null,
        ends.destination ?? null,
        ends.destination ? t + (ends.landedAfter ?? hours) * 3600 : null
      );
  return { log, seen };
}

/** The rest of United's day, one departure an hour, until `until`: what says
 * that the sweep was working. */
function sweep(db: Database, until = now) {
  const { seen } = flights(db);
  for (let t = now - 30 * DAY_SEC; t < until; t += 3600)
    seen(`UA${1000 + (Math.floor(t / 3600) % 24)}`, t, {}, OTHER[1]);
}

/** Seen every day from 20 days ago to `last` days ago, and in the log's week. */
function daily(db: Database, fn: string, last: number, h = -2) {
  const { log, seen } = flights(db);
  for (let n = 20; n >= last; n--) {
    const t = ago(n, h);
    seen(fn, t + 300, { origin: "ORD", destination: "GRR" }, STARLINK[n % 3]);
    if (n <= 6) log(fn, t, ["ORD", "GRR"], STARLINK[n % 3]);
  }
}

function freshDb(until = now): Database {
  const db = makeFreshDb();
  for (const t of STARLINK) {
    addPlane(db, t, "Starlink", { aircraft: "Embraer 175" });
    addFleet(db, t, "confirmed", { aircraftType: "Embraer ERJ-175" });
  }
  for (const t of OTHER) addFleet(db, t, "negative", { aircraftType: "Embraer ERJ-175" });
  sweep(db, until);
  return db;
}

const boardOf = (db: Database, nowSec = now, o = "ORD", d = "GRR", date?: string) =>
  buildRouteFlightBoard(AIRLINES.UA, createReaderFactory(db)("UA"), o, d, { nowSec, date });
const rowOf = (b: RouteFlightBoard, fn: string) => {
  const r = b.flights.find((f) => f.flight_number === fn);
  if (!r) throw new Error(`${fn} missing from the board`);
  return r;
};

describe("a number that no longer flies the route", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;
  const since = monthDay(day(ago(5, -2)));

  beforeAll(() => {
    db = freshDb();
    daily(db, "UA3498", 5);
    daily(db, "UA5838", 0);
    // Flies on planes without Starlink, so the gone one has the better odds.
    const { log, seen } = flights(db);
    for (let n = 20; n >= 0; n--) {
      seen("UA5250", ago(n, -3), { origin: "ORD", destination: "GRR" }, OTHER[n % 3]);
      if (n <= 6) log("UA5250", ago(n, -3), ["ORD", "GRR"], OTHER[n % 3]);
    }
    // Logged once: a one-off still comes before a flight that has gone.
    log("UA777", ago(2, -4));
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES ('UA5838', 'ORD', 'GRR', 5400, ?, ?, 9)`
    ).run(ago(20), ago(0, -2));
    app = createApp(db);
  });

  test("goes last, with the date it was last seen in place of a clock", () => {
    const b = boardOf(db);
    const r = rowOf(b, "UA3498");
    expect(b.flights.map((f) => f.flight_number)).toEqual(["UA5838", "UA5250", "UA777", "UA3498"]);
    expect(r.not_seen_since).toBe(day(ago(5, -2)));
    expect(r.departure_label).toBe(`not seen since ${since}`);
    expect(r.arrival_label).toBeUndefined();
    expect(rowOf(b, "UA5838").arrival_label).toStartWith("lands ");
    expect(r.summary).toEndWith(` Not seen since ${since}.`);
    for (const f of b.flights.slice(0, -1)) expect(f.not_seen_since, f.flight_number).toBeNull();
  });

  test("stays last, and marked, on any date asked", () => {
    for (const n of [-1, 0, 1, 2, 3, 4, 5, 6, 7]) {
      const b = boardOf(db, now, "ORD", "GRR", day(ago(-n)));
      expect(b.flights.at(-1)?.flight_number, `${n}`).toBe("UA3498");
      expect(rowOf(b, "UA3498").not_seen_since, `${n}`).toBe(day(ago(5, -2)));
      expect(rowOf(b, "UA3498").operates_on_date, `${n}`).toBeNull();
    }
  });

  test("the route page, the planner and the API say the same", async () => {
    const page = await app.dispatch(
      req("/route-planner/ORD/GRR", UA, { headers: { Accept: "text/html" } })
    );
    const html = await page.text();
    expect(words(html)).toContain(`UA3498 · not seen since ${since}`);
    expect(words(renderRouteFlights(boardOf(db)))).toContain(`UA3498 · not seen since ${since}`);
    const api = await jsonOf(app, "/api/route-flights?origin=ORD&destination=GRR", UA);
    expect(rowOf(api, "UA3498").not_seen_since).toBe(day(ago(5, -2)));
  });

  test("the hub's list puts it last too", () => {
    const hub = buildHubRouteBoard(createReaderFactory(db), "ORD", "GRR", { nowSec: now });
    expect(hub.rows.at(-1)?.row.flight_number).toBe("UA3498");
  });

  test("no sentence offers it: the best odds and the likely flights leave it out", () => {
    const b = boardOf(db);
    expect(probTier(rowOf(b, "UA3498").probability ?? 0)).toBe("likely");
    expect(bestOddsRow(b)?.flight_number).toBe("UA5838");
    const { next } = routeNextFor(
      AIRLINES.UA,
      createReaderFactory(db)("UA"),
      "UA5250",
      day(now),
      { lead: { origin: "ORD", destination: "GRR" } },
      now
    );
    expect(next.flatMap((n) => n.flights.map((f) => f.fn))).toEqual(["UA5838"]);
  });

  test("the first sentence still counts every number seen in the past week", () => {
    expect(routeLead(AIRLINES.UA, boardOf(db), now)).toContain(
      "none of the 4 United nonstops from Chicago (ORD) to Grand Rapids (GRR) seen in the past week"
    );
  });
});

test("a departure whose plane was taken off is still one we held", () => {
  const db = freshDb();
  daily(db, "UA3498", 5);
  daily(db, "UA5838", 0);
  expect(rowOf(boardOf(db), "UA3498").not_seen_since).toBe(day(ago(5, -2)));
  db.close();

  const held = freshDb();
  daily(held, "UA3498", 5);
  daily(held, "UA5838", 0);
  flights(held).log("UA3498", ago(1, -2), ["ORD", "GRR"], STARLINK[0]);
  held
    .query(
      "UPDATE flight_assignment_log SET withdrawn_at = ? WHERE dep_date = ? AND flight_number = 'UA3498'"
    )
    .run(now, day(ago(1, -2)));
  expect(rowOf(boardOf(held), "UA3498").not_seen_since).toBeNull();
  held.close();
});

describe("a flight that may still go is not marked", () => {
  const marked = (db: Database, fn: string, nowSec = now, o = "ORD", d = "GRR") =>
    rowOf(boardOf(db, nowSec, o, d), fn).not_seen_since;

  test("a daily flight is marked from its fifth day away, not before", () => {
    for (const [last, gone] of [
      [1, false],
      [2, false],
      [3, false],
      [4, false],
      [5, true],
      [6, true],
    ] as const) {
      const db = freshDb();
      daily(db, "UA3498", last);
      expect(marked(db, "UA3498") !== null, `last flew ${last} days ago`).toBe(gone);
    }
  });

  /** Is UA3498 marked now, if it flew on the days `flew` says, `h` hours after
   * this time of day? */
  const markedNow = (flew: (daysAgo: number) => boolean, h = -2) => {
    const db = freshDb();
    const { log, seen } = flights(db);
    for (let n = 20; n >= 0; n--) {
      const t = ago(n, h);
      if (!flew(n) || t > now) continue;
      seen("UA3498", t, { origin: "ORD", destination: "GRR" });
      if (n <= 6) log("UA3498", t);
    }
    return marked(db, "UA3498");
  };

  test("a daily flight that misses three days and comes back is never marked", () => {
    // At any hour, from its last flight before the break to a week after it.
    for (const h of [-20, -13, -2, 2])
      for (let back = -3; back <= 7; back++)
        expect(
          markedNow((n) => n <= back || n > back + 3, h),
          `back ${back} days ago, ${h} h`
        ).toBeNull();
    // Four missed is where the mark starts, and one flight takes it off.
    expect(markedNow((n) => n >= 5)).not.toBeNull();
    expect(markedNow((n) => n >= 5 || n === 0)).toBeNull();
  });

  test("one that goes only on some weekdays is never late on the others", () => {
    // Every run of flying days in a week, asked on every day of that week.
    for (const run of [1, 2, 3, 4, 5, 6])
      for (let phase = 0; phase < 7; phase++)
        expect(
          markedNow((n) => (n + phase) % 7 < run),
          `${run} days a week, phase ${phase}`
        ).toBeNull();
  });

  test("one the log lost but ADS-B saw yesterday", () => {
    const db = freshDb();
    daily(db, "UA3498", 5);
    for (const n of [4, 3, 2, 1])
      flights(db).seen("UA3498", ago(n, -2), { origin: "ORD", destination: "GRR" }, OTHER[0]);
    expect(marked(db, "UA3498")).toBeNull();
  });

  test("one with a plane assigned to a coming departure", () => {
    const db = freshDb();
    daily(db, "UA3498", 5);
    expect(marked(db, "UA3498")).not.toBeNull();
    addFlight(db, STARLINK[0], "UA3498", "ORD", now + 20 * 3600, {
      arrivalAirport: "GRR",
      lastUpdated: now,
    });
    expect(marked(db, "UA3498")).toBeNull();
  });

  test("one with no dates of its own, held by the route cache alone", () => {
    const db = freshDb();
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES ('UA644', 'ORD', 'GRR', 5400, ?, ?, 9)`
    ).run(ago(30), ago(5));
    expect(marked(db, "UA644")).toBeNull();
  });

  test("any, while the sweep that would have seen it is down", () => {
    const db = freshDb(ago(5));
    daily(db, "UA3498", 5);
    expect(marked(db, "UA3498")).toBeNull();
    // Back up this morning: the days it was down still say nothing.
    for (let t = ago(0, -5); t < now; t += 3600) flights(db).seen("UA1200", t, {}, OTHER[1]);
    expect(marked(db, "UA3498")).toBeNull();
  });

  test("one only the log saw: the sweep doesn't reach that airport", () => {
    // Starlink planes flew it for a week; the next ones the log doesn't
    // follow, and no sighting says that they flew.
    const db = freshDb();
    for (const n of [11, 10, 9, 8, 7, 6, 5])
      flights(db).log("UA190", ago(n, -2), ["MNL", "GUM"], STARLINK[0]);
    expect(marked(db, "UA190", now, "MNL", "GUM")).toBeNull();
  });

  test("one now flown at another hour", () => {
    const db = freshDb();
    daily(db, "UA3498", 5);
    const { seen } = flights(db);
    // Four hours later than its clock, so no sighting is matched to the leg.
    for (const n of [4, 3, 2, 1]) seen("UA3498", ago(n, -6), { origin: "ORD" }, OTHER[0]);
    expect(marked(db, "UA3498")).toBeNull();
  });

  test("one that is now the second half of a through flight", () => {
    const db = freshDb();
    daily(db, "UA3498", 5);
    for (const n of [4, 3, 2, 1])
      flights(db).seen(
        "UA3498",
        ago(n, -6),
        { origin: "MSP", destination: "ORD", landedAfter: 1.5 },
        OTHER[0],
        4
      );
    expect(marked(db, "UA3498")).toBeNull();
  });

  test("but one that is only seen on another route is marked", () => {
    for (const ends of [{ origin: "EWR" }, { destination: "RIC" }, {}] as Ends[]) {
      const db = freshDb();
      daily(db, "UA3498", 5);
      const { log, seen } = flights(db);
      for (const n of [4, 3, 2, 1]) {
        log("UA3498", ago(n, -7), ["EWR", "RIC"], OTHER[0]);
        seen("UA3498", ago(n, -7), ends, OTHER[0]);
      }
      expect(marked(db, "UA3498"), JSON.stringify(ends)).not.toBeNull();
    }
  });
});

/** The label of a UA3498 that flew on the days `flew` says, `at` days after
 * now, and null once the board has dropped it. The log keeps a week, as the
 * real one does. */
const labelOf = (flew: (daysAgo: number) => boolean, at: number) => {
  const db = freshDb(ago(-at));
  const { log, seen } = flights(db);
  for (let n = 20; n >= -at; n--) {
    if (!flew(n)) continue;
    seen("UA3498", ago(n, -2), { origin: "ORD", destination: "GRR" });
    if (n + at <= 7) log("UA3498", ago(n, -2));
  }
  const row = boardOf(db, ago(-at)).flights.find((f) => f.flight_number === "UA3498");
  db.close();
  return row?.departure_label ?? null;
};

describe("a flight that may only be pausing", () => {
  test("cut from daily to one day a week, as UA2362 was, it gives its last day", () => {
    // Daily to Wed 16 Dec, then on Sat 19 and Sat 26 at the same hour.
    const flew = (n: number) => n >= 6 || n === 3 || n === -4;
    for (const at of [2, 3]) expect(labelOf(flew, at), `${at}`).toBe("last seen Dec 19");
    // Once it flies again it isn't missing, all through its next week.
    for (let at = 4; at <= 10; at++) expect(labelOf(flew, at), `${at}`).toBe("last seen 10:00 AM");
  });

  test("a last day after a usual gap, or after one day off, is no pause", () => {
    // One that goes Monday to Friday always has two days off before a Monday.
    const weekdays = (n: number) => n >= 8 && (n - 8) % 7 !== 1 && (n - 8) % 7 !== 2;
    expect(labelOf(weekdays, -3)).toBe("not seen since Dec 14");
    expect(labelOf((n) => n >= 5 || n === 3, 3)).toBe("not seen since Dec 19");
  });

  test("last seen from the 21st to the 25th of December, it gives its last day", () => {
    for (const last of [20, 21, 22, 23, 24, 25, 26]) {
      const said = last === 20 || last === 26 ? "not seen since" : "last seen";
      const at = last - 22 + 5;
      expect(labelOf((n) => 22 - n <= last, at)).toBe(`${said} Dec ${last}`);
    }
  });

  test("the day is the origin's: ten to midnight on the 25th, ten past on the 26th", () => {
    for (const [last, mayReturn] of [
      ["2026-12-26T04:50:00Z", true],
      ["2026-12-26T05:10:00Z", false],
    ] as const) {
      const t = Date.parse(last) / 1000;
      const db = freshDb(t + 6 * DAY_SEC);
      const { log, seen } = flights(db);
      for (let n = 14; n >= 0; n--) {
        seen("UA3498", t - n * DAY_SEC, { origin: "EWR", destination: "GRR" });
        if (n <= 1) log("UA3498", t - n * DAY_SEC, ["EWR", "GRR"]);
      }
      const reader = createReaderFactory(db)("UA");
      expect(legStoppedAt(reader, "UA3498", "EWR", "GRR", t + 6 * DAY_SEC), last).toEqual({
        last: t,
        mayReturn,
      });
      db.close();
    }
  });

  describe("on the pages", () => {
    // UA3498 pauses after 25 Dec, UA5838 stopped on the 26th, and UA5250 goes
    // on, with planes without Starlink. Asked on 31 Dec.
    const later = ago(-9);
    let db: Database;
    let app: ReturnType<typeof createApp>;
    beforeAll(() => {
      setSystemTime(new Date(later * 1000));
      db = freshDb(later);
      const { log, seen } = flights(db);
      const fly = (fn: string, last: number, h: number, tails: string[]) => {
        for (let n = 20; n >= last; n--) {
          const tail = tails[(n + 9) % 3];
          seen(fn, ago(n, h), { origin: "ORD", destination: "GRR" }, tail);
          if (n <= -2) log(fn, ago(n, h), ["ORD", "GRR"], tail);
        }
      };
      fly("UA3498", -3, -2, STARLINK);
      fly("UA5838", -4, -4, STARLINK);
      fly("UA5250", -9, -3, OTHER);
      // Both also fly another route, all the while.
      for (const fn of ["UA3498", "UA5838"])
        for (let n = 20; n >= -9; n--) {
          seen(fn, ago(n, -9), { origin: "EWR", destination: "RIC" }, OTHER[0]);
          if (n <= -2) log(fn, ago(n, -9), ["EWR", "RIC"], OTHER[0]);
        }
      app = createApp(db);
    });
    afterAll(() => {
      db.close();
      setSystemTime(new Date(now * 1000));
    });

    test("it stays last and grey, and no sentence offers it", () => {
      for (const date of [undefined, "2026-12-31", "2027-01-01", "2027-01-02"]) {
        const b = boardOf(db, later, "ORD", "GRR", date);
        expect(b.flights[0].flight_number, date).toBe("UA5250");
        const r = rowOf(b, "UA3498");
        expect(r.not_seen_since).toBe("2026-12-25");
        expect(r.operates_on_date).toBeNull();
        expect(r.arrival_label).toBeUndefined();
        expect(oddsTone(r)).toBe("neutral");
        expect(bestOddsRow(b)?.flight_number).not.toBe("UA3498");
      }
      const reader = createReaderFactory(db)("UA");
      const lead = { origin: "ORD", destination: "GRR" };
      const { next } = routeNextFor(AIRLINES.UA, reader, "UA5250", day(later), { lead }, later);
      expect(next.flatMap((n) => n.flights)).toEqual([]);
    });

    test("the list, the hub's and the API date it, beside one that has gone", async () => {
      const page = await app.dispatch(
        req("/route-planner/ORD/GRR", UA, { headers: { Accept: "text/html" } })
      );
      const html = words(await page.text());
      const hub = buildHubRouteBoard(createReaderFactory(db), "ORD", "GRR", { nowSec: later });
      const hubLabels = hub.rows.map(({ row }) => `${row.flight_number} · ${row.departure_label}`);
      for (const said of ["UA3498 · last seen Dec 25", "UA5838 · not seen since Dec 26"]) {
        expect(html).toContain(said);
        expect(hubLabels).toContain(said);
      }
      const api = await jsonOf(app, "/api/route-flights?origin=ORD&destination=GRR", UA);
      expect(rowOf(api, "UA3498").summary).toEndWith(" Last seen Dec 25.");
      expect(rowOf(api, "UA5838").summary).toEndWith(" Not seen since Dec 26.");
    });

    test("its own page keeps the route, which one that has gone loses", () => {
      const reader = createReaderFactory(db)("UA");
      const asked = { origin: "ORD", destination: "GRR" };
      const other = { origin: "EWR", destination: "RIC" };
      expect(legsFlownNow(reader, "UA3498", later)).toEqual([other, asked]);
      expect(legsFlownNow(reader, "UA5838", later)).toEqual([other]);
      expect(askedLegFlown(reader, "UA3498", asked, [], [], later)).toEqual(asked);
      expect(askedLegFlown(reader, "UA5838", asked, [], [], later)).toBeNull();
    });
  });
});
