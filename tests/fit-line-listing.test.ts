/**
 * Our own fit-line listing (src/database/fit-line-listing.ts): a United 737
 * whose community-sheet fit note names Melbourne or Wichita, and whose ferry
 * out of that same line our own flight data shows, counts before the sheet
 * lists it, through the shop-exit count alone (sql/equipped.ts, evidence 7):
 * for five days from the ferry at most, unless the sheet lists it or our
 * checks settle Starlink on it, and taken back at once on a read that says it
 * is not Starlink. Each case is a plane from the 18 Dec 2026 fit-line
 * backtest, its dates moved to the real clock.
 *
 * Every flight and read here is one our own lookups or checks would have
 * stored: no test opens united.com, the sheet or Flightradar24.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { UA_FIT_LINE_SENTENCE } from "../src/components/methodology-page";
import {
  countStarlinkPlanes,
  getFlightAssignments,
  getLikelyShopExits,
  getRecentInstalls,
  getRecentShopExits,
  getStarlinkPlaneByTail,
  reconcileConsensus,
  updateDatabase,
  updateFlights,
  updateVerifiedWifi,
} from "../src/database/database";
import { reconcileFitLineListings } from "../src/database/fit-line-listing";
import { noteShopExit, shopExitFactsOf, shopExitNote } from "../src/database/shop-exit";
import {
  FIT_LINE_GID,
  type FitNoteInput,
  SHOP_EXIT_STANDS_SECS,
  equippedSql,
  isEquipped,
  lastingEquippedSql,
  shopExitCounts,
  shopExitSql,
  tailEvidence,
} from "../src/database/sql/equipped";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { runVerifierTick } from "../src/scripts/starlink-verifier";
import { applyUnitedObservation, classifyCheckResult } from "../src/scripts/united-verdict";
import { createApp } from "../src/server/app";
import { modHoldsUntil } from "../src/utils/sheet-mod-note";
import { makeFreshDb, readableText, req } from "./helpers";

const HOUR = 3600;
// The counts read SQLite's clock, which a faked Bun clock doesn't move. Hold
// Bun's to the real one, so NOW is the same instant to both.
setSystemTime();
const NOW = unixNow();
const HOST = SITES.united.canonicalHost;
const day = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
const MAX9 = "Boeing 737 MAX 9";
const B738 = "Boeing 737-800";
const MAX8 = "Boeing 737 MAX 8";

/** A roster jet before its fit is known: settled on its old provider, on no list. */
function rosterJet(db: Database, tail: string, type = MAX9, provider = "Thales"): void {
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
       fleet, operated_by, starlink_status, verified_wifi, verified_at, airline)
     VALUES (?, ?, 'test', 1, 1, 'mainline', 'United Airlines', 'negative', ?, ?, 'UA')`
  ).run(tail, type, provider, NOW - 10 * DAY_SEC);
}

interface NoteOpts {
  station?: string;
  started?: string;
  dueBack?: string | null;
  unsure?: boolean;
  induction?: boolean;
}

/** The sheet's fit note for the jet ("MLB Mod SL 12/4/26 ERS 12/6"), as the note reader stores it. */
function fitNote(db: Database, tail: string, o: NoteOpts = {}): void {
  const {
    station = "MLB",
    started = day(NOW - 4 * DAY_SEC),
    dueBack = day(NOW + 2 * DAY_SEC),
    unsure = false,
    induction = false,
  } = o;
  db.query(
    `INSERT OR REPLACE INTO sheet_mod_notes (airline, tail_number, station, started, due_back, unsure, holds_until, read_at, induction)
     VALUES ('UA', ?, ?, ?, ?, ?, ?, 1, ?)`
  ).run(
    tail,
    station,
    started,
    dueBack,
    unsure ? 1 : 0,
    modHoldsUntil({ started, due_back: dueBack, induction }),
    induction ? 1 : 0
  );
}

const ferryLeg = (at: number, o: { from?: string; flight?: string } = {}) => ({
  flight_number: o.flight ?? "UA3875",
  departure_airport: o.from ?? "KMLB",
  arrival_airport: "KIAH",
  departure_time: at,
});

/** A lookup of the jet's legs at `seenAt`, the ferry among them. */
const lookup = (
  db: Database,
  tail: string,
  departsAt: number,
  seenAt: number,
  o: { from?: string; flight?: string } = {}
) => noteShopExit(db, tail, "UA", [ferryLeg(departsAt, o)], seenAt);

const listingOf = (db: Database, tail: string) =>
  db
    .query(
      "SELECT id, sheet_gid, DateFound, verified_wifi, aircraft FROM starlink_planes WHERE TailNumber = ?"
    )
    .get(tail) as {
    id: number;
    sheet_gid: string;
    DateFound: string;
    verified_wifi: string | null;
    aircraft: string | null;
  } | null;

const fleetRow = (db: Database, tail: string) =>
  db
    .query(
      `SELECT fit_listed_at, listing_dropped_at, sheet_listed_at, sheet_relisted_at,
              shop_exit_at, shop_exit_seen_at, shop_exit_station, shop_exit_family,
              shop_exit_withdrawn_at, airline
       FROM united_fleet WHERE tail_number = ?`
    )
    .get(tail) as {
    fit_listed_at: number | null;
    listing_dropped_at: number | null;
    sheet_listed_at: number | null;
    sheet_relisted_at: number | null;
    shop_exit_at: number | null;
    shop_exit_seen_at: number | null;
    shop_exit_station: string | null;
    shop_exit_family: string | null;
    shop_exit_withdrawn_at: number | null;
    airline: string;
  };

const counted = (db: Database, tail: string) =>
  db
    .query(`SELECT 1 FROM starlink_planes sp WHERE sp.TailNumber = ? AND ${equippedSql("sp")}`)
    .get(tail) != null;
const countedAt = (db: Database, tail: string, at: number) =>
  db
    .query(
      `SELECT 1 FROM starlink_planes sp WHERE sp.TailNumber = ?
         AND (${lastingEquippedSql("sp")} OR ${shopExitSql("sp", String(at))})`
    )
    .get(tail) != null;

const STATS = {
  express: { total: 0, starlink: 0, unverified: 0, percentage: 0 },
  mainline: { total: 2, starlink: 2, unverified: 0, percentage: 0 },
  combined: { total: 2, starlink: 2, unverified: 0, percentage: 0 },
};
/** One jet the sheet lists on every read, so no read is ever empty. */
const OTHER = "N99901";
const sheetRow = (tail: string) => ({
  TailNumber: tail,
  Aircraft: MAX9,
  WiFi: "Starlink",
  sheet_gid: "100",
  sheet_type: "7M9",
  fleet: "mainline",
  OperatedBy: "United Airlines",
});
type SheetNote = {
  tail: string;
  station: string;
  started: string;
  due_back: string | null;
  unsure: boolean;
};
/** The sheet's next read: `listed` on it with Starlink, `notes` its fit notes. */
function sheetRead(db: Database, listed: string[], notes: SheetNote[]): void {
  expect(updateDatabase(db, 2, [...listed, OTHER].map(sheetRow), STATS, "UA", notes)).toBeNull();
}
const noteFor = (tail: string, o: Partial<SheetNote> = {}): SheetNote => ({
  tail,
  station: "MLB",
  started: day(NOW - 4 * DAY_SEC),
  due_back: day(NOW + 2 * DAY_SEC),
  unsure: false,
  ...o,
});

/** Our check of united.com, as the verifier or discovery stores it. */
function unitedRead(db: Database, tail: string, provider: string): void {
  applyUnitedObservation(
    db,
    classifyCheckResult(
      {
        hasStarlink: provider === "Starlink",
        wifiProvider: provider,
        tailNumber: tail,
        shipNumber: null,
        aircraftType: "737",
        flightNumber: "UA100",
        date: day(NOW),
        origin: "SFO",
        destination: "EWR",
      },
      tail,
      new Map()
    ),
    { flightNumber: "UA100", route: "SFO-EWR", aircraftType: "737" }
  );
}

/** The fit pipeline names `station` as a mod line, so a ferry out of it is kept to be measured. */
const pipelineNames = (db: Database, station: string) =>
  db
    .query(
      `INSERT INTO fleet_progress_tails (airline, segment, type_code, tail, state, mod_location, fetched_at)
       VALUES ('UA', 'mainline', '7M9', ?, 'in_mod', ?, 1)`
    )
    .run(`N0${station}`, station);

describe("the note and the ferry: a listing of our own, counted on the exit alone", () => {
  test("N47412: a fit-noted Melbourne MAX 9 counts from the first sighting of its ferry", () => {
    const db = makeFreshDb();
    rosterJet(db, "N47412");
    fitNote(db, "N47412");
    // The note alone counts nothing.
    expect(reconcileFitLineListings(db, NOW)).toEqual({ listed: [], withdrawn: [] });
    expect(listingOf(db, "N47412")).toBeNull();

    const departs = NOW + 3 * HOUR;
    expect(lookup(db, "N47412", departs, NOW)?.station).toBe("MLB");
    expect(listingOf(db, "N47412")).toMatchObject({
      sheet_gid: FIT_LINE_GID,
      DateFound: day(NOW),
      verified_wifi: null,
      aircraft: MAX9,
    });
    expect(fleetRow(db, "N47412").fit_listed_at).toBe(NOW);
    expect(counted(db, "N47412")).toBe(true);
    expect(countStarlinkPlanes(db, "UA")).toBe(1);
    // On the exit alone: five days from the departure, never for good.
    expect(countedAt(db, "N47412", departs + SHOP_EXIT_STANDS_SECS - 1)).toBe(true);
    expect(countedAt(db, "N47412", departs + SHOP_EXIT_STANDS_SECS)).toBe(false);
    // A listing names it, so the likely list leaves it off.
    expect(getLikelyShopExits(db, "UA").map((r) => r.tail)).not.toContain("N47412");
    // The next lookup of the same ferry writes no second listing.
    expect(lookup(db, "N47412", departs, NOW + HOUR)).toBeNull();
    expect(reconcileFitLineListings(db, NOW + HOUR)).toEqual({ listed: [], withdrawn: [] });
    expect(
      db.query("SELECT COUNT(*) AS n FROM starlink_planes WHERE TailNumber = 'N47412'").get()
    ).toEqual({ n: 1 });
    db.close();
  });

  test("the sheet's listing takes the row over, and the day we counted it stands", () => {
    const db = makeFreshDb();
    rosterJet(db, "N47412");
    fitNote(db, "N47412");
    const seen = NOW - 8 * HOUR;
    lookup(db, "N47412", NOW - 2 * HOUR, seen);
    const ours = listingOf(db, "N47412");
    expect(ours?.sheet_gid).toBe(FIT_LINE_GID);

    // The sheet lists it and clears the note in the same edit.
    sheetRead(db, ["N47412"], []);
    expect(listingOf(db, "N47412")).toMatchObject({
      id: ours?.id,
      sheet_gid: "100",
      DateFound: ours?.DateFound,
    });
    expect(fleetRow(db, "N47412").sheet_listed_at).not.toBeNull();
    // Now the sheet's listing ties the exit, as today's rule counts it.
    expect(counted(db, "N47412")).toBe(true);
    expect(reconcileFitLineListings(db, NOW)).toEqual({ listed: [], withdrawn: [] });
    const row = getRecentShopExits(db, "UA").find((r) => r.tail === "N47412");
    expect(row?.shop_exit_counted_at).toBe(seen);
    db.close();
  });

  test("Wichita's 737-800s wait for the sheet's listing; its MAX 8s and Melbourne's MAX 9s count on the note", () => {
    const db = makeFreshDb();
    rosterJet(db, "N57286", MAX8, "Viasat");
    fitNote(db, "N57286", { station: "IAB", dueBack: null });
    lookup(db, "N57286", NOW + HOUR, NOW, { from: "KIAB" });
    expect(listingOf(db, "N57286")?.sheet_gid).toBe(FIT_LINE_GID);
    expect(counted(db, "N57286")).toBe(true);

    rosterJet(db, "N37541");
    fitNote(db, "N37541");
    lookup(db, "N37541", NOW + HOUR, NOW);
    expect(listingOf(db, "N37541")?.sheet_gid).toBe(FIT_LINE_GID);
    expect(counted(db, "N37541")).toBe(true);

    // A Wichita 737-800 with the same note and ferry: no listing of ours.
    rosterJet(db, "N76529", B738, "Viasat");
    fitNote(db, "N76529", { station: "IAB", dueBack: null });
    expect(lookup(db, "N76529", NOW + HOUR, NOW, { from: "KIAB" })?.station).toBe("IAB");
    expect(fleetRow(db, "N76529").shop_exit_family).toBe("B737-800");
    expect(listingOf(db, "N76529")).toBeNull();
    expect(reconcileFitLineListings(db, NOW).listed).toEqual([]);
    expect(counted(db, "N76529")).toBe(false);
    const note: FitNoteInput = { station: "IAB", started: day(NOW - 4 * DAY_SEC), unsure: false };
    expect(
      shopExitCounts({ airline: "UA", sheet_gid: "100" }, fleetRow(db, "N76529"), NOW, note)
    ).toBe(false);
    expect(countStarlinkPlanes(db, "UA")).toBe(2);

    // Nor does the sheet's listing now: the line closed on 20 Dec 2026
    // (SHOP_EXIT_LINES' closedAt), so the jet waits for a Starlink read.
    sheetRead(db, ["N76529"], []);
    expect(counted(db, "N76529")).toBe(false);
    db.close();
  });

  test("a Wichita 737-800 listed over three days before its ferry: the note doesn't tie it", () => {
    const db = makeFreshDb();
    rosterJet(db, "N27205", B738, "Viasat");
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet,
         verified_wifi, airline)
       VALUES (?, 'StrLnk', '100', ?, 'N27205', 'United Airlines', 'mainline', 'Viasat', 'UA')`
    ).run(B738, day(NOW - 4 * DAY_SEC));
    db.query("UPDATE united_fleet SET sheet_listed_at = ? WHERE tail_number = 'N27205'").run(
      NOW - 4 * DAY_SEC
    );
    fitNote(db, "N27205", { station: "IAB" });
    lookup(db, "N27205", NOW - 2 * HOUR, NOW - 6 * HOUR, { from: "KIAB" });
    expect(counted(db, "N27205")).toBe(false);
    db.close();
  });

  test("a fit note ties a ferry to a listing the sheet made over three days before", () => {
    const db = makeFreshDb();
    rosterJet(db, "N90413");
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet,
         verified_wifi, airline)
       VALUES (?, 'StrLnk', '100', ?, 'N90413', 'United Airlines', 'mainline', 'Thales', 'UA')`
    ).run(MAX9, day(NOW - 4 * DAY_SEC));
    db.query("UPDATE united_fleet SET sheet_listed_at = ? WHERE tail_number = 'N90413'").run(
      NOW - 4 * DAY_SEC
    );
    lookup(db, "N90413", NOW - 2 * HOUR, NOW - 6 * HOUR);
    const stamp = fleetRow(db, "N90413");
    // Listed 4 days before its ferry: outside the listing's three days.
    expect(counted(db, "N90413")).toBe(false);
    expect(shopExitCounts({ airline: "UA", sheet_gid: "100" }, stamp, NOW)).toBe(false);

    fitNote(db, "N90413");
    const note: FitNoteInput = { station: "MLB", started: day(NOW - 4 * DAY_SEC), unsure: false };
    expect(counted(db, "N90413")).toBe(true);
    expect(shopExitCounts({ airline: "UA", sheet_gid: "100" }, stamp, NOW, note)).toBe(true);
    // The sheet's listing stands: no listing of our own beside it.
    expect(reconcileFitLineListings(db, NOW).listed).toEqual([]);
    expect(listingOf(db, "N90413")?.sheet_gid).toBe("100");
    db.close();
  });
});

describe("where the note and the ferry don't meet at a measured line, nothing is written", () => {
  test("a fit-noted plane leaving another airport counts nothing", () => {
    const db = makeFreshDb();
    pipelineNames(db, "MCO");
    // The note names Melbourne; the ferry leaves Orlando.
    rosterJet(db, "N37324");
    fitNote(db, "N37324", { station: "MLB" });
    expect(lookup(db, "N37324", NOW + HOUR, NOW, { from: "KMCO" })?.station).toBe("MCO");
    // A note at Orlando and a ferry out of it: a line no one has measured.
    rosterJet(db, "N81449");
    fitNote(db, "N81449", { station: "MCO" });
    expect(lookup(db, "N81449", NOW + HOUR, NOW, { from: "KMCO" })?.station).toBe("MCO");
    // A note at Tampa and a ferry out of Melbourne: not the line the note names.
    rosterJet(db, "N37510");
    fitNote(db, "N37510", { station: "TPA" });
    expect(lookup(db, "N37510", NOW + HOUR, NOW)?.station).toBe("MLB");
    // Wichita's MAX 9s are not a measured pair.
    rosterJet(db, "N37449");
    fitNote(db, "N37449", { station: "IAB" });
    expect(lookup(db, "N37449", NOW + HOUR, NOW, { from: "KIAB" })?.station).toBe("IAB");

    for (const tail of ["N37324", "N81449", "N37510", "N37449"]) {
      expect(listingOf(db, tail), tail).toBeNull();
    }
    expect(reconcileFitLineListings(db, NOW).listed).toEqual([]);
    expect(countStarlinkPlanes(db, "UA")).toBe(0);
    db.close();
  });

  test("N74753: an A321neo leaving Melbourne with a fit note counts nothing", () => {
    const db = makeFreshDb();
    rosterJet(db, "N74753", "Airbus A321neo", "Viasat");
    fitNote(db, "N74753");
    expect(lookup(db, "N74753", NOW + HOUR, NOW)?.station).toBe("MLB");
    expect(fleetRow(db, "N74753").shop_exit_family).not.toBe("B737-MAX9");
    expect(listingOf(db, "N74753")).toBeNull();
    expect(counted(db, "N74753")).toBe(false);
    expect(getLikelyShopExits(db, "UA").map((r) => r.tail)).not.toContain("N74753");
    db.close();
  });

  test("a note the sheet doubts, an induction note, or one begun after the ferry ties nothing", () => {
    const db = makeFreshDb();
    const cases: Array<[string, NoteOpts]> = [
      ["N47340", { unsure: true }],
      ["N94750", { induction: true, started: day(NOW - DAY_SEC), dueBack: null }],
      ["N17322", { started: day(NOW + 2 * DAY_SEC), dueBack: day(NOW + 4 * DAY_SEC) }],
    ];
    for (const [tail, o] of cases) {
      rosterJet(db, tail);
      fitNote(db, tail, o);
      lookup(db, tail, NOW - 2 * HOUR, NOW - 6 * HOUR);
      expect(listingOf(db, tail), tail).toBeNull();
      expect(counted(db, tail), tail).toBe(false);
    }
    db.close();
  });
});

describe("five days at most, and taken back at once on a read that says not Starlink", () => {
  test("five days after the ferry with no word from the sheet or our checks, the listing goes", () => {
    const db = makeFreshDb();
    rosterJet(db, "N17414");
    fitNote(db, "N17414", { started: day(NOW - 9 * DAY_SEC), dueBack: day(NOW - 5 * DAY_SEC) });
    const departs = NOW - 5 * DAY_SEC + HOUR;
    lookup(db, "N17414", departs, departs - 6 * HOUR);
    expect(listingOf(db, "N17414")?.sheet_gid).toBe(FIT_LINE_GID);
    expect(counted(db, "N17414")).toBe(true);
    expect(reconcileFitLineListings(db, NOW)).toEqual({ listed: [], withdrawn: [] });

    const end = departs + SHOP_EXIT_STANDS_SECS;
    expect(reconcileFitLineListings(db, end)).toEqual({ listed: [], withdrawn: ["N17414"] });
    expect(listingOf(db, "N17414")).toBeNull();
    expect(fleetRow(db, "N17414")).toMatchObject({ fit_listed_at: null, listing_dropped_at: end });
    // One listing per exit: the same ferry never writes another.
    expect(reconcileFitLineListings(db, NOW).listed).toEqual([]);
    expect(getLikelyShopExits(db, "UA").map((r) => r.tail)).not.toContain("N17414");
    db.close();
  });

  test("from the end of its count until it is taken away, no reader takes it for a listing", () => {
    const db = makeFreshDb();
    rosterJet(db, "N37601");
    fitNote(db, "N37601", { started: day(NOW - 9 * DAY_SEC), dueBack: day(NOW - 5 * DAY_SEC) });
    const departs = NOW - 5 * DAY_SEC - HOUR;
    lookup(db, "N37601", departs, departs - 6 * HOUR);
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport,
         departure_time, arrival_time, last_updated, airline)
       VALUES ('N37601', 'UA100', 'KSFO', 'KEWR', ?, ?, ?, 'UA')`
    ).run(NOW + HOUR, NOW + 6 * HOUR, NOW);
    // The row stands, its count has ended, and the reconcile has not run yet.
    expect(listingOf(db, "N37601")?.sheet_gid).toBe(FIT_LINE_GID);
    expect(counted(db, "N37601")).toBe(false);
    expect(getStarlinkPlaneByTail(db, "N37601", "UA")).toBeNull();
    expect(getFlightAssignments(db, ["UA100"], NOW, NOW + DAY_SEC, "UA")).toEqual([]);
    expect(reconcileFitLineListings(db, NOW).withdrawn).toEqual(["N37601"]);
    db.close();
  });

  /** Our checks settle the jet on Starlink, as the verifier's settle writes it. */
  const settleStarlink = (db: Database, tail: string) => {
    for (const at of [NOW - 20 * HOUR, NOW - 2 * HOUR]) {
      db.query(
        `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, airline)
         VALUES (?, 'united', ?, 1, 'Starlink', 1, 'UA')`
      ).run(tail, at);
    }
    updateVerifiedWifi(db, tail, "UA", "Starlink");
    db.query(
      "UPDATE united_fleet SET starlink_status = 'confirmed', verified_wifi = 'Starlink' WHERE tail_number = ?"
    ).run(tail);
  };

  test("settled on Starlink by our checks, it is kept past the five days as our own find", () => {
    const db = makeFreshDb();
    rosterJet(db, "N77579");
    fitNote(db, "N77579");
    const departs = NOW - DAY_SEC;
    lookup(db, "N77579", departs, departs - 6 * HOUR);
    settleStarlink(db, "N77579");
    // The settle makes it a discovery listing: our own checks found it.
    expect(listingOf(db, "N77579")).toMatchObject({
      sheet_gid: "discovery",
      verified_wifi: "Starlink",
    });
    expect(reconcileFitLineListings(db, departs + 6 * DAY_SEC).withdrawn).toEqual([]);
    expect(countedAt(db, "N77579", NOW + 30 * DAY_SEC)).toBe(true);
    db.close();
  });

  test("settled on Starlink, then undecided: still counted past day five, as a discovery listing is", () => {
    const db = makeFreshDb();
    rosterJet(db, "N77579");
    fitNote(db, "N77579");
    const departs = NOW - DAY_SEC;
    lookup(db, "N77579", departs, departs - 6 * HOUR);
    settleStarlink(db, "N77579");
    // The same state on a jet discovery found.
    rosterJet(db, "N99903");
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy,
         fleet, airline)
       VALUES (?, 'StrLnk', 'discovery', 'discovery', ?, 'N99903', 'United Airlines', 'mainline', 'UA')`
    ).run(MAX9, day(NOW));
    settleStarlink(db, "N99903");
    // A later mix of reads leaves our checks undecided: settleConsensus's
    // ambiguous branch clears the listing's verdict, and the sheet's note goes.
    for (const tail of ["N77579", "N99903"]) updateVerifiedWifi(db, tail, "UA", null);
    db.query("DELETE FROM sheet_mod_notes WHERE tail_number = 'N77579'").run();

    const later = departs + 6 * DAY_SEC;
    expect(reconcileFitLineListings(db, later).withdrawn).toEqual([]);
    expect(listingOf(db, "N77579")).toMatchObject({ sheet_gid: "discovery", verified_wifi: null });
    for (const tail of ["N77579", "N99903"]) {
      expect(countedAt(db, tail, later), tail).toBe(true);
    }
    db.close();
  });

  test("a listing of ours patched to Starlink by hand is made discovery's, never taken away", () => {
    const db = makeFreshDb();
    rosterJet(db, "N77580");
    fitNote(db, "N77580");
    const departs = NOW - DAY_SEC;
    lookup(db, "N77580", departs, departs - 6 * HOUR);
    db.query(
      "UPDATE starlink_planes SET verified_wifi = 'Starlink' WHERE TailNumber = 'N77580'"
    ).run();
    expect(reconcileFitLineListings(db, departs + 6 * DAY_SEC).withdrawn).toEqual([]);
    expect(listingOf(db, "N77580")?.sheet_gid).toBe("discovery");
    db.close();
  });

  test("a sheet listing keeps a jet past day five, whatever was read before it; the note says so", () => {
    const db = makeFreshDb();
    // N47412 was read on Thales before its fit (rosterJet); N47413 was never read.
    rosterJet(db, "N47412");
    rosterJet(db, "N47413");
    db.query(
      "UPDATE united_fleet SET starlink_status = 'unknown', verified_wifi = NULL, verified_at = NULL WHERE tail_number = 'N47413'"
    ).run();
    const departs = NOW - 2 * HOUR;
    for (const tail of ["N47412", "N47413"]) {
      fitNote(db, tail);
      lookup(db, tail, departs, NOW - 6 * HOUR);
      expect(listingOf(db, tail)?.sheet_gid, tail).toBe(FIT_LINE_GID);
    }
    // The sheet lists both two hours after the ferry, and clears the notes.
    sheetRead(db, ["N47412", "N47413"], []);
    const end = departs + SHOP_EXIT_STANDS_SECS;
    for (const tail of ["N47412", "N47413"]) {
      expect(listingOf(db, tail)?.sheet_gid, tail).toBe("100");
      expect(countedAt(db, tail, end - 1), tail).toBe(true);
    }
    // The hourly read still finds both there when the five days end.
    setSystemTime(new Date((end + 30) * 1000));
    sheetRead(db, ["N47412", "N47413"], []);
    setSystemTime();
    reconcileConsensus(db, end + 60);
    for (const tail of ["N47412", "N47413"]) expect(countedAt(db, tail, end + 60), tail).toBe(true);

    const note = shopExitNote({
      station: "MLB",
      to: "IAH",
      flight: "UA3875",
      departsAt: departs,
      fitLine: true,
    });
    expect(note).not.toContain("If neither the sheet lists it");
    expect(note).toContain("five days after that flight, this count ends then");
    expect(note).toContain(
      "that listing keeps it counted past that day unless our checks then read another provider"
    );
    db.close();
  });

  test("the all-airlines site gives the same reason as United's: the sheet's note, not a listing", () => {
    const db = makeFreshDb();
    rosterJet(db, "N37542");
    fitNote(db, "N37542");
    lookup(db, "N37542", NOW - 2 * HOUR, NOW - 30 * HOUR);
    const own = getRecentInstalls(db, "UA", 8);
    const hub = getRecentInstalls(db, "UA", 8, 5);
    expect(own.map(shopExitFactsOf)).toEqual([expect.objectContaining({ fitLine: true })]);
    expect(hub.map(shopExitFactsOf)).toEqual(own.map(shopExitFactsOf));
    db.close();
  });

  test("a 'no Wi-Fi' page, or a read before the ferry left, takes nothing back", () => {
    const db = makeFreshDb();
    rosterJet(db, "N37542");
    fitNote(db, "N37542");
    const departs = NOW - 2 * HOUR;
    // Seen booked a day and more before it flew.
    lookup(db, "N37542", departs, NOW - 30 * HOUR);
    expect(listingOf(db, "N37542")?.sheet_gid).toBe(FIT_LINE_GID);
    const read = (at: number, has: number, provider: string) =>
      db
        .query(
          `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, airline)
           VALUES ('N37542', 'united', ?, ?, ?, 1, 'UA')`
        )
        .run(at, has, provider);
    // Still in the shop: a read of its old system says nothing of the fit.
    read(NOW - 10 * HOUR, 0, "Thales");
    expect(reconcileFitLineListings(db, NOW).withdrawn).toEqual([]);
    // After the ferry, a page that reads "no Wi-Fi" names no other system.
    read(NOW + 1, 0, "None");
    expect(reconcileFitLineListings(db, NOW + 2).withdrawn).toEqual([]);
    expect(counted(db, "N37542")).toBe(true);
    // A read of another provider after the ferry still takes it away.
    read(NOW + 3, 0, "Thales");
    expect(reconcileFitLineListings(db, NOW + 4).withdrawn).toEqual(["N37542"]);
    db.close();
  });

  test("N17322: our check reads Viasat after the ferry, and our listing goes at once", () => {
    const db = makeFreshDb();
    rosterJet(db, "N17322", MAX8, "Viasat");
    fitNote(db, "N17322", { station: "IAB" });
    // A read before we saw the ferry is of the jet before its fit: it says nothing.
    db.query(
      `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, airline)
       VALUES ('N17322', 'united', ?, 0, 'Viasat', 1, 'UA')`
    ).run(NOW - 2 * DAY_SEC);
    const departs = NOW - 2 * HOUR;
    lookup(db, "N17322", departs, NOW - 6 * HOUR, { from: "KIAB" });
    expect(listingOf(db, "N17322")?.sheet_gid).toBe(FIT_LINE_GID);
    expect(counted(db, "N17322")).toBe(true);

    unitedRead(db, "N17322", "Viasat");
    expect(listingOf(db, "N17322")).toBeNull();
    expect(counted(db, "N17322")).toBe(false);
    expect(fleetRow(db, "N17322").listing_dropped_at).not.toBeNull();
    // Not written again for this ferry, while the note still stands.
    expect(reconcileFitLineListings(db, NOW).listed).toEqual([]);
    expect(getLikelyShopExits(db, "UA").map((r) => r.tail)).not.toContain("N17322");

    // The sheet then lists it: its own shop-exit count stands over the read.
    sheetRead(db, ["N17322"], []);
    expect(listingOf(db, "N17322")?.sheet_gid).toBe("100");
    expect(counted(db, "N17322")).toBe(true);
    db.close();
  });

  test("N12221 as it happened, replayed today: a Wichita 737-800 waits for a Starlink read", () => {
    // 14 Dec 2026: the ferry seen 11:28Z (UA3873 IAB-ORD, departing 14:00Z),
    // the sheet's listing 18:48Z, our check reading Viasat 18:50Z. It never
    // read Starlink, and was taken back five days after the ferry.
    const db = makeFreshDb();
    rosterJet(db, "N12221", B738, "Viasat");
    fitNote(db, "N12221", { station: "IAB" });
    const departs = NOW - 4 * HOUR - 48 * 60;
    lookup(db, "N12221", departs, departs - 2 * HOUR - 32 * 60, {
      from: "KIAB",
      flight: "UA3873",
    });
    // Wichita's 737-800 line takes no fit note: nothing before the sheet.
    expect(listingOf(db, "N12221")).toBeNull();
    expect(counted(db, "N12221")).toBe(false);

    // The sheet lists it and clears the note in the same edit.
    sheetRead(db, ["N12221"], []);
    expect(listingOf(db, "N12221")?.sheet_gid).toBe("100");
    unitedRead(db, "N12221", "Viasat");
    expect(listingOf(db, "N12221")?.sheet_gid).toBe("100");
    // The line closed on 19 Dec 2026, after this very miss: the sheet's
    // listing and the ferry no longer count it (tests/shop-exit-closed-line).
    expect(counted(db, "N12221")).toBe(false);
    expect(countedAt(db, "N12221", departs + SHOP_EXIT_STANDS_SECS - 1)).toBe(false);
    db.close();
  });

  test("a read of Starlink takes nothing back, nor does a page that names no provider", () => {
    const db = makeFreshDb();
    rosterJet(db, "N37541");
    fitNote(db, "N37541");
    lookup(db, "N37541", NOW - 2 * HOUR, NOW - 6 * HOUR);
    unitedRead(db, "N37541", "Starlink");
    db.query(
      `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, airline)
       VALUES ('N37541', 'united', ?, 0, '', 1, 'UA')`
    ).run(NOW + 1);
    expect(reconcileFitLineListings(db, NOW + 2).withdrawn).toEqual([]);
    expect(counted(db, "N37541")).toBe(true);
    db.close();
  });

  test("the sheet's next read no longer carries the note: dropped, doubted or moved, it goes", async () => {
    const db = makeFreshDb();
    for (const tail of ["N37534", "N37542", "N17402", "N17429"]) {
      rosterJet(db, tail);
      fitNote(db, tail);
      lookup(db, tail, NOW - 2 * HOUR, NOW - 6 * HOUR);
      expect(listingOf(db, tail)?.sheet_gid, tail).toBe(FIT_LINE_GID);
    }
    sheetRead(
      db,
      [],
      [
        // N37534's note is gone.
        noteFor("N37542", { unsure: true }),
        noteFor("N17402", { station: "TPA" }),
        noteFor("N17429"),
      ]
    );
    for (const tail of ["N37534", "N37542", "N17402"]) {
      expect(listingOf(db, tail), tail).toBeNull();
      expect(counted(db, tail), tail).toBe(false);
    }
    // The note as the sheet still carries it keeps the listing.
    expect(listingOf(db, "N17429")?.sheet_gid).toBe(FIT_LINE_GID);
    expect(counted(db, "N17429")).toBe(true);
    db.close();
  });

  test("a ferry a later lookup no longer lists takes the listing with it", () => {
    const db = makeFreshDb();
    rosterJet(db, "N37555");
    fitNote(db, "N37555");
    lookup(db, "N37555", NOW + DAY_SEC, NOW - HOUR);
    expect(counted(db, "N37555")).toBe(true);
    noteShopExit(
      db,
      "N37555",
      "UA",
      [
        {
          flight_number: "UA100",
          departure_airport: "KMLB",
          arrival_airport: "KEWR",
          departure_time: NOW + 2 * DAY_SEC,
        },
      ],
      NOW
    );
    expect(fleetRow(db, "N37555").shop_exit_withdrawn_at).toBe(NOW);
    expect(listingOf(db, "N37555")).toBeNull();
    db.close();
  });
});

describe("a measured exit's stamp outlasts a reposition elsewhere", () => {
  test("N37510: a ferry out of Tampa doesn't replace Melbourne's exit while it can count", () => {
    const db = makeFreshDb();
    pipelineNames(db, "TPA");
    rosterJet(db, "N37510");
    const departs = NOW - 2 * HOUR;
    lookup(db, "N37510", departs, NOW - 6 * HOUR);
    // No listing and no note yet: the stamp ties to nothing.
    expect(counted(db, "N37510")).toBe(false);
    expect(lookup(db, "N37510", NOW + DAY_SEC, NOW, { from: "KTPA", flight: "UA3880" })).toBeNull();
    expect(fleetRow(db, "N37510")).toMatchObject({
      shop_exit_station: "MLB",
      shop_exit_at: departs,
    });
    // So the sheet's listing a few hours on still ties to Melbourne's exit.
    sheetRead(db, ["N37510"], []);
    expect(counted(db, "N37510")).toBe(true);
    // Once that exit could no longer count, the other station's is kept to be measured.
    const later = departs + SHOP_EXIT_STANDS_SECS;
    expect(
      lookup(db, "N37510", later + DAY_SEC, later, { from: "KTPA", flight: "UA3880" })?.station
    ).toBe("TPA");
    db.close();
  });

  test("a withdrawn ferry, or an exit from a line that counts nothing, guards nothing", () => {
    const db = makeFreshDb();
    pipelineNames(db, "TPA");
    pipelineNames(db, "MCO");
    rosterJet(db, "N37577");
    lookup(db, "N37577", NOW + DAY_SEC, NOW - HOUR);
    db.query("UPDATE united_fleet SET shop_exit_withdrawn_at = ? WHERE tail_number = 'N37577'").run(
      NOW - HOUR
    );
    expect(lookup(db, "N37577", NOW + DAY_SEC, NOW, { from: "KTPA" })?.station).toBe("TPA");
    expect(lookup(db, "N37577", NOW + 2 * DAY_SEC, NOW + HOUR, { from: "KMCO" })?.station).toBe(
      "MCO"
    );
    db.close();
  });
});

describe("what a visitor is told, and what reads it", () => {
  beforeAll(() => setAssignmentFetcher(async () => []));
  afterAll(() => setAssignmentFetcher(null));

  const get = async (db: Database, path: string) => {
    const res = await createApp(db).dispatch(req(path, HOST));
    return { status: res.status, body: readableText(await res.text()).replace(/&apos;/g, "'") };
  };

  test("the tail page and check-flight say the sheet's note and our flight data counted it", async () => {
    const db = makeFreshDb();
    rosterJet(db, "N47412");
    fitNote(db, "N47412");
    const departs = NOW - 2 * HOUR;
    lookup(db, "N47412", departs, NOW - 6 * HOUR);
    // A revenue leg tomorrow at 20:00 UTC: the same day on either clock.
    const revenue = (Math.floor(NOW / DAY_SEC) + 1) * DAY_SEC + 20 * HOUR;
    updateFlights(db, "N47412", [
      {
        flight_number: "UA100",
        departure_airport: "KSFO",
        arrival_airport: "KEWR",
        departure_time: revenue,
        arrival_time: revenue + 5 * HOUR,
      },
    ]);
    const note = shopExitNote({
      station: "MLB",
      to: "IAH",
      flight: "UA3875",
      departsAt: departs,
      fitLine: true,
    });
    expect(note).toContain("the community fleet sheet's notes have this aircraft being fitted");
    expect(note).toContain("The sheet does not list it with Starlink yet");
    expect(note).toContain(
      "at once if the sheet drops its note, or our checks read another provider"
    );

    const check = JSON.parse(
      (await get(db, `/api/check-flight?flight_number=UA100&date=${day(revenue)}`)).body
    );
    expect(check.hasStarlink).toBe(true);
    expect(check.shop_exit).toMatchObject({ tail_number: "N47412", station: "MLB", note });

    const page = await get(db, "/fleet/N47412");
    expect(page.status).toBe(200);
    expect(page.body).toContain("probably has Starlink.");
    expect(page.body).toContain("notes have this aircraft being fitted with Starlink");
    expect(page.body).toContain(
      "found by our flight data leaving the Starlink installation line the community fleet sheet's notes named"
    );
    db.close();
  });

  test("the methodology page says how it counts and how it ends", async () => {
    const db = makeFreshDb();
    const page = await get(db, "/methodology");
    expect(page.status).toBe(200);
    expect(page.body).toContain(UA_FIT_LINE_SENTENCE);
    db.close();
  });

  test("the JS twin ranks our own listing as the SQL does", () => {
    const db = makeFreshDb();
    const at = NOW - 2 * HOUR;
    const notes: Record<string, FitNoteInput | null> = {
      none: null,
      line: { station: "MLB", started: day(at - 3 * DAY_SEC), unsure: false },
      doubted: { station: "MLB", started: day(at - 3 * DAY_SEC), unsure: true },
      elsewhere: { station: "TPA", started: day(at - 3 * DAY_SEC), unsure: false },
      after: { station: "MLB", started: day(at + 2 * DAY_SEC), unsure: false },
    };
    let i = 0;
    // Melbourne's MAX 9s take the note; Wichita's 737-800s don't.
    const lines = [
      { station: "MLB", family: "B737-MAX9", type: MAX9 },
      { station: "IAB", family: "B737-800", type: B738 },
    ];
    for (const line of lines)
      for (const [noteKind, lineNote] of Object.entries(notes)) {
        const note =
          lineNote && lineNote.station === "MLB"
            ? { ...lineNote, station: line.station }
            : lineNote;
        for (const gid of ["100", FIT_LINE_GID]) {
          for (const verified of [null, "Thales", "Starlink"]) {
            for (const exitAgo of [2 * HOUR, 6 * DAY_SEC]) {
              const tail = `N${500 + i++}FL`;
              rosterJet(db, tail, line.type);
              db.query(
                `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy,
                 fleet, verified_wifi, airline)
               VALUES (?, 'StrLnk', ?, '2026-12-01', ?, 'United Airlines', 'mainline', ?, 'UA')`
              ).run(line.type, gid, tail, verified);
              db.query(
                `UPDATE united_fleet SET shop_exit_at = ?, shop_exit_seen_at = ?, shop_exit_station = ?,
                 shop_exit_family = ?, sheet_listed_at = ?
               WHERE tail_number = ?`
              ).run(
                NOW - exitAgo,
                NOW - exitAgo - 6 * HOUR,
                line.station,
                line.family,
                NOW - 10 * DAY_SEC,
                tail
              );
              if (note) {
                fitNote(db, tail, {
                  station: note.station,
                  started: note.started,
                  dueBack: null,
                  unsure: note.unsure,
                });
              }
              const stamp = fleetRow(db, tail);
              const shopExit = shopExitCounts({ airline: "UA", sheet_gid: gid }, stamp, NOW, note);
              const evidence = tailEvidence({
                listed: { verified_wifi: verified, fitLine: gid === FIT_LINE_GID },
                fleet: { starlink_status: "negative" },
                shopExit,
              });
              expect(
                counted(db, tail),
                `${tail} ${line.station} ${noteKind} ${gid} ${verified} ${exitAgo}`
              ).toBe(isEquipped(evidence));
            }
          }
        }
      }
    db.close();
  });

  test("the verifier leaves our own listing to the pace the jet had without it", async () => {
    const db = makeFreshDb();
    const asked: string[] = [];
    const checker = async (flightNumber: string, date: string, origin: string, dest: string) => {
      asked.push(flightNumber);
      return {
        hasStarlink: false,
        tailNumber: flightNumber === "100" ? "N47412" : "N99902",
        shipNumber: null,
        aircraftType: "737",
        wifiProvider: "Thales",
        flightNumber,
        date,
        origin,
        destination: dest,
      };
    };
    rosterJet(db, "N47412");
    fitNote(db, "N47412");
    lookup(db, "N47412", NOW - 2 * HOUR, NOW - 6 * HOUR);
    // The same jet listed by the sheet is the verifier's to read.
    rosterJet(db, "N99902");
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet, airline)
       VALUES (?, 'StrLnk', '100', '2026-12-01', 'N99902', 'United Airlines', 'mainline', 'UA')`
    ).run(MAX9);
    const leg = NOW + 3 * HOUR;
    for (const [tail, fn] of [
      ["N47412", "UA100"],
      ["N99902", "UA200"],
    ]) {
      db.query(
        `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport,
           departure_time, arrival_time, last_updated, airline)
         VALUES (?, ?, 'KSFO', 'KEWR', ?, ?, ?, 'UA')`
      ).run(tail, fn, leg, leg + 5 * HOUR, NOW);
    }
    await runVerifierTick(db, { checker });
    expect(asked).toEqual(["200"]);
    db.close();
  });
});
