/**
 * United's Coastliner (Airbus A321neo with Starlink) flies its full schedule
 * between Newark and Los Angeles or San Francisco from 7 January 2027. A
 * number that moves to it keeps the odds its older planes earned until enough
 * of its flights are on the new one, so those odds get a note beside them,
 * and the figures stay as they are.
 *
 * Every flight here is made up, and every clock is set.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { subfleetOddsNote, subfleetOnRoutes } from "../src/airlines/announced-subfleets";
import { AIRLINES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { type AnswerContext, renderFlightAnswer } from "../src/client/flight-answer";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC } from "../src/database/sql/windows";
import { oddsSubfleet, predictLegOrFlight } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  jsonIsland,
  makeFreshDb,
  mcpTool,
  readableText,
  req,
  utc,
} from "./helpers";

const UA = "unitedstarlinktracker.com";
const HUB = "airlinestarlinktracker.com";
const ALASKA = "alaskastarlinktracker.com";
const COASTLINERS = ["N74751", "N74753", "N74755"];
const OLD = ["N14102", "N14106", "N14107", "N14115", "N14118"];

/** The four directions, each with one made-up number, and a route beside them. */
const ROUTES = [
  { fn: "UA2101", from: "EWR", to: "LAX" },
  { fn: "UA2102", from: "LAX", to: "EWR" },
  { fn: "UA2103", from: "EWR", to: "SFO" },
  { fn: "UA2104", from: "SFO", to: "EWR" },
] as const;
const ELSEWHERE = { fn: "UA2105", from: "EWR", to: "SEA" } as const;

const NOTE = /flights are on the Coastliner/;
const COAST_START = utc("2027-01-07T00:00:00Z");

interface WorldOptions {
  now: string;
  /** Numbers that fly Coastliners from 7 January on. */
  coast?: string[];
  /** The fleet sheet lists no plane under the Coastliner's code. */
  noCode?: boolean;
  /** Numbers that have flown only 737s with Starlink. */
  max?: string[];
}

/** Boeing 737s with Starlink: another type's planes whose odds are no longer low. */
const MAXES = ["N37510", "N37511", "N37512"];

/** A database whose numbers flew daily for 40 days, and the app over it. */
function world({ now, coast = [], noCode = false, max = [] }: WorldOptions) {
  const at = utc(now);
  setSystemTime(new Date(at * 1000));
  const db = makeFreshDb();
  for (const tail of OLD) {
    addFleet(db, tail, "negative", {
      aircraftType: "Boeing 757-224",
      verifiedWifi: "Viasat",
      verifiedAt: at - DAY_SEC,
    });
  }
  for (const tail of COASTLINERS) {
    addFleet(db, tail, "confirmed", {
      aircraftType: "Airbus A321-252NX",
      verifiedWifi: "Starlink",
      verifiedAt: at - DAY_SEC,
    });
    addPlane(db, tail, "Starlink", { aircraft: "Airbus A321neo" });
  }
  for (const tail of MAXES) {
    addFleet(db, tail, "confirmed", {
      aircraftType: "Boeing 737 MAX 9",
      verifiedWifi: "Starlink",
      verifiedAt: at - DAY_SEC,
    });
    addPlane(db, tail, "Starlink", { aircraft: "Boeing 737 MAX 9" });
  }
  // Another type's row under the code by mistake: never a Coastliner.
  addPlane(db, OLD[0], null, { aircraft: "Boeing 757-224" });
  if (!noCode) {
    db.query("UPDATE starlink_planes SET sheet_subfleet = '21C' WHERE airline = 'UA'").run();
  }
  addFleet(db, "N801AK", "negative", { aircraftType: "Boeing 737-890", airline: "AS" });
  for (const { fn, from, to } of [...ROUTES, ELSEWHERE])
    fly(db, at, fn, from, to, coast, "UA", max);
  fly(db, at, "AS301", "EWR", "SFO", [], "AS");
  return { db, at, app: createApp(db) };
}

