/**
 * Alaska's planner on a route that more than one kind of aircraft flies, or may.
 *
 * It read "~57% Starlink" live on 22 Dec 2026 for Los Angeles-Honolulu, right
 * under a list of flights at ~100%, and the same for Seattle-San Francisco:
 * the midpoint of 100% and 15%, which no flight there has and which the route
 * compare keeps as a sort key. Where both kinds were seen, the sentence gives
 * each one's own share. Where only the best-equipped kind was (every flight
 * listed on Los Angeles-Honolulu is a Hawaiian Airbus), the other is a
 * possibility, never said to fly there.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { compareRouteForAirline } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addPlane, jsonOf, makeFreshDb, mcpTool, req } from "./helpers";
import { plain } from "./target-fixture";

const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const now = unixNow();
let db: Database;
let app: ReturnType<typeof createApp>;

function seen(airline: string, tail: string, fn: string, o: string, d: string, daysAgo: number) {
  const dep = now - daysAgo * DAY_SEC;
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  ).run(airline, fn, departureLocalDate(o, dep), o, d, tail, dep, dep + 5 * 3600, dep, dep);
}

function roster(tail: string, type: string, airline: string, starlink: boolean) {
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, fleet, first_seen_source,
       first_seen_at, last_seen_at, starlink_status, airline)
     VALUES (?, ?, 'mainline', 'test', 1, 1, ?, ?)`
  ).run(tail, type, starlink ? "confirmed" : "negative", airline);
  if (starlink) addPlane(db, tail, "Starlink", { aircraft: type, airline });
}

beforeAll(() => {
  db = makeFreshDb();
  roster("N380HA", "Airbus A330-243", "HA", true);
  roster("N801AK", "Boeing 737-8 MAX", "AS", true);
  for (let i = 0; i < 5; i++) roster(`N40${i}AS`, "Boeing 737-900", "AS", false);
  for (const daysAgo of [1, 3]) {
    seen("HA", "N380HA", "AS801", "LAX", "HNL", daysAgo);
    seen("AS", "N401AS", "AS1234", "SAN", "BOS", daysAgo);
    // Seattle-Portland: a regional number and a 737.
    seen("AS", "N620QX", "AS2201", "SEA", "PDX", daysAgo);
    seen("AS", "N401AS", "AS1301", "SEA", "PDX", daysAgo);
  }
  // Seattle-Yakima: a regional number alone, last seen 40 days ago. The week
  // runs back from the airline's newest row, here San Diego-Boston's.
  const cached = db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, ?, ?, ?, 5)`
  );
  const first = now - 90 * DAY_SEC;
  cached.run("AS2302", "SEA", "YKM", 3600, first, now - 40 * DAY_SEC);
  cached.run("AS1234", "SAN", "BOS", 5 * 3600, first, now - DAY_SEC);
  app = createApp(db);
});
afterAll(() => db.close());

const route = (origin: string, destination: string) =>
  compareRouteForAirline(AIRLINES.AS, createReaderFactory(db)("AS"), origin, destination);
const planned = async (origin: string, destination: string) =>
  (await jsonOf(app, `/api/plan-route?origin=${origin}&destination=${destination}`, AS)) as {
    itineraries: unknown[];
    message: string;
  };

/** Alaska's row on the hub's route comparison, which prints its reason. */
const compared = async (origin: string, destination: string) => {
  const { results } = (await jsonOf(
    app,
    `/api/compare-route?origin=${origin}&destination=${destination}`,
    HUB
  )) as { results: Array<Record<string, unknown>> };
  return results.find((r) => r.airline === "AS") as Record<string, unknown>;
};

const ONE_KIND =
  "~100% Starlink — Hawaiian-operated (A330/A321neo) on the flights seen here this week. " +
  "Mainline (737/787), if it flies this route too: ~16%.";
const TWO_KINDS =
  "16%–100% Starlink — Depends on flight number. " +
  "Regional E175 (AS2000-2599 and AS3000-3499): ~100%; " +
  "Mainline (737/787, AS1-799 and AS1300-1999): ~16%.";

