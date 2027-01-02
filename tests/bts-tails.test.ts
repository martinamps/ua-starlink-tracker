/**
 * A partner's plane that only the government's monthly flight file names gets
 * a fleet row, so its flights are seen and the odds count them. The row moves
 * no count, says nothing about the plane's Wi-Fi, and costs no check of
 * united.com.
 */
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { departureLocalDate } from "../src/database/assignment-log";
import { admitBtsTails, btsNamedSince } from "../src/database/bts-tails";
import {
  getFleetDiscoveryStats,
  getNextPlanesToVerify,
  getOddsRoster,
  getPendingFleetTails,
  getTotalCount,
  refreshFleetMeta,
  upsertFleetAircraft,
} from "../src/database/database";
import { recordFleetStanding } from "../src/database/fleet-standing";
import { fleetRoster, programmeRoster } from "../src/database/roster";
import {
  SIGHTING_WINDOW_DAYS,
  admitSightedTails,
  retireStaleSightedTails,
} from "../src/database/sighted-tails";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { addFleet, bodyOf, makeFreshDb } from "./helpers";

const NOW = unixNow();
const UA = SITES.united.canonicalHost;

/** The month `back` months before now's, as the import stores it. */
const month = (back: number) => {
  const d = new Date(NOW * 1000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1))
    .toISOString()
    .slice(0, 7);
};

function filed(db: Database, m: string, ...rows: [tail: string, carrier: string][]): void {
  for (const [tail, carrier] of rows) {
    db.query(
      "INSERT INTO bts_monthly_tails (month, tail_number, op_carrier, departures) VALUES (?, ?, ?, 90)"
    ).run(m, tail, carrier);
  }
}

function withRoster(): Database {
  const db = makeFreshDb();
  addFleet(db, "N101UA", "negative");
  addFleet(db, "N102UA", "unknown");
  return db;
}

/** Our lookups saw it leave on UA5541 two hours ago. */
function sighted(db: Database, tail: string): void {
  const t = NOW - 7200;
  db.query(
    `INSERT INTO flight_assignment_log (airline, flight_number, dep_date, departure_airport,
       arrival_airport, tail_number, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', 'UA5541', ?, 'SGF', 'DEN', ?, ?, ?, ?, ?)`
  ).run(departureLocalDate("SGF", t), tail, t, NOW, t - DAY_SEC, t);
}

const row = (db: Database, tail: string) =>
  db
    .query(
      `SELECT aircraft_type, first_seen_source, fleet, starlink_status, verified_wifi, sighting_only
       FROM united_fleet WHERE tail_number = ?`
    )
    .get(tail) as Record<string, unknown> | null;

describe("who gets a row", () => {
  test("a partner's plane no row holds, unread and uncounted", () => {
    const db = withRoster();
    filed(db, month(2), ["N909EV", "OO"], ["N101UA", "OO"]);
    expect(admitBtsTails(db, "UA", NOW)).toEqual(["N909EV"]);
    expect(row(db, "N909EV")).toEqual({
      aircraft_type: null,
      first_seen_source: "bts",
      fleet: "express",
      starlink_status: "unknown",
      verified_wifi: null,
      sighting_only: 1,
    });
    expect(row(db, "N101UA")?.first_seen_source).toBe("test");
    expect(admitBtsTails(db, "UA", NOW)).toEqual([]);
    db.close();
  });

  test("not United's own planes, nor another airline's", () => {
    const db = withRoster();
    filed(db, month(2), ["N27602", "UA"], ["N900DL", "DL"]);
    expect(admitBtsTails(db, "UA", NOW)).toEqual([]);
    filed(db, month(2), ["N909EV", "OO"]);
    expect(admitBtsTails(db, "AS", NOW)).toEqual([]);
    db.close();
  });

  test("only from the newest month, and only while that is news", () => {
    const db = withRoster();
    filed(db, month(3), ["N441SW", "OO"]);
    filed(db, month(2), ["N909EV", "OO"]);
    expect(admitBtsTails(db, "UA", NOW)).toEqual(["N909EV"]);
    db.close();

    const old = withRoster();
    filed(old, month(5), ["N909EV", "OO"]);
    expect(admitBtsTails(old, "UA", NOW)).toEqual([]);
    old.close();
  });

  test("the oldest month still read crosses a year's end", () => {
    expect(btsNamedSince(Date.UTC(2027, 1, 3) / 1000)).toBe("2026-10");
  });
});

