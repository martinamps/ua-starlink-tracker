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

const read = async (path: string) => {
  const res = await app.dispatch(req(path, "unitedstarlinktracker.com"));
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
