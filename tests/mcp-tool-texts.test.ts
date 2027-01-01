/**
 * What assistants read before they call a tool: the facts in those texts that a
 * change elsewhere would make false. Which airlines the all-airlines server's
 * tools answer for, which number it takes, and which parameters do nothing.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, hubLookupAirlines } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import { type Scope, createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { addPlane, addQatarRow, makeFreshDb, mcpDirect, toolText } from "./helpers";

interface Tool {
  name: string;
  description: string;
  inputSchema: {
    properties: Record<string, { description: string; examples?: unknown[] }>;
    examples: Record<string, unknown>[];
  };
}

const now = unixNow();
const [ORIGIN, DESTINATION] = ["DOH", "LHR"];
const ROUTE = { origin: ORIGIN, destination: DESTINATION };
const everyAirline = Object.values(AIRLINES);
const TOMORROW = new Date((now + DAY_SEC) * 1000).toISOString().slice(0, 10);
const tailOf = (code: string) => `T-${code}-1`;

let db: Database;
let factory: ReturnType<typeof createReaderFactory>;

beforeAll(() => {
  db = makeFreshDb();
  // One Starlink plane of every airline we hold, each flying the same route
  // under its own number, last week and tomorrow. Whatever an answer leaves
  // out, it leaves out by its own rule, not for want of rows.
  for (const { code, iata } of everyAirline) {
    const tail = tailOf(code);
    addPlane(db, tail, "Starlink", { aircraft: "Boeing 737-900", airline: code });
    db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, fleet, first_seen_source,
         first_seen_at, last_seen_at, starlink_status, airline)
       VALUES (?, 'Boeing 737-900', 'mainline', 'test', 1, 1, 'confirmed', ?)`
    ).run(tail, code);
    for (let day = 1; day <= 5; day++) {
      const dep = now - day * DAY_SEC;
      db.query(
        `INSERT INTO flight_assignment_log
           (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
            starlink, departure_time, arrival_time, first_seen, last_seen)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
      ).run(
        code,
        `${iata}901`,
        departureLocalDate(ORIGIN, dep),
        ORIGIN,
        DESTINATION,
        tail,
        dep,
        dep + 7 * 3600,
        dep,
        dep
      );
    }
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport,
         arrival_airport, departure_time, arrival_time, last_updated, airline)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      tail,
      `${iata}901`,
      ORIGIN,
      DESTINATION,
      now + DAY_SEC,
      now + DAY_SEC + 7 * 3600,
      now,
      code
    );
  }
  addQatarRow(db, "QR1", now + DAY_SEC, "Starlink", { equipmentCode: "77W" });
  // The rows above are all there is: no live lookup.
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  factory = createReaderFactory(db);
});
afterAll(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  db.close();
});

const toolsOf = async (scope: Scope): Promise<Tool[]> =>
  (await mcpDirect(scope, factory, "tools/list")).result.tools;
const toolOf = async (scope: Scope, name: string) =>
  (await toolsOf(scope)).find((t) => t.name === name) as Tool;
const call = async (scope: Scope, name: string, args: Record<string, unknown>) =>
  toolText(await mcpDirect(scope, factory, "tools/call", { name, arguments: args }));

/** The airlines, of all we hold, that a text names by their short name. */
const named = (text: string) =>
  everyAirline.filter((a) => text.includes(a.shortName)).map((a) => a.code);

