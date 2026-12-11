/**
 * The OpenAPI description (src/api/openapi.ts) against the code it describes.
 * Each host's document lists exactly the API paths that host answers; every
 * described operation answers its samples with a status the document lists
 * and a body that fits the schema for it; every pinned contract answer in
 * tests/golden/api-contracts.json fits too. A key renamed, dropped or retyped
 * in a handler, or a path that starts or stops answering on a host, fails
 * here before the document can drift from the code.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SITES, type SiteConfig } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { OPENAPI_PATH, OPENAPI_PATHS, openApiOperations } from "../src/api/openapi";
import { createApp } from "../src/server/app";
import { PASSENGER_PROBE_PATH } from "../src/server/passenger-detect";
import { req, snapshotInMemory } from "./helpers";

type Json = Record<string, unknown>;

/** API paths kept out of the description: feeds for our own checks and the
 * page's probe, not meant for outside callers. */
const LEFT_OUT = ["/api/mismatches", "/api/fleet-discovery", PASSENGER_PROBE_PATH];

let db: Database;
let app: ReturnType<typeof createApp>;
const docs = new Map<string, Json>();

beforeAll(async () => {
  // No live aircraft lookups: a stubbed source answers "nothing found".
  setAssignmentFetcher(async () => []);
  db = snapshotInMemory();
  app = createApp(db);
  for (const site of Object.values(SITES)) {
    const res = await app.dispatch(req(OPENAPI_PATH, site.canonicalHost));
    docs.set(site.key, (await res.json()) as Json);
  }
});

afterAll(() => {
  setAssignmentFetcher(null);
});

// ─────────────────────────────────────────────────────────────────────────────
// A JSON Schema check for the subset the document uses: $ref, anyOf, type
// (one or several), enum, required, properties, items, additionalProperties.
// ─────────────────────────────────────────────────────────────────────────────

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function fitsType(v: unknown, t: string): boolean {
  if (t === "integer") return typeof v === "number" && Number.isInteger(v);
  if (t === "number") return typeof v === "number" && Number.isFinite(v);
  return typeOf(v) === t;
}

function resolve(doc: Json, schema: Json): Json {
  const r = schema.$ref;
  if (typeof r !== "string") return schema;
  const name = r.replace("#/components/schemas/", "");
  const found = ((doc.components as Json).schemas as Json)[name];
  if (!found) throw new Error(`unresolved $ref ${r}`);
  return resolve(doc, found as Json);
}

function check(doc: Json, raw: Json, value: unknown, at: string): string[] {
  const schema = resolve(doc, raw);
  if (Array.isArray(schema.anyOf)) {
    const tries = (schema.anyOf as Json[]).map((s) => check(doc, s, value, at));
    return tries.some((t) => t.length === 0) ? [] : tries.flat();
  }
  const types = schema.type === undefined ? [] : [schema.type].flat().map(String);
  if (types.length && !types.some((t) => fitsType(value, t))) {
    return [`${at}: ${typeOf(value)} where the document says ${types.join("|")}`];
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return [`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`];
  }
  const out: string[] = [];
  if (Array.isArray(value) && schema.items) {
    value.forEach((v, i) => out.push(...check(doc, schema.items as Json, v, `${at}[${i}]`)));
  }
  if (typeOf(value) === "object") {
    const o = value as Json;
    for (const key of (schema.required as string[] | undefined) ?? []) {
      if (!(key in o)) out.push(`${at}: missing required key ${key}`);
    }
    const props = (schema.properties as Record<string, Json> | undefined) ?? {};
    for (const [key, v] of Object.entries(o)) {
      if (props[key]) out.push(...check(doc, props[key], v, `${at}.${key}`));
      else if (typeOf(schema.additionalProperties) === "object") {
        out.push(...check(doc, schema.additionalProperties as Json, v, `${at}.${key}`));
      }
    }
  }
  return out;
}

/** The schema the document gives a status of a GET on a path. */
function responseSchema(doc: Json, path: string, status: number): Json | null {
  const op = ((doc.paths as Json)[path] as Json | undefined)?.get as Json | undefined;
  const res = (op?.responses as Json | undefined)?.[String(status)] as Json | undefined;
  if (!res) return null;
  return ((res.content as Json)["application/json"] as Json).schema as Json;
}

/** Problems with a body against the document, or the status it isn't given. */
function mismatches(doc: Json, path: string, status: number, body: unknown): string[] {
  const schema = responseSchema(doc, path, status);
  if (!schema) return [`${path}: status ${status} is not in the document`];
  return check(doc, schema, body, path);
}

