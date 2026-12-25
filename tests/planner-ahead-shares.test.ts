/**
 * The planner weighs an assigned, verified plane by how often such a plane
 * still flew at the leg's departure, by its type and the hours ahead
 * (src/airlines/ahead-shares.ts). It once used 95 percent for every mainline
 * plane and 90 for every regional one, which is the wrong way round: a
 * connection on two regional jets came after one on a 737 MAX that is swapped
 * away one time in four. A plane without Starlink is weighed the same way, by
 * how often one with it flies after all: it was 5 or 10 percent of the flight's
 * usual odds for every type, against about half on the 737-800.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { AHEAD_SHARES, noShare, yesShare } from "../src/airlines/ahead-shares";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { plannerStoredNo } from "../src/api/check-flight-core";
import { renderResults } from "../src/client/route-planner";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { unixNow } from "../src/database/sql/windows";
import { planRoute } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { flightDateWindow } from "../src/utils/airport-tz";
import { addFleet, addFlight, addPlane, makeFreshDb, mcpTool } from "./helpers";

const HOUR = 3600;
const now = unixNow();
// Held still, or at 17:00:00 UTC a flight 48 hours away here is nearer to the planner.
beforeAll(() => setSystemTime(new Date(now * 1000)));
afterAll(() => setSystemTime());
const midday = Math.floor(now / 86400) * 86400 + 86400 + 17 * HOUR;
// Tomorrow at 17:00 UTC is 17 to 41 hours away; the day after when that is near.
const DEPARTS = midday - now >= 25 * HOUR ? midday : midday + 24 * HOUR;
const AHEAD = (DEPARTS - now) / HOUR;
const DATE = new Date(DEPARTS * 1000).toISOString().slice(0, 10);

const MAX9 = "Boeing 737 MAX 9";
const cell = (name: string, band: number) => {
  const c = AHEAD_SHARES.types.find((t) => t.name === name)?.yes[band];
  if (!c) throw new Error(`no figure for ${name}`);
  return c[0] / c[1];
};
const fleet = (name: "mainline" | "express", band: number) =>
  AHEAD_SHARES.fleets[name][band][0] / AHEAD_SHARES.fleets[name][band][1];

function plane(
  db: Database,
  tail: string,
  type: string,
  fn: string,
  pair: [string, string],
  departs: number,
  hours: number,
  airline = "UA"
) {
  addPlane(db, tail, "Starlink", { aircraft: type, airline });
  if (/^(E|CRJ)/.test(type)) {
    db.query("UPDATE starlink_planes SET fleet = 'express' WHERE TailNumber = ?").run(tail);
  }
  addFleet(db, tail, "confirmed", { aircraftType: type, verifiedWifi: "Starlink", airline });
  addFlight(db, tail, fn, pair[0], departs, { arrivalAirport: pair[1], lastUpdated: now, airline });
  db.query("UPDATE upcoming_flights SET arrival_time = ? WHERE flight_number = ?").run(
    departs + hours * HOUR,
    fn
  );
}

/**
 * Denver to Atlanta: by way of Houston on `first` and an E175, or by way of
 * Chicago on two E175s, which takes half an hour longer.
 */
function denverAtlanta(first: string): Database {
  const db = makeFreshDb();
  plane(db, "N27419", first, "UA1864", ["DEN", "IAH"], DEPARTS, 2.3);
  plane(db, "N87306", "E175SC", "UA3601", ["IAH", "ATL"], DEPARTS + 3.8 * HOUR, 1.9);
  plane(db, "N87307", "E175SC", "UA3602", ["DEN", "ORD"], DEPARTS, 2.5);
  plane(db, "N87308", "E175SC", "UA3603", ["ORD", "ATL"], DEPARTS + 4.2 * HOUR, 2);
  return db;
}

const plan = (db: Database, from = "DEN", to = "ATL", scope: "UA" | "AS" = "UA") =>
  planRoute(createReaderFactory(db)(scope), from, to, {
    targetDateUnix: flightDateWindow(DATE)!.mid,
    storedNo: plannerStoredNo(AIRLINES[scope], createReaderFactory(db)(scope)),
  });

