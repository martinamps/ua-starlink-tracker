// A United nonstop on none of our records says the month the government's
// on-time file last has it flown, and gives no share: Houston-Jackson is flown
// only on planes nobody has looked up. It answered "No route data yet".

import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { esc } from "../src/client/esc";
import { renderResult } from "../src/client/route-compare";
import { type PlanBody, renderResults } from "../src/client/route-planner";
import { noStarlinkPlaneSeen } from "../src/components/ui/format";
import { getLastCensusMonth } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { compareRoute, compareRouteForAirline } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addPlane, jsonOf, makeFreshDb, mcpTool, readableText, req } from "./helpers";

const HUB = SITES.airline.canonicalHost;
const at = (iso: string) => Date.parse(iso) / 1000;
const NOW = at("2026-12-26T12:00:00Z");
const JACKSON =
  "United flew this nonstop in October 2026. We don't know which planes it used, so we can't give its Starlink odds. Check with United whether it still flies.";
let db: Database;

/** A month of the file: flights completed one way. */
const flew = (month: string, origin: string, dest: string, performed: number) =>
  db
    .query("INSERT INTO bts_monthly_routes (month, origin, dest, performed) VALUES (?, ?, ?, ?)")
    .run(month, origin, dest, performed);
const month = (o: string, d: string, now = NOW) => getLastCensusMonth(db, o, d, now);
const united = (o: string, d: string) =>
  compareRouteForAirline(AIRLINES.UA, createReaderFactory(db)("UA"), o, d);

