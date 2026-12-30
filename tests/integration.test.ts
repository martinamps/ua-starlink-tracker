/**
 * Integration tests — lock down public API contracts and MCP protocol.
 *
 * These tests run against the read-only snapshot at TEST_DB (see
 * tests/helpers.ts). They assert on RESPONSE SHAPES, not specific values,
 * so they don't break as data changes.
 *
 * Critical contracts:
 *  - /api/check-flight: Chrome extension depends on { hasStarlink, flights[] }
 *  - /api/data: website depends on { totalCount, starlinkPlanes, fleetStats, flightsByTail }
 *  - MCP: JSON-RPC 2.0 protocol + tool schemas
 *
 * Run with: bun test tests/
 */

import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync } from "node:fs";
import {
  buildAirlineFlightNumberVariants,
  ensureAirlinePrefix,
  inferSubfleet,
  normalizeAirlineFlightNumber,
} from "../src/airlines/flight-number";
import { AIRLINES } from "../src/airlines/registry";
import { resolveTailVerdict } from "../src/api/flight-verdict";
import { handleMcpRequest } from "../src/api/mcp-server";
import { pct as pctLabel, pctWhole } from "../src/components/ui/format";
import {
  computeWifiConsensus,
  getFleetPageData,
  getFleetStats,
  getHubStats,
  getRecentInstalls,
  getRouteStarlinkSchedule,
  getStarlinkPlanes,
  isBulkGid,
} from "../src/database/database";
import { computePrecision } from "../src/scripts/precision-backtest";
import { planItinerary, predictFlight, predictRoute } from "../src/scripts/starlink-predictor";
import { computeSurfaceContradictions } from "../src/scripts/surface-sweep";
import { createApp } from "../src/server/app";
import { type ScopedReader, createReaderFactory } from "../src/server/context";
import { airportLocalDate } from "../src/utils/airport-tz";
import { pickVerifiableFlight, unitedLookupDate } from "../src/utils/constants";
import { TEST_DB, jsonOf, mcpDirect, openSnapshot } from "./helpers";

// UA-bound conveniences — these unit tests pin United's carrier-prefix mappings.
const UA_CFG = AIRLINES.UA;
const ensureUAPrefix = (fn: string) => ensureAirlinePrefix(UA_CFG, fn);
const normalizeFlightNumber = (fn: string) => normalizeAirlineFlightNumber(UA_CFG, fn);
const buildFlightNumberVariants = (fn: string) => buildAirlineFlightNumberVariants(UA_CFG, fn);
const inferFleet = (fn: string) => inferSubfleet(UA_CFG, fn);

let db: Database;
let reader: ScopedReader;

