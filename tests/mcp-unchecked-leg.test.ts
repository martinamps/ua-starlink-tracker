/**
 * A lookup that finds a number on several aircraft answers no once one of
 * them is a checked non-Starlink plane, and `hasStarlink` is false for the
 * date. MCP check_flight worded that as "❌ No Starlink … the assignment is
 * currently firm" and listed only the checked planes, so an assistant passed
 * a firm no to a traveller whose own leg is on a tail we hold no status for.
 *
 * The text now opens as the flight page does ("Not sure yet"), names each
 * unchecked tail with its leg, and says no only for the checked legs. The
 * API's bodies are as they were. The live lookup is stubbed; no outside
 * request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, jsonOf, makeFreshDb, mcpTool } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);

// 08:00 in Los Angeles, at least two hours out, so legs hours later are still
// that date at their own airports whatever the time of day here.
const laHour = (sec: number) =>
  Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      hour: "numeric",
      hourCycle: "h23",
    }).format(new Date(sec * 1000))
  );
const DEP = (() => {
  let t = now + 2 * HOUR;
  t -= t % HOUR;
  while (laHour(t) !== 8) t += HOUR;
  return t;
})();
const DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(
  new Date(DEP * 1000)
);

interface Leg {
  tail: string;
  from: string;
  to: string;
  dep: number;
}
type LegSpec = [tail: string, from: string, to: string, hoursAfter?: number];

const CHECKED_NO = new Set(["N3AAA", "N3BBB", "N3NEG"]);
const live = new Map<string, Leg[]>();
const flight = (fn: string, legs: LegSpec[]) =>
  live.set(
    fn,
    legs.map(([tail, from, to, h], i) => ({ tail, from, to, dep: DEP + (h ?? i * 4) * HOUR }))
  );

let db: Database;
let app: ReturnType<typeof createApp>;

const MIXES: [fn: string, name: string, legs: LegSpec[]][] = [
  [
    "UA457",
    "a checked plane, then an unchecked one",
    [
      ["N3AAA", "LAX", "ORD"],
      ["N3UNK", "ORD", "CLE"],
    ],
  ],
  [
    "UA458",
    "an unchecked plane, then a checked one",
    [
      ["N3UNK", "LAX", "ORD"],
      ["N3AAA", "ORD", "CLE"],
    ],
  ],
  [
    "UA459",
    "three legs, the unchecked plane in the middle",
    [
      ["N3AAA", "LAX", "DEN"],
      ["N3UNK", "DEN", "ORD"],
      ["N3BBB", "ORD", "CLE"],
    ],
  ],
  [
    "UA460",
    "three legs, two unchecked planes around a checked one",
    [
      ["N3UNK", "LAX", "DEN"],
      ["N3AAA", "DEN", "ORD"],
      ["N4UNK", "ORD", "CLE"],
    ],
  ],
  [
    "UA466",
    "one leg held twice, on a checked and an unchecked plane",
    [
      ["N3AAA", "LAX", "ORD", 0],
      ["N3UNK", "LAX", "ORD", 2],
    ],
  ],
  // The checked plane is a listed tail settled as not Starlink, so the
  // schedule answers (scheduled_no) and the lookup only adds the other leg.
  [
    "UA464",
    "a scheduled checked plane, and an unchecked one the lookup found",
    [
      ["N3NEG", "LAX", "ORD"],
      ["N3UNK", "ORD", "CLE"],
    ],
  ],
];

beforeAll(() => {
  db = makeFreshDb();
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
    new Date((now - HOUR) * 1000).toISOString()
  );
  for (const tail of ["N3AAA", "N3BBB"]) {
    addFleet(db, tail, "negative", {
      aircraftType: "Boeing 757-200",
      verifiedWifi: "Panasonic",
      verifiedAt: now - DAY,
    });
  }
  addPlane(db, "N3NEG", "Panasonic");
  addFleet(db, "N3NEG", "negative", { verifiedWifi: "Panasonic", verifiedAt: now - DAY });
  addFlight(db, "N3NEG", "UA464", "LAX", DEP, { arrivalAirport: "ORD", lastUpdated: now - 600 });

  for (const [fn, , legs] of MIXES) flight(fn, legs);
  flight("UA462", [
    ["N3AAA", "LAX", "ORD"],
    ["N3BBB", "ORD", "CLE"],
  ]);
  app = createApp(db);
});

// Each test starts with fresh lookup guards, so none is answered "busy".
beforeEach(() => {
  setAssignmentFetcher(async (flightNumber: string) =>
    (live.get(flightNumber) ?? []).map((l) => ({
      tail_number: l.tail,
      aircraft_model: null,
      origin: l.from,
      destination: l.to,
      departure_time: l.dep,
      arrival_time: l.dep + 3 * HOUR,
    }))
  );
  setRouteFetcher(async () => []);
});
afterAll(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
});

const check = (host: string, fn: string, leg: Record<string, string> = {}) =>
  mcpTool(app, host, "check_flight", { flight_number: fn, date: DATE, ...leg });

/** The answer's own sentence, without the table of other flights after it. */
const verdictLine = (text: string) => text.split("\n\n")[0];

