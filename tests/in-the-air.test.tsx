import { describe, expect, test } from "bun:test";
import ReactDOMServer from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import { doubtsByTail } from "../src/api/listed-doubt";
import {
  AIR_DATA_ID,
  type AirData,
  type AirLeg,
  airAloft,
  airFrame,
  airGap,
  airMarks,
  airPlanesSvg,
  airRowHtml,
  airShare,
  expandAir,
} from "../src/client/air-board";
import { IN_AIR_SCHEDULE_STALE_SEC, InTheAir, airData } from "../src/components/fleet/in-the-air";
import { airportPairCurve } from "../src/components/routes-map/network";
import { PULSE_LEAD_SEC, computePulse } from "../src/database/database";
import type { FleetPulse } from "../src/types";
import { airborneWindow, isAirborneAt } from "../src/utils/airborne-window";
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
  doubt: {},
  curve,
});

describe("air position", () => {
  test("the share of scheduled time gone is clamped to 0..1", () => {
    expect(airShare(row(100, 200), 50)).toBe(0);
    expect(airShare(row(100, 200), 150)).toBe(0.5);
    expect(airShare(row(100, 200), 900)).toBe(1);
    expect(airShare(row(200, 200), 200)).toBe(1);
  });

  test("aloft from liftoff up to, not at, landing: taxiing at either end is not flying", () => {
    const l = row(0, 2 * H);
    expect(airAloft(l, 0)).toBe(false);
    expect(airAloft(l, 20 * 60 - 1)).toBe(false);
    expect(airAloft(l, 20 * 60)).toBe(true);
    expect(airAloft(l, 105 * 60 - 1)).toBe(true);
    expect(airAloft(l, 105 * 60)).toBe(false);
  });

  test("a short hop keeps at least half its time in the air", () => {
    const l = row(0, 40 * 60);
    expect(airborneWindow(l.departure, l.arrival)).toEqual({
      liftoff: 10 * 60,
      landing: 30 * 60,
    });
    expect(airAloft(l, 20 * 60)).toBe(true);
    // A row whose times run backwards is never in the air.
    expect([0, 50, 100, 150, 200].some((t) => airAloft(row(200, 0), t))).toBe(false);
  });

  test("a plane sits at its origin until it lifts off, and at its destination once landed", () => {
    const l = row(0, 2 * H);
    expect(airShare(l, 20 * 60)).toBe(0);
    expect(airShare(l, 105 * 60)).toBe(1);
    expect(airShare(l, 62.5 * 60)).toBeCloseTo(0.5, 5);
  });

  test("a plane starts on its origin's dot, ends on its destination's, nose east going east", () => {
    const c = airportPairCurve("SFO", "EWR");
    expect(c).not.toBeNull();
    if (!c) return;
    const curve = [c.x0, c.y0, c.cx, c.cy, c.x2, c.y2].map(Math.round) as AirLeg["curve"];
    const at = (t: number) =>
      airPlanesSvg([row(0, 100, curve)], t).match(
        /translate\(([\d.-]+) ([\d.-]+)\) rotate\((-?\d+)\)/
      );
    expect(Number(at(0)?.[1])).toBeCloseTo(Math.round(c.x0), 0);
    expect(Number(at(100)?.[2])).toBeCloseTo(Math.round(c.y2), 0);
    expect(Math.abs(Number(at(50)?.[3]))).toBeLessThan(45);
    expect(airPlanesSvg([row(0, 100)], 50)).not.toContain("translate");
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

const curveOf = (from: string, to: string): AirLeg["curve"] => {
  const c = airportPairCurve(from, to);
  if (!c) throw new Error(`no curve ${from}-${to}`);
  return [c.x0, c.y0, c.cx, c.cy, c.x2, c.y2].map(Math.round) as AirLeg["curve"];
};
const flying = (flight: string, from: string, to: string, dep: number, arr: number): AirLeg => ({
  ...row(dep, arr, curveOf(from, to)),
  flight,
  tail: `N${flight}`,
  origin: from,
  destination: to,
});
/** Drawn marks per glyph set, and the planes each one says it holds. */
const drawnSets = (svg: string) =>
  [...svg.matchAll(/<g class="([^"]+)">(.*?)<\/g>(?=<g class=|$)/g)].map(([, cls, body]) => ({
    cls,
    marks: [...body.matchAll(/<g transform="translate/g)].length,
    planes:
      [...body.matchAll(/<text[^>]*>(\d+)<\/text>/g)].reduce((n, m) => n + Number(m[1]), 0) +
      [...body.matchAll(/<use href=/g)].length,
  }));

describe("the map's marks", () => {
  // The 29 Nov phone read: one plane landing at DEN, one just left it, drawn
  // 6 px apart with 14-15 px glyphs, so the map showed one plane under a "2".
  const hub = [
    flying("UA5755", "GJT", "DEN", 0, 1000), // landing
    flying("UA5875", "DEN", "MOT", 980, 10_000), // just left
  ];

  test("two planes at one hub are one mark that says 2, at each glyph size", () => {
    for (const size of ["lg", "sm"] as const) {
      const marks = airMarks(hub, 990, airGap(size));
      expect(marks.length).toBe(1);
      expect(marks[0].legs.map((l) => l.flight)).toEqual(["UA5755", "UA5875"]);
    }
    const sets = drawnSets(airPlanesSvg(hub, 990));
    expect(sets.map((s) => s.cls)).toEqual(["sm:hidden", "hidden sm:inline"]);
    for (const s of sets) expect(s).toMatchObject({ marks: 1, planes: 2 });
    expect(airPlanesSvg(hub, 990)).toContain(">2</text>");
  });

  test("planes far apart stay single marks, nose and link kept", () => {
    const apart = [flying("UA1", "SFO", "EWR", 0, 1000), flying("UA2", "IAH", "ORD", 0, 1000)];
    expect(airMarks(apart, 500, airGap("lg")).length).toBe(2);
    const svg = airPlanesSvg(apart, 500);
    expect(svg).not.toContain("<text");
    expect(svg).toContain('href="/check-flight/UA1"');
    expect(svg).toMatch(/rotate\(-?\d+\)/);
  });

  /** Each plane's own place, before any merging. */
  const placeOf = (legs: AirLeg[], at: number) =>
    new Map(airMarks(legs, at, 0).map((m) => [m.legs[0], m]));

  /** Every plane in exactly one mark, each within `gap` of its mark, and no
   * two marks closer than `gap`. */
  function holdsTrue(legs: AirLeg[], at: number, gap: number) {
    const marks = airMarks(legs, at, gap);
    const onMap = legs.filter((l) => l.curve).length;
    expect(marks.reduce((n, m) => n + m.legs.length, 0)).toBe(onMap);
    expect(new Set(marks.flatMap((m) => m.legs)).size).toBe(onMap);
    const place = placeOf(legs, at);
    let reach = 0;
    for (const m of marks) {
      for (const l of m.legs) {
        const p = place.get(l);
        if (!p) throw new Error("unplaced leg");
        reach = Math.max(reach, Math.hypot(p.x - m.x, p.y - m.y));
      }
    }
    expect(reach).toBeLessThan(gap);
    for (let i = 0; i < marks.length; i++) {
      for (let j = i + 1; j < marks.length; j++) {
        const d = Math.hypot(marks[i].x - marks[j].x, marks[i].y - marks[j].y);
        expect(d).toBeGreaterThanOrEqual(gap);
      }
    }
    return marks;
  }

  test("a long chain of near planes is never one mark: each holds only planes near it", () => {
    // Twelve planes along one route, each 0.8 of a gap from the next: joined
    // through neighbours they made one badge stretched over the whole route.
    const gap = airGap("lg");
    const c = curveOf("SFO", "EWR");
    if (!c) throw new Error("no curve");
    const len = Math.hypot(c[4] - c[0], c[5] - c[1]);
    const step = (0.8 * gap) / len;
    const chain = Array.from({ length: 12 }, (_, i) => {
      const share = 0.05 + i * step;
      return { ...flying(`UA${i}`, "SFO", "EWR", -share * 10_000, (1 - share) * 10_000) };
    });
    const marks = holdsTrue(chain, 0, gap);
    expect(marks.length).toBeGreaterThanOrEqual(4);
    expect(Math.max(...marks.map((m) => m.legs.length))).toBeLessThanOrEqual(3);
  });

  test("at live volume (460 planes, hub and spoke) every mark stays near its planes", () => {
    const hubs = ["DEN", "ORD", "IAH", "EWR", "SFO", "IAD", "LAX"];
    const spokes =
      "ABQ ASE ATL AUS BDL BIL BNA BOI BOS BTV BUF BZN CHS CID CLE CLT CMH COS CVG DAY DCA DFW DSM DTW ELP FAT FLL GJT GRR GSO GSP HSV ICT IND JAC JAX LAS LGA LIT MCI MCO MEM MKE MLI MOT MSN MSP MSY MTJ OKC OMA ORF PDX PHL PHX PIT PSP PVD RAP RDU RIC RNO ROC SAN SAT SAV SBA SDF SEA SGF SJC SLC SMF SNA STL SYR TPA TUL TUS TVC XNA".split(
        " "
      );
    let seed = 7;
    const rnd = () => {
      seed = (seed * 48271) % 2147483647;
      return seed / 2147483647;
    };
    const legs: AirLeg[] = [];
    while (legs.length < 460) {
      const h = hubs[Math.floor(rnd() * hubs.length)];
      const s = spokes[Math.floor(rnd() * spokes.length)];
      const [o, d] = rnd() < 0.5 ? [h, s] : [s, h];
      if (!airportPairCurve(o, d)) continue;
      const t = rnd();
      legs.push(
        flying(`UA${legs.length}`, o, d, -Math.round(t * 10_000), Math.round((1 - t) * 10_000))
      );
    }
    for (const size of ["lg", "sm"] as const) {
      const marks = holdsTrue(legs, 0, airGap(size));
      // Many marks, not a handful: the map still shows where the planes are.
      expect(marks.length).toBeGreaterThan(size === "lg" ? 25 : 60);
    }
    for (const s of drawnSets(airPlanesSvg(legs, 0))) expect(s.planes).toBe(legs.length);
  });

  test("a badge's three digits shrink to fit its circle", () => {
    const many = Array.from({ length: 120 }, (_, i) => flying(`UA${i}`, "GJT", "DEN", -9990, 10));
    const svg = airPlanesSvg(many, 0);
    expect(svg).toContain(">120</text>");
    expect(svg).toMatch(/font-size="20"[^>]*>120</);
  });

  test("a phone's glyph is about 15 px at a 316 px map, and that is the gap", () => {
    const px = (units: number) => (units * 316) / 1000;
    expect(px(airGap("lg"))).toBeGreaterThanOrEqual(12);
    expect(px(airGap("lg"))).toBeLessThanOrEqual(18);
  });
});

describe("the in-the-air words", () => {
  const site = Object.values(SITES).find((s) => s.scope === "UA");
  if (!site) throw new Error("no UA site");

  test("the board names each type as the site does elsewhere", () => {
    const db = makeSyntheticDb();
    for (const t of ["N613UX", "N791SK", "N800ZZ"]) equipped(db, t);
    const pulse = computePulse(db, "UA", NOW);
    const base = { airline: "UA", linkable: true, departure: NOW - H, arrival: NOW + H };
    pulse.legs = [
      {
        ...base,
        tail: "N613UX",
        flightNumber: "UA1",
        origin: "ORD",
        destination: "DEN",
        aircraftType: "E175SC",
      },
      {
        ...base,
        tail: "N791SK",
        flightNumber: "UA2",
        origin: "DEN",
        destination: "MOT",
        aircraftType: "CRJ-700",
      },
      {
        ...base,
        tail: "N800ZZ",
        flightNumber: "UA3",
        origin: "SFO",
        destination: "LAX",
        aircraftType: "Unknown",
      },
    ];
    const data = airData(pulse, site, false);
    expect(data.aircraftTypes).toEqual(["E175", "CRJ700"]);
    const rows = expandAir(data).map((l) => airRowHtml(l, {}, NOW));
    expect(rows[0]).toContain("N613UX</a> · E175<");
    expect(rows[1]).toContain(" · CRJ700<");
    expect(rows[2]).not.toContain(" · ");
    db.close();
  });

  test("a plane we aren't sure of takes its airline's word, on the row and the map", () => {
    const reader = { getUnverifiedTails: () => new Set(["N1"]), getUnfinishedTypes: () => [] };
    const at = (tail: string, airline: string, aircraftType: string) => ({
      tail,
      airline,
      aircraftType,
    });
    const doubts = doubtsByTail(reader, [
      at("N1", "UA", "E175"),
      at("N2", "UA", "E175"),
      at("N3", "AS", "Boeing 737 MAX 8"),
      at("N4", "AS", "Embraer E175LR"),
    ]);
    expect(doubts).toEqual({ N1: { probably: true }, N3: { likely: true } });
    expect(airRowHtml({ ...row(0, 100), doubt: doubts.N1 }, {}, 50)).toContain(
      "N1</a> · probably<"
    );
    expect(airRowHtml(row(0, 100), {}, 50)).toContain("N1</a><");
  });

  test("the route stays on one line", () => {
    expect(airRowHtml(row(0, 100), {}, 50)).toContain(
      '<span class="whitespace-nowrap text-secondary">SFO → EWR</span>'
    );
  });

  test("the panel is a heading, read apart from its number", () => {
    const db = seeded();
    const html = ReactDOMServer.renderToStaticMarkup(
      <InTheAir
        pulse={computePulse(db, "UA", NOW)}
        site={site}
        basemapHref={null}
        scheduleAt={NOW}
      />
    );
    expect(html).toMatch(/<h2 class="[^"]*">In the air now<\/h2> <div/);
    expect(html).toMatch(/<h3 class="[^"]*">Landing soonest first<\/h3>/);
    db.close();
  });

  test("a line under an hour long says its minutes, in the caption too", () => {
    const db = makeSyntheticDb();
    equipped(db, "N100SY");
    leg(db, "N100SY", "UA10", "ORD", "DEN", NOW - H, NOW + 50 * 60);
    const pulse = computePulse(db, "UA", NOW);
    expect(pulse.through - NOW).toBe(30 * 60);
    const html = ReactDOMServer.renderToStaticMarkup(
      <InTheAir pulse={pulse} site={site} basemapHref={null} scheduleAt={NOW} />
    );
    expect(html).not.toContain("next hour");
    expect(html).toContain("From now through the next 30 minutes: peak 1");
    expect(html).toContain("<span>in 30 min</span>");
    db.close();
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
    expect(at(NOW + H / 2)).toBe(2); // N103SY has left the gate, not the ground
    expect(at(NOW + 42 * 60)).toBe(3); // and now the ground
    expect(at(NOW + 2.5 * H)).toBe(1); // only the Hawaii leg
    expect(at(NOW + 7 * H)).toBe(0);
    const empty = computePulse(db, "UA", NOW + 7 * H);
    expect(empty.legs).toEqual([]);
    db.close();
  });

  test("a plane taxiing out, or due in within minutes, is carried but not counted", () => {
    const db = makeSyntheticDb();
    for (const t of ["N100SY", "N101SY", "N102SY"]) equipped(db, t);
    leg(db, "N100SY", "UA10", "ORD", "DEN", NOW - 5 * 60, NOW + 2 * H); // at the gate or taxiing
    leg(db, "N101SY", "UA11", "ORD", "SFO", NOW - 3 * H, NOW + 5 * 60); // most have landed
    leg(db, "N102SY", "UA12", "ORD", "IAH", NOW - H, NOW + H);
    const pulse = computePulse(db, "UA", NOW);
    expect(pulse.legs.length).toBe(3);
    expect(pulse.now).toBe(1);
    expect(pulse.sparkline[0]).toBe(1);
    // The one taxiing comes into the count when it lifts off, on a page kept open too.
    expect(pulse.legs.filter((l) => isAirborneAt(l, NOW + 15 * 60)).length).toBe(2);
    expect(computePulse(db, "UA", NOW + 15 * 60).now).toBe(2);
    db.close();
  });

  test("the count, the line's first point and the page's script agree at any minute", () => {
    const db = seeded();
    for (let t = NOW - 6 * H; t <= NOW + 7 * H; t += 7 * 60) {
      const pulse = computePulse(db, "UA", t);
      expect(pulse.sparkline[0] ?? 0).toBe(pulse.now);
      expect(pulse.legs.filter((l) => isAirborneAt(l, t)).length).toBe(pulse.now);
    }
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
  // Three planes up this morning, one now: the line, and its peak are
  // the hours ahead the caption names, never the hours already flown.
  function busyMorning(): Db {
    const db = makeSyntheticDb();
    for (const t of ["N100SY", "N101SY", "N102SY", "N103SY"]) equipped(db, t);
    leg(db, "N100SY", "UA10", "ORD", "DEN", NOW - 5 * H, NOW - 2 * H);
    leg(db, "N101SY", "UA11", "ORD", "SFO", NOW - 5 * H, NOW - 2 * H);
    leg(db, "N102SY", "UA12", "ORD", "IAH", NOW - 5 * H, NOW - 2 * H);
    leg(db, "N103SY", "UA13", "DEN", "SFO", NOW - H, NOW + 2 * H + 16 * 60);
    return db;
  }

  test("starts at now, and its peak is from now on", () => {
    const db = busyMorning();
    const pulse = computePulse(db, "UA", NOW);
    expect(pulse.sparkline[0]).toBe(pulse.now);
    expect(pulse.peak).toBe(1);
    // It ends with the last stored landing, not at a promised three days.
    expect(pulse.through).toBe(NOW + 2 * H);
    db.close();
  });

  test("the caption and the image's label say what the line covers", () => {
    const db = busyMorning();
    const site = Object.values(SITES).find((s) => s.scope === "UA");
    if (!site) throw new Error("no UA site");
    const html = ReactDOMServer.renderToStaticMarkup(
      <InTheAir
        pulse={computePulse(db, "UA", NOW)}
        site={site}
        basemapHref={null}
        scheduleAt={NOW}
      />
    );
    expect(html).not.toContain("Next 3 days");
    expect(html).toContain("From now through the next 2 hours: peak 1 in the air at once.");
    expect(html).not.toContain("still filling in");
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
      <InTheAir pulse={pulse} site={site} basemapHref={null} scheduleAt={NOW} />
    );
    expect(html).toContain("From now through the next 3 days: peak 1 in the air at once.");
    // The day farthest off is not all on the schedule yet: its dip is no low.
    expect(html).toContain("The far end reads low: its schedule is still filling in.");
    db.close();
  });
});

describe("the in-the-air block", () => {
  const site = Object.values(SITES).find((s) => s.scope === "UA");
  if (!site) throw new Error("no UA site");
  const render = (pulse: FleetPulse, scheduleAt: number | null = pulse.asOf) =>
    ReactDOMServer.renderToStaticMarkup(
      <InTheAir
        pulse={pulse}
        site={site}
        basemapHref="/static/routes-map.test.svg"
        scheduleAt={scheduleAt}
      />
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
    expect(html.replace(/<!-- -->/g, "")).toContain(
      "A plane is counted from 20 minutes after it is due to leave until 15 minutes before it is due in, less on short hops, to leave out taxiing and early landings."
    );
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
    const html = render(computePulse(db, "UA", NOW), null);
    expect(html).toContain("No flight data right now");
    expect(html).not.toContain("None of them");
    expect(html).not.toContain("glow-accent js-air");
    expect(html).not.toContain(AIR_DATA_ID);
    db.close();
  });

  test("a schedule gone quiet gives its date, and no count, map, board or data", () => {
    const db = seeded();
    const pulse = computePulse(db, "UA", NOW);
    const html = render(pulse, NOW - IN_AIR_SCHEDULE_STALE_SEC - 1);
    expect(html).toContain('id="in-the-air"');
    expect(html).toMatch(/<h2 class="[^"]*">In the air now<\/h2>/);
    expect(html).toContain("Flight schedules were last refreshed");
    for (const drawn of ["js-air", "<img", "<li ", "<svg", AIR_DATA_ID]) {
      expect(html).not.toContain(drawn);
    }
    // At the limit it still counts.
    expect(render(pulse, NOW - IN_AIR_SCHEDULE_STALE_SEC)).toContain('class="js-air-count">2<');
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
