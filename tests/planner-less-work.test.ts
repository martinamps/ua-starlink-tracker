/**
 * A trip plan works out as little as settles its answer, and the answer is the
 * one that working out everything gives:
 *
 * - bestStates ranks a step's states as if every dead end were worked out;
 * - the route graph prices a pair when a trip first asks for it, and shares it
 *   until a write, so no answer may depend on the trips asked before;
 * - the day's schedule and sightings are read whole, once, and hold the rows
 *   that a flight's own reads do.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { plannerStoredNo } from "../src/api/check-flight-core";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC } from "../src/database/sql/windows";
import { planRoute } from "../src/scripts/starlink-predictor";
import { flightDateWindow } from "../src/utils/airport-tz";
import { type Found, bestStates } from "../src/utils/best-states";
import { addFleet, addFlight, addPlane, makeFreshDb, snapshotInMemory } from "./helpers";

/** A repeatable stream of numbers in [0, 1). */
function numbers(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    return s / 2 ** 31;
  };
}

describe("bestStates", () => {
  type State = { joint: number; name: string; goesOn: boolean };

  test("keeps the states that ranking every one of them would", () => {
    let spared = 0;
    let cut = 0;
    for (let round = 0; round < 1500; round++) {
      const next = numbers(round + 1);
      const limit = 1 + Math.floor(next() * 40);
      const all: State[] = [];
      const seen = new Set<string>();
      let deadEnds = 0;
      const found: Found<State>[] = Array.from({ length: 5 + Math.floor(next() * 200) }, (_, i) => {
        const goesOn = next() < 0.2;
        // Four distinct odds, so that many tie.
        const states = Array.from({ length: Math.floor(next() * 3) }, (_, j) => ({
          joint: Math.floor(next() * 4) / 4,
          name: `${i}.${j}`,
          goesOn,
        }));
        all.push(...states);
        if (goesOn) return states;
        deadEnds++;
        const highest = Math.max(0, ...states.map((s) => s.joint));
        const slack = Math.floor(next() * 3) / 4;
        return {
          states: () => {
            expect(seen.has(`${i}`)).toBe(false);
            seen.add(`${i}`);
            return states;
          },
          atMost: states.length + Math.floor(next() * 2),
          joint: () => highest + slack,
        };
      });
      // Array.prototype.sort is stable: the first found wins a tie.
      const ranked = [...all].sort((a, b) => b.joint - a.joint).slice(0, limit);
      const expected = ranked.filter((s) => s.goesOn).map((s) => s.name);
      expect(bestStates(found, limit).map((s) => s.name)).toEqual(expected);
      if (seen.size < deadEnds) spared++;
      if (expected.length < all.filter((s) => s.goesOn).length) cut++;
    }
    expect(spared).toBeGreaterThan(0);
    expect(cut).toBeGreaterThan(0);
  });

  test("works out no dead end where nothing goes on or all have a place", () => {
    const never = {
      states: (): State[] => {
        throw new Error("worked out");
      },
      atMost: 1,
      joint: () => 1,
    };
    const on = { joint: 0.5, name: "on", goesOn: true };
    expect(bestStates([never, never, never], 1)).toEqual([]);
    expect(bestStates([never, [on], never], 3)).toEqual([on]);
    // One that ranks under the last state that goes on takes no place from it.
    expect(bestStates([{ ...never, joint: () => 0.4 }, [on]], 1)).toEqual([on]);
  });
});

