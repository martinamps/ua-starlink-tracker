/**
 * A number that United gave to another route, asked about by date. The
 * assistants' table of alternatives names the route it flies then, not one it
 * has left (pairsOnDate), and a flight that left before the day of the move
 * keeps the odds of the route it flew (askedLegs).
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
import { pairsOnDate, predictLeg, predictLegOrFlight } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf, jsonOf, makeFreshDb, mcpTool, readableText } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
const MIDNIGHT = Date.parse("2027-01-04T00:00:00Z") / 1000;
const at = (n: number, hour: number) => MIDNIGHT + n * DAY + hour * HOUR;
const date = (n: number) => new Date(at(n, 0) * 1000).toISOString().slice(0, 10);

/** A new number for each test: the routes found for one are kept for an hour. */
let FN = "UA2220";
let tests = 0;
const OLD = "SFO-ORD";
const NEW = "PHX-DFW";
/** Leaves from where the old one lands, so the two could be one through flight. */
const ONWARD = "ORD-MSP";
const STARLINK = "N111UA";
const PLAIN = "N222UA";
const PAIRS = ["DEN-BOI", "ORD-LGA", "IAH-MSY", "EWR-BOS", "SFO-GEG", "LGA-CLT", "MSY-MCO"];

let db: Database;
let now: number;
const reader = () => createReaderFactory(db)("UA");

function setNow(sec: number) {
  now = sec;
  setSystemTime(new Date(sec * 1000));
}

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
    dep + 3 * HOUR,
    dep - DAY,
    Math.min(dep, now)
  );
}

function cached(pair: string, from: number, last: number) {
  const [origin, destination] = pair.split("-");
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, ?, ?, ?, 5)`
  ).run(FN, origin, destination, 3 * HOUR, from, last);
}

/** The plane seen in the air on the pair: a flight the log may hold no plane for. */
function sighted(pair: string, dep: number, tail: string) {
  const [origin, destination] = pair.split("-");
  const landed = dep + 3 * HOUR;
  db.query(
    `INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(FN, tail, dep, landed, origin, destination, landed);
}

/** What FR24's list for the number holds, which reaches a day past the date asked. */
function fr24Lists(...rows: Array<[pair: string, dep: number]>) {
  setRouteFetcher(async () =>
    rows.map(([pair, dep]) => {
      const [origin, destination] = pair.split("-");
      return { origin, destination, departure_time: dep, duration_sec: 3 * HOUR };
    })
  );
}

/** Days of 330 other numbers, a third of them on other routes from today, day 0. */
function network(moves = true) {
  db.transaction(() => {
    for (let d = -7; d <= 2; d++)
      for (let n = 0; n < 330; n++) {
        const moved = moves && d >= 0 && n % 3 === 0;
        log(`UA${3300 + n}`, PAIRS[(n + (moved ? 3 : 0)) % PAIRS.length], at(d, 19), "N333UA");
      }
  })();
}

/** Flown on the old route until yesterday, on `tail`. */
function flownOnOld(tail: string) {
  for (let d = -7; d < 0; d++) log(FN, OLD, at(d, 17), tail);
  cached(OLD, at(-30, 17), at(-1, 17));
}

/** The person's own rows in the assistants' table: its routes, in order. */
const ownRoutes = (text: string) =>
  [...text.matchAll(/^\| (\S+)→(\S+) \| \S+ \| direct — your flight/gm)].map(
    ([, from, to]) => `${from}-${to}`
  );
const unsure = (pair: string) =>
  `${pair.replace("-", "→")} is based on last seen route — confirm the flight still flies it.`;
const predict = async (args: Record<string, unknown> = {}) =>
  (await mcpTool(createApp(db), UA, "predict_flight_starlink", { flight_number: FN, ...args }))
    .text;
const check = async (on: string) =>
  (await mcpTool(createApp(db), UA, "check_flight", { flight_number: FN, date: on })).text;

afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
});
beforeEach(() => {
  tests += 1;
  FN = `UA${2220 + tests}`;
  setNow(at(0, 23));
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  const add = (tail: string, aircraftType: string, on: boolean) => {
    if (on) addPlane(db, tail, "Starlink", { aircraft: aircraftType });
    addFleet(db, tail, on ? "confirmed" : "negative", { aircraftType });
  };
  add(STARLINK, "Airbus A321-271NX", true);
  add("N333UA", "Embraer E175LR", true);
  // No 757 has Starlink: the odds of a flight on one are low enough for the table.
  add(PLAIN, "Boeing 757-224", false);
});

describe("the assistants' table for a number that moved", () => {
  test("names the route it flies now, and not the one it left", async () => {
    network();
    flownOnOld(PLAIN);
    log(FN, NEW, at(0, 14), PLAIN);
    cached(NEW, at(-2, 14), at(0, 14));
    for (const text of [
      await predict(),
      await predict({ date: date(5) }),
      await check(date(1)),
      await check(date(5)),
    ]) {
      expect(ownRoutes(text)).toEqual([NEW]);
      expect(text).not.toContain("based on last seen route");
    }
  });

  test("names the new one where only the flight log holds it", async () => {
    network();
    flownOnOld(PLAIN);
    log(FN, NEW, at(0, 14), PLAIN);
    expect(ownRoutes(await predict())).toEqual([NEW]);
    // Also once the route cache's week is over for the old one.
    db.query("UPDATE flight_routes SET last_seen_at = ?").run(at(-8, 17));
    expect(ownRoutes(await predict({ date: date(5) }))).toEqual([NEW]);
  });

  test("leaves out a route that connects with the new one, as its odds do", async () => {
    network();
    flownOnOld(PLAIN);
    log(FN, ONWARD, at(0, 14), PLAIN);
    cached(ONWARD, at(-2, 14), at(0, 14));
    expect(ownRoutes(await predict())).toEqual([ONWARD]);
  });

  test("keeps both halves of a flight still seen on one it had", async () => {
    network();
    flownOnOld(PLAIN);
    log(FN, OLD, at(0, 14), PLAIN);
    log(FN, ONWARD, at(0, 19), PLAIN);
    cached(ONWARD, at(-2, 19), at(0, 19));
    expect(ownRoutes(await predict()).sort()).toEqual([ONWARD, OLD]);
  });

  test("with no word of it since, keeps its route and says to confirm it", async () => {
    network();
    flownOnOld(PLAIN);
    for (const text of [await predict(), await predict({ date: date(5) }), await check(date(5))]) {
      expect(ownRoutes(text)).toEqual([OLD]);
      expect(text).toContain(unsure(OLD));
    }
  });

  test("asked the day before the move, names each date's own route", async () => {
    setNow(at(-1, 23));
    network();
    flownOnOld(PLAIN);
    log(FN, NEW, at(0, 14), PLAIN);
    cached(NEW, at(-2, 14), at(-1, 14));
    expect(ownRoutes(await check(date(-1)))).toEqual([OLD]);
    expect(ownRoutes(await check(date(4)))).toEqual([NEW]);
    expect(ownRoutes(await predict({ date: date(4) }))).toEqual([NEW]);
  });

  test("asked with no date the day before the move, names today's route", async () => {
    setNow(at(-1, 23));
    network();
    flownOnOld(PLAIN);
    log(FN, NEW, at(0, 14), PLAIN);
    cached(NEW, at(-2, 14), at(-1, 14));
    expect(ownRoutes(await predict())).toEqual([OLD]);
  });

  test("for a date before the move, finds the old route where the cache has lost it", async () => {
    setNow(at(-1, 23));
    network();
    flownOnOld(PLAIN);
    db.query("DELETE FROM flight_routes").run();
    cached(NEW, at(-2, 14), at(-1, 14));
    log(FN, NEW, at(0, 14), PLAIN);
    expect(ownRoutes(await check(date(-1)))).toEqual([OLD]);
  });

  test("asked on the route it left, says to confirm it", async () => {
    network();
    flownOnOld(PLAIN);
    log(FN, NEW, at(0, 14), PLAIN);
    cached(NEW, at(-2, 14), at(0, 14));
    const args = { flight_number: FN, date: date(5), origin: "SFO", destination: "ORD" };
    const { text } = await mcpTool(createApp(db), UA, "check_flight", args);
    expect(ownRoutes(text)).toEqual([OLD]);
    expect(text).toContain(unsure(OLD));
  });

  test("follows what is known of the move within the hour an answer is kept", async () => {
    network();
    flownOnOld(PLAIN);
    expect(ownRoutes(await predict())).toEqual([OLD]);
    log(FN, NEW, at(0, 23.1), PLAIN);
    setNow(at(0, 23) + 20 * 60);
    // The odds are read afresh every 15 minutes, by a reader of their own.
    expect(ownRoutes(await predict())).toEqual([NEW]);
  });

  test("asked with no date the day before, finds today's route where the cache has lost it", () => {
    setNow(at(-1, 23));
    network();
    flownOnOld(PLAIN);
    log(FN, NEW, at(0, 14), PLAIN);
    expect(pairsOnDate(reader(), FN, [NEW], null, now)).toEqual([OLD]);
  });

  test("of the routes FR24 lists around the date, leaves out one from before the move", async () => {
    network();
    flownOnOld(PLAIN);
    log(FN, NEW, at(0, 14), PLAIN);
    db.query("DELETE FROM flight_routes").run();
    fr24Lists([OLD, at(-1, 17)], [NEW, at(1, 14)]);
    expect(ownRoutes(await predict())).toEqual([NEW]);
  });

  test("keeps a route FR24 lists for the date itself, with nothing to confirm", async () => {
    network();
    flownOnOld(PLAIN);
    log(FN, NEW, at(0, 14), PLAIN);
    db.query("DELETE FROM flight_routes").run();
    fr24Lists([OLD, at(5, 17)], [NEW, at(4, 14)]);
    const text = await predict({ date: date(5) });
    expect(ownRoutes(text).sort()).toEqual([NEW, OLD]);
    expect(text).not.toContain("based on last seen route");
  });

  test("a plane that turned back names no route", async () => {
    network();
    flownOnOld(PLAIN);
    db.query(
      `INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen, origin, destination)
       VALUES (?, ?, ?, ?, 'SFO', 'SFO')`
    ).run(FN, PLAIN, at(0, 17), at(0, 18));
    const text = await predict({ date: date(4) });
    expect(ownRoutes(text)).toEqual([OLD]);
    expect(text).toContain(unsure(OLD));
  });

  test("changes nothing where the airline moved no numbers", async () => {
    network(false);
    flownOnOld(PLAIN);
    log(FN, NEW, at(0, 14), PLAIN);
    cached(NEW, at(-2, 14), at(0, 14));
    const held = [OLD, NEW];
    for (const on of [null, date(-1), date(0), date(5)])
      expect(pairsOnDate(reader(), FN, held, on, now)).toEqual(held);
    const text = await predict();
    expect(ownRoutes(text).sort()).toEqual([NEW, OLD]);
    expect(text).not.toContain("based on last seen route");
  });
});

