/**
 * MCP check_flight asked, on United's host, for a leg the live lookup put on
 * a tail no check of ours has read. The answer names the tail as unchecked:
 * never the per-number prior ("~2% … no flight history") and never a yes
 * borrowed from another leg. Where another leg is asked for, the list of legs
 * we hold names the unchecked one as unchecked. `hasStarlink` and the `leg`
 * wire field keep their shape. The lookup is stubbed: no outside request.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setUnitedChecksStop } from "../src/airlines/united-checks";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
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

type Live = [tail: string, from: string, to: string];
const live = new Map<string, Live[]>([
  // A verified Starlink leg of ours, then a leg on an unchecked tail.
  [
    "UA500",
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
  // Nothing of ours: a checked no and an unchecked tail, both from the lookup.
  [
    "UA457",
    [
      ["N3AAA", "LAX", "ORD"],
      ["N3UNK", "ORD", "CLE"],
    ],
  ],
  // Nothing of ours: one leg, on an unchecked tail.
  ["UA503", [["N3UNK", "ORD", "CLE"]]],
]);

let app: ReturnType<typeof createApp>;

// Each test starts with fresh lookup guards, so none is answered "busy".
beforeEach(() => {
  setAssignmentFetcher(async (fn: string) =>
    (live.get(fn) ?? []).map(([tail, from, to], i) => ({
      tail_number: tail,
      aircraft_model: null,
      origin: from,
      destination: to,
      departure_time: DEP + i * 4 * HOUR,
      arrival_time: DEP + i * 4 * HOUR + 3 * HOUR,
    }))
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
  addFlight(db, "N3SLK", "UA500", "LAX", DEP, { arrivalAirport: "ORD", lastUpdated: now - 600 });
  addFleet(db, "N3AAA", "negative", { verifiedWifi: "Panasonic", verifiedAt: now - DAY });
  addPlane(db, "N3NEG");
  addFleet(db, "N3NEG", "negative", { verifiedWifi: "Panasonic", verifiedAt: now - DAY });
  addFlight(db, "N3NEG", "UA464", "LAX", DEP, { arrivalAirport: "ORD", lastUpdated: now - 600 });
  app = createApp(db);
});

afterAll(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
});

async function mcpText(host: string, args: Record<string, string>): Promise<string> {
  const r = await postMcp(app, host, "tools/call", { name: "check_flight", arguments: args });
  expect(r.result.isError).toBeFalsy();
  return r.result.content.map((c: { text: string }) => c.text).join("\n");
}

const LEAD =
  /^⚠️ Not sure yet — UA\d+ on \d{4}-\d{2}-\d{2} is on tail N\w+ for ORD → CLE, which we haven't checked, so we can't say whether that leg has Starlink\./;
const UNCHECKED_LINE =
  /^- ORD → CLE, departs \d{4}-\d{2}-\d{2} local time, on tail N\w+, which we haven't checked$/m;
const PERCENT = /\d+(\.\d+)?\s?%/;
const YES = /Yes!|Likely yes|✈️/;

describe("MCP check_flight on a leg the lookup put on an unchecked tail", () => {
  for (const fn of ["UA500", "UA464", "UA457", "UA503"]) {
    for (const [what, leg] of [
      ["by both airports", { origin: "ORD", destination: "CLE" }],
      ["by its origin", { origin: "ORD" }],
    ] as const) {
      test(`${fn} ${what}: unchecked, no percent and no yes`, async () => {
        const text = await mcpText(UA, { flight_number: fn, date: DATE, ...leg });
        expect(text).toMatch(LEAD);
        expect(text).not.toMatch(PERCENT);
        expect(text).not.toMatch(YES);
        expect(text).not.toContain("no flight history");
        expect(text).not.toContain("present_verbatim");
      });
    }
  }

  test("the other legs follow as what we hold, not as the answer", async () => {
    const text = await mcpText(UA, {
      flight_number: "UA500",
      date: DATE,
      origin: "ORD",
      destination: "CLE",
    });
    expect(text).toMatch(
      /\n\nThe other legs we hold for UA500 on .+ not an answer for ORD → CLE:\n- LAX → ORD, /
    );
    expect(text).not.toMatch(UNCHECKED_LINE);
    // A leg on a plane without Starlink is a no: dated once our checks have stopped.
    const old = /, not Starlink\n\nOur last check of united\.com was on .+ may not show\.$/;
    expect(text).not.toMatch(old);
    setUnitedChecksStop({ lastAnsweredAt: Date.now() / 1000 });
    const args = { flight_number: "UA457", date: DATE, origin: "ORD", destination: "CLE" };
    expect(await mcpText(UA, args)).toMatch(old);
    setUnitedChecksStop(null);
    // One leg and nothing else held: no list at all.
    const alone = await mcpText(UA, { flight_number: "UA503", date: DATE, origin: "ORD" });
    expect(alone).not.toContain("The other legs we hold");
  });

  test("another destination from the unchecked leg's origin says which leg it answers", async () => {
    const text = await mcpText(UA, {
      flight_number: "UA500",
      date: DATE,
      origin: "ORD",
      destination: "BOS",
    });
    expect(text).toMatch(LEAD);
    expect(text).toContain(
      "We hold no ORD → BOS leg for UA500; this answer is for its ORD → CLE leg only."
    );
    expect(text).not.toMatch(PERCENT);
  });

  for (const fn of ["UA500", "UA464"]) {
    test(`${fn}: a leg we hold nothing for lists the unchecked leg as unchecked`, async () => {
      const text = await mcpText(UA, {
        flight_number: fn,
        date: DATE,
        origin: "CLE",
        destination: "BOS",
      });
      expect(text).toMatch(/^\*\*UA\d+ on \d{4}-\d{2}-\d{2}\*\*: leg unmatched\. /);
      expect(text).toMatch(/^- LAX → ORD, departs /m);
      expect(text).toMatch(UNCHECKED_LINE);
      expect(text).not.toMatch(YES);
    });
  }

  test("the APIs keep hasStarlink and the leg field's keys", async () => {
    const qs = `flight_number=UA500&date=${DATE}&origin=ORD&destination=CLE`;
    const body = await jsonOf(app, `/api/check-flight?${qs}`, UA);
    expect(body.hasStarlink).toBeNull();
    expect(body.leg.match).toBe("unmatched");
    expect(Object.keys(body.leg)).toEqual(["origin", "destination", "match", "otherLegs"]);
  });

  test("unscoped, the yes names its leg and the unchecked one, as the page does; the hub reads as before", async () => {
    const unscoped = await mcpText(UA, { flight_number: "UA500", date: DATE });
    expect(unscoped).toStartWith(
      `⚠️ Starlink on some legs only — UA500 on ${DATE} has Starlink on LAX → ORD (N3SLK, verified); ORD → CLE is on N3UNK, which we haven't checked.`
    );
    expect(unscoped).not.toContain("Yes!");
    // The hub runs no lookup, so it holds no unchecked tail to name.
    const hub = await mcpText(HUB, {
      flight_number: "UA500",
      date: DATE,
      origin: "ORD",
      destination: "CLE",
    });
    expect(hub).toMatch(/^\*\*UA500 on \d{4}-\d{2}-\d{2}\*\*: leg unmatched\. /);
    expect(hub).not.toContain("haven't checked");
  });
});
