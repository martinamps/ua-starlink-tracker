/**
 * A route board's aircraft label beside an assigned tail names that plane's
 * own type. On 18 Dec 2026 United's first CRJ450 (N963SW) flew UA5496, usually
 * a CRJ550, and UA4636, usually a CRJ200; the boards printed the usual types
 * beside the CRJ450 tail. The usual types stay where no plane is assigned.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import type {
  RouteFlightAssignment,
  RouteFlightBoard,
  RouteFlightRow,
} from "../src/api/route-flights";
import { renderRouteFlights } from "../src/client/route-flights";
import { RouteFlightsSection } from "../src/components/route-flights";
import { rowAircraft } from "../src/components/route-flights-copy";
import { departureLocalDate } from "../src/database/assignment-log";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, makeFreshDb, req } from "./helpers";

function assigned(tail: string, name: string | null): RouteFlightAssignment {
  return {
    date: "2026-12-18",
    departure_time: 1797622800,
    tail_number: tail,
    aircraft_type: name,
    aircraft_name: name,
    starlink: "verified",
    past: false,
    label: `Fri Dec 18 · ${tail}`,
  };
}

function row(fn: string, over: Partial<RouteFlightRow> = {}): RouteFlightRow {
  return {
    flight_number: fn,
    typical_departure: "1:40 PM",
    departure_label: "usually 1:40 PM",
    weekdays: [],
    departures_logged: 7,
    established: true,
    operates_on_date: null,
    probability: 0.92,
    n_observations: 7,
    n_effective: 6,
    trend: null,
    history: null,
    confidence: "medium",
    basis: "flight_history",
    fleet_share: null,
    flown_share: null,
    enough_history: true,
    odds_label: "92%",
    aircraft_types: ["CRJ550", "CRJ200"],
    assignment: null,
    page: `/check-flight/${fn}`,
    summary: "",
    ...over,
  };
}

const board = (
  flights: RouteFlightRow[],
  over: Partial<RouteFlightBoard> = {}
): RouteFlightBoard => ({
  origin: "ORD",
  destination: "SBN",
  airline: "United",
  date: null,
  weekday: null,
  nonstop: true,
  min_observations: 5,
  flights,
  note: "",
  ...over,
});

/** The row's phone-only type label and its Aircraft cell, as a board draws them. */
function labels(html: string, fn: string): { phone: string | null; column: string } {
  const tr =
    html
      .replace(/<!-- -->/g, "")
      .split("<tr")
      .find((t) => t.includes(`>${fn}</a>`)) ?? "";
  const phone = tr.match(/sm:hidden">\s*·\s*([^<]*)</)?.[1] ?? null;
  const column = tr.match(/<td[^>]*text-secondary[^>]*>([^<]*)</)?.[1] ?? "";
  return { phone, column };
}

describe("rowAircraft", () => {
  test("an assigned plane of known type is named by its own type alone", () => {
    expect(rowAircraft(row("UA5496", { assignment: assigned("N963SW", "CRJ450") }))).toEqual([
      "CRJ450",
    ]);
  });

  test("no plane, a plane of unknown type, or a board cached before the name keep the usual types", () => {
    const usual = ["CRJ550", "CRJ200"];
    expect(rowAircraft(row("UA5373"))).toEqual(usual);
    expect(rowAircraft(row("UA5496", { assignment: assigned("N963SW", null) }))).toEqual(usual);
    const { aircraft_name: _, ...older } = assigned("N963SW", "CRJ-450");
    expect(
      rowAircraft(row("UA5496", { assignment: older as unknown as RouteFlightAssignment }))
    ).toEqual(usual);
  });
});

describe("the route page and the planner bundle draw the assigned plane's type", () => {
  const rows = [
    row("UA5496", { assignment: assigned("N963SW", "CRJ450") }),
    row("UA5373"),
    row("UA5999", { aircraft_types: [] }),
  ];
  const server = renderToStaticMarkup(
    createElement(RouteFlightsSection, {
      board: board(rows),
      path: "/route-planner/ORD/SBN",
      plannerHref: "/route-planner/ORD/SBN",
    })
  );
  const planner = renderRouteFlights(board(rows, { date: "2026-12-18", weekday: "Fri" }));

  for (const [name, html] of [
    ["route page", server],
    ["planner bundle", planner],
  ] as const) {
    test(`${name}: assigned tail's type, usual types otherwise, a dash for none`, () => {
      expect(labels(html, "UA5496")).toEqual({ phone: "CRJ450", column: "CRJ450" });
      expect(labels(html, "UA5373")).toEqual({ phone: "CRJ550", column: "CRJ550, CRJ200" });
      expect(labels(html, "UA5999")).toEqual({ phone: null, column: "—" });
    });
  }

  test("a planner list for no one day keeps the usual types", () => {
    const usual = { phone: "CRJ550", column: "CRJ550, CRJ200" };
    expect(labels(renderRouteFlights(board(rows)), "UA5496")).toEqual(usual);
  });
});

describe("a CRJ450 on a flight that usually flies a CRJ550", () => {
  const UA = SITES.united.canonicalHost;
  const now = unixNow();
  const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
  const at = (offsetDays: number) => dayStart + offsetDays * DAY_SEC + 19 * 3600;
  let db: Database;
  let app: ReturnType<typeof createApp>;

  function log(tail: string, dep: number) {
    db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', 'UA5496', ?, 'ORD', 'SBN', ?, NULL, ?, ?, ?, ?)`
    ).run(departureLocalDate("ORD", dep), tail, dep, dep + 3600, now, now);
  }

  beforeAll(() => {
    db = makeFreshDb();
    addPlane(db, "N685SK", "Starlink", { aircraft: "CRJ-550" });
    addFleet(db, "N685SK", "confirmed", { aircraftType: "Mitsubishi CRJ-550" });
    addPlane(db, "N963SW", "Starlink", { aircraft: "CRJ-450" });
    addFleet(db, "N963SW", "confirmed", { aircraftType: "CRJ-450" });
    for (const d of [-6, -5, -4, -3, -2]) log("N685SK", at(d));
    log("N963SW", at(1));
    addFlight(db, "N963SW", "UA5496", "ORD", at(1), { arrivalAirport: "SBN", lastUpdated: now });
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES ('UA5496', 'ORD', 'SBN', 3600, ?, ?, 5)`
    ).run(now - 9 * DAY_SEC, now - 3600);
    app = createApp(db);
  });

  test("the answer names the assigned plane's type beside the flight's usual ones", async () => {
    const res = await app.dispatch(req("/api/route-flights?origin=ORD&destination=SBN", UA));
    const f = (await res.json()).flights.find(
      (r: RouteFlightRow) => r.flight_number === "UA5496"
    ) as RouteFlightRow;
    expect(f.assignment?.tail_number).toBe("N963SW");
    expect(f.assignment?.aircraft_name).toBe("CRJ450");
    expect(f.aircraft_types).toContain("CRJ550");
    expect(f.aircraft_types).not.toContain("CRJ450");
  });

  test("the planner page's board labels the row CRJ450", async () => {
    const res = await app.dispatch(
      req("/route-planner/ORD/SBN", UA, {
        headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" },
      })
    );
    expect(res.status).toBe(200);
    expect(labels(await res.text(), "UA5496")).toEqual({ phone: "CRJ450", column: "CRJ450" });
  });
});
