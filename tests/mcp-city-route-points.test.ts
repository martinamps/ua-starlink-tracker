/**
 * A city-code route call ("CHI" to "LAX") answers each of the city's airport
 * pairs in a section of its own, each with its own flights. The call's lookup
 * counts once, as one call; every flight a section shows still records its
 * prediction point, so the points match the flights the answer shows.
 *
 * The snapshot has route flights at one Chicago airport only, so this copy
 * gives Midway the same LAX flights O'Hare has: two sections, each with
 * flights, which is the case that lost the second section's points.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { createReaderFactory } from "../src/database/reader";
import { COUNTERS, DISTRIBUTIONS, metrics } from "../src/observability/metrics";
import { mcpDirect, snapshotInMemory, toolText } from "./helpers";

let db: Database;
let factory: ReturnType<typeof createReaderFactory>;
const sent: { lookups: string[]; points: string[] } = { lookups: [], points: [] };
const originalIncrement = metrics.increment;
const originalDistribution = metrics.distribution;

beforeAll(() => {
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  db = snapshotInMemory();
  db.run(
    `INSERT INTO upcoming_flights
       (tail_number, flight_number, departure_airport, arrival_airport,
        departure_time, arrival_time, last_updated, airline)
     SELECT tail_number, flight_number, 'MDW', arrival_airport,
            departure_time, arrival_time, last_updated, airline
       FROM upcoming_flights
      WHERE airline = 'UA' AND departure_airport = 'ORD' AND arrival_airport = 'LAX'`
  );
  factory = createReaderFactory(db);
  metrics.increment = (name, tags) => {
    if (name === COUNTERS.FLIGHT_LOOKUP_RESULT) sent.lookups.push(JSON.stringify(tags));
    originalIncrement(name, tags);
  };
  metrics.distribution = (name, value, tags) => {
    if (name === DISTRIBUTIONS.PREDICTION_PROBABILITY) {
      sent.points.push(`${value} ${JSON.stringify(tags)}`);
    }
    originalDistribution(name, value, tags);
  };
});

afterAll(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  metrics.increment = originalIncrement;
  metrics.distribution = originalDistribution;
  db.close();
});

async function routeCall(args: Record<string, unknown>) {
  sent.lookups.length = 0;
  sent.points.length = 0;
  const { text } = toolText(
    await mcpDirect("UA", factory, "tools/call", {
      name: "predict_route_starlink",
      arguments: args,
    })
  );
  // One line per flight shown: "  UA353    [Mainline] (ORD-LAX)   <1% ...".
  const shown = text.match(/^ {2}\S+\s.*\([A-Z]{3}-[A-Z]{3}\)/gm) ?? [];
  return { text, shown, lookups: [...sent.lookups], points: [...sent.points] };
}

describe("a city-code route call's prediction points", () => {
  test("one point for every flight shown, across all the city's airports", async () => {
    const city = await routeCall({ origin: "CHI", destination: "LAX" });
    const ord = await routeCall({ origin: "ORD", destination: "LAX" });
    const mdw = await routeCall({ origin: "MDW", destination: "LAX" });

    // Two sections, each showing flights: the case under test.
    expect(city.text.match(/^### .+$/gm)).toEqual(["### ORD → LAX", "### MDW → LAX"]);
    expect(ord.shown.length).toBeGreaterThan(0);
    expect(mdw.shown.length).toBeGreaterThan(0);
    expect(city.shown).toHaveLength(ord.shown.length + mdw.shown.length);

    expect(city.points).toHaveLength(city.shown.length);
    expect(city.points).toEqual([...ord.points, ...mdw.points]);
  });

  test("the lookup still counts once, as one pair's own call", async () => {
    const city = await routeCall({ origin: "CHI", destination: "LAX" });
    const ord = await routeCall({ origin: "ORD", destination: "LAX" });
    const mdw = await routeCall({ origin: "MDW", destination: "LAX" });
    expect(city.lookups).toHaveLength(1);
    expect([ord.lookups, mdw.lookups]).toContainEqual(city.lookups);
  });

  test("an airport-code call records as before: one lookup, a point per flight", async () => {
    const ord = await routeCall({ origin: "ORD", destination: "LAX" });
    expect(ord.lookups).toHaveLength(1);
    expect(ord.points).toHaveLength(ord.shown.length);
  });
});