describe("the share an assigned plane is weighed by", () => {
  test("its own type's, in its own hours", () => {
    expect(yesShare(MAX9, 5, "mainline")).toBe(cell("737 MAX 9", 0));
    expect(yesShare(MAX9, 30, "mainline")).toBe(cell("737 MAX 9", 2));
    expect(yesShare("E175SC", 30, "express")).toBe(cell("E175", 2));
    // Further than was measured is no surer than the furthest measured.
    expect(yesShare(MAX9, 100, "mainline")).toBe(cell("737 MAX 9", 3));
    expect(yesShare(MAX9, -1, "mainline")).toBe(cell("737 MAX 9", 0));
  });

  test("a type that wasn't scored goes by its fleet's, never a thinner stretch's higher one", () => {
    expect(yesShare("Airbus A321-271NY(XLR)", 30, "mainline")).toBe(fleet("mainline", 2));
    expect(yesShare("CRJ-450", 30, "express")).toBe(fleet("express", 2));
    expect(yesShare("Boeing 777-224(ER)", 14, "mainline")).toBe(fleet("mainline", 1));
    expect(yesShare("Boeing 787-8 Dreamliner", 60, "mainline")).toBe(cell("777, 787 or 767", 2));
    expect(yesShare(null, 5, "mainline")).toBe(fleet("mainline", 0));
  });

  test("regional planes are the surer ones in every stretch, the MAX the least sure", () => {
    for (let band = 0; band < 4; band++) {
      expect(fleet("express", band)).toBeGreaterThan(fleet("mainline", band));
      expect(cell("737 MAX 9", band)).toBeLessThan(cell("737-800", band));
    }
  });
});

describe("a dated plan", () => {
  const vias = (db: Database) => plan(db).itineraries.map((it) => it.via.join());

  test("two regional jets come before a 737 MAX 9 and a regional jet", () => {
    const { itineraries } = plan(denverAtlanta(MAX9));
    expect(itineraries.map((it) => it.via.join())).toEqual(["ORD", "IAH"]);
    const [jets, max] = itineraries;
    expect(max.legs.every((l) => l.confirmed)).toBe(true);
    expect(max.legs[0].probability).toBeCloseTo(yesShare(MAX9, AHEAD, "mainline"), 2);
    expect(jets.legs[0].probability).toBeCloseTo(cell("E175", 2), 2);
  });

  test("no more sure of it on a number that always had Starlink so far", () => {
    const db = denverAtlanta(MAX9);
    for (let d = 3; d <= 14; d++)
      logged(db, "UA1864", "N27419", DEPARTS - d * 24 * HOUR, ["DEN", "IAH"], 2.3);
    db.query("UPDATE flight_assignment_log SET starlink = 1 WHERE flight_number = 'UA1864'").run();
    const max = plan(db).itineraries.find((it) => it.via.join() === "IAH");
    expect(max?.legs[0]).toMatchObject({ flight_number: "UA1864", confirmed: true });
    expect(max?.legs[0].probability).toBeCloseTo(yesShare(MAX9, AHEAD, "mainline"), 2);
  });

  test("beside a mainline type that lasts, the shorter trip still leads", () => {
    expect(vias(denverAtlanta("Airbus A321-271NX"))).toEqual(["IAH", "ORD"]);
  });

  test("of two nonstops on Starlink planes, the one more likely to keep its plane", () => {
    const db = makeFreshDb();
    plane(db, "N27419", MAX9, "UA1864", ["DEN", "ATL"], DEPARTS, 3);
    plane(db, "N44501", "Airbus A321-271NX", "UA2020", ["DEN", "ATL"], DEPARTS + 2 * HOUR, 3);
    expect(plan(db).itineraries[0].legs.map((l) => l.flight_number)).toEqual(["UA2020"]);
  });

  test("another airline's planes keep the older figure", () => {
    const db = makeFreshDb();
    plane(db, "N979AK", MAX9, "AS100", ["SEA", "LAX"], DEPARTS, 2.7, "AS");
    const leg = plan(db, "SEA", "LAX", "AS").itineraries[0]?.legs[0];
    expect(leg).toMatchObject({ confirmed: true, probability: 0.95 });
  });
});

