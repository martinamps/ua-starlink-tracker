/**
 * Two more kinds of call people's assistants send that came back empty (6 Dec
 * read, faults 5 and 6): a city code where an airport goes ("NYC") and a
 * flight written with the airline's name ("United 1234"). A route tool reads
 * the city as each of its airports the airline has flights on record at, one
 * section per pair, each the tool's own answer for that pair; the flight tools
 * read the name as its code. Every other call answers as before.
 */

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { toolFlightInput } from "../src/airlines/flight-number";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { cityCodeAirports } from "../src/api/mcp-input";
import type { Scope } from "../src/database/reader";
import { createReaderFactory } from "../src/database/reader";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { mcpDirect, openSnapshot, toolText } from "./helpers";

const LOADED_MS = Date.now();
const today = () => new Date(LOADED_MS).toISOString().slice(0, 10);
const plusDays = (d: number) => new Date(LOADED_MS + d * 86_400_000).toISOString().slice(0, 10);

let factory: ReturnType<typeof createReaderFactory>;
const counted: Record<string, string>[] = [];
const originalIncrement = metrics.increment;

beforeAll(() => {
  setSystemTime(new Date(LOADED_MS));
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  factory = createReaderFactory(openSnapshot());
  metrics.increment = (name, tags) => {
    if (name === COUNTERS.MCP_TOOL_CALL) counted.push({ ...(tags as Record<string, string>) });
    originalIncrement(name, tags);
  };
});

afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  metrics.increment = originalIncrement;
});

const raw = (scope: Scope, name: string, args: Record<string, unknown>) =>
  mcpDirect(scope, factory, "tools/call", { name, arguments: args });
const call = async (scope: Scope, name: string, args: Record<string, unknown>) =>
  toolText(await raw(scope, name, args));

const ROUTE_TOOLS = [
  "predict_route_starlink",
  "plan_starlink_itinerary",
  "search_starlink_flights",
];

describe("a flight written with the airline's name", () => {
  test("reads as that airline's code", () => {
    const cases: [string, string][] = [
      ["United 1234", "UA1234"],
      ["united 1234", "UA1234"],
      ["United Airlines 1234", "UA1234"],
      ["United Airlines flight 1234", "UA1234"],
      ["United flight 0544", "UA544"],
      ["UNITED FLT 1967", "UA1967"],
      ["Unitedflight1234", "UA1234"],
      ["Alaska 50", "AS50"],
      ["Alaska Airlines 50", "AS50"],
      ["UA 1234", "UA1234"],
      ["ua1234", "UA1234"],
    ];
    for (const [sent, coded] of cases) expect(toolFlightInput(sent), sent).toBe(coded);
  });

  test("anything else is left as canonicalFlightInput gives it", () => {
    for (const [sent, kept] of [
      ["United", "UNITED"],
      ["United 12345", "UNITED12345"],
      ["Delta 100", "DELTA100"],
      ["flight 1234", "FLIGHT1234"],
      ["SKW5212", "SKW5212"],
      ["UAL1234", "UAL1234"],
    ]) {
      expect(toolFlightInput(sent), sent).toBe(kept);
    }
  });

  test("answers byte for byte as the coded number", async () => {
    const cases: [Scope, string, string][] = [
      ["UA", "United 1234", "UA1234"],
      ["UA", "United Airlines flight 499", "UA499"],
      ["ALL", "United 1234", "UA1234"],
      ["ALL", "Alaska 50", "AS50"],
    ];
    for (const [scope, named, coded] of cases) {
      for (const [tool, date] of [
        ["check_flight", today()],
        ["predict_flight_starlink", plusDays(10)],
      ] as const) {
        const want = await raw(scope, tool, { flight_number: coded, date });
        const got = await raw(scope, tool, { flight_number: named, date });
        expect(got, `${scope} ${tool} ${named}`).toEqual(want);
        expect(toolText(got as never).isError, `${scope} ${tool} ${named}`).toBe(false);
      }
    }
  });

  test("another airline's name on a single-airline server is refused as its code is", async () => {
    const coded = await raw("UA", "check_flight", { flight_number: "AS50", date: today() });
    const named = await raw("UA", "check_flight", { flight_number: "Alaska 50", date: today() });
    expect(named).toEqual(coded);
    expect(toolText(named as never).isError).toBe(true);
  });
});

