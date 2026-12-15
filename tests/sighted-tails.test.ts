/**
 * A tail our lookups saw on a United number gets a fleet row, so discovery
 * reads it before FR24's list or the sheet names it (N758EV, 4 Dec 2026),
 * and that row moves no count until a list names it or it is equipped.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { logFlightAssignments } from "../src/database/assignment-log";
import {
  getFleetDiscoveryStats,
  getNextPlanesToVerify,
  getTotalCount,
  logVerification,
  refreshFleetMeta,
  syncSpreadsheetToFleet,
  upsertFleetAircraft,
} from "../src/database/database";
import { programmeRoster } from "../src/database/roster";
import {
  SIGHTING_WINDOW_DAYS,
  admitSightedTails,
  getSightedTailsWithoutRow,
  retireStaleSightedTails,
} from "../src/database/sighted-tails";
import { TRAILING_WINDOW_DAYS } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, jsonOf, makeFreshDb } from "./helpers";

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
    expect(getNextPlanesToVerify(db, 5, "UA", NOW).map((p) => p.tail_number)).toContain("N690SK");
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

describe("the discovery queue", () => {
  test("a sighted tail waits behind a listed tail never read", () => {
    const db = withRoster();
    sight(db, "N690SK", "UA5209", NOW - 20 * HOUR);
    admitSightedTails(db, "UA", NOW);
    db.query("UPDATE united_fleet SET next_check_after = 0, discovery_priority = 0.95").run();
    db.query("UPDATE united_fleet SET discovery_priority = 0.1 WHERE tail_number = 'N102UA'").run();

    expect(getNextPlanesToVerify(db, 3, "UA", NOW).map((p) => p.tail_number)).toEqual([
      "N102UA",
      "N690SK",
      "N101UA",
    ]);
    expect(
      getNextPlanesToVerify(db, 3, "UA", NOW, { listedOnly: true }).map((p) => p.tail_number)
    ).toEqual(["N102UA", "N101UA"]);
    db.close();
  });
});

describe("a sighting-only row ages out", () => {
  const DAY = 24 * HOUR;
  const LATER = NOW + (SIGHTING_WINDOW_DAYS + 1) * DAY;

  /** N690SK seen once, 20 hours before NOW, its row made then. */
  function sighted(): Database {
    const db = withRoster();
    sight(db, "N690SK", "UA5209", NOW - 20 * HOUR);
    admitSightedTails(db, "UA", NOW);
    db.query("UPDATE united_fleet SET first_seen_at = ? WHERE tail_number = 'N690SK'").run(NOW);
    return db;
  }

  test("the window is the code's own trailing window", () => {
    expect(SIGHTING_WINDOW_DAYS).toBe(TRAILING_WINDOW_DAYS);
  });

  test("unseen for the window and named by nothing, the row goes; nothing else does", () => {
    const db = sighted();
    expect(retireStaleSightedTails(db, "UA", NOW)).toEqual([]);
    expect(retireStaleSightedTails(db, "UA", NOW + (SIGHTING_WINDOW_DAYS - 1) * DAY)).toEqual([]);

    expect(retireStaleSightedTails(db, "UA", LATER)).toEqual(["N690SK"]);
    expect(row(db, "N690SK")).toBeNull();
    expect(row(db, "N101UA")).not.toBeNull();
    expect(row(db, "N102UA")).not.toBeNull();
    // Its sighting is still logged, and too old to make the row again.
    expect(admitSightedTails(db, "UA", LATER)).toEqual([]);
    db.close();
  });

  test("a later sighting keeps it, and one after it has gone makes it again", () => {
    const db = sighted();
    sight(db, "N690SK", "UA5210", LATER - 5 * DAY);
    expect(retireStaleSightedTails(db, "UA", LATER)).toEqual([]);

    const muchLater = LATER + SIGHTING_WINDOW_DAYS * DAY;
    expect(retireStaleSightedTails(db, "UA", muchLater)).toEqual(["N690SK"]);
    sight(db, "N690SK", "UA5211", muchLater - HOUR);
    expect(admitSightedTails(db, "UA", muchLater)).toEqual(["N690SK"]);
    db.close();
  });

  test("a sighting a later lookup withdrew keeps nothing", () => {
    const db = sighted();
    sight(db, "N690SK", "UA5210", LATER - 5 * DAY);
    db.query(
      "UPDATE flight_assignment_log SET withdrawn_at = ? WHERE tail_number = 'N690SK' AND flight_number = 'UA5210'"
    ).run(LATER - 4 * DAY);
    expect(retireStaleSightedTails(db, "UA", LATER)).toEqual(["N690SK"]);
    db.close();
  });

  test("a row younger than the window stays, whatever its sightings", () => {
    const db = sighted();
    db.query("UPDATE united_fleet SET first_seen_at = ? WHERE tail_number = 'N690SK'").run(
      LATER - DAY
    );
    expect(retireStaleSightedTails(db, "UA", LATER)).toEqual([]);
    db.close();
  });

  test("a row a list names, or that holds any reading, stays", () => {
    const keeps: Array<[string, (db: Database) => void]> = [
      [
        "FR24's list",
        (db) => upsertFleetAircraft(db, "N690SK", "CRJ-550", "fr24", "express", null, "UA"),
      ],
      ["the sheet", (db) => addPlane(db, "N690SK", null, { aircraft: "CRJ-550" })],
      [
        "a progress sheet",
        (db) =>
          db
            .query(
              `INSERT INTO fleet_progress_tails (airline, segment, type_code, tail, state, fetched_at)
               VALUES ('UA', 'express', 'CR5', 'N690SK', 'pending', 1)`
            )
            .run(),
      ],
      [
        "a fleet guide",
        (db) =>
          db
            .query(
              `INSERT INTO fleet_guide_tails (airline, tail_number, section, program_type, mark, guide_updated, fetched_at)
               VALUES ('UA', 'N690SK', 'x', 'x', 'none', '2026-12-01', 1)`
            )
            .run(),
      ],
      [
        "an undecided reading",
        (db) =>
          logVerification(db, {
            tail_number: "N690SK",
            source: "united",
            has_starlink: false,
            wifi_provider: "Viasat",
            aircraft_type: null,
            flight_number: "UA5209",
            error: null,
            airline: "UA",
          }),
      ],
      [
        "a verdict",
        (db) =>
          db
            .query(
              "UPDATE united_fleet SET starlink_status = 'negative' WHERE tail_number = 'N690SK'"
            )
            .run(),
      ],
      [
        "a recent sighting kept only in flown_assignments",
        (db) => {
          sight(db, "N690SK", "UA5210", LATER - 5 * DAY);
          db.exec(
            "INSERT INTO flown_assignments SELECT * FROM flight_assignment_log; DELETE FROM flight_assignment_log;"
          );
        },
      ],
      [
        "a check that failed but still read Starlink or not",
        (db) =>
          logVerification(db, {
            tail_number: "N690SK",
            source: "united",
            has_starlink: false,
            wifi_provider: null,
            aircraft_type: null,
            flight_number: "UA5209",
            error: "Aircraft mismatch: flight has N1",
            airline: "UA",
          }),
      ],
      [
        "a check that failed but still read a provider",
        (db) =>
          logVerification(db, {
            tail_number: "N690SK",
            source: "united",
            has_starlink: null,
            wifi_provider: "Viasat",
            aircraft_type: null,
            flight_number: "UA5209",
            error: "Aircraft mismatch: flight has N1",
            airline: "UA",
          }),
      ],
      [
        "a verified time on the row",
        (db) =>
          db
            .query("UPDATE united_fleet SET verified_at = ? WHERE tail_number = 'N690SK'")
            .run(NOW + DAY),
      ],
      [
        "a wifi result on the row",
        (db) =>
          db
            .query("UPDATE united_fleet SET verified_wifi = 'Viasat' WHERE tail_number = 'N690SK'")
            .run(),
      ],
    ];
    for (const [what, hold] of keeps) {
      const db = sighted();
      hold(db);
      expect([what, retireStaleSightedTails(db, "UA", LATER)]).toEqual([what, []]);
      expect([what, row(db, "N690SK") !== null]).toEqual([what, true]);
      db.close();
    }
  });

  test("a failed check is no reading", () => {
    const db = sighted();
    logVerification(db, {
      tail_number: "N690SK",
      source: "united",
      has_starlink: null,
      wifi_provider: null,
      aircraft_type: null,
      flight_number: "UA5209",
      error: "Timed out",
      airline: "UA",
    });
    expect(retireStaleSightedTails(db, "UA", LATER)).toEqual(["N690SK"]);
    db.close();
  });

  test("removing it moves no count", () => {
    const db = sighted();
    refreshFleetMeta(db, "UA");
    const total = getTotalCount(db, "UA");
    const stats = getFleetDiscoveryStats(db, "UA");
    const roster = rosterTails(db);
    retireStaleSightedTails(db, "UA", LATER);
    refreshFleetMeta(db, "UA");
    expect(getTotalCount(db, "UA")).toBe(total);
    expect(getFleetDiscoveryStats(db, "UA")).toEqual(stats);
    expect(rosterTails(db)).toEqual(roster);
    db.close();
  });
});

