// A nonstop on no schedule, cache or log is read from the radar sweep, which
// follows every United plane. Radar must see it flown on two dates; the
// government's route census only settles an end no receiver hears.

import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { upsertAdsbFlightDraws } from "../src/database/adsb-flight-draws";
import { RADAR_PAIR_DAYS, getRadarPairFlights } from "../src/database/radar-pairs";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC } from "../src/database/sql/windows";
import { runAdsbSweepShadow } from "../src/scripts/adsb-sweep";
import { compareRouteForAirline, pairSubfleets } from "../src/scripts/starlink-predictor";
import { airportCoords } from "../src/utils/airport-geo";
import { makeFreshDb } from "./helpers";

const NOW = Date.parse("2026-12-26T12:00:00Z") / 1000;
const HOUR = 3600;
let db: Database;

const at = (iso: string) => Date.parse(iso) / 1000;
const pair = (o: string, d: string, now = NOW) =>
  [...new Set(getRadarPairFlights(db, "UA", o, d, now).map((f) => f.flight_number))].sort();

function rostered(tail: string, type: string, fleet: string, equipped: boolean) {
  db.query(
    `INSERT INTO united_fleet
       (tail_number, aircraft_type, fleet, starlink_status, first_seen_source, first_seen_at,
        last_seen_at, airline)
     VALUES (?, ?, ?, ?, 'test', ?, ?, 'UA')`
  ).run(tail, type, fleet, equipped ? "confirmed" : "negative", NOW, NOW);
  if (!equipped) return;
  db.query(
    `INSERT INTO starlink_planes
       (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, airline,
        verified_wifi)
     VALUES (?, 'StrLnk', 'gid', 'test', '2026-01-01', ?, 'United', ?, 'UA', 'Starlink')`
  ).run(type, tail, fleet);
}

const census = (o: string, d: string, month = "2026-10") => {
  for (const [a, b] of [
    [o, d],
    [d, o],
  ])
    db.query(
      "INSERT INTO bts_monthly_routes (month, origin, dest, performed) VALUES (?, ?, ?, 60)"
    ).run(month, a, b);
};

interface Flown {
  /** Airport seen on the ground there, or null where nobody did. */
  from?: string | null;
  to?: string | null;
  /** Where it was first and last heard in the air: a code, for just outside it. */
  heardFrom?: string | null;
  heardTo?: string | null;
  hours?: number;
  /** Hours in the air under the number after `to`: it flew on. */
  onward?: number;
}

/** One departure, as the sweep stores it. */
function flew(fn: string, tail: string, dep: number, f: Flown) {
  const { from = null, to = null, heardFrom = from, heardTo = to, hours = 1, onward = 0 } = f;
  const landed = dep + hours * HOUR;
  const last = onward ? landed + onward * HOUR : landed;
  for (let t = dep; t <= last; t += HOUR) {
    upsertAdsbFlightDraws(db, [{ flight_number: fn, tail_number: tail, observed_at: t }]);
  }
  upsertAdsbFlightDraws(db, [{ flight_number: fn, tail_number: tail, observed_at: last }]);
  db.query(
    `UPDATE adsb_flight_draws SET origin = ?, destination = ?, landed_at = ?
     WHERE flight_number = ? AND tail_number = ? AND first_seen = ?`
  ).run(from, to, to ? landed + 300 : null, fn, tail, dep);
  const heard = (when: number, code: string | null) => {
    if (!code) return;
    // Some 14 miles north of the field.
    const [lat, lon] = airportCoords(code) ?? [0, 0];
    db.query(
      `INSERT INTO adsb_observations
         (observed_at, tail_number, callsign, airborne, ground_speed, lat, lon, provider)
       VALUES (?, ?, 'TEST', 1, 220, ?, ?, 'test')`
    ).run(when, tail, lat + 0.2, lon);
  };
  heard(dep, heardFrom);
  heard(last, heardTo);
}

beforeEach(() => {
  db?.close();
  db = makeFreshDb();
  // Express 2 of 2 equipped, mainline 1 of 4: the bands read 100% and 25%.
  rostered("N101EX", "Embraer E175LR", "express", true);
  rostered("N102EX", "Embraer E175LR", "express", true);
  rostered("N201UA", "Boeing 737 MAX 9", "mainline", true);
  rostered("N202UA", "Boeing 737 MAX 8", "mainline", false);
  rostered("N203UA", "Boeing 777-222", "mainline", false);
  rostered("N204UA", "Boeing 757-224", "mainline", false);
});
afterAll(() => {
  setSystemTime();
  db.close();
});

const ago = (days: number) => NOW - days * DAY_SEC;

