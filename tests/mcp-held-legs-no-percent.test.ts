/**
 * MCP check_flight on United's host, where the live lookup holds legs the
 * per-number estimate knows nothing of. Two answers gave the estimate anyway:
 *
 *  - no leg named, every leg on a tail no check of ours has read: "~2% (no
 *    flight history)", or the number's past share, and "No assignment
 *    published", for aircraft the lookup had named;
 *  - a leg off the route of a flight known only from the lookup: "~2% for the
 *    flight overall", with the legs it did see priced at ~2% in a table, even
 *    where one of them is on a Starlink aircraft or a checked non-Starlink one.
 *
 * Both now say what is held and print no percent, no yes and no no for it.
 * `hasStarlink` and the `leg` wire field keep their values. The lookup is
 * stubbed: no outside request.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { logFlightAssignments } from "../src/database/assignment-log";
import { DISTRIBUTIONS, metrics } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, jsonOf, makeFreshDb, postMcp } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const laHour = (sec: number) =>
  Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      hour: "numeric",
      hourCycle: "h23",
    }).format(new Date(sec * 1000))
  );
// The next 08:00 in Los Angeles: inside the lookup window, and every leg
// below departs on one local date.
const DEP = (() => {
  let t = now + 2 * HOUR;
  t -= t % HOUR;
  while (laHour(t) !== 8) t += HOUR;
  return t;
})();
const DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(
  new Date(DEP * 1000)
);

type Live = [tail: string, from: string, to: string, hoursAfter?: number];
const live = new Map<string, Live[]>([
  // Nothing of ours: two legs, both on unchecked tails.
  [
    "UA502",
    [
      ["N3UNK", "LAX", "ORD"],
      ["N4UNK", "ORD", "CLE"],
    ],
  ],
  // Nothing of ours: one leg, on an unchecked tail.
  ["UA503", [["N3UNK", "ORD", "CLE"]]],
  // One pair twice in the day, both on unchecked tails.
  [
    "UA508",
    [
      ["N3UNK", "ORD", "CLE"],
      ["N4UNK", "ORD", "CLE", 8],
    ],
  ],
  // An unchecked tail on a number with flight history.
  ["UA514", [["N3UNK", "ORD", "CLE"]]],
  // Lookup only: a checked no, then an unchecked tail.
  [
    "UA457",
    [
      ["N3AAA", "LAX", "ORD"],
      ["N3UNK", "ORD", "CLE"],
    ],
  ],
  // Lookup only: a Starlink aircraft, then an unchecked tail.
  [
    "UA501",
    [
      ["N3SLK", "LAX", "ORD"],
      ["N3UNK", "ORD", "CLE"],
    ],
  ],
  // A firm no of ours, then a leg on an unchecked tail.
  [
    "UA464",
    [
      ["N3NEG", "LAX", "ORD"],
      ["N3UNK", "ORD", "CLE"],
    ],
  ],
  // The lookup answers and holds nothing.
  ["UA599", []],
]);

let app: ReturnType<typeof createApp>;

// Each test starts with fresh lookup guards, so none is answered "busy".
beforeEach(() => {
  setAssignmentFetcher(async (fn: string) =>
    (live.get(fn) ?? []).map(([tail, from, to, after], i) => {
      const dep = DEP + (after ?? i * 4) * HOUR;
      return {
        tail_number: tail,
        aircraft_model: null,
        origin: from,
        destination: to,
        departure_time: dep,
        arrival_time: dep + 3 * HOUR,
      };
    })
  );
  setRouteFetcher(async () => []);
});

beforeAll(() => {
  const db: Database = makeFreshDb();
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
    new Date((now - HOUR) * 1000).toISOString()
  );
  addPlane(db, "N3SLK", "Starlink", { aircraft: "Airbus A321neo" });
  addFleet(db, "N3SLK", "confirmed", {
    verifiedWifi: "Starlink",
    verifiedAt: now - DAY,
    aircraftType: "Airbus A321neo",
  });
  addFleet(db, "N3AAA", "negative", { verifiedWifi: "Panasonic", verifiedAt: now - DAY });
  addPlane(db, "N3NEG", "Panasonic");
  addFleet(db, "N3NEG", "negative", { verifiedWifi: "Panasonic", verifiedAt: now - DAY });
  addFlight(db, "N3NEG", "UA464", "LAX", DEP, { arrivalAirport: "ORD", lastUpdated: now - 600 });
  for (let k = 2; k < 12; k++) {
    const d = DEP + 4 * HOUR - k * DAY;
    logFlightAssignments(
      db,
      "UA",
      k % 3 === 0 ? "N3NEG" : "N3SLK",
      [
        {
          flight_number: "UA514",
          departure_airport: "ORD",
          arrival_airport: "CLE",
          departure_time: d,
          arrival_time: d + 2 * HOUR,
        },
      ],
      d - HOUR
    );
  }
  app = createApp(db);
});

afterAll(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
});

async function mcpText(host: string, args: Record<string, string>): Promise<string> {
  const r = await postMcp(app, host, "tools/call", { name: "check_flight", arguments: args });
  expect(r.result.isError).toBeFalsy();
  expect(r.result.content).toHaveLength(1);
  expect(Object.keys(r.result.content[0])).toEqual(["type", "text"]);
  return r.result.content[0].text;
}

const PERCENT = /\d+(\.\d+)?\s?%/;
const YES = /Yes!|Likely yes|✈️/;
const ESTIMATE = "Starlink probability";

function expectNoFigure(text: string) {
  expect(text).not.toMatch(PERCENT);
  expect(text).not.toMatch(YES);
  expect(text).not.toContain("❌");
  expect(text).not.toContain("no flight history).");
  expect(text).not.toContain("No assignment published");
  expect(text).not.toContain("overall");
  expect(text).not.toContain("present_verbatim");
}

describe("MCP check_flight, no leg named, every leg on an unchecked tail", () => {
  test("each leg's tail is named as unchecked: no percent, no table", async () => {
    const text = await mcpText(UA, { flight_number: "UA502", date: DATE });
    expect(text).toMatch(
      /^⚠️ Not sure yet — UA502 on \d{4}-\d{2}-\d{2} is on tail N3UNK for LAX → ORD; tail N4UNK for ORD → CLE, which we haven't checked, so we can't say whether any of those legs has Starlink\. Aircraft swaps can happen\./
    );
    expectNoFigure(text);
  });

  test("one leg held reads the same way", async () => {
    const text = await mcpText(UA, { flight_number: "UA503", date: DATE });
    expect(text).toMatch(/^⚠️ Not sure yet — UA503 on .+ is on tail N3UNK for ORD → CLE, which/);
    expectNoFigure(text);
    // Word for word what the same leg reads when asked by name.
    const named = await mcpText(UA, { flight_number: "UA503", date: DATE, origin: "ORD" });
    expect(named).toBe(text);
  });

  test("the number's past share is not given for an aircraft we haven't checked", async () => {
    const text = await mcpText(UA, { flight_number: "UA514", date: DATE });
    expect(text).toMatch(/^⚠️ Not sure yet — UA514 on .+ is on tail N3UNK for ORD → CLE, which/);
    expect(text).not.toContain("historical obs");
    expectNoFigure(text);
  });

  test("one pair flown twice names both tails, told apart by departure", async () => {
    const text = await mcpText(UA, { flight_number: "UA508", date: DATE });
    expect(text).toMatch(
      /is on tail N3UNK for ORD → CLE departing [A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M C[SD]T; tail N4UNK for ORD → CLE departing [A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M C[SD]T, which we haven't checked/
    );
    expectNoFigure(text);
  });

  test("a leg that can't be scoped answers the same, and says why", async () => {
    for (const leg of [
      { origin: "ZZ9", destination: "CLE" },
      { origin: "LAX", destination: "CLE" },
    ]) {
      const text = await mcpText(UA, { flight_number: "UA502", date: DATE, ...leg });
      expect(text).toMatch(
        /^⚠️ Not sure yet — UA502 on .+ is on tail N3UNK for LAX → ORD; tail N4UNK/
      );
      expect(text).toMatch(
        /Couldn't scope to one leg \(.+\); this answer covers every leg of UA502\./
      );
      expectNoFigure(text);
    }
  });

  test("the figure it no longer prints is no longer recorded", async () => {
    const spy = spyOn(metrics, "distribution");
    try {
      await mcpText(UA, { flight_number: "UA514", date: DATE });
      await mcpText(UA, { flight_number: "UA457", date: DATE, origin: "CLE", destination: "BOS" });
      const recorded = () =>
        spy.mock.calls.filter(([name]) => name === DISTRIBUTIONS.PREDICTION_PROBABILITY).length;
      expect(recorded()).toBe(0);
      // An estimate that is printed is still recorded.
      await mcpText(UA, { flight_number: "UA599", date: DATE });
      expect(recorded()).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("MCP check_flight, a leg off the route of a flight known only from the lookup", () => {
  const HEAD = /^\*\*UA\d+ on \d{4}-\d{2}-\d{2}\*\*: leg unmatched\. We hold no /;
  const UNCHECKED_LINE =
    /^- ORD → CLE, departs \d{4}-\d{2}-\d{2} local time, on tail N3UNK, which we haven't checked$/m;

  for (const [what, leg, asked] of [
    ["by both airports", { origin: "CLE", destination: "BOS" }, "CLE → BOS leg"],
    ["by its origin", { origin: "CLE" }, "leg from CLE"],
    ["by its destination", { destination: "BOS" }, "leg to BOS"],
  ] as const) {
    test(`a checked no seen, ${what}: listed as held, not priced`, async () => {
      const text = await mcpText(UA, { flight_number: "UA457", date: DATE, ...leg });
      expect(text).toMatch(HEAD);
      expect(text).toContain(`We hold no ${asked} for UA457 departing on ${DATE}.`);
      expect(text).toMatch(
        /^- LAX → ORD, departs .+, on a Panasonic WiFi aircraft, not Starlink$/m
      );
      expect(text).toMatch(UNCHECKED_LINE);
      expect(text).toContain("so we can't say whether it has Starlink.");
      expectNoFigure(text);
    });

    test(`a Starlink leg seen, ${what}: listed as held, never as the answer`, async () => {
      const text = await mcpText(UA, { flight_number: "UA501", date: DATE, ...leg });
      expect(text).toMatch(HEAD);
      expect(text).toContain("which may not be the aircraft on your leg:");
      expect(text).toMatch(/^- LAX → ORD, departs .+, on a .*Starlink.* aircraft/m);
      expect(text).toMatch(UNCHECKED_LINE);
      expectNoFigure(text);
    });
  }

  test("only unchecked legs seen: listed, not priced", async () => {
    const text = await mcpText(UA, { flight_number: "UA503", date: DATE, origin: "LAX" });
    expect(text).toMatch(HEAD);
    expect(text).toMatch(UNCHECKED_LINE);
    expectNoFigure(text);
  });

  test("a schedule row of ours, asked by a destination off the route, reads the same way", async () => {
    const text = await mcpText(UA, { flight_number: "UA464", date: DATE, destination: "BOS" });
    expect(text).toMatch(HEAD);
    expect(text).toMatch(/^- LAX → ORD, departs .+, on a Panasonic WiFi aircraft, not Starlink$/m);
    expectNoFigure(text);
  });
});

describe("what stays as it was", () => {
  test("nothing held at all: the estimate and its note stand", async () => {
    const unscoped = await mcpText(UA, { flight_number: "UA599", date: DATE });
    expect(unscoped).toContain(ESTIMATE);
    const scoped = await mcpText(UA, {
      flight_number: "UA599",
      date: DATE,
      origin: "CLE",
      destination: "BOS",
    });
    expect(scoped).toContain(ESTIMATE);
    expect(scoped).not.toContain("leg unmatched");
  });

  test("a checked leg beside an unchecked one keeps its answer", async () => {
    const no = await mcpText(UA, { flight_number: "UA457", date: DATE });
    expect(no).toMatch(/^⚠️ Not sure yet — UA457 on .+, so this is not a no for the whole flight\./);
    // The yes holds for LAX → ORD only, so it opens as the page heads it.
    const yes = await mcpText(UA, { flight_number: "UA501", date: DATE });
    expect(yes).toStartWith(
      `⚠️ Starlink on some legs only — UA501 on ${DATE} has Starlink on LAX → ORD (N3SLK, verified); ORD → CLE is on N3UNK, which we haven't checked.`
    );
    expect(yes).toContain("This is not a yes for the whole flight: say which leg has Starlink.");
  });

  test("the hub runs no lookup, so it has no tail to name", async () => {
    const unscoped = await mcpText(HUB, { flight_number: "UA502", date: DATE });
    expect(unscoped).toContain(ESTIMATE);
    expect(unscoped).not.toContain("haven't checked");
    const scoped = await mcpText(HUB, {
      flight_number: "UA457",
      date: DATE,
      origin: "CLE",
      destination: "BOS",
    });
    expect(scoped).toContain(ESTIMATE);
    expect(scoped).not.toContain("haven't checked");
    // A leg asked by destination alone keeps the hub's wording.
    const toBos = await mcpText(HUB, { flight_number: "UA464", date: DATE, destination: "BOS" });
    expect(toBos).toContain(ESTIMATE);
    expect(toBos).not.toContain("leg unmatched");
  });

  test("the APIs keep hasStarlink and the leg field's keys", async () => {
    const whole = await jsonOf(app, `/api/check-flight?flight_number=UA502&date=${DATE}`, UA);
    expect(whole.hasStarlink).toBeNull();
    expect(whole.leg).toBeUndefined();
    const qs = `flight_number=UA457&date=${DATE}&origin=CLE&destination=BOS`;
    const body = await jsonOf(app, `/api/check-flight?${qs}`, UA);
    expect(body.hasStarlink).toBeNull();
    expect(body.leg.match).toBe("no_data");
    expect(Object.keys(body.leg)).toEqual(["origin", "destination", "match", "otherLegs"]);
  });
});
