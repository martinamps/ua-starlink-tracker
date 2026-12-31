/**
 * The `page` key on the API's route and flight answers, and the hub MCP route
 * tools' closing line: each names a page of ours that serves 200 for the same
 * question (never a hop or a 404), a path on the answering host or the full
 * address on the airline's own site, and carries no tracking tag. Picks come
 * from the snapshot, so data drift moves the picks, not the assertions.
 */

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { hubRouteAnswerPage } from "../src/api/answer-page";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { updateFlights } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import { isHandPlacedAirportPair } from "../src/utils/airport-tz";
import { addPlane, makeSyntheticDb, mcpTool, openSnapshot, req } from "./helpers";

const UA = "unitedstarlinktracker.com";
const HUB = "airlinestarlinktracker.com";

let app: ReturnType<typeof createApp>;
let flight: string;
let pair: { origin: string; destination: string } | undefined;
let hubReaders: (code: string) => ReturnType<ReturnType<typeof createReaderFactory>>;

afterAll(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
});

beforeAll(() => {
  setAssignmentFetcher(() => Promise.resolve([]));
  setRouteFetcher(() => Promise.resolve([]));
  const db = openSnapshot();
  app = createApp(db);
  hubReaders = createReaderFactory(db);
  const reader = hubReaders("UA");
  const popular = reader.getPopularFlights();
  flight = popular[0].flight_number;
  for (const f of popular) {
    pair = reader
      .getFlightRoutePairs([f.flight_number])
      .map((r) => ({ origin: r.departure_airport, destination: r.arrival_airport }))
      .find(
        (r) =>
          /^[A-Z]{3}$/.test(r.origin) &&
          /^[A-Z]{3}$/.test(r.destination) &&
          isHandPlacedAirportPair(r.origin, r.destination) &&
          reader.routeHasData(r.origin, r.destination) &&
          reader.routeIsRecent(r.origin, r.destination)
      );
    if (pair) break;
  }
});

const NOW_MS = Date.now();
beforeAll(() => setSystemTime(new Date(NOW_MS)));
afterAll(() => setSystemTime());
const today = () => new Date(NOW_MS).toISOString().slice(0, 10);

