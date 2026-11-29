/**
 * MCP check_flight on United's host, a leg named, for a flight we hold no row
 * for and the live lookup holds no leg for. Near departure the lookup's empty
 * answer is not cached (it is re-polled until the tail is published), so each
 * resolve is an outside read: the answer must make one. The lookup is stubbed.
 *
 * The table of other flights reads the same lookup for its route the first
 * time a number is asked, then keeps the route for ten minutes. That read is
 * not the answer's, so the number is asked once before anything is counted.
 */

import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { Fr24UnavailableError } from "../src/api/flightradar24-api";
import { createApp } from "../src/server/app";
import { makeFreshDb, postMcp } from "./helpers";

const UA = SITES.united.canonicalHost;
// Five hours before the date's noon: inside the span where an empty answer is re-polled.
const NOW = "2026-11-29T07:00:00Z";
const DATE = "2026-11-29";

const LEG_ASKS: Record<string, string>[] = [
  { origin: "ORD" },
  { origin: "ORD", destination: "CLE" },
  { destination: "CLE" },
  { origin: "DEN" },
  { origin: "DEN", destination: "MIA" },
  { destination: "MIA" },
];

let app: ReturnType<typeof createApp>;
let calls = 0;

beforeAll(async () => {
  setSystemTime(new Date(NOW));
  const db = makeFreshDb();
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(NOW);
  app = createApp(db);
  stubLookup("empty");
  await ask({});
});

afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
});

// A fresh fetcher clears the lookup's cache and guards, so every ask starts cold.
function stubLookup(answer: "empty" | "down") {
  calls = 0;
  setAssignmentFetcher(async () => {
    calls++;
    if (answer === "down") throw new Fr24UnavailableError("down");
    return [];
  });
  setRouteFetcher(async () => []);
}

async function ask(leg: Record<string, string>): Promise<string> {
  const r = await postMcp(app, UA, "tools/call", {
    name: "check_flight",
    arguments: { flight_number: "UA599", date: DATE, ...leg },
  });
  expect(r.result.isError).toBeFalsy();
  return r.result.content[0].text;
}

test.each(LEG_ASKS)("an empty lookup is read once for a leg ask: %j", async (leg) => {
  stubLookup("empty");
  const text = await ask(leg);
  expect(calls).toBe(1);
  expect(text).toContain("UA599");
  expect(text).not.toContain("leg unmatched");
});

test("the empty answer is not cached, so a second read would be a second outside request", async () => {
  stubLookup("empty");
  await ask({ origin: "ORD" });
  await ask({ origin: "ORD" });
  expect(calls).toBe(2);
});

test.each(LEG_ASKS)("a failed lookup is read once for a leg ask: %j", async (leg) => {
  stubLookup("down");
  await ask(leg);
  expect(calls).toBe(1);
});
