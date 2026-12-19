/**
 * The hub's /check-trip rows ask GET /static/trip/check: the very body
 * /api/check-any-flight gives, kept out of that endpoint's request and flight
 * lookup counts, so a pasted booking's rows never read as single flight
 * checks. Answered only for a browser on the hub's own pages.
 *
 * Shapes, not values: each body is compared with the API's own answer to the
 * same query, whatever the snapshot holds.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SITES } from "../src/airlines/registry";
import { TRIP_CHECK } from "../src/client/check-trip";
import { COUNTERS, DISTRIBUTIONS, metrics } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { TRIP_CHECK_PATH } from "../src/server/check-trip";
import { bodyOf, openSnapshot } from "./helpers";

const HUB = SITES.airline.canonicalHost;
const UA = SITES.united.canonicalHost;
const DAY = 86400;
const isoDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
const SOON = isoDay(Math.floor(Date.now() / 1000) + 2 * DAY);
const BROWSER =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const OUR_PAGE = { "sec-fetch-site": "same-origin", "user-agent": BROWSER };

/** The counts a single flight check moves on the hub. */
const LOOKUP_COUNTS: string[] = [
  COUNTERS.FLIGHT_LOOKUP_RESULT,
  COUNTERS.FLIGHT_LEG_SCOPE,
  COUNTERS.FLIGHT_LOOKUP_UNTRACKED,
];

let app: ReturnType<typeof createApp>;
const increment = spyOn(metrics, "increment");
const distribution = spyOn(metrics, "distribution");
beforeAll(() => {
  app = createApp(openSnapshot());
});
afterEach(() => {
  increment.mockClear();
  distribution.mockClear();
});
afterAll(() => {
  increment.mockRestore();
  distribution.mockRestore();
});

const lookupCounts = () => increment.mock.calls.filter(([n]) => LOOKUP_COUNTS.includes(n));
const predictions = () =>
  distribution.mock.calls.filter(([n]) => n === DISTRIBUTIONS.PREDICTION_PROBABILITY);
const requestRoutes = () =>
  increment.mock.calls
    .filter(([n]) => n === COUNTERS.HTTP_REQUEST)
    .map(([, tags]) => (tags as Record<string, unknown>).route);

const ask = (path: string, query: string, host = HUB, headers: Record<string, string> = OUR_PAGE) =>
  bodyOf(app, `${path}?${query}`, host, { headers });

// A tracked flight with and without a leg, a leg that matches nothing, an
// airline the hub doesn't check, a VA number Qatar flies, a missing date and
// an invalid one: every kind of answer the trip page can meet.
const QUERIES = [
  `flight_number=UA1932&date=${SOON}`,
  `flight_number=UA1932&date=${SOON}&origin=DEN&destination=ORD`,
  `flight_number=UA1932&date=${SOON}&origin=JFK&destination=LAX`,
  `flight_number=AS1100&date=${SOON}`,
  `flight_number=ZZ123&date=${SOON}`,
  `flight_number=VA1&date=${SOON}`,
  "flight_number=UA1932",
  "flight_number=UA1932&date=2026-02-30",
];

describe("the hub's trip rows", () => {
  test("the client asks the address the server answers", () => {
    expect(TRIP_CHECK).toBe(TRIP_CHECK_PATH);
  });

  test.each(QUERIES)("%s: the API's own body and status", async (query) => {
    const api = await ask("/api/check-any-flight", query);
    const trip = await ask(TRIP_CHECK_PATH, query);
    expect(trip.status).toBe(api.status);
    expect(trip.text).toBe(api.text);
  });

  test.each(QUERIES)("%s: counted in no flight lookup count", async (query) => {
    await ask(TRIP_CHECK_PATH, query);
    expect(lookupCounts()).toEqual([]);
    expect(predictions()).toEqual([]);
    expect(requestRoutes()).toEqual(["/static"]);
  });

  test("the single flight check still counts as it did", async () => {
    await ask("/api/check-any-flight", `flight_number=UA1932&date=${SOON}`);
    expect(increment.mock.calls.filter(([n]) => n === COUNTERS.FLIGHT_LOOKUP_RESULT).length).toBe(
      1
    );
    await ask("/api/check-any-flight", `flight_number=ZZ123&date=${SOON}`);
    expect(
      increment.mock.calls.filter(([n]) => n === COUNTERS.FLIGHT_LOOKUP_UNTRACKED).length
    ).toBe(1);
    expect(requestRoutes()).toEqual(["/api/check-any-flight", "/api/check-any-flight"]);
  });

  test("no index, no store", async () => {
    const res = await app.dispatch(
      new Request(`https://${HUB}${TRIP_CHECK_PATH}?flight_number=UA1932&date=${SOON}`, {
        headers: { host: HUB, ...OUR_PAGE },
      })
    );
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
  });

  test.each([
    ["another site's page", HUB, { ...OUR_PAGE, "sec-fetch-site": "cross-site" }],
    ["a typed address", HUB, { ...OUR_PAGE, "sec-fetch-site": "none" }],
    ["a robot", HUB, { "sec-fetch-site": "same-origin", "user-agent": "curl/8.5.0" }],
    ["an airline site", UA, OUR_PAGE],
  ])("%s gets the bare 404, counted nowhere but the request", async (_n, host, headers) => {
    const { status, text } = await ask(
      TRIP_CHECK_PATH,
      `flight_number=UA1932&date=${SOON}`,
      host,
      headers
    );
    expect(status).toBe(404);
    expect(text).toBe("Not found");
    expect(lookupCounts()).toEqual([]);
  });

  test("a POST is refused", async () => {
    const { status } = await bodyOf(app, TRIP_CHECK_PATH, HUB, {
      method: "POST",
      headers: OUR_PAGE,
      body: "x",
    });
    expect(status).toBe(405);
  });

  test("the page's script asks it, not the API, and names no address a crawler could lift", () => {
    const src = readFileSync(join(import.meta.dir, "../src/client/check-trip.ts"), "utf8");
    expect(src).toContain("askHub(check, TRIP_CHECK)");
    expect(src).not.toContain("check-any-flight?");
    expect(src).not.toContain(TRIP_CHECK_PATH);
  });
});
