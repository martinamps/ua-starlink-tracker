/**
 * One fleet denominator: every "N of M" surface reads M (and N) from
 * programmeRoster, so freighters and a programme's exclusions leave all of
 * them at once and they can never disagree.
 */

import { describe, expect, test } from "bun:test";
import {
  getFleetPageData,
  getHubStats,
  getMeta,
  getSubfleetPenetration,
  getTypeProgress,
  refreshFleetMeta,
} from "../src/database/database";
import { admitFutureTabTails } from "../src/database/future-tails";
import { LEFT_FLEET_AFTER_SEC, fleetRoster, programmeRoster } from "../src/database/roster";
import { makeSyntheticDb } from "./helpers";

// AF: A330 is a programme exclusion, B777F a freighter; E190 flies as express
// here so the two-bucket meta split is exercised.
const ROSTER: Array<[tail: string, type: string, fleet: string, listed: boolean]> = [
  ["F-GSQA", "Boeing 777-300ER", "mainline", true],
  ["F-GSQB", "Boeing 777-300ER", "mainline", true],
  ["F-GSQC", "Boeing 777-300ER", "mainline", false],
  ["F-HBXA", "Embraer E190", "express", true],
  ["F-HBXB", "Embraer E190", "express", false],
  ["F-GZCA", "Airbus A330-203", "mainline", true],
  ["F-GUOB", "Boeing 777F", "mainline", false],
];

function seeded() {
  const db = makeSyntheticDb();
  for (const [tail, type, fleet, listed] of ROSTER) {
    db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
       VALUES (?, ?, 'fr24', 1, 1, ?, 'unknown', 'AF')`
    ).run(tail, type, fleet);
    if (listed) {
      db.query(
        `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet, airline)
         VALUES (?, 'Starlink', 'flyertalk_af', '2026-01-01', ?, 'Air France', ?, 'AF')`
      ).run(type, tail, fleet);
    }
  }
  return db;
}

describe("programmeRoster is the one denominator", () => {
  test("drops freighters and programme exclusions, keeps the equipped flag", () => {
    const db = seeded();
    expect(fleetRoster(db, "AF").length).toBe(ROSTER.length);
    const roster = programmeRoster(db, "AF");
    expect(roster.map((t) => t.tail_number).sort()).toEqual(
      ["F-GSQA", "F-GSQB", "F-GSQC", "F-HBXA", "F-HBXB"].sort()
    );
    expect(roster.filter((t) => t.equipped).length).toBe(3);
    db.close();
  });

  test("hub card, subfleet rates, /fleet, type table and meta all agree", () => {
    const db = seeded();
    const roster = programmeRoster(db, "AF");
    const total = roster.length;
    const equipped = roster.filter((t) => t.equipped).length;

    expect(getHubStats(db, ["AF"])[0].fleetTotal).toBe(total);

    const pen = [...getSubfleetPenetration(db, "AF").values()];
    expect(pen.reduce((s, p) => s + p.total, 0)).toBe(total);
    expect(pen.reduce((s, p) => s + p.equipped, 0)).toBe(equipped);

    const page = getFleetPageData(db, ["AF"]);
    expect(page.totalFleet).toBe(total);
    expect(page.totalStarlink).toBe(equipped);

    const inProgramme = getTypeProgress(db, "AF").filter((t) => !t.excluded);
    expect(inProgramme.reduce((s, t) => s + t.total, 0)).toBe(total);
    expect(inProgramme.reduce((s, t) => s + t.equipped, 0)).toBe(equipped);

    refreshFleetMeta(db, "AF");
    expect(Number(getMeta(db, "totalAircraftCount", "AF"))).toBe(total);
    expect(
      Number(getMeta(db, "mainlineStarlink", "AF")) + Number(getMeta(db, "expressStarlink", "AF"))
    ).toBe(equipped);
    db.close();
  });
});

describe("a tail that left the fleet source leaves the roster", () => {
  const DAY = 24 * 3600;
  const NOW = 1_800_000_000;

  function withLastSeen(
    rows: Array<[tail: string, lastSeen: number, listed: boolean, source?: string]>
  ) {
    const db = makeSyntheticDb();
    for (const [tail, lastSeen, listed, source = "fr24"] of rows) {
      db.query(
        `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
         VALUES (?, 'Airbus A319-131', ?, 1, ?, 'mainline', 'unknown', 'UA')`
      ).run(tail, source, lastSeen);
      if (listed) {
        db.query(
          `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet, airline)
           VALUES ('A319', 'Starlink', '0', '2026-01-01', ?, 'United Airlines', 'mainline', 'UA')`
        ).run(tail);
      }
    }
    return db;
  }

  test("drops a tail the sync stopped seeing, keeps one a Starlink list names", () => {
    const db = withLastSeen([
      ["N801UA", NOW, false],
      ["N802UA", NOW - LEFT_FLEET_AFTER_SEC - DAY, false],
      ["N803UA", NOW - LEFT_FLEET_AFTER_SEC - DAY, true],
      ["N804UA", NOW - LEFT_FLEET_AFTER_SEC + DAY, false],
    ]);
    expect(fleetRoster(db, "UA").map((t) => t.tail_number)).toEqual(["N801UA", "N803UA", "N804UA"]);
    expect(programmeRoster(db, "UA").length).toBe(3);
    db.close();
  });

  test("a sync outage drops nobody: staleness is against the newest stamp", () => {
    const old = NOW - 90 * DAY;
    const db = withLastSeen([
      ["N801UA", old, false],
      ["N802UA", old - DAY, false],
    ]);
    expect(fleetRoster(db, "UA").length).toBe(2);
    db.close();
  });

  test("a row the sheet added during a sync outage does not start the clock", () => {
    const old = NOW - 90 * DAY;
    const db = withLastSeen([
      ["N801UA", old, false],
      ["N802UA", old, false],
      ["N803UA", NOW, true, "spreadsheet"],
    ]);
    expect(fleetRoster(db, "UA").map((t) => t.tail_number)).toEqual(["N801UA", "N802UA", "N803UA"]);
    db.close();
  });

  test("nor does a tail the sheet's Future tab names during one", () => {
    const old = NOW - 90 * DAY;
    const db = withLastSeen([
      ["N801UA", old, false],
      ["N802UA", old, false],
    ]);
    // The row as the hourly sheet read makes it, stamped with today's clock.
    expect(admitFutureTabTails(db, "UA", ["N690SK"], "express")).toEqual(["N690SK"]);
    expect(fleetRoster(db, "UA").map((t) => t.tail_number)).toEqual(["N801UA", "N802UA"]);
    db.close();
  });
});