describe("a plan on the snapshot", () => {
  let db: Database;
  beforeAll(() => {
    // One moment for every plan: odds weigh their sightings by age.
    setSystemTime(new Date());
    db = snapshotInMemory();
  });
  afterAll(() => {
    setSystemTime();
    db.close();
  });

  test("is the same after a write as after other trips on its date", () => {
    const reader = createReaderFactory(db)("UA");
    const pairs = db
      .query(
        `SELECT departure_airport AS a, arrival_airport AS b FROM upcoming_flights
         WHERE airline = 'UA' AND departure_airport <> arrival_airport
         GROUP BY 1, 2 ORDER BY COUNT(*) DESC, 1, 2 LIMIT 12`
      )
      .all() as { a: string; b: string }[];
    // Each busy nonstop, and trips that join two of them.
    const trips = pairs.flatMap(({ a, b }, i) => [
      [a, b],
      [pairs[(i + 5) % pairs.length].a, b],
    ]);
    const dates = [1, 9].map((n) =>
      new Date(Date.now() + n * DAY_SEC * 1000).toISOString().slice(0, 10)
    );
    const plan = ([from, to]: string[], date: string) =>
      JSON.stringify(
        planRoute(reader, from, to, {
          maxStops: 2,
          targetDateUnix: flightDateWindow(date)!.mid,
          storedNo: plannerStoredNo(AIRLINES.UA, reader),
        })
      );
    // Changes nothing, and counts as a write.
    const write = db.query(
      "UPDATE upcoming_flights SET id = id WHERE id = (SELECT MIN(id) FROM upcoming_flights)"
    );
    let offered = 0;
    for (const date of dates) {
      const alone = trips.map((trip) => {
        write.run();
        return plan(trip, date);
      });
      write.run();
      const after = trips.toReversed().map((trip) => plan(trip, date));
      expect(after.toReversed()).toEqual(alone);
      offered += alone.filter((p) => !p.startsWith('{"itineraries":[]')).length;
    }
    expect(offered).toBeGreaterThan(0);
  });

  test("the whole schedule holds the rows of each flight's own read", () => {
    const reader = createReaderFactory(db)("UA");
    const whole = Map.groupBy(reader.getStarlinkEdgeRows(), (r) => r.flight_number);
    expect(whole.size).toBeGreaterThan(0);
    for (const [flight, rows] of [...whole].slice(0, 150)) {
      const own = reader
        .getFlightAssignments([flight], 0, Number.MAX_SAFE_INTEGER)
        .sort((a, b) => a.id - b.id)
        .map((r) => ({
          flight_number: r.flight_number,
          departure_airport: r.departure_airport,
          arrival_airport: r.arrival_airport,
          departure_time: r.departure_time,
          last_updated: r.last_updated,
          fleet: r.fleet,
          aircraft_type: r.aircraft_type,
          verified_wifi: r.verified_wifi,
          settled_negative: r.settled_negative,
          shop_exit: r.shop_exit ?? 0,
        }));
      expect(rows as unknown[]).toEqual(own);
    }
  });
});

test("two rows of one departure come in the order they were stored", () => {
  const db = makeFreshDb();
  const now = Math.floor(Date.now() / 1000);
  for (const t of ["N702UA", "N701UA"]) {
    addPlane(db, t, "Starlink", { aircraft: `Plane ${t}` });
    addFlight(db, t, "UA500", "ORD", now + 3600, { lastUpdated: now });
  }
  // A tie on the read's time goes to the first (newestPerDeparture).
  const rows = createReaderFactory(db)("UA").getStarlinkEdgeRows();
  expect(rows.map((r) => r.aircraft_type)).toEqual(["Plane N702UA", "Plane N701UA"]);
  db.close();
});

test("sightings asked for some departures are those of the whole read", () => {
  const db = makeFreshDb();
  const now = Math.floor(Date.now() / 1000);
  const next = numbers(7);
  const tails = Array.from({ length: 12 }, (_, i) => `N${701 + i}UA`);
  for (const t of tails) {
    addPlane(db, t, "Starlink", { aircraft: "Boeing 737-900" });
    addFleet(db, t, "confirmed", { aircraftType: "Boeing 737-924ER" });
  }
  const log = db.query(
    `INSERT OR IGNORE INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, 'DEN', ?, 1, ?, ?, ?, ?)`
  );
  for (let i = 0; i < 120; i++) {
    const flight = `UA${100 + Math.floor(next() * 30)}`;
    const departs = now + (2 + Math.floor(next() * 40)) * 3600;
    const seen = now - Math.floor(next() * 5) * 600;
    const from = next() < 0.5 ? "ORD" : "SFO";
    const date = new Date(departs * 1000).toISOString().slice(0, 10);
    const tail = tails[Math.floor(next() * tails.length)];
    log.run(flight, date, from, tail, departs, departs + 7200, seen, seen);
  }
  const reader = createReaderFactory(db)("UA");
  const [start, end] = [now, now + 2 * DAY_SEC];
  const all = reader.getListedSightingsBetween(start, end);
  const fromOrd = (r: { departure_airport: string }) => r.departure_airport === "ORD";
  expect(all.some(fromOrd)).toBe(true);
  expect(all.every(fromOrd)).toBe(false);
  expect(reader.getListedSightingsBetween(start, end, fromOrd)).toEqual(all.filter(fromOrd));
  expect(reader.getListedSightingsBetween(start, end, () => true)).toEqual(all);
  expect(reader.getListedSightingsBetween(start, end, () => false)).toEqual([]);
  db.close();
});