// ─────────────────────────────────────────────────────────────────────────────
// Samples: one query per kind of answer worth reaching, from the snapshot.
// ─────────────────────────────────────────────────────────────────────────────

const day = (unix: number) => new Date(unix * 1000).toISOString().slice(0, 10);
const tomorrow = () => day(Date.now() / 1000 + 86400);

function flightCode(site: SiteConfig): string {
  return site.scope === "ALL" ? "UA" : site.scope;
}

/** A flight the snapshot holds an assignment for, so the scheduled answer and
 * a pair with flights on it are reached. */
function heldFlight(
  airline: string
): { fn: string; date: string; origin: string; destination: string } | null {
  const row = db
    .query(
      `SELECT flight_number, departure_time, departure_airport, arrival_airport
         FROM upcoming_flights
        WHERE airline = ?1 AND flight_number GLOB ?1 || '[0-9]*'
        ORDER BY departure_time LIMIT 1`
    )
    .get(airline) as {
    flight_number: string;
    departure_time: number;
    departure_airport: string;
    arrival_airport: string;
  } | null;
  return row
    ? {
        fn: row.flight_number,
        date: day(row.departure_time),
        origin: row.departure_airport,
        destination: row.arrival_airport,
      }
    : null;
}

function samples(site: SiteConfig, path: string): string[] {
  const code = flightCode(site);
  const held = heldFlight(code);
  const flights = [
    `flight_number=${code}100&date=${tomorrow()}`,
    ...(held ? [`flight_number=${held.fn}&date=${held.date}`] : []),
    ...(held
      ? [`flight_number=${held.fn}&date=${held.date}&origin=${held.origin}&destination=ZZZ`]
      : []),
    `flight_number=${code}100&date=${tomorrow()}&origin=ZZZ&destination=ORD`,
    `flight_number=${code}100`,
    `flight_number=${code}100&date=nope`,
  ];
  const heldPair = held ? `origin=${held.origin}&destination=${held.destination}` : null;
  const pairs = [
    "origin=SFO&destination=EWR",
    ...(heldPair ? [heldPair, `${heldPair}&history=1&date=${tomorrow()}`] : []),
    "origin=SFO&destination=SFO",
    "origin=SFO",
  ];
  switch (path) {
    case "/api/check-flight":
      return flights;
    case "/api/check-any-flight":
      return [...flights, `flight_number=DL100&date=${tomorrow()}`];
    case "/api/predict-flight":
      return [`flight_number=${code}100`, ...(held ? [`flight_number=${held.fn}`] : []), ""];
    case "/api/plan-route":
      return [...pairs, "origin=SFO&destination=EWR&max_stops=0", "origin=NYC&destination=EWR"];
    case "/api/route-flights":
    case "/api/compare-route":
      return pairs;
    default:
      return [""];
  }
}

async function ask(site: SiteConfig, path: string, query: string) {
  const res = await app.dispatch(req(`${path}${query ? `?${query}` : ""}`, site.canonicalHost));
  return { status: res.status, headers: res.headers, body: (await res.json()) as unknown };
}

// ─────────────────────────────────────────────────────────────────────────────

describe("the document itself", () => {
  test.each(Object.values(SITES))("$key serves an OpenAPI 3.1 document", async (site) => {
    const res = await app.dispatch(req(OPENAPI_PATH, site.canonicalHost));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const doc = docs.get(site.key) as Json;
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.servers).toEqual([{ url: `https://${site.canonicalHost}` }]);
    const ids = Object.values(doc.paths as Json).map((p) => ((p as Json).get as Json).operationId);
    expect(new Set(ids).size).toBe(ids.length);
    // Every $ref names a schema the document carries.
    const refs = JSON.stringify(doc).match(/#\/components\/schemas\/\w+/g) ?? [];
    for (const r of refs) expect(() => resolve(doc, { $ref: r })).not.toThrow();
  });

  test("only GET and HEAD", async () => {
    const res = await app.dispatch(
      req(OPENAPI_PATH, SITES.united.canonicalHost, { method: "POST" })
    );
    expect(res.status).toBe(405);
  });

  test("rides the /static family: no route tag of its own", () => {
    expect(OPENAPI_PATH.startsWith("/static/")).toBe(true);
    expect(app.routeTags.some((t) => t.includes("openapi"))).toBe(false);
  });
});

