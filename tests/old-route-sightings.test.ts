/**
 * A schedule change moves a number to new routes at the hours it flew the old
 * ones, and a sighting carries an hour, not a route. Seen live on 15 Dec, after
 * the length floor stopped dropping them (#743): Newark-Jacksonville UA3509,
 * flown on Saturdays since 5 Dec, counted 40 sightings, 38 of them five a week
 * up to 24 Oct, when the number flew Chicago-Ottawa and Bangor-Chicago;
 * Richmond-Chicago UA5281 counted 31 the same way (Houston-León until 24 Oct),
 * Bozeman-San Francisco UA5476 41 (Denver-Kalispell). A sighting from before
 * the route cache held the pair for the number, while it held a route the
 * number has since left, is that route's. Pinned here on a seeded database.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { stampCachedRoutesFromDraws } from "../src/database/adsb-flight-draws";
import { departureLocalDate } from "../src/database/assignment-log";
import { cacheFlightRoute } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, DEPARTURE_WINDOW_SEC, unixNow } from "../src/database/sql/windows";
import { formatOneDayLines } from "../src/scripts/odds-calibration";
import {
  type OneDayPair,
  oldRouteTest,
  predictLeg,
  predictLegDraws,
  predictRoute,
  sightingTally,
} from "../src/scripts/starlink-predictor";
import { addFleet, addPlane, makeFreshDb } from "./helpers";

describe("an old route's sightings don't count on the number's new leg", () => {
  const now = unixNow();
  const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
  const at = (offsetDays: number, hourZ: number) =>
    dayStart + offsetDays * DAY_SEC + Math.round(hourZ * 3600);
  let db: Database;
  const reader = () => createReaderFactory(db)("UA");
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

  function seen(fn: string, tail: string, dep: number, hours: number, origin?: string) {
    db.query(
      `INSERT INTO adsb_flight_draws
         (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL)`
    ).run(fn, tail, dep, Math.round(dep + hours * 3600), origin ?? null);
  }

  /** The route cache holding the pair for the number, first and last on these days. */
  function cached(fn: string, pair: [string, string], hours: number, days: [number, number]) {
    for (const d of days)
      cacheFlightRoute(db, fn, pair[0], pair[1], Math.round(hours * 3600), now + d * DAY_SEC);
  }

  function both(o: string, d: string, fn: string) {
    const board = buildRouteFlightBoard(AIRLINES.UA, reader(), o, d, { nowSec: now });
    const row = board.flights.find((f) => f.flight_number === fn);
    const route = predictRoute(reader(), o, d).flights.find((f) => f.flight_number === fn);
    return { row, route };
  }

  /** Fifty-two days back: the last day of the old schedule (24 Oct seen from 15 Dec). */
  const LAST_OLD = -52;
  /** Five days a week of the old schedule's last five weeks, at `hourZ`. */
  const OLD_DAYS = Array.from({ length: 35 }, (_, i) => LAST_OLD - i).filter(
    (k) => -k % 7 !== 3 && -k % 7 !== 4
  );

  /** Newark-Jacksonville as UA3509 flies it: Saturdays at 3:08 PM Eastern on
   * E175s, logged once, seen the Saturday before leaving Newark. The number's
   * daily Newark-Detroit leaves at 8:25 AM. Until 24 Oct it flew Chicago-Ottawa
   * and Bangor-Chicago; at the new leg's hour the feed saw it five days a week,
   * never on the ground, each up 80 minutes: under the old floor for a 2.3-hour
   * block, over #743's. */
  const NEW_WEEKLY = { flight: "UA3591", pair: ["EWR", "JAX"] as [string, string], hourZ: 20.13 };
  /** Richmond-Chicago as UA5281 flies it: Sundays, logged once, its Sunday
   * before seen leaving Richmond; Houston-León until 24 Oct. */
  const NEW_SUNDAY = { flight: "UA5291", pair: ["RIC", "ORD"] as [string, string], hourZ: 17.42 };
  /** A daily leg that began in December, its hour empty since the old route
   * ended on 24 Oct, logged on five days: its own sightings count, the old route's don't. */
  const NEW_DAILY = { flight: "UA5481", pair: ["BZN", "SFO"] as [string, string], hourZ: 14 };

  beforeAll(() => {
    db = makeFreshDb();
    for (const [i, t] of EXPRESS.entries()) {
      if (i < 3) addPlane(db, t, "Starlink", { aircraft: "Embraer 175" });
      addFleet(db, t, i < 3 ? "confirmed" : "negative", { aircraftType: "Embraer ERJ-175" });
    }

    // UA3591, Newark-Jacksonville.
    log(NEW_WEEKLY.flight, EXPRESS[0], at(-3, NEW_WEEKLY.hourZ), NEW_WEEKLY.pair, 2.3);
    for (let k = 1; k <= 6; k++)
      log(NEW_WEEKLY.flight, EXPRESS[k % 4], at(-k, 13.42), ["EWR", "DTW"], 1.9);
    seen(NEW_WEEKLY.flight, EXPRESS[1], at(-10, NEW_WEEKLY.hourZ) + 300, 1.9, "EWR");
    for (const k of OLD_DAYS)
      seen(NEW_WEEKLY.flight, EXPRESS[-k % 3], at(k, NEW_WEEKLY.hourZ) + 600, 80 / 60);
    cached(NEW_WEEKLY.flight, NEW_WEEKLY.pair, 2.3, [-12, -2]);
    cached(NEW_WEEKLY.flight, ["EWR", "DTW"], 1.9, [-50, -1]);
    cached(NEW_WEEKLY.flight, ["ORD", "YOW"], 2.35, [-200, LAST_OLD - 1]);
    cached(NEW_WEEKLY.flight, ["BGR", "ORD"], 3.1, [-200, LAST_OLD - 1]);

    // UA5291, Richmond-Chicago.
    log(NEW_SUNDAY.flight, EXPRESS[2], at(-2, NEW_SUNDAY.hourZ), NEW_SUNDAY.pair, 2.0);
    seen(NEW_SUNDAY.flight, EXPRESS[0], at(-9, NEW_SUNDAY.hourZ) + 300, 1.7, "RIC");
    for (const k of OLD_DAYS)
      seen(NEW_SUNDAY.flight, EXPRESS[-k % 3], at(k, NEW_SUNDAY.hourZ) + 600, 1.1);
    cached(NEW_SUNDAY.flight, NEW_SUNDAY.pair, 2.0, [-11, -1]);
    cached(NEW_SUNDAY.flight, ["IAH", "BJX"], 2.25, [-200, LAST_OLD - 1]);

    // UA5481, Bozeman-San Francisco daily since 1 Dec; Denver-Kalispell to 24 Oct.
    for (let k = 1; k <= 5; k++)
      log(NEW_DAILY.flight, EXPRESS[k % 3], at(-k, NEW_DAILY.hourZ), NEW_DAILY.pair, 2.8);
    for (let k = 6; k <= 14; k++)
      seen(NEW_DAILY.flight, EXPRESS[k % 3], at(-k, NEW_DAILY.hourZ) + 300, 2.3, "BZN");
    for (const k of OLD_DAYS) seen(NEW_DAILY.flight, EXPRESS[3], at(k, NEW_DAILY.hourZ) + 600, 2.1);
    cached(NEW_DAILY.flight, NEW_DAILY.pair, 2.8, [-16, -1]);
    cached(NEW_DAILY.flight, ["DEN", "FCA"], 2.4, [-200, LAST_OLD - 1]);

    // UA3601: an Express number seen at 11 AM UTC every day for two months, on
    // planes without Starlink the cache's polls never see, so the cache first
    // held its Houston-Austin hop five days ago; it also flew Houston-Tulsa,
    // dropped twenty days ago. The hour never went quiet: all of it counts.
    for (let k = 1; k <= 3; k++) log("UA3601", EXPRESS[0], at(-k, 11), ["IAH", "AUS"], 1.0);
    for (let k = 4; k <= 60; k++) seen("UA3601", EXPRESS[3], at(-k, 11) + 300, 0.6);
    cached("UA3601", ["IAH", "AUS"], 1.0, [-5, -1]);
    cached("UA3601", ["IAH", "TUL"], 1.6, [-200, -20]);

    // UA4071: Houston-Dallas in October and again on Saturdays from December
    // (UA4065 on 14 Dec), the cache holding it since September, beside an old
    // route it left: October's sightings are the pair's own.
    log("UA4071", EXPRESS[0], at(-3, 13), ["IAH", "DFW"], 1.4);
    seen("UA4071", EXPRESS[1], at(-10, 13) + 300, 0.9, "IAH");
    for (const k of OLD_DAYS) seen("UA4071", EXPRESS[-k % 3], at(k, 13) + 300, 0.9);
    cached("UA4071", ["IAH", "DFW"], 1.4, [-88, -2]);
    cached("UA4071", ["IAH", "OKC"], 1.5, [-200, LAST_OLD - 1]);

    // UA3593: UA3591's shape, but the number still flies Chicago-Ottawa: its
    // first stamp on the pair alone says nothing of which route a sighting flew.
    log("UA3593", EXPRESS[0], at(-3, NEW_WEEKLY.hourZ), NEW_WEEKLY.pair, 2.3);
    seen("UA3593", EXPRESS[1], at(-10, NEW_WEEKLY.hourZ) + 300, 1.9, "EWR");
    for (const k of OLD_DAYS)
      seen("UA3593", EXPRESS[-k % 3], at(k, NEW_WEEKLY.hourZ) + 600, 80 / 60);
    cached("UA3593", NEW_WEEKLY.pair, 2.3, [-12, -2]);
    cached("UA3593", ["ORD", "YOW"], 2.35, [-200, -1]);

    // UA3595: UA3591's shape with no cache row for the pair: nothing to date.
    log("UA3595", EXPRESS[0], at(-3, NEW_WEEKLY.hourZ), NEW_WEEKLY.pair, 2.3);
    seen("UA3595", EXPRESS[1], at(-10, NEW_WEEKLY.hourZ) + 300, 1.9, "EWR");
    for (const k of OLD_DAYS)
      seen("UA3595", EXPRESS[-k % 3], at(k, NEW_WEEKLY.hourZ) + 600, 80 / 60);
    cached("UA3595", ["ORD", "YOW"], 2.35, [-200, LAST_OLD - 1]);

    // UA3597: UA3591's shape, but each old sighting was seen leaving Newark:
    // not Chicago-Ottawa. UA3599: the number left Chicago-San Francisco, a
    // 4.6-hour leg; an 80-minute sighting is too short to have been it.
    for (const fn of ["UA3597", "UA3599"]) {
      log(fn, EXPRESS[0], at(-3, NEW_WEEKLY.hourZ), NEW_WEEKLY.pair, 2.3);
      seen(fn, EXPRESS[1], at(-10, NEW_WEEKLY.hourZ) + 300, 1.9, "EWR");
      for (const k of OLD_DAYS)
        seen(
          fn,
          EXPRESS[-k % 3],
          at(k, NEW_WEEKLY.hourZ) + 600,
          80 / 60,
          fn === "UA3597" ? "EWR" : undefined
        );
      cached(fn, NEW_WEEKLY.pair, 2.3, [-12, -2]);
    }
    cached("UA3597", ["ORD", "YOW"], 2.35, [-200, LAST_OLD - 1]);
    cached("UA3599", ["ORD", "SFO"], 4.6, [-200, LAST_OLD - 1]);
  });

  test("a new weekly leg counts its own two flights, not the old route's", () => {
    for (const s of [NEW_WEEKLY, NEW_SUNDAY]) {
      const leg = predictLeg(reader(), s.flight, ...s.pair);
      expect(leg?.n_observations, s.flight).toBe(2);
      // Two departures are under the history's floor of three: the leg reads
      // "seen once" as it did before #743, until a third week.
      expect(leg?.basis, s.flight).toBe("leg_type_share");
      const { row, route } = both(...s.pair, s.flight);
      expect(row?.established, s.flight).toBe(false);
      expect(route?.established, s.flight).toBe(false);
      expect(row?.n_observations, s.flight).toBe(2);
    }
  });

  test("a new daily leg keeps its own sightings and drops the old route's", () => {
    const leg = predictLeg(reader(), NEW_DAILY.flight, ...NEW_DAILY.pair);
    expect(leg?.basis).toBe("leg_history");
    // Five logged days and nine sightings since 1 Dec, all on Starlink planes;
    // none of the old schedule's, on one without it, at that hour.
    expect(leg?.n_observations).toBe(14);
    const draws = predictLegDraws(reader(), NEW_DAILY.flight, ...NEW_DAILY.pair) ?? [];
    expect(draws.filter((d) => d.tail === EXPRESS[3])).toEqual([]);
    expect(both(...NEW_DAILY.pair, NEW_DAILY.flight).row?.established).toBe(true);
  });

  test("an hour that never went quiet keeps its sightings from before the stamp", () => {
    expect(predictLeg(reader(), "UA3601", "IAH", "AUS")?.n_observations).toBe(60);
  });

  test("a pair the cache held before the old route ended keeps those sightings", () => {
    const leg = predictLeg(reader(), "UA4071", "IAH", "DFW");
    expect(leg?.basis).toBe("leg_history");
    expect(leg?.n_observations).toBe(2 + OLD_DAYS.length);
  });

  test("with no route left behind, or no stamp on the pair, nothing is dropped", () => {
    for (const fn of ["UA3593", "UA3595"]) {
      expect(predictLeg(reader(), fn, ...NEW_WEEKLY.pair)?.n_observations, fn).toBe(
        2 + OLD_DAYS.length
      );
    }
  });

  test("a sighting the old route can't have been still counts", () => {
    // Seen leaving the leg's own airport, or too short for the route left.
    for (const fn of ["UA3597", "UA3599"]) {
      expect(predictLeg(reader(), fn, ...NEW_WEEKLY.pair)?.n_observations, fn).toBe(
        2 + OLD_DAYS.length
      );
    }
  });

  test("the route cache's ADS-B re-stamp of the pair moves nothing", () => {
    // #750 moves a held pair's last_seen_at, never its first, when the sweep
    // sees the number fly it ground to ground: here a landing at Jacksonville
    // an hour ago.
    const fresh = makeFreshDb();
    const fn = NEW_WEEKLY.flight;
    for (const d of [-12, -2])
      cacheFlightRoute(fresh, fn, "EWR", "JAX", Math.round(2.3 * 3600), now + d * DAY_SEC);
    for (const d of [-200, LAST_OLD - 1])
      cacheFlightRoute(fresh, fn, "ORD", "YOW", Math.round(2.35 * 3600), now + d * DAY_SEC);
    fresh
      .query(
        `INSERT INTO adsb_flight_draws
           (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
         VALUES (?, ?, ?, ?, 'EWR', 'JAX', ?)`
      )
      .run(fn, EXPRESS[0], now - 3 * 3600, now - 3600, now - 3600);
    expect(stampCachedRoutesFromDraws(fresh, now)).toBe(1);
    const cache = createReaderFactory(fresh)("UA").getCachedFlightRoutes(fn, now - 90 * DAY_SEC);
    const pair = cache.find((r) => r.origin === "EWR" && r.destination === "JAX");
    expect(pair?.last_seen_at).toBe(now - 3600);
    expect(pair?.first_seen_at).toBe(now - 12 * DAY_SEC);

    const old = oldRouteTest(cache, "EWR-JAX", now, []);
    // A sighting at the hour after the old route ended says it wasn't all the
    // number flew then.
    expect(oldRouteTest(cache, "EWR-JAX", now, [now - 30 * DAY_SEC])).toBeNull();
    const at80 = (t: number) => ({ t, origin: null, destination: null, airborne: 80 * 60 });
    for (const k of OLD_DAYS)
      expect(old?.(at80(at(k, NEW_WEEKLY.hourZ) + 600)), String(k)).toBe(true);
    // Its own Saturday flights, and days after the old route's last: none is
    // the old route's.
    for (const k of [-10, -3, LAST_OLD + 3, LAST_OLD + 5])
      expect(old?.(at80(at(k, NEW_WEEKLY.hourZ))), String(k)).toBe(false);
    // A corrupt stamp ahead of now dates nothing.
    const ahead = cache.map((r) => (r === pair ? { ...r, first_seen_at: now + DAY_SEC } : r));
    expect(oldRouteTest(ahead, "EWR-JAX", now, [])).toBeNull();
    fresh.close();
  });

  test("the daily tally and the one-day lines count the old route's sightings", () => {
    const pairs: OneDayPair[] = [];
    const tally = sightingTally(reader(), now, pairs);
    // The three reshaped numbers, at their new leg's hour, 25 old days each.
    expect(tally.old_route).toBe(3 * OLD_DAYS.length);
    const of = (fn: string) => pairs.find((p) => p.flight_number === fn);
    expect(of(NEW_WEEKLY.flight)).toMatchObject({ old_route: OLD_DAYS.length, sightings: 1 });
    expect(of("UA3593")?.old_route).toBe(0);
    const lines = formatOneDayLines("UA", pairs);
    expect(lines[3]).toContain(`${NEW_WEEKLY.flight} EWR-JAX old=${OLD_DAYS.length}`);
    expect(formatOneDayLines("UA", [])[3]).toBe("odds-calibration-one-day UA old_route: none");
  });
});

