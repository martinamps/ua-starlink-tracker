/**
 * The edges of a shop-exit count (sql/equipped.ts, evidence 7) once it ends:
 * flights flown while it stood, the words that take it back, the inputs that
 * order our checks, and the ferry's clock (a real departure, a withdrawn
 * ferry, a line that counts nothing, a ferry put back day after day).
 *
 * Every flight is one our own lookups would have stored: no test opens
 * united.com, the sheet or Flightradar24. The rule reads SQLite's own `now`,
 * so each stored case is dated from the real clock; the wording cases use
 * fixed times.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { parseUpcomingFlights } from "../src/api/flightradar24-api";
import {
  departureLocalDate,
  getAssignmentHistory,
  getFlownAssignmentHistory,
  logFlightAssignments,
} from "../src/database/assignment-log";
import { getListedNotCounted, negativeRecheckPlan } from "../src/database/database";
import {
  noteShopExit,
  shopExitEndsAt,
  shopExitNote,
  shopExitTakenBackNote,
} from "../src/database/shop-exit";
import {
  equippedSql,
  lastingTailEquippedSql,
  shopExitCounts,
  tailEquippedSql,
} from "../src/database/sql/equipped";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { flownDepartures } from "../src/server/flown-answer";
import { airportLocalDate } from "../src/utils/airport-tz";
import { buildFlownWatchIcs, flownDescription, flownSummary } from "../src/utils/ics";
import { makeFreshDb, readableText, req } from "./helpers";

const HOUR = 3600;
// The counts and pages read SQLite's clock, which a faked Bun clock doesn't
// move. Hold Bun's to the real one, so NOW is the same instant to both.
setSystemTime();
const NOW = unixNow();
const HOST = SITES.united.canonicalHost;
const utcDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);

/** On the roster, settled on its old provider, and on the sheet since `listedAt`. */
function listedJet(
  db: Database,
  tail: string,
  o: { type?: string; listedAt?: number; listingWifi?: string | null; settledBefore?: boolean } = {}
): void {
  const {
    type = "Boeing 737 MAX 9",
    listedAt = NOW - 2 * HOUR,
    listingWifi = "Thales",
    settledBefore = false,
  } = o;
  const settledAt = settledBefore ? listedAt - 20 * DAY_SEC : NOW - 10 * DAY_SEC;
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
       fleet, operated_by, starlink_status, verified_wifi, verified_at, sheet_listed_at, airline)
     VALUES (?, ?, 'test', 1, 1, 'mainline', 'United Airlines', 'negative', 'Thales', ?, ?, 'UA')`
  ).run(tail, type, settledAt, listedAt);
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet,
       verified_wifi, verified_at, airline)
     VALUES (?, 'StrLnk', '100', ?, ?, 'United Airlines', 'mainline', ?, ?, 'UA')`
  ).run(type, utcDay(listedAt), tail, listingWifi, listingWifi ? settledAt : null);
}

const ferryLeg = (
  departsAt: number,
  o: { from?: string; flight?: string; departed?: number } = {}
) => ({
  flight_number: o.flight ?? "UA3875",
  departure_airport: o.from ?? "KMLB",
  arrival_airport: "KIAH",
  departure_time: departsAt,
  ...(o.departed ? { departed_at: o.departed } : {}),
});

const revenueLeg = (departsAt: number) => ({
  flight_number: "UA100",
  departure_airport: "KSFO",
  arrival_airport: "KEWR",
  departure_time: departsAt,
});

/** The stamp as a five-day count that ran out, seen while it stood. */
function lapse(db: Database, tail: string, departsAt = NOW - 6 * DAY_SEC): void {
  db.query(
    `UPDATE united_fleet SET shop_exit_at = ?, shop_exit_seen_at = ?, sheet_listed_at = ?
     WHERE tail_number = ?`
  ).run(departsAt, departsAt - 6 * HOUR, departsAt - HOUR, tail);
}