describe("what the reader sees of it", () => {
  const cards = (db: Database) => {
    const out = { innerHTML: "" };
    renderResults(out, plan(db) as never, false);
    return out.innerHTML.split('<div class="itin-card').slice(1);
  };

  test("a MAX a day ahead shows its share, not Yes; the jets that last say Yes", () => {
    const [jets, max] = cards(denverAtlanta(MAX9));
    const pct = `${Math.round(yesShare(MAX9, AHEAD, "mainline") * 100)}%`;
    expect(jets).toContain(">Yes <span");
    expect(max).toContain(`>${pct} <span`);
    expect(max).toContain(`>${pct}</span>`);
    // Its other leg, a regional jet, is the card's only yes.
    expect(max.match(/Yes/g)).toHaveLength(1);
    expect(max).toContain("Starlink plane assigned · planes can be swapped");
  });

  test("the itinerary tool says the same", async () => {
    const { text } = await mcpTool(
      createApp(denverAtlanta(MAX9)),
      SITES.united.canonicalHost,
      "plan_starlink_itinerary",
      { origin: "DEN", destination: "ATL", date: DATE }
    );
    const pct = `${Math.round(yesShare(MAX9, AHEAD, "mainline") * 100)}%`;
    const line = (fn: string) => text.split("\n").find((l) => l.includes(`${fn} `)) ?? "";
    expect(line("UA1864")).toContain(pct);
    expect(line("UA1864")).not.toContain("Yes");
    expect(line("UA3601")).toContain("Yes, assigned to a verified Starlink aircraft");
  });
});

const VIASAT = "N37548";

