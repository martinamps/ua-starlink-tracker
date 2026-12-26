/**
 * A nonstop we hold on record and saw no plane on this week.
 *
 * Seen live on 26 Dec 2026: 165 one-way United pairs had a page reading "No
 * nonstop seen this week", most of them flown weekly or more in October by
 * planes without Starlink, which we see only when someone looks a flight up.
 * The planner gave the same nonstops "~37% Starlink", the mainline fleet's
 * share, and the hub 35-78%. One sentence stands in for all of it.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { renderResult } from "../src/client/route-compare";
import { renderResults } from "../src/client/route-planner";
import { noStarlinkPlaneSeen } from "../src/components/ui/format";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import {
  compareRoute,
  compareRouteForAirline,
  routeBaseline,
  starlinkUnseenOnPair,
} from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, makeFreshDb, mcpTool, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const SAID = noStarlinkPlaneSeen("United");
const now = unixNow();
const at = (days: number) => now + days * DAY_SEC;

function seed(lastUpdated = now): Database {
  const db = makeFreshDb();
  addPlane(db, "N111UA", "Starlink", { aircraft: "Embraer E175LL" });
  addFleet(db, "N111UA", "confirmed", { aircraftType: "Embraer E175LL", fleet: "express" });
  addPlane(db, "N112UA", "Starlink", { aircraft: "Boeing 737-824" });
  addFleet(db, "N112UA", "confirmed", { aircraftType: "Boeing 737-824" });
  for (const tail of ["N221UA", "N222UA"]) {
    addFleet(db, tail, "negative", { aircraftType: "Boeing 757-224", verifiedAt: now });
  }
  const route = (fn: string, o: string, d: string, seen: number, times = 20) =>
    db
      .query(
        `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
         VALUES (?, ?, ?, 4500, ?, ?, ?)`
      )
      .run(fn, o, d, seen - 90 * DAY_SEC, seen, times);
  const log = (fn: string, tail: string, dep: number, o: string, d: string) =>
    db
      .query(
        `INSERT INTO flight_assignment_log
           (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
            starlink, departure_time, arrival_time, first_seen, last_seen)
         VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
      )
      .run(fn, departureLocalDate(o, dep), o, d, tail, dep, dep + 4500, dep, dep);
  // Held from before, none this week: IAD-CHO both ways, IAD-ROC one way.
  route("UA4401", "IAD", "CHO", at(-40));
  route("UA4402", "CHO", "IAD", at(-40));
  route("UA4403", "IAD", "ROC", at(-20), 1);
  // Held from before, a Starlink plane on the way back two days ago.
  route("UA4404", "IAD", "ALB", at(-40));
  log("UA4405", "N111UA", at(-2), "ALB", "IAD");
  // Held from before, a Starlink plane due tomorrow the other way.
  route("UA4406", "IAD", "SCE", at(-40));
  addFlight(db, "N111UA", "UA4407", "SCE", at(1), { arrivalAirport: "IAD", lastUpdated });
  log("UA4407", "N111UA", at(1), "SCE", "IAD");
  // Flown this week by a plane without Starlink.
  route("UA1500", "DEN", "GTF", at(-3));
  log("UA1500", "N221UA", at(-3), "DEN", "GTF");
  // Both ends served, never a nonstop between them.
  route("UA4408", "IAD", "ITH", at(-40));
  addFlight(db, "N112UA", "UA900", "DEN", at(1), { arrivalAirport: "IAD", lastUpdated });
  return db;
}

describe("a pair on record that no Starlink plane was seen on this week", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;
  const reader = () => createReaderFactory(db)("UA");
  const get = (path: string, host = UA) =>
    app.dispatch(
      req(path, host, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
    );
  const words = async (path: string, host = UA) =>
    readableText(await (await get(path, host)).text()).replace(/\s+/g, " ");

  beforeAll(() => {
    db = seed();
    app = createApp(db);
  });

  test("a Starlink plane either way round, flown or due, ends it", () => {
    expect(starlinkUnseenOnPair(reader(), "IAD", "CHO")).toBe(true);
    expect(starlinkUnseenOnPair(reader(), "IAD", "ROC")).toBe(true);
    expect(starlinkUnseenOnPair(reader(), "IAD", "ALB")).toBe(false);
    expect(starlinkUnseenOnPair(reader(), "ALB", "IAD")).toBe(false);
    expect(starlinkUnseenOnPair(reader(), "IAD", "SCE")).toBe(false);
  });

  test("a Starlink plane only the ADS-B sweep saw on the pair ends it, either way round", () => {
    const draw = db.query(
      `INSERT INTO adsb_flight_draws
         (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
       VALUES ('UA4402', ?, ?, ?, 'CHO', 'IAD', ?)`
    );
    const flew = (tail: string, days: number) => {
      db.exec("BEGIN");
      try {
        draw.run(tail, at(days), at(days) + 4500, at(days) + 4500);
        return [
          starlinkUnseenOnPair(reader(), "IAD", "CHO"),
          starlinkUnseenOnPair(reader(), "CHO", "IAD"),
        ];
      } finally {
        db.exec("ROLLBACK");
      }
    };
    expect(flew("N111UA", -3)).toEqual([false, false]);
    expect(flew("N221UA", -3)).toEqual([true, true]);
    expect(flew("N111UA", -9)).toEqual([true, true]);
  });

  test("a pair the route census leaves out is not said to be flown", async () => {
    const month = db.query(
      "INSERT INTO bts_monthly_routes (month, origin, dest, performed) VALUES (?, ?, ?, ?)"
    );
    const flights = (o: string, d: string, n: number) =>
      month.run(new Date(at(-60) * 1000).toISOString().slice(0, 7), o, d, n);
    const held = db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, ?, ?, ?, 8)`
    );
    // A team charter seen eight times in a month, and a route abroad.
    held.run("UA3784", "TPA", "MKE", 10500, at(-80), at(-50));
    held.run("UA1901", "EWR", "YHZ", 7200, at(-80), at(-50));
    try {
      // No month in: nothing says which pairs are sold.
      expect(starlinkUnseenOnPair(reader(), "TPA", "MKE")).toBe(true);
      flights("CHO", "IAD", 90);
      flights("TPA", "MKE", 1);
      expect(starlinkUnseenOnPair(reader(), "TPA", "MKE")).toBe(false);
      expect(starlinkUnseenOnPair(reader(), "MKE", "TPA")).toBe(false);
      expect(starlinkUnseenOnPair(reader(), "IAD", "CHO")).toBe(true);
      expect(starlinkUnseenOnPair(reader(), "EWR", "YHZ")).toBe(true);
      expect(await words("/route-planner/TPA/MKE")).toContain("No nonstop seen this week.");
      expect(await words("/route-planner?origin=MKE&destination=TPA")).toContain(
        "No United nonstop on this pair"
      );
    } finally {
      db.exec("DELETE FROM bts_monthly_routes");
      db.exec("DELETE FROM flight_routes WHERE flight_number IN ('UA3784', 'UA1901')");
    }
  });

  test("other airlines and the all-airlines reader never say it", () => {
    const factory = createReaderFactory(db);
    expect(starlinkUnseenOnPair(factory("AS"), "IAD", "CHO")).toBe(false);
    expect(starlinkUnseenOnPair(factory("ALL"), "IAD", "CHO")).toBe(false);
  });

  test("a feed gone quiet for a day says nothing", () => {
    expect(starlinkUnseenOnPair(reader(), "IAD", "CHO", now + 2 * DAY_SEC)).toBe(false);
  });

  test("the sentence neither denies the flight nor its Starlink", () => {
    expect(SAID).toContain("in the past week");
    expect(SAID).toContain("may still fly it");
    expect(SAID).not.toMatch(/\bno nonstop\b|not? fly|never|\d%/i);
  });

  test("the route page and its description", async () => {
    const html = await (await get("/route-planner/IAD/CHO")).text();
    const text = readableText(html);
    expect(text).toContain(SAID);
    expect(text).not.toContain("No nonstop seen");
    expect(html).toMatch(
      /<meta name="description" content="[^"]*none of its Starlink planes here in the past week/
    );
    expect(html).not.toMatch(/content="[^"]*No nonstop seen/);
    const back = await words("/route-planner/IAD/ALB");
    expect(back).toContain("No nonstop seen this week.");
    expect(back).not.toContain(SAID);
  });

  test("the board's key is there only where the page says it", async () => {
    const board = async (o: string, d: string) =>
      (await get(`/api/route-flights?origin=${o}&destination=${d}`)).json();
    expect(await board("IAD", "CHO")).toMatchObject({ flights: [], starlink_unseen: true });
    expect(await board("IAD", "ALB")).not.toHaveProperty("starlink_unseen");
    expect(await board("DEN", "GTF")).not.toHaveProperty("starlink_unseen");
    // No nonstop on record: not this answer's case.
    expect(await board("CHO", "ITH")).not.toHaveProperty("starlink_unseen");
  });

  test("the planner says it in place of the fleet's share", async () => {
    // ROC-IAD: held the other way only, so "No United nonstop" was the answer.
    for (const [o, d] of ["IAD-CHO", "IAD-ROC", "ROC-IAD"].map((p) => p.split("-"))) {
      const plan = await (await get(`/api/plan-route?origin=${o}&destination=${d}`)).json();
      expect(plan.baseline.starlink_unseen).toBe(true);
      const out = { innerHTML: "" };
      renderResults(out, plan, false);
      const drawn = readableText(out.innerHTML);
      expect(drawn).toContain(SAID);
      expect(drawn).toContain("Nonstop flying time");
      expect(drawn).not.toMatch(
        /\d%? Starlink ·|Nonstop baseline|seen only occasionally|No United nonstop/
      );
      const page = await words(`/route-planner?origin=${o}&destination=${d}`);
      expect(page).toContain(SAID);
    }
    expect(routeBaseline(reader(), "IAD", "ALB")).not.toHaveProperty("starlink_unseen");
    expect(routeBaseline(reader(), "DEN", "GTF")).not.toHaveProperty("starlink_unseen");
    expect(routeBaseline(reader(), "CHO", "ITH")).not.toHaveProperty("starlink_unseen");
  });

  test("the comparison gives no share, either way round, and links a search that serves", async () => {
    const r = compareRouteForAirline(AIRLINES.UA, reader(), "IAD", "CHO");
    expect(r).toMatchObject({
      kind: "no_data",
      probability: -1,
      starlinkUnseen: true,
      reason: SAID,
    });
    // Held one way only: the way back has no page.
    const [back] = compareRoute(createReaderFactory(db), "ROC", "IAD");
    expect(back).toMatchObject({ airline: "UA", starlinkUnseen: true });
    const row = renderResult(back, "ROC", "IAD");
    expect(readableText(row)).toContain(SAID);
    expect(row.replace(/<[^>]*>/g, "")).not.toMatch(/\d%/);
    const href = /href="https:\/\/[^/"]+([^"]+)"/.exec(row)?.[1].replaceAll("&amp;", "&") ?? "";
    expect((await get(href)).status).toBe(200);
    expect(compareRouteForAirline(AIRLINES.UA, reader(), "DEN", "GTF")?.kind).not.toBe("no_data");
    expect(compareRoute(createReaderFactory(db), "CHO", "ITH")).toEqual([]);
  });

  test("the hub's page for the pair", async () => {
    const text = await words("/routes/IAD-CHO", HUB);
    expect(text).toContain(SAID);
    expect(text).not.toContain("No nonstop seen");
  });

  test("both assistant tools, on both servers", async () => {
    const pair = { origin: "IAD", destination: "CHO" };
    for (const ask of [pair, { origin: "ROC", destination: "IAD" }]) {
      for (const tool of ["predict_route_starlink", "plan_starlink_itinerary"]) {
        const { text, isError } = await mcpTool(app, UA, tool, ask);
        expect(isError).toBe(false);
        expect(text).toContain(SAID);
        expect(text).not.toMatch(
          /direct — baseline|Occasional nonstop|Nonstop baseline|mainline-only|no (United )?nonstop/i
        );
      }
    }
    const hub = await mcpTool(app, HUB, "predict_route_starlink", pair);
    expect(hub.text).toContain(`**United Airlines**: ${SAID}`);
    expect(hub.text).not.toMatch(/\d%/);
  });
});