/**
 * The logged flight, moved inside the lapsed count's five days (lapse puts
 * them at 6 to 1 days ago): read and flown 5 days ago, while it stood.
 */
function flownInWindow(db: Database, tail: string): void {
  const departs = NOW - 5 * DAY_SEC + 2 * HOUR;
  db.query(
    `UPDATE flight_assignment_log SET first_seen = ?, starlink_read_at = ?, departure_time = ?,
       arrival_time = ?, last_seen = ?
     WHERE tail_number = ?`
  ).run(NOW - 5 * DAY_SEC, NOW - 5 * DAY_SEC, departs, departs + 5 * HOUR, departs, tail);
}

const stamp = (db: Database, tail: string) =>
  db
    .query(
      `SELECT shop_exit_at, shop_exit_seen_at, shop_exit_station, shop_exit_withdrawn_at, airline,
              shop_exit_family, sheet_listed_at
       FROM united_fleet WHERE tail_number = ?`
    )
    .get(tail) as {
    shop_exit_at: number | null;
    shop_exit_seen_at: number | null;
    shop_exit_station: string | null;
    shop_exit_withdrawn_at: number | null;
    airline: string;
    shop_exit_family: string | null;
    sheet_listed_at: number | null;
  };

const counted = (db: Database, tail: string) =>
  db
    .query(`SELECT 1 FROM starlink_planes sp WHERE sp.TailNumber = ? AND ${equippedSql("sp")}`)
    .get(tail) != null;