describe("the planes that a dated plan reads", () => {
  let db: Database;
  const now = Math.floor(Date.parse("2026-12-28T11:00:00Z") / 1000);
  const dates = ["2026-12-27", "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31"];
  const listed = Array.from({ length: 12 }, (_, i) => `N${701 + i}UA`);
  const unlisted = Array.from({ length: 12 }, (_, i) => `N${801 + i}UA`);
  const schedule = (tail: string, flight: string, from: string, to: string, departs: number) =>
    addFlight(db, tail, flight, from, departs, { arrivalAirport: to, lastUpdated: now - 3600 });
  const log = (
    tail: string,
    flight: string,
    from: string,
    to: string,
    departs: number,
    seen: number,
    withdrawn: number | null = null
  ) =>
    db
      .query(
        `INSERT OR IGNORE INTO flight_assignment_log
           (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
            starlink, departure_time, arrival_time, first_seen, last_seen, withdrawn_at)
         VALUES ('UA', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`
      )
      .run(
        flight,
        departureLocalDate(from, departs),
        from,
        to,
        tail,
        departs,
        departs + 7200,
        seen,
        seen,
        withdrawn
      );

  beforeAll(() => {
    setSystemTime(new Date(now * 1000));
    db = makeFreshDb();
    for (const [i, t] of listed.entries()) {
      addPlane(db, t, i % 4 === 0 ? "Viasat" : i % 4 === 1 ? null : "Starlink");
      addFleet(db, t, i % 4 === 0 ? "negative" : "confirmed");
      db.query("UPDATE starlink_planes SET last_flight_check = ? WHERE TailNumber = ?").run(
        now - 3600,
        t
      );
    }
    for (const [i, t] of unlisted.entries()) {
      addFleet(db, t, i % 3 === 0 ? null : "negative", { verifiedWifi: i % 3 ? "Viasat" : null });
    }
  });
  afterAll(() => {
    setSystemTime();
    db.close();
  });

  test("are those of reads made for every flight", () => {
    const next = numbers(11);
    const pick = <T>(of: readonly T[]) => of[Math.floor(next() * of.length)];
    // Zones on both sides of the date line, one airport with no zone known.
    const airports = ["ORD", "DEN", "HNL", "GUM", "SYD", "LHR", "QQQ"];
    const spellings = ["UA", "UAL", "SKW"];
    for (let i = 0; i < 900; i++) {
      const flight = `${pick(spellings)}${100 + Math.floor(next() * 160)}`;
      const [from, via, to] = [pick(airports), pick(airports), pick(airports)];
      const departs = now + Math.floor((next() * 132 - 40) * 4) * 900;
      const kind = next();
      if (kind < 0.35) schedule(pick(listed), flight, from, via, departs);
      else if (kind < 0.6) {
        // A through flight, which joins two dates where it passes midnight. Each
        // leg may be held in its own spelling, by the schedule or by the log.
        const tail = pick(listed);
        const later = pick(spellings) + flight.slice(-3);
        if (next() < 0.5) schedule(tail, flight, from, via, departs);
        else log(tail, flight, from, via, departs, now - 600);
        if (next() < 0.5) schedule(tail, later, via, to, departs + 4 * 3600);
        else log(tail, later, via, to, departs + 4 * 3600, now - 600);
      } else {
        const tail = pick(kind < 0.75 ? listed : unlisted);
        const seen = now - Math.floor(next() * 30) * 600;
        log(tail, flight, from, via, departs, seen, next() < 0.1 ? now - 300 : null);
      }
    }
    const reader = createReaderFactory(db)("UA");
    const every = { has: () => true } as unknown as ReadonlySet<string>;
    const asksAll = {
      ...reader,
      // Its own kept answers, or the second reader would be given the first's.
      untilWrite: <T>(_: string, read: () => T) => read(),
      getHeldFlightNumbers: () => ({
        scheduled: every,
        sighted: every,
        onDate: every,
        logged: every,
      }),
    };
    const spared = plannerStoredNo(AIRLINES.UA, reader);
    const whole = plannerStoredNo(AIRLINES.UA, asksAll);
    const answers = { planes: 0, none: 0 };
    for (const date of dates) {
      for (let n = 100; n < 262; n++) {
        const answer = whole(`UA${n}`, date, now);
        expect(spared(`UA${n}`, date, now)).toEqual(answer);
        answers[answer ? "planes" : "none"]++;
      }
    }
    expect(answers.planes).toBeGreaterThan(50);
    expect(answers.none).toBeGreaterThan(50);
  });

  test("are not looked for where a flight has rows for other days alone", () => {
    const reader = createReaderFactory(db)("UA");
    const noon = Date.parse("2026-12-29T18:00:00Z") / 1000;
    for (let n = 900; n < 950; n++) {
      schedule(listed[2], `UA${n}`, "ORD", "DEN", noon - DAY_SEC);
      schedule(listed[3], `UA${n}`, "ORD", "DEN", noon + DAY_SEC);
    }
    schedule(listed[4], "UA950", "ORD", "DEN", noon);
    const storedNo = plannerStoredNo(AIRLINES.UA, reader);
    expect(storedNo("UA950", "2026-12-29", now)).toHaveLength(1);
    const real = db.query.bind(db);
    let reads = 0;
    db.query = ((sql: string) => {
      reads++;
      return real(sql);
    }) as typeof db.query;
    try {
      for (let n = 900; n < 950; n++) expect(storedNo(`UA${n}`, "2026-12-29", now)).toBeNull();
    } finally {
      db.query = real;
    }
    expect(reads).toBe(0);
  });
});
