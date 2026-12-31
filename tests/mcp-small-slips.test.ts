/**
 * Two servers that sent an assistant the wrong way. Hawaiian's refused the AS
 * numbers its flights are sold under, and Qatar's named route tools "for the
 * odds" that they don't have.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, soldUnder } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { logFlightAssignments } from "../src/database/assignment-log";
import { upsertQatarEquipmentHistory } from "../src/database/database";
import { type Scope, createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { addFleet, addFlight, addPlane, makeFreshDb, mcpDirect, toolText } from "./helpers";

const now = unixNow();
const DEPARTS = now + DAY_SEC;
const honoluluDay = (t: number) => new Date((t - 10 * 3600) * 1000).toISOString().slice(0, 10);
const DATE = honoluluDay(DEPARTS);
const inDays = (n: number) => new Date((now + n * DAY_SEC) * 1000).toISOString().slice(0, 10);
const LATER = inDays(12);
const FLIGHT_TOOLS = ["check_flight", "predict_flight_starlink"];
const YES = /\bYes\b|every Hawaiian/;

let db: Database;
let factory: ReturnType<typeof createReaderFactory>;

beforeAll(() => {
  db = makeFreshDb();
  const a330 = "Airbus A330-243";
  addPlane(db, "N380HA", "Starlink", { airline: "HA", aircraft: a330 });
  addFleet(db, "N380HA", "confirmed", {
    airline: "HA",
    aircraftType: a330,
    verifiedWifi: "Starlink",
  });
  addFlight(db, "N380HA", "AS812", "HNL", DEPARTS, {
    airline: "HA",
    arrivalAirport: "SFO",
    lastUpdated: now,
  });
  // Alaska's own 737s: one on a number of Hawaiian's block, one on Alaska's own.
  for (const [tail, flight, origin] of [
    ["N293AK", "AS850", "SEA"],
    ["N294AK", "AS307", "SEA"],
  ]) {
    addFleet(db, tail, "unknown", { airline: "AS", aircraftType: "Boeing 737-900ER" });
    logFlightAssignments(
      db,
      "AS",
      tail,
      [
        {
          flight_number: flight,
          departure_airport: origin,
          arrival_airport: "HNL",
          departure_time: DEPARTS,
          arrival_time: DEPARTS + 6 * 3600,
        },
      ],
      now
    );
  }
  for (let day = 1; day <= 9; day++) {
    const departs = now - day * DAY_SEC;
    const date = new Date(departs * 1000).toISOString().slice(0, 10);
    upsertQatarEquipmentHistory(
      db,
      {
        flight_number: "QR1",
        departure_airport: "DOH",
        service_date: date,
        arrival_airport: "LHR",
        departure_time: departs,
        arrival_time: departs + 7 * 3600,
        equipment_code: "359",
        flight_status: "ARRIVED",
        fetch_origin: "DOH",
        fetch_destination: "LHR",
        fetch_date: date,
      },
      departs
    );
  }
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

const call = async (scope: Scope, name: string, args: Record<string, unknown>) =>
  toolText(await mcpDirect(scope, factory, "tools/call", { name, arguments: args }));
const toolsOf = async (scope: Scope) =>
  (await mcpDirect(scope, factory, "tools/list")).result.tools as {
    name: string;
    description: string;
    inputSchema: { properties: Record<string, { description: string }> };
  }[];

describe("Hawaiian's server takes the AS numbers its flights are sold under", () => {
  test("a number of Hawaiian's blocks is answered as the all-airlines server answers it", async () => {
    for (const tool of FLIGHT_TOOLS) {
      for (const flight_number of ["AS812", "ASA812", "Alaska 812", "AS999", "AS1010", "AS850"]) {
        for (const date of [undefined, DATE, LATER]) {
          if (tool === "check_flight" && !date) continue;
          const args = { flight_number, ...(date ? { date } : {}) };
          const own = await call("HA", tool, args);
          expect(own.isError, `${tool} ${flight_number}: ${own.text}`).toBe(false);
          expect(own, `${tool} ${flight_number}`).toEqual(await call("ALL", tool, args));
        }
      }
    }
    expect((await call("HA", "check_flight", { flight_number: "AS812", date: DATE })).text).toMatch(
      /Yes[^\n]*every Hawaiian A330 has Starlink/
    );
    expect(
      (await call("HA", "check_flight", { flight_number: "AS1010", date: DATE })).text
    ).toMatch(/717 aircraft \(AS1000-1299\) don't have Starlink/);
  });

  test("a number that Alaska flies itself is never promised Starlink", async () => {
    // In the block, but on Alaska's own 737.
    for (const date of [DATE, LATER]) {
      const { text } = await call("HA", "check_flight", { flight_number: "AS850", date });
      expect(text).toContain("737-900");
      expect(text).not.toMatch(YES);
    }
    // Outside the blocks: refused, whatever we know of it, up to both edges.
    for (const tool of FLIGHT_TOOLS) {
      for (const flight_number of ["AS307", "AS799", "AS1300", "AS4618", "AS99", "QX2304", "UA5"]) {
        const { text, isError } = await call("HA", tool, { flight_number, date: DATE });
        expect(isError, flight_number).toBe(true);
        expect(text, flight_number).not.toMatch(YES);
        expect(text, flight_number).toContain("AS800-999 and AS1000-1299");
        expect(text, flight_number).toContain(
          "Alaska's own flights are on alaskastarlinktracker.com"
        );
      }
    }
  });

  test("an old HA number, or digits alone, is still answered, with where to look now", async () => {
    for (const tool of FLIGHT_TOOLS) {
      for (const flight_number of ["HA50", "50", "812"]) {
        const { text, isError } = await call("HA", tool, { flight_number, date: DATE });
        expect(isError, flight_number).toBe(false);
        expect(text, flight_number).toContain("Look this flight up by the AS number");
        expect(text.match(/HA code was retired/g), flight_number).toHaveLength(1);
        expect(text, flight_number).not.toContain("every Hawaiian A330 has Starlink");
      }
    }
  });

  test("its texts name those blocks, and send nobody to another server for them", async () => {
    for (const { name, description, inputSchema } of await toolsOf("HA")) {
      expect(JSON.stringify([description, inputSchema]), name).not.toContain("scope=ALL");
      if (!FLIGHT_TOOLS.includes(name)) continue;
      const text = inputSchema.properties.flight_number.description;
      expect(text, name).toContain("AS800-999 and AS1000-1299");
      expect(description, name).not.toContain("no odds");
    }
  });

  test("the blocks are the ones Alaska's numbers are read by, and no other airline has any", () => {
    const sold = soldUnder("HA");
    expect(sold?.seller).toBe(AIRLINES.AS);
    expect(sold?.bands.map((b) => b.flightNumberHint)).toEqual(["AS800-999", "AS1000-1299"]);
    for (const code of ["UA", "AS", "QR"] as const) expect(soldUnder(code), code).toBeNull();
  });
});

describe("Qatar's server names no route tool for odds that it doesn't have", () => {
  test("search_starlink_flights sends to check_flight, in every answer", async () => {
    const asks: Record<string, unknown>[] = [
      { origin: "DOH", destination: "LHR" },
      { origin: "DOH", destination: "LHR", date: DATE },
      { origin: "DOH", destination: "LHR", date: inDays(2) },
      { origin: "DOH", destination: "LHR", date: LATER },
    ];
    const answers = [];
    for (const args of asks) answers.push((await call("QR", "search_starlink_flights", args)).text);
    // The same, once there is a flight to list.
    const listed = makeFreshDb();
    addPlane(listed, "A7-BEE", "Starlink", { airline: "QR", aircraft: "Boeing 777-300ER" });
    addFlight(listed, "A7-BEE", "QR1", "DOH", DEPARTS, {
      airline: "QR",
      arrivalAirport: "LHR",
      lastUpdated: now,
    });
    const found = toolText(
      await mcpDirect("QR", createReaderFactory(listed), "tools/call", {
        name: "search_starlink_flights",
        arguments: asks[0],
      })
    ).text;
    expect(found).toContain("QR1");
    listed.close();
    for (const text of [...answers, found]) {
      expect(text).not.toMatch(/predict_route_starlink|plan_starlink_itinerary/);
      expect(text).toContain("check_flight");
      expect(text).toContain("no odds by route");
      expect(text).toContain("If you have no flight number, ask for it");
    }
    // The route tools do have odds on other servers, and are still named there.
    for (const scope of ["UA", "AS", "ALL"] as const) {
      const { text } = await call(scope, "search_starlink_flights", asks[0]);
      expect(text, scope).toContain("predict_route_starlink");
    }
  });

  test("what its texts promise of check_flight holds: past the schedule, the number's past types", async () => {
    const predict = (await toolsOf("QR")).find((t) => t.name === "predict_flight_starlink");
    expect(predict?.description).toContain("about 10 days ahead");
    const { text } = await call("QR", "check_flight", { flight_number: "QR1", date: inDays(10) });
    expect(text).toContain("A350-900 ×9 — 9 on types Qatar reports fully fitted");
  });

  test("its instructions say that Unlikely is no firm no", async () => {
    const { instructions } = (
      await mcpDirect("QR", factory, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test" },
      })
    ).result;
    expect(instructions).toContain('"Unlikely" is not a firm no');
  });
});
