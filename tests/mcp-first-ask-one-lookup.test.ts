/**
 * MCP check_flight on United's host, for a number nobody has asked before.
 * The table of other flights takes its route from the live lookup. Near
 * departure the lookup's empty answer is not cached, so when the table asked
 * for itself a first ask read the lookup twice: once for the answer, once for
 * the table. The table now reads the answer the same ask already holds.
 *
 * Each case asks a number of its own, so the ten-minute route memory is cold.
 * Both lookups are stubbed: no outside request.
 */

import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, postMcp } from "./helpers";

const UA = SITES.united.canonicalHost;
// Five hours before the date's noon: inside the span where an empty answer is re-polled.
const NOW = "2026-11-29T07:00:00Z";
const DATE = "2026-11-29";
const DEPARTS = Date.parse("2026-11-29T16:00:00Z") / 1000;

type Leg = { tail: string | null; origin: string; destination: string };

const ASKS: Record<string, string>[] = [
  {},
  { origin: "ORD" },
  { origin: "ORD", destination: "CLE" },
  { destination: "CLE" },
  { origin: "DEN" },
  { origin: "DEN", destination: "MIA" },
  { destination: "MIA" },
];

let app: ReturnType<typeof createApp>;
let reads = 0;
let nextNumber = 7301;

beforeAll(() => {
  setSystemTime(new Date(NOW));
  const db = makeFreshDb();
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(NOW);
  addPlane(db, "N3SLK", "Starlink");
  addFleet(db, "N3SLK", "confirmed", { verifiedWifi: "Starlink", verifiedAt: DEPARTS - 86400 });
  app = createApp(db);
});

afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
});

// A fresh fetcher clears the lookup's cache and guards.
function stubLookup(legs: Leg[]) {
  reads = 0;
  setAssignmentFetcher(async () => {
    reads++;
    return legs.map((l) => ({
      tail_number: l.tail,
      aircraft_model: null,
      origin: l.origin,
      destination: l.destination,
      departure_time: DEPARTS,
      arrival_time: DEPARTS + 3 * 3600,
    })) as never;
  });
  setRouteFetcher(async () => []);
}

async function firstAsk(leg: Record<string, string>): Promise<{ fn: string; text: string }> {
  const fn = `UA${nextNumber++}`;
  const r = await postMcp(app, UA, "tools/call", {
    name: "check_flight",
    arguments: { flight_number: fn, date: DATE, ...leg },
  });
  expect(r.result.isError).toBeFalsy();
  return { fn, text: r.result.content[0].text };
}

test.each(ASKS)("a first ask reads an empty lookup once: %j", async (leg) => {
  stubLookup([]);
  const { fn, text } = await firstAsk(leg);
  expect(reads).toBe(1);
  expect(text).toContain(`**${fn} on ${DATE}**`);
  expect(text).toContain("Starlink probability");
});

test("the table still takes its route from the lookup's answer, a leg with no tail yet", async () => {
  stubLookup([{ tail: null, origin: "ORD", destination: "CLE" }]);
  const { text } = await firstAsk({});
  expect(reads).toBe(1);
  expect(text).toContain("| ORD→CLE |");
});

// The live lookup gives three-letter codes; a four-letter origin that is not
// K or P plus a known airport can't be placed, and leg.liveLegs drops it. The
// unscoped answer still holds the leg, so an off-route ask must list it.
test.each([{ origin: "DEN" }, { origin: "DEN", destination: "MIA" }, { destination: "MIA" }])(
  "an off-route leg ask lists a leg whose airport we can't place: %j",
  async (leg) => {
    stubLookup([{ tail: "N3SLK", origin: "EGLL", destination: "LFPG" }]);
    const { text } = await firstAsk(leg);
    expect(reads).toBe(1);
    expect(text).toContain("leg unmatched");
    expect(text).toContain("EGLL → LFPG");
    expect(text).not.toMatch(/\d+% Starlink probability/);
  }
);
