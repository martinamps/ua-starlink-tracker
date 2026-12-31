/**
 * A plane flies one leg at a time. Flightradar24 sometimes lists two days of
 * one plane at once: N142SY's list read on 20 Dec 2026 held ICT-DEN-PSC-SFO
 * and SFO-PSP-SFO-BOI-DEN over the same hours of 22 Dec, and both days start
 * where it could have been. Legs whose hours overlap are held back from the
 * schedule, so a flight on one is answered as one with no stored plane: the
 * live lookup where the ask makes one, odds where it doesn't, never a yes
 * from the row. Fixed clock, seeded rows, lookups stubbed.
 */

import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import {
  archivePastDepartures,
  recordFirstFlights,
  updateFlights,
  withoutOverlappingLegs,
} from "../src/database/database";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, jsonOf, makeSyntheticDb, utc } from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
const HUB_HOST = "airlinestarlinktracker.com";
// When the flight updater read N142SY's list.
const NOW = utc("2026-12-20T18:38:00Z");

type Leg = {
  flight_number: string;
  departure_airport: string;
  arrival_airport: string;
  departure_time: number;
  arrival_time: number;
  departed_at?: number;
};
const leg = (fn: string, from: string, to: string, dep: string, arr: string): Leg => ({
  flight_number: fn,
  departure_airport: from,
  arrival_airport: to,
  departure_time: utc(`2026-12-${dep}:00Z`),
  arrival_time: utc(`2026-12-${arr}:00Z`),
});

// The list as stored, in UTC: 21 Dec ends at Wichita, then two days at once.
const toDenver = leg("OO6038", "RDD", "DEN", "21T20:48", "21T23:30");
const toWichita = leg("OO4788", "DEN", "ICT", "22T00:30", "22T02:02");
const wichitaDay = [
  leg("OO5662", "ICT", "DEN", "22T15:00", "22T17:01"),
  leg("OO5298", "DEN", "PSC", "22T18:20", "22T21:14"),
  leg("OO5468", "PSC", "SFO", "22T21:55", "23T00:20"),
  leg("OO5706", "SFO", "MFR", "23T01:07", "23T02:39"),
];
const sanFranciscoDay = [
  leg("OO5967", "SFO", "PSP", "22T15:00", "22T16:41"),
  leg("OO5957", "PSP", "SFO", "22T17:22", "22T19:25"),
  leg("OO5435", "SFO", "BOI", "22T21:50", "22T23:41"),
  leg("OO4738", "BOI", "DEN", "23T00:25", "23T02:42"),
];
const n142sy = [toDenver, toWichita, ...wichitaDay, ...sanFranciscoDay];

const numbers = (legs: readonly Leg[]) => legs.map((l) => l.flight_number);

describe("withoutOverlappingLegs", () => {
  test("two days over the same hours: every leg of both is held, the rest stay", () => {
    expect(numbers(withoutOverlappingLegs(n142sy))).toEqual(["OO6038", "OO4788"]);
  });

  test("a leg that leaves as the last one lands overlaps nothing", () => {
    const next = { ...leg("OO5662", "ICT", "DEN", "22T02:02", "22T04:00") };
    expect(numbers(withoutOverlappingLegs([toWichita, next]))).toEqual(["OO4788", "OO5662"]);
  });

  test("a leg that has left stays; the unflown legs it overlaps are held", () => {
    // N35204's list on 20 Dec: in the air from Guadalajara while also due
    // out of Houston for Cleveland.
    const flying = {
      ...leg("UAL2141", "GDL", "IAH", "21T11:45", "21T14:02"),
      departed_at: utc("2026-12-21T11:52:00Z"),
    };
    const stale = leg("UAL544", "IAH", "CLE", "21T13:25", "21T16:16");
    expect(numbers(withoutOverlappingLegs([flying, stale]))).toEqual(["UAL2141"]);
  });

  test("two legs that both left over the same hours are both held: one read is wrong", () => {
    const a = { ...wichitaDay[0], departed_at: wichitaDay[0].departure_time };
    const b = { ...sanFranciscoDay[0], departed_at: sanFranciscoDay[0].departure_time };
    expect(withoutOverlappingLegs([a, b])).toEqual([]);
  });

  test("a leg with no arrival after its departure has no hours to compare, and stays", () => {
    const open = { ...wichitaDay[0], arrival_time: 0 };
    expect(numbers(withoutOverlappingLegs([open, sanFranciscoDay[0]]))).toEqual([
      "OO5662",
      "OO5967",
    ]);
  });
});

