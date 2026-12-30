import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { departureLocalDate } from "../src/database/assignment-log";
import { getRouteFlightNumbers, getServedRoutePairs } from "../src/database/database";
import { getFlownRouteNumbers } from "../src/database/route-flights";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  makeFreshDb,
  mcpTool,
  readableText,
  req,
} from "./helpers";

/**
 * SkyWest took its new E175 N644SY home by way of Northwest Arkansas and
 * Tucson on 24 Dec 2026, and we stored the flight as UA644. United sells no
 * nonstop there. A week later the board had let it go, but the planner's page
 * still listed it and assistants called it an occasional nonstop.
 */
const HOST = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const now = unixNow();
const ago = (days: number) => now - days * DAY_SEC;

/** Polled three times in two days, as one flight is. */
const ONCE = 1.5;

function route(db: Database, fn: string, o: string, d: string, last: number, days: number) {
  db.query(
    `INSERT INTO flight_routes
       (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 11700, ?, ?, 3)`
  ).run(fn, o, d, last - days * DAY_SEC, last);
}

function census(db: Database, ...pairs: [string, string][]) {
  const month = new Date(ago(70) * 1000).toISOString().slice(0, 7);
  for (const [o, d] of pairs) {
    db.query(
      "INSERT INTO bts_monthly_routes (month, origin, dest, performed) VALUES (?, ?, ?, 90)"
    ).run(month, o, d);
  }
}

function flown(db: Database, fn: string, o: string, d: string, at: number) {
  db.query(
    `INSERT INTO flown_assignments
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, 'N644SY', 1, ?, ?, ?, ?)`
  ).run(fn, departureLocalDate(o, at), o, d, at, at + 11700, at, at);
}

function plane(db: Database, fleet: "express" | "mainline") {
  addPlane(db, "N644SY", "Starlink", { aircraft: fleet === "express" ? "E175" : "737-900" });
  db.query("UPDATE starlink_planes SET fleet = ? WHERE TailNumber = 'N644SY'").run(fleet);
}

function seed(): Database {
  const db = makeFreshDb();
  plane(db, "express");
  addFleet(db, "N644SY", "confirmed", { aircraftType: "E175" });
  addFlight(db, "N644SY", "UA5212", "XNA", now + 7200, {
    arrivalAirport: "DEN",
    lastUpdated: now,
  });
  census(db, ["XNA", "DEN"], ["DEN", "TUS"]);
  route(db, "UA644", "XNA", "TUS", ago(10), ONCE);
  flown(db, "UA644", "XNA", "TUS", ago(10));
  route(db, "UA644", "DEN", "PDX", ago(1), 60);
  return db;
}

const listed = (db: Database, o: string, d: string) =>
  getRouteFlightNumbers(db, o, d, "UA").flightNumbers.map((f) => f.flight_number);

describe("a flight seen once on a pair United doesn't sell", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;
  const trip = { origin: "XNA", destination: "TUS" };

  beforeAll(() => {
    db = seed();
    app = createApp(db);
  });

  test("is no longer on the route's page or in its plans", async () => {
    const page = await app.dispatch(req("/route-planner/XNA/TUS", HOST));
    expect(page.status).toBe(200);
    const text = readableText(await page.text());
    expect(text).toContain("No nonstop seen this week");
    expect(text).not.toContain("UA644");
    const plan = await bodyOf(app, "/api/plan-route?origin=XNA&destination=TUS", HOST);
    expect(plan.status).toBe(200);
    expect(plan.text).not.toContain("UA644");
  });

  test("is called a nonstop by no assistant's tool", async () => {
    const plan = (await mcpTool(app, HOST, "plan_starlink_itinerary", trip)).text;
    expect(plan).toContain("**No United nonstop** XNA→TUS");
    expect(plan).not.toContain("UA644");
    const odds = (await mcpTool(app, HOST, "predict_route_starlink", trip)).text;
    expect(odds).not.toContain("UA644");
  });

  test("gives the airlines' comparison no odds, from the flown record either", async () => {
    expect(getFlownRouteNumbers(db, "UA", "XNA", "TUS")).toEqual([]);
    const { text } = await bodyOf(app, "/api/compare-route?origin=XNA&destination=TUS", HUB);
    expect(JSON.parse(text).results).toEqual([]);
  });

  test("makes the pair no leg of a trip either", () => {
    const pairs = getServedRoutePairs(db, "UA");
    expect(pairs?.has("XNA-TUS")).toBe(false);
    expect(pairs?.has("XNA-DEN")).toBe(true);
    // Off the census, and flown for two months.
    expect(pairs?.has("DEN-PDX")).toBe(true);
  });

  test("stays on record, where its own page tells of it", async () => {
    const text = readableText(await (await app.dispatch(req("/check-flight/UA644", HOST))).text());
    expect(text).toContain("XNA → TUS");
  });
});