describe("a flight flown while a shop-exit count stood", () => {
  /** A jet counted on its exit, and UA100 flown on it an hour ago, logged before it left. */
  function flownOnExit(db: Database, tail: string): number {
    listedJet(db, tail);
    expect(
      noteShopExit(db, tail, "UA", [ferryLeg(NOW - 2 * DAY_SEC)], NOW - 3 * DAY_SEC)
    ).not.toBeNull();
    expect(counted(db, tail)).toBe(true);
    const departs = NOW - HOUR;
    logFlightAssignments(
      db,
      "UA",
      tail,
      [{ ...revenueLeg(departs), arrival_time: departs + 5 * HOUR }],
      departs - 2 * HOUR
    );
    return departs;
  }

  test("the log stores that the flag rested on the exit, and keeps it while the count stands", () => {
    const db = makeFreshDb();
    const departs = flownOnExit(db, "N37601");
    const row = db
      .query("SELECT starlink, starlink_shop_exit FROM flight_assignment_log WHERE tail_number = ?")
      .get("N37601");
    expect(row).toEqual({ starlink: 1, starlink_shop_exit: 1 });
    const [h] = getAssignmentHistory(db, ["UA"], ["UA100"], departureLocalDate("KSFO", departs));
    expect(h.starlink).toBe(1);
    expect(h.starlink_taken_back).toBeUndefined();
    expect("starlink_shop_exit" in h).toBe(false);
    db.close();
  });

  test("once the count is taken back, the flight says so, in the record, the calendar and the card", () => {
    const db = makeFreshDb();
    const departs = flownOnExit(db, "N37602");
    lapse(db, "N37602");
    flownInWindow(db, "N37602");
    expect(counted(db, "N37602")).toBe(false);
    const [h] = getFlownAssignmentHistory(
      db,
      ["UA"],
      ["UA100"],
      departureLocalDate("KSFO", departs)
    );
    expect(h).toMatchObject({
      starlink: null,
      starlink_taken_back: true,
      // Day five, at Melbourne's own calendar.
      starlink_taken_back_on: airportLocalDate("MLB", NOW - DAY_SEC),
    });
    // The stored flag is untouched: only the reader's answer changes.
    expect(
      db.query("SELECT starlink FROM flight_assignment_log WHERE tail_number = 'N37602'").get()
    ).toEqual({ starlink: 1 });

    const summary = flownSummary("UA100", h);
    expect(summary).not.toContain("Starlink ✅");
    expect(summary).toContain("since taken back");
    const description = flownDescription({
      canonicalHost: HOST,
      fn: "UA100",
      date: departureLocalDate("KSFO", departs),
      history: [h],
      now: NOW,
    } as Parameters<typeof flownDescription>[0]).join("\n");
    expect(description).toContain(
      `a count since taken back on ${airportLocalDate("MLB", NOW - DAY_SEC)}`
    );
    // The final calendar moves on, so an app that held "Starlink ✅" takes the change.
    const ics = buildFlownWatchIcs({
      canonicalHost: HOST,
      fn: "UA100",
      date: departureLocalDate("KSFO", departs),
      history: [h],
      now: NOW,
    } as Parameters<typeof buildFlownWatchIcs>[0]);
    expect(ics).toContain("SEQUENCE:1501");
    expect(description).not.toContain("it was listed with Starlink at the time");

    const { departures } = flownDepartures([h], () => ({ aircraft: null, href: null }));
    expect(departures[0]).toMatchObject({
      starlink: null,
      starlinkTakenBack: { on: airportLocalDate("MLB", NOW - DAY_SEC) },
      listedSince: null,
    });
    db.close();
  });

  test("a count our reads met before its end keeps the flight's flag, even if the plane later reads negative", () => {
    const db = makeFreshDb();
    const departs = flownOnExit(db, "N37603");
    lapse(db, "N37603");
    flownInWindow(db, "N37603");
    db.query(
      `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, airline)
       VALUES ('N37603', 'united', ?, 1, 'Starlink', 1, 'UA')`
    ).run(NOW - 3 * DAY_SEC);
    // Months on, the plane settles negative: the flight's day still stands.
    expect(counted(db, "N37603")).toBe(false);
    const [h] = getAssignmentHistory(db, ["UA"], ["UA100"], departureLocalDate("KSFO", departs));
    expect(h.starlink).toBe(1);
    expect(h.starlink_taken_back).toBeUndefined();
    db.close();
  });

  test("a count taken back stays so for the flight, even once a later read verifies the plane", () => {
    const db = makeFreshDb();
    const departs = flownOnExit(db, "N37606");
    lapse(db, "N37606");
    flownInWindow(db, "N37606");
    db.query(
      "UPDATE starlink_planes SET verified_wifi = 'Starlink' WHERE TailNumber = 'N37606'"
    ).run();
    db.query(
      "UPDATE united_fleet SET starlink_status = 'confirmed', verified_wifi = 'Starlink' WHERE tail_number = 'N37606'"
    ).run();
    expect(counted(db, "N37606")).toBe(true);
    const [h] = getAssignmentHistory(db, ["UA"], ["UA100"], departureLocalDate("KSFO", departs));
    expect(h).toMatchObject({ starlink: null, starlink_taken_back: true });
    db.close();
  });

  test("a lasting count stores no exit beside its flag, and the flown record carries the mark", () => {
    const db = makeFreshDb();
    listedJet(db, "N37604", { listingWifi: null });
    db.query(
      "UPDATE united_fleet SET starlink_status = 'unknown' WHERE tail_number = 'N37604'"
    ).run();
    logFlightAssignments(
      db,
      "UA",
      "N37604",
      [{ ...revenueLeg(NOW + HOUR), arrival_time: NOW + 6 * HOUR }],
      NOW
    );
    expect(
      db
        .query(
          "SELECT starlink, starlink_shop_exit FROM flight_assignment_log WHERE tail_number = ?"
        )
        .get("N37604")
    ).toEqual({ starlink: 1, starlink_shop_exit: null });

    // A year-long record row flown on an exit since taken back reads the same way.
    listedJet(db, "N37605");
    noteShopExit(db, "N37605", "UA", [ferryLeg(NOW - 6 * DAY_SEC)], NOW - 6 * DAY_SEC - 6 * HOUR);
    lapse(db, "N37605");
    db.query(
      `INSERT INTO flown_assignments (airline, flight_number, dep_date, departure_airport, arrival_airport,
         tail_number, starlink, departure_time, arrival_time, first_seen, last_seen, starlink_read_at,
         starlink_shop_exit)
       VALUES ('UA', 'UA200', '2026-01-02', 'KSFO', 'KEWR', 'N37605', 1, ?, ?, ?, ?, ?, 1)`
    ).run(
      NOW - 5 * DAY_SEC + 2 * HOUR,
      NOW - 5 * DAY_SEC + 7 * HOUR,
      NOW - 5 * DAY_SEC,
      NOW - 5 * DAY_SEC + 2 * HOUR,
      NOW - 5 * DAY_SEC
    );
    const [h] = getFlownAssignmentHistory(db, ["UA"], ["UA200"], "2026-01-02");
    expect(h).toMatchObject({ starlink: null, starlink_taken_back: true });
    db.close();
  });
});

