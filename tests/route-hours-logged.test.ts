/**
 * A pair's nonstop flight time comes from the log of every aircraft, and
 * route answers mark a number seen on one day as the route board does.
 *
 * Seen live on 12-13 Dec: the planner and plan_starlink_itinerary read San
 * Francisco to Tokyo (UA837, a 787 no Starlink plane flies) as "No United
 * nonstop" over a straight-line estimate, because the flight time was read
 * from Starlink planes' next two days and the lookup cache, neither of which
 * held it. The route board listed UA837. Pinned here on a seeded database.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { renderResults } from "../src/client/route-planner";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import * as routeFlights from "../src/database/route-flights";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { planRoute, predictRoute, routeBaseline } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, mcpTool, req } from "./helpers";

const UA = SITES.united.canonicalHost;

/** Nonstops flown this week only by aircraft without Starlink, with their block hours. */
const NON_STARLINK_NONSTOPS: Array<{ pair: [string, string]; flight: string; hours: number }> = [
  { pair: ["SFO", "NRT"], flight: "UA837", hours: 11.3 },
  { pair: ["NRT", "SFO"], flight: "UA838", hours: 9.5 },
  { pair: ["EWR", "LAX"], flight: "UA1916", hours: 6.2 },
  { pair: ["SFO", "HNL"], flight: "UA1175", hours: 5.6 },
];

type PlanBody = {
  baseline: {
    flight_number: string | null;
    duration_source: string;
    duration_hours: number;
    established: boolean | null;
  } | null;
};

