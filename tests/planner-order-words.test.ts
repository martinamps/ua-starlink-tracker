/**
 * What the site says of the planner's order, held to the order itself.
 *
 * compareItineraries takes a little off a connection's Starlink share for each
 * stop and each hour of the trip. The page, the assistants' guide and the API
 * description once named the share alone.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { OPENAPI_PATH } from "../src/api/openapi";
import { type Itinerary, compareItineraries } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { makeSyntheticDb, readableText, req } from "./helpers";

let db: Database;
let app: ReturnType<typeof createApp>;
beforeAll(() => {
  db = makeSyntheticDb();
  app = createApp(db);
});
afterAll(() => db.close());

const read = async (path: string, host = "unitedstarlinktracker.com") => {
  const res = await app.dispatch(req(path, host));
  expect(res.status).toBe(200);
  return res.text();
};

function trip(share: number, stops: number, hours: number): Itinerary {
  const airports = ["SFO", "DEN", "ORD", "EWR"].slice(-(stops + 2));
  return {
    via: airports.slice(1, -1),
    legs: airports.slice(1).map((to, i) => ({
      route: `${airports[i]}-${to}`,
      flight_number: `UA${i + 1}`,
      probability: share,
      duration_hours: 2,
    })),
    coverage: "full",
    total_flight_hours: 5,
    expected_starlink_hours: 5 * share,
    coverage_ratio: share,
    elapsed_hours: hours,
  } as unknown as Itinerary;
}

describe("the planner's order in words", () => {
  test("Starlink share, stops and trip length each move a connection", () => {
    const base = trip(0.8, 1, 7);
    expect(compareItineraries(trip(0.9, 1, 7), base)).toBeLessThan(0);
    expect(compareItineraries(trip(0.82, 2, 7), base)).toBeGreaterThan(0);
    expect(compareItineraries(trip(0.85, 1, 12), base)).toBeGreaterThan(0);
  });

  test("the planner page names all three", async () => {
    expect(readableText(await read("/route-planner"))).toContain(
      "Nonstops first, then connections by Starlink odds, stops and trip length."
    );
  });

  test("so do the assistants' guide and the API description", async () => {
    const words = "less a little for each stop and hour of the trip.";
    const guide = (await read("/llms.txt")).split("\n").find((l) => l.includes("SFO to Newark"));
    expect(guide).toContain(words);
    const api = JSON.parse(await read(OPENAPI_PATH));
    expect(api.paths["/api/plan-route"].get.description).toContain(words);
  });
});

// Alaska is answered by aircraft type and its planner lists nonstops alone. Its
// pages promised connections, and "Compare connections" opened the same nonstops.
describe("an airline whose planner lists no connections", () => {
  const ALASKA = "alaskastarlinktracker.com";
  beforeAll(() => {
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES ('AS348', 'ATL', 'SEA', 20520, ?1, ?1, 9)`
    ).run(Math.floor(Date.now() / 1000) - 3600);
  });

  test("offers none on its planner or a route's page", async () => {
    const words = async (path: string) =>
      readableText(await read(path, ALASKA)).replace(/<!-- -->|<[^>]+>/g, "");
    const planner = await words("/route-planner");
    expect(planner).toContain("Search Alaska Airlines nonstops between any two");
    const route = await words("/route-planner/ATL/SEA");
    expect(route).toContain("AS348");
    for (const page of [planner, route]) expect(page).not.toMatch(/connections/i);
  });

  test("says so where it knows no nonstop, before the types", async () => {
    const message = async (from: string, to: string) => {
      const body = await read(`/api/plan-route?origin=${from}&destination=${to}`, ALASKA);
      return (JSON.parse(body) as { message: string }).message;
    };
    expect(await message("SEA", "ATL")).toMatch(
      /^We know of no Alaska nonstop from SEA to ATL, and this planner doesn't look for connections on Alaska\. ./
    );
    expect(await message("ATL", "SEA")).not.toContain("We know of no Alaska nonstop");
    // Flown every day by Hawaiian under Alaska's numbers, which we don't read.
    expect(await message("OGG", "LIH")).toMatch(/^Route predictions for Alaska/);
  });
});
