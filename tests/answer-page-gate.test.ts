/**
 * An answer names a route page only where that page indexes: the same rule
 * the page itself reads, so the two can't drift. A pair with history but
 * nothing this week (DEN-BOI, last seen 120 days ago) and a pair with an end
 * only the register places (Alaska's JNU-CDV) both serve 200 with a noindex
 * board; neither is any answer's page. SFO-ORD, flown this week between two
 * hand-placed airports, is the control.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { hubRouteAnswerPage, routeAnswerPage } from "../src/api/answer-page";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, mcpTool, req } from "./helpers";

const HUB = SITES.airline.canonicalHost;
const UA = SITES.united.canonicalHost;
const AS_HOST = SITES.alaska.canonicalHost;

const now = unixNow();
const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
const at = (offsetDays: number, hourZ = 14) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;

let db: Database;
let app: ReturnType<typeof createApp>;
let getReader: (code: string) => ReturnType<ReturnType<typeof createReaderFactory>>;

function log(airline: string, fn: string, tail: string, dep: number, o: string, d: string) {
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  ).run(airline, fn, departureLocalDate(o, dep), o, d, tail, dep, dep + 3 * 3600, now, now);
}

function route(fn: string, o: string, d: string, lastSeen: number) {
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 15000, ?, ?, 5)`
  ).run(fn, o, d, lastSeen - 9 * DAY_SEC, lastSeen);
}

const html = async (path: string, host: string) => {
  const res = await app.dispatch(
    req(path, host, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
  );
  expect(res.status).toBe(200);
  return res.text();
};
const indexes = async (path: string, host: string) => !(await html(path, host)).includes("noindex");

async function json(path: string, host: string): Promise<Record<string, unknown>> {
  const res = await app.dispatch(req(path, host));
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

beforeAll(() => {
  db = makeFreshDb();
  addPlane(db, "N111UA", "Starlink", { aircraft: "Airbus A321-271NX" });
  addFleet(db, "N111UA", "confirmed", { aircraftType: "Airbus A321-271NX" });
  addPlane(db, "N644AS", "Starlink", { airline: "AS", aircraft: "737-700" });
  addFleet(db, "N644AS", "confirmed", { airline: "AS", aircraftType: "737-700" });
  for (const d of [-5, -4, -3]) log("UA", "UA100", "N111UA", at(d), "SFO", "ORD");
  route("UA100", "SFO", "ORD", now - 3600);
  route("UA1555", "DEN", "BOI", now - 120 * DAY_SEC);
  for (const d of [-3, -2]) log("AS", "AS65", "N644AS", at(d, 18), "JNU", "CDV");
  route("AS65", "JNU", "CDV", now - 3600);
  app = createApp(db);
  getReader = createReaderFactory(db);
});

const STALE = { origin: "DEN", destination: "BOI" };
const REGISTER_ONLY = { origin: "JNU", destination: "CDV" };
const CONTROL = { origin: "SFO", destination: "ORD" };

describe("the hub's pair page is an answer's page only where it indexes", () => {
  test("the gate and the page agree on every pair", async () => {
    for (const p of [CONTROL, STALE, REGISTER_ONLY]) {
      const path = `/routes/${p.origin}-${p.destination}`;
      const page = hubRouteAnswerPage(getReader, p.origin, p.destination);
      expect({ path, linked: page !== null }).toEqual({ path, linked: await indexes(path, HUB) });
      if (page) expect(page.path).toBe(path);
    }
    expect(hubRouteAnswerPage(getReader, "SFO", "ORD")).not.toBeNull();
    expect(hubRouteAnswerPage(getReader, "DEN", "BOI")).toBeNull();
    expect(hubRouteAnswerPage(getReader, "JNU", "CDV")).toBeNull();
  });

  test("hub MCP route answers link no noindex pair page", async () => {
    for (const tool of ["predict_route_starlink", "search_starlink_flights"]) {
      for (const p of [STALE, REGISTER_ONLY]) {
        const { text } = await mcpTool(app, HUB, tool, p);
        expect(text).not.toContain(`/routes/${p.origin}-${p.destination}`);
      }
    }
    const { text } = await mcpTool(app, HUB, "predict_route_starlink", CONTROL);
    expect(text).toContain(`https://${HUB}/routes/SFO-ORD?utm_source=mcp`);
  });

  test("/api/compare-route: `page` only where the pair page indexes", async () => {
    for (const p of [STALE, REGISTER_ONLY]) {
      const body = await json(
        `/api/compare-route?origin=${p.origin}&destination=${p.destination}`,
        HUB
      );
      // The compare box still links the board; the answer's page does not.
      expect(body.flights_page).toBe(`/routes/${p.origin}-${p.destination}`);
      expect(body.page).toBeNull();
    }
    const ok = await json("/api/compare-route?origin=SFO&destination=ORD", HUB);
    expect(ok.page).toBe("/routes/SFO-ORD");
  });
});

describe("an airline's route page is an answer's page only where it indexes", () => {
  test("the gate and the page agree, the register-only end included", async () => {
    for (const [code, host, p] of [
      ["UA", UA, CONTROL],
      ["UA", UA, STALE],
      ["AS", AS_HOST, REGISTER_ONLY],
    ] as const) {
      const path = `/route-planner/${p.origin}/${p.destination}`;
      const page = routeAnswerPage(AIRLINES[code], getReader(code), p.origin, p.destination);
      expect({ path, linked: page !== null }).toEqual({ path, linked: await indexes(path, host) });
    }
    expect(routeAnswerPage(AIRLINES.AS, getReader("AS"), "JNU", "CDV")).toBeNull();
  });

  test("Alaska's route answers link no JNU-CDV page", async () => {
    const q = "origin=JNU&destination=CDV";
    expect((await json(`/api/route-flights?${q}`, AS_HOST)).page).toBeNull();
    const compare = await json(`/api/compare-route?${q}`, HUB);
    const as = (compare.results as Array<{ airline: string; page: unknown }>).find(
      (r) => r.airline === "AS"
    );
    if (as) expect(as.page).toBeNull();
    const { text } = await mcpTool(app, AS_HOST, "predict_route_starlink", REGISTER_ONLY);
    expect(text).not.toContain("/route-planner/JNU/CDV");
  });
});