describe("the words that take a count back", () => {
  // 02:00 UTC on 7 Dec is 21:00 on 6 Dec in Melbourne, FL.
  const departs = Date.UTC(2026, 11, 7, 2, 0, 0) / 1000;
  const facts = { station: "MLB", to: "IAH", flight: "UA3875", departsAt: departs };

  test("while it stands: what our checks have read, and the day it ends, at the station's dates", () => {
    const note = shopExitNote(facts);
    expect(note).toContain("on 2026-12-06");
    expect(note).toContain("Our checks of united.com have not confirmed Starlink on it yet");
    expect(note).toContain(
      "If our checks still read another provider, or no Wi-Fi, on it on 2026-12-11, five days after that flight, the count is taken back."
    );
    expect(note).not.toContain("still shows another provider");
  });

  test("taken back: what our checks had shown by then, never a read we may not have made", () => {
    const note = shopExitTakenBackNote(facts);
    expect(note).toStartWith("Correction (2026-12-11)");
    expect(note).toContain("ferry flight UA3875 from MLB (Melbourne, FL) to IAH on 2026-12-06");
    expect(note).toContain("Our checks of united.com had not read Starlink on it by 2026-12-11");
    expect(note).not.toContain("did not show Starlink");
  });

  test("a withdrawn ferry is told as withdrawn, dated the day it was", () => {
    const withdrawnAt = departs - 20 * HOUR;
    const e = { ...facts, withdrawnAt };
    expect(shopExitEndsAt(e)).toBe(withdrawnAt);
    const note = shopExitTakenBackNote(e);
    expect(note).toStartWith("Correction (2026-12-06)");
    expect(note).toContain("due to leave the Starlink installation line");
    expect(note).toContain("no longer listed it");
  });
});

describe("the tail page carries the correction in every case", () => {
  beforeAll(() => setAssignmentFetcher(async () => []));
  afterAll(() => setAssignmentFetcher(null));

  test("a listing still waiting for our check after its count was taken back", async () => {
    const db = makeFreshDb();
    // The settled Thales reading predates the listing, so the listing waits
    // for a check; the exit was all that counted it.
    listedJet(db, "N37611", {
      listingWifi: null,
      listedAt: NOW - 7 * DAY_SEC,
      settledBefore: true,
    });
    noteShopExit(db, "N37611", "UA", [ferryLeg(NOW - 6 * DAY_SEC)], NOW - 6 * DAY_SEC - 6 * HOUR);
    lapse(db, "N37611", NOW - 6 * DAY_SEC);
    expect(counted(db, "N37611")).toBe(false);
    const row = getListedNotCounted(db, "UA", { scope: "tail" }).find(
      (r) => r.TailNumber === "N37611"
    );
    expect(row?.reason).toBe("awaiting_check");
    expect(row?.shop_exit_taken_back).not.toBeNull();
    const res = await createApp(db).dispatch(req("/fleet/N37611", HOST));
    const body = readableText(await res.text());
    expect(res.status).toBe(200);
    expect(body).toContain("so the count was taken back");
    db.close();
  });

  test("no correction where a clean Starlink read came in while the count stood", () => {
    const db = makeFreshDb();
    listedJet(db, "N37612");
    noteShopExit(db, "N37612", "UA", [ferryLeg(NOW - 6 * DAY_SEC)], NOW - 6 * DAY_SEC - 6 * HOUR);
    lapse(db, "N37612");
    db.query(
      `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, airline)
       VALUES ('N37612', 'united', ?, 1, 'Starlink', 1, 'UA')`
    ).run(NOW - 3 * DAY_SEC);
    const row = getListedNotCounted(db, "UA", { scope: "tail" }).find(
      (r) => r.TailNumber === "N37612"
    );
    expect(row?.shop_exit_taken_back ?? null).toBeNull();
    db.close();
  });
});

