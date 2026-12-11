/**
 * A tail our lookups saw on a United number gets a fleet row, so discovery
 * reads it before FR24's list or the sheet names it (N758EV, 4 Dec 2026),
 * and that row moves no count until a list names it or it is equipped.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { logFlightAssignments } from "../src/database/assignment-log";
import {
  getNextPlanesToVerify,
  getTotalCount,
  refreshFleetMeta,
  syncSpreadsheetToFleet,
  upsertFleetAircraft,
} from "../src/database/database";
import { programmeRoster } from "../src/database/roster";
import { admitSightedTails, getSightedTailsWithoutRow } from "../src/database/sighted-tails";
import { addFleet, addPlane, makeFreshDb } from "./helpers";

const NOW = 1_796_982_000;
const HOUR = 3600;

function sight(
  db: Database,
  tail: string,
  flight: string,
  departure: number,
  airline = "UA"
): void {
  logFlightAssignments(
    db,
    airline,
    tail,
    [
      {
        flight_number: flight,
        departure_airport: "DEN",
        arrival_airport: "ROW",
        departure_time: departure,
        arrival_time: departure + 2 * HOUR,
      },
    ],
    NOW - 3 * HOUR,
    NOW - 3 * HOUR,
    "lookup"
  );
}

function rosterTails(db: Database): string[] {
  return programmeRoster(db, "UA").map((t) => t.tail_number);
}

function row(db: Database, tail: string) {
  return db
    .query(
      `SELECT first_seen_source, fleet, starlink_status, next_check_after, sighting_only, airline
       FROM united_fleet WHERE tail_number = ?`
    )
    .get(tail) as {
    first_seen_source: string;
    fleet: string;
    starlink_status: string;
    next_check_after: number;
    sighting_only: number | null;
    airline: string;
  } | null;
}

function withRoster(): Database {
  const db = makeFreshDb();
  addFleet(db, "N101UA", "negative");
  addFleet(db, "N102UA", "unknown");
  db.query("UPDATE united_fleet SET fleet = 'mainline'").run();
  return db;
}

describe("a sighted tail gets a fleet row", () => {
  test("an Express number makes an unread express row that discovery picks up", () => {
    const db = withRoster();
    sight(db, "N690SK", "UA5209", NOW - 20 * HOUR);

    expect(admitSightedTails(db, "UA", NOW)).toEqual(["N690SK"]);
    expect(row(db, "N690SK")).toEqual({
      first_seen_source: "sighting",
      fleet: "express",
      starlink_status: "unknown",
      next_check_after: 0,
      sighting_only: 1,
      airline: "UA",
    });
    expect(getNextPlanesToVerify(db, 1, "UA", NOW).map((p) => p.tail_number)).toEqual(["N690SK"]);
    db.close();
  });

  test("a scheduled flight counts, and a mainline number makes a mainline row", () => {
    const db = withRoster();
    sight(db, "N12345", "UA123", NOW + 30 * HOUR);
    expect(admitSightedTails(db, "UA", NOW)).toEqual(["N12345"]);
    expect(row(db, "N12345")?.fleet).toBe("mainline");
    db.close();
  });

  test("a sighting moved to flown_assignments still counts", () => {
    const db = withRoster();
    sight(db, "N758EV", "UA5573", NOW - 10 * 24 * HOUR);
    db.exec(
      "INSERT INTO flown_assignments SELECT * FROM flight_assignment_log; DELETE FROM flight_assignment_log;"
    );
    expect(admitSightedTails(db, "UA", NOW)).toEqual(["N758EV"]);
    db.close();
  });

  test("a lookup under the operator's prefix is logged as United's number", () => {
    const db = withRoster();
    sight(db, "N601SK", "SKW5209", NOW - 2 * HOUR);
    expect(admitSightedTails(db, "UA", NOW)).toEqual(["N601SK"]);
    db.close();
  });

  test("a second run adds nothing", () => {
    const db = withRoster();
    sight(db, "N690SK", "UA5209", NOW - 20 * HOUR);
    admitSightedTails(db, "UA", NOW);
    expect(admitSightedTails(db, "UA", NOW + HOUR)).toEqual([]);
    expect(getSightedTailsWithoutRow(db, "UA", NOW + HOUR)).toEqual([]);
    db.close();
  });
});

describe("what is not a sighting of a United plane", () => {
  test("a partner codeshare number, or another airline's flight", () => {
    const db = withRoster();
    sight(db, "N602SK", "UA8800", NOW - 2 * HOUR);
    sight(db, "N603SK", "AS2300", NOW - 2 * HOUR, "AS");
    expect(admitSightedTails(db, "UA", NOW)).toEqual([]);
    expect(admitSightedTails(db, "AS", NOW)).toEqual([]);
    expect(row(db, "N602SK")).toBeNull();
    expect(row(db, "N603SK")).toBeNull();
    db.close();
  });

  test("a sighting older than 30 days, or one a later lookup withdrew", () => {
    const db = withRoster();
    sight(db, "N604SK", "UA5209", NOW - 31 * 24 * HOUR);
    sight(db, "N605SK", "UA5210", NOW - 2 * HOUR);
    db.query("UPDATE flight_assignment_log SET withdrawn_at = ? WHERE tail_number = 'N605SK'").run(
      NOW - HOUR
    );
    expect(admitSightedTails(db, "UA", NOW)).toEqual([]);
    db.close();
  });

  test("a tail with a row under any airline is left as it is", () => {
    const db = withRoster();
    addFleet(db, "N606SK", "confirmed", { airline: "AS" });
    sight(db, "N606SK", "UA5209", NOW - 2 * HOUR);
    sight(db, "N101UA", "UA5209", NOW - 2 * HOUR);
    expect(admitSightedTails(db, "UA", NOW)).toEqual([]);
    expect(row(db, "N606SK")?.airline).toBe("AS");
    expect(row(db, "N101UA")?.first_seen_source).toBe("test");
    db.close();
  });

  test("the membership gate still refuses a tail the FAA files as no airliner", () => {
    const db = withRoster();
    db.query(
      `INSERT INTO faa_registry (tail_number, faa_status, faa_model, last_refreshed)
       VALUES ('N607SK', 'V', 'CESSNA 208B', 1)`
    ).run();
    sight(db, "N607SK", "UA5209", NOW - 2 * HOUR);
    expect(admitSightedTails(db, "UA", NOW)).toEqual([]);
    expect(row(db, "N607SK")).toBeNull();
    db.close();
  });
});

describe("the counts", () => {
  test("a sighting-only row moves neither the roster nor the headline", () => {
    const db = withRoster();
    refreshFleetMeta(db, "UA");
    const before = getTotalCount(db, "UA");
    sight(db, "N690SK", "UA5209", NOW - 20 * HOUR);
    admitSightedTails(db, "UA", NOW);
    refreshFleetMeta(db, "UA");

    expect(getTotalCount(db, "UA")).toBe(before);
    expect(rosterTails(db)).not.toContain("N690SK");
    db.close();
  });

  test("FR24's list naming the tail puts it on the roster", () => {
    const db = withRoster();
    sight(db, "N690SK", "UA5209", NOW - 20 * HOUR);
    admitSightedTails(db, "UA", NOW);
    upsertFleetAircraft(db, "N690SK", "CRJ-550", "fr24", "express", null, "UA");

    expect(row(db, "N690SK")?.sighting_only).toBeNull();
    expect(row(db, "N690SK")?.first_seen_source).toBe("sighting");
    expect(rosterTails(db)).toContain("N690SK");
    db.close();
  });

  test("the sheet naming the tail puts it on the roster", () => {
    const db = withRoster();
    sight(db, "N690SK", "UA5209", NOW - 20 * HOUR);
    admitSightedTails(db, "UA", NOW);
    addPlane(db, "N690SK", null, { aircraft: "CRJ-550" });
    syncSpreadsheetToFleet(db, "UA");

    expect(row(db, "N690SK")?.sighting_only).toBeNull();
    expect(rosterTails(db)).toContain("N690SK");
    db.close();
  });

  test("a sighting-only row found equipped counts on both sides", () => {
    const db = withRoster();
    sight(db, "N690SK", "UA5209", NOW - 20 * HOUR);
    admitSightedTails(db, "UA", NOW);
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
       VALUES ('CRJ-550', 'Starlink', '2026-12-11', 'N690SK', 'SkyWest', 'express', 'Starlink', 'UA')`
    ).run();
    db.query(
      "UPDATE united_fleet SET starlink_status = 'confirmed', verified_wifi = 'Starlink' WHERE tail_number = 'N690SK'"
    ).run();

    const tail = programmeRoster(db, "UA").find((t) => t.tail_number === "N690SK");
    expect(tail?.equipped).toBe(true);
    db.close();
  });
});
