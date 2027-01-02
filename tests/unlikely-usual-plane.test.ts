/**
 * "Unlikely" in place of a percentage, where a flight nearly always gets a type
 * of which no United plane has Starlink. Readers met "About 23% chance" over a
 * list of seven 757s and a 737-900, and then believed none of the site's odds.
 *
 * Seeded on a fresh database: no outside request is made.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import type { RouteFlightBoard, RouteFlightRow } from "../src/api/route-flights";
import { withUsualPlaneLegs } from "../src/api/usual-plane";
import { type AnswerContext, type CheckFlightBody, foundLeg } from "../src/client/flight-answer";
import { type PlanBody, renderResults } from "../src/client/route-planner";
import type { UsualPlane } from "../src/client/usual-plane";
import { bestOddsRow, oddsCell } from "../src/components/route-flights-copy";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { departureLocalDate, pruneAssignmentLog } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { usualPlaneWithout } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  cardHeadline,
  jsonOf,
  legRows,
  makeFreshDb,
  mcpTool,
  readableText,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
/** Far from any change of flight numbers; asked late, once day 0 has flown. */
const MIDNIGHT = Date.parse("2027-02-17T00:00:00Z") / 1000;
const NOW = MIDNIGHT + 23.5 * HOUR;
const at = (n: number, hour = 14) => MIDNIGHT + n * DAY + hour * HOUR;
const date = (n: number) => new Date(at(n, 0) * 1000).toISOString().slice(0, 10);

const FN = "UA2480";
const PAIR = "EWR-SFO";
/** Leaves from where the other lands. */
const ONWARD = "SFO-SEA";
const B757 = "N222UA";
const B739 = "N225UA";
const STARLINK = "N111UA";
const LEAVES: Record<string, number> = { [PAIR]: 12, [ONWARD]: 20 };

let db: Database;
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
    tail === STARLINK ? 1 : 0,
    dep,
    dep + 3 * HOUR,
    Math.min(dep - DAY, NOW - HOUR),
    Math.min(dep, NOW - HOUR)
  );
}

/** `fn` on `pair`, a plane a day back from today: `planes[0]` flew it last. */
function flew(planes: readonly string[], pair = PAIR, fn = FN, last = 0) {
  const [from, to] = pair.split("-");
  planes.forEach((tail, i) => {
    const dep = at(last - i, LEAVES[pair] ?? 14);
    log(fn, pair, dep, tail);
    db.query(
      `INSERT INTO adsb_flight_draws
         (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(fn, tail, dep, dep + 3 * HOUR, from, to, dep + 3 * HOUR);
  });
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, ?, ?, ?, 9)`
  ).run(fn, from, to, 3 * HOUR, at(-40), NOW - HOUR);
}
const times = (n: number, tail: string) => Array<string>(n).fill(tail);
/** As UA2480's own last flights: all 757s but one. */
const USUAL = [...times(3, B757), B739, ...times(8, B757)];

/** 330 other numbers from a week ago to three days ahead, a third of them on
 * other routes from day `move`. */
function network(move: number) {
  const pairs = ["DEN-BOI", "ORD-LGA", "IAH-MSY", "EWR-BOS", "SFO-GEG", "LGA-CLT", "MSY-MCO"];
  db.transaction(() => {
    for (let d = -7; d <= 3; d++)
      for (let n = 0; n < 330; n++) {
        const moved = d >= move && n % 3 === 0;
        log(`UA${3300 + n}`, pairs[(n + (moved ? 3 : 0)) % pairs.length], at(d, 19), "N333UA");
      }
  })();
}

const usual = (day: number | null, pair = PAIR, fn = FN) => {
  const [from, to] = pair.split("-");
  return usualPlaneWithout(reader(), fn, from, to, day === null ? null : date(day), NOW);
};
const page = async (path: string) => {
  const html = (await bodyOf(createApp(db), path, UA)).text;
  return {
    html,
    text: readableText(html),
    title: html.match(/<title>(.*?)<\/title>/)?.[1] ?? "",
    description: html.match(/<meta name="description" content="(.*?)"/)?.[1] ?? "",
  };
};
const flight = (day: number | null, query = "") =>
  page(`/check-flight/${FN}${day === null ? "" : `/${date(day)}`}${query}`);

afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
});
beforeEach(() => {
  setSystemTime(new Date(NOW * 1000));
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  const add = (tail: string, aircraftType: string, on: boolean) => {
    if (on) addPlane(db, tail, "Starlink", { aircraft: aircraftType });
    addFleet(db, tail, on ? "confirmed" : "negative", { aircraftType });
  };
  add(B757, "Boeing 757-224", false);
  add("N223UA", "Boeing 757-224", false);
  add("N224UA", "Airbus A320-232", false);
  // One 737-900 of two has Starlink, so the type is none of those without.
  add(B739, "Boeing 737-924", false);
  add("N226UA", "Boeing 737-924", true);
  add(STARLINK, "Airbus A321-271NX", true);
  add("N333UA", "Embraer E175LR", true);
});