describe("what orders our checks leans on lasting counts only", () => {
  test("the tail's lasting predicate leaves a shop-exit count out", () => {
    const db = makeFreshDb();
    listedJet(db, "N37621");
    noteShopExit(db, "N37621", "UA", [ferryLeg(NOW - HOUR)], NOW - 2 * HOUR);
    const ask = (sql: string) => db.query(`SELECT ${sql} AS v`).get() as { v: number };
    expect(ask(tailEquippedSql("'N37621'", "'UA'")).v).toBe(1);
    expect(ask(lastingTailEquippedSql("'N37621'", "'UA'")).v).toBe(0);
    db.close();
  });

  test("the re-check plan counts no install for a family on a count that can end", () => {
    const db = makeFreshDb();
    listedJet(db, "N37622");
    noteShopExit(db, "N37622", "UA", [ferryLeg(NOW - HOUR)], NOW - 2 * HOUR);
    expect(counted(db, "N37622")).toBe(true);
    const family = negativeRecheckPlan(db, "UA", NOW).groups.find((g) => g.key === "B737-MAX9");
    expect(family?.installs ?? 0).toBe(0);
    db.close();
  });
});

describe("the ferry's clock", () => {
  test("a real departure, when the lookup has one, starts the five days", () => {
    const db = makeFreshDb();
    listedJet(db, "N37631");
    const exit = noteShopExit(
      db,
      "N37631",
      "UA",
      [ferryLeg(NOW - 3 * HOUR, { departed: NOW - HOUR })],
      NOW
    );
    expect(exit?.departsAt).toBe(NOW - HOUR);
    expect(stamp(db, "N37631").shop_exit_at).toBe(NOW - HOUR);
    db.close();
  });

  test("the lookup carries the real departure, never an estimate", () => {
    const leg = (time: { scheduled: number; real?: number | null; estimated?: number | null }) => ({
      identification: {
        id: null,
        number: { default: "UA3875", alternative: null },
        callsign: "UAL3875",
      },
      airport: {
        origin: { code: { iata: "MLB", icao: "KMLB" } },
        destination: { code: { iata: "IAH", icao: "KIAH" } },
      },
      time: {
        scheduled: { departure: time.scheduled, arrival: time.scheduled + 3 * HOUR },
        real: { departure: time.real ?? null, arrival: null },
        estimated: { departure: time.estimated ?? null, arrival: null },
      },
    });
    const parse = (l: ReturnType<typeof leg>) =>
      parseUpcomingFlights([l] as unknown as Parameters<typeof parseUpcomingFlights>[0], NOW)[0];
    expect(parse(leg({ scheduled: NOW - HOUR, real: NOW - 1800 })).departed_at).toBe(NOW - 1800);
    // A late estimate is no departure: stored, it would make an on-time ferry
    // look withdrawn to the next lookup.
    expect("departed_at" in parse(leg({ scheduled: NOW + HOUR, estimated: NOW + 2 * HOUR }))).toBe(
      false
    );
    expect("departed_at" in parse(leg({ scheduled: NOW + HOUR, estimated: NOW + 1800 }))).toBe(
      false
    );
    expect("departed_at" in parse(leg({ scheduled: NOW + HOUR }))).toBe(false);
  });

  test("a ferry put back again and again moves the clock no further than three days past its first sighting", () => {
    const db = makeFreshDb();
    listedJet(db, "N37632", { listedAt: NOW });
    noteShopExit(db, "N37632", "UA", [ferryLeg(NOW + DAY_SEC)], NOW);
    noteShopExit(db, "N37632", "UA", [ferryLeg(NOW + 3 * DAY_SEC)], NOW + HOUR);
    noteShopExit(db, "N37632", "UA", [ferryLeg(NOW + 5 * DAY_SEC)], NOW + 2 * HOUR);
    expect(stamp(db, "N37632")).toMatchObject({
      shop_exit_seen_at: NOW,
      shop_exit_at: NOW + 3 * DAY_SEC,
    });
    db.close();
  });

  test("a ferry from a line that counts nothing never replaces one that counts while it stands", () => {
    const db = makeFreshDb();
    listedJet(db, "N37633");
    db.query(
      `INSERT INTO fleet_progress_tails (airline, segment, type_code, tail, state, mod_location, fetched_at)
       VALUES ('UA', 'mainline', '7M9', 'N37633', 'in_mod', 'MIA', 1)`
    ).run();
    noteShopExit(db, "N37633", "UA", [ferryLeg(NOW - HOUR)], NOW - 2 * HOUR);
    expect(counted(db, "N37633")).toBe(true);
    expect(
      noteShopExit(db, "N37633", "UA", [ferryLeg(NOW + DAY_SEC, { from: "KMIA" })], NOW)
    ).toBeNull();
    expect(stamp(db, "N37633").shop_exit_station).toBe("MLB");
    expect(counted(db, "N37633")).toBe(true);
    // Once the count has run out, the other line's exit is kept to be measured.
    lapse(db, "N37633");
    expect(
      noteShopExit(db, "N37633", "UA", [ferryLeg(NOW + DAY_SEC, { from: "KMIA" })], NOW)?.station
    ).toBe("MIA");
    db.close();
  });

  test("a ferry a later lookup no longer lists, while still well ahead, ends the count", () => {
    const db = makeFreshDb();
    listedJet(db, "N37634", { listedAt: NOW - HOUR });
    noteShopExit(db, "N37634", "UA", [ferryLeg(NOW + DAY_SEC)], NOW - HOUR);
    expect(counted(db, "N37634")).toBe(true);

    // A lookup that does not reach the ferry's time proves nothing.
    noteShopExit(db, "N37634", "UA", [revenueLeg(NOW + 2 * HOUR)], NOW);
    expect(stamp(db, "N37634").shop_exit_withdrawn_at).toBeNull();

    // One that lists legs past it, without it, withdraws it.
    noteShopExit(db, "N37634", "UA", [revenueLeg(NOW + 2 * DAY_SEC)], NOW);
    expect(stamp(db, "N37634").shop_exit_withdrawn_at).toBe(NOW);
    expect(counted(db, "N37634")).toBe(false);
    expect(shopExitCounts({ airline: "UA", sheet_gid: "100" }, stamp(db, "N37634"), NOW)).toBe(
      false
    );
    const row = getListedNotCounted(db, "UA", { scope: "tail" }).find(
      (r) => r.TailNumber === "N37634"
    );
    expect(row?.shop_exit_taken_back?.withdrawnAt).toBe(NOW);
    expect(shopExitTakenBackNote(row!.shop_exit_taken_back!)).toContain("no longer listed it");

    // The ferry listed again stands again.
    noteShopExit(db, "N37634", "UA", [ferryLeg(NOW + DAY_SEC)], NOW + HOUR);
    expect(stamp(db, "N37634").shop_exit_withdrawn_at).toBeNull();
    expect(counted(db, "N37634")).toBe(true);
    db.close();
  });

  test("near its time a missing ferry may have flown and landed: it is not withdrawn", () => {
    const db = makeFreshDb();
    listedJet(db, "N37635");
    noteShopExit(db, "N37635", "UA", [ferryLeg(NOW + 2 * HOUR)], NOW - HOUR);
    noteShopExit(db, "N37635", "UA", [revenueLeg(NOW + DAY_SEC)], NOW);
    expect(stamp(db, "N37635").shop_exit_withdrawn_at).toBeNull();
    db.close();
  });

  test("a ferry first seen more than three days ahead keeps its own time at the next lookup", () => {
    const db = makeFreshDb();
    listedJet(db, "N37637", { listedAt: NOW + 2 * DAY_SEC });
    noteShopExit(db, "N37637", "UA", [ferryLeg(NOW + 4 * DAY_SEC)], NOW);
    noteShopExit(db, "N37637", "UA", [ferryLeg(NOW + 4 * DAY_SEC)], NOW + HOUR);
    expect(stamp(db, "N37637")).toMatchObject({
      shop_exit_seen_at: NOW,
      shop_exit_at: NOW + 4 * DAY_SEC,
    });
    // Put back further, it stays where it stood; brought forward, it moves.
    noteShopExit(db, "N37637", "UA", [ferryLeg(NOW + 4 * DAY_SEC + 12 * HOUR)], NOW + 2 * HOUR);
    expect(stamp(db, "N37637").shop_exit_at).toBe(NOW + 4 * DAY_SEC);
    noteShopExit(db, "N37637", "UA", [ferryLeg(NOW + 3 * DAY_SEC + 12 * HOUR)], NOW + 3 * HOUR);
    expect(stamp(db, "N37637").shop_exit_at).toBe(NOW + 3 * DAY_SEC + 12 * HOUR);
    db.close();
  });

  test("a ferry withdrawn before the sheet lists the plane leaves no correction: it never counted", () => {
    const db = makeFreshDb();
    listedJet(db, "N37638");
    // Not listed yet when the ferry is seen, two days ahead, and withdrawn.
    db.query("UPDATE united_fleet SET sheet_listed_at = NULL WHERE tail_number = 'N37638'").run();
    noteShopExit(db, "N37638", "UA", [ferryLeg(NOW + 2 * DAY_SEC)], NOW - 2 * HOUR);
    noteShopExit(db, "N37638", "UA", [revenueLeg(NOW + 3 * DAY_SEC)], NOW - HOUR);
    expect(stamp(db, "N37638").shop_exit_withdrawn_at).toBe(NOW - HOUR);
    // Then the sheet lists it, within three days of the ferry's time.
    db.query("UPDATE united_fleet SET sheet_listed_at = ? WHERE tail_number = 'N37638'").run(NOW);
    expect(counted(db, "N37638")).toBe(false);
    const row = getListedNotCounted(db, "UA", { scope: "tail" }).find(
      (r) => r.TailNumber === "N37638"
    );
    expect(row).toBeDefined();
    expect(row?.shop_exit_taken_back ?? null).toBeNull();
    db.close();
  });

  test("the JS twin checks the stamp's airline", () => {
    const s = {
      airline: "AS",
      shop_exit_at: NOW - HOUR,
      shop_exit_station: "MLB",
      shop_exit_family: "B737-MAX9",
      sheet_listed_at: NOW,
    };
    expect(shopExitCounts({ airline: "UA", sheet_gid: "100" }, s, NOW)).toBe(false);
    expect(shopExitCounts({ airline: "UA", sheet_gid: "100" }, { ...s, airline: "UA" }, NOW)).toBe(
      true
    );
  });

  test("a fault inside never fails the lookup that carried the legs", () => {
    const db = makeFreshDb();
    db.exec("DROP TABLE united_fleet");
    expect(() => noteShopExit(db, "N37636", "UA", [ferryLeg(NOW + HOUR)], NOW)).not.toThrow();
    expect(noteShopExit(db, "N37636", "UA", [ferryLeg(NOW + HOUR)], NOW)).toBeNull();
    db.close();
  });
});
