/**
 * Three follow-ups to reading city codes and airline names in MCP tool calls:
 * the hub's note that Hawaiian's HA code was retired follows "Hawaiian 50" as
 * it follows "HA50"; a city-code call records its lookup once, as one call,
 * not once per airport pair, and a prediction point for every flight each
 * pair's section shows; and the date line of a city-code answer holds for
 * every pair, not only the last one run.
 */

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { cityCodeAirports } from "../src/api/mcp-input";
import type { Scope } from "../src/database/reader";
import { createReaderFactory } from "../src/database/reader";
import { COUNTERS, DISTRIBUTIONS, metrics } from "../src/observability/metrics";
import { mcpDirect, openSnapshot, toolText } from "./helpers";

const LOADED_MS = Date.now();
const today = () => new Date(LOADED_MS).toISOString().slice(0, 10);
const plusDays = (d: number) => new Date(LOADED_MS + d * 86_400_000).toISOString().slice(0, 10);

let factory: ReturnType<typeof createReaderFactory>;
// Every lookup and prediction metric sent, in order, as name + tags (+ value).
const sent: string[] = [];
const originalIncrement = metrics.increment;
const originalDistribution = metrics.distribution;

beforeAll(() => {
  setSystemTime(new Date(LOADED_MS));
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  factory = createReaderFactory(openSnapshot());
  metrics.increment = (name, tags) => {
    if (name === COUNTERS.FLIGHT_LOOKUP_RESULT) sent.push(`${name} ${JSON.stringify(tags)}`);
    originalIncrement(name, tags);
  };
  metrics.distribution = (name, value, tags) => {
    if (name === DISTRIBUTIONS.PREDICTION_PROBABILITY) {
      sent.push(`${name} ${value} ${JSON.stringify(tags)}`);
    }
    originalDistribution(name, value, tags);
  };
});

afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  metrics.increment = originalIncrement;
  metrics.distribution = originalDistribution;
});

const raw = (scope: Scope, name: string, args: Record<string, unknown>) =>
  mcpDirect(scope, factory, "tools/call", { name, arguments: args });
const call = async (scope: Scope, name: string, args: Record<string, unknown>) =>
  toolText(await raw(scope, name, args));

/** The lookup and prediction metrics one call sends. */
async function metricsOf(scope: Scope, name: string, args: Record<string, unknown>) {
  sent.length = 0;
  await raw(scope, name, args);
  return [...sent];
}