describe("what the row changes", () => {
  const joined = () => {
    const db = withRoster();
    filed(db, month(2), ["N909EV", "OO"]);
    return db;
  };

  test("no count, no pending check, and the odds", () => {
    const db = joined();
    refreshFleetMeta(db, "UA");
    const counts = () => ({
      total: getTotalCount(db, "UA"),
      roster: programmeRoster(db, "UA").map((t) => t.tail_number),
      discovery: getFleetDiscoveryStats(db, "UA"),
      pending: getPendingFleetTails(db, "UA"),
    });
    const before = counts();
    const odds = getOddsRoster(db, "UA", NOW).length;
    expect(admitBtsTails(db, "UA", NOW)).toEqual(["N909EV"]);
    refreshFleetMeta(db, "UA");
    expect(counts()).toEqual(before);
    expect(getOddsRoster(db, "UA", NOW)).toHaveLength(odds + 1);
    db.close();
  });

  test("no check of united.com until we see it fly a United number", () => {
    const db = joined();
    admitBtsTails(db, "UA", NOW);
    const queue = () => getNextPlanesToVerify(db, 9, "UA", NOW).map((p) => p.tail_number);
    expect(queue()).not.toContain("N909EV");
    sighted(db, "N909EV");
    expect(queue()).toContain("N909EV");
    db.close();
  });

  test("its page claims nothing, and the sitemap doesn't list it", async () => {
    const db = joined();
    admitBtsTails(db, "UA", NOW);
    const app = createApp(db);
    const page = await bodyOf(app, "/fleet/N909EV", UA, { headers: { Accept: "text/html" } });
    expect(page.status).toBe(200);
    expect(page.text).toContain("Not checked yet");
    expect(page.text).not.toContain("No Starlink");
    expect((await bodyOf(app, "/sitemap.xml", UA)).text).not.toContain("N909EV");
    db.close();
  });

  test("FR24's list naming it counts it, as it does a sighted plane", () => {
    const db = joined();
    admitBtsTails(db, "UA", NOW);
    upsertFleetAircraft(db, "N909EV", "CRJ-200", "fr24", "express", null, "UA");
    expect(row(db, "N909EV")?.sighting_only).toBeNull();
    db.close();
  });
});

/**
 * N31131: on the sheet, in the file, on no other list, and never on a lookup
 * of ours. Until Jan 2027 it had no row, and its page said "not found".
 */
