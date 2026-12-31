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
import {
  planRoute,
  predictLeg,
  predictRoute,
  routeBaseline,
} from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, mcpTool, req } from "./helpers";

const UA = SITES.united.canonicalHost;

/**
 * Every pair the live route board listed a United nonstop on while the live
 * planner read it as "No United nonstop" (straight-line time), from a sweep of
 * 5,207 pairs on 13 Dec. Flight numbers are the board's; the hours seeded here
 * are the straight-line estimates the planner showed, standing in for block
 * times the test only needs to read back.
 */
const NON_STARLINK_NONSTOPS: Array<{ pair: [string, string]; flight: string; hours: number }> = [
  { pair: ["DEN", "FRA"], flight: "UA182", hours: 11.0 },
  { pair: ["DEN", "HNL"], flight: "UA384", hours: 7.5 },
  { pair: ["DEN", "KOA"], flight: "UA1758", hours: 7.4 },
  { pair: ["DEN", "LHR"], flight: "UA27", hours: 10.2 },
  { pair: ["DEN", "NRT"], flight: "UA143", hours: 12.5 },
  { pair: ["EWR", "ICN"], flight: "UA285", hours: 14.8 },
  { pair: ["EWR", "LIS"], flight: "UA64", hours: 7.5 },
  { pair: ["FRA", "DEN"], flight: "UA181", hours: 11.0 },
  { pair: ["GRU", "IAD"], flight: "UA860", hours: 10.4 },
  { pair: ["GRU", "ORD"], flight: "UA844", hours: 11.4 },
  { pair: ["HKG", "LAX"], flight: "UA153", hours: 15.6 },
  { pair: ["HND", "ORD"], flight: "UA882", hours: 13.6 },
  { pair: ["IAD", "GRU"], flight: "UA861", hours: 10.4 },
  { pair: ["IAD", "GVA"], flight: "UA748", hours: 9.0 },
  { pair: ["IAH", "GRU"], flight: "UA62", hours: 10.7 },
  { pair: ["ICN", "EWR"], flight: "UA286", hours: 14.8 },
  { pair: ["KOA", "DEN"], flight: "UA1759", hours: 7.4 },
  { pair: ["LAX", "HND"], flight: "UA39", hours: 11.9 },
  { pair: ["LAX", "LHR"], flight: "UA923", hours: 11.8 },
  { pair: ["LAX", "NRT"], flight: "UA32", hours: 11.8 },
  { pair: ["LAX", "PVG"], flight: "UA198", hours: 14.0 },
  { pair: ["LHR", "ORD"], flight: "UA958", hours: 8.7 },
  { pair: ["LIS", "EWR"], flight: "UA65", hours: 7.5 },
  { pair: ["MUC", "DEN"], flight: "UA761", hours: 11.4 },
  { pair: ["NRT", "DEN"], flight: "UA142", hours: 12.5 },
  { pair: ["NRT", "IAH"], flight: "UA6", hours: 14.3 },
  { pair: ["NRT", "LAX"], flight: "UA33", hours: 11.8 },
  { pair: ["NRT", "SFO"], flight: "UA838", hours: 11.2 },
  { pair: ["OGG", "DEN"], flight: "UA1735", hours: 7.4 },
  { pair: ["ORD", "HND"], flight: "UA881", hours: 13.6 },
  { pair: ["ORD", "ZRH"], flight: "UA3", hours: 9.7 },
  { pair: ["PEK", "LAX"], flight: "UA772", hours: 13.5 },
  { pair: ["SFO", "NRT"], flight: "UA837", hours: 11.2 },
  { pair: ["SIN", "SFO"], flight: "UA28", hours: 18.1 },
  { pair: ["SNA", "IAD"], flight: "UA688", hours: 5.2 },
];

/**
 * Pairs the live route board listed on 13 Dec with one logged departure and a
 * leg history built from ADS-B sightings matched by time of day alone: the
 * number's everyday leg was never logged, so every sighting at that hour was
 * credited to the one odd pair. Not United nonstops; seeded here as that shape
 * (one short logged hop, longer flights seen at the same hour on other days).
 */