describe("when a flight nearly always gets a type without Starlink", () => {
  const without = (planes: string[]) => {
    db.exec("DELETE FROM flight_assignment_log; DELETE FROM adsb_flight_draws");
    db.exec("DELETE FROM flight_routes");
    flew(planes);
    return usual(null)?.without ?? null;
  };
  test("is at least four planes, and 85 in 100 of them", () => {
    expect(without(times(3, B757))).toBeNull();
    expect(without(times(4, B757))).toBe(4);
    expect(without([...times(3, B757), B739])).toBeNull();
    expect(without([...times(5, B757), B739])).toBeNull();
    expect(without([...times(6, B757), B739])).toBe(6);
    expect(without([...times(11, B757), B739, B739])).toBeNull();
    expect(without([...times(3, B757), ...times(3, "N224UA")])).toBe(6);
  });

  test("is counted on the route asked about, and in the last 28 days", () => {
    flew(times(8, B757));
    flew(times(8, STARLINK), ONWARD);
    expect(usual(null)).toMatchObject({ families: ["B757"], seen: 8, without: 8 });
    expect(usual(null, ONWARD)).toBeNull();
    flew(times(8, B757), PAIR, "UA1141", -29);
    expect(usual(null, PAIR, "UA1141")).toBeNull();
  });

  test("says from three days on that the plane can change, and nothing past 30", () => {
    flew(USUAL);
    expect(usual(2)?.mayChange).toBeUndefined();
    expect(usual(3)?.mayChange).toBe(true);
    expect(usual(30)).not.toBeNull();
    expect(usual(31)).toBeNull();
  });
});

describe("around a change of flight numbers", () => {
  test("flights from before it don't count", () => {
    network(-3);
    flew(times(3, B739));
    flew(times(8, B757), "EWR-SFO", "UA1141", -4);
    expect(usual(null)).toBeNull();
    // Not seen since: what it flies now is unknown.
    expect(usual(null, PAIR, "UA1141")).toBeNull();
    flew(times(4, B757), ONWARD, "UA366");
    expect(usual(null, ONWARD, "UA366")).toMatchObject({ seen: 4, since: date(-3) });
  });

  test("the percentage stays from the day of one that is coming", () => {
    network(2);
    flew(USUAL);
    expect(usual(1)).not.toBeNull();
    expect(usual(2)).toBeNull();
    expect(usual(5)).toBeNull();
  });
});