describe("Alaska's planner on a route with more than one kind", () => {
  test("both kinds seen: names each with its own share, and never the midpoint", async () => {
    expect(route("SEA", "PDX")).toMatchObject({ kind: "observed_mixed", lo: 1 / 6, hi: 1 });
    const { message, itineraries } = await planned("SEA", "PDX");
    expect(itineraries).toEqual([]);
    expect(message).toBe(TWO_KINDS);
  });

  test("the best-equipped kind alone seen: the other is only a possibility", async () => {
    // Still a mixed pair to the route compare: 100% beside a mainline at 1 of 6.
    expect(route("LAX", "HNL")).toMatchObject({ kind: "observed_mixed", lo: 1 / 6, hi: 1 });
    const { message } = await planned("LAX", "HNL");
    expect(message).toBe(ONE_KIND);
    expect(message).not.toContain("Depends on flight number");
    expect(message).not.toContain("AS1-799");
  });

  test("one kind seen, and none of it this week: the sentence says so", async () => {
    expect((await planned("SEA", "YKM")).message).toBe(
      "~100% Starlink — Regional E175 on the flights seen here · no flight seen this week. " +
        "Mainline (737/787), if it flies this route too: ~16%."
    );
  });

  test("the planner page says the same sentences", async () => {
    for (const [o, d, said] of [
      ["LAX", "HNL", ONE_KIND],
      ["SEA", "PDX", TWO_KINDS],
    ]) {
      const res = await app.dispatch(req(`/route-planner?origin=${o}&destination=${d}`, AS));
      expect(plain(await res.text()), `${o}-${d}`).toContain(said);
    }
  });

  test("both kinds seen: the assistants' route answer gives the same range and shares", async () => {
    const { text } = await mcpTool(app, AS, "predict_route_starlink", {
      origin: "SEA",
      destination: "PDX",
    });
    for (const said of ["16%–100% Starlink", "Regional E175", "Mainline (737/787", "~16%"]) {
      expect(text).toContain(said);
      expect(TWO_KINDS).toContain(said);
    }
  });

  test("one kind on the route: its own share, as before", async () => {
    expect(route("SAN", "BOS")?.kind).toBe("observed_single");
    expect((await planned("SAN", "BOS")).message).toStartWith("~16% Starlink — Mainline");
  });

  test("the route compare's service sends the keys it did", async () => {
    const alaska = await compared("LAX", "HNL");
    expect(Object.keys(alaska).sort()).toEqual(
      [
        ...["accentColor", "accentText", "airline", "breakdown", "canonicalHost", "hi", "kind"],
        ...["lo", "name", "page", "probability", "reason", "routePlannerBase", "shortName"],
      ].sort()
    );
  });
});

describe("the hub's route comparison and the assistants, by the same rule", () => {
  const asked = async (host: string, origin: string, destination: string) =>
    (await mcpTool(app, host, "predict_route_starlink", { origin, destination })).text;

  test("the best-equipped kind alone seen: each gives the other as a possibility", async () => {
    const tenant = await asked(AS, "LAX", "HNL");
    expect(tenant).toContain(`: ${ONE_KIND} For a specific flight`);
    const hub = await asked(HUB, "LAX", "HNL");
    expect(hub).toContain(`- **Alaska Airlines**: ${ONE_KIND.replace(/\.$/, "")}\n`);
    for (const text of [tenant, hub]) {
      expect(text).not.toMatch(/depends on flight number/i);
      expect(text).not.toContain("16%–100%");
    }

    const row = await compared("LAX", "HNL");
    expect(`~100% Starlink — ${row.reason}.`).toBe(ONE_KIND);
    // The figures and the rows under the reason are what they were.
    expect(row).toMatchObject({ kind: "observed_mixed", lo: 1 / 6, hi: 1 });
    expect(row.probability).toBeCloseTo((1 / 6 + 1) / 2, 9);
    expect((row.breakdown as Array<{ key: string }>).map((b) => b.key)).toEqual([
      "hawaiian_metal",
      "mainline",
    ]);
  });

  test("both kinds seen: Alaska's own tool gives the range, the hub its flights' average", async () => {
    expect(await asked(AS, "SEA", "PDX")).toContain("16%–100% Starlink — depends on flight number");
    const hub = await asked(HUB, "SEA", "PDX");
    // One daily flight of each kind: 100% and 1 of 6.
    expect(hub).toContain(
      "- **Alaska Airlines**: Expect Starlink on about 58% of Alaska's flights here. " +
        "Fleet-wide, by kind of plane: Regional E175 (AS2000-2599 and AS3000-3499): ~100%; " +
        "Mainline (737/787, AS1-799 and AS1300-1999): ~16%."
    );
    expect((await compared("SEA", "PDX")).reason).toBe("Depends on flight number");
  });
});