function rostered(tail: string, type: string, fleet: string) {
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, fleet, first_seen_source,
       first_seen_at, last_seen_at, starlink_status, airline)
     VALUES (?, ?, ?, 'test', 1, 1, 'confirmed', 'UA')`
  ).run(tail, type, fleet);
  addPlane(db, tail, "Starlink", { aircraft: type });
}

beforeEach(() => {
  setSystemTime(new Date(NOW * 1000));
  db?.close();
  db = makeFreshDb();
  rostered("N101EX", "Embraer E175LR", "express");
  rostered("N201UA", "Boeing 737 MAX 9", "mainline");
  flew("2026-09", "IAH", "JAN", 130);
  flew("2026-10", "IAH", "JAN", 134);
  flew("2026-10", "JAN", "IAH", 134);
});
afterAll(() => {
  setSystemTime();
  db.close();
});

describe("the month a pair was last flown", () => {
  test("the newest one, either way round", () => {
    expect(month("IAH", "JAN")).toBe("2026-10");
    expect(month("JAN", "IAH")).toBe("2026-10");
    flew("2026-08", "ANC", "EWR", 20);
    expect(month("EWR", "ANC")).toBe("2026-08");
  });

  test("weekly counts; a few extra flights don't", () => {
    flew("2026-10", "IAH", "BZN", 4);
    flew("2026-10", "SFO", "SBN", 3);
    flew("2026-10", "SBN", "SFO", 3);
    expect(month("IAH", "BZN")).toBe("2026-10");
    expect(month("SFO", "SBN")).toBeNull();
    // A summer route: weekly in August, one last flight in September.
    flew("2026-08", "EWR", "BGR", 5);
    flew("2026-09", "EWR", "BGR", 1);
    expect(month("BGR", "EWR")).toBe("2026-09");
  });

  test("a year back and no further, whatever the hour", () => {
    flew("2025-12", "EWR", "EGE", 15);
    flew("2025-11", "EWR", "ACK", 15);
    for (let h = 0; h < 24; h++) expect(month("EWR", "EGE", NOW + h * 3600)).toBe("2025-12");
    expect(month("EWR", "EGE", at("2026-12-31T23:59:59Z"))).toBe("2025-12");
    expect(month("EWR", "EGE", at("2027-01-01T00:00:00Z"))).toBeNull();
    expect(month("EWR", "ACK")).toBeNull();
  });

  test("two airports that United flies from, but not between", () => {
    // UA5068 flies Victoria-Houston-Meridian on one plane; UA875 came down at
    // Fairbanks once. The file lists each leg as flown, and no diversion.
    for (const [o, d] of [
      ["VCT", "IAH"],
      ["IAH", "MEI"],
      ["DEN", "FAI"],
      ["SFO", "HNL"],
    ])
      flew("2026-10", o, d, 30);
    expect(month("VCT", "MEI")).toBeNull();
    expect(month("SFO", "FAI")).toBeNull();
    expect(month("FAI", "HND")).toBeNull();
  });
});

describe("the comparison", () => {
  test("names the month and gives no share", () => {
    expect(united("IAH", "JAN")).toMatchObject({
      kind: "no_data",
      probability: -1,
      breakdown: [],
      reason: JACKSON,
      flownMonth: "2026-10",
    });
    const other = united("SFO", "FAI");
    expect(other?.reason).toBe("No route data yet");
    expect(other).not.toHaveProperty("flownMonth");
  });

  test("a pair on record keeps its share", () => {
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES ('UA1500', 'IAH', 'JAN', 5400, ?, ?, 9)`
    ).run(NOW - 90 * 86400, NOW - 3600);
    const r = united("IAH", "JAN");
    expect(r?.kind).toBe("observed_single");
    expect(r).not.toHaveProperty("flownMonth");
  });

  test("the file is United's: no other airline's line reads it", () => {
    const readers = createReaderFactory(db);
    for (const scope of ["AS", "HA", "ALL"] as const) {
      expect(readers(scope).getLastCensusMonth("IAH", "JAN", NOW)).toBeNull();
    }
    const rows = compareRoute(readers, "IAH", "JAN");
    expect(rows[0]).toMatchObject({ airline: "UA", flownMonth: "2026-10" });
    expect(rows.slice(1).every((r) => r.flownMonth === undefined)).toBe(true);
    expect(compareRoute(readers, "SFO", "FAI")).toEqual([]);
  });

  test("the site and the assistants say it", async () => {
    const app = createApp(db);
    const body = await jsonOf(app, "/api/compare-route?origin=IAH&destination=JAN", HUB);
    expect(body.results[0]).toMatchObject({
      airline: "UA",
      kind: "no_data",
      probability: -1,
      reason: JACKSON,
      flownMonth: "2026-10",
      page: null,
    });
    const drawn = renderResult(body.results[0], "IAH", "JAN");
    expect(drawn).toContain("United flew this nonstop in October 2026.");
    expect(drawn).not.toContain("%<");
    // /route-planner/IAH/JAN is a 404 with no record of the pair, so every
    // airline's link runs the planner's search.
    for (const r of body.results.filter((r: { routePlannerBase?: string }) => r.routePlannerBase)) {
      expect(renderResult(r, "IAH", "JAN"), r.airline).toContain(
        `href="${r.routePlannerBase}?origin=IAH&amp;destination=JAN"`
      );
    }
    expect(renderResult({ ...body.results[0], flownMonth: undefined }, "IAH", "JAN")).toContain(
      "No route data yet"
    );

    const ask = async (origin: string, destination: string) =>
      (await mcpTool(app, HUB, "predict_route_starlink", { origin, destination })).text;
    expect(await ask("IAH", "JAN")).toContain(`**United Airlines**: ${JACKSON}`);
    expect(await ask("SFO", "FAI")).toContain("No route data for SFO→FAI");
  });

  test("United's planner and its assistants say the same, never that there is no nonstop", async () => {
    const app = createApp(db);
    const host = SITES.united.canonicalHost;
    const plan = async (o: string, d: string) =>
      (await jsonOf(app, `/api/plan-route?origin=${o}&destination=${d}`, host)) as PlanBody;
    const drawn = async (o: string, d: string) => {
      const out = { innerHTML: "" };
      renderResults(out, await plan(o, d), false);
      return out.innerHTML;
    };
    expect(await plan("IAH", "JAN")).toMatchObject({
      baseline: { last_flown: { month: "2026-10", note: JACKSON } },
    });
    expect((await plan("SFO", "FAI")).baseline).not.toHaveProperty("last_flown");
    expect(await drawn("IAH", "JAN")).toContain(esc(JACKSON));
    expect(await drawn("IAH", "JAN")).not.toContain("No United nonstop");
    expect(await drawn("SFO", "FAI")).toContain("No United nonstop");
    // Natchez too, an airport that no flight on record names.
    const natchez = { origin: "IAH", destination: "HEZ" };
    const itinerary = async () =>
      (await mcpTool(app, host, "plan_starlink_itinerary", natchez)).text;
    expect(await drawn("IAH", "HEZ")).toContain("No United Airlines flights on record");
    expect(await itinerary()).not.toContain(JACKSON);
    flew("2026-10", "HEZ", "IAH", 26);
    expect(await drawn("IAH", "HEZ")).toContain(esc(JACKSON));
    expect(await itinerary()).toContain(JACKSON);

    for (const tool of ["plan_starlink_itinerary", "predict_route_starlink"]) {
      const ask = async (origin: string, destination: string) =>
        (await mcpTool(app, host, tool, { origin, destination })).text;
      const jackson = await ask("IAH", "JAN");
      expect(jackson, tool).toContain(JACKSON);
      expect(jackson, tool).not.toMatch(/no united nonstop|there is no nonstop|mainline-only/i);
      expect(await ask("SFO", "FAI"), tool).toMatch(/no united nonstop/i);
    }
  });
});

