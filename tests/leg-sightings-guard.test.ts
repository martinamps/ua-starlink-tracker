/**
 * ADS-B sightings reach a leg's history only where they could be that leg.
 *
 * Seen live on 13 Dec: the route board read Sarasota-Tampa, Miami-Fort Myers,
 * Jacksonville-Tampa, Melbourne-Orlando and Hamburg Finkenwerder-Edinburgh as
 * regular United nonstops. Each was logged on one day under an Express number,
 * and every sighting of that number at that hour, mostly mainline jets flying
 * as charters or positioning flights, was credited to it by the clock alone.
 * Route answers had stopped reading sightings on one-day pairs, so a daily
 * long-haul the log caught once (Denver-Frankfurt UA182) read "occasional"
 * there while the board read it regular, and ORD-LAX UA1363 disagreed the same
 * way. Pinned here on a seeded database: the board and route answers read one
 * rule, and the sightings that rule counts are the ones that fit.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { normalizeSightingOutcome } from "../src/observability/metrics";
import {
  predictLeg,
  predictLegOrFlight,
  predictRoute,
  routeBaseline,
  sightingTally,
} from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, mcpTool } from "./helpers";

const UA = SITES.united.canonicalHost;
const E175 = ["N401YX", "N402YX", "N403YX", "N404YX"];
const B737 = ["N701UA", "N702UA", "N703UA", "N704UA"];
const B787 = ["N781UA", "N782UA", "N783UA", "N784UA"];

/** The five boards, each logged once on an E175 under its Express number,
 * with mainline jets seen on the number at that hour on twelve other days,
 * as long in the air as the hop and placed on its airports: only the plane's
 * class says they aren't it. */
const FIVE: Array<{ pair: [string, string]; flight: string; hours: number }> = [
  { pair: ["SRQ", "TPA"], flight: "UA3915", hours: 0.6 },
  { pair: ["MIA", "RSW"], flight: "UA3010", hours: 0.75 },
  { pair: ["JAX", "TPA"], flight: "UA4207", hours: 1.0 },
  { pair: ["MLB", "MCO"], flight: "UA3879", hours: 0.6 },
  { pair: ["XFW", "EDI"], flight: "UA4214", hours: 1.8 },
];