describe("what stays listed", () => {
  type Flown = { fn?: string; fleet?: "express" | "mainline" };
  const kept = (
    last: number,
    days: number,
    o = "SAF",
    d = "ORD",
    airline = "UA",
    { fn = "UA1225", fleet }: Flown = {}
  ) => {
    const db = makeFreshDb();
    census(db, ["XNA", "DEN"], ["EUG", "ORD"]);
    const number = airline === "UA" ? fn : `${airline}1225`;
    route(db, number, o, d, last, days);
    if (fleet) {
      plane(db, fleet);
      flown(db, number, o, d, last);
    }
    // The airline's newest observation, which the week is counted back from.
    route(db, `${airline}1`, "DEN", "SEA", now, 60);
    const got = getRouteFlightNumbers(db, o, d, airline).flightNumbers.length;
    db.close();
    return got === 1;
  };

  const ferry = { fn: "UA3876", fleet: "mainline" } as const;

  test("a flight nobody could book, for the board's week", () => {
    expect(kept(ago(6), ONCE, "AMA", "ORD", "UA", ferry)).toBe(true);
    expect(kept(ago(8), ONCE, "AMA", "ORD", "UA", ferry)).toBe(false);
  });

  // Washington-Lynchburg began in March 2026, daily, mostly on planes without
  // Starlink, and entered the census two months later.
  test("a route that has just begun, until the census holds a month after it", () => {
    const daily = { fn: "UA5743", fleet: "express" } as const;
    expect(kept(ago(20), ONCE, "IAD", "LYH", "UA", daily)).toBe(true);
    expect(kept(ago(20), ONCE, "IAD", "LYH", "UA", { fn: "UA5743" })).toBe(true);
    expect(kept(ago(120), ONCE, "IAD", "LYH", "UA", daily)).toBe(false);
  });

  test("a route begun in the census's newest month", () => {
    const db = seed();
    const { month } = db.query("SELECT MAX(month) AS month FROM bts_monthly_routes").get() as {
      month: string;
    };
    route(db, "UA5743", "IAD", "LYH", Date.parse(`${month}-15T12:00:00Z`) / 1000, ONCE);
    expect(listed(db, "IAD", "LYH")).toEqual(["UA5743"]);
    db.close();
  });

  test("a number that a sold flight's plane flew there too", () => {
    const db = seed();
    addPlane(db, "N37538", "Starlink");
    flown(db, "UA644", "XNA", "TUS", ago(11));
    db.query("UPDATE flown_assignments SET tail_number = 'N37538' WHERE departure_time = ?").run(
      ago(11)
    );
    expect(listed(db, "XNA", "TUS")).toEqual(["UA644"]);
    db.close();
  });

  test("a flight whose plane has the wrong fleet on file, no type, or no row", () => {
    const db = seed();
    route(db, "UA555", "SFO", "DJT", ago(10), ONCE);
    flown(db, "UA555", "SFO", "DJT", ago(10));
    const plane = db.query("UPDATE starlink_planes SET fleet = 'express', Aircraft = ?");
    const type = db.query("UPDATE united_fleet SET aircraft_type = ?");
    plane.run("737-900");
    type.run("737-900");
    expect(listed(db, "SFO", "DJT")).toEqual(["UA555"]);
    plane.run("");
    type.run(null);
    expect(listed(db, "SFO", "DJT")).toEqual(["UA555"]);
    db.exec("DELETE FROM starlink_planes; DELETE FROM united_fleet");
    expect(listed(db, "SFO", "DJT")).toEqual(["UA555"]);
    db.close();
  });

  test("a new mainline route on United's own jet, and a replacement flight's number", () => {
    expect(kept(ago(20), ONCE, "SFO", "DJT", "UA", { fn: "UA555", fleet: "mainline" })).toBe(true);
    expect(kept(ago(20), ONCE, "MIA", "RSW", "UA", { fn: "UA3010", fleet: "mainline" })).toBe(true);
  });

  test("a new route that flew again, however long ago", () => {
    expect(kept(ago(90), 7)).toBe(true);
  });

  test("a rare flight on a pair United sells, either way round", () => {
    expect(kept(ago(90), 0, "EUG", "ORD")).toBe(true);
    expect(kept(ago(90), 0, "ORD", "EUG")).toBe(true);
  });

  test("a flight abroad and another airline's, which the census doesn't cover", () => {
    expect(kept(ago(90), 0, "IAD", "BRU")).toBe(true);
    expect(kept(ago(90), 0, "SAF", "ORD", "AS")).toBe(true);
  });

  test("everything, where no census is in", () => {
    const db = seed();
    db.exec("DELETE FROM bts_monthly_routes");
    expect(listed(db, "XNA", "TUS")).toEqual(["UA644"]);
    db.close();
  });

  test("everything, once the feed has stood still", () => {
    const db = makeFreshDb();
    census(db, ["XNA", "DEN"]);
    route(db, "UA644", "XNA", "TUS", ago(10), ONCE);
    route(db, "UA1", "DEN", "SEA", ago(9), 60);
    expect(listed(db, "XNA", "TUS")).toEqual(["UA644"]);
    db.close();
  });
});
