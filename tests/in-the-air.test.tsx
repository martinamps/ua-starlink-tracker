import { describe, expect, test } from "bun:test";
import ReactDOMServer from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import { pointOnLeg, scheduledAloft, scheduledShare } from "../src/client/air-position";
import { InTheAir } from "../src/components/fleet/in-the-air";
import { airportPairCurve } from "../src/components/routes-map/network";
import { PULSE_LEAD_SEC, computePulse } from "../src/database/database";
import type { FleetPulse } from "../src/types";
import { addFleet, addPlane, makeSyntheticDb } from "./helpers";

const NOW = 1_800_000_000;
const H = 3600;

type Db = ReturnType<typeof makeSyntheticDb>;

function equipped(db: Db, tail: string, airline = "UA") {
  addPlane(db, tail, "Starlink", { airline, aircraft: "ERJ-175" });
  addFleet(db, tail, "confirmed", { airline, aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
}

function leg(
  db: Db,
  tail: string,
  fn: string,
  from: string,
  to: string,
  dep: number,
  arr: number,
  airline = "UA"
) {
  db.query(
    `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport,
       departure_time, arrival_time, last_updated, airline) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(tail, fn, from, to, dep, arr, dep, airline);
}

/** Five equipped tails and one without Starlink, seeded around NOW. */
function seeded(): Db {
  const db = makeSyntheticDb();
  for (const t of ["N100SY", "N101SY", "N102SY", "N103SY", "N104SY"]) equipped(db, t);
  addFleet(db, "N200XX", "negative", { aircraftType: "ERJ-175", verifiedWifi: "Panasonic" });
  leg(db, "N100SY", "SKW5236", "ORD", "IAH", NOW - H, NOW + H); // halfway
  leg(db, "N101SY", "UA1500", "SFO", "HNL", NOW - 2 * H, NOW + 3 * H); // beyond the map
  leg(db, "N102SY", "UA200", "DEN", "EWR", NOW - 5 * H, NOW - H); // landed
  leg(db, "N103SY", "UA300", "IAD", "BOS", NOW + 20 * 60, NOW + 2 * H); // leaves within the hour
  leg(db, "N104SY", "UA400", "EWR", "MCO", NOW + 3 * H, NOW + 6 * H); // later
  leg(db, "N200XX", "UA500", "ORD", "LGA", NOW - H, NOW + H); // no Starlink
  return db;
}

describe("air position", () => {
  test("the share of scheduled time gone is clamped to 0..1", () => {
    expect(scheduledShare(100, 200, 50)).toBe(0);
    expect(scheduledShare(100, 200, 150)).toBe(0.5);
    expect(scheduledShare(100, 200, 900)).toBe(1);
    expect(scheduledShare(200, 200, 200)).toBe(1);
  });

  test("aloft from departure up to, not at, arrival", () => {
    expect(scheduledAloft(100, 200, 99)).toBe(false);
    expect(scheduledAloft(100, 200, 100)).toBe(true);
    expect(scheduledAloft(100, 200, 200)).toBe(false);
  });

  test("a leg starts on its origin's dot and ends on its destination's", () => {
    const c = airportPairCurve("SFO", "EWR");
    expect(c).not.toBeNull();
    if (!c) return;
    expect(pointOnLeg(c, 0)).toMatchObject({ x: Math.round(c.x0 * 10) / 10 });
    expect(pointOnLeg(c, 1)).toMatchObject({ y: Math.round(c.y2 * 10) / 10 });
    // West to east: the nose points right, give or take the curve.
    expect(Math.abs(pointOnLeg(c, 0.5).deg)).toBeLessThan(45);
  });

  test("an airport beyond the frame gives no curve", () => {
    expect(airportPairCurve("SFO", "HNL")).toBeNull();
    expect(airportPairCurve("SFO", "ZZZ")).toBeNull();
  });
});

describe("scheduled airborne legs", () => {
  test("counts the equipped legs in the air by their times, and carries the hour ahead", () => {
    const db = seeded();
    const pulse = computePulse(db, "UA", NOW);
    expect(pulse.now).toBe(2);
    expect(pulse.asOf).toBe(NOW);
    const tails = pulse.legs.map((l) => l.tail).sort();
    expect(tails).toEqual(["N100SY", "N101SY", "N103SY"]);
    const regional = pulse.legs.find((l) => l.tail === "N100SY");
    expect(regional?.flightNumber).toBe("UA5236");
    expect(regional?.linkable).toBe(true);
    for (const l of pulse.legs) expect(l.departure).toBeLessThanOrEqual(NOW + PULSE_LEAD_SEC);
    db.close();
  });

  test("at a few clock times the count follows the schedule, down to none", () => {
    const db = seeded();
    const at = (t: number) => computePulse(db, "UA", t).now;
    expect(at(NOW - 6 * H)).toBe(0);
    expect(at(NOW - 4 * H)).toBe(1); // N102SY over the plains
    expect(at(NOW + H / 2)).toBe(3); // N103SY has left too
    expect(at(NOW + 2.5 * H)).toBe(1); // only the Hawaii leg
    expect(at(NOW + 7 * H)).toBe(0);
    const empty = computePulse(db, "UA", NOW + 7 * H);
    expect(empty.legs).toEqual([]);
    db.close();
  });

  test("one plane is never in the air twice: an overlapping leg is cut at the next departure", () => {
    const db = makeSyntheticDb();
    equipped(db, "N100SY");
    leg(db, "N100SY", "UA10", "ORD", "DEN", NOW - 3 * H, NOW + H); // stale row
    leg(db, "N100SY", "UA11", "DEN", "SFO", NOW - H, NOW + H);
    const pulse = computePulse(db, "UA", NOW);
    expect(pulse.now).toBe(1);
    const first = pulse.legs.find((l) => l.flightNumber === "UA10");
    expect(first).toBeUndefined();
    db.close();
  });

  test("a bad row (arrival before departure, or a day long) is no leg", () => {
    const db = makeSyntheticDb();
    equipped(db, "N100SY");
    equipped(db, "N101SY");
    leg(db, "N100SY", "UA10", "ORD", "DEN", NOW - H, NOW - 2 * H);
    leg(db, "N101SY", "UA11", "DEN", "SFO", NOW - H, NOW + 30 * H);
    expect(computePulse(db, "UA", NOW).legs).toEqual([]);
    db.close();
  });

  test("another airline's legs stay off UA's count", () => {
    const db = seeded();
    equipped(db, "N373HA", "HA");
    leg(db, "N373HA", "HA11", "HNL", "SFO", NOW - H, NOW + 3 * H, "HA");
    expect(computePulse(db, "UA", NOW).legs.some((l) => l.airline === "HA")).toBe(false);
    db.close();
  });
});

describe("the in-the-air block", () => {
  const site = Object.values(SITES).find((s) => s.scope === "UA");
  if (!site) throw new Error("no UA site");
  const render = (pulse: FleetPulse) =>
    ReactDOMServer.renderToStaticMarkup(
      <InTheAir pulse={pulse} site={site} basemapHref="/static/routes-map.test.svg" />
    );

  test("draws each leg on the map it can, lists all, and says the positions are estimates", () => {
    const db = seeded();
    const html = render(computePulse(db, "UA", NOW));
    // ORD-IAH and IAD-BOS are drawn (the second hidden until it leaves); SFO-HNL isn't.
    expect(html.match(/class="js-air-plane"/g)?.length).toBe(2);
    expect(html.match(/class="js-air-row/g)?.length).toBe(3);
    expect(html).toContain("not a tracked position");
    expect(html).toContain("fly beyond this map");
    expect(html).toContain('href="/check-flight/UA5236"');
    expect(html).toContain('href="/fleet/N101SY"');
    db.close();
  });

  test("with nothing in the air it says so, and draws no plane", () => {
    const db = seeded();
    const html = render(computePulse(db, "UA", NOW + 7 * H));
    expect(html).toContain("None of them is scheduled to be flying");
    expect(html).not.toContain("js-air-plane");
    db.close();
  });

  test("with no flight data at all it says that instead", () => {
    const db = makeSyntheticDb();
    const html = render(computePulse(db, "UA", NOW));
    expect(html).toContain("No flight data right now");
    expect(html).not.toContain("None of them");
    db.close();
  });
});