describe("a route only radar has seen", () => {
  test("Houston-Jackson: no ground sighting at either end, but the census lists it", () => {
    census("IAH", "JAN");
    for (const d of [1, 2, 4])
      flew("UA6101", "N101EX", ago(d), { heardFrom: "IAH", heardTo: "JAN" });
    expect(pair("IAH", "JAN")).toEqual(["UA6101"]);
    expect(pair("JAN", "IAH")).toEqual(["UA6101"]);
    setSystemTime(new Date(NOW * 1000));
    const ua = createReaderFactory(db)("UA");
    const r = compareRouteForAirline(AIRLINES.UA, ua, "IAH", "JAN");
    expect(r).toMatchObject({ kind: "observed_mixed", lo: 0.25, hi: 1 });
    expect(r?.reason).toBe(
      "United Express on the flights seen here this week. United mainline, if it flies this route too: ~25%"
    );
    setSystemTime();
  });

  test("Newark-Eagle, two Saturdays: on the ground at both ends, on no census", () => {
    for (const d of [7, 14]) flew("UA1984", "N204UA", ago(d), { from: "EWR", to: "EGE", hours: 4 });
    const ua = createReaderFactory(db)("UA");
    expect(pairSubfleets(AIRLINES.UA, ua, "EGE", "EWR", NOW)).toEqual({
      seen: new Set(["mainline"]),
      thisWeek: true,
    });
    // A day on, the last Saturday is out of the week, and the answer says so.
    const later = pairSubfleets(AIRLINES.UA, ua, "EGE", "EWR", NOW + DAY_SEC);
    expect(later).toEqual({ seen: new Set(["mainline"]), thisWeek: false });
  });

  test("sightings where the ramp went unheard don't speak against the route", () => {
    for (const d of [2, 9]) flew("UA1984", "N204UA", ago(d), { from: "EWR", to: "EGE", hours: 4 });
    for (const d of [3, 4, 5, 6]) {
      flew("UA1984", "N204UA", ago(d), { from: "EWR", heardTo: "EGE", hours: 4 });
      flew("UA1984", "N203UA", ago(d) + 60, { from: "EWR", heardTo: null, hours: 4 });
    }
    expect(pair("EWR", "EGE")).toEqual(["UA1984"]);
  });

  test("the aircraft decides the band, not the number", () => {
    for (const d of [1, 2]) flew("UA1200", "N101EX", ago(d), { from: "DEN", to: "GSO", hours: 3 });
    const { seen } = pairSubfleets(AIRLINES.UA, createReaderFactory(db)("UA"), "DEN", "GSO", NOW);
    expect([...seen]).toEqual(["express"]);
  });

  test("a pair on record is still read from its record", () => {
    for (const d of [1, 2]) flew("UA5700", "N101EX", ago(d), { from: "EWR", to: "ACK" });
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES ('UA1500', 'EWR', 'ACK', 4800, ?, ?, 9), ('UA1', 'SFO', 'SIN', 60000, ?, ?, 9)`
    ).run(ago(90), ago(60), ago(90), ago(1));
    const { seen, thisWeek } = pairSubfleets(
      AIRLINES.UA,
      createReaderFactory(db)("UA"),
      "EWR",
      "ACK",
      NOW
    );
    expect([[...seen], thisWeek]).toEqual([["mainline"], false]);
  });

  test("no other airline's reader sees United's radar", () => {
    for (const d of [1, 2]) flew("UA1984", "N204UA", ago(d), { from: "EWR", to: "EGE", hours: 4 });
    const readers = createReaderFactory(db);
    expect(readers("UA").getRadarPairFlights("EWR", "EGE", NOW)).toHaveLength(2);
    expect(readers("AS").getRadarPairFlights("EWR", "EGE", NOW)).toEqual([]);
    expect(readers("ALL").getRadarPairFlights("EWR", "EGE", NOW)).toEqual([]);
  });
});

describe("what never makes a route", () => {
  test("a diversion: UA875 came down at Fairbanks on its way to Tokyo", () => {
    const dep = at("2026-12-08T20:00:00Z");
    flew("UA875", "N203UA", dep, { from: "SFO", to: "FAI", hours: 4 });
    // It flew on the next day, under the same number.
    flew("UA875", "N203UA", dep + 22 * HOUR, { from: "FAI", to: "HND", hours: 7 });
    for (const d of [3, 4, 5])
      flew("UA875", "N203UA", ago(d), { from: "SFO", to: "HND", hours: 11 });
    expect(pair("SFO", "FAI")).toEqual([]);
    expect(pair("FAI", "HND")).toEqual([]);
    expect(pair("SFO", "HND")).toEqual(["UA875"]);
  });

  test("the same diversion twice: the number ends elsewhere on more days", () => {
    for (const d of [2, 9]) flew("UA5500", "N101EX", ago(d), { from: "DEN", to: "GJT" });
    for (const d of [3, 4, 5]) flew("UA5500", "N101EX", ago(d), { from: "DEN", heardTo: "ASE" });
    expect(pair("DEN", "GJT")).toEqual([]);
  });

  test("a diversion that refuelled and flew on, twice", () => {
    for (const d of [2, 9])
      flew("UA875", "N203UA", ago(d), {
        from: "SFO",
        to: "FAI",
        hours: 4,
        onward: 9,
        heardTo: null,
      });
    expect(pair("SFO", "FAI")).toEqual([]);
  });

  test("the same, with Tokyo out of every receiver's reach", () => {
    for (const d of [2, 9]) flew("UA875", "N203UA", ago(d), { from: "SFO", to: "FAI", hours: 4 });
    expect(pair("SFO", "FAI")).toEqual(["UA875"]);
    for (const d of [3, 4, 5])
      flew("UA875", "N203UA", ago(d), { from: "SFO", heardTo: null, hours: 10 });
    expect(pair("SFO", "FAI")).toEqual([]);
  });

  test("a one-day charter, out and back", () => {
    flew("UA2500", "N204UA", ago(3), { from: "SFO", to: "GSO", hours: 5 });
    flew("UA2501", "N204UA", ago(3) + 9 * HOUR, { from: "GSO", to: "SFO", hours: 5 });
    expect(pair("SFO", "GSO")).toEqual([]);
  });

  test("ferry flights: an Express number on a mainline jet, and charter numbers", () => {
    for (const d of [2, 5]) {
      flew("UA3874", "N204UA", ago(d), { from: "EWR", to: "ICT", hours: 3 });
      flew("UA7100", "N204UA", ago(d) + 12 * HOUR, { from: "EWR", to: "ICT", hours: 3 });
    }
    expect(pair("EWR", "ICT")).toEqual([]);
  });

  test("a pair with a fit line's station, unless the census lists it", () => {
    for (const d of [2, 5]) flew("UA1500", "N204UA", ago(d), { from: "ORD", to: "MLB", hours: 3 });
    expect(pair("ORD", "MLB")).toEqual(["UA1500"]);
    db.query(
      `INSERT INTO fleet_progress_tails (airline, segment, type_code, tail, state, mod_location, fetched_at)
       VALUES ('UA', 'mainline', '738', 'N1', 'in_work', 'MLB', ?)`
    ).run(NOW);
    expect(pair("ORD", "MLB")).toEqual([]);
    census("ORD", "MLB");
    expect(pair("ORD", "MLB")).toEqual(["UA1500"]);
  });

  test("a route that ended with the last season, though the census lists it", () => {
    census("ORD", "TVC");
    for (const d of [1, 2, 3])
      flew("UA4400", "N101EX", ago(RADAR_PAIR_DAYS + d), { from: "ORD", to: "TVC" });
    expect(pair("ORD", "TVC")).toEqual([]);
  });

  test("the census alone", () => {
    census("ORD", "DEC");
    const r = compareRouteForAirline(AIRLINES.UA, createReaderFactory(db)("UA"), "ORD", "DEC");
    expect(r?.kind).toBe("no_data");
  });

  test("an airborne position alone, on a pair the census lacks", () => {
    for (const d of [1, 2, 3])
      flew("UA6101", "N101EX", ago(d), { heardFrom: "IAH", heardTo: "JAN" });
    expect(pair("IAH", "JAN")).toEqual([]);
  });

  test("the airport next door: Springfield's flight is not Decatur's", () => {
    census("ORD", "DEC");
    census("ORD", "SPI");
    for (const d of [1, 2, 3]) flew("UA5300", "N101EX", ago(d), { from: "ORD", heardTo: "SPI" });
    expect(pair("ORD", "SPI")).toEqual(["UA5300"]);
    expect(pair("ORD", "DEC")).toEqual([]);
  });

  test("a flight with a stop nobody saw is no nonstop between its ends", () => {
    census("SFO", "DEN");
    // SFO-BOI-DEN under one number: longer in the air than the nonstop can be.
    for (const d of [1, 2, 3])
      flew("UA1123", "N204UA", ago(d), { from: "SFO", heardTo: "DEN", hours: 5 });
    expect(pair("SFO", "DEN")).toEqual([]);
  });
});

describe("a flight with several legs", () => {
  // UA154, the island hopper: one number and one jet, on the ground under an
  // hour at each stop, so the sweep may keep the legs as one departure.
  test("its first leg is a route from the third time on; its ends never are", () => {
    const hop = (d: number) => {
      flew("UA154", "N204UA", ago(d), { from: "HNL", to: "MAJ", hours: 5 });
      flew("UA154", "N204UA", ago(d) + 5 * HOUR + 2700, { heardTo: "KWA", hours: 1 });
    };
    hop(2);
    hop(4);
    expect(pair("HNL", "MAJ")).toEqual([]);
    hop(6);
    expect(pair("HNL", "MAJ")).toEqual(["UA154"]);
    expect(pair("HNL", "KWA")).toEqual([]);
  });

  test("a daily through flight on the census keeps its first leg", () => {
    census("SFO", "BOI");
    for (const d of [1, 2, 3])
      flew("UA1123", "N204UA", ago(d), {
        from: "SFO",
        to: "BOI",
        hours: 1,
        onward: 2,
        heardTo: "DEN",
      });
    expect(pair("SFO", "BOI")).toEqual(["UA1123"]);
    expect(pair("SFO", "DEN")).toEqual([]);
  });
});

describe("through the sweep itself", () => {
  test("three days of Houston-Jackson, heard only once clear of each field", async () => {
    census("IAH", "JAN");
    const [iah, jan] = [airportCoords("IAH") ?? [0, 0], airportCoords("JAN") ?? [0, 0]];
    const sweep = async (when: number, part: number) => {
      setSystemTime(new Date(when * 1000));
      const lat = iah[0] + (jan[0] - iah[0]) * part;
      const lon = iah[1] + (jan[1] - iah[1]) * part;
      const plane = { r: "N101EX", flight: "SKW6101", alt_baro: 9000, gs: 300, lat, lon };
      const fetcher = (async () =>
        new Response(JSON.stringify({ ac: [plane] }), { status: 200 })) as unknown as typeof fetch;
      expect((await runAdsbSweepShadow(db, fetcher)).outcome).toBe("success");
    };
    for (const d of [3, 2, 1]) {
      for (const [minute, part] of [
        [0, 0.07],
        [20, 0.4],
        [40, 0.7],
        [55, 0.95],
      ])
        await sweep(ago(d) + minute * 60, part);
    }
    setSystemTime();
    expect(pair("IAH", "JAN")).toEqual(["UA6101"]);
    expect(getRadarPairFlights(db, "UA", "IAH", "JAN", NOW)).toHaveLength(3);
  });
});

describe("dates are the departure airport's own", () => {
  test("a red-eye either side of midnight UTC is one date", () => {
    // 15:30 and 22:30 in San Francisco on 20 Dec: 20 and 21 Dec in UTC.
    flew("UA1700", "N204UA", at("2026-12-20T23:30:00Z"), { from: "SFO", to: "EGE", hours: 2 });
    flew("UA1700", "N202UA", at("2026-12-21T06:30:00Z"), { from: "SFO", to: "EGE", hours: 2 });
    expect(pair("SFO", "EGE")).toEqual([]);
    flew("UA1700", "N202UA", at("2026-12-22T06:30:00Z"), { from: "SFO", to: "EGE", hours: 2 });
    expect(pair("SFO", "EGE")).toEqual(["UA1700"]);
  });

  test("across the date line: two Adelaide dates on one UTC day are two", () => {
    // 11:00 on 20 Dec and 09:00 on 21 Dec in Adelaide.
    flew("UA190", "N203UA", at("2026-12-20T00:30:00Z"), { from: "ADL", to: "SFO", hours: 14 });
    flew("UA190", "N202UA", at("2026-12-20T22:30:00Z"), { from: "ADL", to: "SFO", hours: 14 });
    expect(pair("ADL", "SFO")).toEqual(["UA190"]);
  });

  test("the answer is the same at every hour of the day", () => {
    census("IAH", "JAN");
    for (const d of [1, 3, 5]) {
      flew("UA6101", "N101EX", ago(d), { heardFrom: "IAH", heardTo: "JAN" });
      flew("UA1984", "N204UA", ago(d), { from: "EWR", to: "EGE", hours: 4 });
    }
    flew("UA875", "N203UA", ago(2), { from: "SFO", to: "FAI", hours: 4 });
    for (let h = 0; h < 48; h++) {
      const now = NOW + h * HOUR;
      expect([pair("IAH", "JAN", now), pair("EWR", "EGE", now), pair("SFO", "FAI", now)]).toEqual([
        ["UA6101"],
        ["UA1984"],
        [],
      ]);
    }
  });
});