test("a pair on record has one answer everywhere, and it is never the month", async () => {
  // Held from before, one way round: a route United sells, and a team charter.
  // DEN-IAD is there for a feed that reads today: a quiet one can't speak of a week.
  const held = db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 4500, ?, ?, 8)`
  );
  held.run("UA4401", "IAD", "CHO", NOW - 90 * 86400, NOW - 40 * 86400);
  held.run("UA3784", "TPA", "MIA", NOW - 90 * 86400, NOW - 40 * 86400);
  held.run("UA900", "DEN", "IAD", NOW - 90 * 86400, NOW - 3600);
  flew("2026-10", "IAD", "CHO", 90);
  flew("2026-10", "TPA", "MIA", 1);
  const app = createApp(db);
  const host = SITES.united.canonicalHost;
  const page = async (path: string, on: string) =>
    readableText(await (await app.dispatch(req(path, on))).text()).replace(/\s+/g, " ");
  const answers = async (origin: string, destination: string) => {
    const compared = (
      await jsonOf(app, `/api/compare-route?origin=${origin}&destination=${destination}`, HUB)
    ).results[0];
    const out = { innerHTML: "" };
    const plan = await jsonOf(
      app,
      `/api/plan-route?origin=${origin}&destination=${destination}`,
      host
    );
    renderResults(out, plan as PlanBody, false);
    // Never both keys: each stands for the whole answer.
    expect(plan.baseline.starlink_unseen && plan.baseline.last_flown).toBeFalsy();
    const ask = async (tool: string, on: string) =>
      (await mcpTool(app, on, tool, { origin, destination })).text;
    return {
      compared: compared ? readableText(renderResult(compared, origin, destination)) : "",
      planner: readableText(out.innerHTML),
      plan: await ask("plan_starlink_itinerary", host),
      predict: await ask("predict_route_starlink", host),
      hub: await ask("predict_route_starlink", HUB),
    };
  };
  const unseen = noStarlinkPlaneSeen("United");
  for (const [o, d] of [
    ["IAD", "CHO"],
    ["CHO", "IAD"],
  ])
    for (const [where, text] of Object.entries(await answers(o, d))) {
      expect(text, `${where} ${o}-${d}`).toContain(unseen);
      expect(text, `${where} ${o}-${d}`).not.toMatch(/flew this nonstop in|no united nonstop/i);
    }
  expect(await page("/route-planner/IAD/CHO", host)).toContain(unseen);
  for (const [where, text] of Object.entries(await answers("IAH", "JAN"))) {
    expect(text, where).toContain(JACKSON);
    expect(text, where).not.toContain(unseen);
  }
  for (const [o, d] of [
    ["TPA", "MIA"],
    ["MIA", "TPA"],
  ])
    for (const [where, text] of Object.entries(await answers(o, d)))
      expect(text, `${where} ${o}-${d}`).not.toMatch(/may still fly it|flew this nonstop in/);
  expect(await page("/route-planner/TPA/MIA", host)).toContain("No nonstop seen this week.");
});
