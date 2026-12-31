/**
 * A route whose only record is the assignment log still has a board (the
 * board reads the log), so its page serves that board. The schedule keeps
 * only the planes we list as Starlink and the route cache only numbers
 * someone looked up, so a widebody route (UA837 San Francisco to Tokyo
 * Narita) used to hop to the planner's search while /api/route-flights
 * answered for it.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { logFlightAssignments } from "../src/database/assignment-log";
import { getSitemapRoutes, routeHasData } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import { makeFreshDb, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);

let db: Database;
let app: ReturnType<typeof createApp>;

const get = (path: string) =>
  app.dispatch(req(path, UA, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } }));

const leg = (flight_number: string, from: string, to: string, departure_time: number) => ({
  flight_number,
  departure_airport: from,
  arrival_airport: to,
  departure_time,
  arrival_time: departure_time + 11 * HOUR,
});

beforeAll(() => {
  db = makeFreshDb();
  // Two days of UA837 on a plane we don't list: only the log holds the pair.
  logFlightAssignments(
    db,
    "UA",
    "N2747U",
    [leg("UA837", "SFO", "NRT", now - 2 * DAY), leg("UA837", "SFO", "NRT", now - DAY)],
    now
  );
  // A pair the log holds only under an operating callsign: no marketed
  // number, so no row on the board and no page.
  logFlightAssignments(db, "UA", "N801SK", [leg("SKW312R", "SFO", "MFR", now - DAY)], now);
  app = createApp(db);
});

describe("a route only the assignment log holds", () => {
  test("has data, as its board does", () => {
    const board = buildRouteFlightBoard(AIRLINES.UA, createReaderFactory(db)("UA"), "SFO", "NRT");
    expect(board.flights.map((f) => f.flight_number)).toEqual(["UA837"]);
    expect(routeHasData(db, "SFO", "NRT", "UA")).toBe(true);
  });

  test("serves its own page with the board, not the planner's search", async () => {
    const res = await get("/route-planner/SFO/NRT");
    expect(res.status).toBe(200);
    const text = readableText(await res.text());
    expect(text).toContain("flights have Starlink?</h1>");
    expect(text).toContain('href="/check-flight/UA837"');
    expect(text).toContain("the only United nonstop from San Francisco (SFO) to Tokyo (NRT)");
  });

  test("stays out of the sitemap: a week of log is too little to ask a crawler for", () => {
    const pairs = getSitemapRoutes(db, "UA").map((r) => `${r.origin}-${r.destination}`);
    expect(pairs).not.toContain("SFO-NRT");
  });

  test("a callsign the board drops opens no page", async () => {
    const board = buildRouteFlightBoard(AIRLINES.UA, createReaderFactory(db)("UA"), "SFO", "MFR");
    expect(board.flights).toEqual([]);
    expect(routeHasData(db, "SFO", "MFR", "UA")).toBe(false);
    expect((await get("/route-planner/SFO/MFR")).status).not.toBe(200);
  });

  test("another airline's log row opens no United page", () => {
    logFlightAssignments(db, "AS", "N915AK", [leg("AS1", "SEA", "KOA", now - DAY)], now);
    expect(routeHasData(db, "SEA", "KOA", "AS")).toBe(true);
    expect(routeHasData(db, "SEA", "KOA", "UA")).toBe(false);
  });

  test("a future leg its plane was swapped off opens no page, as it adds no row", async () => {
    logFlightAssignments(db, "UA", "N2748U", [leg("UA838", "SFO", "KIX", now + 6 * HOUR)], now);
    expect(routeHasData(db, "SFO", "KIX", "UA")).toBe(true);
    db.query("UPDATE flight_assignment_log SET withdrawn_at = ? WHERE flight_number = 'UA838'").run(
      now
    );
    const board = buildRouteFlightBoard(AIRLINES.UA, createReaderFactory(db)("UA"), "SFO", "KIX");
    expect(board.flights).toEqual([]);
    expect(routeHasData(db, "SFO", "KIX", "UA")).toBe(false);
    expect((await get("/route-planner/SFO/KIX")).status).not.toBe(200);
  });
});