describe("once the log's week no longer shows the move", () => {
  const STAYED = "DEN-SEA";
  /** `days` after the move, with the log pruned as it is every day. */
  const daysAfter = (days: number) => {
    setNow(at(days, 12));
    pruneAssignmentLog(db, now);
  };

  test("still leaves out the route of a number that has only new ones", async () => {
    network();
    flownOnOld(PLAIN);
    for (const d of [0, 2, 4]) log(FN, NEW, at(d, 14), PLAIN);
    cached(NEW, at(-2, 14), at(4, 14));
    daysAfter(5);
    for (const text of [await predict(), await predict({ date: date(9) }), await check(date(9))])
      expect(ownRoutes(text)).toEqual([NEW]);
  });

  test("still leaves out the route of a number that kept another one", async () => {
    network();
    flownOnOld(PLAIN);
    for (const d of [-3, -1, 0, 2, 4]) log(FN, STAYED, at(d, 20), PLAIN);
    cached(STAYED, at(-30, 20), at(4, 20));
    daysAfter(5);
    for (const text of [await predict(), await predict({ date: date(9) }), await check(date(9))]) {
      expect(ownRoutes(text)).toEqual([STAYED]);
      expect(text).not.toContain("based on last seen route");
    }
  });

  test("still asks to confirm a route we have no word of since", async () => {
    network();
    flownOnOld(PLAIN);
    daysAfter(5);
    const text = await predict({ date: date(9) });
    expect(ownRoutes(text)).toEqual([OLD]);
    expect(text).toContain(unsure(OLD));
  });

  test("of its new routes, leaves out one it flew only on the day of the move", () => {
    network();
    flownOnOld(PLAIN);
    log(FN, "DEN-JAX", at(0, 14), PLAIN);
    for (let d = 1; d <= 12; d++) log(FN, NEW, at(d, 14), PLAIN);
    const on = (held: string[], day = 15) => pairsOnDate(reader(), FN, held, date(day), now);
    daysAfter(3);
    // A weekday it hasn't flown on since: one it has says more (fliesInstead).
    expect(on([NEW], 17)).toEqual([NEW, "DEN-JAX"]);
    daysAfter(12);
    expect(on([NEW])).toEqual([NEW]);
    // Where none of them is held, all the ones known since the move.
    expect(on([OLD]).toSorted()).toEqual(["DEN-JAX", NEW]);
  });

  test("under odds for a weekday's own route, names that route with its flights since", async () => {
    network();
    flownOnOld(STARLINK);
    const weekly = "DEN-JAX";
    cached(NEW, at(0, 14), at(12, 14));
    cached(weekly, at(5, 14), at(12, 14));
    for (let d = 0; d <= 12; d++) log(FN, d % 7 === 5 ? weekly : NEW, at(d, 14), STARLINK);
    daysAfter(13);
    const page = async (d: number) =>
      readableText((await bodyOf(createApp(db), `/check-flight/${FN}/${date(d)}`, UA)).text);
    // It has flown eleven times on the other one since, which the page lists.
    const text = await page(19);
    expect(text).toContain(
      "These odds rest on the 2 flights from DEN to JAX we know of since then."
    );
    expect(await page(18)).not.toContain("These odds rest on");
  });

  describe("with several routes left on a weekday, and another one flown on the rest", () => {
    const weekly = "DEN-JAX";
    /** Day 5 of each week is the weekday of the routes left, `onDay`'s. */
    const since = (onDay: (d: number) => void) => {
      network();
      flownOnOld(STARLINK);
      cached(NEW, at(0, 14), at(12, 14));
      cached(weekly, at(5, 14), at(12, 14));
      for (let d = 0; d <= 12; d++) d % 7 === 5 ? onDay(d) : log(FN, NEW, at(d, 14), STARLINK);
      daysAfter(13);
    };
    const sentence = async (d: number, query = "") =>
      readableText(
        (await bodyOf(createApp(db), `/check-flight/${FN}/${date(d)}${query}`, UA)).text
      ).match(/These odds rest on [^.]*\./)?.[0];
    const rest = (flights: string) => `These odds rest on the ${flights} we know of since then.`;

    test("names them all where one is known from a sighting alone", async () => {
      since((d) =>
        d === 5 ? sighted("MSP-SAN", at(d, 14), PLAIN) : log(FN, weekly, at(d, 14), PLAIN)
      );
      const both = rest("2 flights from DEN to JAX or from MSP to SAN");
      // Nor does an ask for an airport or a pair it doesn't fly get the count alone.
      for (const query of ["", "?origin=LGA", "?origin=SFO&destination=SFO"])
        expect(await sentence(19, query)).toBe(both);
      expect(await sentence(19, "?destination=SAN")).toBe(rest("one flight from MSP to SAN"));
      expect(await sentence(18)).toBeUndefined();
    });

    test("names them all where two of them share the airport asked for", async () => {
      since((d) => log(FN, d === 5 ? "LAS-JAX" : weekly, at(d, 14), PLAIN));
      const both = rest("2 flights from DEN to JAX or from LAS to JAX");
      // Also on a day it flies the other route, whose flights these odds leave out.
      for (const d of [18, 19]) expect(await sentence(d, "?destination=JAX")).toBe(both);
    });

    test("gives no number where the odds count two flights of a plane as one", async () => {
      since((d) => {
        log(FN, weekly, at(d, 14), PLAIN);
        log(FN, "JAX-MIA", at(d, 20), PLAIN);
      });
      // The page lists four of them.
      expect(await sentence(19)).toBe(rest("flights from DEN to JAX or from JAX to MIA"));
      expect(await sentence(19, "?origin=JAX")).toBe(rest("2 flights from JAX to MIA"));
    });
  });

  test("a flight from before it is still on the old route, one since on the new", () => {
    network();
    flownOnOld(STARLINK);
    log(FN, NEW, at(1, 14), PLAIN);
    daysAfter(12);
    const on = (day: string | null) => pairsOnDate(reader(), FN, [OLD, NEW], day, now);
    expect(on(date(-1))).toEqual([OLD]);
    for (const day of [null, date(3), date(14)]) expect(on(day)).toEqual([NEW]);
    const odds = (day: string | null) => predictLegOrFlight(reader(), FN, null, null, now, day);
    expect(odds(null).new_route_since).toBe(date(0));
    expect(odds(date(-1)).new_route_since).toBeUndefined();
  });

  test("with the next move coming, each date is read by the move before it", () => {
    db.transaction(() => {
      for (let d = -22; d <= 2; d++)
        for (let n = 0; n < 330; n++) {
          const moved = (n % 3 === 0 && d >= -15) || (n % 3 === 1 && d >= 0);
          log(`UA${3300 + n}`, PAIRS[(n + (moved ? 3 : 0)) % PAIRS.length], at(d, 19), "N333UA");
        }
    })();
    for (let d = -22; d < -15; d++) log(FN, OLD, at(d, 17), STARLINK);
    for (let d = -15; d < 0; d++) log(FN, STAYED, at(d, 20), PLAIN);
    log(FN, NEW, at(1, 14), STARLINK);
    daysAfter(-1);
    const on = (day: string | null) => pairsOnDate(reader(), FN, [OLD, STAYED, NEW], day, now);
    expect(on(date(-16))).toEqual([OLD]);
    for (const day of [null, date(-1)]) expect(on(day)).toEqual([STAYED]);
    expect(on(date(5))).toEqual([NEW]);
    const odds = (day: string | null) => predictLegOrFlight(reader(), FN, null, null, now, day);
    expect(odds(date(-1))).toEqual(odds(null));
  });

  test("is over after four weeks", () => {
    network();
    flownOnOld(PLAIN);
    log(FN, NEW, at(1, 14), PLAIN);
    daysAfter(29);
    expect(pairsOnDate(reader(), FN, [OLD, NEW], null, now)).toEqual([OLD, NEW]);
  });
});