const ONE_DAY_SIGHTED: Array<{
  pair: [string, string];
  flight: string;
  hours: number;
  seenHours: number;
}> = [
  { pair: ["SRQ", "TPA"], flight: "UA3915", hours: 0.5, seenHours: 1.5 },
  { pair: ["MIA", "RSW"], flight: "UA3010", hours: 0.75, seenHours: 1.6 },
  { pair: ["JAX", "TPA"], flight: "UA4207", hours: 1.0, seenHours: 2.2 },
  { pair: ["MLB", "MCO"], flight: "UA3879", hours: 0.5, seenHours: 1.3 },
  { pair: ["XFW", "EDI"], flight: "UA4214", hours: 1.8, seenHours: 3.0 },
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

  function sighting(fn: string, tail: string, dep: number, hours: number) {
    db.run(
      "INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen) VALUES (?, ?, ?, ?)",
      [fn, tail, dep, Math.round(dep + hours * 3600)]
    );
  }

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
    addFleet(db, "N444UA", "negative", {
      aircraftType: "Embraer 175",
      verifiedWifi: "Gogo",
      verifiedAt: now - DAY_SEC,
    });
    // One logged departure each; ADS-B saw the number leave at that hour on
    // five other days, flying longer than the logged hop.
    for (const s of ONE_DAY_SIGHTED) {
      log(s.flight, "N444UA", at(-4, 21), s.pair, s.hours);
      for (const d of [-6, -5, -3, -2, -1])
        sighting(s.flight, "N444UA", at(d, 21) + 600, s.seenHours);
    }
    // IAD-FRA: logged once, ADS-B at the same hour and length on five other
    // days. Still one logged day: the sightings match by clock, not by airport.
    log("UA988", "N222UA", at(-1, 22), ["IAD", "FRA"], 7.8);
    for (let d = -6; d <= -2; d++) sighting("UA988", "N222UA", at(d, 22), 7.8);
    // DEN-MKE: UA4000 flies DEN-ORD daily at 14Z on an E175; its oldest
    // logged day diverted to MKE at the same clock, so the tie gave MKE the
    // sightings. Four more sightings at that hour on days the log doesn't
    // reach show where they go now.
    log("UA4000", "N444UA", at(-6, 14), ["DEN", "MKE"], 2.3);
    for (let d = -5; d <= -1; d++) {
      log("UA4000", "N444UA", at(d, 14), ["DEN", "ORD"], 2.5);
      sighting("UA4000", "N444UA", at(d, 14) + 900, 2.4);
    }
    for (let d = -12; d <= -9; d++) sighting("UA4000", "N444UA", at(d, 14) + 900, 2.4);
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

  /** Every surface reads a one-day pair as occasional and marks its number. */
  async function expectOccasional(o: string, d: string, flight: string, hours: number) {
    const route = `${o}-${d}`;
    const base = routeBaseline(reader(), o, d);
    expect(base?.flight_number, route).toBe(flight);
    expect(base?.duration_source, route).toBe("sparse_history");
    expect(base?.established, route).toBe(false);
    expect(base?.duration_hours, route).toBeCloseTo(hours, 1);
    const body = await planBody(o, d);
    expect(body.baseline?.duration_source, route).toBe("sparse_history");
    expect(body.baseline?.established, route).toBe(false);
    const plan = await mcpTool(app, UA, "plan_starlink_itinerary", { origin: o, destination: d });
    expect(plan.text, route).toContain(`**Occasional nonstop** (${flight}`);
    expect(plan.text, route).not.toContain("**Nonstop baseline**");
    const f = predictRoute(reader(), o, d).flights.find((x) => x.flight_number === flight);
    expect(f?.established, route).toBe(false);
    const listed = await mcpTool(app, UA, "predict_route_starlink", { origin: o, destination: d });
    const line = listed.text.split("\n").find((l) => l.startsWith(`  ${flight} `)) ?? "";
    expect(line, route).toContain("[seen once this week");
  }

  test("a pair logged on one day stays occasional though ADS-B saw its number at that hour", async () => {
    for (const s of ONE_DAY_SIGHTED) {
      const [o, d] = s.pair;
      // The sightings at that hour flew longer than the hop and landed
      // nowhere we saw, so they build no history for it.
      const leg = predictLeg(reader(), s.flight, o, d);
      expect(leg?.basis, `${o}-${d}`).toBe("leg_type_share");
      expect(leg?.n_observations, `${o}-${d}`).toBe(1);
      await expectOccasional(o, d, s.flight, s.hours);
    }
  });

  test("a flight logged once with same-length sightings is still one logged day", async () => {
    await expectOccasional("IAD", "FRA", "UA988", 7.8);
  });

  test("a diversion on a number's oldest logged day stays occasional", async () => {
    // The tie at 14Z goes to DEN-ORD, logged on five days, not to the
    // diversion inserted first.
    expect(predictLeg(reader(), "UA4000", "DEN", "MKE")?.basis).toBe("leg_type_share");
    expect(predictLeg(reader(), "UA4000", "DEN", "ORD")?.n_observations).toBe(9);
    await expectOccasional("DEN", "MKE", "UA4000", 2.3);
    const regular = routeBaseline(reader(), "DEN", "ORD");
    expect(regular?.duration_source).toBe("schedule");
    expect(regular?.established).toBe(true);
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
