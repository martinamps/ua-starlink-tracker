/**
 * United's CRJ450 is a CRJ200 rebuilt with Starlink (United release, Dec 16,
 * 2026). The sheet listed two CRJ450s with Starlink, N963SW and N973SW, whose
 * last reads on united.com, in August, said "no Wi-Fi": they were read as
 * CRJ200s, before the rebuild. Their settle must not give a flight they fly
 * as CRJ450s a firm "no". A read from the announcement on still decides.
 *
 * And the route board's word for an assigned plane on a CRJ450 route is the
 * flight page's: "No Starlink" for a CRJ200 our checks settled, "Not checked
 * yet" only for one we hold no reading of.
 *
 * Synthetic data, clock set to Dec 18, 2026, 15:00 UTC, the first CRJ450 day.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { resolveFlightVerdict, verdictSummary } from "../src/api/check-flight-core";
import { resolveTailVerdict, setAssignmentFetcher } from "../src/api/flight-verdict";
import { type AssignedStarlink, buildRouteFlightBoard } from "../src/api/route-flights";
import { departureLocalDate } from "../src/database/assignment-log";
import { reconcileConsensus } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { addFleet, addFlight, makeFreshDb, utc } from "./helpers";

const NOW = utc("2026-12-18T15:00:00Z");
const AUG_9 = utc("2026-08-09T16:00:00Z");
const DEC_16 = utc("2026-12-16T18:00:00Z");
const DEC_17 = utc("2026-12-17T18:00:00Z");
const CR4_GID = "1779940540";

let db: Database;

function listCrj450(tail: string): void {
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline, sheet_gid)
     VALUES ('CRJ-450', 'StrLnk', '2026-12-16', ?, 'SkyWest Airlines', 'express', NULL, 'UA', ?)`
  ).run(tail, CR4_GID);
}

function read(tail: string, at: number, wifi: "None" | "Starlink"): void {
  db.query(
    `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, 'UA5001', 1, 'UA')`
  ).run(tail, at, wifi === "Starlink" ? 1 : 0, wifi);
}

function logged(fn: string, tail: string, dep: number): void {
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, 'ORD', 'SBN', ?, NULL, ?, ?, ?, ?)`
  ).run(fn, departureLocalDate("ORD", dep), tail, dep, dep + 3600, NOW - 3600, NOW - 3600);
}

const status = (tail: string) =>
  (
    db
      .query("SELECT starlink_status FROM united_fleet WHERE tail_number = ? AND airline = 'UA'")
      .get(tail) as { starlink_status: string | null }
  ).starlink_status;

const reader = () => createReaderFactory(db)("UA");
const verdict = (fn: string) =>
  resolveFlightVerdict(AIRLINES.UA, reader(), fn, "2026-12-18", { now: NOW, lookupTail: null });

beforeAll(() => {
  setSystemTime(new Date(NOW * 1000));
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();

  // Listed as CRJ450s; last read as CRJ200s with no Wi-Fi, in August.
  for (const [tail, at] of [
    ["N963SW", AUG_9],
    ["N973SW", AUG_9 + 19 * 86400],
  ] as const) {
    addFleet(db, tail, "negative", {
      aircraftType: "CRJ-450",
      verifiedWifi: "None",
      verifiedAt: at,
    });
    listCrj450(tail);
    read(tail, at - 86400, "None");
    read(tail, at, "None");
  }
  // A CRJ450 read again after United named the rebuild, still with no Wi-Fi:
  // a read of the jet as it flies now.
  addFleet(db, "N980SW", "negative", {
    aircraftType: "CRJ-450",
    verifiedWifi: "None",
    verifiedAt: DEC_17,
  });
  listCrj450("N980SW");
  read("N980SW", DEC_17 - 3600, "None");
  read("N980SW", DEC_17, "None");

  // CRJ200s: one our checks settled two days ago, one we hold no reading of.
  addFleet(db, "N460SW", "negative", {
    aircraftType: "Bombardier CRJ-200LR",
    verifiedWifi: "None",
    verifiedAt: DEC_16,
  });
  read("N460SW", DEC_16 - 3600, "None");
  read("N460SW", DEC_16, "None");
  addFleet(db, "N461SW", null, { aircraftType: "Bombardier CRJ-200LR", verifiedAt: null });
  // A CRJ200 the board knows from the log alone, also settled two days ago.
  addFleet(db, "N462SW", "negative", {
    aircraftType: "Bombardier CRJ-200LR",
    verifiedWifi: "None",
    verifiedAt: DEC_16,
  });
  read("N462SW", DEC_16, "None");

  // Today's and tomorrow's departures on the first CRJ450 route.
  addFlight(db, "N963SW", "UA5001", "ORD", utc("2026-12-18T20:00:00Z"), { arrivalAirport: "SBN" });
  addFlight(db, "N980SW", "UA5003", "ORD", utc("2026-12-18T21:00:00Z"), { arrivalAirport: "SBN" });
  addFlight(db, "N460SW", "UA5005", "ORD", utc("2026-12-18T22:00:00Z"), { arrivalAirport: "SBN" });
  addFlight(db, "N461SW", "UA5007", "ORD", utc("2026-12-19T00:30:00Z"), { arrivalAirport: "SBN" });
  logged("UA5009", "N462SW", utc("2026-12-19T13:00:00Z"));
});

afterAll(() => {
  setAssignmentFetcher(null);
  setSystemTime();
});

describe("a CRJ450 settled 'no Wi-Fi' before the rebuild", () => {
  test("before the hourly sweep, the August settle answers a firm no (the fault)", async () => {
    const v = await verdict("UA5001");
    expect(v.kind).toBe("scheduled_no");
  });

  test("the sweep drops the settle; a read since the announcement keeps its own", () => {
    reconcileConsensus(db, NOW);
    expect(status("N963SW")).toBe("unknown");
    expect(status("N973SW")).toBe("unknown");
    expect(status("N980SW")).toBe("negative");
    // CRJ200s are not the rebuilt type: their settles stand.
    expect(status("N460SW")).toBe("negative");
    expect(status("N462SW")).toBe("negative");
    const listing = db
      .query("SELECT verified_wifi FROM starlink_planes WHERE TailNumber = 'N963SW'")
      .get() as { verified_wifi: string | null };
    expect(listing.verified_wifi).toBeNull();
  });

  test("a second sweep leaves it unsettled: the August reads never settle it again", () => {
    reconcileConsensus(db, NOW + 3600);
    expect(status("N963SW")).toBe("unknown");
  });

  test("its flight gets no firm no; the sheet's listing answers it", async () => {
    const v = await verdict("UA5001");
    expect(v.kind).not.toBe("scheduled_no");
    const s = verdictSummary(v);
    expect(s.hasStarlink).not.toBe(false);
  });

  test("a CRJ450 read with no Wi-Fi since the announcement still answers no", async () => {
    const v = await verdict("UA5003");
    expect(v.kind).toBe("scheduled_no");
    expect(verdictSummary(v).hasStarlink).toBe(false);
  });
});

describe("the route board on a CRJ450 route", () => {
  const assigned = (): Map<string, AssignedStarlink | undefined> => {
    const b = buildRouteFlightBoard(AIRLINES.UA, reader(), "ORD", "SBN", { nowSec: NOW });
    return new Map(b.flights.map((r) => [r.flight_number, r.assignment?.starlink]));
  };

  test("a CRJ200 our checks settled says what the flight page says: no", () => {
    const a = assigned();
    expect(a.get("UA5005")).toBe("none");
    expect(a.get("UA5009")).toBe("none");
    // The flight page's word for an unlisted assigned tail (the lookup path).
    expect(resolveTailVerdict(reader(), "N460SW", NOW, false).hasStarlink).toBe(false);
    expect(resolveTailVerdict(reader(), "N462SW", NOW, false).hasStarlink).toBe(false);
  });

  test("a CRJ200 we hold no reading of is not checked yet, on both", () => {
    expect(assigned().get("UA5007")).toBe("unknown");
    expect(resolveTailVerdict(reader(), "N461SW", NOW, false).hasStarlink).toBeNull();
  });

  test("the listed CRJ450 is listed; the one read since the rebuild is no", () => {
    const a = assigned();
    expect(a.get("UA5001")).toBe("listed");
    expect(a.get("UA5003")).toBe("none");
  });
});