describe("the paths match the routes", () => {
  test("every API route is described on some host, or deliberately left out", () => {
    const apiRoutes = Object.keys(app.routes).filter((p) => p.startsWith("/api/"));
    for (const p of apiRoutes) {
      expect(OPENAPI_PATHS.includes(p) || LEFT_OUT.includes(p), `${p} is neither`).toBe(true);
    }
    for (const p of OPENAPI_PATHS) expect(apiRoutes).toContain(p);
  });

  test.each(Object.values(SITES))(
    "$key describes exactly the API paths it answers",
    async (site) => {
      const doc = docs.get(site.key) as Json;
      const described = openApiOperations(site).map((o) => o.path);
      expect(Object.keys(doc.paths as Json)).toEqual(described);
      for (const path of OPENAPI_PATHS) {
        const first = await ask(site, path, samples(site, path)[0]);
        if (described.includes(path)) {
          expect(first.status, `${site.key} ${path}`).toBe(200);
        } else {
          expect(first.status, `${site.key} ${path} answers but is not described`).toBe(404);
        }
      }
    }
  );
});

describe("answers fit the document", () => {
  test.each(Object.values(SITES))("$key: every sample answer fits", async (site) => {
    const doc = docs.get(site.key) as Json;
    const problems: string[] = [];
    for (const { path } of openApiOperations(site)) {
      for (const query of samples(site, path)) {
        const { status, headers, body } = await ask(site, path, query);
        expect(headers.get("access-control-allow-origin")).toBe("*");
        problems.push(...mismatches(doc, path, status, body).map((p) => `${p} (?${query})`));
      }
    }
    expect(problems).toEqual([]);
  });

  test("the check catches a renamed, dropped or retyped key", () => {
    const doc = docs.get(SITES.united.key) as Json;
    const flight = {
      tail_number: "N1",
      aircraft_type: null,
      flight_number: "UA1",
      ua_flight_number: "UA1",
      departure_airport: "SFO",
      arrival_airport: "EWR",
      departure_time: 1,
      arrival_time: 2,
      departure_time_formatted: "x",
      arrival_time_formatted: "x",
      operated_by: null,
      fleet_type: null,
    };
    const ok = { hasStarlink: true, confidence: "verified", flights: [flight] };
    expect(mismatches(doc, "/api/check-flight", 200, ok)).toEqual([]);
    const { hasStarlink: _, ...renamed } = { ...ok, has_starlink: true };
    expect(mismatches(doc, "/api/check-flight", 200, renamed)).not.toEqual([]);
    const retyped = { ...ok, flights: [{ ...flight, departure_time: "1" }] };
    expect(mismatches(doc, "/api/check-flight", 200, retyped)).not.toEqual([]);
    expect(mismatches(doc, "/api/check-flight", 200, { ...ok, hasStarlink: "yes" })).not.toEqual(
      []
    );
    expect(mismatches(doc, "/api/check-flight", 500, ok)).not.toEqual([]);
  });

  test("every pinned contract answer fits its host's document", () => {
    const golden = JSON.parse(readFileSync("tests/golden/api-contracts.json", "utf8")) as Record<
      string,
      { status: number; json?: unknown }
    >;
    const problems: string[] = [];
    let checked = 0;
    for (const [key, entry] of Object.entries(golden)) {
      const m = key.match(/^(\S+) (\/api\/[a-z-]+) /);
      if (!m || entry.json === undefined) continue;
      const site = Object.values(SITES).find((s) => s.hosts.includes(m[1]));
      if (!site) throw new Error(`no site for ${m[1]}`);
      const doc = docs.get(site.key) as Json;
      if (!(m[2] in (doc.paths as Json))) {
        // A path the host doesn't answer: the pinned 404 is all there is.
        expect(entry.status, key).toBe(404);
        continue;
      }
      problems.push(...mismatches(doc, m[2], entry.status, entry.json).map((p) => `${key}: ${p}`));
      checked++;
    }
    expect(problems).toEqual([]);
    expect(checked).toBeGreaterThan(50);
  });
});

describe("where it is linked", () => {
  test.each(Object.values(SITES))("$key's llms.txt links its own document", async (site) => {
    const res = await app.dispatch(req("/llms.txt", site.canonicalHost));
    expect(await res.text()).toContain(`https://${site.canonicalHost}${OPENAPI_PATH}`);
  });

  test.each(Object.values(SITES).filter((s) => s.features.mcpPage))(
    "$key's /mcp page links it",
    async (site) => {
      const res = await app.dispatch(
        req("/mcp", site.canonicalHost, { headers: { Accept: "text/html" } })
      );
      expect(await res.text()).toContain(`href="${OPENAPI_PATH}"`);
    }
  );

  test.each(Object.values(SITES).filter((s) => s.features.methodologyPage))(
    "$key's /methodology page links it",
    async (site) => {
      const res = await app.dispatch(req("/methodology", site.canonicalHost));
      expect(await res.text()).toContain(`href="${OPENAPI_PATH}"`);
    }
  );
});
