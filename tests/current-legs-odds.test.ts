/**
 * An undated flight number is priced on the legs it flies now. The assignment
 * log keeps about a week, so its pairs are the number's current legs; the
 * number's checks reach back months, to routes it has left. A through flight
 * (MSP → ORD → DEN) used to fall back to those checks, so its page, titled for
 * one of its legs, quoted the old route's planes. It now reads its current
 * legs' departures together.
 *
 * The seed mirrors production: each number's log holds only the last week,
 * while its checks reach 20 to 60 days back, to planes without Starlink.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { oddsFromLatestFlights } from "../src/api/latest-flights";
import { probLabel } from "../src/components/ui/format";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import {
  oddsReplay,
  predictFlight,
  predictLeg,
  predictLegOrFlight,
} from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, req } from "./helpers";

const UA = "unitedstarlinktracker.com";
const STARLINK = ["N801UA", "N802UA", "N803UA", "N804UA"];
const OTHER = ["N901UA", "N902UA", "N903UA", "N904UA"];

describe("undated odds read the legs a number flies now (synthetic)", () => {
  const now = unixNow();
  const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
  const at = (offsetDays: number, hourZ: number) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;
  let db: Database;
  let app: ReturnType<typeof createApp>;

  const flown = (fn: string, tail: string, dep: number, pair: [string, string]) =>
    db
      .query(
        `INSERT INTO flight_assignment_log
           (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
            starlink, departure_time, arrival_time, first_seen, last_seen)
         VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
      )
      .run(fn, departureLocalDate(pair[0], dep), pair[0], pair[1], tail, dep, dep + 7200, dep, dep);
  const checked = (fn: string, tail: string, t: number, yes: boolean) =>
    db
      .query(
        `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, tail_confirmed, airline)
         VALUES (?, 'united', ?, ?, ?, ?, 1, 'UA')`
      )
      .run(tail, t, yes ? 1 : 0, yes ? "Starlink" : "Viasat", fn);
  /** 30 checks 20 to 60 days back, on planes without Starlink: a route it has left. */
  const oldRoute = (fn: string) => {
    for (let k = 0; k < 30; k++) checked(fn, OTHER[k % 4], now - (20 + k * 1.3) * DAY_SEC, false);
  };
  /** A week of departures on one pair, `yes` of the 7 on a Starlink plane. */
  const week = (fn: string, pair: [string, string], hourZ: number, yes: number, days = 7) => {
    db.query(
      `INSERT OR REPLACE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, 7200, ?, ?, 20)`
    ).run(fn, pair[0], pair[1], now - 30 * DAY_SEC, now - 3600);
    for (let d = 1; d <= days; d++)
      flown(fn, (d <= yes ? STARLINK : OTHER)[d % 4], at(-d, hourZ), pair);
  };

  /** `days` departures over IAH-ORD-BOS, each one Starlink plane on both legs. */
  const through = (fn: string, days: number) => {
    for (let d = 1; d <= days; d++) {
      flown(fn, STARLINK[d % 4], at(-d, 12), ["IAH", "ORD"]);
      flown(fn, STARLINK[d % 4], at(-d, 17), ["ORD", "BOS"]);
    }
  };

  beforeAll(() => {
    setAssignmentFetcher(async () => []);
    db = makeFreshDb();
    for (const t of STARLINK) {
      addPlane(db, t, "Starlink", { aircraft: "Airbus A321-271NX" });
      addFleet(db, t, "confirmed", { aircraftType: "Airbus A321-271NX", verifiedWifi: "Starlink" });
    }
    for (const t of OTHER)
      addFleet(db, t, "negative", { aircraftType: "Boeing 737-924ER", verifiedWifi: "Viasat" });
    // A through flight on its new route: MSP-ORD and ORD-DEN, mostly Starlink.
    oldRoute("UA2000");
    week("UA2000", ["MSP", "ORD"], 13, 5);
    week("UA2000", ["ORD", "DEN"], 16, 6);
    // A number that moved route 20 days ago, now on one pair.
    oldRoute("UA2001");
    week("UA2001", ["ORD", "DEN"], 18, 6);
    // A number that never moved: one pair, its checks agreeing with its log.
    for (let k = 0; k < 30; k++) checked("UA2002", STARLINK[k % 4], now - (20 + k) * DAY_SEC, true);
    week("UA2002", ["SFO", "LAX"], 15, 6);
    // Not flown this week: checks alone.
    oldRoute("UA2003");
    // A through flight with too few departures to stand on.
    oldRoute("UA2004");
    week("UA2004", ["IAH", "ORD"], 12, 1, 1);
    week("UA2004", ["ORD", "BOS"], 17, 1, 1);
    // Through flights whose one plane flies both legs of each departure:
    // two departures (four leg rows), and three (six).
    oldRoute("UA2005");
    through("UA2005", 2);
    oldRoute("UA2006");
    through("UA2006", 3);
    app = createApp(db);
  });
  afterAll(() => setAssignmentFetcher(null));

  const reader = () => createReaderFactory(db)("UA");
  const label = (p: number) => probLabel(p);
  const ask = (path: string) =>
    app.dispatch(
      req(path, UA, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
    );
  const metaFigure = (page: string) =>
    page.match(/((?:\d{1,3}|>99|<1)%) Starlink odds, weighted to recent UA\d+ flights/)?.[1];

  test("a through flight reads its current legs together, not the route it left", async () => {
    const r = reader();
    const pred = predictLegOrFlight(r, "UA2000");
    const legs = [predictLeg(r, "UA2000", "MSP", "ORD"), predictLeg(r, "UA2000", "ORD", "DEN")];
    for (const l of legs) expect(l?.basis).toBe("leg_history");
    const [lo, hi] = legs.map((l) => l?.probability ?? 0).sort((a, b) => a - b);
    expect(pred.method).toBe("flight_history_smoothed");
    expect(pred.probability).toBeGreaterThanOrEqual(lo);
    expect(pred.probability).toBeLessThanOrEqual(hi);
    expect(pred.probability).toBeGreaterThanOrEqual(0.7);
    // The old route's checks would have said otherwise.
    expect(predictFlight(r, "UA2000").probability).toBeLessThan(0.4);
    // The undated page and the API print it.
    expect(metaFigure(await (await ask("/check-flight/UA2000")).text())).toBe(
      label(pred.probability)
    );
    const api = (await (await ask("/api/predict-flight?flight_number=UA2000")).json()) as {
      probability: number;
    };
    expect(label(api.probability)).toBe(label(pred.probability));
    // The list under the odds reads the number's routes, so it doesn't claim to be them.
    expect(oddsFromLatestFlights(r, AIRLINES.UA, "UA2000", undefined, now)).toBe(false);
  });

  test("a number that moved route reads its new route's figure", async () => {
    const r = reader();
    const leg = predictLeg(r, "UA2001", "ORD", "DEN");
    expect(leg?.basis).toBe("leg_history");
    expect(predictLegOrFlight(r, "UA2001").probability).toBe(leg?.probability ?? -1);
    expect(predictFlight(r, "UA2001").probability).toBeLessThan(0.4);
    expect(metaFigure(await (await ask("/check-flight/UA2001")).text())).toBe(
      label(leg?.probability ?? -1)
    );
    expect(oddsFromLatestFlights(r, AIRLINES.UA, "UA2001", undefined, now)).toBe(true);
  });

  test("a number that never moved keeps its leg's figure", () => {
    const r = reader();
    const leg = predictLeg(r, "UA2002", "SFO", "LAX");
    expect(predictLegOrFlight(r, "UA2002").probability).toBe(leg?.probability ?? -1);
  });

  test("a number not flown this week keeps its own history, as before", () => {
    const r = reader();
    expect(predictLegOrFlight(r, "UA2003")).toEqual(predictFlight(r, "UA2003"));
  });

  test("legs too thin to stand on keep the number's own history, as before", () => {
    const r = reader();
    expect(predictLegOrFlight(r, "UA2004")).toEqual(predictFlight(r, "UA2004"));
  });

  test("a through flight's plane counts once per departure, not once per leg", () => {
    const r = reader();
    // Two departures logged on two legs are two draws: below the floor, so
    // the number's own history answers, as for any number this thin.
    expect(predictLeg(r, "UA2005", "IAH", "ORD")?.n_observations).toBe(2);
    expect(predictLegOrFlight(r, "UA2005")).toEqual(predictFlight(r, "UA2005"));
    // Three departures stand on their own, and say three, not six.
    const three = predictLegOrFlight(r, "UA2006");
    expect(three.method).toBe("flight_history_smoothed");
    expect(three.n_observations).toBe(3);
    expect(three.confidence).toBe(predictLeg(r, "UA2006", "IAH", "ORD")?.confidence ?? "");
    // A plane swapped between legs is a second plane, so both count: UA2000's
    // seven days hold eight distinct plane-days.
    expect(predictLegOrFlight(r, "UA2000").n_observations).toBe(8);
  });

  test("a leg named is still that leg alone", () => {
    const r = reader();
    const leg = predictLeg(r, "UA2000", "MSP", "ORD");
    expect(predictLegOrFlight(r, "UA2000", "MSP", "ORD").probability).toBe(leg?.probability ?? -1);
  });

  test("the odds replay at now prices what the pages print", () => {
    const replay = oddsReplay(reader(), now).at(now);
    // Pooled legs file under their own path, so calibration scores them apart.
    const paths: Record<string, string> = {
      UA2000: "pooled_legs",
      UA2001: "leg",
      UA2002: "leg",
      UA2003: "number",
      UA2004: "number",
      UA2005: "number",
      UA2006: "pooled_legs",
    };
    for (const [fn, path] of Object.entries(paths)) {
      const shown = predictLegOrFlight(reader(), fn);
      const replayed = replay(fn);
      expect(label(replayed.pred.probability), fn).toBe(label(shown.probability));
      expect(replayed.pred.n_observations, fn).toBe(shown.n_observations);
      expect(replayed.path, fn).toBe(path);
    }
  });
});
