/**
 * /api/plan-route's `max_stops`: a negative or wordy value answered "within
 * -1 stops" and "within NaN stops". A bad value is now ignored (the default
 * of 2), never an error, so a caller that sent one still gets an answer.
 *
 * The assistant tool takes the same count by one rule: its schema says a
 * whole number 0-3, but a client that sent 1.5 was told "within 1.5 stops".
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { PLAN_MAX_STOPS, planStops } from "../src/api/plan-stops";
import { createReaderFactory } from "../src/database/reader";
import { createApp, planMaxStops } from "../src/server/app";
import { bodyOf, makeFreshDb, mcpDirect, openSnapshot, toolText } from "./helpers";

const UA = SITES.united.canonicalHost;
let db: Database;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  db = makeFreshDb();
  app = createApp(db);
});
afterAll(() => db.close());

describe("max_stops", () => {
  test("a whole number from zero up is read as before, capped at 3", () => {
    expect(planMaxStops("0")).toBe(0);
    expect(planMaxStops("1")).toBe(1);
    expect(planMaxStops("3")).toBe(3);
    expect(planMaxStops("9")).toBe(3);
    expect(planMaxStops("1.5")).toBe(1);
  });

  test("anything else is the default", () => {
    for (const bad of [null, "", "-1", "-0.5", "abc", "NaN", "Infinity", " "]) {
      expect(planMaxStops(bad), String(bad)).toBe(2);
    }
  });

  test("the answer to a bad value is the answer to none, and says no odd count", async () => {
    const ask = async (stops: string | null) => {
      const q = stops === null ? "" : `&max_stops=${encodeURIComponent(stops)}`;
      const { status, text } = await bodyOf(
        app,
        `/api/plan-route?origin=ORD&destination=JAX${q}`,
        UA
      );
      expect(status, String(stops)).toBe(200);
      return text;
    };
    const plain = await ask(null);
    for (const bad of ["-1", "abc", "-3", "two"]) {
      const text = await ask(bad);
      expect(text, bad).toBe(plain);
      expect(text, bad).not.toMatch(/NaN|-\d+ stop/);
    }
  });
});

describe("planStops: one rule for a numeric count", () => {
  test("whole part from zero up, at most 3; -0 is 0, Infinity is 3, the rest the default", () => {
    for (const [asked, want] of [
      [0, 0],
      [-0, 0],
      [0.5, 0],
      [1.5, 1],
      [3, 3],
      [7.25, 3],
      [Number.POSITIVE_INFINITY, 3],
      [-1, PLAN_MAX_STOPS],
      [-0.5, PLAN_MAX_STOPS],
      [Number.NEGATIVE_INFINITY, PLAN_MAX_STOPS],
      [Number.NaN, PLAN_MAX_STOPS],
    ]) {
      expect(Object.is(planStops(asked), want), String(asked)).toBe(true);
    }
  });

  test("the API's text still reads -0 and -0.5 as the default", () => {
    expect(planMaxStops("-0")).toBe(PLAN_MAX_STOPS);
    expect(planMaxStops("-0.5")).toBe(PLAN_MAX_STOPS);
  });
});

describe("plan_starlink_itinerary's max_stops", () => {
  let factory: ReturnType<typeof createReaderFactory>;
  beforeAll(() => {
    factory = createReaderFactory(openSnapshot());
  });

  const plan = async (max_stops?: unknown) =>
    toolText(
      await mcpDirect("UA", factory, "tools/call", {
        name: "plan_starlink_itinerary",
        arguments: {
          origin: "ORD",
          destination: "JAX",
          ...(max_stops === undefined ? {} : { max_stops }),
        },
      })
    ).text;

  test("a count off the schema is read as the API reads it, and never echoed odd", async () => {
    const asked: Array<[unknown, number | undefined]> = [
      [0.5, 0],
      [1.5, 1],
      [2.5, 2],
      [7.25, 3],
      [9, 3],
      [-1, undefined],
      [-0.5, undefined],
      [-0, 0],
    ];
    for (const [sent, whole] of asked) {
      const text = await plan(sent);
      expect(text, String(sent)).toBe(await plan(whole));
      expect(text, String(sent)).not.toMatch(/\d\.\d+ stops?|-\d+ stops?/);
    }
  });
});