function fly(
  db: Database,
  at: number,
  fn: string,
  from: string,
  to: string,
  coast: string[],
  airline = "UA",
  max: string[] = []
) {
  const midnight = Math.floor(at / DAY_SEC) * DAY_SEC;
  for (let i = 40; i >= 0; i--) {
    const departure = midnight - i * DAY_SEC + 13 * 3600;
    if (departure >= at) continue;
    const onNew = coast.includes(fn) && departure >= COAST_START;
    const other = max.includes(fn) ? MAXES[i % 3] : OLD[1 + (i % (OLD.length - 1))];
    const tail = airline === "AS" ? "N801AK" : onNew ? COASTLINERS[i % 3] : other;
    const table = departure >= at - 7 * DAY_SEC ? "flight_assignment_log" : "flown_assignments";
    db.query(
      `INSERT OR IGNORE INTO ${table} (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number, starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      airline,
      fn,
      departureLocalDate(from, departure),
      from,
      to,
      tail,
      onNew || max.includes(fn) ? 1 : 0,
      departure,
      departure + 6 * 3600,
      departure - DAY_SEC,
      departure
    );
    if (airline !== "UA") continue;
    db.query(
      `INSERT OR IGNORE INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(fn, tail, departure + 900, departure + 5.8 * 3600, from, to, departure + 5.9 * 3600);
  }
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, ?, ?, ?, 20)`
  ).run(fn, from, to, 6 * 3600, at - 40 * DAY_SEC, at - 3600);
}

type World = ReturnType<typeof world>;

function logSighting(w: World, fn: string, from: string, to: string, tail: string, dep: number) {
  w.db
    .query(
      `INSERT INTO flight_assignment_log (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number, starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
    )
    .run(
      fn,
      departureLocalDate(from, dep),
      from,
      to,
      tail,
      dep,
      dep + 6 * 3600,
      w.at - 600,
      w.at - 600
    );
}

async function html(w: World, path: string, host = UA): Promise<string> {
  const headers = { Accept: "text/html", "x-forwarded-for": "127.0.0.1" };
  const r = await w.app.dispatch(req(path, host, { headers }));
  if (r.status !== 200) throw new Error(`${path} answered ${r.status}`);
  return r.text();
}
async function api(w: World, path: string, host = UA) {
  const headers = { "x-forwarded-for": "127.0.0.1" };
  return (await w.app.dispatch(req(path, host, { headers }))).json();
}
/** The note as a page draws it, or null: never two. */
function noteOf(page: string): string | null {
  const notes = [...page.matchAll(/<p data-odds-note[^>]*>.*?<\/p>/g)].map((m) => m[0]);
  expect(notes.length).toBeLessThanOrEqual(1);
  return notes[0]
    ? notes[0]
        .replace(/<[^>]+>/g, "")
        .replaceAll("&#39;", "'")
        .replaceAll("&#x27;", "'")
    : null;
}
const oneFlight = (from: string, to: string, start = "Some") =>
  `${start} ${from} to ${to} flights are on the Coastliner, a new Airbus A321neo that United says has Starlink. If yours is one, your chance is better than this.`;
const inTools = (from: string, to: string, start = "Some") =>
  `${start} ${from} to ${to} flights are on the Coastliner, a new Airbus A321neo that United says has Starlink. These odds are based mostly on other planes, so they're too low for a Coastliner flight.`;
const board = (from: string, to: string, start = "Some") =>
  `${start} ${from} to ${to} flights are on the Coastliner, a new Airbus A321neo that United says has Starlink. Odds based mostly on other planes are too low for a Coastliner flight.`;

beforeAll(() => {
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
});
afterAll(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  setSystemTime();
});