describe("updateFlights holds back a plane's overlapping legs", () => {
  beforeEach(() => setSystemTime(new Date(NOW * 1000)));
  afterEach(() => setSystemTime());

  test("stores the legs that fit together, says how many it held, still learns every route", () => {
    const db = makeSyntheticDb();
    addPlane(db, "N142SY", "Starlink", { aircraft: "ERJ-175" });

    expect(updateFlights(db, "N142SY", n142sy)).toBe(8);

    const stored = db
      .query(
        "SELECT flight_number FROM upcoming_flights WHERE tail_number = ? ORDER BY departure_time"
      )
      .all("N142SY") as { flight_number: string }[];
    expect(stored.map((r) => r.flight_number)).toEqual(["OO6038", "OO4788"]);

    // The routes are real, whichever plane flies them.
    const routes = db
      .query("SELECT origin, destination FROM flight_routes WHERE flight_number = ?")
      .all("UA5967");
    expect(routes).toEqual([{ origin: "SFO", destination: "PSP" }]);

    // Only what the schedule holds is logged as this plane's.
    const logged = db
      .query("SELECT DISTINCT flight_number FROM flight_assignment_log WHERE tail_number = ?")
      .all("N142SY") as { flight_number: string }[];
    expect(logged.map((r) => r.flight_number).sort()).toEqual(["UA4788", "UA6038"]);
    db.close();
  });

  test("a list with no overlap is stored whole", () => {
    const db = makeSyntheticDb();
    addPlane(db, "N142SY", "Starlink", { aircraft: "ERJ-175" });
    expect(updateFlights(db, "N142SY", [toDenver, toWichita, ...wichitaDay])).toBe(0);
    const count = db
      .query("SELECT COUNT(*) AS n FROM upcoming_flights WHERE tail_number = ?")
      .get("N142SY") as { n: number };
    expect(count.n).toBe(6);
    db.close();
  });
});

