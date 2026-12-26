/**
 * A nonstop pair's band comes from the aircraft that flew it, not the number.
 *
 * Seen live on 21 Dec: the hub compare priced United SFO-HNL at 36%-77%. The
 * 77% was United Express's share, credited because UA3907, a 3000-range
 * number, was on the pair, but UA3907 flew it on a 737 MAX 8 and no regional
 * jet flies the route. A number reads as most of its placed departures on the
 * pair flew; one no logged aircraft places keeps its band.
 *
 * The numbers are the ones the pair's route board lists. SFO-EWR and DEN-HNL
 * still read 37-78% after that, though their boards list only mainline
 * numbers on mainline jets: the compare also took route-cache rows the board
 * leaves out, last seen before the week or failing its history rule, and
 * priced them by number range on pairs no regional jet can fly.
 *
 * A pair the board lists nothing on this week is read from its records, not
 * from its absence. Newark-Nantucket, a summer Express route, read mainline's
 * 37% in December: nobody flew it, so the Express share it "lacked" proved
 * nothing.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { noStarlinkPlaneSeen } from "../src/components/ui/format";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import {
  compareRouteForAirline,
  observedSubfleets,
  routeBoardFlights,
} from "../src/scripts/starlink-predictor";
import { addPlane, makeFreshDb } from "./helpers";

describe("route compare: the band of the aircraft seen on the pair", () => {
  const now = unixNow();
  let db: Database;
  const ua = () => createReaderFactory(db)("UA");

  function rostered(tail: string, type: string, fleet: string, starlink: boolean) {
    db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, fleet, first_seen_source,
         first_seen_at, last_seen_at, starlink_status, airline)
       VALUES (?, ?, ?, 'test', 1, 1, ?, 'UA')`
    ).run(tail, type, fleet, starlink ? "confirmed" : "negative");
    if (starlink) addPlane(db, tail, "Starlink", { aircraft: type });
  }

  function route(
    fn: string,
    o: string,
    d: string,
    { lastSeenDaysAgo = 1, seen = 1, durationSec = 18000 } = {}
  ) {
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(fn, o, d, durationSec, now - 90 * DAY_SEC, now - lastSeenDaysAgo * DAY_SEC, seen);
  }

  function logged(fn: string, tail: string, o: string, d: string, daysAgo: number) {
    const dep = now - daysAgo * DAY_SEC;
    db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
    ).run(fn, departureLocalDate(o, dep), o, d, tail, dep, dep + 5 * 3600, dep, dep);
  }

  /** A departure past the log's week, in the flown record's year. */
  function flown(fn: string, tail: string, o: string, d: string, daysAgo: number, blockH = 11) {
    const dep = now - daysAgo * DAY_SEC;
    db.query(
      `INSERT INTO flown_assignments
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
    ).run(fn, departureLocalDate(o, dep), o, d, tail, dep, dep + blockH * 3600, dep, dep);
  }

  beforeAll(() => {
    db = makeFreshDb();
    // Express 2 of 2 equipped, mainline 1 of 4: the bands read 100% and 25%.
    rostered("N101EX", "Embraer E175LR", "express", true);
    rostered("N102EX", "Embraer E175LR", "express", true);
    rostered("N201UA", "Boeing 737 MAX 9", "mainline", true);
    rostered("N202UA", "Boeing 737 MAX 8", "mainline", false);
    rostered("N203UA", "Boeing 777-222", "mainline", false);
    rostered("N204UA", "Boeing 757-224", "mainline", false);

    // SFO-HNL: two mainline numbers and a 3000-range one, all on mainline jets.
    route("UA638", "SFO", "HNL");
    // Held an hour ago, so the feed itself is fresh.
    route("UA300", "HNL", "SFO", { lastSeenDaysAgo: 1 / 24 });
    route("UA3907", "SFO", "HNL");
    logged("UA638", "N201UA", "SFO", "HNL", 2);
    logged("UA300", "N203UA", "HNL", "SFO", 3);
    logged("UA3907", "N202UA", "SFO", "HNL", 20);
    // The same number elsewhere on a regional jet says nothing about this pair.
    logged("UA3907", "N101EX", "SFO", "RNO", 1);

    // SFO-RNO: a 3000-range number on its own band's aircraft.
    route("UA3907", "SFO", "RNO");
    // SFO-SBP: a mainline-range number flown by a regional jet.
    route("UA1200", "SFO", "SBP");
    logged("UA1200", "N102EX", "SFO", "SBP", 4);
    // SFO-PDX: a mainline number on mainline jets but for one swap.
    route("UA1300", "SFO", "PDX");
    for (const daysAgo of [2, 3, 5, 6]) logged("UA1300", "N201UA", "SFO", "PDX", daysAgo);
    logged("UA1300", "N101EX", "SFO", "PDX", 4);
    // SFO-SMF: a 5000-range number whose only aircraft we can't place.
    route("UA5100", "SFO", "SMF");
    logged("UA5100", "N999ZZ", "SFO", "SMF", 2);
    // SFO-MRY: a 5000-range number no logged aircraft places keeps its band
    // (seen twice, as the route board's history rule asks of a regional number).
    route("UA5500", "SFO", "MRY", { seen: 2 });
    route("UA1000", "SFO", "MRY");

    // SFO-EWR: a mainline number on a 757 this week, and a 5000-range number
    // the route cache last saw two months ago, with no aircraft logged.
    route("UA2480", "SFO", "EWR", { durationSec: 19800 });
    logged("UA2480", "N204UA", "SFO", "EWR", 2);
    route("UA5600", "EWR", "SFO", { lastSeenDaysAgo: 60, seen: 6, durationSec: 19800 });
    // DEN-HNL: a mainline number on a 777, and a 3000-range number the cache
    // holds this week on a block time no regional jet flies.
    route("UA384", "DEN", "HNL", { durationSec: 27000 });
    logged("UA384", "N203UA", "DEN", "HNL", 3);
    route("UA3920", "DEN", "HNL", { seen: 4, durationSec: 27000 });

    // ORD-OMA: regional jets this week; United's own planes, which we don't
    // poll without Starlink, were last looked up 12 days ago.
    route("UA5300", "ORD", "OMA", { seen: 4, durationSec: 5400 });
    logged("UA5300", "N101EX", "ORD", "OMA", 2);
    flown("UA1800", "N204UA", "OMA", "ORD", 12, 2);
    // DEN-ASE: regional jets this week, and on the one older number too,
    // though it is a mainline-range one.
    route("UA5400", "DEN", "ASE", { seen: 4, durationSec: 3600 });
    logged("UA5400", "N102EX", "DEN", "ASE", 2);
    flown("UA1900", "N101EX", "DEN", "ASE", 12, 1);

    // EWR-ACK: a summer Express route, last flown five months ago.
    route("UA5700", "EWR", "ACK", { lastSeenDaysAgo: 150, seen: 30, durationSec: 4800 });
    route("UA5701", "ACK", "EWR", { lastSeenDaysAgo: 150, seen: 28, durationSec: 4800 });
    // SFO-NRT: a mainline number the cache last saw 40 days ago.
    route("UA837", "SFO", "NRT", { lastSeenDaysAgo: 40, seen: 5, durationSec: 39600 });
    // RNO-HNL: United serves both airports (SFO-RNO, SFO-HNL), never the pair.
    // LAX-LHR: a 777 nonstop only lookups have seen, past the log's week, so
    // it is on no route-cache row.
    flown("UA935", "N203UA", "LHR", "LAX", 12);
    flown("UA935", "N203UA", "LHR", "LAX", 30);
    // IAH-AMS: a daily 777 nonstop one lookup caught, once in the record.
    flown("UA20", "N203UA", "IAH", "AMS", 21);
    // EWR-DEL: the same, but the feed gave no arrival, which is stored as 0.
    flown("UA82", "N203UA", "EWR", "DEL", 21);
    db.query("UPDATE flown_assignments SET arrival_time = 0 WHERE flight_number = 'UA82'").run();
    // SFO-BZN: a regional number held once, as a lookup miss leaves.
    flown("UA4801", "N101EX", "SFO", "BZN", 40, 2);
  });
  afterAll(() => db.close());

  test("a 3000-range number flown by a 737 is mainline on that pair", () => {
    expect([...observedSubfleets(AIRLINES.UA, ua(), "SFO", "HNL")]).toEqual(["mainline"]);
    // Either way round.
    expect([...observedSubfleets(AIRLINES.UA, ua(), "HNL", "SFO")]).toEqual(["mainline"]);
  });

  test("a pair flown only by mainline jets gets no Express share", () => {
    const r = compareRouteForAirline(AIRLINES.UA, ua(), "SFO", "HNL");
    expect(r?.kind).toBe("observed_single");
    expect(r?.breakdown.map((b) => b.key)).toEqual(["mainline"]);
    expect(r?.probability).toBeCloseTo(0.25, 6);
    expect(r?.hi).toBeUndefined();
  });

  test("a number on its own band's aircraft keeps that band", () => {
    expect([...observedSubfleets(AIRLINES.UA, ua(), "SFO", "RNO")]).toEqual(["express"]);
  });

  test("a mainline-range number flown by a regional jet is Express on that pair", () => {
    expect([...observedSubfleets(AIRLINES.UA, ua(), "SFO", "SBP")]).toEqual(["express"]);
  });

  test("one swap doesn't add a band: the number reads as most of its departures flew", () => {
    expect([...observedSubfleets(AIRLINES.UA, ua(), "SFO", "PDX")]).toEqual(["mainline"]);
  });

  test("an aircraft we can't place leaves the number to its band", () => {
    expect([...observedSubfleets(AIRLINES.UA, ua(), "SFO", "SMF")]).toEqual(["express"]);
  });

  test("a number no logged aircraft places is read by its band", () => {
    expect([...observedSubfleets(AIRLINES.UA, ua(), "SFO", "MRY")].sort()).toEqual([
      "express",
      "mainline",
    ]);
    const r = compareRouteForAirline(AIRLINES.UA, ua(), "SFO", "MRY");
    expect(r?.kind).toBe("observed_mixed");
    expect(r?.lo).toBeCloseTo(0.25, 6);
    expect(r?.hi).toBeCloseTo(1, 6);
  });

  test("a regional-range number the board leaves out adds no Express share", () => {
    for (const [o, d] of [
      ["SFO", "EWR"],
      ["DEN", "HNL"],
    ]) {
      expect([...observedSubfleets(AIRLINES.UA, ua(), o, d)], `${o}-${d}`).toEqual(["mainline"]);
      const r = compareRouteForAirline(AIRLINES.UA, ua(), o, d);
      expect(r?.kind, `${o}-${d}`).toBe("observed_single");
      expect(r?.probability, `${o}-${d}`).toBeCloseTo(0.25, 6);
    }
  });

  /** The answers of a feed that last refreshed a flight two days ago. */
  function onQuietFeed(check: () => void) {
    db.exec("BEGIN");
    try {
      db.query("UPDATE flight_routes SET last_seen_at = min(last_seen_at, ?)").run(
        now - 2 * DAY_SEC
      );
      check();
    } finally {
      db.exec("ROLLBACK");
    }
  }

  test("a pair none of whose Starlink planes flew this week gets no share of either fleet", () => {
    for (const [o, d] of [
      ["EWR", "ACK"],
      ["ACK", "EWR"],
      ["SFO", "NRT"],
    ]) {
      const r = compareRouteForAirline(AIRLINES.UA, ua(), o, d);
      expect(r, `${o}-${d}`).toMatchObject({
        kind: "no_data",
        probability: -1,
        breakdown: [],
        starlinkUnseen: true,
        reason: noStarlinkPlaneSeen("United"),
      });
    }
  });

  test("on a quiet feed such a pair reads its records, not an absent Express share", () => {
    onQuietFeed(() => {
      const r = compareRouteForAirline(AIRLINES.UA, ua(), "EWR", "ACK");
      expect(r?.kind).toBe("observed_mixed");
      expect(r?.breakdown.map((b) => b.key)).toEqual(["express", "mainline"]);
      expect(r?.lo).toBeCloseTo(0.25, 6);
      expect(r?.hi).toBeCloseTo(1, 6);
      expect(r?.reason).toBe(
        "United Express on the flights seen here · no flight seen this week. United mainline, if it flies this route too: ~25%"
      );
      expect(compareRouteForAirline(AIRLINES.UA, ua(), "ACK", "EWR")).toEqual(r);
    });
  });

  test("Express alone this week: mainline on record earlier is said to be", () => {
    for (const [o, d] of [
      ["ORD", "OMA"],
      ["OMA", "ORD"],
    ]) {
      const r = compareRouteForAirline(AIRLINES.UA, ua(), o, d);
      expect(r?.reason, `${o}-${d}`).toBe(
        "United Express on the flights seen here this week. United mainline, seen here earlier: ~25%"
      );
      // The words alone: the week still decides the figures.
      expect(r).toMatchObject({ kind: "observed_mixed", lo: 0.25, hi: 1, probability: 0.625 });
    }
  });

  test("Express alone this week and on record: mainline is only a possibility", () => {
    const r = compareRouteForAirline(AIRLINES.UA, ua(), "DEN", "ASE");
    expect(r?.reason).toBe(
      "United Express on the flights seen here this week. United mainline, if it flies this route too: ~25%"
    );
  });

  test("on a quiet feed a mainline pair nobody flew this week reads mainline, and says so", () => {
    onQuietFeed(() => {
      const r = compareRouteForAirline(AIRLINES.UA, ua(), "SFO", "NRT");
      expect(r?.kind).toBe("observed_single");
      expect(r?.breakdown.map((b) => b.key)).toEqual(["mainline"]);
      expect(r?.probability).toBeCloseTo(0.25, 6);
      expect(r?.reason).toEndWith(" · no flight seen this week");
    });
  });

  test("a nonstop only lookups have seen reads from the flown record past the week", () => {
    for (const [o, d] of [
      ["LAX", "LHR"],
      ["LHR", "LAX"],
    ]) {
      const r = compareRouteForAirline(AIRLINES.UA, ua(), o, d);
      expect(r?.kind, `${o}-${d}`).toBe("observed_single");
      expect(r?.breakdown.map((b) => b.key)).toEqual(["mainline"]);
      expect(r?.reason).toEndWith(" · no flight seen this week");
    }
  });

  test("a mainline nonstop held once in the flown record reads mainline", () => {
    const r = compareRouteForAirline(AIRLINES.UA, ua(), "AMS", "IAH");
    expect(r?.breakdown.map((b) => b.key)).toEqual(["mainline"]);
    expect(r?.reason).toEndWith(" · no flight seen this week");
  });

  test("a nonstop held once with no arrival time still reads mainline", () => {
    const r = compareRouteForAirline(AIRLINES.UA, ua(), "EWR", "DEL");
    expect(r?.breakdown.map((b) => b.key)).toEqual(["mainline"]);
  });

  test("a regional number held once in the flown record is no nonstop", () => {
    expect(compareRouteForAirline(AIRLINES.UA, ua(), "SFO", "BZN")?.kind).toBe("no_data");
  });

  test("a pair with no nonstop on record gets no figure, though United serves both ends", () => {
    expect(ua().airlineServesAirports(["UA", "UAL"], "RNO", "HNL")).toBe(true);
    const r = compareRouteForAirline(AIRLINES.UA, ua(), "RNO", "HNL");
    expect(r?.kind).toBe("no_data");
    expect(r?.probability).toBe(-1);
    expect(r?.breakdown).toEqual([]);
  });

  test("a pair flown this week keeps its reading, with no note", () => {
    for (const [o, d] of [
      ["SFO", "HNL"],
      ["SFO", "EWR"],
      ["SFO", "MRY"],
    ]) {
      const r = compareRouteForAirline(AIRLINES.UA, ua(), o, d);
      expect(r?.reason, `${o}-${d}`).not.toContain("this week");
    }
  });

  test("the compare reads the numbers the route board lists", () => {
    const listed = (o: string, d: string) => {
      const { legsByFlight, sightings } = routeBoardFlights(ua(), o, d, now);
      return [...new Set([...legsByFlight.keys(), ...sightings.keys()])].sort();
    };
    expect(listed("SFO", "EWR")).toEqual(["UA2480"]);
    expect(listed("EWR", "SFO")).toEqual([]);
    expect(listed("DEN", "HNL")).toEqual(["UA384"]);
    expect(listed("SFO", "MRY")).toEqual(["UA1000", "UA5500"]);
  });
});