describe("the flight's page", () => {
  const WHY = "It nearly always gets a 757, and none of those has Starlink";
  test("opens with the word and the reason, and no figure", async () => {
    flew(USUAL);
    const { html, text } = await flight(2);
    expect(cardHeadline(html)).toMatch(/^Unlikely that UA2480 on \w+ \d+ has Starlink$/);
    expect(text).toContain(`${WHY}.`);
    expect(text).toContain(
      "We saw 12 of its flights from EWR to SFO in the last 28 days, and 11 were on a 757."
    );
    const shown = text.slice(text.indexOf("<body")).replace(/<script[\s\S]*?<\/script>/g, "");
    expect(shown).not.toMatch(/\d+% chance/);
    expect((await flight(5)).text).toContain(`${WHY}. It could still get another plane.`);
    expect(cardHeadline((await flight(40)).html)).toMatch(/^About \d+% chance/);
  });

  test("with no date too, while its title and description keep the odds", async () => {
    flew(USUAL);
    const { text, description } = await flight(null);
    expect(text).toMatch(
      /Unlikely\. As of .* UA2480 .*nearly always gets a 757, and none of those has Starlink\./
    );
    expect(description).toMatch(/about \d+% Starlink odds/);
    expect(description).not.toContain("nlikely");
  });

  test("the API, the calendar and the assistants' answer keep theirs", async () => {
    flew(USUAL);
    const app = createApp(db);
    const q = `flight_number=${FN}&date=${date(5)}`;
    for (const [path, host] of [
      [`/api/check-flight?${q}`, UA],
      [`/api/check-any-flight?${q}`, SITES.airline.canonicalHost],
    ]) {
      const body = JSON.stringify(await jsonOf(app, path, host));
      expect(body).not.toContain("nlikely");
      expect(body).not.toContain("usual_plane");
    }
    const entry = (await bodyOf(app, `/cal/${FN}/${date(5)}.ics`, UA)).text;
    expect(entry).toMatch(/\d+%/);
    expect(entry).not.toContain("nlikely");
    const tool = await mcpTool(app, UA, "check_flight", { flight_number: FN, date: date(5) });
    expect(tool.text).toMatch(/\d+%/);
    expect(tool.text).not.toContain("nlikely");
  });

  test("goes by the plane once one is assigned", async () => {
    flew(USUAL);
    addFlight(db, STARLINK, FN, at(1, LEAVES[PAIR]), "EWR", "SFO");
    log(FN, PAIR, at(1, LEAVES[PAIR]), STARLINK);
    pruneAssignmentLog(db, NOW);
    const { html } = await flight(1);
    expect(cardHeadline(html)).toMatch(/^Yes/);
  });

  test("of two legs, each has its own word", async () => {
    flew(USUAL);
    flew(times(12, STARLINK), ONWARD);
    const { html } = await flight(5);
    const rows = legRows(html);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("Unlikely");
    expect(rows[0]).toContain(
      "nearly always a 757, none with Starlink, but it could get another plane"
    );
    expect(rows[1]).toMatch(/\d+%/);
    expect(cardHeadline((await flight(5, "?origin=EWR&destination=SFO")).html)).toStartWith(
      "Unlikely that UA2480"
    );
    expect(cardHeadline((await flight(5, "?origin=SFO&destination=SEA")).html)).toMatch(
      /\d+% chance/
    );
  });

  test("of two legs that are alike, one answer", async () => {
    flew(USUAL);
    flew(times(12, "N224UA"), ONWARD);
    const { html, text } = await flight(2);
    expect(cardHeadline(html)).toStartWith("Unlikely that UA2480");
    expect(text).toContain("It nearly always gets a 757 or A320, and none of those has Starlink.");
    expect(text).toContain("We saw 24 of its flights in the last 28 days, and 23 were on");
  });
});

