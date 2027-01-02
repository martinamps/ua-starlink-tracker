/**
 * Coverage near certain never reads certain.
 *
 * plan_starlink_itinerary printed a routing's share of flying time on
 * Starlink with toFixed(0), so a 99.6% routing read "(100%)", and its joint
 * odds with toFixed(1), so 99.96% read "100.0%". The alternatives table that
 * check_flight and predict_flight_starlink embed did the same in its
 * Starlink % column. Every flight odds line already says ">99%" there
 * (probLabel); these figures now take the same edges, as the route planner
 * page does. UA4204's every plane, and every plane of its type, has Starlink,
 * and it still reads ">99%": no history makes the next plane certain.
 *
 * The fixture is four nonstops whose history lands each one's odds in a band
 * around the edge (a nonstop's coverage is its one leg's odds). The bands are
 * asserted as preconditions; the printed figure is asserted as probLabel of
 * the planner's own number, plus the wording each band must read.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { probLabel } from "../src/components/ui/format";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { planRoute } from "../src/scripts/starlink-predictor";
import { addFleet, addPlane, makeFreshDb, mcpDirect } from "./helpers";

const STARLINK = ["N801UA", "N802UA", "N803UA", "N804UA"];
const OTHER = ["N901UA", "N902UA", "N903UA", "N904UA"];

// [flight, origin, destination, days logged, oldest days on a non-Starlink plane]
const NONSTOPS = [
  { fn: "UA4201", o: "DEN", d: "MCO", days: 30, no: 2, band: [0.985, 0.99], reads: "99%" },
  { fn: "UA4202", o: "IAD", d: "MCO", days: 45, no: 3, band: [0.995, 0.999], reads: ">99%" },
  { fn: "UA4203", o: "BOS", d: "MCO", days: 60, no: 3, band: [0.999, 1], reads: ">99%" },
  { fn: "UA4204", o: "SFO", d: "MCO", days: 30, no: 0, band: [0.999, 1], reads: ">99%" },
] as const;

describe("planner figures at the edge of certain", () => {
  const now = unixNow();
  const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
  const at = (offsetDays: number, hourZ: number) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;
  let db: Database;
  let factory: ReturnType<typeof createReaderFactory>;

  const flown = (fn: string, tail: string, dep: number, o: string, d: string, hours: number) =>
    db
      .query(
        `INSERT INTO flight_assignment_log
           (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
            starlink, departure_time, arrival_time, first_seen, last_seen)
         VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
      )
      .run(fn, departureLocalDate(o, dep), o, d, tail, dep, dep + hours * 3600, dep, dep);

  /** A nonstop flown `days` days back, its oldest `no` on non-Starlink planes,
   * and one departure ahead so the planner's route graph holds it. */
  function nonstop(fn: string, o: string, d: string, days: number, no: number, hourZ = 14) {
    const hours = 2;
    db.query(
      `INSERT OR REPLACE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, ?, ?, ?, 20)`
    ).run(fn, o, d, hours * 3600, now - 30 * DAY_SEC, now - 3600);
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'UA')`
    ).run(OTHER[0], fn, o, d, at(3, hourZ), at(3, hourZ) + hours * 3600, now);
    for (let day = 1; day <= days; day++) {
      const tail = (day > days - no ? OTHER : STARLINK)[day % 4];
      flown(fn, tail, at(-day, hourZ), o, d, hours);
    }
  }

  beforeAll(() => {
    setAssignmentFetcher(async () => []);
    db = makeFreshDb();
    for (const t of STARLINK) {
      addPlane(db, t, "Starlink", { aircraft: "Airbus A321-271NX" });
      addFleet(db, t, "confirmed", { aircraftType: "Airbus A321-271NX", verifiedWifi: "Starlink" });
    }
    for (const t of OTHER)
      addFleet(db, t, "negative", { aircraftType: "Boeing 757-224", verifiedWifi: "Viasat" });
    for (const n of NONSTOPS) nonstop(n.fn, n.o, n.d, n.days, n.no);
    // Never on a Starlink plane, on the 99.6% pair: its answer embeds the
    // alternatives table, whose row for UA4202 prints that pair's coverage.
    nonstop("UA4299", "IAD", "MCO", 30, 30, 20);
    factory = createReaderFactory(db);
  });
  afterAll(() => {
    setAssignmentFetcher(null);
    db.close();
  });

  const ratioOf = (o: string, d: string) => {
    const [it] = planRoute(factory("UA"), o, d, { maxItineraries: 8, maxStops: 2 }).itineraries;
    expect(it?.via, `${o}-${d} plans its nonstop`).toEqual([]);
    return it.coverage_ratio as number;
  };

  const text = async (name: string, args: Record<string, unknown>) => {
    const json = await mcpDirect("UA", factory, "tools/call", { name, arguments: args });
    return json.result.content[0].text as string;
  };

  test("probLabel's edges, the wording these figures now take", () => {
    expect(probLabel(0.985)).toBe("99%");
    expect(probLabel(0.995)).toBe(">99%");
    expect(probLabel(0.999)).toBe(">99%");
    expect(probLabel(1)).toBe("100%");
  });

  for (const n of NONSTOPS) {
    test(`plan_starlink_itinerary: ${n.fn}'s coverage reads "${n.reads}"`, async () => {
      const ratio = ratioOf(n.o, n.d);
      const [lo, hi] = n.band;
      expect(ratio).toBeGreaterThanOrEqual(lo);
      if (hi < 1) expect(ratio).toBeLessThan(hi);
      else expect(ratio).toBeLessThan(1);

      const plan = await text("plan_starlink_itinerary", { origin: n.o, destination: n.d });
      const direct = plan.split("\n").find((l) => l.includes("**DIRECT**"));
      expect(direct, plan).toBeDefined();
      expect(direct).toContain(`flying (${probLabel(ratio)})`);
      expect(direct).toContain(`flying (${n.reads})`);
      // Joint odds keep one decimal below 99%, so ranking reads in order.
      if (ratio < 0.99) expect(direct).toMatch(/— \d{2}\.\d% Starlink/);
      else expect(direct).toContain(`— ${n.reads} Starlink`);
      expect(direct).not.toContain("100%");
      expect(direct).not.toContain("100.0%");
    });
  }

  test("the alternatives table's Starlink % takes the same edge", async () => {
    const ratio = ratioOf("IAD", "MCO");
    expect(ratio).toBeGreaterThan(0.995);
    expect(ratio).toBeLessThan(1);
    const answer = await text("predict_flight_starlink", {
      flight_number: "UA4299",
      date: new Date(at(3, 0) * 1000).toISOString().slice(0, 10),
    });
    expect(answer).toContain("<present_verbatim>");
    const row = answer.split("\n").find((l) => l.startsWith("|") && l.includes("UA4202"));
    expect(row, answer).toBeDefined();
    const cells = (row as string).split("|").map((c) => c.trim());
    expect(cells[5]).toBe(">99%");
    expect(row).not.toContain("100%");
  });
});