beforeAll(() => {
  db = openSnapshot();
  reader = createReaderFactory(db)("UA");
  // Sanity check: DB has data
  const count = db.query("SELECT COUNT(*) as n FROM starlink_planes").get() as { n: number };
  if (count.n < 10) {
    throw new Error(`Test DB has only ${count.n} planes — did you copy prod data?`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// /api/check-flight contract — Chrome extension depends on this shape
// ─────────────────────────────────────────────────────────────────────────────

describe("/api/check-flight contract", () => {
  // Dispatches through the real handler — a reconstructed query here can stay
  // green while the handler regresses. Assertions are shape-only.
  const UA_HOST = "unitedstarlinktracker.com";
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    app = createApp(db);
  });

  function checkFlight(flightNumber: string, date: string) {
    return jsonOf(app, `/api/check-flight?flight_number=${flightNumber}&date=${date}`, UA_HOST);
  }

  // Both dates sit outside FR24's lookup window (~24h past to ~3d future), so
  // the no-assignment path degrades to the predictor without any network.
  test.each([
    ["past date", "2024-01-15", ["flown"]],
    ["far-future date", new Date(Date.now() + 60 * 86400 * 1000).toISOString().slice(0, 10), []],
  ])("miss (%s): exact key set, prediction rides along", async (_label, date, added) => {
    const body = await checkFlight("UA1234", date);
    // Chrome extension contract core + the additive prediction block — an
    // unexpected new key here is a wire change, fail loudly. `flown` is added
    // once the date is over: what our records say of it.
    expect(Object.keys(body).sort()).toEqual(
      ["confidence", "flights", "hasStarlink", "message", "prediction", ...added].sort()
    );
    // null, not false: false is reserved for a *verified* negative
    // (scheduled_no / fr24_no). On the prediction branch there is no assignment
    // to verify, and false asserted "no Starlink" for flights the model puts
    // near-certain. The key set above — the actual wire contract — is unchanged,
    // and the extension reads `hasStarlink || false`, so null is inert for it.
    expect(body.hasStarlink).toBe(null);
    expect(body.flights).toEqual([]);
    expect(body.confidence).toBe("predicted");
    expect(body.prediction.probability).toBeGreaterThanOrEqual(0);
    expect(body.prediction.probability).toBeLessThanOrEqual(1);
    expect(["high", "medium", "low"]).toContain(body.prediction.confidence);
    expect(typeof body.prediction.n_observations).toBe("number");
    expect(typeof body.message).toBe("string");
  });

  test("hit: returns { hasStarlink: true, flights: [...] } with full field shape", async () => {
    // Find ANY equipped flight in the snapshot so this survives data refreshes;
    // query with the departure airport's LOCAL date — the handler matches the
    // traveler's printed date, not the UTC date.
    // Equipped-tail selection mirrors database.ts equippedFilter: the NOT
    // EXISTS keeps a surface-contradiction tail (sheet says Starlink, consensus
    // settled negative) from picking a flight the handler will firm-no.
    const sample = db
      .query(
        `SELECT uf.flight_number, uf.departure_airport, uf.departure_time
         FROM upcoming_flights uf
         JOIN starlink_planes sp ON uf.tail_number = sp.TailNumber
         WHERE uf.airline = 'UA'
           AND (sp.verified_wifi IS NULL OR sp.verified_wifi = 'Starlink')
           AND NOT EXISTS (
             SELECT 1 FROM united_fleet _neg
             WHERE _neg.tail_number = sp.TailNumber AND _neg.starlink_status = 'negative'
           )
         LIMIT 1`
      )
      .get() as { flight_number: string; departure_airport: string; departure_time: number } | null;

    expect(sample).not.toBeNull();
    const date =
      airportLocalDate(sample!.departure_airport, sample!.departure_time) ??
      new Date(sample!.departure_time * 1000).toISOString().slice(0, 10);
    const body = await checkFlight(normalizeFlightNumber(sample!.flight_number), date);

    expect(body.hasStarlink).toBe(true);
    expect(Array.isArray(body.flights)).toBe(true);
    expect(body.flights.length).toBeGreaterThan(0);

    const f = body.flights[0];
    // These fields are the Chrome extension contract — do not break
    expect(typeof f.tail_number).toBe("string");
    expect(typeof f.flight_number).toBe("string");
    expect(typeof f.ua_flight_number).toBe("string");
    expect(f.ua_flight_number).toMatch(/^UA\d+$/);
    expect(typeof f.departure_airport).toBe("string");
    expect(typeof f.arrival_airport).toBe("string");
    expect(typeof f.departure_time).toBe("number");
    expect(typeof f.arrival_time).toBe("number");
    expect(typeof f.departure_time_formatted).toBe("string");
    expect(typeof f.arrival_time_formatted).toBe("string");
    // Nullable in the wire shape — must be present, string when set
    for (const key of ["aircraft_type", "operated_by", "fleet_type"] as const) {
      expect(key in f).toBe(true);
      if (f[key] !== null) expect(typeof f[key]).toBe("string");
    }
  });
});

// /api/data contract: pinned once, through app.dispatch, in tests/golden.test.ts
// ("/api/data structural contract") — a reconstructed copy here could stay
// green while the real handler regresses.

// ─────────────────────────────────────────────────────────────────────────────
// MCP protocol — JSON-RPC 2.0 envelope + tool schemas
// ─────────────────────────────────────────────────────────────────────────────

// Direct handleMcpRequest (not app.dispatch) — these tests pin the MCP layer
// against a known scoped reader.
const mcpCall = (method: string, params?: unknown) => mcpDirect("UA", () => reader, method, params);

describe("MCP protocol", () => {
  test("GET with JSON accept returns 405 (Streamable HTTP)", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    const resp = await handleMcpRequest(req, "UA", () => reader);
    expect(resp.status).toBe(405);
    expect(resp.headers.get("allow")).toBe("POST");
    expect(resp.headers.get("access-control-allow-methods")).toContain("POST");
  });

  test("every protocol response carries nosniff and the MCP CORS contract", async () => {
    const post = (body: string, contentType = "application/json") =>
      handleMcpRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "Content-Type": contentType },
          body,
        }),
        "UA",
        () => reader
      );
    for (const resp of [
      await post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })),
      await post(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })),
      await post("{not json"),
      await post("{}", "text/plain"),
    ]) {
      expect(resp.headers.get("x-content-type-options")).toBe("nosniff");
      expect(resp.headers.get("access-control-allow-methods")).toContain("POST");
    }
  });

  test("initialize returns capabilities, serverInfo, instructions", async () => {
    const json = await mcpCall("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    });

    expect(json.jsonrpc).toBe("2.0");
    expect(json.id).toBe(1);
    expect(json.result).toBeDefined();
    expect(json.result.protocolVersion).toBeDefined();
    expect(json.result.serverInfo.name).toBe("united-starlink-tracker");
    expect(typeof json.result.instructions).toBe("string");
    expect(json.result.instructions.length).toBeGreaterThan(50);
    // Instructions should include live fleet stats (% sign)
    expect(json.result.instructions).toContain("%");
  });

  test("tools/list returns all expected tools with valid schemas", async () => {
    const json = await mcpCall("tools/list");
    expect(Array.isArray(json.result.tools)).toBe(true);

    // Tool names are a public contract — clients cache schemas at connect time.
    const names = json.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual([
      "check_flight",
      "get_airline_starlink_status",
      "get_fleet_stats",
      "list_starlink_aircraft",
      "plan_starlink_itinerary",
      "predict_flight_starlink",
      "predict_route_starlink",
      "search_starlink_flights",
    ]);

    for (const t of json.result.tools) {
      expect(typeof t.description).toBe("string");
      expect(t.description.length).toBeGreaterThan(10);
      expect(t.inputSchema.type).toBe("object");
      expect(t.inputSchema.properties).toBeDefined();
      // Anthropic API rejects these at the top level — see issue #13.
      for (const k of ["oneOf", "allOf", "anyOf", "not", "$ref", "if", "then", "else"]) {
        expect(t.inputSchema).not.toHaveProperty(k);
      }
    }
  });

  test("unknown method returns JSON-RPC error", async () => {
    const json = await mcpCall("bogus/method");
    expect(json.error).toBeDefined();
    expect(json.error.code).toBeLessThan(0);
  });

  test("tools/call with unknown tool returns error", async () => {
    const json = await mcpCall("tools/call", {
      name: "nonexistent_tool",
      arguments: {},
    });
    // Either jsonrpc error OR result with isError
    expect(json.error || json.result?.isError).toBeTruthy();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// MCP tool behavior — test each tool end-to-end
// ─────────────────────────────────────────────────────────────────────────────

describe("MCP tools", () => {
  test("check_flight: missing params returns isError", async () => {
    const json = await mcpCall("tools/call", {
      name: "check_flight",
      arguments: {},
    });
    expect(json.result.isError).toBe(true);
  });

  test("check_flight: future date returns probability fallback (no assignment)", async () => {
    const json = await mcpCall("tools/call", {
      name: "check_flight",
      arguments: { flight_number: "UA5212", date: "2099-01-01" },
    });
    const text = json.result.content[0].text;
    // UA5212 is high-prob (~90%) so no alternatives block — just probability
    expect(text).toContain("Starlink probability");
    expect(text).toContain("Aircraft assignment not yet published");
    expect(json.result.isError).toBeUndefined();
  });

  test("get_fleet_stats: includes per-aircraft-type breakdown", async () => {
    const json = await mcpCall("tools/call", { name: "get_fleet_stats", arguments: {} });
    const text = json.result.content[0].text as string;
    expect(text).toContain("**By Aircraft Type**");
    // Whole percents, the pages' rule (tests/one-percent.test.ts): no decimal.
    expect(text).toMatch(/- \S+: \d+ of \d+ \([<>]?\d+%\)/);
    expect(text).not.toContain("unknown");
  });

  test("predict_flight_starlink: unseen mainline flight gets low fleet prior", async () => {
    // Pick a flight number in mainline range (1-2999) not in verification log
    const unseen = db
      .query(
        `WITH RECURSIVE nums(n) AS (SELECT 100 UNION ALL SELECT n+1 FROM nums WHERE n<2900)
         SELECT n FROM nums
         WHERE 'UA'||n NOT IN (SELECT DISTINCT flight_number FROM starlink_verification_log WHERE flight_number IS NOT NULL)
         LIMIT 1`
      )
      .get() as { n: number };
    expect(unseen).not.toBeNull();

    const json = await mcpCall("tools/call", {
      name: "predict_flight_starlink",
      arguments: { flight_number: `UA${unseen.n}` },
    });
    const text = json.result.content[0].text;
    // Format: **UAxxx**: ~N% Starlink probability (fleet prior). mainline fleet...
    const said = text.match(/: ~?([<>]?\d+%) Starlink probability/);
    expect(said).not.toBeNull();
    // The reported number IS United's live mainline penetration by design, so
    // pin it to the same percent the fleet page prints for those counts,
    // rounded down with the page's edges, rather than to a literal a rollout
    // can overtake — and to the fact that mainline is the LOW prior.
    const stats = reader.getFleetStats()!;
    expect(said![1]).toBe(pctLabel(stats.mainline.starlink, stats.mainline.total));
    expect(pctWhole(stats.mainline.starlink, stats.mainline.total)).toBeLessThan(
      pctWhole(stats.express.starlink, stats.express.total)
    );
    expect(text).toContain("mainline");
    expect(text).toContain("fleet");
  });

  test("predict_flight_starlink: low-prob flight EMBEDS concrete alternatives", async () => {
    const json = await mcpCall("tools/call", {
      name: "predict_flight_starlink",
      arguments: { flight_number: "UA100" },
    });
    const text = json.result.content[0].text;
    // Table comes LAST (recency), wrapped in present_verbatim. Probability first.
    expect(text).toMatch(/^\*\*UA100\*\*/); // starts with the probability line
    expect(text).toContain("<present_verbatim>");
    expect(text).toContain("</present_verbatim>");
    // Includes a markdown table with the key columns
    expect(text).toContain("| Segment | Flights |");
    expect(text).toContain("Starlink %");
    // Explicitly warns against generic tips
    expect(text.toLowerCase()).toContain("download offline");
    // Should NOT tell agent to call another tool — alternatives are inline
    expect(text).not.toContain("Call `plan_starlink_itinerary`");
  });

  test("predict_flight_starlink: rejects >4-digit flight numbers", async () => {
    const json = await mcpCall("tools/call", {
      name: "predict_flight_starlink",
      arguments: { flight_number: "UA99999" },
    });
    expect(json.result.isError).toBe(true);
  });

  test("predict_route_starlink: returns flight list sorted by probability", async () => {
    // Pick a real route from the DB
    const route = db
      .query(
        `SELECT departure_airport, arrival_airport, COUNT(*) as n
         FROM upcoming_flights
         GROUP BY departure_airport, arrival_airport
         ORDER BY n DESC LIMIT 1`
      )
      .get() as { departure_airport: string; arrival_airport: string };

    const json = await mcpCall("tools/call", {
      name: "predict_route_starlink",
      arguments: { origin: route.departure_airport, destination: route.arrival_airport },
    });
    const text = json.result.content[0].text;
    expect(text).toContain(route.departure_airport);
    expect(text).toContain(route.arrival_airport);
    expect(text).toMatch(/\d+(\.\d+)?%/); // contains percentages
  });

  test("plan_starlink_itinerary: origin=destination returns isError", async () => {
    const json = await mcpCall("tools/call", {
      name: "plan_starlink_itinerary",
      arguments: { origin: "SFO", destination: "SFO" },
    });
    expect(json.result.isError).toBe(true);
  });

  test("plan_starlink_itinerary: returns expected Starlink hours in output", async () => {
    // Use busiest route pair so we get multi-stop results
    const routes = db
      .query(
        `SELECT departure_airport, arrival_airport, COUNT(*) as n
         FROM upcoming_flights
         GROUP BY departure_airport, arrival_airport
         ORDER BY n DESC LIMIT 5`
      )
      .all() as Array<{ departure_airport: string; arrival_airport: string }>;

    let found = false;
    for (const r of routes) {
      const json = await mcpCall("tools/call", {
        name: "plan_starlink_itinerary",
        arguments: { origin: r.departure_airport, destination: r.arrival_airport },
      });
      const text = json.result.content[0].text;
      if (text.includes("Starlink") && /\d+(\.\d+)?h/.test(text)) {
        found = true;
        // Should include the "key for tradeoffs" footer
        expect(text.toLowerCase()).toContain("expected starlink");
        break;
      }
    }
    expect(found).toBe(true);
  });

  test("search_starlink_flights: returns next-2-days results only", async () => {
    const json = await mcpCall("tools/call", {
      name: "search_starlink_flights",
      arguments: { origin: "IAH" },
    });
    const text = json.result.content[0].text;
    expect(text.length).toBeGreaterThan(10);
    // Either has flights or says none — both are valid, just not an error
    expect(json.result.isError).toBeUndefined();
  });

  test("search_starlink_flights: exact airport match (a 2-letter code never matches ORD)", async () => {
    const json = await mcpCall("tools/call", {
      name: "search_starlink_flights",
      arguments: { origin: "OR" },
    });
    // Not an airport code: an error that says so, not ORD's flights and not a
    // plain "none found" that would read as a real answer.
    expect(json.result.isError).toBe(true);
    const text = json.result.content[0].text;
    expect(text).toContain("Unknown airport code OR");
    expect(text).not.toContain("ORD");
  });

  test("check_flight: rejects 5-digit flight numbers (REST 400s too — see core tests)", async () => {
    const json = await mcpCall("tools/call", {
      name: "check_flight",
      arguments: { flight_number: "UA99999", date: "2099-01-01" },
    });
    expect(json.result.isError).toBe(true);
  });

  test("check_flight: past date doesn't say 'check 1-2 days before'", async () => {
    const json = await mcpCall("tools/call", {
      name: "check_flight",
      arguments: { flight_number: "UA5685", date: "2020-01-01" },
    });
    const text = json.result.content[0].text;
    expect(text).not.toContain("1-2 days before departure");
    expect(text).toContain("before our aircraft records begin");
  });

  test("check_flight: far-future date says 'check 1-2 days before'", async () => {
    // +10d is outside the FR24 lookup window (~24h past to ~3d future), so the
    // prediction fallback runs with NO network. A today-date variant of this
    // test was the suite's one live-FR24 dependency — keep dates out of
    // [now-1d, now+3d] here. UA5212's express prior is ≥20%, so the low-prob
    // alternatives block (its own live FR24 route lookup) doesn't fire either.
    const farOut = new Date(Date.now() + 10 * 86400 * 1000).toISOString().slice(0, 10);
    const json = await mcpCall("tools/call", {
      name: "check_flight",
      arguments: { flight_number: "UA5212", date: farOut },
    });
    const text = json.result.content[0].text;
    expect(text).toContain("Starlink probability");
    expect(text).toContain("1-2 days before departure");
    expect(json.result.isError).toBeUndefined();
  });

  test("predict_route_starlink: empty result embeds connection alternatives (not a dead-end)", async () => {
    // Use a real mainline route that has no direct Starlink but has connections
    const json = await mcpCall("tools/call", {
      name: "predict_route_starlink",
      arguments: { origin: "SFO", destination: "EWR" },
    });
    const text = json.result.content[0].text;
    // Should inline connection-based alternatives, NOT give a dead-end
    expect(text).toContain("<present_verbatim>");
    expect(text).toContain("No DIRECT Starlink flight");
    // Should include actual flight numbers from the connection search
    expect(text).toMatch(/UA\d+/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Predictor direct — shape + sanity bounds
// ─────────────────────────────────────────────────────────────────────────────

describe("predictor", () => {
  test("predictFlight: probability in [0,1], confidence in enum", () => {
    const p = predictFlight(reader, "UA5212");
    expect(p.probability).toBeGreaterThanOrEqual(0);
    expect(p.probability).toBeLessThanOrEqual(1);
    expect(["low", "medium", "high"]).toContain(p.confidence);
    expect(typeof p.n_observations).toBe("number");
  });

  test("predictFlight: unknown mainline gets fleet prior < 10%", () => {
    const p = predictFlight(reader, "UA123");
    expect(p.probability).toBeLessThan(0.1);
  });

  test("predictRoute: returns sorted flights with probabilities", () => {
    const r = predictRoute(reader, "IAH", "DEN");
    if (r.flights.length > 1) {
      // Sorted descending by probability
      for (let i = 1; i < r.flights.length; i++) {
        expect(r.flights[i].probability).toBeLessThanOrEqual(r.flights[i - 1].probability);
      }
    }
  });

  test("planItinerary: origin=dest returns empty", () => {
    const its = planItinerary(reader, "SFO", "SFO", { maxStops: 2, maxItineraries: 5 });
    expect(its.length).toBe(0);
  });

  test("planItinerary: expected_starlink_hours is consistent with legs", () => {
    const its = planItinerary(reader, "SFO", "DEN", { maxStops: 2, maxItineraries: 5 });
    for (const it of its) {
      if (it.expected_starlink_hours !== null) {
        const recomputed = it.legs.reduce(
          (s, l) => (l.duration_hours !== null ? s + l.probability * l.duration_hours : s),
          0
        );
        expect(Math.abs(it.expected_starlink_hours - recomputed)).toBeLessThan(0.01);
      }
    }
  });

  test("planItinerary: direct flight always in results when it exists", () => {
    // Find ANY direct edge in the DB to test with
    const edge = db
      .query(
        "SELECT departure_airport, arrival_airport FROM upcoming_flights WHERE airline = 'UA' LIMIT 1"
      )
      .get() as { departure_airport: string; arrival_airport: string };
    const its = planItinerary(reader, edge.departure_airport, edge.arrival_airport, {
      maxStops: 2,
      maxItineraries: 8,
    });
    const direct = its.find((it) => it.via.length === 0);
    expect(direct).toBeDefined();
    // Direct should be ranked first (among full-coverage)
    const firstFull = its.find((it) => it.coverage === "full");
    expect(firstFull?.via.length).toBe(0);
  });

  test("planItinerary: maxStops=0 returns no partial-coverage options", () => {
    const its = planItinerary(reader, "DEN", "ORD", { maxStops: 0, maxItineraries: 8 });
    const partials = its.filter((it) => it.coverage === "partial");
    expect(partials.length).toBe(0);
  });

  test("planItinerary: coverage_ratio computed when durations known", () => {
    const its = planItinerary(reader, "SFO", "DEN", { maxStops: 2, maxItineraries: 5 });
    const withKnownTime = its.find(
      (it) => it.total_flight_hours !== null && it.expected_starlink_hours !== null
    );
    if (withKnownTime) {
      expect(withKnownTime.coverage_ratio).not.toBeNull();
      expect(withKnownTime.coverage_ratio).toBeGreaterThan(0);
      expect(withKnownTime.coverage_ratio).toBeLessThanOrEqual(1);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Flight number normalization — regression lock
// ─────────────────────────────────────────────────────────────────────────────

describe("precision harness", () => {
  test("computePrecision: returns bounded shape", () => {
    const r = computePrecision(db, 30);
    expect(r.windowDays).toBe(30);
    expect(r.anchor).toBeGreaterThan(0);
    for (const b of [r.yes, r.no]) {
      expect(b.n).toBeGreaterThanOrEqual(0);
      expect(b.correct).toBeLessThanOrEqual(b.n);
      expect(b.precision).toBeGreaterThanOrEqual(0);
      expect(b.precision).toBeLessThanOrEqual(1);
      expect(b.swapMisses + b.staleMisses + b.unattributedMisses).toBe(b.n - b.correct);
    }
    expect(r.legacyPriorPct).toBeGreaterThanOrEqual(0);
    expect(r.legacyPriorPct).toBeLessThanOrEqual(1);
  });

  test("computePrecision: smaller window has fewer or equal observations", () => {
    const r30 = computePrecision(db, 30);
    const r7 = computePrecision(db, 7);
    expect(r7.yes.n + r7.no.n).toBeLessThanOrEqual(r30.yes.n + r30.no.n);
  });
});

describe("flight-verdict shared fallback", () => {
  test("resolveTailVerdict: confirmed-starlink tail → hasStarlink=true, verified|spreadsheet", () => {
    const tail = db
      .query(
        // airline='UA' on BOTH sides: `reader` is UA-scoped, so an unscoped
        // pick can hand it a Qatar tail and read back the correct `unknown`.
        "SELECT tail_number FROM united_fleet WHERE airline='UA' AND starlink_status='confirmed' AND tail_number IN (SELECT TailNumber FROM starlink_planes WHERE airline='UA') LIMIT 1"
      )
      .get() as { tail_number: string } | null;
    if (!tail) return;
    const v = resolveTailVerdict(reader, tail.tail_number);
    expect(v.hasStarlink).toBe(true);
    expect(["verified", "spreadsheet"]).toContain(v.confidence);
  });

  test("resolveTailVerdict: negative tail not in starlink_planes → hasStarlink=false, negative", () => {
    const tail = db
      .query(
        "SELECT tail_number FROM united_fleet WHERE airline='UA' AND starlink_status='negative' AND tail_number NOT IN (SELECT TailNumber FROM starlink_planes WHERE airline='UA') LIMIT 1"
      )
      .get() as { tail_number: string } | null;
    if (!tail) return;
    const v = resolveTailVerdict(reader, tail.tail_number);
    expect(v.hasStarlink).toBe(false);
    expect(v.confidence).toBe("negative");
  });

  test("resolveTailVerdict: unknown tail → hasStarlink=null, unknown", () => {
    const v = resolveTailVerdict(reader, "NXXXXX");
    expect(v.hasStarlink).toBeNull();
    expect(v.confidence).toBe("unknown");
  });
});

describe("surface sweep", () => {
  test("computeSurfaceContradictions: returns bounded shape", () => {
    const r = computeSurfaceContradictions(db);
    expect(r.scanned).toBeGreaterThan(0);
    expect(Array.isArray(r.contradictions)).toBe(true);
    const vectorTotal = Object.values(r.byVector).reduce((a, b) => a + b, 0);
    let sumVectors = 0;
    for (const c of r.contradictions) {
      expect(c.vectors.length).toBeGreaterThan(0);
      sumVectors += c.vectors.length;
      for (const v of [c.A, c.B, c.C, c.D]) {
        expect(["starlink", "not-starlink", "unknown"]).toContain(v);
      }
    }
    expect(sumVectors).toBe(vectorTotal);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// WiFi consensus — single-check verifier overwrite regression lock
// ─────────────────────────────────────────────────────────────────────────────

describe("computeWifiConsensus", () => {
  test("returns shape { verdict, n, starlinkPct, reason }", () => {
    // Pick any tail with verifier history if the snapshot has one; local/example
    // DBs are allowed to be sparse as long as the return shape stays stable.
    const tail = db
      .query(
        `SELECT tail_number FROM starlink_verification_log
         WHERE error IS NULL AND has_starlink IS NOT NULL
         LIMIT 1`
      )
      .get() as { tail_number: string } | null;

    const c = computeWifiConsensus(db, tail?.tail_number ?? "N00000");
    expect(typeof c.n).toBe("number");
    expect(c.starlinkPct).toBeGreaterThanOrEqual(0);
    expect(c.starlinkPct).toBeLessThanOrEqual(1);
    expect(typeof c.reason).toBe("string");
    expect(c.verdict === null || typeof c.verdict === "string").toBe(true);
  });

  test("no observations → verdict null, 'insufficient' reason", () => {
    const c = computeWifiConsensus(db, "N00000");
    expect(c.verdict).toBeNull();
    expect(c.n).toBe(0);
    expect(c.reason).toContain("insufficient");
  });

  test("ambiguous zone returns null OR recency-override verdict", () => {
    // A 30%-70% split is ambiguous UNLESS the last 3 obs all agree (retrofit
    // transition). Both outcomes are valid — just not a random single-check.
    const candidates = db
      .query(
        `SELECT tail_number,
                SUM(has_starlink) as s, COUNT(*) as n
         FROM starlink_verification_log
         WHERE source='united' AND error IS NULL AND has_starlink IS NOT NULL
           AND wifi_provider IS NOT NULL AND wifi_provider <> ''
           AND checked_at >= strftime('%s','now') - 30*86400
         GROUP BY tail_number
         HAVING n >= 2 AND (CAST(s AS REAL)/n) > 0.3 AND (CAST(s AS REAL)/n) < 0.7
         LIMIT 1`
      )
      .get() as { tail_number: string; s: number; n: number } | null;

    if (candidates) {
      const c = computeWifiConsensus(db, candidates.tail_number);
      if (c.verdict === null) {
        expect(c.reason).toContain("ambiguous");
      } else {
        expect(c.reason).toContain("consecutive");
      }
    }
  });

  test("recency override: last 3 consecutive same provider wins over 30d average", () => {
    // Find a tail where last 3 clean obs agree but 30d pct is <70% — the
    // retrofit-transition case this override was built for.
    const candidate = db
      .query(
        `WITH ranked AS (
           SELECT tail_number, has_starlink, wifi_provider,
                  ROW_NUMBER() OVER (PARTITION BY tail_number ORDER BY checked_at DESC) as rn
           FROM starlink_verification_log
           WHERE source='united' AND error IS NULL AND has_starlink IS NOT NULL
             AND wifi_provider IS NOT NULL AND wifi_provider <> ''
             AND checked_at >= strftime('%s','now') - 30*86400
         )
         SELECT tail_number
         FROM ranked WHERE rn <= 3
         GROUP BY tail_number
         HAVING COUNT(*) = 3 AND MIN(has_starlink) = MAX(has_starlink)
         LIMIT 1`
      )
      .get() as { tail_number: string } | null;

    if (candidate) {
      const c = computeWifiConsensus(db, candidate.tail_number);
      expect(c.verdict).not.toBeNull();
      expect(c.reason).toMatch(/consecutive|recent obs/);
    }
  });

  test("strong positive consensus → verdict 'Starlink'", () => {
    // Find a plane with ≥70% Starlink
    const strong = db
      .query(
        `SELECT tail_number,
                SUM(has_starlink) as s, COUNT(*) as n
         FROM starlink_verification_log
         WHERE source='united' AND error IS NULL AND has_starlink IS NOT NULL
           AND wifi_provider IS NOT NULL AND wifi_provider <> ''
           AND checked_at >= strftime('%s','now') - 30*86400
         GROUP BY tail_number
         HAVING n >= 2 AND (CAST(s AS REAL)/n) >= 0.7
         LIMIT 1`
      )
      .get() as { tail_number: string } | null;

    if (strong) {
      const c = computeWifiConsensus(db, strong.tail_number);
      expect(c.verdict).toBe("Starlink");
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// FR24 fallback window — regression for UA671 midnight-rollover bug.
// A request for "yesterday" at 00:04 UTC has daysDelta ≈ -1.003, which failed
// the original >= -1 gate. FR24 keeps flights ~24h after departure, so a
// flight that departed 23:59 yesterday is still queryable until ~23:59 today.
// ─────────────────────────────────────────────────────────────────────────────

describe("FR24 fallback window math", () => {
  // Mirror of server.ts:430. If you change the server.ts gate, update this.
  const inLookupWindow = (startOfDay: number, endOfDay: number, nowSec: number) =>
    endOfDay > nowSec - 86400 && startOfDay < nowSec + 3 * 86400;

  const day = (dateStr: string) => {
    const start = Math.floor(new Date(`${dateStr}T00:00:00Z`).getTime() / 1000);
    return { start, end: start + 86400 };
  };

  test("yesterday at 00:04 UTC (the UA671 regression case)", () => {
    const now = Math.floor(new Date("2026-03-16T00:04:00Z").getTime() / 1000);
    const d = day("2026-03-15");
    expect(inLookupWindow(d.start, d.end, now)).toBe(true);
  });

  test("yesterday at 23:00 UTC — date ended 23h ago, FR24 likely still has late-day flights", () => {
    const now = Math.floor(new Date("2026-03-16T23:00:00Z").getTime() / 1000);
    const d = day("2026-03-15");
    expect(inLookupWindow(d.start, d.end, now)).toBe(true);
  });

  test("two days ago — date ended >24h ago, window closes", () => {
    const now = Math.floor(new Date("2026-03-17T01:00:00Z").getTime() / 1000);
    const d = day("2026-03-15");
    expect(inLookupWindow(d.start, d.end, now)).toBe(false);
  });

  test("today always in window", () => {
    const now = Math.floor(new Date("2026-03-15T14:00:00Z").getTime() / 1000);
    const d = day("2026-03-15");
    expect(inLookupWindow(d.start, d.end, now)).toBe(true);
  });

  test("+3 days in, +4 days out", () => {
    const now = Math.floor(new Date("2026-03-15T12:00:00Z").getTime() / 1000);
    expect(inLookupWindow(day("2026-03-18").start, day("2026-03-18").end, now)).toBe(true);
    expect(inLookupWindow(day("2026-03-19").start, day("2026-03-19").end, now)).toBe(false);
  });
});

describe("flight number utils", () => {
  test("ensureUAPrefix handles all input shapes", () => {
    expect(ensureUAPrefix("5212")).toBe("UA5212");
    expect(ensureUAPrefix("UA5212")).toBe("UA5212");
    expect(ensureUAPrefix("SKW5212")).toBe("UA5212");
    expect(ensureUAPrefix("OO5212")).toBe("UA5212");
    expect(ensureUAPrefix("UAL544")).toBe("UA544");
    expect(ensureUAPrefix(" UA5212 ")).toBe("UA5212");
  });

  test("ensureUAPrefix: lowercase input is normalized (ua671 URL path bug)", () => {
    expect(ensureUAPrefix("ua671")).toBe("UA671");
    expect(ensureUAPrefix("ual544")).toBe("UA544");
    expect(ensureUAPrefix("skw5212")).toBe("UA5212");
    expect(ensureUAPrefix("  ua671  ")).toBe("UA671");
  });

  test.each([
    ["SKW5882", "UA5882"],
    ["ASH4054", "UA4054"],
    ["UAL544", "UA544"],
    ["UA1234", "UA1234"],
    ["OO4680", "UA4680"],
    ["C54287", "UA4287"],
    ["UCA4259", "UA4259"],
    ["AWI3625", "UA3625"],
    ["ZW4412", "UA4412"],
    // ATC-suffixed callsigns can't map to a marketing number — must pass through
    // unchanged so callers can detect and skip them.
    ["SKW578A", "SKW578A"],
  ])("normalizeFlightNumber: %s → %s", (input, expected) => {
    expect(normalizeFlightNumber(input)).toBe(expected);
  });

  // The window is a calendar-date comparison on the UTC date string sent to
  // united.com: lookup date must be ≤ UTC-today + 1. Raw seconds don't matter.
  // now = 2023-11-14T22:13:20Z → dates 11-14 and 11-15 are verifiable.
  test.each<[string, { fn: string; days: number }[], string | undefined]>([
    [
      "skips ATC callsign, picks next",
      [
        { fn: "SKW578A", days: 0.5 },
        { fn: "UA1268", days: 1 },
      ],
      "UA1268",
    ],
    [
      "skips far-out flights, picks the in-window one",
      [
        { fn: "UA314", days: 4 },
        { fn: "OO4680", days: 0.9 },
      ],
      "OO4680",
    ],
    ["normalizes regional prefix in-window", [{ fn: "C54287", days: 1 }], "C54287"],
    [
      // 2026-05-23 prod regression: at 04:40Z the verifier asked united.com for
      // flights dated UTC-today+2 (1.5–2d away by seconds) and every one was
      // redirected to the search page. >50% error rate nightly, 00:00–08:00 UTC.
      "rejects calendar-day +2 even when <2d away by seconds",
      [{ fn: "UA930", days: 1.5 }],
      undefined,
    ],
    [
      // N76265 prod regression: UA2236 on calendar-day+3 was 2.2d away by UTC
      // seconds — passed the old seconds-based horizon but united.com still 404'd.
      "rejects 2.2d-out (calendar-day +3)",
      [{ fn: "UA2236", days: 2.2 }],
      undefined,
    ],
    [
      "nothing usable → undefined",
      [
        { fn: "SKW578A", days: 1 },
        { fn: "UA314", days: 3 },
      ],
      undefined,
    ],
  ])("pickVerifiableFlight: %s", (_, flights, expected) => {
    const now = 1_700_000_000;
    const picked = pickVerifiableFlight(
      flights.map((f) => ({ flight_number: f.fn, departure_time: now + f.days * 86400 })),
      now
    );
    expect(picked?.flight_number).toBe(expected);
  });

  test("pickVerifiableFlight: accepts UTC-today+1 even when nearly 2d away by seconds", () => {
    // now just after UTC midnight; flight departs 23:00Z the next day (1.96d away).
    const now = Date.UTC(2026, 4, 23, 0, 30, 0) / 1000;
    const dep = Date.UTC(2026, 4, 24, 23, 0, 0) / 1000;
    expect(
      pickVerifiableFlight([{ flight_number: "UA930", departure_time: dep }], now)
    ).toBeDefined();
  });

  test("unitedLookupDate: evening US departure uses the boarding-pass LOCAL date", () => {
    // DEN 18:06 local on 2026-06-04 = 00:06Z on the 5th. united.com keys the
    // instance by the local date — the UTC date queries tomorrow's airframe
    // (live A/B: UA1541 DEN served ship 4285 for D vs 4053 for D+1).
    const dep = Date.UTC(2026, 5, 5, 0, 6, 0) / 1000;
    expect(unitedLookupDate(dep, "DEN")).toBe("2026-06-04");
    expect(unitedLookupDate(dep, "KDEN")).toBe("2026-06-04"); // FR24 ICAO form
    expect(unitedLookupDate(dep)).toBe("2026-06-05"); // no origin → UTC fallback
    expect(unitedLookupDate(dep, "ZZZ")).toBe("2026-06-05"); // unmapped → UTC fallback
  });

  test("buildFlightNumberVariants: UA number → all carrier variants", () => {
    const v = buildFlightNumberVariants("UA5212");
    expect(v).toContain("UA5212");
    expect(v).toContain("SKW5212");
    expect(v).toContain("OO5212");
    expect(v).toContain("UAL5212");
    expect(v.length).toBeGreaterThan(5);
  });

  test("inferFleet: flight number ranges", () => {
    expect(inferFleet("UA100")).toBe("mainline");
    expect(inferFleet("UA2999")).toBe("mainline");
    expect(inferFleet("UA3000")).toBe("express");
    expect(inferFleet("UA5212")).toBe("express");
    expect(inferFleet("UA6379")).toBe("express");
    expect(inferFleet("UA6380")).toBe("mainline");
    expect(inferFleet("SKW4680")).toBe("express");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// /fleet page data aggregation
// ─────────────────────────────────────────────────────────────────────────────

describe("getFleetPageData", () => {
  test("shape: families, carriers, pulse, bodyClass, allTails", () => {
    const d = getFleetPageData(db, "UA");
    expect(d.totalFleet).toBeGreaterThan(0);
    expect(d.totalStarlink).toBeGreaterThanOrEqual(0);
    expect(d.totalStarlink).toBeLessThanOrEqual(d.totalFleet);

    expect(d.families.length).toBeGreaterThan(0);
    const famTailSum = d.families.reduce((n, f) => n + f.tails.length, 0);
    expect(famTailSum).toBe(d.totalFleet);
    expect(d.allTails.length).toBe(d.totalFleet);

    for (const c of d.carriers) {
      expect(["SkyWest", "Republic", "Mesa", "GoJet", "Unattributed"]).toContain(c.name);
      expect(c.confirmed).toBeLessThanOrEqual(c.total);
    }
    // Every express tail sits in exactly one carrier row.
    const express = d.allTails.filter((t) => t.fleet === "express").length;
    expect(d.carriers.reduce((n, c) => n + c.total, 0)).toBe(express);

    for (const body of ["regional", "narrowbody", "widebody"] as const) {
      const sum = Object.values(d.bodyClass[body]).reduce((a, b) => a + b, 0);
      expect(sum).toBeGreaterThanOrEqual(0);
      expect(Number.isNaN(sum)).toBe(false);
    }

    expect(d.pulse.peak).toBeGreaterThanOrEqual(d.pulse.trough);
    expect(d.pulse.sparkline.length).toBeLessThanOrEqual(200);
  });

  test("families sorted by Starlink penetration, unknown last, no 'other'", () => {
    const d = getFleetPageData(db, "UA");
    expect(d.families.some((f) => f.family === "other")).toBe(false);
    const last = d.families[d.families.length - 1];
    if (d.families.some((f) => f.family === "unknown")) {
      expect(last.family).toBe("unknown");
    }
    const typed = d.families.filter((f) => f.family !== "unknown");
    for (let i = 1; i < typed.length; i++) {
      const prev = typed[i - 1].starlink / typed[i - 1].total;
      const cur = typed[i].starlink / typed[i].total;
      expect(cur).toBeLessThanOrEqual(prev);
    }
  });

  test("all providers are valid WifiProvider (no 'other')", () => {
    const d = getFleetPageData(db, "UA");
    const valid = new Set(["starlink", "viasat", "panasonic", "thales", "none", "unknown"]);
    for (const t of d.allTails) {
      expect(valid.has(t.provider)).toBe(true);
    }
  });

  test("installPace: 10 filled weeks, homepage-consistent groups, sane projection fields", () => {
    const d = getFleetPageData(db, "UA");
    const p = d.installPace;
    expect(p).not.toBeNull();
    if (!p) return;
    expect(p.weeks.length).toBe(10);
    for (const w of p.weeks) {
      expect(w.weekStart).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(w.installs).toBeGreaterThanOrEqual(0);
    }
    for (let i = 1; i < p.weeks.length; i++) {
      expect(p.weeks[i].weekStart > p.weeks[i - 1].weekStart).toBe(true);
    }
    // Groups must agree with the homepage rings (getFleetStats), not united_fleet.
    const stats = getFleetStats(db, "UA");
    expect(p.express).toEqual({ starlink: stats.express.starlink, total: stats.express.total });
    expect(p.mainline).toEqual({ starlink: stats.mainline.starlink, total: stats.mainline.total });
    expect(p.remainingMainline).toBe(Math.max(0, p.mainline.total - p.mainline.starlink));
    expect(p.mainlinePaceWk).toBeGreaterThanOrEqual(0);
    if (p.projectedFinishMonth !== null) {
      expect(p.projectedFinishMonth).toMatch(/^(early|mid|late) \d{4}$/);
      // A pace that survives the >=0.5/wk gate can't project beyond ~3 years out.
      const year = Number(p.projectedFinishMonth.split(" ")[1]);
      expect(year).toBeLessThanOrEqual(new Date().getUTCFullYear() + 4);
    }
    // Bulk writers (seed / type-rule / flyertalk) must be excluded — their
    // shared DateFound would render as a fabricated install spike. Pin against
    // isBulkGid, the canonical JS mirror of INSTALL_FILTER.
    const recent = db
      .query(
        `SELECT sheet_gid FROM starlink_planes
         WHERE airline='UA' AND DateFound >= date('now', '-77 days')`
      )
      .all() as Array<{ sheet_gid: string | null }>;
    const nonBulk = recent.filter((r) => !isBulkGid(r.sheet_gid)).length;
    const totalInstalls = p.weeks.reduce((s, w) => s + w.installs, 0);
    expect(totalInstalls).toBeLessThanOrEqual(nonBulk);
  });

  test("installPace: hub scope gets null (no cross-airline projection)", () => {
    const d = getFleetPageData(db, undefined);
    expect(d.installPace).toBeNull();
  });
});

describe("getRouteStarlinkSchedule", () => {
  test("groups confirmed-Starlink legs by route with consistent counts", () => {
    // Anchor the window at the snapshot's oldest departure so the assertion
    // exercises real rows regardless of how stale the snapshot is.
    const oldest = db
      .query("SELECT MIN(departure_time) AS t FROM upcoming_flights WHERE airline='UA'")
      .get() as { t: number | null };
    const s = getRouteStarlinkSchedule(db, "UA", oldest.t ?? undefined);
    expect(typeof s.windowLabel).toBe("string");
    expect(Array.isArray(s.rows)).toBe(true);
    expect(s.rows.length).toBeLessThanOrEqual(60);
    // The headline total covers ALL routes, so it can never be less than the
    // sum of the displayed (LIMITed) rows.
    const displayedSum = s.rows.reduce((a, r) => a + r.departures, 0);
    expect(s.totalDepartures).toBeGreaterThanOrEqual(displayedSum);
    const windowEnd = (oldest.t ?? 0) + 48 * 3600;
    for (const r of s.rows) {
      expect(r.origin).toMatch(/^[A-Z0-9]{3,4}$/);
      expect(r.destination).toMatch(/^[A-Z0-9]{3,4}$/);
      expect(r.departures).toBeGreaterThan(0);
      expect(r.flight_numbers).toBeGreaterThan(0);
      expect(r.flight_numbers).toBeLessThanOrEqual(r.departures);
      expect(r.next_departure).toBeGreaterThanOrEqual(oldest.t ?? 0);
      // 48h window must actually be enforced in SQL.
      expect(r.next_departure).toBeLessThan(windowEnd);
    }
    for (let i = 1; i < s.rows.length; i++) {
      expect(s.rows[i].departures).toBeLessThanOrEqual(s.rows[i - 1].departures);
    }
  });

  test("/routes renders on tenant sites and 404s where the feature is off", async () => {
    const app = createApp(db);
    const ua = await app.dispatch(
      new Request("http://x/routes", { headers: { Host: "unitedstarlinktracker.com" } })
    );
    expect(ua.status).toBe(200);
    expect(await ua.text()).toContain("Starlink");

    const hub = await app.dispatch(
      new Request("http://x/routes", { headers: { Host: "airlinestarlinktracker.com" } })
    );
    expect(hub.status).toBe(404);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// /api/fleet-summary — per-family installed/total breakdown
// ─────────────────────────────────────────────────────────────────────────────

describe("/api/fleet-summary families", () => {
  test("each airline entry carries a per-family installed/total breakdown", async () => {
    const app = createApp(db);
    const res = await app.dispatch(
      new Request("http://x/api/fleet-summary", {
        headers: { Host: "unitedstarlinktracker.com" },
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      airlines: {
        code: string;
        installed: number;
        total: number;
        families: {
          family: string;
          body: string;
          installed: number;
          total: number;
          percentage: number;
        }[];
      }[];
    };
    const ua = body.airlines.find((a) => a.code === "UA");
    expect(ua).toBeDefined();
    if (!ua) return;

    expect(ua.families.length).toBeGreaterThan(1);
    for (const f of ua.families) {
      expect(f.family.length).toBeGreaterThan(0);
      expect(f.installed).toBeGreaterThanOrEqual(0);
      expect(f.installed).toBeLessThanOrEqual(f.total);
      expect(f.percentage).toBeGreaterThanOrEqual(0);
      expect(f.percentage).toBeLessThanOrEqual(100);
    }
    expect(ua.families.some((f) => f.installed > 0)).toBe(true);
    const famTotal = ua.families.reduce((s, f) => s + f.total, 0);
    expect(famTotal).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// /api/routes — machine-readable form of the /routes schedule
// ─────────────────────────────────────────────────────────────────────────────

describe("/api/routes", () => {
  test("returns the ranked Starlink route schedule", async () => {
    const app = createApp(db);
    const res = await app.dispatch(
      new Request("http://x/api/routes", { headers: { Host: "unitedstarlinktracker.com" } })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      rows: {
        origin: string;
        destination: string;
        departures: number;
        flight_numbers: number;
        next_departure: number;
      }[];
      totalDepartures: number;
      windowLabel: string;
    };
    expect(typeof body.totalDepartures).toBe("number");
    expect(typeof body.windowLabel).toBe("string");
    expect(Array.isArray(body.rows)).toBe(true);
    expect(body.rows.length).toBeLessThanOrEqual(60);
    for (const r of body.rows) {
      expect(r.origin).toMatch(/^[A-Z0-9]{3,4}$/);
      expect(r.destination).toMatch(/^[A-Z0-9]{3,4}$/);
      expect(r.departures).toBeGreaterThan(0);
      expect(r.flight_numbers).toBeGreaterThan(0);
      expect(typeof r.next_departure).toBe("number");
    }
    for (let i = 1; i < body.rows.length; i++) {
      expect(body.rows[i].departures).toBeLessThanOrEqual(body.rows[i - 1].departures);
    }
  });

  test("404s where the routes feature is off", async () => {
    const app = createApp(db);
    const res = await app.dispatch(
      new Request("http://x/api/routes", { headers: { Host: "airlinestarlinktracker.com" } })
    );
    expect(res.status).toBe(404);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SEO meta — title/description/JSON-LD must resolve {{count}} placeholders
// ─────────────────────────────────────────────────────────────────────────────

describe("SEO meta", () => {
  let app: ReturnType<typeof createApp>;
  const UA_HOST = "unitedstarlinktracker.com";

  beforeAll(() => {
    app = createApp(db);
  });

  async function getHtml(path: string): Promise<string> {
    const res = await app.dispatch(new Request(`http://x${path}`, { headers: { Host: UA_HOST } }));
    expect(res.status).toBe(200);
    return res.text();
  }

  test("homepage <title> embeds the live count and has no unresolved {{vars}}", async () => {
    const html = await getHtml("/");
    const title = html.match(/<title>([^<]+)<\/title>/)?.[1] ?? "";
    // What the page does, with the live count: "… Any Flight, Any Date · 803 Planes".
    expect(title).toMatch(/^United Starlink Tracker: Any Flight, Any Date · [\d,]+ Planes$/);
    expect(title.length).toBeLessThanOrEqual(60);
    expect(title).not.toContain("{{");
    expect(html).not.toContain("{{starlinkCount}}");
    expect(html).not.toContain("{{totalAircraftCount}}");
  });

  test("homepage description keeps the live count and says any date, unclamped", async () => {
    const html = await getHtml("/");
    const description = html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "";
    expect(description).toMatch(
      /^Yes: [\d,]+ of [\d,]+ United planes \(\d+%\) have Starlink Wi-Fi/
    );
    expect(description).toContain("any flight on any date");
    expect(description).not.toContain("…");
    expect(description.length).toBeLessThanOrEqual(158);
  });

  test("homepage emits FAQPage JSON-LD with no unresolved {{vars}}", async () => {
    const html = await getHtml("/");
    const ld = html.match(
      /<script type="application\/ld\+json">([^<]*"@type":"FAQPage"[^<]*)<\/script>/
    )?.[1];
    expect(ld).toBeDefined();
    expect(ld).not.toContain("{{");
    const parsed = JSON.parse(ld as string);
    expect(parsed["@type"]).toBe("FAQPage");
    expect(parsed.mainEntity.length).toBeGreaterThan(3);
  });

  test("/check-flight title leads with the question, not the brand", async () => {
    const html = await getHtml("/check-flight");
    const title = html.match(/<title>([^<]+)<\/title>/)?.[1] ?? "";
    // Question-intent lead — avoid soaking "united starlink tracker" brand SERPs.
    expect(title.startsWith("Does My United Flight Have Starlink")).toBe(true);
    expect(title).not.toContain("Starlink Tracker");
    expect(title).not.toContain("{{");
  });

  test("/llms.txt resolves count placeholders", async () => {
    const res = await app.dispatch(
      new Request("http://x/llms.txt", { headers: { Host: UA_HOST } })
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("{{");
  });
});

// qatarTypeToStarlink's table test lives in tests/fail-closed.test.ts.

describe("equipped-count surfaces agree on negative-status tails", () => {
  // Synthesizes the divergent state (sp.verified_wifi=NULL + uf.starlink_status=
  // 'negative') instead of relying on the snapshot happening to contain one, so
  // the equippedFilter() invariant is exercised on every run.
  const NEG = "N99NEG";
  let wdb: Database;

  beforeAll(() => {
    const tmp = `/tmp/ua-equipped-${process.pid}-${Date.now()}.sqlite`;
    copyFileSync(TEST_DB, tmp);
    wdb = new Database(tmp);
    wdb
      .query(
        `INSERT INTO starlink_planes (TailNumber, aircraft, WiFi, OperatedBy, fleet, airline, DateFound)
         VALUES (?, 'B737', 'Starlink', 'Test', 'mainline', 'UA', date('now'))`
      )
      .run(NEG);
    wdb
      .query(
        `INSERT INTO united_fleet
           (tail_number, aircraft_type, airline, fleet, starlink_status, verified_wifi,
            first_seen_source, first_seen_at, last_seen_at)
         VALUES (?, 'B737', 'UA', 'mainline', 'negative', 'Thales', 'test', 0, 0)`
      )
      .run(NEG);
  });

  test("getStarlinkPlanes excludes it", () => {
    expect(getStarlinkPlanes(wdb, "UA").some((p) => p.TailNumber === NEG)).toBe(false);
  });

  test("getFleetStats matches getStarlinkPlanes (hero-ring invariant)", () => {
    const fs = getFleetStats(wdb, "UA");
    expect(fs.express.starlink + fs.mainline.starlink).toBe(getStarlinkPlanes(wdb, "UA").length);
  });

  test("getHubStats starlink count matches", () => {
    const hub = getHubStats(wdb, ["UA"])[0];
    expect(hub.starlink).toBe(getStarlinkPlanes(wdb, "UA").length);
  });

  test("getRecentInstalls excludes it", () => {
    expect(getRecentInstalls(wdb, "UA", 500).some((r) => r.TailNumber === NEG)).toBe(false);
  });
});

describe("bulk-import rows are not 'recent installs'", () => {
  // Seed batches, type-rule settles, and FlyerTalk backfills stamp one run
  // date across many tails — DateFound there is a discovery date, not an
  // install date. INSTALL_FILTER keeps them off both install surfaces.
  const BULK: Array<[string, string]> = [
    ["N81SEED", "as_seed"],
    ["N82TYPE", "type_deterministic"],
    ["N83FLYR", "flyertalk_qr"],
  ];
  const ORGANIC = "N84DISC";
  let wdb: Database;
  let installs30dBefore: number;

  beforeAll(() => {
    const tmp = `/tmp/ua-installs-${process.pid}-${Date.now()}.sqlite`;
    copyFileSync(TEST_DB, tmp);
    wdb = new Database(tmp);
    installs30dBefore = getHubStats(wdb, ["UA"])[0].installs30d;

    const ins = wdb.query(
      `INSERT INTO starlink_planes (TailNumber, aircraft, WiFi, OperatedBy, fleet, airline, sheet_gid, DateFound)
       VALUES (?, 'B737', 'Starlink', 'Test', 'mainline', 'UA', ?, date('now'))`
    );
    for (const [tail, gid] of BULK) ins.run(tail, gid);
    ins.run(ORGANIC, "discovery");
  });

  test("getRecentInstalls excludes bulk gids, keeps the discovery row", () => {
    const tails = getRecentInstalls(wdb, "UA", 500).map((r) => r.TailNumber);
    for (const [tail, gid] of BULK) {
      expect(tails.includes(tail), `${gid} row surfaced as a recent install`).toBe(false);
    }
    expect(tails).toContain(ORGANIC);
  });

  test("getHubStats installs30d counts only the discovery row", () => {
    expect(getHubStats(wdb, ["UA"])[0].installs30d).toBe(installs30dBefore + 1);
  });
});