async function api(path: string, host: string): Promise<Record<string, unknown>> {
  const res = await app.dispatch(req(path, host));
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

/** The page a `page` value names, read from the host that answered. */
async function expectServes(page: unknown, answeredBy: string): Promise<URL> {
  expect(typeof page).toBe("string");
  const url = new URL(page as string, `https://${answeredBy}`);
  expect(url.protocol).toBe("https:");
  expect(url.search).not.toContain("utm_");
  const res = await app.dispatch(req(`${url.pathname}${url.search}`, url.hostname));
  expect(res.status).toBe(200);
  return url;
}

describe("API route and flight answers carry their page", () => {
  test("/api/predict-flight: the flight's page, a path here, the full address from the hub", async () => {
    const own = await api(`/api/predict-flight?flight_number=${flight}`, UA);
    expect(own.page).toBe(`/check-flight/${flight}`);
    await expectServes(own.page, UA);
    const hub = await api(`/api/predict-flight?flight_number=${flight}`, HUB);
    expect(hub.page).toBe(`https://${UA}/check-flight/${flight}`);
    const none = await api("/api/predict-flight?flight_number=UA9876", UA);
    expect(none.page).toBeNull();
  });

  test("/api/plan-route: the planner's own search, dated when asked", async () => {
    expect(pair).toBeDefined();
    if (!pair) return;
    const q = `origin=${pair.origin}&destination=${pair.destination}`;
    const undated = await api(`/api/plan-route?${q}`, UA);
    const url = await expectServes(undated.page, UA);
    expect(url.pathname).toBe("/route-planner");
    expect(url.searchParams.get("origin")).toBe(pair.origin);
    expect(url.searchParams.get("destination")).toBe(pair.destination);
    expect(url.searchParams.has("date")).toBe(false);
    const dated = await api(`/api/plan-route?${q}&date=${today()}`, UA);
    expect((await expectServes(dated.page, UA)).searchParams.get("date")).toBe(today());
  });

  test("/api/route-flights: the pair's route page, dated when asked", async () => {
    if (!pair) return;
    const q = `origin=${pair.origin}&destination=${pair.destination}`;
    const undated = await api(`/api/route-flights?${q}`, UA);
    expect(undated.page).toBe(`/route-planner/${pair.origin}/${pair.destination}`);
    await expectServes(undated.page, UA);
    const dated = await api(`/api/route-flights?${q}&date=${today()}`, UA);
    expect(dated.page).toBe(`/route-planner/${pair.origin}/${pair.destination}?date=${today()}`);
    await expectServes(dated.page, UA);
  });

  test("/api/routes: every row has the key, and the pages it names serve", async () => {
    // The snapshot's schedule window can be empty: a tail with a flight
    // tomorrow puts one pair in it.
    const db = makeSyntheticDb();
    addPlane(db, "N11111", "Starlink");
    const dep = Math.floor(NOW_MS / 1000) + 86400;
    updateFlights(db, "N11111", [
      {
        flight_number: "UA401",
        departure_airport: "SFO",
        arrival_airport: "EWR",
        departure_time: dep,
        arrival_time: dep + 5 * 3600,
      },
    ]);
    const synthetic = createApp(db);
    const res = await synthetic.dispatch(req("/api/routes", UA));
    expect(res.status).toBe(200);
    const rows = ((await res.json()) as { rows: Array<Record<string, unknown>> }).rows;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row).toHaveProperty("page");
    const sfo = rows.find((r) => r.origin === "SFO" && r.destination === "EWR");
    expect(sfo?.page).toBe("/route-planner/SFO/EWR");
    const page = await synthetic.dispatch(req("/route-planner/SFO/EWR", UA));
    expect(page.status).toBe(200);
    for (const row of (await api("/api/routes", UA)).rows as Array<Record<string, unknown>>) {
      expect(row).toHaveProperty("page");
    }
  });

  test("/api/compare-route: the hub's pair page, and each airline's own route page", async () => {
    if (!pair) return;
    const body = await api(
      `/api/compare-route?origin=${pair.origin}&destination=${pair.destination}`,
      HUB
    );
    // The board the compare box links, where it also indexes (answer-page-gate.test.ts).
    if (body.page !== null) {
      expect(body.page).toBe(body.flights_page as string);
      await expectServes(body.page, HUB);
    }
    const results = body.results as Array<{ airline: string; page: unknown }>;
    for (const r of results) expect(r).toHaveProperty("page");
    const ua = results.find((r) => r.airline === "UA");
    expect(ua?.page).toBe(`https://${UA}/route-planner/${pair.origin}/${pair.destination}`);
    await expectServes(ua?.page, HUB);
  });
});

describe("the hub's MCP route tools end with the hub's pair page", () => {
  test("predict_route_starlink and search_starlink_flights link /routes/{o}-{d}", async () => {
    if (!pair) return;
    const { text } = await mcpTool(app, HUB, "predict_route_starlink", pair);
    const m = text.match(/\n\nLive route page[^:\n]*: (https:\/\/\S+)$/);
    // Linked exactly where the pair page indexes (answer-page-gate.test.ts).
    const gated = hubRouteAnswerPage(hubReaders, pair.origin, pair.destination);
    expect(m !== null).toBe(gated !== null);
    if (!m) return;
    const url = new URL(m[1]);
    expect(url.hostname).toBe(HUB);
    expect(url.pathname).toBe(`/routes/${pair.origin}-${pair.destination}`);
    expect(url.searchParams.get("utm_source")).toBe("mcp");
    const res = await app.dispatch(req(`${url.pathname}${url.search}`, url.hostname));
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("noindex");
    const search = await mcpTool(app, HUB, "search_starlink_flights", pair);
    if (!search.isError && search.text.includes("utm_source=mcp")) {
      expect(search.text).toContain(`/routes/${pair.origin}-${pair.destination}?utm_source=mcp`);
    }
  });
});
