/**
 * The planner's list of nonstops when no date was chosen.
 *
 * It led with the flights that have a Starlink plane today or tomorrow, each
 * with a green "Starlink". On 29 Dec 2026 every first-time reader with a trip
 * in January took that for a yes about their own flight until a second look,
 * and it put the worse flight first: San Francisco to Seattle opened with a
 * 45% flight, above one at 72%. So a list for no one day goes by the usual
 * odds and shows those, and names the next plane's day before what it has.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import {
  type RouteFlightAssignment,
  type RouteFlightBoard,
  type RouteFlightRow,
  buildRouteFlightBoard,
} from "../src/api/route-flights";
import { renderRouteFlights } from "../src/client/route-flights";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, bodyOf, makeFreshDb } from "./helpers";

const plane = (over: Partial<RouteFlightAssignment> = {}): RouteFlightAssignment => ({
  date: "2026-12-29",
  departure_time: 1_798_560_000,
  tail_number: "N37409",
  aircraft_type: "B739",
  aircraft_name: "737-900",
  starlink: "verified",
  past: false,
  label: "Tue Dec 29 · N37409",
  ...over,
});

const row = (fn: string, probability: number | null, over: Partial<RouteFlightRow> = {}) =>
  ({
    flight_number: fn,
    departure_label: "usually 6:32 PM",
    established: true,
    not_seen_since: null,
    operates_on_date: null,
    probability,
    n_observations: 72,
    trend: null,
    history: null,
    basis: "flight_history",
    fleet_share: null,
    flown_share: null,
    enough_history: probability !== null,
    odds_label: probability === null ? "Not enough history" : `${Math.round(probability * 100)}%`,
    aircraft_types: ["757"],
    assignment: null,
    page: `/check-flight/${fn}`,
    ...over,
  }) as RouteFlightRow;

/** In the API's order: Starlink planes first, then by odds, one-offs, stopped. */
const FLIGHTS = [
  row("UA1730", 0.45, { assignment: plane() }),
  row("UA2159", 0.72),
  row("UA433", 0.53, { assignment: plane({ starlink: "none" }) }),
  row("UA9", null),
  row("UA777", 0.9, { established: false }),
  row("UA3498", 0.95, { not_seen_since: "2026-12-16" }),
];
const BOARD = {
  origin: "SFO",
  destination: "SEA",
  airline: "United",
  date: null,
  weekday: null,
  nonstop: true,
  min_observations: 3,
  flights: FLIGHTS,
  note: "Odds come from recent flights.",
} as RouteFlightBoard;

const words = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const rowsOf = (html: string) => html.split("<tr ").slice(1);
const listedIn = (html: string) => rowsOf(html).map((r) => r.match(/>(UA\d+)<\/a>/)?.[1]);

describe("a list for no one day", () => {
  const html = renderRouteFlights(BOARD);

  test("goes by the usual odds; one-offs and stopped flights stay last", () => {
    expect(listedIn(html)).toEqual(["UA2159", "UA433", "UA1730", "UA9", "UA777", "UA3498"]);
    expect(words(html)).toContain("best odds first");
  });

  test("shows each flight's usual odds, and says so", () => {
    expect(words(html)).toContain("Usual Odds");
    const lead = words(rowsOf(html)[2]);
    expect(lead).toContain("45%");
    expect(lead).not.toContain("other days");
  });

  test("names the day before the word, in plain muted text", () => {
    expect(rowsOf(html)[2]).toContain(
      '<div class="text-xs text-muted">Tue Dec 29 only: Starlink</div>'
    );
    expect(words(rowsOf(html)[1])).toContain("Tue Dec 29 only: No Starlink");
    expect(html).not.toContain("rounded-full");
    expect(html).not.toContain("✓");
  });

  test("says of every plane that it is Starlink that is or isn't known", () => {
    const said = (over: Partial<RouteFlightAssignment>) =>
      words(
        renderRouteFlights({ ...BOARD, flights: [row("UA1", 0.5, { assignment: plane(over) })] })
      );
    expect(said({ starlink: "unknown" })).toContain("Tue Dec 29 only: Starlink not checked yet");
    expect(said({ likely: true })).toContain("Tue Dec 29 only: Starlink likely");
    expect(said({ probably: true })).toContain("Tue Dec 29 only: Starlink probably");
    expect(said({ unconfirmed: true })).toContain("Tue Dec 29 only: Starlink not confirmed");
  });

  test("leaves the answer it was given as it was", () => {
    expect(BOARD.flights.map((f) => f.flight_number)[0]).toBe("UA1730");
    expect(BOARD.flights[0].assignment).not.toBeNull();
  });
});