describe("subfleetOnRoutes", () => {
  const legs = (origin: string, destination: string) => [{ origin, destination }];
  const on = (o: string, d: string, day: string | null, today = "2026-12-23", airline = "UA") =>
    subfleetOnRoutes(airline, legs(o, d), day, () => today)?.sub.name ?? null;

  test("the four directions alone, in either spelling", () => {
    for (const { from, to } of ROUTES) expect(on(from, to, "2027-01-07")).toBe("Coastliner");
    expect(on("KEWR", "KLAX", "2027-01-07")).toBe("Coastliner");
    for (const [o, d] of [
      ["EWR", "SEA"],
      ["LAX", "SFO"],
      ["JFK", "LAX"],
      ["IAD", "SFO"],
    ]) {
      expect(on(o, d, "2027-01-07")).toBeNull();
    }
  });

  test("a dated ask counts from 7 January, an undated one once that day has come", () => {
    expect(on("EWR", "LAX", "2027-01-06")).toBeNull();
    expect(on("EWR", "LAX", "2027-01-07")).toBe("Coastliner");
    expect(on("EWR", "LAX", null, "2027-01-06")).toBeNull();
    expect(on("EWR", "LAX", null, "2027-01-07")).toBe("Coastliner");
  });

  test("it ends by itself after 30 June, whatever date is asked", () => {
    expect(on("EWR", "LAX", "2027-08-01", "2027-06-30")).toBe("Coastliner");
    expect(on("EWR", "LAX", "2027-08-01", "2027-07-01")).toBeNull();
    expect(on("EWR", "LAX", null, "2027-07-01")).toBeNull();
  });

  test("United alone", () => {
    for (const airline of ["AS", "HA", "QR", "ALL"]) {
      expect(on("EWR", "SFO", "2027-01-08", "2027-01-08", airline)).toBeNull();
    }
  });

  test("the note names the type and whose word it is, and promises nothing", () => {
    const found = subfleetOnRoutes("UA", legs("EWR", "LAX"), "2027-01-07", () => "2026-12-23");
    if (!found) throw new Error("no subfleet on EWR-LAX");
    const note = subfleetOddsNote(
      found.sub,
      "United",
      "Newark",
      "Los Angeles",
      "2026-12-23",
      "page"
    );
    expect(note).toBe(oneFlight("Newark", "Los Angeles", "From Jan 7, some"));
    expect(note).not.toMatch(/\byour (?!chance)|will have|guarantee/i);
  });
});