describe("a city code where an airport goes", () => {
  test("is the airports the site's place list files under it", () => {
    expect(cityCodeAirports("NYC")).toEqual(expect.arrayContaining(["JFK", "LGA", "EWR"]));
    expect(cityCodeAirports(" chi ")).toEqual(expect.arrayContaining(["ORD", "MDW"]));
    expect(cityCodeAirports("was")).toEqual(expect.arrayContaining(["IAD", "DCA"]));
    for (const sent of ["SFO", "EWR", "nola", "dc", "", undefined, 3, "NYC-SFO"]) {
      expect(cityCodeAirports(sent), String(sent)).toBeNull();
    }
  });

  test("a route tool answers each airport pair as that pair's own answer", async () => {
    for (const scope of ["UA", "ALL"] as Scope[]) {
      for (const tool of ROUTE_TOOLS) {
        const { text, isError } = await call(scope, tool, { origin: "CHI", destination: "LAX" });
        expect(isError, `${scope} ${tool}`).toBe(false);
        expect(text, `${scope} ${tool}`).toStartWith("CHI is a city code, not an airport;");
        const sections = [...text.matchAll(/^### ([A-Z]{3}) → LAX$/gm)].map((m) => m[1]);
        expect(sections.length, `${scope} ${tool}`).toBeGreaterThan(0);
        for (const origin of sections) {
          expect(cityCodeAirports("CHI")).toContain(origin);
          const own = await call(scope, tool, { origin, destination: "LAX" });
          expect(text, `${scope} ${tool} ${origin}`).toContain(
            `### ${origin} → LAX\n\n${own.text}`
          );
        }
      }
    }
  });

  test("one end alone, and the destination side, read the same way", async () => {
    const from = await call("UA", "search_starlink_flights", { origin: "chi" });
    expect(from.text).toStartWith("CHI is a city code");
    expect(from.text).toMatch(/^### From [A-Z]{3}$/m);
    const to = await call("UA", "predict_route_starlink", { origin: "LAX", destination: "CHI" });
    expect(to.text).toStartWith("CHI is a city code");
    expect(to.text).toMatch(/^### LAX → [A-Z]{3}$/m);
  });

  test("an error that every pair shares is the plain error", async () => {
    const want = await raw("UA", "plan_starlink_itinerary", {
      origin: "ORD",
      destination: "LAX",
      date: "12/07/2026",
    });
    const got = await raw("UA", "plan_starlink_itinerary", {
      origin: "CHI",
      destination: "LAX",
      date: "12/07/2026",
    });
    expect(got).toEqual(want);
  });

  test("the same city at both ends is refused as the same airport", async () => {
    for (const tool of ROUTE_TOOLS) {
      const { text, isError } = await call("UA", tool, { origin: "NYC", destination: "nyc" });
      expect(isError, tool).toBe(true);
      expect(text, tool).toStartWith("Origin and destination are the same");
    }
  });

  test("one call counts once, with the best answer any pair gave", async () => {
    counted.length = 0;
    await raw("UA", "predict_route_starlink", { origin: "CHI", destination: "LAX" });
    expect(counted).toHaveLength(1);
    expect(counted[0].tool).toBe("predict_route_starlink");
    expect(["firm", "estimate", "fleet_guess", "unknown", "empty", "refused", "none"]).toContain(
      counted[0].answer
    );
  });

  test("a city's own airport at the other end is left out, in any spelling", async () => {
    for (const other of ["ord", "KORD", " ORD "]) {
      const { text, isError } = await call("UA", "predict_route_starlink", {
        origin: "CHI",
        destination: other,
      });
      expect(isError, other).toBe(false);
      expect(text, other).not.toMatch(/^### ORD → /m);
    }
  });

  test("a value that isn't a string gets the tool's own error, as before", async () => {
    for (const origin of [{ toString: 1 }, ["NYC"], 7]) {
      const args = { origin, destination: "LAX" };
      const got = await call("UA", "predict_route_starlink", args);
      expect(got.isError).toBe(true);
      expect(got.text).toStartWith("Error: origin must be a string");
      const city = await call("UA", "predict_route_starlink", {
        origin: "CHI",
        destination: origin,
      });
      expect(city.isError).toBe(true);
      expect(city.text).toStartWith("Error: destination must be a string");
    }
  });

  test("an airport code is never read as a city", async () => {
    for (const tool of ROUTE_TOOLS) {
      const { text } = await call("UA", tool, { origin: "ORD", destination: "LAX" });
      expect(text, tool).not.toContain("is a city code");
    }
  });
});