/** The airports a city answer has a section for, in its order. */
const sectionOrigins = (text: string) =>
  [...text.matchAll(/^### (?:From )?([A-Z]{3})(?: → [A-Z]{3})?$/gm)].map((m) => m[1]);

describe("the hub's retired-HA note after an airline name", () => {
  test("follows Hawaiian's name as it follows the HA code, byte for byte", async () => {
    for (const [tool, date] of [
      ["check_flight", today()],
      ["predict_flight_starlink", plusDays(10)],
    ] as const) {
      const coded = await raw("ALL", tool, { flight_number: "HA50", date });
      expect(toolText(coded as never).text, tool).toContain("the HA code was retired");
      for (const named of ["Hawaiian 50", "Hawaiian Airlines 50", "hawaiian airlines flight 50"]) {
        expect(await raw("ALL", tool, { flight_number: named, date }), `${tool} ${named}`).toEqual(
          coded
        );
      }
    }
  });

  test("another airline's name gets no such note", async () => {
    const { text } = await call("ALL", "check_flight", {
      flight_number: "United 1234",
      date: today(),
    });
    expect(text).not.toContain("the HA code was retired");
  });
});

describe("a city-code call's metrics", () => {
  // The hub compares carriers on a pair, so it answers no one-ended route.
  const cases: [Scope[], string, Record<string, unknown>][] = [
    [["UA", "ALL"], "predict_route_starlink", { origin: "NYC", destination: "SFO" }],
    [["UA"], "predict_route_starlink", { origin: "NYC" }],
    [["UA", "ALL"], "plan_starlink_itinerary", { origin: "NYC", destination: "SFO" }],
    [
      ["UA", "ALL"],
      "plan_starlink_itinerary",
      { origin: "SFO", destination: "NYC", date: "tomorrow" },
    ],
  ];
  const isLookup = (m: string) => m.startsWith(COUNTERS.FLIGHT_LOOKUP_RESULT);

  /** Each section's own call, as its heading names the pair. */
  async function ownMetrics(scope: Scope, tool: string, args: Record<string, unknown>) {
    const { text } = await call(scope, tool, args);
    const pairs = text.match(/^### .+$/gm) ?? [];
    const own: string[][] = [];
    for (const heading of pairs) {
      const [, o, d] = heading.match(/^### (?:From |To )?([A-Z]{3})(?: → ([A-Z]{3}))?$/) ?? [];
      const pairArgs = heading.startsWith("### To ")
        ? { ...args, destination: o }
        : { ...args, origin: o, ...(d ? { destination: d } : {}) };
      own.push(await metricsOf(scope, tool, pairArgs));
    }
    return own;
  }

  test("record one lookup, as one of its pairs' own calls would", async () => {
    for (const [scopes, tool, args] of cases) {
      for (const scope of scopes) {
        const label = `${scope} ${tool} ${JSON.stringify(args)}`;
        const own = await ownMetrics(scope, tool, args);
        // The fault needs two pairs to show: the snapshot files more than
        // one NYC airport with flights on record.
        expect(own.length, label).toBeGreaterThan(1);

        const got = await metricsOf(scope, tool, args);
        const lookups = got.filter(isLookup);
        expect(lookups, label).toHaveLength(1);
        expect(
          own.map((m) => m.filter(isLookup)),
          label
        ).toContainEqual(lookups);
      }
    }
  });

  test("send every pair's prediction points, not one pair's", async () => {
    // The snapshot's pairs that show flights are one a call, so this holds
    // the replay steady; mcp-city-route-points.test.ts builds two at once.
    for (const [scopes, tool, args] of cases) {
      for (const scope of scopes) {
        const label = `${scope} ${tool} ${JSON.stringify(args)}`;
        const own = await ownMetrics(scope, tool, args);
        const got = await metricsOf(scope, tool, args);
        expect(
          got.filter((m) => !isLookup(m)),
          label
        ).toEqual(own.flatMap((m) => m.filter((x) => !isLookup(x))));
      }
    }
  });

  test("an airport-code call records as before", async () => {
    const got = await metricsOf("UA", "predict_route_starlink", { origin: "EWR" });
    expect(got.filter(isLookup)).toHaveLength(1);
  });
});

describe("a city-code answer's date line", () => {
  test("pairs that read the date at different airports each carry their own", async () => {
    for (const date of ["today", "tomorrow", "yesterday"]) {
      const args = { origin: "NYC", destination: "SFO", date };
      const { text, isError } = await call("UA", "plan_starlink_itinerary", args);
      expect(isError, date).toBe(false);
      expect(text, date).toStartWith("NYC is a city code, not an airport;");
      const origins = sectionOrigins(text);
      expect(origins.length, date).toBeGreaterThan(1);
      for (const origin of origins) {
        expect(cityCodeAirports("NYC")).toContain(origin);
        const own = await call("UA", "plan_starlink_itinerary", { ...args, origin });
        expect(own.text, `${date} ${origin}`).toStartWith(`Date: read "${date}" as `);
        expect(own.text, `${date} ${origin}`).toContain(`, ${date} at ${origin}, the origin.`);
        expect(text, `${date} ${origin}`).toContain(`### ${origin} → SFO\n\n${own.text}`);
      }
    }
  });

  test("a line that holds for every pair opens the answer once", async () => {
    const args = { origin: "SFO", destination: "NYC", date: "tomorrow" };
    const { text } = await call("UA", "plan_starlink_itinerary", args);
    const own = await call("UA", "plan_starlink_itinerary", { ...args, destination: "EWR" });
    const line = own.text.split("\n")[0];
    expect(line).toContain(", tomorrow at SFO, the origin.");
    expect(text).toStartWith(`${line}\n\nNYC is a city code, not an airport;`);
    expect(text.match(/^Date: /gm)).toHaveLength(1);
  });

  test("a date sent as YYYY-MM-DD still has no date line", async () => {
    const { text } = await call("UA", "plan_starlink_itinerary", {
      origin: "NYC",
      destination: "SFO",
      date: plusDays(3),
    });
    expect(text).toStartWith("NYC is a city code");
    expect(text).not.toMatch(/^Date: /m);
  });
});
