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
import { departureLocalDate, pruneAssignmentLog } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import {
  leftSinceListed,
  numbersMoved,
  predictLeg,
  predictLegOrFlight,
} from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  jsonOf,
  legRows,
  makeFreshDb,
  mcpTool,
  readableText,
} from "./helpers";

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

/** Seen in the air on the pair, up to `hours` after it left. */
function sighted(pair: string, dep: number, tail: string, hours = 2) {
  const [from, to] = pair.split("-");
  db.query(
    `INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen, origin, destination)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(FN, tail, dep, dep + hours * HOUR, from || null, to || null);
}

describe("a number that has left every route we hold", () => {
  const MOVE = "United moved many flight numbers to other routes on Jan";
  const onLeg = "from PHX to DFW we know of since then";
  const now0 = () => predictLegOrFlight(reader(), FN, null, null, now);
  /** On its old route until yesterday, and a move yesterday. */
  const goneSinceYesterday = () => {
    network(-1);
    for (let d = -7; d < -1; d++) log(FN, OLD, at(d, 17), STARLINK);
    cached(OLD, at(-30, 17), at(-2, 17));
  };

  test("with no word of it, keeps its odds", async () => {
    goneSinceYesterday();
    expect(now0().probability).toBe(legOdds(OLD).probability);
    expect(now0().new_route_since).toBeUndefined();
    expect((await get(`/check-flight/${FN}`)).text).not.toContain("looks like one of them");
  });

  test("seen once on another, has the odds of the plane it flew there, and says so", async () => {
    goneSinceYesterday();
    const old = legOdds(OLD).probability;
    sighted(NEW, at(0, 14), WITHOUT[0]);
    const odds = now0();
    expect(odds).toMatchObject({ n_observations: 1, confidence: "low", new_route_since: date(-1) });
    expect(odds.n_planned).toBeUndefined();
    expect(odds.probability).toBeLessThan(old - 0.4);
    expect(odds.probability).toBe(legOdds(NEW).probability);

    const page = await get(`/check-flight/${FN}`);
    expect(page.text).toContain(`about ${pct(odds.probability)} Starlink odds`);
    expect(page.text).toContain(`${MOVE} 3, and ${FN} looks like one of them.`);
    expect(page.text).toContain(`These odds rest on the one flight ${onLeg}.`);
    expect(page.text).not.toContain(MOVED);
    const dated = await get(`/check-flight/${FN}/${date(5)}`);
    expect(dated.text).toContain(`Based on the aircraft on 1 recent ${FN} flight.`);
    expect(dated.text).toContain(`These odds rest on the one flight ${onLeg}.`);
    // Asked for the route it left, the odds are that route's.
    expect(predictLegOrFlight(reader(), FN, "SFO", "ORD", now).probability).toBe(old);
    expect((await get(`/check-flight/${FN}?origin=SFO&destination=ORD`)).text).toContain(MOVED);
  });

  test("on two new routes, its page says under each how few flights the odds rest on", async () => {
    goneSinceYesterday();
    log(FN, NEW, at(0, 8), WITHOUT[0]);
    log(FN, "DFW-MCI", at(0, 14), STARLINK);
    const { text } = await get(`/check-flight/${FN}`);
    expect(text).toContain("covers two flights");
    expect(text).toContain(
      "These odds rest on the one flight from PHX to DFW we know of since then."
    );
    expect(text).toContain(
      "These odds rest on the one flight from DFW to MCI we know of since then."
    );
  });

  test("on two new routes, its calendar entry has each one's odds, as its page does", async () => {
    goneSinceYesterday();
    log(FN, NEW, at(0, 8), WITHOUT[0]);
    log(FN, "DFW-MCI", at(0, 14), STARLINK);
    const path = `${FN}/${date(5)}`;
    const app = createApp(db);
    const rows = legRows((await bodyOf(app, `/check-flight/${path}`, UA)).text).map(
      (row) => /(\w{3} → \w{3}) (.*)/.exec(row)?.slice(1) ?? []
    );
    expect(rows.map(([leg]) => leg)).toEqual(["PHX → DFW", "DFW → MCI"]);
    const calendar = (await bodyOf(app, `/cal/${path}.ics`, UA)).text.replace(/\r?\n /g, "");
    expect(calendar).toContain(rows.map(([leg, words]) => `${leg}: ${words}`).join("\\n"));
  });

  test("on two new routes, an assistant and the hub get each one's odds beside the figure", async () => {
    goneSinceYesterday();
    log(FN, NEW, at(0, 8), WITHOUT[0]);
    const app = createApp(db);
    const day = { flight_number: FN, date: date(5) };
    log(FN, "DFW-MCI", at(0, 14), STARLINK);
    const rows = legRows((await bodyOf(app, `/check-flight/${FN}/${day.date}`, UA)).text).map(
      (row) => /(\w{3} → \w{3}) .*?(\d+%)/.exec(row)?.slice(1) ?? []
    );
    expect(rows.map(([leg]) => leg)).toEqual(["PHX → DFW", "DFW → MCI"]);
    const said = `${FN} covers two flights. Each has its own odds: ${rows.map((r) => r.join(" ")).join(", ")}.`;
    const hub = `/api/check-any-flight?flight_number=${FN}&date=${day.date}`;
    const answer = await jsonOf(app, hub, HUB);
    expect(answer.legs_note).toBe(said);
    expect(answer.moved_note).toContain("flight numbers to other routes");
    for (const name of ["check_flight", "predict_flight_starlink"])
      expect((await mcpTool(app, UA, name, day)).text).toContain(said);
    // Asked for one leg, the figure is that leg's.
    const leg = { ...day, origin: "DFW", destination: "MCI" };
    expect((await mcpTool(app, UA, "check_flight", leg)).text).not.toContain("its own odds");
    expect(await jsonOf(app, `${hub}&origin=DFW&destination=MCI`, HUB)).not.toHaveProperty(
      "legs_note"
    );
  });

  test("counts the planes down to fly it there, and every answer says how many", async () => {
    goneSinceYesterday();
    log(FN, NEW, at(0, 14), WITHOUT[0]);
    const flown = now0().probability;
    log(FN, NEW, at(1, 14), STARLINK);
    log(FN, NEW, at(2, 14), STARLINK);
    db.query("UPDATE flight_assignment_log SET first_seen = ? WHERE dep_date >= ?").run(
      now - DAY,
      date(1)
    );
    const odds = now0();
    expect(odds.probability).toBeGreaterThan(flown + 0.2);
    expect(odds).toMatchObject({ n_observations: 3, n_planned: 2, confidence: "low" });

    const dated = await get(`/check-flight/${FN}/${date(5)}`);
    expect(dated.text).toContain(`Based on the aircraft on 1 recent ${FN} flight and 2 upcoming.`);
    expect(dated.text).toContain(
      `These odds rest on the 3 flights ${onLeg}, 2 of them still to come.`
    );
    // The page that opens on tomorrow's yes says it of its other dates.
    const page = await get(`/check-flight/${FN}`);
    expect(page.text).toMatch(/On other dates: about \d+% Starlink odds[^.]*\. United moved many/);
    expect(page.text).toContain(
      `These odds rest on the 3 flights ${onLeg}, 2 of them still to come.`
    );

    const app = createApp(db);
    const api = await jsonOf(app, `/api/predict-flight?flight_number=${FN}`, UA);
    expect(api).toMatchObject({ n_observations: 3, n_planned: 2, new_route_since: date(-1) });
    const day = await jsonOf(app, `/api/check-flight?flight_number=${FN}&date=${date(5)}`, UA);
    expect(day.prediction).toMatchObject({ n_observations: 3, n_planned: 2 });
    const board = await jsonOf(app, "/api/route-flights?origin=PHX&destination=DFW", UA);
    const row = board.flights.find((f: { flight_number: string }) => f.flight_number === FN);
    expect(row).toMatchObject({ n_observations: 3, n_planned: 2, enough_history: false });
    const predict = await mcpTool(app, UA, "predict_flight_starlink", { flight_number: FN });
    expect(predict.text).toContain("(1 observed departure, 2 assigned · low confidence)");
    const check = await mcpTool(app, UA, "check_flight", { flight_number: FN, date: date(5) });
    expect(check.text).toContain("(1 historical obs, 2 assigned)");
  });

  test("known there only by the plane down for it, is priced on that plane", async () => {
    goneSinceYesterday();
    log(FN, NEW, at(1, 14), WITHOUT[0]);
    const odds = now0();
    expect(odds).toMatchObject({ n_observations: 1, n_planned: 1 });
    expect(odds.probability).toBeLessThan(legOdds(OLD).probability - 0.4);
    expect((await get(`/check-flight/${FN}/${date(5)}`)).text).toContain(
      `Based on the aircraft assigned to 1 upcoming ${FN} flight.`
    );
    // Nor do the check's message and the calendar call it recent.
    const app = createApp(db);
    const day = await jsonOf(app, `/api/check-flight?flight_number=${FN}&date=${date(5)}`, UA);
    const calendar = (await bodyOf(app, `/cal/${FN}/${date(5)}.ics`, UA)).text;
    for (const said of [day.message, calendar.replace(/\r?\n /g, "").replaceAll("\\,", ",")])
      expect(said).toContain(`weighted to assigned ${FN} flights (1 tracked)`);
  });

  test("counts a departure once, on the plane seen on it last, and none swapped off", () => {
    goneSinceYesterday();
    // Down for one plane and then another, and seen flying on a third.
    log(FN, NEW, at(0, 14), STARLINK);
    log(FN, NEW, at(0, 14), WITHOUT[0]);
    sighted(NEW, at(0, 14) + 900, WITHOUT[1]);
    expect(now0()).toMatchObject({ n_observations: 1, new_route_since: date(-1) });
    const flown = now0().probability;
    // Tomorrow's plane is read again without the flight.
    log(FN, NEW, at(1, 14), STARLINK);
    db.query("UPDATE flight_assignment_log SET last_seen = ? WHERE dep_date >= ?").run(
      now - 2 * HOUR,
      date(1)
    );
    expect(now0().n_planned).toBe(1);
    addFlight(db, STARLINK, "UA9", "SFO", at(1, 20), { lastUpdated: now });
    expect(now0().n_planned).toBeUndefined();
    expect(now0().probability).toBe(flown);
  });

  test("a sighting that fits two new routes is counted for both together only", () => {
    goneSinceYesterday();
    log(FN, NEW, at(0, 9), WITHOUT[0]);
    log(FN, "DFW-MCI", at(0, 14), WITHOUT[1]);
    sighted("-", at(0, 21), WITHOUT[2]);
    expect(now0().n_observations).toBe(3);
    expect(legOdds(NEW).n_observations).toBe(1);
  });

  test("three departures there stand alone, with no word of the move", async () => {
    network(-2);
    movedFor(3);
    log(FN, NEW, at(1, 14), STARLINK);
    const odds = now0();
    expect(odds).toMatchObject({ n_observations: 4, n_planned: 1, new_route_since: date(-2) });
    expect(legOdds(NEW).basis).toBe("leg_history");
    expect((await get(`/check-flight/${FN}`)).text).not.toContain("looks like one of them");
  });

  test("an old route that connects with the new one doesn't weigh on it", () => {
    goneSinceYesterday();
    log(FN, "ORD-BOS", at(0, 20), WITHOUT[0]);
    expect(now0().n_observations).toBe(1);
    expect(now0().probability).toBe(legOdds("ORD-BOS").probability);
  });

  test("a route it had in the route cache alone is no new one", () => {
    goneSinceYesterday();
    cached(NEW, at(-40, 14), at(-10, 14));
    sighted(NEW, at(0, 14), WITHOUT[0]);
    expect(now0().new_route_since).toBeUndefined();
  });

  test("a route it flew in an older timetable and got back is new again", async () => {
    goneSinceYesterday();
    // First held in summer; the flight since the move stamps the same row.
    cached(NEW, at(-150, 14), at(0, 14));
    log(FN, NEW, at(0, 14), WITHOUT[0]);
    expect(now0()).toMatchObject({ n_observations: 1, new_route_since: date(-1) });
    expect((await get(`/check-flight/${FN}`)).text).toContain(
      `These odds rest on the one flight ${onLeg}.`
    );
    // Back on the route that the move took from it, it is priced as any other.
    log(FN, OLD, at(1, 17), STARLINK);
    expect(now0().new_route_since).toBeUndefined();
  });

  test("a route it was seen on just before the move is not, though only the cache names it", () => {
    goneSinceYesterday();
    cached(NEW, at(-150, 14), at(0, 14));
    log(FN, NEW, at(0, 14), WITHOUT[0]);
    // At an airport that its other route doesn't have.
    sighted("-DFW", at(-4, 14), WITHOUT[1]);
    expect(now0().new_route_since).toBeUndefined();
  });

  test("a sighting that fits its other route too is no word of this one", () => {
    goneSinceYesterday();
    const sameOrigin = "SFO-DFW";
    cached(sameOrigin, at(-150, 14), at(0, 14));
    log(FN, sameOrigin, at(0, 14), WITHOUT[0]);
    sighted("SFO-", at(-4, 17), STARLINK);
    expect(now0().new_route_since).toBe(date(-1));
  });

  test("with no flight known from just before, the cache's routes stand", () => {
    network(-1);
    cached(OLD, at(-150, 17), at(-4, 17));
    cached(NEW, at(-150, 14), at(0, 14));
    log(FN, NEW, at(0, 14), WITHOUT[0]);
    expect(now0().new_route_since).toBeUndefined();
  });

  test("a number that kept its route keeps its odds, whatever else it flew", () => {
    network(-1);
    for (let d = -7; d <= 0; d++) log(FN, OLD, at(d, 17), STARLINK);
    cached(OLD, at(-30, 17), at(0, 17));
    const kept = now0();
    expect(kept.n_observations).toBe(8);
    log(FN, NEW, at(1, 14), WITHOUT[0]);
    expect(now0()).toMatchObject({ probability: kept.probability, n_observations: 8 });
    expect(now0().new_route_since).toBeUndefined();
  });

  test("seen elsewhere only on a plane its odds don't count, keeps its odds", async () => {
    goneSinceYesterday();
    const before = now0();
    sighted(NEW, at(0, 14), "N999ZZ");
    expect(now0()).toMatchObject({ probability: before.probability, n_observations: 6 });
    // A small plane under a mainline number is a ferry, not its flight.
    sighted(NEW, at(0, 18), "N333UA");
    expect(now0().n_observations).toBe(6);
    const page = await get(`/check-flight/${FN}/${date(5)}`);
    expect(page.text).not.toContain("We haven't seen");
    expect(page.text).toContain(MOVED);
  });

  test("asked for a pair it doesn't fly, the sentence names no such route", async () => {
    goneSinceYesterday();
    sighted(NEW, at(0, 14), WITHOUT[0]);
    const { text } = await get(`/check-flight/${FN}/${date(5)}?origin=SFO&destination=SFO`);
    expect(text).toContain("These odds rest on the one flight we know of since then.");
  });

  test("one seen since at an airport of its old route alone has not left it", () => {
    goneSinceYesterday();
    sighted("SFO-", at(0, 17), STARLINK);
    expect(now0().new_route_since).toBeUndefined();
  });
});

describe("before a move, with odds that are still the old route's", () => {
  const OTHERS: ReadonlyArray<[string, string]> = [
    ["UA1901", OLD],
    ["UA1902", NEW],
  ];
  const better = (pair: string) => `See the ${pair.replace("-", " → ")} flight with better`;
  const answer = async (query = "") => (await get(`/check-flight/${FN}/${date(5)}${query}`)).text;
  /** The move comes tomorrow, and each route has a likely flight to offer. */
  const comingMove = () => {
    network(1);
    for (let d = -7; d <= 0; d++) log(FN, OLD, at(d, 17), WITHOUT[-d % WITHOUT.length]);
    cached(OLD, at(-30, 17), at(0, 17));
    for (const [fn, pair] of OTHERS)
      for (let d = -7; d <= 2; d++) log(fn, pair, at(d, 20), STARLINK);
  };

  test("a number on a new route by then is offered no flights on the old one", async () => {
    comingMove();
    log(FN, NEW, at(1, 14), WITHOUT[0]);
    const text = await answer();
    expect(text).toContain(MOVED);
    expect(text).not.toContain("better Starlink odds");
  });

  test("nor is one whose new route connects with it", async () => {
    comingMove();
    log(FN, "ORD-BOS", at(1, 21), WITHOUT[0]);
    const text = await answer();
    expect(text).toContain(MOVED);
    expect(text).not.toContain("better Starlink odds");
  });

  test("who asks for the old route still gets its other flights", async () => {
    comingMove();
    log(FN, NEW, at(1, 14), WITHOUT[0]);
    const text = await answer("?origin=SFO&destination=ORD");
    expect(text).toContain(MOVED);
    expect(text).toContain(better(OLD));
  });

  test("who asks for a route we don't hold it on gets that route's, not the old one's", async () => {
    comingMove();
    const text = await answer("?origin=PHX&destination=DFW");
    expect(text).toContain(better(NEW));
    expect(text).not.toContain(better(OLD));
    // With nothing to offer there, nothing is offered elsewhere.
    expect(await answer("?origin=MSY&destination=DEN")).not.toContain("better Starlink odds");
  });

  test("a number we have no word of, or that keeps its route, still gets them", async () => {
    comingMove();
    const silent = await answer();
    expect(silent).toContain(`we don't know yet whether ${FN} is one of them`);
    expect(silent).toContain(better(OLD));
    log(FN, OLD, at(1, 17), WITHOUT[0]);
    const kept = await answer();
    expect(kept).not.toContain("is moving many flight numbers");
    expect(kept).toContain(better(OLD));
  });
});