describe("a flight on a held leg is never a yes from that leg", () => {
  beforeEach(() => setSystemTime(new Date(NOW * 1000)));
  afterEach(() => {
    setSystemTime();
    setAssignmentFetcher(null);
  });

  function seeded() {
    const db = makeSyntheticDb();
    addPlane(db, "N142SY", "Starlink", { aircraft: "ERJ-175" });
    addFleet(db, "N142SY", "confirmed", { aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
    addFleet(db, "N12345", "negative", {
      aircraftType: "ERJ-175",
      verifiedWifi: "Viasat",
      verifiedAt: NOW,
    });
    updateFlights(db, "N142SY", n142sy);
    return db;
  }

  const lookupNaming = (tail: string, asked: string[]) =>
    setAssignmentFetcher(async (fn) => {
      asked.push(fn);
      const l = sanFranciscoDay[0];
      return [
        {
          origin: l.departure_airport,
          destination: l.arrival_airport,
          departure_time: l.departure_time,
          arrival_time: l.arrival_time,
          tail_number: tail,
          aircraft_model: "Embraer E175",
        },
      ];
    });
  const ask = (fn: string, date: string) => `/api/check-flight?flight_number=${fn}&date=${date}`;

  test("the lookup's plane answers: another plane gives that plane's no", async () => {
    const asked: string[] = [];
    lookupNaming("N12345", asked);
    const app = createApp(seeded());
    const held = await jsonOf(app, ask("UA5967", "2026-12-22"), UA_HOST);
    expect(held.hasStarlink).toBe(false);
    expect(held.method).toBe("fr24_tail_lookup");
    expect(held.fallback.segments.map((s: { tail_number: string }) => s.tail_number)).toEqual([
      "N12345",
    ]);
    expect(asked).toEqual(["UA5967"]);
  });

  test("a lookup that still names the plane gives the yes, from the lookup", async () => {
    const asked: string[] = [];
    lookupNaming("N142SY", asked);
    const app = createApp(seeded());
    const held = await jsonOf(app, ask("UA5967", "2026-12-22"), UA_HOST);
    expect(held.hasStarlink).toBe(true);
    expect(held.method).toBe("fr24_tail_lookup");
    expect(asked).toEqual(["UA5967"]);
  });

  test("a stored leg still answers from the schedule, with no lookup", async () => {
    const asked: string[] = [];
    setAssignmentFetcher(async (fn) => {
      asked.push(fn);
      return [];
    });
    const app = createApp(seeded());
    // 00:30 UTC on 22 Dec is the evening of 21 Dec at Denver.
    const kept = await jsonOf(app, ask("UA4788", "2026-12-21"), UA_HOST);
    expect(kept.hasStarlink).toBe(true);
    expect(kept.flights.map((f: { tail_number: string }) => f.tail_number)).toEqual(["N142SY"]);
    expect(asked).toEqual([]);
  });

  test("with no lookup made (the hub), a held leg's flight is not a yes on that plane", async () => {
    setAssignmentFetcher(async () => {
      throw new Error("the hub makes no lookup");
    });
    const app = createApp(seeded());
    const hub = await jsonOf(
      app,
      "/api/check-any-flight?flight_number=UA5967&date=2026-12-22",
      HUB_HOST
    );
    expect(hub.hasStarlink).not.toBe(true);
    expect(JSON.stringify(hub.flights ?? [])).not.toContain("N142SY");
  });
});

// The first-flight watch names a new plane's earliest stored departure and is
// kept for good, refuted only by an earlier one in departure_log. A held leg
// is never stored, so never archived: the plane may have flown it, and the
// watch has to abstain rather than name a later leg as the first.
describe("the first-flight watch abstains over a held stretch", () => {
  afterEach(() => setSystemTime());

  // Found by our checks on 20 Dec, the day of the read above.
  function newPlane() {
    const db = makeSyntheticDb();
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
       VALUES ('ERJ-175', 'Starlink', 'discovery', 'UA-express', '2026-12-20', 'N142SY', 'SkyWest', 'express', 'Starlink', 'UA')`
    ).run();
    // Scheduled pairs, so the watch's ferry rule has no say here.
    for (const [from, to] of [
      ["RDD", "DEN"],
      ["MFR", "SFO"],
    ]) {
      db.query(
        "INSERT INTO bts_monthly_routes (month, origin, dest, performed) VALUES ('2026-06', ?, ?, 30)"
      ).run(from, to);
    }
    return db;
  }
  const readAt = (db: ReturnType<typeof newPlane>, at: string, legs: Leg[]) => {
    setSystemTime(new Date(utc(at) * 1000));
    return updateFlights(db, "N142SY", legs);
  };
  const named = (db: ReturnType<typeof newPlane>, at: string) =>
    recordFirstFlights(db, utc(at)).map((f) => f.flight_number);

  // After the doubled 22 Dec, a read lists one day: the plane is at Medford. A
  // first flight also needs a read from after it left that lists it still.
  const fromMedford = leg("OO5707", "MFR", "SFO", "23T14:00", "23T15:30");
  const gone = (l: Leg): Leg => ({ ...l, departed_at: l.departure_time + 600 });
  const readMedford = (db: ReturnType<typeof newPlane>) => {
    expect(readAt(db, "2026-12-23T03:00:00Z", [fromMedford])).toBe(0);
    expect(readAt(db, "2026-12-23T14:30:00Z", [gone(fromMedford)])).toBe(0);
  };

  test("a leg held between the install and the first stored departure: no first flight", () => {
    const db = newPlane();
    expect(readAt(db, "2026-12-20T18:38:00Z", [...wichitaDay, ...sanFranciscoDay])).toBe(8);
    readMedford(db);
    expect(named(db, "2026-12-23T15:00:00Z")).toEqual([]);
    // The held legs alone stop it: without them, Medford would be named.
    db.query("DELETE FROM overlap_held_legs").run();
    expect(named(db, "2026-12-23T15:00:00Z")).toEqual(["OO5707"]);
    db.close();
  });

  test("held legs after the first stored departure don't stop it", () => {
    const db = newPlane();
    expect(readAt(db, "2026-12-20T18:38:00Z", n142sy)).toBe(8);
    expect(readAt(db, "2026-12-21T20:58:00Z", [gone(toDenver), ...n142sy.slice(1)])).toBe(8);
    expect(named(db, "2026-12-21T21:00:00Z")).toEqual(["OO6038"]);
    db.close();
  });

  test("a leg held before the install date is no evidence", () => {
    const db = newPlane();
    db.query(
      "UPDATE starlink_planes SET DateFound = '2026-12-23' WHERE TailNumber = 'N142SY'"
    ).run();
    // The legs of both days that leave on 22 Dec, before the install date.
    const before22 = [...wichitaDay.slice(0, 3), ...sanFranciscoDay.slice(0, 3)];
    expect(readAt(db, "2026-12-20T18:38:00Z", before22)).toBe(6);
    readMedford(db);
    expect(named(db, "2026-12-23T15:00:00Z")).toEqual(["OO5707"]);
    db.close();
  });

  test("another airline's held legs never stop this one's", () => {
    const db = newPlane();
    db.query(
      "INSERT INTO overlap_held_legs (tail_number, airline, departure_time, held_at) VALUES (?, 'HA', ?, ?)"
    ).run("N142SY", wichitaDay[0].departure_time, NOW);
    readMedford(db);
    expect(named(db, "2026-12-23T15:00:00Z")).toEqual(["OO5707"]);
    db.close();
  });

  test("held legs are trimmed with the departure log", () => {
    const db = newPlane();
    readAt(db, "2026-12-20T18:38:00Z", [...wichitaDay, ...sanFranciscoDay]);
    const count = () =>
      (db.query("SELECT COUNT(*) AS n FROM overlap_held_legs").get() as { n: number }).n;
    // Two legs leave Wichita and San Francisco at the same minute: one row.
    expect(count()).toBe(7);
    archivePastDepartures(db, utc("2027-01-10T00:00:00Z"));
    expect(count()).toBe(7);
    archivePastDepartures(db, utc("2027-01-30T00:00:00Z"));
    expect(count()).toBe(0);
    db.close();
  });
});
