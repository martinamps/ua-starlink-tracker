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
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SITES, type SiteConfig } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { OPENAPI_PATH, OPENAPI_PATHS, openApiOperations } from "../src/api/openapi";
import { qatarEquipmentToWifi } from "../src/api/qatar-status";
import { addDaysISO } from "../src/api/qatar-verdict";
import {
  addDiscoveredStarlinkPlane,
  upsertQatarEquipmentHistory,
  upsertQatarSchedule,
} from "../src/database/database";
import { createApp } from "../src/server/app";
import { PASSENGER_PROBE_PATH } from "../src/server/passenger-detect";
import { airportLocalDate } from "../src/utils/airport-tz";
import { makeSyntheticDb, req, snapshotInMemory, utc } from "./helpers";

type Json = Record<string, unknown>;

/** API paths kept out of the description: feeds for our own checks and the
 * page's probe, not meant for outside callers. */
const LEFT_OUT = ["/api/mismatches", "/api/fleet-discovery", PASSENGER_PROBE_PATH];

/** A newly found plane with no aircraft type, as discovery stores one. */
const UNTYPED_TAIL = "N9OAPI";

let db: Database;
/** One app per site, so each has a rate limiter of its own: a shared one ran
 * out partway and answered 429 to whole sites' samples, which fit the 429
 * entry and checked nothing. */
const apps = new Map<string, ReturnType<typeof createApp>>();
const docs = new Map<string, Json>();
const appFor = (site: SiteConfig) => apps.get(site.key) as ReturnType<typeof createApp>;