describe("once the log's week no longer shows the move", () => {
  const MOVE = date(-1);
  const now0 = () => predictLegOrFlight(reader(), FN, null, null, now);
  /** `days` after the move, with the log pruned as it is every day. */
  const daysAfter = (days: number) => {
    setNow(NOW + (days - 1) * DAY);
    pruneAssignmentLog(db, now);
  };
  /** On its old route until the day before the move, and not seen since. */
  const goneWithTheMove = () => {
    network(-1);
    for (let d = -7; d < -1; d++) log(FN, OLD, at(d, 17), STARLINK);
    cached(OLD, at(-30, 17), at(-2, 17));
  };

  /** Three weeks of 330 other numbers: a third of them gets another route on day
   * `first`, and another third on day `next`. */
  const movesOn = (first: number, next: number) =>
    db.transaction(() => {
      for (let d = -20; d <= 2; d++)
        for (let n = 0; n < 330; n++) {
          const moved = (n % 3 === 0 && d >= first) || (n % 3 === 1 && d >= next);
          log(`UA${3300 + n}`, PAIRS[(n + (moved ? 3 : 0)) % PAIRS.length], at(d, 19), "N333UA");
        }
    })();

  test("the number is priced on its flights since for four weeks, then as any other", () => {
    goneWithTheMove();
    log(FN, NEW, at(2, 14), WITHOUT[0]);
    const seen: Array<[string | undefined, number]> = [];
    for (const days of [4, 5, 8, 28, 29]) {
      daysAfter(days);
      const odds = now0();
      seen.push([odds.new_route_since, odds.n_observations]);
      if (odds.new_route_since) expect(odds.probability).toBe(legOdds(NEW).probability);
    }
    expect(seen.slice(0, 4)).toEqual(Array(4).fill([MOVE, 1]));
    expect(seen[4][0]).toBeUndefined();
  });

  test("a flight that has left the log's week still counts, and the page says how few", async () => {
    goneWithTheMove();
    log(FN, NEW, at(0, 14), WITHOUT[0]);
    daysAfter(9);
    expect(
      reader()
        .getAllFlightLegs()
        .some((l) => l.flight_number === FN)
    ).toBe(false);
    log(FN, NEW, at(7, 14), STARLINK);
    const odds = now0();
    expect(odds).toMatchObject({ n_observations: 2, new_route_since: MOVE });
    expect(odds.probability).toBeGreaterThan(0.1);
    expect((await get(`/check-flight/${FN}`)).text).toContain(
      `United moved many flight numbers to other routes on Jan 3, and ${FN} looks like one of them. These odds rest on the 2 flights from PHX to DFW we know of since then.`
    );
  });

  test("a number back on a route it had is priced as any other", () => {
    goneWithTheMove();
    log(FN, NEW, at(0, 14), WITHOUT[0]);
    daysAfter(8);
    expect(now0().new_route_since).toBe(MOVE);
    log(FN, OLD, at(6, 17), STARLINK);
    expect(now0().new_route_since).toBeUndefined();
  });

  test("its page names the new route alone, and rests no odds on the flights of the old", async () => {
    goneWithTheMove();
    for (const d of [0, 1, 2, 3]) sighted(NEW, at(d, 14), WITHOUT[0]);
    daysAfter(6);
    expect(now0()).toMatchObject({ n_observations: 4, new_route_since: MOVE });
    const { text, title } = await get(`/check-flight/${FN}`);
    expect(title).not.toContain("SFO");
    expect(text).not.toContain("covers two flights");
    // The list below the odds still holds the old route's flights.
    expect(text).toContain("These odds rest on the 4 flights from PHX to DFW");
    expect(text).not.toContain("The odds above weigh these");
    expect(text).not.toContain(MOVED);
  });

  test("its answer points to other flights on the new route, not on the old", async () => {
    goneWithTheMove();
    for (const d of [0, 1, 2, 3]) sighted(NEW, at(d, 14), WITHOUT[0]);
    for (const [fn, pair] of [
      ["UA1901", OLD],
      ["UA1902", NEW],
    ])
      for (let d = -1; d < 7; d++) log(fn, pair, at(d, 20), STARLINK);
    daysAfter(6);
    const { text } = await get(`/check-flight/${FN}/${date(9)}`);
    expect(text).toContain("See the PHX → DFW flight with better Starlink odds");
    expect(text).not.toContain("SFO → ORD flight with better");
    // Asked for the old route, it stays on that one.
    const { text: old } = await get(`/check-flight/${FN}/${date(9)}?origin=SFO&destination=ORD`);
    expect(old).not.toContain("See the PHX");
  });

  test("once the next move is announced, a date after it is told so and leaned again", async () => {
    // One ten days ago, and planes down for the next from tomorrow.
    movesOn(-10, 1);
    db.transaction(() => {
      // Two in five of the big planes seen this week have Starlink.
      for (let n = 0; n < 300; n++)
        db.query(
          "INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen) VALUES (?, ?, ?, ?)"
        ).run(`UA${1000 + n}`, n % 5 < 2 ? STARLINK : WITHOUT[0], at(-3, 5), at(-3, 8));
    })();
    for (let d = -20; d < -10; d++) log(FN, OLD, at(d, 17), WITHOUT[-d % 3]);
    for (let d = -10; d <= 0; d++) log(FN, NEW, at(d, 14), STARLINK);
    pruneAssignmentLog(db, now);
    const odds = now0();
    expect(odds.new_route_since).toBe(date(-10));
    const on = async (n: number) =>
      (
        await jsonOf(
          createApp(db),
          `/api/check-any-flight?flight_number=${FN}&date=${date(n)}`,
          HUB
        )
      ).probability;
    expect(await on(5)).toBeLessThan(odds.probability - 0.1);
    expect((await get(`/check-flight/${FN}/${date(5)}`)).text).toContain(
      `United is moving many flight numbers to other routes on Jan 5, and we don't know yet whether ${FN} is one of them. These odds may be for its old route.`
    );
    // Today's flight is before it.
    expect((await get(`/check-flight/${FN}/${date(0)}`)).text).not.toContain("is moving");
    // No word of the number after it is no sign that it leaves this route too.
    expect(leftSinceListed(reader(), FN, NEW, date(5), now)).toBeNull();
    expect(leftSinceListed(reader(), FN, OLD, date(0), now)).toBe(date(-10));
    // Nor that it doesn't get its old one back.
    expect(leftSinceListed(reader(), FN, OLD, date(5), now)).toBeNull();
    log(FN, "EWR-BOS", at(2, 14), STARLINK);
    expect(leftSinceListed(reader(), FN, NEW, date(5), now)).toBe(date(1));
  });

  test("the second day of the same move is no next one", async () => {
    movesOn(-5, -4);
    for (let d = -12; d < -5; d++) log(FN, OLD, at(d, 17), STARLINK);
    log(FN, NEW, at(-5, 14), WITHOUT[0]);
    pruneAssignmentLog(db, now);
    // The log's week holds the second day alone.
    expect(numbersMoved(reader(), date(2), now)).toBe(date(-4));
    expect(now0().new_route_since).toBe(date(-5));
    expect((await get(`/check-flight/${FN}/${date(2)}`)).text).toContain(
      "These odds rest on the one flight from PHX to DFW we know of since then."
    );
    expect(leftSinceListed(reader(), FN, NEW, date(2), now)).toBeNull();
  });

  test("without a move, a number that changes routes alone is priced as any other", () => {
    network(null);
    for (let d = -7; d < -1; d++) log(FN, OLD, at(d, 17), STARLINK);
    log(FN, NEW, at(0, 14), WITHOUT[0]);
    for (const days of [1, 5, 8, 28]) {
      daysAfter(days);
      expect(now0().new_route_since).toBeUndefined();
    }
  });
});