describe("a plane outside the programme that only the file and the sheet name", () => {
  const ERJ = "N31131";
  const CRJ = "N931EV";
  const sheet = (tail: string, aircraft: string) => ({ tail, aircraft, operatedBy: "" });
  const SHEET = [sheet(ERJ, "ERJ-145XR"), sheet(CRJ, "CRJ-200"), sheet("N101UA", "Boeing 737-900")];
  const filedBoth = () => {
    const db = withRoster();
    filed(db, month(2), [ERJ, "C5"], [CRJ, "OO"]);
    admitBtsTails(db, "UA", NOW);
    return db;
  };
  const read = (db: Database, roll = SHEET, now = NOW) =>
    recordFleetStanding(db, "UA", roll, { whole: true }, now);
  const onRoster = (db: Database) => fleetRoster(db, "UA").map((t) => t.tail_number);
  const stamps = (db: Database, tail: string) =>
    db.query("SELECT flown_at, page_at FROM united_fleet WHERE tail_number = ?").get(tail);

  test("is listed with its type and has a page, and no count holds it", async () => {
    const db = filedBoth();
    // A type has a page of its own from a handful of planes up.
    const others = ["N11101", "N11102", "N11103", "N11104", "N11105"];
    for (const t of others) addFleet(db, t, "negative", { aircraftType: "ERJ-145XR" });
    const roll = [...SHEET, ...others.map((t) => sheet(t, "ERJ-145XR"))];
    read(db, roll.slice(2));
    const before = {
      total: getTotalCount(db, "UA"),
      counted: programmeRoster(db, "UA"),
      pending: getPendingFleetTails(db, "UA"),
    };
    expect(read(db, roll)).toEqual({ joined: [], left: [] });
    expect(onRoster(db)).toContain(ERJ);
    expect({
      total: getTotalCount(db, "UA"),
      counted: programmeRoster(db, "UA"),
      pending: getPendingFleetTails(db, "UA"),
    }).toEqual(before);
    expect(getNextPlanesToVerify(db, 9, "UA", NOW).map((p) => p.tail_number)).not.toContain(ERJ);

    const app = createApp(db);
    const get = (path: string) => bodyOf(app, path, UA, { headers: { Accept: "text/html" } });
    expect((await get(`/fleet/${ERJ}`)).status).toBe(200);
    expect((await get("/fleet/erj-145")).text).toContain(ERJ);
    db.close();
  });

  test("a plane inside the programme still waits until we see it fly", () => {
    const db = filedBoth();
    read(db);
    expect(onRoster(db)).not.toContain(CRJ);
    expect(stamps(db, CRJ)).toEqual({ flown_at: null, page_at: null });
    db.close();
  });

  test("nor does the file speak for a counted type, whoever flew it that month", () => {
    const db = withRoster();
    filed(db, month(2), [CRJ, "C5"]);
    admitBtsTails(db, "UA", NOW);
    read(db, SHEET.slice(2));
    const before = getTotalCount(db, "UA");
    read(db);
    expect(onRoster(db)).not.toContain(CRJ);
    expect(getTotalCount(db, "UA")).toBe(before);
    db.close();
  });

  test.each([
    ["the sheet has dropped", NOW, SHEET.slice(1)],
    ["FR24's list has dropped", NOW - 40 * DAY_SEC, SHEET],
  ])("a plane that %s doesn't come back on a month of the file", (_who, listedAt, roll) => {
    const db = filedBoth();
    sighted(db, "N101UA");
    db.query(
      `UPDATE united_fleet SET sighting_only = NULL, first_seen_source = 'fr24', first_seen_at = 1,
         aircraft_type = 'ERJ-145XR', last_seen_at = ? WHERE tail_number = ?`
    ).run(listedAt, ERJ);
    db.query("UPDATE united_fleet SET last_seen_at = ? WHERE tail_number = 'N101UA'").run(NOW);
    read(db, roll);
    expect(onRoster(db)).not.toContain(ERJ);
    db.close();
  });

  test("not without the sheet, nor on a month too old to say who flies", () => {
    const db = filedBoth();
    read(db, SHEET.slice(1));
    expect(onRoster(db)).not.toContain(ERJ);
    db.close();

    const old = filedBoth();
    old.query("UPDATE bts_monthly_tails SET month = ?").run(month(5));
    read(old);
    expect(onRoster(old)).not.toContain(ERJ);
    old.close();
  });

  test("stays when the file stops, and goes once the sheet has dropped it", () => {
    const db = filedBoth();
    read(db);
    db.query("DELETE FROM bts_monthly_tails").run();
    read(db, SHEET, NOW + DAY_SEC);
    expect(onRoster(db)).toContain(ERJ);
    for (let d = 2; d < 20; d++) read(db, SHEET.slice(1), NOW + d * DAY_SEC);
    expect(onRoster(db)).not.toContain(ERJ);
    db.close();
  });

  test("the file never replaces a flight or a page of our own", () => {
    const db = filedBoth();
    const page = NOW - 50 * DAY_SEC;
    db.query("UPDATE united_fleet SET page_at = ? WHERE tail_number = ?").run(page, ERJ);
    read(db);
    expect(stamps(db, ERJ)).toEqual({ flown_at: null, page_at: page });
    db.close();
  });

  test("a plane FR24's list names and the sheet doesn't is not kept by an old month", () => {
    const db = filedBoth();
    sighted(db, "N101UA");
    db.query(
      "UPDATE united_fleet SET sighting_only = NULL, first_seen_source = 'fr24', first_seen_at = 1, last_seen_at = ? WHERE tail_number = ?"
    ).run(NOW, ERJ);
    filed(db, month(4), ["N1", "OO"]);
    db.query("UPDATE bts_monthly_tails SET month = ?1 WHERE tail_number = ?2").run(month(4), ERJ);
    db.query("DELETE FROM bts_monthly_tails WHERE month > ?").run(month(4));
    read(db, SHEET.slice(1));
    expect(onRoster(db)).not.toContain(ERJ);
    db.close();
  });
});

describe("how long it stays", () => {
  const LATER = NOW + (SIGHTING_WINDOW_DAYS + 1) * DAY_SEC;

  test("while the newest month names it, however long unseen", () => {
    const db = withRoster();
    filed(db, month(2), ["N909EV", "OO"]);
    admitBtsTails(db, "UA", NOW);
    expect(retireStaleSightedTails(db, "UA", LATER)).toEqual([]);

    filed(db, month(1), ["N931EV", "OO"]);
    expect(retireStaleSightedTails(db, "UA", LATER)).toEqual(["N909EV"]);
    expect(admitBtsTails(db, "UA", LATER)).toEqual(["N931EV"]);
    db.close();
  });

  test("not on a month too old to say who flies", () => {
    const db = withRoster();
    filed(db, month(2), ["N909EV", "OO"]);
    admitBtsTails(db, "UA", NOW);
    expect(retireStaleSightedTails(db, "UA", NOW + 200 * DAY_SEC)).toEqual(["N909EV"]);
    db.close();
  });

  test("a sighted plane's row the file names stays too", () => {
    const db = withRoster();
    sighted(db, "N496CA");
    expect(admitSightedTails(db, "UA", NOW)).toEqual(["N496CA"]);
    filed(db, month(2), ["N496CA", "OO"]);
    expect(retireStaleSightedTails(db, "UA", LATER)).toEqual([]);
    db.query("DELETE FROM bts_monthly_tails").run();
    expect(retireStaleSightedTails(db, "UA", LATER)).toEqual(["N496CA"]);
    db.close();
  });
});
