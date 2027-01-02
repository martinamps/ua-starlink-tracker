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
import { cacheFlightRoute } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { normalizeSightingOutcome } from "../src/observability/metrics";
import { formatOneDayLines } from "../src/scripts/odds-calibration";
import {
  type OneDayPair,
  predictLeg,
  predictLegOrFlight,
  predictRoute,
  routeBaseline,
  sightingTally,
  sightingTallySteps,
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
    // the feed never saw them land.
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
    // The route cache knows SFO-SEA too; the log's clock for it still decides.
    cacheFlightRoute(db, "UA950", "SFO", "SEA", Math.round(2.2 * 3600), now);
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

  test("departures seen leaving its origin, never landing, make a one-day pair regular", () => {
    // Twelve sightings on other days; the five placed at Houston anchor them.
    expect(predictLeg(reader(), "UA7", "IAH", "NRT")?.n_observations).toBe(13);
    const { row, route } = both("IAH", "NRT", "UA7");
    expect(row?.established).toBe(true);
    expect(route?.established).toBe(true);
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
    const leg = predictLeg(reader(), "UA3911", "MCO", "IAH");
    expect(leg?.basis).toBe("leg_type_share");
    expect(leg?.n_observations).toBe(1);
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

  test("the tally taken in steps is the tally, and stops on the way", () => {
    const whole: OneDayPair[] = [];
    const inSteps: OneDayPair[] = [];
    const tally = sightingTally(reader(), now, whole);
    const steps = sightingTallySteps(reader(), now, inSteps);
    let stops = 0;
    let step = steps.next();
    for (; !step.done; step = steps.next()) stops++;
    expect(step.value).toEqual(tally);
    expect(inSteps).toEqual(whole);
    // Before each of its two loads, and before the first numbers.
    expect(stops).toBeGreaterThanOrEqual(3);
  });
});

/**
 * Seen live on 14 Dec, the first day of the rule above: real daily United
 * routes the week's log caught once read "seen once". Their destinations are
 * fields the ADS-B feed rarely sees on the ground (Palmerola, Bogotá, Puerto
 * Vallarta, Jacksonville), so no landing ever confirmed them; Denver's and
 * Newark's departures were seen leaving, Houston's never: the feed loses
 * planes a few hundred feet above Houston (adsb.fi, 14 Dec: two United jets
 * on final last seen at 525 and 2,075 feet, none ever on the ground there).
 * Reno-San Francisco UA1954 is an A320 hop of its own (its San Francisco-
 * Columbus leg flies 737s): 50 minutes in the air on an 88-minute block on
 * 14 Dec, under the length floor then, so each day's sighting was dropped,
 * like every short hop's whose block is mostly taxiing. Shapes from the
 * live boards of 14 Dec.
 *
 * In December Houston-Puerto Vallarta UA1106 and Houston-Dallas UA4065 fly
 * only on Saturdays, each seen the Saturday before its logged one. The floor
 * before #743 dropped those sightings, which the feed holds for only part of
 * the flight, so both first read as numbers the schedule had moved off.
 * UA1108 and UA4067 keep that shape, with no recent sighting.
 */
describe("real daily routes the log caught once read regular, one-offs don't", () => {
  const now = unixNow();
  const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
  const at = (offsetDays: number, hourZ: number) =>
    dayStart + offsetDays * DAY_SEC + Math.round(hourZ * 3600);
  let db: Database;
  const reader = () => createReaderFactory(db)("UA");
  const MAINLINE = ["N801UA", "N802UA", "N803UA", "N804UA"];
  const EXPRESS = ["N501YX", "N502YX", "N503YX", "N504YX"];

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

  function seen(
    fn: string,
    tail: string,
    dep: number,
    hours: number,
    ends: { origin?: string; destination?: string; landedAfter?: number } = {}
  ) {
    db.query(
      `INSERT INTO adsb_flight_draws
         (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      fn,
      tail,
      dep,
      Math.round(dep + hours * 3600),
      ends.origin ?? null,
      ends.destination ?? null,
      ends.destination ? Math.round(dep + (ends.landedAfter ?? hours) * 3600 + 300) : null
    );
  }

  function both(o: string, d: string, fn: string) {
    const board = buildRouteFlightBoard(AIRLINES.UA, reader(), o, d, { nowSec: now });
    const row = board.flights.find((f) => f.flight_number === fn);
    const route = predictRoute(reader(), o, d).flights.find((f) => f.flight_number === fn);
    return { row, route };
  }

  type Daily = { flight: string; pair: [string, string]; hourZ: number; hours: number };
  /** Logged once; seen at that hour on thirteen other days, the last week's
   * leaving the origin, none ever landing. */
  const UNSEEN_LANDINGS: Daily[] = [
    { flight: "UA2010", pair: ["DEN", "PVR"], hourZ: 14.9, hours: 2.7 },
  ];
  /** Logged once; seen at that hour on thirteen other days, never on the
   * ground at either end. The route cache has held the pair since October. */
  const UNSEEN_ENDS: Daily[] = [
    { flight: "UA518", pair: ["IAH", "XPL"], hourZ: 15.5, hours: 2.75 },
    { flight: "UA205", pair: ["IAH", "BOG"], hourZ: 22.6, hours: 5 },
  ];
  /** Houston-Puerto Vallarta UA1106 as the live board shows it after #743: an
   * 8 AM flight beside the daily UA1622, seen about five days a week through
   * November (Thursday to Monday its last week), then on Saturdays only, 5 Dec
   * and 12 Dec, the day logged. Never placed; each seen for 80 minutes of its
   * 163-minute block, under the floor before #743 (98) and over the one now
   * (62). The route cache has held the pair since summer. */
  const UA1106: Daily = { flight: "UA1106", pair: ["IAH", "PVR"], hourZ: 14, hours: 163 / 60 };
  const UA1106_SEEN = [
    -9,
    ...Array.from({ length: 36 }, (_, i) => -14 - i).filter((k) => -k % 7 < 5),
  ];
  /** A number the schedule moved off the pair: seen daily eight weeks ago,
   * then on two days, the last eighteen days back; logged once since. */
  const UA1108: Daily = { flight: "UA1108", pair: ["IAH", "PVR"], hourZ: 14.1, hours: 2.6 };
  const UA1108_SEEN = [-56, -55, -54, -53, -52, -51, -50, -45, -18];
  /** The same shape with a route cache that can't vouch for the pair: it held
   * it only for one flight's two days in a plane's schedule; for weeks, but not
   * since the number moved to another route; for weeks, beside another leg of
   * the number out of Houston; or for weeks, but one sighting at that hour was
   * seen on the ground at another airport, and placement speaks first. */
  const UNVOUCHED: Array<Daily & { first: number; last: number; also?: [string, string] }> = [
    { flight: "UA1957", pair: ["IAH", "XPL"], hourZ: 15.5, hours: 2.75, first: -4, last: -2 },
    { flight: "UA1958", pair: ["IAH", "BOG"], hourZ: 22.6, hours: 5, first: -60, last: -20 },
    {
      flight: "UA1959",
      pair: ["IAH", "PVR"],
      hourZ: 14.1,
      hours: 2.6,
      first: -60,
      last: -2,
      also: ["IAH", "SJD"],
    },
    { flight: "UA1960", pair: ["IAH", "BOG"], hourZ: 22.6, hours: 5, first: -60, last: -2 },
  ];

  beforeAll(() => {
    db = makeFreshDb();
    for (const t of MAINLINE) addFleet(db, t, "negative", { aircraftType: "Boeing 737-924ER" });
    for (const t of EXPRESS) addFleet(db, t, "negative", { aircraftType: "Embraer ERJ-175" });

    for (const s of UNSEEN_LANDINGS) {
      log(s.flight, MAINLINE[0], at(-2, s.hourZ), s.pair, s.hours);
      for (let k = 1; k <= 14; k++) {
        if (k === 2) continue;
        const ends = k <= 7 ? { origin: s.pair[0] } : {};
        seen(s.flight, MAINLINE[k % 4], at(-k, s.hourZ) + 300, s.hours * 0.95, ends);
      }
    }
    const cached = (fn: string, pair: [string, string], hours: number, days: number[]) => {
      for (const d of days)
        cacheFlightRoute(db, fn, pair[0], pair[1], Math.round(hours * 3600), now + d * DAY_SEC);
    };
    for (const s of [...UNSEEN_ENDS, ...UNVOUCHED]) {
      log(s.flight, MAINLINE[0], at(-2, s.hourZ), s.pair, s.hours);
      for (let k = 1; k <= 14; k++) {
        if (k === 2) continue;
        const elsewhere = s.flight === "UA1960" && k === 9;
        seen(
          s.flight,
          MAINLINE[k % 4],
          at(-k, s.hourZ) + 300,
          s.hours * 0.95,
          elsewhere ? { origin: "HOU" } : {}
        );
      }
    }
    for (const s of UNSEEN_ENDS) cached(s.flight, s.pair, s.hours, [-70, -30, -2]);
    log(UA1106.flight, MAINLINE[0], at(-2, UA1106.hourZ), UA1106.pair, UA1106.hours);
    for (const k of UA1106_SEEN)
      seen(UA1106.flight, MAINLINE[-k % 4], at(k, UA1106.hourZ) + 1200, 80 / 60);
    cached(UA1106.flight, UA1106.pair, UA1106.hours, [-90, -60, -30, -2]);
    cached(UA1106.flight, ["IAH", "MTY"], 1.7, [-175]);
    log(UA1108.flight, MAINLINE[0], at(-2, UA1108.hourZ), UA1108.pair, UA1108.hours);
    for (const k of UA1108_SEEN)
      seen(UA1108.flight, MAINLINE[-k % 4], at(k, UA1108.hourZ) + 300, UA1108.hours * 0.95);
    cached(UA1108.flight, UA1108.pair, UA1108.hours, [-90, -60, -30, -2]);

    // The separate check's probes of #738. UA2301: Reno-San Francisco daily
    // until three weeks ago (draws from before placement), the number now San
    // Francisco-Columbus; flown back on Reno-San Francisco once, three days
    // ago, on a polled plane, which stamped the old cache row afresh. UA2312:
    // the same with the old draws placed at Reno and no cache at all.
    for (const fn of ["UA2301", "UA2312"]) {
      log(fn, MAINLINE[0], at(-3, 14.03), ["RNO", "SFO"], 1.3);
      for (const k of [1, 4, 5]) log(fn, MAINLINE[k % 4], at(-k, 18.83), ["SFO", "CMH"], 4.3);
      for (let k = 21; k <= 60; k++) {
        const ends = fn === "UA2312" && k % 2 ? { origin: "RNO" } : {};
        seen(fn, MAINLINE[k % 4], at(-k, 14) + 300, 1.25, ends);
      }
    }
    seen("UA2301", MAINLINE[0], at(-3, 14) + 300, 1.25, { origin: "RNO" });
    for (let k = 6; k <= 19; k++)
      seen("UA2301", MAINLINE[k % 4], at(-k, 18.83) + 300, 4.2, k % 2 ? { origin: "SFO" } : {});
    cached("UA2301", ["SFO", "CMH"], 4.3, [-18, -1]);
    cached("UA2301", ["RNO", "SFO"], 1.3, [-85, -60, -40, -21, -3]);
    // UA2307: the daily Houston-Palmerola leg only the log knows (three days),
    // Houston-San Pedro Sula once at nearly its hour, cached 40 days ago and on
    // its own day; the sightings, never placed, sit nearer San Pedro Sula's clock.
    for (const k of [1, 3, 4]) log("UA2307", MAINLINE[k % 4], at(-k, 15.4), ["IAH", "XPL"], 2.75);
    log("UA2307", MAINLINE[0], at(-2, 15.6), ["IAH", "SAP"], 2.4);
    for (let k = 5; k <= 18; k++) seen("UA2307", MAINLINE[k % 4], at(-k, 15.55), 2.6);
    cached("UA2307", ["IAH", "SAP"], 2.4, [-40, -2]);
    // UA2410: Houston-Palmerola's shape, the number also flying a weekly
    // Houston-Cancún five hours later that only the log knows: too far off by
    // the clock to be the leg its sightings flew.
    log("UA2410", MAINLINE[0], at(-2, 15.5), ["IAH", "XPL"], 2.75);
    for (let k = 1; k <= 14; k++)
      if (k !== 2) seen("UA2410", MAINLINE[k % 4], at(-k, 15.5) + 300, 2.75 * 0.95);
    cached("UA2410", ["IAH", "XPL"], 2.75, [-70, -30, -2]);
    log("UA2410", MAINLINE[1], at(-7, 20.5), ["IAH", "CUN"], 2.3);
    // UA2411: UA2307's one-off three hours after the daily Houston-Palmerola
    // leg only the log knows; two Palmerola departures 1.7 hours late sit
    // nearer the one-off's clock.
    for (const k of [1, 3, 4]) log("UA2411", MAINLINE[k % 4], at(-k, 15.6), ["IAH", "XPL"], 2.75);
    log("UA2411", MAINLINE[0], at(-2, 18.6), ["IAH", "SAP"], 2.4);
    for (let k = 5; k <= 18; k++)
      seen("UA2411", MAINLINE[k % 4], at(-k, k === 6 || k === 9 ? 17.3 : 15.65), 2.3);
    cached("UA2411", ["IAH", "SAP"], 2.4, [-40, -2]);
    // UA2420: Reno-San Francisco UA1954 as the feed showed it on 14 Dec, an
    // A320 hop at 6:02 AM Pacific up 50 minutes of its 88-minute block, logged
    // once; the number's San Francisco-Columbus leg leaves on other planes
    // five hours later. The sweep, every five minutes, sees 45 of them.
    log("UA2420", MAINLINE[2], at(-6, 14.03), ["RNO", "SFO"], 88 / 60);
    for (let k = 1; k <= 9; k++)
      log("UA2420", MAINLINE[(k + 1) % 4], at(-k, 18.85), ["SFO", "CMH"], 4.63);
    for (let k = 1; k <= 14; k++)
      if (k !== 6)
        seen("UA2420", MAINLINE[k % 4], at(-k, 14.42), 0.75, k <= 7 ? { origin: "RNO" } : {});
    // UA4421: Colorado Springs-Denver on E175s, logged on three days: 17
    // minutes up of a 71-minute block, 15 of them seen.
    for (const k of [1, 2, 3]) log("UA4421", EXPRESS[k % 4], at(-k, 13.5), ["COS", "DEN"], 71 / 60);
    for (let k = 4; k <= 13; k++) seen("UA4421", EXPRESS[k % 4], at(-k, 13.6), 0.25);
    for (const s of UNVOUCHED) {
      cached(s.flight, s.pair, s.hours, [s.first, s.last]);
      if (s.also) cached(s.flight, s.also, 2.4, [s.first, s.last]);
    }

    // UA1391: Palm Beach-Newark at 10:04 AM, logged on three days, then
    // Newark-Jacksonville at 2:55 PM, logged once, the plane changing at
    // Newark (on one plane the two legs would be one draw from Palm Beach).
    // Seen leaving at that hour on twelve other days, seven of them placed at
    // Newark; Jacksonville never saw one land.
    for (let k = 3; k <= 5; k++)
      log("UA1391", MAINLINE[k % 4], at(-k, 15.07), ["PBI", "EWR"], 2.75);
    log("UA1391", MAINLINE[1], at(-1, 19.92), ["EWR", "JAX"], 2.3);
    for (let k = 2; k <= 14; k++) {
      if (k >= 3 && k <= 5) continue;
      seen("UA1391", MAINLINE[k % 4], at(-k, 15.07) + 300, 2.6, k <= 9 ? { origin: "PBI" } : {});
    }
    for (let k = 2; k <= 13; k++)
      seen(
        "UA1391",
        MAINLINE[(k + 1) % 4],
        at(-k, 19.92) + 300,
        2.2,
        k <= 8 ? { origin: "EWR" } : {}
      );

    // UA1954 as first read: Reno-San Francisco at 6 AM, logged once, the plane
    // flying on to Pittsburgh under the same number; the log never held that leg, the route
    // cache does. Each day's draw spans both legs, 8.5 hours, its landing at
    // San Francisco unseen: longer than the hop, a turn and the hop again, so
    // only the Pittsburgh leg excuses it. UA1956 is the same with only the hop
    // in the cache.
    for (const fn of ["UA1954", "UA1956"]) {
      log(fn, MAINLINE[2], at(-6, 14.03), ["RNO", "SFO"], 1.3);
      for (let k = 1; k <= 14; k++) {
        if (k === 6) continue;
        seen(fn, MAINLINE[k % 4], at(-k, 14) + 300, 8.5, k <= 7 ? { origin: "RNO" } : {});
      }
      cacheFlightRoute(db, fn, "RNO", "SFO", Math.round(1.3 * 3600), now);
    }
    cacheFlightRoute(db, "UA1954", "SFO", "PIT", Math.round(4.9 * 3600), now);
    // Longer than the hop, the merge gap and the onward leg together, or too
    // long for the hop and too short for both legs and a turn: not this flight.
    seen("UA1954", MAINLINE[3], at(-15, 14) + 300, 14, { origin: "RNO" });
    seen("UA1954", MAINLINE[0], at(-16, 14) + 300, 3, { origin: "RNO" });

    // UA4065 as the live boards show it: Columbus-Houston on E175s at 11:36
    // AM Eastern every day but Saturday; on Saturdays Houston-Dallas at 9:46
    // AM Central, the slot UA2074 flies the other six days. That leg logged
    // on 12 Dec, seen on 5 Dec for 35 minutes of its 88 (the floor before
    // #743 dropped it), and, under the summer schedule, on 30 Sep and 21-23
    // Oct, never placed. Its sightings at the Columbus hour are the Columbus
    // departures, some nearer Houston-Dallas's clock; too long for that hop,
    // they stay Columbus's, though the route cache knows a leg of the number
    // leaving Dallas. UA4067 is the same without the 5 Dec sighting.
    for (const fn of ["UA4065", "UA4067"]) {
      for (const k of [1, 3, 4, 5, 6, 7, 8, 10])
        log(fn, EXPRESS[k % 4], at(-k, 16.6), ["CMH", "IAH"], 184 / 60);
      log(fn, EXPRESS[1], at(-2, 15.77), ["IAH", "DFW"], 88 / 60);
      for (let k = 11; k <= 24; k++) {
        if (k % 7 === 2) continue;
        const early = k % 2 === 0;
        seen(
          fn,
          EXPRESS[k % 4],
          at(-k, early ? 16.05 : 16.6),
          2.4,
          k <= 14 ? { origin: "CMH", destination: "IAH" } : {}
        );
      }
      cacheFlightRoute(db, fn, "DFW", "ORD", Math.round(2.3 * 3600), now);
      for (const k of [75, 54, 53, 52]) seen(fn, EXPRESS[k % 4], at(-k, 15.77) + 300, 1.05);
      for (const k of [75, 2])
        cacheFlightRoute(db, fn, "IAH", "DFW", Math.round((88 / 60) * 3600), now - k * DAY_SEC);
    }
    seen("UA4065", EXPRESS[1], at(-9, 15.77) + 900, 35 / 60);

    // UA1300: Chicago-Los Angeles once; at that hour its planes are seen
    // leaving Chicago six times, and the two seen landing landed in San
    // Francisco. More departures than landings elsewhere, but no landing there.
    log("UA1300", MAINLINE[0], at(-1, 18), ["ORD", "LAX"], 4.4);
    for (let k = 2; k <= 13; k++)
      seen(
        "UA1300",
        MAINLINE[k % 4],
        at(-k, 18) + 300,
        4.3,
        k <= 9 ? { origin: "ORD", ...(k <= 3 ? { destination: "SFO" } : {}) } : {}
      );

    // UA1340 flies Chicago-San Francisco daily at noon Central, logged on four
    // days; the fifth it diverted to Oakland, logged ten minutes later. Its
    // departures seen leaving Chicago fit both pairs and sit nearer Oakland's
    // clock; only those seen landing say where they went: San Francisco.
    for (const k of [1, 3, 4, 5]) log("UA1340", MAINLINE[k % 4], at(-k, 18), ["ORD", "SFO"], 4.5);
    log("UA1340", MAINLINE[2], at(-2, 18.17), ["ORD", "OAK"], 4.6);
    for (let k = 6; k <= 25; k++) {
      const placed = [
        { origin: "ORD" },
        { origin: "ORD", destination: "SFO" },
        { origin: "ORD", destination: "SFO" },
        { destination: "SFO" },
        {},
      ][k % 5];
      seen("UA1340", MAINLINE[k % 4], at(-k, 18.25), 4.4, placed);
    }

    // UA3925: Sarasota-Tampa once, a half hour; at that hour its planes fly
    // 90 minutes from Sarasota to Atlanta, a leg the log never caught. The
    // route cache knows a leg of the number out of Tampa, but a 90-minute
    // draw is too short for the hop, a turn and that leg.
    log("UA3925", EXPRESS[0], at(-1, 21), ["SRQ", "TPA"], 0.5);
    for (let k = 2; k <= 21; k++) {
      const placed = [
        { origin: "SRQ" },
        { origin: "SRQ", destination: "ATL" },
        { origin: "SRQ", destination: "ATL" },
        { destination: "ATL" },
        {},
      ][k % 5];
      seen("UA3925", EXPRESS[k % 4], at(-k, 21.17), 1.5, placed);
    }
    cacheFlightRoute(db, "UA3925", "TPA", "IAH", Math.round(2.4 * 3600), now);

    // UA1320: Orlando-Newark once; at that hour its planes are seen leaving
    // Fort Lauderdale, the number's everyday leg the log never caught, and
    // once leaving Orlando.
    log("UA1320", MAINLINE[0], at(-1, 13), ["MCO", "EWR"], 2.5);
    for (let k = 2; k <= 13; k++)
      seen(
        "UA1320",
        MAINLINE[k % 4],
        at(-k, 13) + 300,
        2.6,
        k === 2 ? { origin: "MCO" } : k <= 9 ? { origin: "FLL" } : {}
      );

    // UA1330: Denver-Las Vegas once, a charter. Its own departure that day was
    // seen leaving Denver; nothing at that hour on other days was placed.
    log("UA1330", MAINLINE[1], at(-1, 16), ["DEN", "LAS"], 2);
    seen("UA1330", MAINLINE[1], at(-1, 16) + 300, 1.9, { origin: "DEN" });
    for (let k = 2; k <= 10; k++) seen("UA1330", MAINLINE[k % 4], at(-k, 16) + 300, 1.9);

    // UA2110, UA2112, UA2114: UA1340's shape, but the daily Chicago-San
    // Francisco flight flies on to Los Angeles under the same number, so each
    // day's draw spans both legs, its San Francisco landing unseen. For the
    // diversion a leg known out of Oakland excuses that length: on UA2110 the
    // route cache's, on UA2112 the log's. Nothing anywhere knows the daily
    // flight's Los Angeles leg, so only the diversion is timed for its draws,
    // which can't say that the day it went to Oakland was more than a
    // diversion. UA2114's cache knows the Los Angeles leg too.
    for (const fn of ["UA2110", "UA2112", "UA2114"]) {
      for (const k of [1, 3, 4, 5]) log(fn, MAINLINE[k % 4], at(-k, 18), ["ORD", "SFO"], 4.5);
      log(fn, MAINLINE[2], at(-2, 18.17), ["ORD", "OAK"], 4.6);
      for (let k = 6; k <= 45; k++)
        seen(fn, MAINLINE[k % 4], at(-k, 18.25), 7.4, k % 3 === 0 ? {} : { origin: "ORD" });
    }
    cacheFlightRoute(db, "UA2110", "OAK", "SFO", Math.round(0.75 * 3600), now);
    log("UA2112", MAINLINE[2], at(-2, 23.6), ["OAK", "SFO"], 0.75);
    cacheFlightRoute(db, "UA2114", "OAK", "SFO", Math.round(0.75 * 3600), now);
    cacheFlightRoute(db, "UA2114", "SFO", "LAX", Math.round(1.5 * 3600), now);
  });

  test("a daily flight to a field the feed can't see on the ground reads regular", () => {
    for (const s of UNSEEN_LANDINGS) {
      const [o, d] = s.pair;
      const route = `${s.flight} ${o}-${d}`;
      const leg = predictLeg(reader(), s.flight, o, d);
      expect(leg?.basis, route).toBe("leg_history");
      expect(leg?.n_observations, route).toBe(14);
      const { row, route: answer } = both(o, d, s.flight);
      expect(row?.established, route).toBe(true);
      expect(row?.basis, route).toBe("flight_history");
      expect(answer?.established, route).toBe(true);
      expect(routeBaseline(reader(), o, d)?.established, route).toBe(true);
    }
  });

  test("a daily flight never seen on the ground at either end reads regular on the route cache", () => {
    for (const s of UNSEEN_ENDS) {
      const [o, d] = s.pair;
      const route = `${s.flight} ${o}-${d}`;
      const leg = predictLeg(reader(), s.flight, o, d);
      expect(leg?.basis, route).toBe("leg_history");
      expect(leg?.n_observations, route).toBe(14);
      const { row, route: answer } = both(o, d, s.flight);
      expect(row?.established, route).toBe(true);
      expect(row?.basis, route).toBe("flight_history");
      expect(answer?.established, route).toBe(true);
      expect(routeBaseline(reader(), o, d)?.established, route).toBe(true);
    }
  });

  test("a route cache that can't vouch for the pair leaves it seen once", () => {
    for (const s of UNVOUCHED) oneOff(s.flight, s.pair[0], s.pair[1]);
  });

  test("a pair the schedule moved off reads seen once, cache or placement", () => {
    oneOff(UA1108.flight, UA1108.pair[0], UA1108.pair[1]);
    oneOff("UA2301", "RNO", "SFO");
    oneOff("UA2312", "RNO", "SFO");
    // The number's everyday leg keeps its own.
    expect(both("SFO", "CMH", "UA2301").row?.established).toBe(true);
  });

  test("a Saturday flight seen the Saturday before its logged one reads regular on the route cache", () => {
    const leg = predictLeg(reader(), UA1106.flight, "IAH", "PVR");
    expect(leg?.basis).toBe("leg_history");
    expect(leg?.n_observations).toBe(1 + UA1106_SEEN.length);
    const { row, route } = both("IAH", "PVR", UA1106.flight);
    expect(row?.established).toBe(true);
    expect(row?.basis).toBe("flight_history");
    expect(route?.established).toBe(true);
  });

  test("a leg only the log knows out of the same airport keeps a one-off seen once", () => {
    oneOff("UA2307", "IAH", "SAP");
  });

  test("a leg out of the same airport whose late departures reach a one-off's hour keeps it seen once", () => {
    oneOff("UA2411", "IAH", "SAP");
  });

  test("a leg out of the same airport hours off by the clock leaves a daily route regular", () => {
    const leg = predictLeg(reader(), "UA2410", "IAH", "XPL");
    expect(leg?.basis).toBe("leg_history");
    expect(leg?.n_observations).toBe(14);
    const { row, route } = both("IAH", "XPL", "UA2410");
    expect(row?.established).toBe(true);
    expect(route?.established).toBe(true);
  });

  test("a short hop's sightings count though much of its block is spent taxiing", () => {
    const leg = predictLeg(reader(), "UA2420", "RNO", "SFO");
    expect(leg?.basis).toBe("leg_history");
    expect(leg?.n_observations).toBe(14);
    const { row, route } = both("RNO", "SFO", "UA2420");
    expect(row?.established).toBe(true);
    expect(route?.established).toBe(true);
    expect(both("SFO", "CMH", "UA2420").row?.established).toBe(true);
    // Logged on three days, the hop keeps its ten other days' sightings.
    expect(predictLeg(reader(), "UA4421", "COS", "DEN")?.n_observations).toBe(13);
  });

  test("the daily tally names each one-day pair and what confirmed it", () => {
    const pairs: OneDayPair[] = [];
    sightingTally(reader(), now, pairs);
    const of = (fn: string) => pairs.find((p) => p.flight_number === fn);
    for (const s of UNSEEN_ENDS) {
      expect(of(s.flight), s.flight).toMatchObject({ pair: s.pair.join("-"), by: "cache" });
      expect(of(s.flight)?.placed, s.flight).toBe(0);
    }
    expect(of("UA2010")?.by).toBe("placement");
    expect(of("UA2420")).toMatchObject({ by: "placement", wrong_length: 0 });
    for (const s of UNVOUCHED) expect(of(s.flight)?.by, s.flight).toBeNull();
    expect(of("UA1960")?.placed).toBe(1);
    for (const fn of ["UA1106", "UA4065"]) {
      expect(of(fn), fn).toMatchObject({ by: "cache", placed: 0 });
      expect(of(fn)?.recent, fn).toBeGreaterThan(0);
    }
    for (const fn of ["UA4065", "UA4067"]) expect(of(fn)?.wrong_length, fn).toBeGreaterThan(0);
    for (const fn of ["UA1108", "UA4067", "UA2301", "UA2312"]) {
      expect(of(fn)?.by, fn).toBeNull();
      expect(of(fn)?.recent, fn).toBe(0);
      expect(of(fn)?.sightings, fn).toBeGreaterThan(0);
    }
    // Its oldest sighting, 14 days back at 15:35Z, leaves the 14-day window
    // once today's clock passes 15:35Z.
    const oldestIn = at(-14, 15.5) + 300 >= now - 14 * DAY_SEC ? 1 : 0;
    expect(of("UA518")?.recent).toBe(12 + oldestIn);
    // Pairs logged on two or more days never reach the gate.
    expect(pairs.some((p) => p.pair === "CMH-IAH")).toBe(false);

    const lines = formatOneDayLines("UA", pairs);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(
      /^odds-calibration-one-day UA pairs=\d+ placement=\d+ cache=\d+ unconfirmed=\d+ sightings_unconfirmed=\d+$/
    );
    expect(lines[1]).toContain("UA518 IAH-XPL n=");
    expect(lines[2]).toContain("UA1960 IAH-BOG n=");
    expect(lines[1]).toContain("UA1106 IAH-PVR n=");
    expect(lines[2]).toMatch(/UA1108 IAH-PVR n=\d+ here=0\/0 elsewhere=0\/0 placed=0 recent=0 /);
    expect(formatOneDayLines("UA", [])[1]).toBe("odds-calibration-one-day UA cache: none");
  });

  test("the second leg of a number reads regular from its own departures", () => {
    const leg = predictLeg(reader(), "UA1391", "EWR", "JAX");
    expect(leg?.basis).toBe("leg_history");
    expect(leg?.n_observations).toBe(13);
    const { row, route } = both("EWR", "JAX", "UA1391");
    expect(row?.established).toBe(true);
    expect(route?.established).toBe(true);
    // Its first leg keeps its own: three logged days and ten sightings.
    expect(predictLeg(reader(), "UA1391", "PBI", "EWR")?.n_observations).toBe(13);
    expect(both("PBI", "EWR", "UA1391").row?.established).toBe(true);
  });

  test("a through flight's draw counts on its first leg when the cache knows the next", () => {
    const leg = predictLeg(reader(), "UA1954", "RNO", "SFO");
    expect(leg?.basis).toBe("leg_history");
    // The logged day and thirteen days of draws; not the 14-hour one.
    expect(leg?.n_observations).toBe(14);
    const { row, route } = both("RNO", "SFO", "UA1954");
    expect(row?.established).toBe(true);
    expect(route?.established).toBe(true);
    // No leg known out of San Francisco: 8.5 hours is too long for the hop.
    expect(predictLeg(reader(), "UA1956", "RNO", "SFO")?.basis).toBe("leg_type_share");
    expect(predictLeg(reader(), "UA1956", "RNO", "SFO")?.n_observations).toBe(1);
    expect(both("RNO", "SFO", "UA1956").row?.established).toBe(false);
  });

  test("Houston-Dallas UA4065 reads regular from its last Saturday, seen once without it", () => {
    const leg = predictLeg(reader(), "UA4065", "IAH", "DFW");
    expect(leg?.basis).toBe("leg_history");
    // Its logged day, 5 Dec, 21-23 Oct and 30 Sep.
    expect(leg?.n_observations).toBe(6);
    const { row, route } = both("IAH", "DFW", "UA4065");
    expect(row?.established).toBe(true);
    expect(row?.basis).toBe("flight_history");
    expect(route?.established).toBe(true);
    oneOff("UA4067", "IAH", "DFW");
    expect(both("IAH", "DFW", "UA4067").row?.basis).toBe("aircraft_type");
    for (const fn of ["UA4065", "UA4067"]) {
      // Eight logged days and all twelve sightings, the early ones included.
      expect(predictLeg(reader(), fn, "CMH", "IAH")?.n_observations, fn).toBe(20);
      expect(both("CMH", "IAH", fn).row?.established, fn).toBe(true);
    }
  });

  /** A one-day pair that reads "seen once": its logged day alone, everywhere. */
  function oneOff(fn: string, o: string, d: string) {
    const leg = predictLeg(reader(), fn, o, d);
    expect(leg?.basis, fn).toBe("leg_type_share");
    expect(leg?.n_observations, fn).toBe(1);
    const { row, route } = both(o, d, fn);
    expect(row?.established, fn).toBe(false);
    expect(row?.n_observations, fn).toBe(1);
    expect(route?.established, fn).toBe(false);
  }

  test("seen leaving the origin, but landing only elsewhere at that hour, stays one-off", () => {
    oneOff("UA1300", "ORD", "LAX");
  });

  test("more seen leaving another airport at that hour than its origin stays one-off", () => {
    oneOff("UA1320", "MCO", "EWR");
  });

  test("its own logged departure seen leaving doesn't confirm a one-day pair", () => {
    oneOff("UA1330", "DEN", "LAS");
  });

  test("a diversion off a daily leg from the same airport stays one-off", () => {
    oneOff("UA1340", "ORD", "OAK");
    expect(both("ORD", "SFO", "UA1340").row?.established).toBe(true);
  });

  test("a flight too short for the hop, a turn and a cached leg isn't a through flight", () => {
    oneOff("UA3925", "SRQ", "TPA");
  });

  test("a diversion beside a through flight whose next leg nothing knows stays one-off", () => {
    for (const fn of ["UA2110", "UA2112", "UA2114"]) {
      oneOff(fn, "ORD", "OAK");
      expect(both("ORD", "SFO", fn).row?.established, fn).toBe(true);
    }
  });
});

/** A sighting fits any leg within two hours of it, so a leg of the number out
 * of the same airport up to four hours off can share a one-day pair's
 * sightings, and one farther off can't. #741 set that bound; these hold it at
 * exactly four hours, either side of the leg and across midnight. */
describe("a same-airport leg blocks a one-day pair's cache check up to exactly four hours off", () => {
  const now = unixNow();
  const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
  const H = 3600;
  let db: Database;
  const reader = () => createReaderFactory(db)("UA");
  const MAINLINE = ["N811UA", "N812UA", "N813UA", "N814UA"];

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

  /** Daily Houston-Palmerola at `clock` seconds past 00:00Z, logged once two
   * days back and seen on the other thirteen days, never on the ground; the
   * route cache has held it since October. The number's Houston-Cancún leg,
   * only the log knows, left a week back `offset` seconds off that clock. */
  type Twin = { flight: string; clock: number; offset: number; blocks: boolean };
  const TWINS: Twin[] = [
    { flight: "UA2451", clock: 15.5 * H, offset: 4 * H, blocks: true },
    { flight: "UA2452", clock: 15.5 * H, offset: 4 * H + 60, blocks: false },
    { flight: "UA2453", clock: 15.5 * H, offset: -4 * H, blocks: true },
    { flight: "UA2454", clock: 15.5 * H, offset: -4 * H - 60, blocks: false },
    // 23:30Z and 03:30Z the next morning.
    { flight: "UA2455", clock: 23.5 * H, offset: 4 * H, blocks: true },
    { flight: "UA2456", clock: 23.5 * H, offset: 4 * H + 60, blocks: false },
    // 01:00Z and 21:00Z the evening before.
    { flight: "UA2457", clock: 1 * H, offset: -4 * H, blocks: true },
    { flight: "UA2458", clock: 1 * H, offset: -4 * H - 60, blocks: false },
  ];

  beforeAll(() => {
    db = makeFreshDb();
    for (const t of MAINLINE) addFleet(db, t, "negative", { aircraftType: "Boeing 737-924ER" });
    for (const s of TWINS) {
      const at = (offsetDays: number) => dayStart + offsetDays * DAY_SEC + s.clock;
      log(s.flight, MAINLINE[0], at(-2), ["IAH", "XPL"], 2.75);
      for (let k = 1; k <= 14; k++) {
        if (k === 2) continue;
        const dep = at(-k) + 300;
        db.query(
          `INSERT INTO adsb_flight_draws
             (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
           VALUES (?, ?, ?, ?, NULL, NULL, NULL)`
        ).run(s.flight, MAINLINE[k % 4], dep, Math.round(dep + 2.75 * 0.95 * H));
      }
      for (const d of [-70, -30, -2])
        cacheFlightRoute(db, s.flight, "IAH", "XPL", Math.round(2.75 * H), now + d * DAY_SEC);
      log(s.flight, MAINLINE[1], at(-7) + s.offset, ["IAH", "CUN"], 2.3);
    }
  });

  test("each pair differs only in its twin: the same sightings, none placed", () => {
    const pairs: OneDayPair[] = [];
    sightingTally(reader(), now, pairs);
    for (const s of TWINS) {
      const p = pairs.find((x) => x.flight_number === s.flight && x.pair === "IAH-XPL");
      expect(p?.placed, s.flight).toBe(0);
      expect(p?.sightings, s.flight).toBeGreaterThan(0);
      expect(p?.recent, s.flight).toBeGreaterThan(0);
      expect(p?.by, s.flight).toBe(s.blocks ? null : "cache");
    }
  });

  test.each(TWINS.map((s) => [s.flight, s] as const))(
    "%s reads as its twin's distance says, on the board, in route answers and per leg",
    (_, s) => {
      const board = buildRouteFlightBoard(AIRLINES.UA, reader(), "IAH", "XPL", { nowSec: now });
      const row = board.flights.find((f) => f.flight_number === s.flight);
      const route = predictRoute(reader(), "IAH", "XPL").flights.find(
        (f) => f.flight_number === s.flight
      );
      const leg = predictLeg(reader(), s.flight, "IAH", "XPL");
      expect(row?.established).toBe(!s.blocks);
      expect(route?.established).toBe(!s.blocks);
      expect(leg?.basis).toBe(s.blocks ? "leg_type_share" : "leg_history");
      if (s.blocks) expect(leg?.n_observations).toBe(1);
      else expect(leg?.n_observations).toBeGreaterThan(1);
    }
  );
});
