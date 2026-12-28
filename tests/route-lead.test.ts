/**
 * The route page's first sentence (routeLead): one dated answer above the
 * table, the line an assistant quotes when it fetches /route-planner/{o}/{d}
 * and a reader takes in first. Before it, the page opened with its question
 * and a table, and stated neither the answer nor a date anywhere above it.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import {
  type RouteFlightBoard,
  type RouteFlightRow,
  buildRouteFlightBoard,
} from "../src/api/route-flights";
import { bestOddsRow, upcomingStarlink } from "../src/components/route-flights-copy";
import { zonedShortDate } from "../src/components/ui/format";
import { createReaderFactory } from "../src/database/reader";
import { createApp, routeLead, routeMetaDescription } from "../src/server/app";
import { routePairLabel } from "../src/utils/airport-places";
import { airportTimezone } from "../src/utils/airport-tz";
import { routeBoardDateOk } from "../src/utils/board-date";
import { addFlight, addPlane, makeFreshDb, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const now = Math.floor(Date.now() / 1000);

function row(fn: string, over: Partial<RouteFlightRow> = {}): RouteFlightRow {
  return {
    flight_number: fn,
    typical_departure: "8:00 AM",
    departure_label: "usually 8:00 AM",
    weekdays: [],
    departures_logged: 10,
    established: true,
    operates_on_date: null,
    probability: 0.1,
    n_observations: 10,
    n_effective: 8,
    trend: null,
    history: null,
    confidence: "medium",
    basis: "flight_history",
    fleet_share: null,
    flown_share: null,
    enough_history: true,
    odds_label: "10%",
    aircraft_types: ["737 MAX 9"],
    assignment: null,
    page: `/check-flight/${fn}`,
    summary: "",
    ...over,
  };
}

function assigned(
  starlink: "verified" | "listed" | "none",
  departure_time: number,
  past = false
): NonNullable<RouteFlightRow["assignment"]> {
  return {
    date: "2026-12-20",
    departure_time,
    tail_number: "N1TEST",
    aircraft_type: "737 MAX 9",
    starlink,
    past,
    label: "Sun Dec 20 · N1TEST",
  };
}

function board(flights: RouteFlightRow[], over: Partial<RouteFlightBoard> = {}): RouteFlightBoard {
  return {
    origin: "ORD",
    destination: "DEN",
    airline: "United",
    date: null,
    weekday: null,
    nonstop: flights.length > 0,
    min_observations: 3,
    flights,
    note: "Odds come from recent flights.",
    ...over,
  };
}

const asOf = `As of ${zonedShortDate(now, airportTimezone("ORD") ?? "UTC")}`;
const pair = routePairLabel("ORD", "DEN");

describe("routeLead", () => {
  test("a Starlink plane assigned: how many of the nonstops, and the next, dated", () => {
    const b = board([
      row("UA1", { assignment: assigned("verified", now + 9 * HOUR) }),
      row("UA2", { assignment: assigned("listed", now + 3 * HOUR) }),
      row("UA3"),
    ]);
    const lead = routeLead(AIRLINES.UA, b, now);
    expect(lead).toStartWith(
      `${asOf}, 2 of the 3 United nonstops from ${pair} seen in the past week have a Starlink plane assigned in the next 48 hours. The next is UA2 on `
    );
    expect(lead).toEndWith(".");
  });

  test("none assigned: says so, and names the best odds as printed", () => {
    const b = board([
      row("UA1", { probability: 0.07, odds_label: "7%" }),
      row("UA2", { probability: 0.31, odds_label: "31%" }),
      row("UA3", { probability: 0.004, odds_label: "<1%" }),
    ]);
    expect(routeLead(AIRLINES.UA, b, now)).toBe(
      `${asOf}, none of the 3 United nonstops from ${pair} seen in the past week has a Starlink plane assigned in the next 48 hours. Best odds after that: UA2 at 31%.`
    );
  });

  test("one nonstop reads as the only one, either way", () => {
    expect(routeLead(AIRLINES.UA, board([row("UA9", { odds_label: "12%" })]), now)).toBe(
      `${asOf}, the only United nonstop from ${pair} seen in the past week has no Starlink plane assigned in the next 48 hours. Best odds after that: UA9 at 12%.`
    );
    const one = routeLead(
      AIRLINES.UA,
      board([row("UA9", { assignment: assigned("verified", now + 5 * HOUR) })]),
      now
    );
    expect(one).toStartWith(
      `${asOf}, the only United nonstop from ${pair} seen in the past week has a Starlink plane assigned in the next 48 hours: UA9 on `
    );
  });

  test("a flight already assigned another plane, or with no figure, is no best odds", () => {
    const b = board([
      row("UA1", { probability: 0.6, odds_label: "60%", assignment: assigned("none", now + HOUR) }),
      row("UA2", { probability: 0.2, odds_label: "None" }),
      row("UA3", { probability: null, enough_history: false, odds_label: "Not enough history" }),
      row("UA4", { probability: 0, odds_label: "0%" }),
    ]);
    expect(bestOddsRow(b)).toBeNull();
    expect(routeLead(AIRLINES.UA, b, now)).toBe(
      `${asOf}, none of the 4 United nonstops from ${pair} seen in the past week has a Starlink plane assigned in the next 48 hours.`
    );
    // A plane that already flew is history, not the next departure's answer.
    const flown = board([
      row("UA5", {
        probability: 0.4,
        odds_label: "40%",
        assignment: assigned("verified", now - HOUR, true),
      }),
    ]);
    expect(upcomingStarlink(flown)).toEqual([]);
    expect(bestOddsRow(flown)?.flight_number).toBe("UA5");
  });

  test("odds priced on the airline's chart: a none speaks only for the planes we know have it", () => {
    const chart = {
      probability: 0.4,
      odds_label: "~40%",
      basis: "aircraft_type" as const,
      flown_share: { per: "Alaska", as_of: null },
    };
    const mixed = board([
      row("AS1", chart),
      row("AS2", { ...chart, assignment: assigned("none", now + 2 * HOUR) }),
    ]);
    expect(routeLead(AIRLINES.AS, mixed, now)).toBe(
      `${asOf}, none of the 2 Alaska nonstops from ${pair} seen in the past week has a known Starlink plane assigned in the next 48 hours. Best odds after that: AS1 at ~40%.`
    );
    const one = board([row("AS2", { ...chart, assignment: assigned("none", now + 2 * HOUR) })]);
    expect(routeLead(AIRLINES.AS, one, now)).toBe(
      `${asOf}, the only Alaska nonstop from ${pair} seen in the past week has no known Starlink plane assigned in the next 48 hours.`
    );
    expect(routeLead(AIRLINES.AS, board([row("AS1", chart)]), now)).toBe(
      `${asOf}, the only Alaska nonstop from ${pair} seen in the past week has no known Starlink plane assigned in the next 48 hours. Best odds after that: AS1 at ~40%.`
    );
  });

  test("every nonstop given a plane without Starlink: none, with no odds to quote", () => {
    const b = board([
      row("UA1", { assignment: assigned("none", now + HOUR) }),
      row("UA2", { assignment: assigned("none", now + 5 * HOUR) }),
    ]);
    expect(routeLead(AIRLINES.UA, b, now)).toBe(
      `${asOf}, none of the 2 United nonstops from ${pair} seen in the past week has a Starlink plane assigned in the next 48 hours.`
    );
    expect(
      routeLead(AIRLINES.UA, board([row("UA1", { assignment: assigned("none", now + HOUR) })]), now)
    ).toBe(
      `${asOf}, the only United nonstop from ${pair} seen in the past week has no Starlink plane assigned in the next 48 hours.`
    );
  });

  test("a new flight priced by aircraft type, with no plane yet, is quoted as the best odds", () => {
    const b = board([
      row("UA1", { probability: 0.05, odds_label: "5%", assignment: assigned("none", now + HOUR) }),
      row("UA5444", {
        probability: 0.995,
        odds_label: "~>99%",
        basis: "aircraft_type",
        enough_history: false,
        n_observations: 0,
      }),
    ]);
    expect(bestOddsRow(b)?.flight_number).toBe("UA5444");
    expect(routeLead(AIRLINES.UA, b, now)).toBe(
      `${asOf}, none of the 2 United nonstops from ${pair} seen in the past week has a Starlink plane assigned in the next 48 hours. Best odds after that: UA5444 at ~>99% by aircraft type.`
    );
    const lone = board([
      row("UA5444", {
        probability: 0.995,
        odds_label: "~>99%",
        basis: "aircraft_type",
        enough_history: false,
      }),
    ]);
    expect(routeLead(AIRLINES.UA, lone, now)).toBe(
      `${asOf}, the only United nonstop from ${pair} seen in the past week has no Starlink plane assigned in the next 48 hours. Best odds after that: UA5444 at ~>99% by aircraft type.`
    );
  });

  test("every nonstop with a Starlink plane reads as all of them, or both", () => {
    const all = board([
      row("UA1", { assignment: assigned("verified", now + 9 * HOUR) }),
      row("UA2", { assignment: assigned("listed", now + 3 * HOUR) }),
      row("UA3", { assignment: assigned("listed", now + 6 * HOUR) }),
    ]);
    const lead = routeLead(AIRLINES.UA, all, now);
    expect(lead).toStartWith(
      `${asOf}, all 3 United nonstops from ${pair} seen in the past week have a Starlink plane assigned in the next 48 hours. The next is UA2 on `
    );
    expect(lead).not.toContain(" of the ");
    expect(routeLead(AIRLINES.UA, board(all.flights.slice(0, 2)), now)).toStartWith(
      `${asOf}, both United nonstops from ${pair} seen in the past week have a Starlink plane assigned in the next 48 hours. The next is UA2 on `
    );
  });

  test("a board filtered to one day, or with no nonstop, has no lead", () => {
    expect(routeLead(AIRLINES.UA, board([row("UA1")], { date: "2026-12-20" }), now)).toBeNull();
    expect(routeLead(AIRLINES.UA, board([]), now)).toBeNull();
  });

  test("the date is the origin's own day, UTC where no zone is held", () => {
    const b = board([row("UA1")], { origin: "QQX", utc_times: true });
    expect(routeLead(AIRLINES.UA, b, now)).toStartWith(`As of ${zonedShortDate(now, "UTC")}, `);
  });

  test("United follows only its Starlink planes: a flight showing no plane is never 'no plane yet'", () => {
    // SFO to EWR on 777s and 787s: daily nonstops whose planes the updater
    // doesn't poll, so none shows a plane in the window though United has
    // assigned one. The answer is "no Starlink plane", not "no plane".
    const sfoEwr = board(
      [
        row("UA1205", { probability: 0.004, odds_label: "<1%", aircraft_types: ["777-200"] }),
        row("UA1909", { probability: 0.01, odds_label: "1%", aircraft_types: ["787-9"] }),
      ],
      { origin: "SFO", destination: "EWR" }
    );
    const at = `As of ${zonedShortDate(now, airportTimezone("SFO") ?? "UTC")}`;
    const lead = routeLead(AIRLINES.UA, sfoEwr, now);
    expect(lead).toBe(
      `${at}, none of the 2 United nonstops from ${routePairLabel("SFO", "EWR")} seen in the past week has a Starlink plane assigned in the next 48 hours. Best odds after that: UA1909 at 1%.`
    );
    const desc = routeMetaDescription(AIRLINES.UA, sfoEwr, ["UA1205", "UA1909"], 400);
    expect(desc).toContain("None has a Starlink plane assigned in the next 48 hours.");
    for (const text of [lead ?? "", desc]) {
      expect(text).not.toContain("no plane");
      expect(text).not.toContain("a plane assigned");
      expect(text).not.toContain(" yet");
    }
  });

  test("the description says both for two, and hedges as the lead does", () => {
    const hedged = board([
      row("AS1", {
        probability: 0.4,
        odds_label: "~40%",
        basis: "aircraft_type",
        flown_share: { per: "Alaska", as_of: null },
      }),
    ]);
    expect(routeMetaDescription(AIRLINES.AS, hedged, ["AS1"], 400)).toContain(
      "It has no known Starlink plane assigned in the next 48 hours."
    );
    expect(
      routeMetaDescription(AIRLINES.AS, board([...hedged.flights, row("AS2")]), ["AS1", "AS2"], 400)
    ).toContain(
      `Starlink odds for both Alaska ${pair} nonstops seen in the past week. None has a known Starlink plane assigned in the next 48 hours.`
    );
  });

  test("the description counts the same assigned flights as the lead", () => {
    const b = board([
      row("UA1", { assignment: assigned("verified", now + 9 * HOUR) }),
      row("UA2", { assignment: assigned("none", now + 3 * HOUR) }),
    ]);
    expect(upcomingStarlink(b).map((a) => a.fn)).toEqual(["UA1"]);
    expect(routeMetaDescription(AIRLINES.UA, b, ["UA1", "UA2"], 400)).toContain(
      "1 of the past week's 2 United"
    );
    expect(routeLead(AIRLINES.UA, b, now)).toContain("1 of the 2 United nonstops");
  });

  test("the description's assigned count reads all N, both and the only, as the lead does", () => {
    const flying = (fn: string, hours: number) =>
      row(fn, { assignment: assigned("verified", now + hours * HOUR) });
    const nine = board(Array.from({ length: 9 }, (_, i) => flying(`UA${i + 1}`, i + 1)));
    const fns = nine.flights.map((f) => f.flight_number);
    const all = routeMetaDescription(AIRLINES.UA, nine, fns, 400);
    expect(all).toStartWith(
      `All 9 of the past week's United ${pair} nonstops have a Starlink plane assigned in the next 48 hours. The next is UA1 on `
    );
    expect(routeLead(AIRLINES.UA, nine, now)).toContain("all 9 United nonstops");

    const two = board([flying("UA1", 2), flying("UA2", 5)]);
    expect(routeMetaDescription(AIRLINES.UA, two, ["UA1", "UA2"], 400)).toStartWith(
      `Both of the past week's United ${pair} nonstops have a Starlink plane assigned`
    );

    const one = board([flying("UA1", 2)]);
    const only = routeMetaDescription(AIRLINES.UA, one, ["UA1"], 400);
    expect(only).toStartWith(
      `The past week's only United ${pair} nonstop has a Starlink plane assigned in the next 48 hours: UA1 on `
    );
    expect(only).not.toContain("The next is");

    // The count is the board's, so it says whose: the page links more numbers.
    for (const text of [all, only, routeMetaDescription(AIRLINES.UA, two, ["UA1", "UA2"], 400)]) {
      expect(text.toLowerCase()).toContain("the past week's ");
      expect(text).not.toMatch(/\b(\d+) of \1\b/);
      expect(text).not.toContain("nonstops has");
    }
  });
});

describe("the route page states it first", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;
  beforeAll(() => {
    db = makeFreshDb();
    addPlane(db, "N1LEAD", "Starlink");
    addFlight(db, "N1LEAD", "UA100", "ORD", now + 3 * HOUR, { arrivalAirport: "DEN" });
    app = createApp(db);
  });

  const page = async (path: string) =>
    (
      await app.dispatch(
        req(path, UA, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
      )
    ).text();

  test("the lead sits between the question and the table, the same for every reader", async () => {
    const b = buildRouteFlightBoard(AIRLINES.UA, createReaderFactory(db)("UA"), "ORD", "DEN", {});
    const lead = routeLead(AIRLINES.UA, b);
    expect(lead).toStartWith("As of ");
    const html = (await page("/route-planner/ORD/DEN")).replace(/<!-- -->/g, "");
    const at = html.indexOf(lead ?? "∅");
    expect(at).toBeGreaterThan(html.indexOf("</h1>"));
    expect(at).toBeLessThan(html.indexOf('id="all-flights"'));
    const bot = await (
      await app.dispatch(
        req("/route-planner/ORD/DEN", UA, {
          headers: {
            Accept: "text/html",
            "x-forwarded-for": "127.0.0.1",
            "User-Agent": "Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)",
          },
        })
      )
    ).text();
    expect(bot.replace(/<!-- -->/g, "")).toContain(lead ?? "∅");
  });

  test("a dated board keeps its old header", async () => {
    // From the clock, not typed: a day more than one behind it is dropped,
    // and the board falls back to the undated one this test rules out.
    const day = new Date((now + 7 * 86_400) * 1000).toISOString().slice(0, 10);
    expect(routeBoardDateOk(day, now)).toBe(true);
    const html = await page(`/route-planner/ORD/DEN?date=${day}`);
    expect(html).not.toContain("As of ");
  });
});