describe("a flight that left before the day of the move", () => {
  const odds = (pair: string) => {
    const [from, to] = pair.split("-");
    const leg = predictLeg(reader(), FN, from, to, now);
    if (!leg) throw new Error(`no odds on ${pair}`);
    return leg.probability;
  };
  const from = (on: string | null, origin: string | null = null) =>
    predictLegOrFlight(reader(), FN, origin, null, now, on);

  test("keeps its route's odds in every answer, once the number flies another", async () => {
    network();
    flownOnOld(STARLINK);
    // No plane is logged for the day asked about, so odds are the answer.
    db.query("DELETE FROM flight_assignment_log WHERE flight_number = ? AND dep_date = ?").run(
      FN,
      date(-1)
    );
    log(FN, NEW, at(0, 14), PLAIN);
    expect(odds(OLD)).toBeGreaterThan(odds(NEW) + 0.4);

    const ask = `flight_number=${FN}&date=${date(-1)}`;
    const app = createApp(db);
    const own = await jsonOf(app, `/api/check-flight?${ask}`, UA);
    expect(own.prediction.probability).toBe(odds(OLD));
    expect(own.prediction).not.toHaveProperty("new_route_since");
    const any = await jsonOf(app, `/api/check-any-flight?${ask}`, HUB);
    expect(any.probability).toBe(odds(OLD));
    // The day is over: the assistants are told of its record, and no odds.
    for (const text of [await check(date(-1)), await predict({ date: date(-1) })]) {
      expect(text).toContain(`No aircraft on record for ${FN} on `);
      expect(text).not.toMatch(/\d%/);
    }

    // From the day on, and with no date, they are the new route's as before.
    for (const on of [null, date(0), date(1), date(5)])
      expect(from(on).probability).toBe(odds(NEW));
  });

  test("asked from one airport, is priced on the old route it leaves from there", () => {
    network();
    flownOnOld(STARLINK);
    log(FN, "SFO-DEN", at(0, 14), PLAIN);
    expect(from(date(0), "SFO").probability).toBe(odds("SFO-DEN"));
    expect(from(date(-1), "SFO").probability).toBe(odds(OLD));
  });

  test("keeps them where the log's week no longer holds the old route", () => {
    network();
    for (let d = -7; d < 0; d++)
      db.query(
        `INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen, origin, destination)
         VALUES (?, ?, ?, ?, 'SFO', 'ORD')`
      ).run(FN, STARLINK, at(d, 17), at(d, 20));
    log(FN, OLD, at(-9, 17), STARLINK);
    db.query(
      "INSERT INTO flown_assignments SELECT * FROM flight_assignment_log WHERE flight_number = ?"
    ).run(FN);
    db.query("DELETE FROM flight_assignment_log WHERE flight_number = ?").run(FN);
    cached(OLD, at(-30, 17), at(-1, 17));
    const before = from(null);
    expect(before.probability).toBe(odds(OLD));
    log(FN, NEW, at(0, 14), PLAIN);
    expect(from(null).probability).toBe(odds(NEW));
    expect(from(date(-1))).toEqual(before);
  });

  test("on a route being rebuilt for a new type, still gives no figure", async () => {
    addFleet(db, "N444UA", "negative", { aircraftType: "Bombardier CRJ-200LR" });
    network();
    const ask = async (on: string) =>
      jsonOf(createApp(db), `/api/check-flight?flight_number=${FN}&date=${on}`, UA);
    for (let d = -7; d < -1; d++) log(FN, "ORD-SBN", at(d, 17), "N444UA");
    cached("ORD-SBN", at(-30, 17), at(-2, 17));
    log(FN, NEW, at(0, 14), STARLINK);
    expect((await ask(date(-1))).message).toContain("CRJ450");
    expect((await ask(date(5))).message).not.toContain("CRJ450");
  });

  test("of a number we knew nowhere before, has the odds it has now", () => {
    network();
    log(FN, NEW, at(0, 14), PLAIN);
    expect(from(date(-1)).probability).toBe(from(null).probability);
    expect(from(date(-1)).n_observations).toBe(1);
  });
});