describe("/api/fleet-discovery", () => {
  type Discovery = {
    verification: Record<string, number>;
    pending_checkable_sample: string[];
    pending_no_flights_sample: string[];
    pending_sighted_sample: string[];
  };
  const read = async (db: Database) =>
    (await jsonOf(createApp(db), "/api/fleet-discovery", SITES.united.canonicalHost)) as Discovery;

  test("samples and totals leave sighted tails out alike, and count them apart", async () => {
    const db = withRoster();
    refreshFleetMeta(db, "UA");
    const before = await read(db);
    sight(db, "N690SK", "UA5209", NOW - 20 * HOUR);
    admitSightedTails(db, "UA", NOW);
    refreshFleetMeta(db, "UA");
    const after = await read(db);

    expect(after.verification).toEqual({ ...before.verification, pending_sighted: 1 });
    expect(after.pending_sighted_sample).toEqual(["N690SK"]);
    expect(after.pending_checkable_sample).toEqual(before.pending_checkable_sample);
    expect(after.pending_no_flights_sample).toEqual(before.pending_no_flights_sample);
    for (const sample of [after.pending_checkable_sample, after.pending_no_flights_sample]) {
      expect(sample).not.toContain("N690SK");
    }
    db.close();
  });

  test("the two parts add up to pending_total: an unread tail outside the programme is in neither", async () => {
    const db = withRoster();
    addFleet(db, "N16999", "unknown", { aircraftType: "ERJ-145" });
    db.query("UPDATE united_fleet SET fleet = 'express' WHERE tail_number = 'N16999'").run();
    refreshFleetMeta(db, "UA");
    const out = await read(db);
    const v = out.verification;

    expect(v.outside_programme).toBe(1);
    expect(v.pending_total).toBe(1);
    expect(v.pending_checkable + v.pending_no_flights).toBe(v.pending_total);
    expect(v.pending_sighted).toBe(0);
    for (const sample of [
      out.pending_checkable_sample,
      out.pending_no_flights_sample,
      out.pending_sighted_sample,
    ]) {
      expect(sample).not.toContain("N16999");
    }
    db.close();
  });
});
