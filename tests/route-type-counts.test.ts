/**
 * A route page whose nonstops are all unlikely to have Starlink says which
 * types fly them and how many of each have it, each linked to its type page:
 * "These nonstops fly the 777 (1 of 6 have Starlink) and 757 (0 of 6)." Asked
 * why SFO to Newark never has Starlink, the page gave the odds but not the
 * reason, which is the fleet: 757s have none, few 777s and 787s do yet.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import type { RouteFlightBoard, RouteFlightRow } from "../src/api/route-flights";
import RoutePage, { type RouteTypeCount } from "../src/components/route-page";
import { logFlightAssignments } from "../src/database/assignment-log";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const DAY = 86400;
const HOUR = 3600;
const now = Math.floor(Date.now() / 1000);

let db: Database;
let app: ReturnType<typeof createApp>;

const text = async (path: string) => {
  const res = await app.dispatch(
    req(path, UA, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
  );
  expect(res.status).toBe(200);
  return readableText(await res.text())
    .replace(/<!-- -->/g, "")
    .replace(/<[^>]+>/g, "");
};

const typeLine = (t: string) =>
  t.match(/(This nonstop|These nonstops) (mostly )?(flies|fly) [^.]*\./)?.[0];

function fly(fn: string, tail: string, from: string, to: string, dep: number) {
  logFlightAssignments(
    db,
    "UA",
    tail,
    [
      {
        flight_number: fn,
        departure_airport: from,
        arrival_airport: to,
        departure_time: dep,
        arrival_time: dep + 5 * HOUR,
      },
    ],
    now
  );
}

beforeAll(() => {
  db = makeFreshDb();
  // Six 777s, one with Starlink; six 757s, none.
  for (let i = 0; i < 6; i++) {
    addFleet(db, `N7${i}0UA`, i === 0 ? "confirmed" : null, {
      aircraftType: "Boeing 777-200",
      verifiedWifi: i === 0 ? "Starlink" : "Panasonic",
    });
    addFleet(db, `N5${i}0UA`, null, { aircraftType: "Boeing 757-200", verifiedWifi: "Panasonic" });
  }
  addPlane(db, "N700UA", "Starlink", { aircraft: "Boeing 777-200" });
  for (let d = 1; d <= 6; d++) {
    // SFO-BOS, a route without a Coastliner note: a 757 number and a 777 number on the 777s without Starlink.
    fly("UA1", `N5${d % 6}0UA`, "SFO", "BOS", now - d * DAY);
    fly("UA2", `N7${(d % 5) + 1}0UA`, "SFO", "BOS", now - d * DAY + 3 * HOUR);
    // SFO-IAD: the one Starlink 777.
    fly("UA3", "N700UA", "SFO", "IAD", now - d * DAY);
  }
  // ...assigned to tomorrow's departure.
  fly("UA3", "N700UA", "SFO", "IAD", now + DAY);
  app = createApp(db);
});

describe("route page: the types behind a 'none is likely' answer", () => {
  test("names each type with its count", async () => {
    const t = await text("/route-planner/SFO/BOS");
    expect(t).toContain("none of the 2 United nonstops");
    expect(typeLine(t)).toBe("These nonstops fly the 777 (1 of 6 have Starlink) and 757 (0 of 6).");
  });

  test("it follows a phone's 'none is likely' and the way to connections", async () => {
    const t = await text("/route-planner/SFO/BOS");
    const at = [
      "None of these nonstops is likely",
      "Compare connections",
      "These nonstops fly the",
    ];
    const places = at.map((words) => t.indexOf(words));
    expect(places[0]).toBeGreaterThan(0);
    expect(places).toEqual(places.toSorted((x, y) => x - y));
  });

  test("each count is the one its type page leads with", async () => {
    expect(await text("/fleet/777")).toMatch(/1 of 6/);
    expect(await text("/fleet/757")).toMatch(/0 of 6/);
  });

  test("no line where a nonstop is likely to have Starlink", async () => {
    const t = await text("/route-planner/SFO/IAD");
    expect(t).toContain("N700UA");
    expect(typeLine(t)).toBeUndefined();
  });
});

// SFO to EWR, 2 January 2027: three nonstops fly the 777, and the line cut
// off at four types named a 737-900 that two 757 flights get now and then.
test("a nonstop's usual type stands before another's second one, and a cut list says so", async () => {
  const old = db;
  db = makeFreshDb();
  const kinds = [
    "Boeing 757-200",
    "Boeing 737-900",
    "Boeing 767-300",
    "Airbus A319-131",
    "Airbus A320-232",
    "Boeing 777-200",
  ];
  const tail = (kind: number, i: number) => `N${kind + 1}${i}1UA`;
  kinds.forEach((aircraftType, kind) => {
    for (let i = 0; i < 6; i++) {
      addFleet(db, tail(kind, i), null, { aircraftType, verifiedWifi: "Panasonic" });
    }
  });
  for (let d = 1; d <= 6; d++) {
    // Two numbers on the 757, each with two second types, before one on the 777.
    fly("UA1", tail(d > 2 ? 0 : d, d % 6), "SFO", "BOS", now - d * DAY);
    fly("UA2", tail(d > 2 ? 0 : d + 2, d % 6), "SFO", "BOS", now - d * DAY + HOUR);
    fly("UA3", tail(5, d % 6), "SFO", "BOS", now - d * DAY + 3 * HOUR);
  }
  addFleet(db, "N700UA", "confirmed", {
    aircraftType: "Boeing 757-200",
    verifiedWifi: "Starlink",
  });
  addPlane(db, "N700UA", "Starlink", { aircraft: "Boeing 757-200" });
  fly("UA4", "N700UA", "SFO", "IAD", now - DAY);
  const at = createApp(db);
  db = old;
  const res = await at.dispatch(req("/route-planner/SFO/BOS", UA));
  const line = typeLine(readableText((await res.text()).replace(/<[^>]+>/g, "")));
  expect(line).toStartWith("These nonstops mostly fly the ");
  expect(line?.match(/\(\d+ of \d+/g)).toHaveLength(4);
  const named = (type: string) => line?.indexOf(type) ?? -1;
  expect(named("777")).toBeGreaterThan(-1);
  expect(named("757")).toBeGreaterThan(-1);
  for (const second of ["737-900", "767", "A319"]) {
    if (named(second) > -1) expect(named("777")).toBeLessThan(named(second));
  }
});

describe("the sentence", () => {
  const types = (n: number): RouteTypeCount[] =>
    [
      { short: "757", href: "/fleet/757", starlink: 0, total: 61 },
      { short: "777", href: "/fleet/777", starlink: 8, total: 96 },
      { short: "787", href: "/fleet/787", starlink: 3, total: 98 },
    ].slice(0, n);
  const row = (fn: string): RouteFlightRow => ({
    flight_number: fn,
    typical_departure: "8:00 AM",
    departure_label: "usually 8:00 AM",
    weekdays: [],
    departures_logged: 10,
    established: true,
    operates_on_date: null,
    probability: 0.02,
    n_observations: 10,
    n_effective: 8,
    trend: null,
    history: null,
    confidence: "medium",
    basis: "flight_history",
    fleet_share: null,
    flown_share: null,
    enough_history: true,
    odds_label: "2%",
    aircraft_types: ["757"],
    assignment: null,
    page: `/check-flight/${fn}`,
    summary: "",
  });
  const board = (flights: number): RouteFlightBoard => ({
    origin: "SFO",
    destination: "EWR",
    airline: "United",
    date: null,
    weekday: null,
    nonstop: flights > 0,
    min_observations: 3,
    flights: Array.from({ length: flights }, (_, i) => row(`UA${i + 1}`)),
    note: "Odds come from recent flights.",
  });
  const render = (n: number, flights: number) =>
    readableText(
      renderToStaticMarkup(
        createElement(RoutePage, {
          site: SITES.united,
          origin: "SFO",
          destination: "EWR",
          board: board(flights),
          typeCounts: types(n),
        })
      )
    )
      .replace(/<!-- -->/g, "")
      .replace(/<[^>]+>/g, "");

  test("one nonstop, one type", () => {
    expect(typeLine(render(1, 1))).toBe("This nonstop flies the 757 (0 of 61 have Starlink).");
  });

  test("three types", () => {
    expect(typeLine(render(3, 4))).toBe(
      "These nonstops fly the 757 (0 of 61 have Starlink), 777 (8 of 96), and 787 (3 of 98)."
    );
  });

  test("links each type page", () => {
    const html = renderToStaticMarkup(
      createElement(RoutePage, {
        site: SITES.united,
        origin: "SFO",
        destination: "EWR",
        board: board(2),
        typeCounts: types(2),
      })
    );
    expect(html).toContain('href="/fleet/757"');
    expect(html).toContain('href="/fleet/777"');
  });

  test("nothing without counts", () => {
    expect(typeLine(render(0, 2))).toBeUndefined();
  });
});
