/**
 * The odds of a number that United gave to another route: the figure its page
 * and the answers without a route state is that of the route it flies now, not
 * of both together (askedLegs). The page has named only the new one since
 * tests/moved-numbers-left-out.test.ts.
 *
 * Seeded on a fresh database: no outside request is made.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { predictLeg, predictLegOrFlight } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf, jsonOf, makeFreshDb, mcpTool, readableText } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
const MIDNIGHT = Date.parse("2027-01-04T00:00:00Z") / 1000;
const NOW = MIDNIGHT + 23 * HOUR;
const at = (n: number, hour: number) => MIDNIGHT + n * DAY + hour * HOUR;
const date = (n: number) => new Date(at(n, 0) * 1000).toISOString().slice(0, 10);

const FN = "UA2220";
const OLD = "SFO-ORD";
const NEW = "PHX-DFW";
const STARLINK = "N111UA";
const WITHOUT = ["N222UA", "N223UA", "N224UA"];
const PAIRS = ["DEN-BOI", "ORD-LGA", "IAH-MSY", "EWR-BOS", "SFO-GEG", "LGA-CLT", "MSY-MCO"];
const MOVED = `${FN} looks like one of them. These odds may be for its old route.`;

let db: Database;
let now = NOW;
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
    WITHOUT.includes(tail) ? 0 : 1,
    dep,
    dep + 3 * HOUR,
    dep - DAY,
    dep
  );
}

/** The route cache has the pair since `from` and saw it last at `last`. */
function cached(pair: string, from: number, last: number) {
  const [origin, destination] = pair.split("-");
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, ?, ?, ?, 5)`
  ).run(FN, origin, destination, 3 * HOUR, from, last);
}

/** Ten days of 330 other numbers, a third of them on other routes from day `move`. */
function network(move: number | null) {
  db.transaction(() => {
    for (let d = -7; d <= 2; d++)
      for (let n = 0; n < 330; n++) {
        const moved = move !== null && d >= move && n % 3 === 0;
        log(`UA${3300 + n}`, PAIRS[(n + (moved ? 3 : 0)) % PAIRS.length], at(d, 19), "N333UA");
      }
  })();
}

/** The number on its old route up to day `-1 - days`, and on the new one since. */
function movedFor(days: number) {
  for (let d = -7; d < -days; d++) log(FN, OLD, at(d, 17), STARLINK);
  for (let d = 0; d < days; d++) log(FN, NEW, at(-d, 14), WITHOUT[d % WITHOUT.length]);
  cached(OLD, at(-30, 17), at(-days - 1, 17));
  cached(NEW, at(1 - days, 14), at(0, 14));
}

function setNow(sec: number) {
  now = sec;
  setSystemTime(new Date(sec * 1000));
}

const legOdds = (pair: string) => {
  const [from, to] = pair.split("-");
  const odds = predictLeg(reader(), FN, from, to, now);
  if (!odds) throw new Error(`no odds on ${pair}`);
  return odds;
};
const pct = (p: number) => `${Math.round(p * 100)}%`;
const get = async (path: string) => {
  const html = (await bodyOf(createApp(db), path, UA)).text;
  return {
    text: readableText(html),
    title: html.match(/<title>(.*?)<\/title>/)?.[1] ?? "",
    description: html.match(/<meta name="description" content="(.*?)"/)?.[1] ?? "",
  };
};

afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
});
beforeEach(() => {
  setNow(NOW);
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  const add = (tail: string, aircraftType: string, on: boolean) => {
    if (on) addPlane(db, tail, "Starlink", { aircraft: aircraftType });
    addFleet(db, tail, on ? "confirmed" : "negative", { aircraftType });
  };
  add(STARLINK, "Airbus A321-271NX", true);
  add("N333UA", "Embraer E175LR", true);
  // One 737-900 of four has Starlink: the share a leg with few departures gets.
  add("N225UA", "Boeing 737-924", true);
  for (const tail of WITHOUT) add(tail, "Boeing 737-924", false);
});

describe("a number that a move has left one route", () => {
  test("has that route's odds on its page and in every answer without a route", async () => {
    network(-2);
    movedFor(3);
    const own = legOdds(NEW);
    expect(own.basis).toBe("leg_history");
    expect(own.n_observations).toBe(3);
    expect(legOdds(OLD).probability).toBeGreaterThan(own.probability + 0.4);

    const app = createApp(db);
    const api = await jsonOf(app, `/api/predict-flight?flight_number=${FN}`, UA);
    expect(api.probability).toBeCloseTo(own.probability, 10);
    expect(api.n_observations).toBe(3);

    const page = await get(`/check-flight/${FN}`);
    expect(page.title).toContain("PHX → DFW");
    for (const words of [page.text, page.description]) {
      expect(words).toContain(
        `United Airlines flight ${FN} from PHX to DFW has about ${pct(own.probability)} Starlink odds`
      );
    }
    const dated = await get(`/check-flight/${FN}/${date(5)}`);
    expect(dated.text).toContain(`Based on the aircraft on 3 recent ${FN} flights.`);
    expect(page.text).not.toContain(MOVED);

    const predict = await mcpTool(app, UA, "predict_flight_starlink", { flight_number: FN });
    expect(predict.text).toContain(`${pct(own.probability)} Starlink probability`);

    // A date's answer is that of the same date asked with the route.
    const [origin, destination] = NEW.split("-");
    const ask = `flight_number=${FN}&date=${date(5)}`;
    const leg = `origin=${origin}&destination=${destination}`;
    const [bare, onRoute] = [
      await jsonOf(app, `/api/check-any-flight?${ask}`, HUB),
      await jsonOf(app, `/api/check-any-flight?${ask}&${leg}`, HUB),
    ];
    expect(bare.probability).toBeGreaterThan(0);
    expect(bare.probability).toBe(onRoute.probability);
  });

  test("with one departure on it, has the share of the aircraft that flew it", async () => {
    network(0);
    movedFor(1);
    const own = legOdds(NEW);
    expect(own.basis).toBe("leg_type_share");
    const shown = predictLegOrFlight(reader(), FN, null, null, now);
    expect(shown.probability).toBe(own.probability);
    expect(shown.n_observations).toBe(1);
    expect(shown.confidence).toBe("low");
    const dated = await get(`/check-flight/${FN}/${date(5)}`);
    expect(dated.text).toContain(`Based on the aircraft on 1 recent ${FN} flight.`);
  });

  test("with one departure on each of two routes, has the share of the aircraft on both", async () => {
    network(0);
    movedFor(1);
    log(FN, "DFW-MCI", at(0, 20), WITHOUT[1]);
    db.query(
      `INSERT INTO starlink_verification_log
         (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, airline)
       VALUES (?, 'united', ?, 1, 'Starlink', ?, 'UA')`
    ).run(STARLINK, at(-3, 12), FN);
    const shown = predictLegOrFlight(reader(), FN, null, null, now);
    expect(shown.n_observations).toBe(2);
    expect(shown.confidence).toBe("low");
    expect(shown.probability).toBeLessThan(legOdds(OLD).probability - 0.4);
  });

  test("keeps them once the log can no longer show the move", () => {
    network(-2);
    movedFor(3);
    setNow(NOW + 3 * DAY);
    // The log's week, as its prune leaves it.
    db.query("DELETE FROM flight_assignment_log WHERE dep_date < ?").run(date(-4));
    for (let d = 1; d <= 3; d++) log(FN, NEW, at(d, 14), WITHOUT[d % WITHOUT.length]);
    expect(
      reader()
        .getAllFlightLegs()
        .some((l) => l.departure_airport === "SFO")
    ).toBe(true);
    expect(predictLegOrFlight(reader(), FN, null, null, now).probability).toBe(
      legOdds(NEW).probability
    );
  });

  test("asked from one airport, has the odds of the route that starts there", async () => {
    network(-2);
    movedFor(3);
    const from = (origin: string) =>
      predictLegOrFlight(reader(), FN, origin, null, now).probability;
    expect(from("PHX")).toBe(legOdds(NEW).probability);
    expect(from("SFO")).toBe(legOdds(OLD).probability);
    expect((await get(`/check-flight/${FN}?origin=SFO`)).text).toContain(MOVED);
  });
});

describe("a number that has left every route we hold", () => {
  test("keeps its odds, and its page says that they may be for the old one", async () => {
    network(-1);
    for (let d = -7; d < -1; d++) log(FN, OLD, at(d, 17), STARLINK);
    cached(OLD, at(-30, 17), at(-2, 17));
    expect((await get(`/check-flight/${FN}`)).text).not.toContain(MOVED);
    db.query(
      `INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen, origin, destination)
       VALUES (?, ?, ?, ?, 'PHX', 'DFW')`
    ).run(FN, WITHOUT[0], at(0, 14), at(0, 16));
    expect(predictLegOrFlight(reader(), FN, null, null, now).probability).toBe(
      legOdds(OLD).probability
    );
    expect((await get(`/check-flight/${FN}`)).text).toContain(MOVED);
  });
});

test("a number that flies two routes in a week with no move keeps the odds of both", async () => {
  network(null);
  for (let d = -7; d < 0; d++) {
    log(FN, OLD, at(d, 14), STARLINK);
    log(FN, "ORD-BOS", at(d, 20), WITHOUT[0]);
  }
  const both = predictLegOrFlight(reader(), FN, null, null, now);
  expect(both.n_observations).toBe(14);
  expect(both.probability).toBeLessThan(legOdds(OLD).probability);
  expect(both.probability).toBeGreaterThan(legOdds("ORD-BOS").probability);
});