beforeAll(async () => {
  // No live aircraft lookups: a stubbed source answers "nothing found".
  setAssignmentFetcher(async () => []);
  db = snapshotInMemory();
  addDiscoveredStarlinkPlane(db, UNTYPED_TAIL, null, "Starlink", null, "mainline", {
    airline: "UA",
    evidence: "observed",
  });
  for (const site of Object.values(SITES)) {
    const app = createApp(db);
    apps.set(site.key, app);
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

/** A query and the status it must answer: a 429, or a 400 where an answer is
 * due, fails rather than fitting its own entry. */
type Sample = [query: string, status: number];

function samples(site: SiteConfig, path: string): Sample[] {
  const code = flightCode(site);
  const held = heldFlight(code);
  const flights: Sample[] = [
    [`flight_number=${code}100&date=${tomorrow()}`, 200],
    ...(held ? [[`flight_number=${held.fn}&date=${held.date}`, 200] as Sample] : []),
    ...(held
      ? [
          [
            `flight_number=${held.fn}&date=${held.date}&origin=${held.origin}&destination=ZZZ`,
            200,
          ] as Sample,
        ]
      : []),
    [`flight_number=${code}100&date=${tomorrow()}&origin=ZZZ&destination=ORD`, 200],
    [`flight_number=${code}100`, 400],
    [`flight_number=${code}100&date=nope`, 400],
  ];
  const heldPair = held ? `origin=${held.origin}&destination=${held.destination}` : null;
  const pairs: Sample[] = [
    ["origin=SFO&destination=EWR", 200],
    ...(heldPair
      ? [[heldPair, 200] as Sample, [`${heldPair}&history=1&date=${tomorrow()}`, 200] as Sample]
      : []),
    ["origin=SFO&destination=SFO", 400],
    ["origin=SFO", 400],
  ];
  switch (path) {
    case "/api/check-flight":
      return flights;
    case "/api/check-any-flight":
      return [...flights, [`flight_number=DL100&date=${tomorrow()}`, 200]];
    case "/api/predict-flight":
      return [
        [`flight_number=${code}100`, 200],
        ...(held ? [[`flight_number=${held.fn}`, 200] as Sample] : []),
        ["", 400],
      ];
    case "/api/plan-route":
      return [
        ...pairs,
        ["origin=SFO&destination=EWR&max_stops=0", 200],
        ["origin=NYC&destination=EWR", 200],
      ];
    case "/api/route-flights":
    case "/api/compare-route":
      return pairs;
    default:
      return [["", 200]];
  }
}

async function ask(site: SiteConfig, path: string, query: string, app = appFor(site)) {
  const res = await app.dispatch(req(`${path}${query ? `?${query}` : ""}`, site.canonicalHost));
  return { status: res.status, headers: res.headers, body: (await res.json()) as unknown };
}

// ─────────────────────────────────────────────────────────────────────────────

describe("the document itself", () => {
  test.each(Object.values(SITES))("$key serves an OpenAPI 3.1 document", async (site) => {
    const res = await appFor(site).dispatch(req(OPENAPI_PATH, site.canonicalHost));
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
    const res = await appFor(SITES.united).dispatch(
      req(OPENAPI_PATH, SITES.united.canonicalHost, { method: "POST" })
    );
    expect(res.status).toBe(405);
  });

  test("rides the /static family: no route tag of its own", () => {
    expect(OPENAPI_PATH.startsWith("/static/")).toBe(true);
    expect(appFor(SITES.united).routeTags.some((t) => t.includes("openapi"))).toBe(false);
  });
});

describe("the paths match the routes", () => {
  test("every API route is described on some host, or deliberately left out", () => {
    const apiRoutes = Object.keys(appFor(SITES.united).routes).filter((p) => p.startsWith("/api/"));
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
        const first = await ask(site, path, samples(site, path)[0][0]);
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
      for (const [query, want] of samples(site, path)) {
        const { status, headers, body } = await ask(site, path, query);
        expect(headers.get("access-control-allow-origin")).toBe("*");
        if (status !== want) problems.push(`${path}?${query}: ${status}, expected ${want}`);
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

describe("answers the snapshot doesn't reach", () => {
  test("a newly found plane with no aircraft type fits /api/data", async () => {
    const { status, body } = await ask(SITES.united, "/api/data", "");
    expect(status).toBe(200);
    const plane = (body as { starlinkPlanes: Json[] }).starlinkPlanes.find(
      (p) => p.TailNumber === UNTYPED_TAIL
    );
    expect(plane?.Aircraft).toBeNull();
    expect(mismatches(docs.get("united") as Json, "/api/data", status, body)).toEqual([]);
  });

  // Qatar Airways, on a fixed clock: a fitted type on a number Qatar often
  // swaps, a type outside the programme, and a Virgin Australia number Qatar flies.
  describe("Qatar Airways and the numbers it flies", () => {
    const NOW = utc("2026-09-19T08:00:00Z");
    const TODAY = "2026-09-19";
    const at = (offset: number) => addDaysISO(TODAY, offset);
    let qr: Database;
    const qrApps = new Map<string, ReturnType<typeof createApp>>();

    function historyLeg(fn: string, date: string, eq: string, seenAt: number): void {
      const dep = utc(`${date}T06:40:00Z`);
      upsertQatarEquipmentHistory(
        qr,
        {
          flight_number: fn,
          departure_airport: "DOH",
          service_date: airportLocalDate("DOH", dep) ?? date,
          arrival_airport: "LHR",
          departure_time: dep,
          arrival_time: dep + 7 * 3600,
          equipment_code: eq,
          flight_status: dep < NOW ? "ARRIVED" : "SCHEDULED",
          fetch_origin: "DOH",
          fetch_destination: "LHR",
          fetch_date: date,
        },
        seenAt
      );
    }

    function scheduled(fn: string, date: string, eq: string): void {
      const dep = utc(`${date}T06:40:00Z`);
      upsertQatarSchedule(qr, {
        flight_number: fn,
        scheduled_date: date,
        departure_airport: "DOH",
        arrival_airport: "LHR",
        departure_time: dep,
        arrival_time: dep + 7 * 3600,
        equipment_code: eq,
        wifi_verdict: qatarEquipmentToWifi(eq),
        flight_status: "SCHEDULED",
        last_updated: NOW,
      });
    }

    beforeAll(() => {
      setSystemTime(new Date(NOW * 1000));
      qr = makeSyntheticDb();
      // QR7: published as a 777-300ER five days out every day; every fifth day flew an A380.
      for (let i = 0; i < 20; i++) {
        const d = at(-20 + i);
        const dep = utc(`${d}T06:40:00Z`);
        historyLeg("QR7", d, "77W", dep - 5 * 86400);
        if (i % 5 === 0) historyLeg("QR7", d, "388", dep - 86400);
      }
      scheduled("QR7", at(3), "77W");
      scheduled("QR3", at(1), "388");
      for (const site of [SITES.qatar, SITES.airline]) qrApps.set(site.key, createApp(qr));
    });

    afterAll(() => {
      setSystemTime();
    });

    async function qrAsk(site: SiteConfig, path: string, query: string) {
      return ask(site, path, query, qrApps.get(site.key));
    }

    test("Qatar's site: a swap-prone number two or more days out", async () => {
      const { status, body } = await qrAsk(
        SITES.qatar,
        "/api/check-flight",
        `flight_number=QR7&date=${at(3)}`
      );
      expect(status).toBe(200);
      const b = body as { basis?: string; flights: Json[] };
      // The case itself: odds from history, with the scheduled leg in the hub's shape.
      expect(b.basis).toBe("schedule");
      expect(b.flights).toHaveLength(1);
      expect(b.flights[0].tail_number).toBeNull();
      expect(mismatches(docs.get("qatar") as Json, "/api/check-flight", status, body)).toEqual([]);
    });

    test("the hub: the same number, a type outside the programme, and Virgin Australia", async () => {
      const doc = docs.get("airline") as Json;
      const path = "/api/check-any-flight";
      const swap = await qrAsk(SITES.airline, path, `flight_number=QR7&date=${at(3)}`);
      const no = await qrAsk(SITES.airline, path, `flight_number=QR3&date=${at(1)}`);
      const va = await qrAsk(SITES.airline, path, `flight_number=VA1&date=${at(3)}`);
      expect((swap.body as Json).basis).toBe("schedule");
      expect((no.body as Json).hasStarlink).toBe(false);
      expect((no.body as Json).confidence).toBe("type");
      expect((va.body as Json).basis).toBe("airline_statement");
      for (const r of [swap, no, va]) {
        expect(r.status).toBe(200);
        expect(mismatches(doc, path, r.status, r.body)).toEqual([]);
      }
    });
  });
});

describe("where it is linked", () => {
  test.each(Object.values(SITES))("$key's llms.txt links its own document", async (site) => {
    const res = await appFor(site).dispatch(req("/llms.txt", site.canonicalHost));
    expect(await res.text()).toContain(`https://${site.canonicalHost}${OPENAPI_PATH}`);
  });

  test.each(Object.values(SITES).filter((s) => s.features.mcpPage))(
    "$key's /mcp page links it",
    async (site) => {
      const res = await appFor(site).dispatch(
        req("/mcp", site.canonicalHost, { headers: { Accept: "text/html" } })
      );
      expect(await res.text()).toContain(`href="${OPENAPI_PATH}"`);
    }
  );

  test.each(Object.values(SITES).filter((s) => s.features.methodologyPage))(
    "$key's /methodology page links it",
    async (site) => {
      const res = await appFor(site).dispatch(req("/methodology", site.canonicalHost));
      expect(await res.text()).toContain(`href="${OPENAPI_PATH}"`);
    }
  );
});
