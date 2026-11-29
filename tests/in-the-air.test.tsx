import { describe, expect, test } from "bun:test";
import ReactDOMServer from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import {
  AIR_DATA_ID,
  type AirData,
  type AirLeg,
  airAloft,
  airFrame,
  airPlaneSvg,
  airRowHtml,
  airShare,
  expandAir,
} from "../src/client/air-board";
import { InTheAir, airData } from "../src/components/fleet/in-the-air";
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

const row = (dep: number, arr: number, curve: AirLeg["curve"] = null): AirLeg => ({
  flight: "UA1",
  flightPage: true,
  tail: "N1",
  tailPage: true,
  origin: "SFO",
  destination: "EWR",
  departure: dep,
  arrival: arr,
  aircraftType: null,
  curve,
});

describe("air position", () => {
  test("the share of scheduled time gone is clamped to 0..1", () => {
    expect(airShare(row(100, 200), 50)).toBe(0);
    expect(airShare(row(100, 200), 150)).toBe(0.5);
    expect(airShare(row(100, 200), 900)).toBe(1);
    expect(airShare(row(200, 200), 200)).toBe(1);
  });

  test("aloft from departure up to, not at, arrival", () => {
    expect(airAloft(row(100, 200), 99)).toBe(false);
    expect(airAloft(row(100, 200), 100)).toBe(true);
    expect(airAloft(row(100, 200), 200)).toBe(false);
  });

  test("a plane starts on its origin's dot, ends on its destination's, nose east going east", () => {
    const c = airportPairCurve("SFO", "EWR");
    expect(c).not.toBeNull();
    if (!c) return;
    const curve = [c.x0, c.y0, c.cx, c.cy, c.x2, c.y2].map(Math.round) as AirLeg["curve"];
    const at = (t: number) =>
      airPlaneSvg(row(0, 100, curve), t).match(
        /translate\(([\d.-]+) ([\d.-]+)\) rotate\((-?\d+)\)/
      );
    expect(Number(at(0)?.[1])).toBeCloseTo(Math.round(c.x0), 0);
    expect(Number(at(100)?.[2])).toBeCloseTo(Math.round(c.y2), 0);
    expect(Math.abs(Number(at(50)?.[3]))).toBeLessThan(45);
    expect(airPlaneSvg(row(0, 100), 50)).toBe("");
  });

  test("an airport beyond the frame gives no curve", () => {
    expect(airportPairCurve("SFO", "HNL")).toBeNull();
    expect(airportPairCurve("SFO", "ZZZ")).toBeNull();
  });

  test("the frame follows the clock while the data covers it, then holds at its end, stale", () => {
    expect(airFrame({ until: 1000 }, 900)).toEqual({ at: 900, stale: false });
    expect(airFrame({ until: 1000 }, 1000)).toEqual({ at: 1000, stale: false });
    expect(airFrame({ until: 1000 }, 50_000)).toEqual({ at: 1000, stale: true });
  });

  test("a row escapes what it prints and links only what has a page", () => {
    const evil: AirLeg = {
      ...row(0, 100),
      flight: "UA1<b>",
      flightPage: false,
      tail: 'N"1',
      tailPage: false,
      aircraftType: "<i>",
    };
    const html = airRowHtml(evil, {}, 50);
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("<i>");
    expect(html).not.toContain("href=");
    expect(airRowHtml(row(0, 100), { SFO: "America/Los_Angeles" }, 50)).toContain(
      'href="/check-flight/UA1"'
    );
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

describe("the in-the-air line", () => {
  // Three planes up this morning, one now: the line, its peak and its low are
  // the hours ahead the caption names, never the hours already flown.
  function busyMorning(): Db {
    const db = makeSyntheticDb();
    for (const t of ["N100SY", "N101SY", "N102SY", "N103SY"]) equipped(db, t);
    leg(db, "N100SY", "UA10", "ORD", "DEN", NOW - 5 * H, NOW - 2 * H);
    leg(db, "N101SY", "UA11", "ORD", "SFO", NOW - 5 * H, NOW - 2 * H);
    leg(db, "N102SY", "UA12", "ORD", "IAH", NOW - 5 * H, NOW - 2 * H);
    leg(db, "N103SY", "UA13", "DEN", "SFO", NOW - H, NOW + 2 * H);
    return db;
  }

  test("starts at now, and its peak and low are from now on", () => {
    const db = busyMorning();
    const pulse = computePulse(db, "UA", NOW);
    expect(pulse.sparkline[0]).toBe(pulse.now);
    expect(pulse.peak).toBe(1);
    expect(pulse.trough).toBe(1);
    // It ends at the last stored arrival, not at a promised three days.
    expect(pulse.through).toBe(NOW + 2 * H);
    db.close();
  });

  test("the caption and the image's label say what the line covers", () => {
    const db = busyMorning();
    const site = Object.values(SITES).find((s) => s.scope === "UA");
    if (!site) throw new Error("no UA site");
    const html = ReactDOMServer.renderToStaticMarkup(
      <InTheAir pulse={computePulse(db, "UA", NOW)} site={site} basemapHref={null} />
    );
    expect(html).not.toContain("Next 3 days");
    expect(html).toContain("From now through the next 2 hours: peak 1, low 1");
    expect(html).toContain(
      'aria-label="Starlink aircraft in the air from now through the next 2 hours.'
    );
    expect(html).toMatch(/<span>Now<\/span> <span>in 2 hours<\/span>/);
    db.close();
  });

  test("a schedule that runs past three days is cut at three days, and says so", () => {
    const db = makeSyntheticDb();
    equipped(db, "N100SY");
    for (let i = 0; i < 8; i++) {
      leg(db, "N100SY", `UA${20 + i}`, "ORD", "DEN", NOW + i * 10 * H, NOW + (i * 10 + 3) * H);
    }
    const pulse = computePulse(db, "UA", NOW);
    expect(pulse.through - NOW).toBe(72 * H);
    expect(pulse.sparkline.length).toBe(72 * 2 + 1);
    const site = Object.values(SITES).find((s) => s.scope === "UA");
    if (!site) throw new Error("no UA site");
    const html = ReactDOMServer.renderToStaticMarkup(
      <InTheAir pulse={pulse} site={site} basemapHref={null} />
    );
    expect(html).toContain("From now through the next 3 days: peak 1, low 0");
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
  const shipped = (html: string): AirData => {
    const m = html.match(
      new RegExp(`<script type="application/json" id="${AIR_DATA_ID}">(.*?)</script>`)
    );
    if (!m) throw new Error("no data block");
    return JSON.parse(m[1]);
  };

  test("ships every leg once, draws the open rows, and says the positions are estimates", () => {
    const db = seeded();
    const pulse = computePulse(db, "UA", NOW);
    const html = render(pulse);
    const data = shipped(html);
    expect(data.asOf).toBe(NOW);
    expect(data.until).toBe(NOW + PULSE_LEAD_SEC);
    const legs = expandAir(data);
    expect(legs.map((l) => l.tail).sort()).toEqual(["N100SY", "N101SY", "N103SY"]);
    // The round trip keeps every leg's own times and number.
    for (const l of pulse.legs) {
      const back = legs.find((x) => x.tail === l.tail);
      expect(back).toMatchObject({
        flight: l.flightNumber,
        departure: l.departure,
        arrival: l.arrival,
        aircraftType: l.aircraftType,
      });
    }
    // Landing soonest first; the Hawaii leg has no curve on the map.
    expect(legs.map((l) => l.arrival)).toEqual(
      [...legs.map((l) => l.arrival)].sort((a, b) => a - b)
    );
    expect(legs.find((l) => l.destination === "HNL")?.curve).toBeNull();
    expect(legs.find((l) => l.destination === "IAH")?.curve).not.toBeNull();
    expect(data.zones.HNL).toBe("Pacific/Honolulu");
    // Only the two in the air get a server-drawn row; the one leaving later waits for the script.
    expect(html.match(/<li /g)?.length).toBe(2);
    expect(html).toContain('href="/check-flight/UA5236"');
    expect(html).toContain('href="/fleet/N101SY"');
    expect(html).toContain("not a tracked position");
    expect(html).toContain("fly beyond this map");
    expect(expandAir(airData(pulse, site, false)).every((l) => l.curve === null)).toBe(true);
    db.close();
  });

  test("with nothing in the air it says so, and ships no legs", () => {
    const db = seeded();
    const html = render(computePulse(db, "UA", NOW + 7 * H));
    expect(html).toContain("None of them is scheduled to be flying");
    expect(html).not.toContain(AIR_DATA_ID);
    db.close();
  });

  test("with no flight data at all it says that instead", () => {
    const db = makeSyntheticDb();
    const html = render(computePulse(db, "UA", NOW));
    expect(html).toContain("No flight data right now");
    expect(html).not.toContain("None of them");
    expect(html).not.toContain("glow-accent js-air");
    expect(html).not.toContain(AIR_DATA_ID);
    db.close();
  });

  test("a leg's text can't close the data block", () => {
    const db = seeded();
    const pulse = computePulse(db, "UA", NOW);
    pulse.legs[0] = { ...pulse.legs[0], aircraftType: "</script><script>alert(1)</script>" };
    const html = render(pulse);
    expect(html).not.toContain("</script><script>alert(1)");
    expect(shipped(html).aircraftTypes.some((t) => t.includes("</script>"))).toBe(true);
    db.close();
  });
});