test("a list for a chosen day keeps the answer's order, its pills and its ticks", () => {
  const html = renderRouteFlights({ ...BOARD, date: "2026-12-29", weekday: "Tue" });
  expect(listedIn(html)).toEqual(FLIGHTS.map((f) => f.flight_number));
  expect(rowsOf(html)[0]).toContain("Tue Dec 29 · N37409 ✓</span>");
  expect(words(html)).not.toContain("Usual");
  expect(words(html)).not.toContain("only:");
});

describe("drawn from the records", () => {
  const UA = SITES.united.canonicalHost;
  const now = Math.floor(Date.now() / 1000);
  let db: Database;

  function log(
    fn: string,
    dep: number,
    hours: number | null,
    pair: [string, string] = ["SFO", "SEA"],
    tail = "N37409"
  ) {
    db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
    ).run(
      fn,
      departureLocalDate(pair[0], dep),
      ...pair,
      tail,
      dep,
      hours === null ? null : dep + hours * 3600,
      now,
      now
    );
  }
  /** A day's clock time in UTC, `n` days from today. */
  const utc = (n: number, hour: number) => Math.floor(now / 86_400 + n) * 86_400 + hour * 3600;
  const lands = (fn: string, o: string, d: string) =>
    buildRouteFlightBoard(AIRLINES.UA, createReaderFactory(db)("UA"), o, d).flights.find(
      (f) => f.flight_number === fn
    )?.arrival_label;

  beforeAll(() => {
    db = makeFreshDb();
    addPlane(db, "N37409", "Starlink", { aircraft: "Boeing 737-900" });
    addFleet(db, "N37409", "confirmed", { aircraftType: "Boeing 737-900" });
    addFleet(db, "N37410", "negative", { aircraftType: "Boeing 737-900" });
    for (const n of [-6, -5, -4, -3, -2]) {
      log("UA100", utc(n, 18), 2);
      log("UA200", utc(n, 20), 2, ["SFO", "SEA"], "N37410");
      log("UA300", utc(n, 6), 5.5, ["SFO", "EWR"]);
      log("UA301", utc(n, 6), 40, ["SFO", "EWR"]);
      log("UA302", utc(n, 6), null, ["SFO", "EWR"]);
      log("UA400", utc(n, 21), 7.7, ["GUM", "HNL"]);
    }
    log("UA200", utc(1, 20), 2);
    addFlight(db, "N37409", "UA200", "SFO", utc(1, 20), {
      arrivalAirport: "SEA",
      lastUpdated: now,
    });
  });

  test("a row says when the flight lands, on the destination's clock", () => {
    expect(lands("UA100", "SFO", "SEA")).toMatch(/^lands \d{1,2}:00 (AM|PM)$/);
    expect(lands("UA300", "SFO", "EWR")).toMatch(/^lands \d{1,2}:30 AM the next day$/);
    // Across the date line, a morning in Guam lands on the day before.
    expect(lands("UA400", "GUM", "HNL")).toMatch(/^lands .+ the day before$/);
  });

  test("and nothing where the landing is unknown or can't be right", () => {
    expect(lands("UA301", "SFO", "EWR")).toBeUndefined();
    expect(lands("UA302", "SFO", "EWR")).toBeUndefined();
  });

  test("the server's page says that no date was chosen, above the same list", async () => {
    const app = createApp(db);
    const { text } = await bodyOf(app, "/route-planner?origin=SFO&destination=SEA", UA);
    const html = text.replace(/<!--[^>]*-->/g, "");
    expect(listedIn(html).slice(0, 2)).toEqual(["UA100", "UA200"]);
    expect(html.indexOf("No date chosen, ")).toBeGreaterThan(0);
    expect(html.indexOf("No date chosen, ")).toBeLessThan(html.indexOf(">UA100</a>"));
    expect(words(rowsOf(html)[1])).toContain(" only: Starlink");
    const day = departureLocalDate("SFO", utc(1, 20));
    const dated = await bodyOf(app, `/route-planner?origin=SFO&destination=SEA&date=${day}`, UA);
    expect(dated.text).not.toContain("No date chosen");
    expect(listedIn(dated.text)[0]).toBe("UA200");
  });
});