describe("sightings count on a leg only where they could be that leg", () => {
  const now = unixNow();
  const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
  const at = (offsetDays: number, hourZ: number) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;
  let db: Database;
  let app: ReturnType<typeof createApp>;
  const reader = () => createReaderFactory(db)("UA");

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

  /** An ADS-B departure; `ends` where the sweep saw it on the ground. */
  function seen(
    fn: string,
    tail: string,
    dep: number,
    hours: number,
    ends: { origin?: string; destination?: string; landedAfter?: number } = {}
  ) {
    const last = Math.round(dep + hours * 3600);
    db.query(
      `INSERT INTO adsb_flight_draws
         (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      fn,
      tail,
      dep,
      last,
      ends.origin ?? null,
      ends.destination ?? null,
      ends.destination ? Math.round(dep + (ends.landedAfter ?? hours) * 3600 + 300) : null
    );
  }

  /** The board's row and route answers' entry for one number on one pair. */
  function both(o: string, d: string, fn: string) {
    const board = buildRouteFlightBoard(AIRLINES.UA, reader(), o, d, { nowSec: now });
    const row = board.flights.find((f) => f.flight_number === fn);
    const route = predictRoute(reader(), o, d).flights.find((f) => f.flight_number === fn);
    return { row, route };
  }

  beforeAll(() => {
    db = makeFreshDb();
    for (const [i, t] of E175.entries()) {
      if (i < 2) addPlane(db, t, "Starlink", { aircraft: "Embraer 175" });
      addFleet(db, t, i < 2 ? "confirmed" : "negative", { aircraftType: "Embraer ERJ-175" });
    }
    for (const t of B737) addFleet(db, t, "negative", { aircraftType: "Boeing 737-924ER" });
    for (const t of B787) addFleet(db, t, "negative", { aircraftType: "Boeing 787-9" });

    for (const s of FIVE) {
      const [o, d] = s.pair;
      log(s.flight, E175[0], at(-3, 21), s.pair, s.hours);
      for (let k = 1; k <= 13; k++) {
        if (k === 3) continue;
        const ends = k <= 6 ? { origin: o, destination: d } : {};
        seen(s.flight, B737[k % 4], at(-k, 21) + 600, s.hours * 0.9, ends);
      }
    }

    // DEN-FRA: UA182, daily on 787s, logged on one day. ADS-B saw it leave at
    // that hour on 13 other days; the last week's landed at Frankfurt.
    log("UA182", B787[0], at(-2, 22), ["DEN", "FRA"], 10.5);
    for (let k = 1; k <= 14; k++) {
      if (k === 2) continue;
      const ends = k <= 7 ? { origin: "DEN", destination: "FRA" } : {};
      seen("UA182", B787[k % 4], at(-k, 22) + 300, 10.2, ends);
    }
    // IAH-NRT: the same shape, but only departures from Houston were placed:
    // nothing says where they landed, so one logged day stays one.
    log("UA7", B787[1], at(-2, 17), ["IAH", "NRT"], 13.5);
    for (let k = 3; k <= 14; k++)
      seen("UA7", B787[k % 4], at(-k, 17) + 300, 13, k <= 7 ? { origin: "IAH" } : {});

    // ORD-LAX UA1363, logged once. Sightings at that hour, unplaced: they
    // can't say the number flies ORD-LAX daily, so both surfaces read "seen
    // once". UA1364 is the same with landings at LAX: regular on both.
    log("UA1363", B737[0], at(-1, 18), ["ORD", "LAX"], 4.5);
    for (let k = 2; k <= 12; k++) seen("UA1363", B737[k % 4], at(-k, 18) + 300, 4.3);
    log("UA1364", B737[1], at(-1, 19), ["ORD", "LAX"], 4.5);
    for (let k = 2; k <= 12; k++)
      seen(
        "UA1364",
        B737[k % 4],
        at(-k, 19) + 300,
        4.3,
        k <= 5 ? { origin: "ORD", destination: "LAX" } : {}
      );

    // SFO-ORD UA500, logged on three days: 20 fitting sightings, and some
    // at its hour that aren't it.
    for (let k = 1; k <= 3; k++) log("UA500", B737[k % 4], at(-k, 15), ["SFO", "ORD"], 4.3);
    for (let k = 4; k <= 23; k++) seen("UA500", B737[k % 4], at(-k, 15) + 300, 4);
    for (let k = 24; k <= 28; k++) seen("UA500", E175[k % 4], at(-k, 15) + 600, 4);
    for (let k = 29; k <= 31; k++)
      seen("UA500", B737[k % 4], at(-k, 15), 2.6, { origin: "SFO", destination: "DEN" });
    for (let k = 32; k <= 34; k++) seen("UA500", B737[k % 4], at(-k, 15) + 300, 8);

    // UA600: a through flight, one plane IAH-ORD-BOS, logged on two days. A
    // draw spans both legs under one number; it is IAH-ORD's departure.
    for (let k = 1; k <= 2; k++) {
      log("UA600", B737[k % 4], at(-k, 12), ["IAH", "ORD"], 2.5);
      log("UA600", B737[k % 4], at(-k, 16), ["ORD", "BOS"], 2.2);
    }
    for (let k = 3; k <= 7; k++) seen("UA600", B737[k % 4], at(-k, 12) + 300, 6.3);
    for (let k = 8; k <= 9; k++)
      seen("UA600", B737[k % 4], at(-k, 12) + 300, 6.3, {
        origin: "IAH",
        destination: "ORD",
        landedAfter: 2.3,
      });

    // UA700 leaves for ORD and for MSP at the same hour, each logged on two
    // days: a sighting at that hour belongs to neither.
    for (let k = 1; k <= 2; k++) {
      log("UA700", B737[k % 4], at(-k, 14), ["DEN", "ORD"], 2.5);
      log("UA700", B737[(k + 1) % 4], at(-k - 2, 14), ["DEN", "MSP"], 2.2);
    }
    for (let k = 5; k <= 9; k++) seen("UA700", B737[k % 4], at(-k, 14) + 600, 2.2);

    // MCO-IAH UA3911, logged once: one landing at IAH on another day, three at
    // IAD at that hour. More landed elsewhere, so it stays a one-off.
    log("UA3911", E175[2], at(-1, 13), ["MCO", "IAH"], 2.6);
    seen("UA3911", E175[3], at(-2, 13) + 300, 2.4, { origin: "MCO", destination: "IAH" });
    for (let k = 3; k <= 5; k++)
      seen("UA3911", E175[k % 4], at(-k, 13) + 300, 2.1, { origin: "MCO", destination: "IAD" });
    for (let k = 6; k <= 10; k++) seen("UA3911", E175[k % 4], at(-k, 13) + 300, 2.3);

    // UA800: HNL-SFO-EWR on one plane, leaving Honolulu at 11 PM (09Z); the
    // SFO-EWR leg leaves the next local day. Three departures.
    for (let k = 1; k <= 3; k++) {
      log("UA800", B737[k % 4], at(-k, 9), ["HNL", "SFO"], 5.3);
      log("UA800", B737[k % 4], at(-k, 15), ["SFO", "EWR"], 5.5);
    }
    // UA900: an island-hopper, one plane on four legs, the last leaving
    // 13 hours after the first. Three departures.
    const hops: Array<[[string, string], number]> = [
      [["HNL", "MAJ"], 0],
      [["MAJ", "KWA"], 6],
      [["KWA", "PNI"], 9],
      [["PNI", "GUM"], 13],
    ];
    for (let k = 1; k <= 3; k++)
      for (const [pair, h] of hops) log("UA900", B737[k % 4], at(-2 * k, 1) + h * 3600, pair, 2);

    // UA950 flies SAN-SFO at 16Z and SFO-SEA at 6Z. A five-hour draw at SAN-SFO's
    // hour is too long for the hop, and no leg leaves SFO while it was seen.
    for (let k = 1; k <= 2; k++) {
      log("UA950", B737[k % 4], at(-k, 16), ["SAN", "SFO"], 1.5);
      log("UA950", B737[(k + 1) % 4], at(-k, 6), ["SFO", "SEA"], 2.2);
    }
    for (let k = 3; k <= 6; k++) seen("UA950", B737[k % 4], at(-k, 16) + 300, 5);
    app = createApp(db);
  });

  test("the five one-day boards read seen once, on the board and in route answers", () => {
    for (const s of FIVE) {
      const [o, d] = s.pair;
      const route = `${o}-${d}`;
      const leg = predictLeg(reader(), s.flight, o, d);
      expect(leg?.basis, route).toBe("leg_type_share");
      expect(leg?.n_observations, route).toBe(1);
      const { row, route: answer } = both(o, d, s.flight);
      expect(row?.established, route).toBe(false);
      expect(row?.basis, route).toBe("aircraft_type");
      expect(row?.n_observations, route).toBe(1);
      expect(answer?.established, route).toBe(false);
      expect(routeBaseline(reader(), o, d)?.established, route).toBe(false);
    }
  });

  test("a daily long-haul logged once, seen landing on other days, is regular everywhere", async () => {
    const leg = predictLeg(reader(), "UA182", "DEN", "FRA");
    expect(leg?.basis).toBe("leg_history");
    // The logged day and every sighting on another: placed or not, once the
    // landings say the number flies DEN-FRA.
    expect(leg?.n_observations).toBe(14);
    const { row, route } = both("DEN", "FRA", "UA182");
    expect(row?.established).toBe(true);
    expect(row?.basis).toBe("flight_history");
    expect(row?.n_observations).toBe(14);
    expect(route?.established).toBe(true);
    const base = routeBaseline(reader(), "DEN", "FRA");
    expect(base?.flight_number).toBe("UA182");
    expect(base?.established).toBe(true);
    expect(base?.duration_source).toBe("schedule");
    const plan = await mcpTool(app, UA, "plan_starlink_itinerary", {
      origin: "DEN",
      destination: "FRA",
    });
    expect(plan.text).toContain("**Nonstop baseline** (UA182)");
    const listed = await mcpTool(app, UA, "predict_route_starlink", {
      origin: "DEN",
      destination: "FRA",
    });
    const line = listed.text.split("\n").find((l) => l.startsWith("  UA182 ")) ?? "";
    expect(line).not.toContain("seen once");
  });

  test("departures seen only leaving, never landing, leave a one-day pair one day", () => {
    expect(predictLeg(reader(), "UA7", "IAH", "NRT")?.basis).toBe("leg_type_share");
    const { row, route } = both("IAH", "NRT", "UA7");
    expect(row?.established).toBe(false);
    expect(route?.established).toBe(false);
  });

  test("UA1363-style rows read the same on the board and in route answers", () => {
    const unplaced = both("ORD", "LAX", "UA1363");
    expect(unplaced.row?.established).toBe(false);
    expect(unplaced.route?.established).toBe(false);
    const landed = both("ORD", "LAX", "UA1364");
    expect(landed.row?.established).toBe(true);
    expect(landed.route?.established).toBe(true);
    // Every number on every seeded pair: one answer on both surfaces.
    const pairs: Array<[string, string]> = [
      ...FIVE.map((s) => s.pair),
      ["DEN", "FRA"],
      ["IAH", "NRT"],
      ["ORD", "LAX"],
      ["SFO", "ORD"],
      ["IAH", "ORD"],
      ["ORD", "BOS"],
      ["DEN", "ORD"],
      ["DEN", "MSP"],
      ["MCO", "IAH"],
      ["HNL", "SFO"],
    ];
    for (const [o, d] of pairs) {
      const board = buildRouteFlightBoard(AIRLINES.UA, reader(), o, d, { nowSec: now });
      const routes = new Map(
        predictRoute(reader(), o, d).flights.map((f) => [f.flight_number, f.established])
      );
      expect(board.flights.length, `${o}-${d}`).toBeGreaterThan(0);
      for (const f of board.flights) {
        expect(routes.get(f.flight_number), `${o}-${d} ${f.flight_number}`).toBe(f.established);
      }
    }
  });

  test("a pair logged on two or more days keeps its label and its fitting sightings", () => {
    const leg = predictLeg(reader(), "UA500", "SFO", "ORD");
    // Three logged days and the 20 sightings that fit; not the E175s on a
    // mainline number, the landings at Denver, nor the 8-hour flights.
    expect(leg?.basis).toBe("leg_history");
    expect(leg?.n_observations).toBe(23);
    const { row, route } = both("SFO", "ORD", "UA500");
    expect(row?.established).toBe(true);
    expect(row?.n_observations).toBe(23);
    expect(route?.established).toBe(true);
  });

  test("a through flight's draw counts on its first leg", () => {
    // Two logged days and seven draws, five unplaced and two landed at ORD.
    expect(predictLeg(reader(), "UA600", "IAH", "ORD")?.n_observations).toBe(9);
    expect(predictLeg(reader(), "UA600", "ORD", "BOS")?.n_observations).toBe(2);
  });

  test("a long draw counts as a through flight only where a leg leaves while it flies", () => {
    expect(predictLeg(reader(), "UA950", "SAN", "SFO")?.n_observations).toBe(2);
  });

  test("an island-hopper's plane counts once per departure, leg to leg", () => {
    const pooled = predictLegOrFlight(reader(), "UA900", null, null, now);
    expect(pooled.method).toBe("flight_history_smoothed");
    expect(pooled.n_observations).toBe(3);
  });

  test("a sighting equally near two legs logged on as many days goes to neither", () => {
    expect(predictLeg(reader(), "UA700", "DEN", "ORD")?.n_observations).toBe(2);
    expect(predictLeg(reader(), "UA700", "DEN", "MSP")?.n_observations).toBe(2);
  });

  test("one landing on a one-day pair doesn't outweigh more landings elsewhere", () => {
    expect(predictLeg(reader(), "UA3911", "MCO", "IAH")?.basis).toBe("leg_type_share");
    const { row, route } = both("MCO", "IAH", "UA3911");
    expect(row?.established).toBe(false);
    expect(route?.established).toBe(false);
  });

  test("a red-eye through flight counts each plane once, across local midnight", () => {
    // Three departures on two legs whose local dates differ: three, not six.
    const pooled = predictLegOrFlight(reader(), "UA800", null, null, now);
    expect(pooled.method).toBe("flight_history_smoothed");
    expect(pooled.n_observations).toBe(3);
  });

  test("the daily tally counts what the match made of each sighting", () => {
    const tally = sightingTally(reader(), now);
    expect(tally.wrong_class).toBeGreaterThanOrEqual(5 * 12 + 5);
    expect(tally.wrong_airport).toBeGreaterThanOrEqual(3 + 3);
    expect(tally.wrong_length).toBeGreaterThanOrEqual(3);
    expect(tally.tie).toBeGreaterThanOrEqual(5 * 2);
    expect(tally.one_day_unconfirmed).toBeGreaterThan(0);
    expect(tally.credited).toBeGreaterThanOrEqual(13 + 20 + 7);
    for (const k of Object.keys(tally)) expect(normalizeSightingOutcome(k)).toBe(k);
    expect(normalizeSightingOutcome("UA182")).toBe("other");
  });
});