describe("before the full schedule (2 January 2027)", () => {
  let w: World;
  beforeAll(() => {
    w = world({ now: "2027-01-02T15:00:00Z" });
  });
  afterAll(() => w.db.close());

  test("a flight page: none on the 6th, one on the 7th, on all four directions", async () => {
    const names = { EWR: "Newark", LAX: "Los Angeles", SFO: "San Francisco" };
    for (const { fn, from, to } of ROUTES) {
      expect(noteOf(await html(w, `/check-flight/${fn}/2027-01-06`))).toBeNull();
      const page = await html(w, `/check-flight/${fn}/2027-01-07`);
      expect(noteOf(page)).toBe(oneFlight(names[from], names[to], "From Jan 7, some"));
      expect(page).toContain('<a href="/fleet/a321neo#coastliner"');
    }
  });

  test("the pages with no date say nothing yet", async () => {
    expect(noteOf(await html(w, "/check-flight/UA2101"))).toBeNull();
    expect(noteOf(await html(w, "/route-planner/EWR/LAX"))).toBeNull();
    expect(noteOf(await html(w, "/route-planner?origin=EWR&destination=LAX"))).toBeNull();
  });

  test("the route page and the planner: none on the 6th, one on the 7th", async () => {
    for (const path of [
      "/route-planner/EWR/LAX?date=",
      "/route-planner?origin=EWR&destination=LAX&date=",
    ]) {
      expect(noteOf(await html(w, `${path}2027-01-06`)), path).toBeNull();
      expect(noteOf(await html(w, `${path}2027-01-07`)), path).toBe(
        board("Newark", "Los Angeles", "From Jan 7, some")
      );
    }
  });

  test("the route page says none is likely on the 6th, and not on the 7th", async () => {
    const none = /isn(?:'|&#x27;)t likely to have Starlink|is likely to have Starlink/;
    const sixth = await html(w, "/route-planner/EWR/LAX?date=2027-01-06");
    expect(sixth).toMatch(none);
    const page = await html(w, "/route-planner/EWR/LAX?date=2027-01-07");
    expect(page).not.toMatch(none);
    // Nor that these nonstops fly the 757 alone, its reason for "none".
    expect(readableText(sixth)).toContain("This nonstop flies the ");
    expect(readableText(page)).not.toContain("This nonstop flies the");
    // The phone's way to connections stays.
    expect(page).toContain('id="phone-connections"');
    expect(page).toContain("The planner ranks connections by how much of the trip is on Starlink.");
  });

  test("another route gets none, nor a flight asked on a pair it doesn't fly", async () => {
    expect(noteOf(await html(w, "/check-flight/UA2105/2027-01-08"))).toBeNull();
    const pair = "origin=EWR&destination=LAX";
    expect(noteOf(await html(w, `/check-flight/UA2105/2027-01-20?${pair}`))).toBeNull();
    // A number we have never seen may be new on the route.
    expect(noteOf(await html(w, `/check-flight/UA2199/2027-01-20?${pair}`))).toMatch(NOTE);
    expect(noteOf(await html(w, "/route-planner/EWR/SEA?date=2027-01-08"))).toBeNull();
  });

  test("the assistant tools say it from the 7th", async () => {
    const note = inTools("Newark", "Los Angeles", "From Jan 7, some");
    for (const tool of ["check_flight", "predict_flight_starlink"]) {
      const ask = (date: string) => mcpTool(w.app, UA, tool, { flight_number: "UA2101", date });
      expect((await ask("2027-01-06")).text, tool).not.toMatch(NOTE);
      expect((await ask("2027-01-07")).text, tool).toContain(note);
    }
    const plan = (date: string) =>
      mcpTool(w.app, UA, "plan_starlink_itinerary", { origin: "EWR", destination: "LAX", date });
    expect((await plan("2027-01-06")).text).not.toMatch(NOTE);
    expect(
      (await plan("2027-01-07")).text.split(board("Newark", "Los Angeles", "From Jan 7, some"))
    ).toHaveLength(2);
  });

  test("the figures and the flight-check APIs stay as they were", async () => {
    // The same number on the 6th and the 7th: only the page's note differs.
    const [sixth, seventh] = await Promise.all(
      ["2027-01-06", "2027-01-07"].map((d) =>
        api(w, `/api/check-flight?flight_number=UA2101&date=${d}`)
      )
    );
    expect(Object.keys(seventh)).toEqual(Object.keys(sixth));
    expect(seventh.message).toBe(sixth.message);
    expect(JSON.stringify(seventh)).not.toContain("Coastliner");
    const any = await api(w, "/api/check-any-flight?flight_number=UA2101&date=2027-01-07", HUB);
    expect(JSON.stringify(any)).not.toContain("Coastliner");
  });

  test("the route board's API carries the note as one added key, on those days alone", async () => {
    const get = (date: string) =>
      api(w, `/api/route-flights?origin=EWR&destination=LAX&date=${date}`);
    expect(await get("2027-01-06")).not.toHaveProperty("odds_note");
    expect((await get("2027-01-07")).odds_note).toEqual({
      text: board("Newark", "Los Angeles", "From Jan 7, some"),
      name: "Coastliner",
      href: "/fleet/a321neo#coastliner",
    });
  });
});

test("a page with no date starts with the day at the origin, not in UTC", async () => {
  // 7 January in UTC and in Newark, still the 6th in Los Angeles.
  const w = world({ now: "2027-01-07T06:00:00Z" });
  expect(noteOf(await html(w, "/check-flight/UA2102"))).toBeNull();
  expect(noteOf(await html(w, "/check-flight/UA2101"))).toMatch(/^Some Newark/);
  w.db.close();
});

describe("in the first days (8 January 2027)", () => {
  let w: World;
  beforeAll(() => {
    w = world({ now: "2027-01-08T15:00:00Z", coast: ["UA2101"] });
    addFlight(w.db, COASTLINERS[0], "UA2101", "EWR", utc("2027-01-09T13:00:00Z"), {
      arrivalAirport: "LAX",
      lastUpdated: w.at,
    });
    // A plane without Starlink, as a live lookup's log keeps it.
    logSighting(w, "UA2103", "EWR", "SFO", OLD[1], utc("2027-01-09T13:00:00Z"));
  });
  afterAll(() => w.db.close());

  test("the pages with no date say it now, with no start date", async () => {
    expect(noteOf(await html(w, "/check-flight/UA2102"))).toBe(oneFlight("Los Angeles", "Newark"));
    expect(noteOf(await html(w, "/route-planner/LAX/EWR"))).toBe(board("Los Angeles", "Newark"));
    const route = await mcpTool(w.app, UA, "predict_route_starlink", {
      origin: "LAX",
      destination: "EWR",
    });
    expect(route.text).toContain(board("Los Angeles", "Newark"));
  });

  test("a day whose plane is assigned gets that plane's answer and no note", async () => {
    for (const [fn, to, tail] of [
      ["UA2101", "LAX", COASTLINERS[0]],
      ["UA2103", "SFO", OLD[1]],
    ]) {
      const page = await html(w, `/check-flight/${fn}/2027-01-09`);
      expect(noteOf(page), fn).toBeNull();
      expect(page).not.toContain("oddsNote");
      expect(noteOf(await html(w, `/route-planner/EWR/${to}?date=2027-01-09`)), fn).toBeNull();
      // The assistant tool looks up live, where the plane is named.
      const dep = utc("2027-01-09T13:00:00Z");
      setAssignmentFetcher(async () => [
        {
          origin: "EWR",
          destination: to,
          departure_time: dep,
          arrival_time: dep + 6 * 3600,
          tail_number: tail,
          aircraft_model: null,
        },
      ]);
      const check = await mcpTool(w.app, UA, "check_flight", {
        flight_number: fn,
        date: "2027-01-09",
      });
      setAssignmentFetcher(async () => []);
      expect(check.text, fn).toContain(tail);
      expect(check.text, fn).not.toMatch(NOTE);
      // The day after has no plane yet.
      expect(noteOf(await html(w, `/check-flight/${fn}/2027-01-10`)), fn).not.toBeNull();
    }
  });

  test("a list with no date keeps the note where every flight has its next plane", async () => {
    for (const [to, city] of [
      ["LAX", "Los Angeles"],
      ["SFO", "San Francisco"],
    ]) {
      const list = await api(w, `/api/route-flights?origin=EWR&destination=${to}`);
      expect(list.flights.every((f: { assignment: unknown }) => f.assignment !== null)).toBe(true);
      const plan = await html(w, `/route-planner?origin=EWR&destination=${to}`);
      expect(noteOf(plan)).toBe(board("Newark", city));
      expect(noteOf(await html(w, `/route-planner/EWR/${to}`))).toBe(board("Newark", city));
    }
  });

  test("under an assigned departure, the note stands beside the odds for other dates", async () => {
    const page = await html(w, "/check-flight/UA2103");
    const text = readableText(page);
    expect(text).toContain("On other dates:");
    expect(noteOf(page)).toBe(oneFlight("Newark", "San Francisco"));
    expect(page.indexOf("data-odds-note")).toBeGreaterThan(page.indexOf("On other dates:"));
  });

  test("the browser's re-check keeps it under odds and drops it under a plane's answer", async () => {
    const page = await html(w, "/check-flight/UA2102/2027-01-10");
    const sent = jsonIsland<Partial<AnswerContext>>(page, "check-flight-config");
    const ctx = { ...sent, nowSec: w.at, zoneFor: () => undefined } as AnswerContext;
    const odds = await api(w, "/api/check-flight?flight_number=UA2102&date=2027-01-10");
    expect(odds.confidence).toBe("predicted");
    expect(noteOf(renderFlightAnswer(odds, ctx).html)).toBe(oneFlight("Los Angeles", "Newark"));
    const segments = [
      { tail_number: "N14102", origin: "LAX", destination: "EWR", hasStarlink: false },
    ];
    const no = renderFlightAnswer(
      { hasStarlink: false, confidence: "verified", flights: [], fallback: { segments } },
      ctx
    );
    expect(no.firm).toBe(true);
    expect(noteOf(no.html)).toBeNull();
    const yes = renderFlightAnswer(
      {
        hasStarlink: true,
        confidence: "verified",
        flights: [{ tail_number: "N74751", departure_airport: "LAX", arrival_airport: "EWR" }],
      },
      ctx
    );
    expect(noteOf(yes.html)).toBeNull();
    // A re-check that names a plane beside odds, or answers by type.
    const named = { ...odds, assignment: { tail_number: "N14102" } };
    expect(noteOf(renderFlightAnswer(named, ctx).html)).toBeNull();
    expect(noteOf(renderFlightAnswer({ ...odds, confidence: "type" }, ctx).html)).toBeNull();
  });

  test("Alaska's flight on the same route, and a stray address, get nothing", async () => {
    const reader = createReaderFactory(w.db)("AS");
    expect(oddsSubfleet(reader, "AS301", "EWR", "SFO", "2027-01-10")).toBeNull();
    const alaska = buildRouteFlightBoard(AIRLINES.AS, reader, "EWR", "SFO", { date: "2027-01-10" });
    expect(alaska.flights.map((f) => f.flight_number)).toContain("AS301");
    expect(alaska.odds_note).toBeUndefined();
    expect(noteOf(await html(w, "/check-flight/AS301/2027-01-10", ALASKA))).toBeNull();
    const ctx = {
      flightNumber: "UA1",
      date: "2027-01-10",
      daysOut: 2,
      nowSec: w.at,
      airlineName: "United Airlines",
      zoneFor: () => undefined,
      oddsNote: { text: "On the <b>Coastliner</b>", name: "Coastliner", href: "https://x.test/#a" },
    } as unknown as AnswerContext;
    const out = renderFlightAnswer(
      { confidence: "predicted", prediction: { probability: 0.2, n_observations: 9 } },
      ctx
    ).html;
    expect(out).toContain("On the &lt;b&gt;Coastliner&lt;/b&gt;");
    expect(out).not.toContain("x.test");
  });
});

describe("the note ends by itself", () => {
  let w: World | undefined;
  afterEach(() => w?.db.close());

  const due = (w: World, fn: string, from: string, to: string) =>
    oddsSubfleet(createReaderFactory(w.db)("UA"), fn, from, to, null) !== null;

  test("for a number once Coastliners carry half the weight behind its odds", async () => {
    w = world({ now: "2027-01-11T15:00:00Z", coast: ["UA2101"] });
    expect(due(w, "UA2101", "EWR", "LAX")).toBe(true);
    w.db.close();
    w = world({ now: "2027-01-22T15:00:00Z", coast: ["UA2101", "UA2102", "UA2103"] });
    expect(due(w, "UA2101", "EWR", "LAX")).toBe(false);
    expect(noteOf(await html(w, "/check-flight/UA2101/2027-01-30"))).toBeNull();
    expect(noteOf(await html(w, "/route-planner/EWR/LAX?date=2027-01-30"))).toBeNull();
  });

  test("not for a number still on older planes where another flies the Coastliner", () => {
    w = world({ now: "2027-01-22T15:00:00Z", coast: ["UA2101"] });
    fly(w.db, w.at, "UA2111", "EWR", "LAX", []);
    expect(due(w, "UA2111", "EWR", "LAX")).toBe(true);
    expect(due(w, "UA2101", "EWR", "LAX")).toBe(false);
  });

  test("from 21 January on a route where no Coastliner was seen that week", () => {
    w = world({ now: "2027-01-20T15:00:00Z" });
    expect(due(w, "UA2102", "LAX", "EWR")).toBe(true);
    w.db.close();
    w = world({ now: "2027-01-21T15:00:00Z" });
    expect(due(w, "UA2102", "LAX", "EWR")).toBe(false);
  });

  test("also where the fleet sheet stops listing the planes under the code", () => {
    w = world({ now: "2027-01-22T15:00:00Z", coast: ["UA2101"], noCode: true });
    fly(w.db, w.at, "UA2111", "EWR", "LAX", []);
    expect(due(w, "UA2111", "EWR", "LAX")).toBe(false);
  });

  test("where every plane behind the odds has Starlink: they aren't too low", () => {
    const w = world({ now: "2027-01-08T15:00:00Z", max: ["UA2101"] });
    expect(due(w, "UA2101", "EWR", "LAX")).toBe(false);
    expect(due(w, "UA2102", "LAX", "EWR")).toBe(true);
    w.db.close();
  });

  test("everywhere after 30 June", () => {
    for (const [now, want] of [
      ["2027-06-30T15:00:00Z", true],
      ["2027-07-01T15:00:00Z", false],
    ] as const) {
      w = world({ now, coast: ["UA2101"] });
      fly(w.db, w.at, "UA2111", "EWR", "LAX", []);
      expect(due(w, "UA2111", "EWR", "LAX"), now).toBe(want);
      if (want) w.db.close();
    }
  });
});

describe("the figures", () => {
  test("a number's odds are the same with and without a note due", () => {
    const noted = world({ now: "2027-01-08T15:00:00Z" });
    const p = predictLegOrFlight(createReaderFactory(noted.db)("UA"), "UA2101", "EWR", "LAX");
    noted.db.close();
    // The same history with no plane under the Coastliner's code.
    const plain = world({ now: "2027-01-08T15:00:00Z", noCode: true });
    const q = predictLegOrFlight(createReaderFactory(plain.db)("UA"), "UA2101", "EWR", "LAX");
    plain.db.close();
    expect(p).toEqual(q);
  });
});