describe("the airlines that the all-airlines server's texts name", () => {
  for (const name of ["plan_starlink_itinerary", "predict_route_starlink"]) {
    test(`${name} names the airlines it compares, and no other`, async () => {
      const { text } = await call("ALL", name, ROUTE);
      const lines = text.split("\n").filter((l) => l.startsWith("- **"));
      const answered = everyAirline
        .filter((a) => lines.some((l) => l.startsWith(`- **${a.name}**`)))
        .map((a) => a.code);
      expect(answered.length).toBe(lines.length);
      expect(answered.length).toBeGreaterThan(1);
      expect(answered.length).toBeLessThan(hubLookupAirlines().length);
      // The routing hint after the comparison speaks of United's own server.
      const compares = (await toolOf("ALL", name)).description.match(/Compares[^.;]*/)?.[0] ?? "";
      expect(named(compares)).toEqual(answered);
    });
  }

  test("list_starlink_aircraft, search_starlink_flights and get_fleet_stats name theirs", async () => {
    const listed = (await call("ALL", "list_starlink_aircraft", { limit: 500 })).text;
    const inList = everyAirline.filter((a) => listed.includes(tailOf(a.code))).map((a) => a.code);
    expect(inList.length).toBeGreaterThan(1);
    expect(named((await toolOf("ALL", "list_starlink_aircraft")).description)).toEqual(inList);

    const found = (await call("ALL", "search_starlink_flights", { ...ROUTE, limit: 100 })).text;
    const inSearch = everyAirline.filter((a) => found.includes(`${a.iata}901`)).map((a) => a.code);
    expect(named((await toolOf("ALL", "search_starlink_flights")).description)).toEqual(inSearch);

    const stats = (await call("ALL", "get_fleet_stats", {})).text;
    const counted = named((await toolOf("ALL", "get_fleet_stats")).description);
    expect(counted).toEqual(inList);
    for (const code of counted) expect(stats).toContain(AIRLINES[code].name);
  });
});

test("the all-airlines server asks for the airline code, and refuses a number without it", async () => {
  for (const name of ["check_flight", "predict_flight_starlink"]) {
    const { flight_number } = (await toolOf("ALL", name)).inputSchema.properties;
    expect(flight_number.description).toContain("with its airline code");
    for (const example of flight_number.examples ?? []) expect(example).toMatch(/^[A-Z]{2}\d+$/);
    expect((await call("ALL", name, { flight_number: "544", date: TOMORROW })).isError, name).toBe(
      true
    );
    // A one-airline server takes the digits, as its text says.
    const own = (await toolOf("AS", name)).inputSchema.properties.flight_number;
    expect(own.description).toContain("or just the digits");
    expect((await call("AS", name, { flight_number: "901", date: TOMORROW })).isError, name).toBe(
      false
    );
  }
});

const TRIED: Record<string, unknown> = {
  max_stops: 0,
  max_results: 1,
  limit: 1,
  date: TOMORROW,
};

for (const scope of ["UA", "ALL", "HA", "AS", "QR"] as const) {
  test(`${scope}: a parameter said to be unused changes nothing`, async () => {
    for (const tool of await toolsOf(scope)) {
      const args = tool.name === "predict_flight_starlink" ? { flight_number: "QR901" } : ROUTE;
      for (const [param, { description }] of Object.entries(tool.inputSchema.properties)) {
        if (!description.startsWith("Not used on this server")) continue;
        expect(TRIED, `${tool.name} ${param}`).toHaveProperty(param);
        const plain = await call(scope, tool.name, args);
        expect(plain.isError, tool.name).toBe(false);
        expect(await call(scope, tool.name, { ...args, [param]: TRIED[param] })).toEqual(plain);
      }
    }
    const planner = await toolOf(scope, "plan_starlink_itinerary");
    const unused = planner.inputSchema.properties.max_stops.description.startsWith("Not used");
    expect(unused).toBe(!planner.description.includes("PRIMARY TRAVEL-PLANNING TOOL"));
  });

  test(`${scope}: no example call is refused for its arguments`, async () => {
    for (const tool of await toolsOf(scope)) {
      for (const args of tool.inputSchema.examples ?? []) {
        // The examples' fixed dates go by; the shape of the call is what counts.
        const dated = "date" in args ? { ...args, date: TOMORROW } : args;
        const { isError } = await call(scope, tool.name, dated);
        expect(isError, `${tool.name} ${JSON.stringify(args)}`).toBe(false);
      }
    }
  });
}

test("a server whose text says it has no odds for a number gives none", async () => {
  for (const [scope, flight_number] of [
    ["HA", "AS1002"],
    ["QR", "QR902"],
    ["UA", "UA902"],
  ] as const) {
    const { description } = await toolOf(scope, "predict_flight_starlink");
    const { text, isError } = await call(scope, "predict_flight_starlink", { flight_number });
    expect(isError, scope).toBe(false);
    expect(/\d%/.test(text), scope).toBe(!description.includes("has no odds"));
  }
});