test("a re-check of one leg that finds no plane says the word again", () => {
  const leg = { origin: "EWR", destination: "SFO" };
  const body: CheckFlightBody = {
    hasStarlink: null,
    confidence: "predicted",
    flights: [],
    prediction: { probability: 0.23, n_observations: 55 },
  };
  const found = (usualPlanes?: Record<string, UsualPlane>) =>
    foundLeg(body, leg, {
      flightNumber: FN,
      date: date(5),
      nowSec: NOW,
      airlineName: "United Airlines",
      usualPlanes,
    } as AnswerContext);
  expect(found()?.word).toContain("23%");
  const plane = { plane: "a 757", seen: 12, without: 11, span: "in the last 28 days" };
  expect(found({ "EWR-SFO": plane })).toMatchObject({
    word: "Unlikely",
    detail: "no plane yet, nearly always a 757, none with Starlink",
  });
});

describe("the route's page", () => {
  test("says the same, after the flights with odds, and never calls it the best", async () => {
    flew(["N226UA", ...times(11, B757)]);
    flew([...times(9, B757), ...times(3, B739)], PAIR, "UA1141");
    const board = (await jsonOf(
      createApp(db),
      "/api/route-flights?origin=EWR&destination=SFO",
      UA
    )) as unknown as RouteFlightBoard;
    const rows = board.flights;
    expect(rows.map((r) => r.flight_number)).toEqual(["UA1141", FN]);
    const [other, row] = rows as [RouteFlightRow, RouteFlightRow];
    expect(row.usual_plane).toMatchObject({ plane: "a 757", without: 11 });
    // The old figure stays in the answer, above the other's: order goes by the word.
    expect(row.probability).toBeGreaterThan(other.probability ?? 1);
    expect(oddsCell(row)).toBe("Unlikely");
    expect(oddsCell(other)).toMatch(/%/);
    expect(bestOddsRow({ ...board, flights: [row] })).toBeNull();
    const { text } = await page("/route-planner/EWR/SFO");
    expect(text).toContain("Unlikely");
    expect(text).toContain("nearly always a 757, none with Starlink");
  });
});

describe("the planner", () => {
  const leg = (flight_number: string, route: string, probability: number) => ({
    flight_number,
    route,
    probability,
    confidence: "high" as const,
    n_observations: 40,
    duration_hours: 3,
  });
  const trip = (...legs: ReturnType<typeof leg>[]) => ({
    legs,
    via: ["SFO"],
    coverage: "full" as const,
    joint_probability: legs.reduce((p, l) => p * l.probability, 1),
    at_least_one_probability: 1 - legs.reduce((p, l) => p * (1 - l.probability), 1),
    total_flight_hours: 6,
    expected_starlink_hours: 4,
  });

  test("names such a leg, and puts a trip that rests on it last", () => {
    flew(USUAL);
    const resting = trip(leg(FN, PAIR, 0.45), leg("UA9", "SFO-SEA", 0.9));
    const other = trip(leg("UA7", "EWR-DEN", 0.5), leg("UA8", "DEN-SEA", 0.6));
    const low = trip(leg(FN, PAIR, 0.2), leg("UA9", "SFO-SEA", 0.9));
    const plan = (...trips: (typeof resting)[]) =>
      withUsualPlaneLegs(AIRLINES.UA, reader(), trips, date(1), NOW);
    const firsts = (trips: ReturnType<typeof plan>) => trips.map((t) => t.legs[0].probability);
    expect(firsts(plan(resting, other))).toEqual([0.5, 0.45]);
    expect(firsts(plan(low, other))).toEqual([0.2, 0.5]);

    const out = { innerHTML: "" };
    renderResults(out, { itineraries: plan(resting), page: null } as PlanBody, false);
    const text = out.innerHTML.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(text).toContain("Nearly always a 757, none with Starlink");
    expect(text).toContain("Unlikely");
    expect(text).not.toContain("45%");
  });

  test("leaves a leg whose plane is known as it is", () => {
    flew(USUAL);
    const known = { ...leg(FN, PAIR, 1), confirmed: true };
    const [t] = withUsualPlaneLegs(AIRLINES.UA, reader(), [trip(known)], date(1), NOW);
    expect(t.legs[0]).not.toHaveProperty("usual_plane");
  });
});