describe("oldRouteTest's two-week gap and the old route's span", () => {
  // A pinned clock: the rule reads only the stamps and `nowSec` it is given.
  const NOW = Date.UTC(2026, 11, 15, 12) / 1000;
  const HOUR = 3600;
  /** The new leg, first held by the cache five days ago. */
  const NEW_PAIR = {
    origin: "EWR",
    destination: "JAX",
    duration_sec: 2.3 * HOUR,
    first_seen_at: NOW - 5 * DAY_SEC,
    last_seen_at: NOW - DAY_SEC,
  };
  /** A route the number left, held from `first` to `last`. */
  const oldRoute = (first: number, last: number) => ({
    origin: "ORD",
    destination: "YOW",
    duration_sec: 2.35 * HOUR,
    first_seen_at: first,
    last_seen_at: last,
  });
  /** The old route's last stamp that leaves `gap` between its end (that stamp
   * plus the cache's 48 hours ahead) and the new leg's first stamp. */
  const lastFor = (gap: number) => NEW_PAIR.first_seen_at - gap - DEPARTURE_WINDOW_SEC;
  const sighting = (t: number) => ({ t, origin: null, destination: null, airborne: null });

  test("an hour empty for under two weeks explains nothing", () => {
    for (const [gap, explains] of [
      [10 * DAY_SEC, false],
      [14 * DAY_SEC - HOUR, false],
      [14 * DAY_SEC, true],
      [20 * DAY_SEC, true],
    ] as const) {
      const last = lastFor(gap);
      const old = oldRouteTest([NEW_PAIR, oldRoute(last - 60 * DAY_SEC, last)], "EWR-JAX", NOW, []);
      expect([gap / DAY_SEC, old !== null]).toEqual([gap / DAY_SEC, explains]);
      // Where it does, a sighting inside the old route's span is that route's.
      if (old) expect(old(sighting(last - DAY_SEC))).toBe(true);
    }
  });

  test("a sighting from before the cache first held the old route isn't that route's", () => {
    const last = lastFor(20 * DAY_SEC);
    const first = last - 30 * DAY_SEC;
    const old = oldRouteTest([NEW_PAIR, oldRoute(first, last)], "EWR-JAX", NOW, []);
    expect(old).not.toBeNull();
    expect(old?.(sighting(first))).toBe(true);
    expect(old?.(sighting(first + 10 * DAY_SEC))).toBe(true);
    expect(old?.(sighting(first - 1))).toBe(false);
    expect(old?.(sighting(first - 10 * DAY_SEC))).toBe(false);
  });
});
