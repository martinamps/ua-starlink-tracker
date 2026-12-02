/**
 * /api/plan-route's `max_stops`: a negative or wordy value answered "within
 * -1 stops" and "within NaN stops". A bad value is now ignored (the default
 * of 2), never an error, so a caller that sent one still gets an answer.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { createApp, planMaxStops } from "../src/server/app";
import { bodyOf, makeFreshDb } from "./helpers";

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