/** A logged departure of `fn` on `tail`, as a look-up keeps it. */
function logged(
  db: Database,
  fn: string,
  tail: string,
  departs: number,
  [from, to]: [string, string],
  hours: number
) {
  db.query(
    `INSERT INTO flight_assignment_log (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number, starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  ).run(
    fn,
    departureLocalDate(from, departs),
    from,
    to,
    tail,
    departs,
    departs + hours * HOUR,
    now,
    now
  );
}

/**
 * Los Angeles to Chicago by way of San Francisco, on UA220, which flew a
 * Starlink plane on `usual` of the last seven days and is down for a `type`
 * with Viasat on the day, or an hour later on UA222, which had one on `seldom`.
 * UA600 is the nonstop, on the same planes as UA220.
 */
function losAngelesChicago(type: string, usual = 7, seldom = 3): Database {
  const db = makeFreshDb();
  const neo = "Airbus A321-271NX";
  for (const tail of ["N14501", "N14502", "N14503"]) {
    addPlane(db, tail, "Starlink", { aircraft: neo });
    addFleet(db, tail, "confirmed", { aircraftType: neo, verifiedWifi: "Starlink" });
  }
  addFleet(db, VIASAT, "negative", { aircraftType: type, verifiedWifi: "Viasat", verifiedAt: now });
  plane(db, "N14504", neo, "UA210", ["LAX", "SFO"], DEPARTS, 1.3);
  for (let d = 1; d <= 7; d++) {
    const on = (hours: number) => DEPARTS + hours * HOUR - (d + 2) * 24 * HOUR;
    const plane220 = d <= usual ? "N14501" : VIASAT;
    logged(db, "UA220", plane220, on(3), ["SFO", "ORD"], 4);
    logged(db, "UA600", plane220, on(1), ["LAX", "ORD"], 4);
    logged(db, "UA222", d <= seldom ? "N14502" : VIASAT, on(4), ["SFO", "ORD"], 4);
  }
  for (const [fn, hours] of [
    ["UA220", 3],
    ["UA222", 4],
  ] as const)
    addFlight(db, "N14503", fn, "SFO", DEPARTS + (hours - 72) * HOUR, {
      arrivalAirport: "ORD",
      lastUpdated: now,
    });
  logged(db, "UA220", VIASAT, DEPARTS + 3 * HOUR, ["SFO", "ORD"], 4);
  logged(db, "UA600", VIASAT, DEPARTS + HOUR, ["LAX", "ORD"], 4);
  return db;
}

describe("a leg on a plane without Starlink", () => {
  const trip = (db: Database) => plan(db, "LAX", "ORD");

  test("counts by how often such a plane gives way to one with it, by type and hours", () => {
    expect(noShare("Boeing 737-824", 30)).toBeGreaterThan(noShare("Boeing 737-824", 14) ?? 1);
    expect(noShare("Boeing 737-824", 14)).toBeGreaterThan(noShare("Boeing 737-824", 5) ?? 1);
    // Further than two of the counts reach is no surer a no than a day ahead.
    expect(noShare("Boeing 737-824", 60)).toBe(noShare("Boeing 737-824", 30));
    expect(noShare("Boeing 777-224(ER)", 30)).toBeLessThan(0.02);
    for (const type of ["Airbus A321-271NX", "E175SC", "CRJ-450", null])
      expect(noShare(type, 30)).toBeNull();
  });

  test("the nonstop reads that share of its type, never more than its usual odds", () => {
    const base = (type: string, usual?: number) => trip(losAngelesChicago(type, usual)).baseline;
    for (const type of ["Boeing 737-824", MAX9, "Boeing 777-224(ER)"]) {
      expect(base(type)).toMatchObject({ flight_number: "UA600", on_date: { tail: VIASAT } });
      expect(base(type)?.probability).toBeCloseTo(noShare(type, AHEAD) ?? 0, 2);
    }
    const seldom = base("Boeing 737-824", 1)?.probability ?? 1;
    expect(seldom).toBeGreaterThan(0);
    expect(seldom).toBeLessThan(0.4);
  });

  test("a type not counted keeps the older figure, a twentieth of its usual odds", () => {
    const p = trip(losAngelesChicago("Airbus A321-271NX")).baseline?.probability;
    expect(p).toBeGreaterThan(0.03);
    expect(p).toBeLessThanOrEqual(0.05);
  });

  // Nobody has measured such trips, and one with a plane that has Starlink today is the surer.
  test("is no Starlink leg of a trip, however often its type turns", async () => {
    for (const type of ["Boeing 737-824", "Boeing 737-924(ER)", MAX9, "Boeing 777-224(ER)"]) {
      const { itineraries } = trip(losAngelesChicago(type));
      const flights = itineraries.flatMap((it) => it.legs.map((l) => l.flight_number));
      expect(flights).toContain("UA222");
      expect(flights).not.toContain("UA220");
      expect(flights).not.toContain("UA600");
    }
  });

  test("stays in the nonstop line, by name and with its odds", async () => {
    const db = losAngelesChicago("Boeing 737-824");
    const out = { innerHTML: "" };
    renderResults(out, trip(db) as never, false);
    expect(out.innerHTML).toMatch(
      new RegExp(`Nonstop baseline: ~\\d+% Starlink .*on ${VIASAT}, no Starlink so far`)
    );
    expect(out.innerHTML).toContain("#1</span>");
  });

  test("and pushes no connection off the list, not even one with less of it", () => {
    const db = losAngelesChicago("Boeing 737-824", 7, 2);
    db.query("UPDATE starlink_planes SET aircraft = ? WHERE TailNumber = 'N14504'").run(MAX9);
    const { itineraries, baseline } = trip(db);
    const via = itineraries.find((it) => it.via.join() === "SFO");
    expect(via?.legs.map((l) => l.flight_number)).toEqual(["UA210", "UA222"]);
    expect(via?.coverage_ratio).toBeLessThan(baseline?.probability ?? 0);
  });
});

/** `departs` on a Viasat plane, on a flight that otherwise always had a Starlink one. */
function onViasat(
  db: Database,
  fn: string,
  pair: [string, string],
  departs: number,
  hours: number,
  usual = 7
) {
  for (let d = 1; d <= 7; d++)
    logged(db, fn, d <= usual ? "N14501" : VIASAT, departs - (d + 2) * 24 * HOUR, pair, hours);
  logged(db, fn, VIASAT, departs, pair, hours);
}

/** One Starlink plane for the logs, and the 737-800 without it. */
function withViasat(): Database {
  const db = makeFreshDb();
  addPlane(db, "N14501", "Starlink", { aircraft: "Airbus A321-271NX" });
  addFleet(db, "N14501", "confirmed", { verifiedWifi: "Starlink" });
  addFleet(db, VIASAT, "negative", {
    aircraftType: "Boeing 737-824",
    verifiedWifi: "Viasat",
    verifiedAt: now,
  });
  return db;
}

describe("the other leg of a trip, on a plane without Starlink", () => {
  test("shows its odds, and adds none of its hours to the trip's Starlink", () => {
    const db = withViasat();
    plane(db, "N14504", "Airbus A321-271NX", "UA210", ["LAX", "SFO"], DEPARTS, 1.3);
    onViasat(db, "UA220", ["SFO", "ORD"], DEPARTS + 3 * HOUR, 4);
    const found = plan(db, "LAX", "ORD");
    const [it] = found.itineraries;
    expect(it.legs.map((l) => l.flight_number)).toEqual(["UA210", "UA220"]);
    expect(it.legs[1].probability).toBeCloseTo(noShare("Boeing 737-824", AHEAD) ?? 0, 2);
    const starlink = it.legs[0].probability * 1.3;
    expect(it.expected_starlink_hours).toBeCloseTo(starlink, 2);
    expect(it.coverage_ratio).toBeCloseTo(starlink / 5.3, 2);

    const out = { innerHTML: "" };
    renderResults(out, found as never, false);
    expect(out.innerHTML).toContain(`now, ${VIASAT}, has no Starlink`);
    // Its first leg reads "Yes", so it counts whole: 1.3 of 5.3 hours.
    expect(out.innerHTML).toContain("~1.3h of ~5.3h flying expected on Starlink (25%)");
  });

  test("takes no trip with Starlink on every leg off the list", () => {
    const db = withViasat();
    const e175 = "E175SC";
    plane(db, "N87301", e175, "UA5001", ["CLE", "ORD"], DEPARTS, 1);
    plane(db, "N87302", e175, "UA5002", ["ORD", "MCI"], DEPARTS + 2.2 * HOUR, 1);
    plane(db, "N87303", e175, "UA5003", ["MCI", "DEN"], DEPARTS + 4.4 * HOUR, 1);
    plane(db, "N87304", e175, "UA5004", ["CLE", "IAD"], DEPARTS, 1);
    onViasat(db, "UA220", ["IAD", "DEN"], DEPARTS + 2.5 * HOUR, 2);
    const { itineraries } = plan(db, "CLE", "DEN");
    expect(itineraries[0].via).toEqual(["ORD", "MCI"]);
    expect(itineraries.map((it) => it.via.join())).toContain("IAD");
  });

  test("nor does the nonstop on such a plane", () => {
    const db = withViasat();
    const e175 = "E175SC";
    plane(db, "N87301", e175, "UA5001", ["CLE", "ORD"], DEPARTS, 1.1);
    plane(db, "N87302", e175, "UA5002", ["ORD", "MCI"], DEPARTS + 2.2 * HOUR, 1.1);
    plane(db, "N87303", e175, "UA5003", ["MCI", "DEN"], DEPARTS + 4.5 * HOUR, 1.1);
    onViasat(db, "UA600", ["CLE", "DEN"], DEPARTS, 5);
    const { itineraries, baseline } = plan(db, "CLE", "DEN");
    expect(baseline).toMatchObject({ flight_number: "UA600", on_date: { basis: "no_starlink" } });
    expect(itineraries.map((it) => it.via.join())).toContain("ORD,MCI");
  });

  test("and beside it the nonstop on such a plane has no Starlink hours either", async () => {
    const db = withViasat();
    plane(db, "N14504", "Airbus A321-271NX", "UA210", ["LAX", "SFO"], DEPARTS, 1.3);
    onViasat(db, "UA220", ["SFO", "ORD"], DEPARTS + 3 * HOUR, 4);
    onViasat(db, "UA600", ["LAX", "ORD"], DEPARTS, 4);
    const found = plan(db, "LAX", "ORD");
    expect(found.itineraries[0].expected_starlink_hours).toBeGreaterThan(1);
    expect(found.baseline).toMatchObject({ flight_number: "UA600", expected_starlink_hours: 0 });
    expect(found.baseline?.probability).toBeCloseTo(noShare("Boeing 737-824", AHEAD) ?? 0, 2);

    const out = { innerHTML: "" };
    renderResults(out, found as never, false);
    expect(out.innerHTML).toMatch(/Nonstop baseline: ~\d+% Starlink · ~4\.0h flying/);
    expect(out.innerHTML).toContain("Starlink hours leave this flight out");

    const { text } = await mcpTool(
      createApp(db),
      SITES.united.canonicalHost,
      "plan_starlink_itinerary",
      { origin: "LAX", destination: "ORD", date: DATE }
    );
    const nonstop = text.split("\n").find((l) => /nonstop/i.test(l) && l.includes("flying")) ?? "";
    expect(nonstop).toMatch(/% Starlink · ~4(\.0)?h flying/);
  });
});

describe("the nonstop line", () => {
  const nonstop = (often: number) => {
    const db = withViasat();
    onViasat(db, "UA600", ["LAX", "ORD"], DEPARTS, 4);
    for (let d = 1; d <= 7; d++)
      logged(
        db,
        "UA700",
        d <= often ? "N14501" : VIASAT,
        DEPARTS + 2 * HOUR - (d + 2) * 24 * HOUR,
        ["LAX", "ORD"],
        4
      );
    return plan(db, "LAX", "ORD").baseline?.flight_number;
  };

  test("names a flight that often has Starlink before one on a plane without it", () => {
    expect(nonstop(3)).toBe("UA700");
  });

  test("but not one that seldom does", () => {
    expect(nonstop(0)).toBe("UA600");
  });
});
