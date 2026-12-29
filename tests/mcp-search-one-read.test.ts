import type { Database } from "bun:sqlite";
/** search_starlink_flights shares one read of the departures between the
 * airport pairs of a city code, until the next write. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type Scope, type ScopedReader, createReaderFactory } from "../src/database/reader";
import { addFlight, addPlane, makeSyntheticDb, mcpDirect, toolText } from "./helpers";

let db: Database;
let reads = 0;
let factory: (scope: Scope) => ScopedReader;
const soon = () => Math.floor(Date.now() / 1000) + 6 * 3600;

beforeAll(() => {
  db = makeSyntheticDb();
  addPlane(db, "N1UA");
  let n = 1;
  for (const from of ["JFK", "LGA", "EWR"]) {
    for (const to of ["IAD", "DCA"]) {
      n += 1;
      addFlight(db, "N1UA", `UA${100 + n}`, from, soon() + n * 4 * 3600, { arrivalAirport: to });
    }
  }
  const plain = createReaderFactory(db);
  factory = (scope) => {
    const reader = plain(scope);
    return {
      ...reader,
      getDepartureSlots: (q) => {
        if (!q.flightNumbers && !q.origin && !q.tail) reads++;
        return reader.getDepartureSlots(q);
      },
    };
  };
});
afterAll(() => db.close());

const search = async (args: Record<string, unknown>) =>
  toolText(
    await mcpDirect("ALL", factory as never, "tools/call", {
      name: "search_starlink_flights",
      arguments: args,
    })
  ).text;

test("six airport pairs share one read, and a write ends it", async () => {
  const text = await search({ origin: "NYC", destination: "WAS" });
  expect(text.match(/^### /gm)?.length).toBe(6);
  expect(reads).toBe(1);
  await search({ origin: "JFK" });
  expect(reads).toBe(1);
  addFlight(db, "N1UA", "UA777", "JFK", soon(), { arrivalAirport: "SFO" });
  expect(await search({ origin: "JFK", destination: "SFO" })).toContain("UA777");
  expect(reads).toBe(2);
});