describe("a nonstop no Starlink plane flies, timed from its own departures", () => {
  const now = unixNow();
  const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
  const at = (offsetDays: number, hourZ = 14) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;
  let db: Database;
  let app: ReturnType<typeof createApp>;

  function log(fn: string, tail: string, dep: number, pair: [string, string], hours: number) {
    db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
    ).run(
      fn,
      departureLocalDate(pair[0], dep),
      pair[0],
      pair[1],
      tail,
      dep,
      Math.round(dep + hours * 3600),
      now,
      now
    );
  }

  const reader = () => createReaderFactory(db)("UA");

  async function planBody(o: string, d: string): Promise<PlanBody> {
    const res = await app.dispatch(
      req(`/api/plan-route?origin=${o}&destination=${d}`, UA, {
        headers: { "x-forwarded-for": "127.0.0.1" },
      })
    );
    return (await res.json()) as PlanBody;
  }

  beforeAll(() => {
    db = makeFreshDb();
    addPlane(db, "N111UA", "Starlink", { aircraft: "Airbus A321-271NX" });
    addFleet(db, "N111UA", "confirmed", { aircraftType: "Airbus A321-271NX" });
    addFleet(db, "N222UA", "negative", {
      aircraftType: "Boeing 787-9",
      verifiedWifi: "Panasonic",
      verifiedAt: now - DAY_SEC,
    });
    for (let d = -6; d <= -1; d++) {
      for (const n of NON_STARLINK_NONSTOPS) log(n.flight, "N222UA", at(d, 18), n.pair, n.hours);
      // LAX-ORD: a regular nonstop on the 787, and once a Starlink A321 on another number.
      log("UA500", "N222UA", at(d, 16), ["LAX", "ORD"], 4);
    }
    log("UA1594", "N111UA", at(-2, 20), ["LAX", "ORD"], 4);
    // SFO-SMF: one departure all week, a diversion.
    log("UA900", "N222UA", at(-3, 19), ["SFO", "SMF"], 0.75);
    app = createApp(db);
  });

  test("routeBaseline names each nonstop with its logged flight time", () => {
    for (const n of NON_STARLINK_NONSTOPS) {
      const [o, d] = n.pair;
      const base = routeBaseline(reader(), o, d);
      expect(base?.duration_source, `${o}-${d}`).toBe("schedule");
      expect(base?.flight_number, `${o}-${d}`).toBe(n.flight);
      expect(base?.established, `${o}-${d}`).toBe(true);
      expect(base?.duration_hours, `${o}-${d}`).toBeCloseTo(n.hours, 1);
    }
  });

  test("/api/plan-route answers each pair with its nonstop, not a straight line", async () => {
    for (const n of NON_STARLINK_NONSTOPS) {
      const [o, d] = n.pair;
      const body = await planBody(o, d);
      expect(body.baseline?.duration_source, `${o}-${d}`).toBe("schedule");
      expect(body.baseline?.flight_number, `${o}-${d}`).toBe(n.flight);
      expect(body.baseline?.duration_hours, `${o}-${d}`).toBeCloseTo(n.hours, 1);
    }
  });

  test("plan_starlink_itinerary says Nonstop baseline, never No United nonstop", async () => {
    for (const n of NON_STARLINK_NONSTOPS) {
      const [o, d] = n.pair;
      const { text, isError } = await mcpTool(app, UA, "plan_starlink_itinerary", {
        origin: o,
        destination: d,
      });
      expect(isError, text).toBe(false);
      expect(text, `${o}-${d}`).not.toContain("No United nonstop");
      expect(text, `${o}-${d}`).toContain(`**Nonstop baseline** (${n.flight})`);
      expect(text, `${o}-${d}`).toContain(`~${n.hours.toFixed(1)}h flying`);
    }
  });

  test("a pair seen on one day is an occasional nonstop, marked so", async () => {
    const base = routeBaseline(reader(), "SFO", "SMF");
    expect(base?.duration_source).toBe("sparse_history");
    expect(base?.flight_number).toBe("UA900");
    expect(base?.established).toBe(false);
    expect(base?.duration_hours).toBeCloseTo(0.75, 2);
    const body = await planBody("SFO", "SMF");
    expect(body.baseline?.established).toBe(false);
  });

  test("predict_route lists a one-day number after the regulars, with the route board's mark", async () => {
    const flights = predictRoute(reader(), "LAX", "ORD").flights;
    expect(flights.map((f) => [f.flight_number, f.established])).toEqual([
      ["UA500", true],
      ["UA1594", false],
    ]);
    const { text } = await mcpTool(app, UA, "predict_route_starlink", {
      origin: "LAX",
      destination: "ORD",
    });
    const line = (fn: string) => text.split("\n").find((l) => l.startsWith(`  ${fn} `)) ?? "";
    expect(line("UA1594")).toContain("[seen once this week");
    expect(line("UA500")).not.toContain("seen once");
    expect(text.indexOf("  UA500 ")).toBeLessThan(text.indexOf("  UA1594 "));
  });

  test("one end alone carries no mark", () => {
    for (const f of predictRoute(reader(), "LAX", null).flights) {
      expect(f.established).toBeUndefined();
    }
  });

  test("the plan reads the pair's nonstops once and hands its baseline on", async () => {
    const plan = planRoute(reader(), "SFO", "NRT");
    expect(plan.baseline).toEqual(routeBaseline(reader(), "SFO", "NRT"));

    const reads = spyOn(routeFlights, "getRouteFlightLegs");
    try {
      await planBody("EWR", "LAX");
      const onPair = reads.mock.calls.filter(([, , o, d]) => o === "EWR" && d === "LAX");
      expect(onPair.length).toBe(1);
    } finally {
      reads.mockRestore();
    }
  });
});

describe("the planner page's baseline line", () => {
  const draw = (established: boolean | null) => {
    const out = { innerHTML: "" };
    renderResults(
      out,
      {
        itineraries: [],
        baseline: {
          duration_hours: 0.75,
          duration_source: "schedule",
          probability: 0.02,
          n_observations: 1,
          expected_starlink_hours: 0.015,
          established,
        },
      },
      false
    );
    return out.innerHTML;
  };

  test("a nonstop seen once says so, as the route board does", () => {
    expect(draw(false)).toContain("seen once this week");
    expect(draw(true)).not.toContain("seen once");
    expect(draw(null)).not.toContain("seen once");
  });
});