/** An Express number whose type never has Starlink, as the CRJ200s. */
test("one or two flights make no flat 0% or 100%", async () => {
  const EXPRESS = "UA5382";
  addFleet(db, "N957SW", "negative", { aircraftType: "CRJ-200" });
  network(-1);
  const old = (tail: string) => {
    for (let d = -7; d < -1; d++) log(EXPRESS, "LIT-ORD", at(d, 17), tail);
  };
  // The average it starts from is that of the week's sightings.
  db.transaction(() => {
    for (let n = 0; n < 300; n++)
      db.query(
        "INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen) VALUES (?, ?, ?, ?)"
      ).run(`UA${4000 + n}`, n % 4 ? "N333UA" : "N957SW", at(-3, n % 20), at(-3, (n % 20) + 1));
  })();
  old("N333UA");
  log(EXPRESS, "DEN-MOT", at(0, 14), "N957SW");
  db.query("UPDATE flight_assignment_log SET starlink = 0 WHERE tail_number = 'N957SW'").run();
  const low = predictLegOrFlight(reader(), EXPRESS, null, null, now).probability;
  expect(low).toBeGreaterThan(0.02);
  expect(low).toBeLessThan(0.06);
  const dated = await get(`/check-flight/${EXPRESS}/${date(5)}`);
  expect(dated.text).toContain(`About ${pct(low)} chance ${EXPRESS}`);
  db.query("UPDATE flight_assignment_log SET tail_number = 'N333UA', starlink = 1").run();
  const high = predictLegOrFlight(reader(), EXPRESS, null, null, now).probability;
  expect(high).toBeGreaterThan(0.95);
  expect(high).toBeLessThan(0.99);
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