/** The line's two claims, apart: the legs it calls unchecked, and its no. */
function claims(line: string) {
  const m = line.match(/^(.*?), which we haven't checked(.*)$/);
  expect(m).not.toBeNull();
  return { unchecked: m?.[1] ?? "", rest: m?.[2] ?? "" };
}

describe("check_flight on a date with a checked no and an unchecked tail", () => {
  for (const [fn, name, legs] of MIXES) {
    test(`${fn}: ${name}`, async () => {
      const { text, isError } = await check(UA, fn);
      expect(isError).toBe(false);
      const line = verdictLine(text);

      expect(line).not.toMatch(/firm/i);
      expect(line).not.toStartWith("❌");
      expect(line).toMatch(/not sure/i);
      expect(line).toContain("not a no for the whole flight");

      const { unchecked, rest } = claims(line);
      for (const [tail, from, to] of legs) {
        const named = new RegExp(`\\b${tail}\\b`);
        const pair = `${from} → ${to}`;
        if (CHECKED_NO.has(tail)) {
          expect(unchecked).not.toMatch(named);
          expect(rest).toMatch(named);
          expect(rest).toContain(pair);
        } else {
          expect(unchecked).toMatch(new RegExp(`\\b${tail} for ${pair}`));
          expect(rest).not.toMatch(named);
        }
      }
      expect(rest).toMatch(/No Starlink on /);
    });
  }

  test("one leg held twice tells its two planes apart by departure time", async () => {
    const { unchecked, rest } = claims(verdictLine((await check(UA, "UA466")).text));
    const time =
      /LAX → ORD departing [A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M P[SD]T/;
    expect(unchecked).toMatch(time);
    expect(rest).toMatch(time);
    expect(unchecked.match(time)?.[0]).not.toBe(rest.match(time)?.[0]);
  });

  test("the table of other flights still follows, for the checked leg", async () => {
    const { text } = await check(UA, "UA457");
    expect(text).toContain("<present_verbatim>");
    expect(text).toMatch(/\| LAX→ORD \| UA457 \|[^\n]*N3AAA/);
  });
});

describe("what stays as it was", () => {
  test("every plane checked: the firm no, word for word in shape", async () => {
    const line = verdictLine((await check(UA, "UA462")).text);
    expect(line).toStartWith("❌ No Starlink: UA462 on ");
    expect(line).toContain("N3AAA");
    expect(line).toContain("N3BBB");
    expect(line).toEndWith("the assignment is currently firm.");
  });

  test("scoped to the checked leg, the answer is that leg's firm no", async () => {
    const line = verdictLine(
      (await check(UA, "UA457", { origin: "LAX", destination: "ORD" })).text
    );
    expect(line).toStartWith("❌ No Starlink: UA457 LAX → ORD on ");
    expect(line).not.toContain("N3UNK");
    expect(line).toContain("currently firm");
  });

  // Once an estimate ("~2% … no flight history"); now it names the unchecked
  // tail (tests/mcp-unchecked-named-leg.test.ts). Still never a no.
  test("scoped to the unchecked leg, the answer is never a no", async () => {
    const line = verdictLine(
      (await check(UA, "UA457", { origin: "ORD", destination: "CLE" })).text
    );
    expect(line).not.toStartWith("❌");
    expect(line).not.toMatch(/firm/i);
    expect(line).toContain("N3UNK");
    expect(line).toContain("which we haven't checked");
  });

  test("the hub runs no lookup: it names the unchecked leg from the log of one made elsewhere", async () => {
    const estimate = verdictLine((await check(HUB, "UA457")).text);
    expect(estimate).toContain("Starlink probability");
    const scheduled = verdictLine((await check(HUB, "UA464")).text);
    expect(scheduled).toStartWith("⚠️ No Starlink on LAX → ORD: UA464 on ");
    expect(scheduled).toContain("ORD → CLE is on N3UNK, which we haven't checked");
  });

  test("/api/check-flight keeps its hasStarlink and every key, and lists the date's legs", async () => {
    const path = (fn: string) => `/api/check-flight?flight_number=${fn}&date=${DATE}`;
    const looked = await jsonOf(app, path("UA457"), UA);
    expect(looked.hasStarlink).toBe(false);
    expect(Object.keys(looked).sort()).toEqual(
      [
        ...["fallback", "flights", "hasStarlink", "method", "sameDayAlternatives"],
        // Added on a no that isn't for every leg (tests/part-no-answer.test.ts).
        ...["legs", "message"],
      ].sort()
    );
    expect(
      looked.fallback.segments.map((s: { hasStarlink: boolean | null }) => s.hasStarlink).sort()
    ).toEqual([false, null]);

    const scheduled = await jsonOf(app, path("UA464"), UA);
    expect(scheduled.hasStarlink).toBe(false);
    expect(Object.keys(scheduled).sort()).toEqual(
      ["confidence", "flights", "hasStarlink", "legs", "message", "sameDayAlternatives"].sort()
    );
    for (const body of [looked, scheduled]) {
      expect(body.legs.map((l: { hasStarlink: boolean | null }) => l.hasStarlink).sort()).toEqual([
        false,
        null,
      ]);
    }
  });

  test("/api/check-any-flight on the hub is an estimate for the looked-up case", async () => {
    const body = await jsonOf(app, `/api/check-any-flight?flight_number=UA457&date=${DATE}`, HUB);
    expect(body.hasStarlink).toBeNull();
    expect(body).not.toHaveProperty("unchecked");
  });
});
