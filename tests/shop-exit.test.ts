/**
 * The shop-exit count (sql/equipped.ts, evidence 7; src/database/shop-exit.ts):
 * a United jet the community sheet lists is counted when our own flight data
 * shows it leaving a measured Starlink fit line on a ferry number, and the
 * count ends by itself five days after that ferry unless our reads catch up.
 *
 * Every flight here is one our own lookups would have stored: no test opens
 * united.com, the sheet or Flightradar24. The clock is the real one, since the
 * rule asks SQLite's own `now`; each case is dated from it.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import {
  countStarlinkPlanes,
  getListedNotCounted,
  getRecentInstalls,
  recordFirstFlights,
  updateFlights,
} from "../src/database/database";
import {
  isFerryNumber,
  noteShopExit,
  shopExitEndsAt,
  shopExitNote,
  shopExitOf,
  shopExitTakenBackNote,
} from "../src/database/shop-exit";
import {
  SHOP_EXIT_LINES,
  SHOP_EXIT_STANDS_SECS,
  equippedSql,
  lastingEquippedSql,
  shopExitCounts,
  shopExitSql,
  tailEvidence,
} from "../src/database/sql/equipped";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import {
  applyUnitedObservation,
  classifyCheckResult,
  logUnitedCheckFailure,
} from "../src/scripts/united-verdict";
import { createApp } from "../src/server/app";
import { airportLocalDate } from "../src/utils/airport-tz";
import { makeFreshDb, mcpReq, readableText, req, toolText } from "./helpers";

const HOUR = 3600;
// The counts and pages read SQLite's clock, which a faked Bun clock doesn't
// move. Hold Bun's to the real one, so NOW is the same instant to both.
setSystemTime();
const NOW = unixNow();
const HOST = SITES.united.canonicalHost;
const day = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
/** The notes date a ferry by the fit line's own calendar: Melbourne, FL here. */
const mlbDay = (sec: number) => airportLocalDate("MLB", sec) ?? day(sec);
/**
 * A revenue leg tomorrow at 20:00 UTC, noon in San Francisco: its day is the
 * same on the UTC clock and the airport's, so the dated check finds it at
 * whatever hour the suite runs. NOW + 20 h crossed midnight from 04:00 UTC.
 */
const revenueLeg = () => (Math.floor(NOW / DAY_SEC) + 1) * DAY_SEC + 20 * HOUR;

/**
 * A jet the way it stands before its fit is known: on the roster, settled on
 * its old provider, and on the community sheet since `listedAt`.
 */
function listedJet(
  db: Database,
  tail: string,
  o: {
    type?: string;
    provider?: string;
    listedAt?: number;
    gid?: string;
    airline?: string;
    settled?: boolean;
  } = {}
): void {
  const {
    type = "Boeing 737 MAX 9",
    provider = "Thales",
    listedAt = NOW - 2 * HOUR,
    gid = "100",
    airline = "UA",
    settled = true,
  } = o;
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
       fleet, operated_by, starlink_status, verified_wifi, verified_at, sheet_listed_at, airline)
     VALUES (?, ?, 'test', 1, 1, 'mainline', 'United Airlines', ?, ?, ?, ?, ?)`
  ).run(
    tail,
    type,
    settled ? "negative" : "unknown",
    settled ? provider : null,
    NOW - 10 * DAY_SEC,
    listedAt,
    airline
  );
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet,
       verified_wifi, verified_at, airline)
     VALUES (?, 'StrLnk', ?, ?, ?, 'United Airlines', 'mainline', ?, ?, ?)`
  ).run(type, gid, day(listedAt), tail, settled ? provider : null, NOW - 10 * DAY_SEC, airline);
}

/** The flight updater's store of the tail's legs, the ferry among them. */
function ferry(
  db: Database,
  tail: string,
  departsAt: number,
  o: { from?: string; to?: string; flight?: string } = {}
): void {
  const { from = "KMLB", to = "KIAH", flight = "UA3875" } = o;
  updateFlights(db, tail, [
    {
      flight_number: flight,
      departure_airport: from,
      arrival_airport: to,
      departure_time: departsAt,
      arrival_time: departsAt + 2 * HOUR,
    },
  ]);
}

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
const stamp = (db: Database, tail: string) =>
  db
    .query(
      `SELECT shop_exit_at, shop_exit_seen_at, shop_exit_station, shop_exit_to, shop_exit_flight,
              shop_exit_family, sheet_listed_at
       FROM united_fleet WHERE tail_number = ?`
    )
    .get(tail) as {
    shop_exit_at: number | null;
    shop_exit_seen_at: number | null;
    shop_exit_station: string | null;
    shop_exit_to: string | null;
    shop_exit_flight: string | null;
    shop_exit_family: string | null;
    sheet_listed_at: number | null;
  };

describe("a ferry out of a fit line", () => {
  test("United's ferry block, in each spelling our flight data uses", () => {
    for (const fn of ["UA3850", "UA3875", "UAL3875", "ua3899", " UA3860 "]) {
      expect(isFerryNumber(fn), fn).toBe(true);
    }
    // December's fits also left on the UA3900s: N37577 on UA3905, N37510 on UA3918.
    for (const fn of ["UA3900", "UA3905", "UAL3910", "UA3918"]) {
      expect(isFerryNumber(fn), fn).toBe(true);
    }
    for (const fn of ["UA3849", "UA3919", "UA3926", "UA875", "AA3875", "SKW3918", "", null]) {
      expect(isFerryNumber(fn), String(fn)).toBe(false);
    }
  });

  test("the exit is the earliest ferry leaving a named station, by IATA code", () => {
    const flights = [
      {
        flight_number: "UA1234",
        departure_airport: "KMLB",
        arrival_airport: "KIAH",
        departure_time: NOW,
      },
      {
        flight_number: "UAL3877",
        departure_airport: "KDEN",
        arrival_airport: "KORD",
        departure_time: NOW + 1,
      },
      {
        flight_number: "UAL3875",
        departure_airport: "KMLB",
        arrival_airport: "KIAH",
        departure_time: NOW + 9,
      },
      {
        flight_number: "UA3876",
        departure_airport: "MLB",
        arrival_airport: "IAH",
        departure_time: NOW + 5,
      },
    ];
    expect(shopExitOf(flights, new Set(["MLB", "IAB"]))).toEqual({
      station: "MLB",
      to: "IAH",
      flight: "UA3876",
      departsAt: NOW + 5,
    });
    expect(shopExitOf(flights, new Set(["IAB"]))).toBeNull();
  });
});

describe("keeping an exit (noteShopExit)", () => {
  test("the first sighting is stamped; a rescheduled ferry keeps it; a later visit is new", () => {
    const db = makeFreshDb();
    listedJet(db, "N37501");
    const leg = (at: number) => [
      {
        flight_number: "UAL3875",
        departure_airport: "KMLB",
        arrival_airport: "KIAH",
        departure_time: at,
      },
    ];
    const first = noteShopExit(db, "N37501", "UA", leg(NOW + 6 * HOUR), NOW);
    expect(first).toEqual({
      station: "MLB",
      to: "IAH",
      flight: "UA3875",
      departsAt: NOW + 6 * HOUR,
    });
    expect(stamp(db, "N37501")).toMatchObject({
      shop_exit_at: NOW + 6 * HOUR,
      shop_exit_seen_at: NOW,
      shop_exit_station: "MLB",
      shop_exit_to: "IAH",
      shop_exit_flight: "UA3875",
      shop_exit_family: "B737-MAX9",
    });
    // The same ferry, put back three hours, an hour later: still that exit.
    expect(noteShopExit(db, "N37501", "UA", leg(NOW + 9 * HOUR), NOW + HOUR)).toBeNull();
    expect(stamp(db, "N37501")).toMatchObject({
      shop_exit_at: NOW + 9 * HOUR,
      shop_exit_seen_at: NOW,
    });
    // Another visit, a week on.
    const again = noteShopExit(db, "N37501", "UA", leg(NOW + 8 * DAY_SEC), NOW + 7 * DAY_SEC);
    expect(again?.departsAt).toBe(NOW + 8 * DAY_SEC);
    expect(stamp(db, "N37501").shop_exit_seen_at).toBe(NOW + 7 * DAY_SEC);
    db.close();
  });

  test("United only, on United's roster, and only from a station a line or the pipeline names", () => {
    const db = makeFreshDb();
    listedJet(db, "N37502");
    const leg = (from: string, fn = "UA3875") => [
      {
        flight_number: fn,
        departure_airport: from,
        arrival_airport: "KIAH",
        departure_time: NOW + HOUR,
      },
    ];
    expect(noteShopExit(db, "N37502", "AS", leg("KMLB"), NOW)).toBeNull();
    expect(noteShopExit(db, "N99999", "UA", leg("KMLB"), NOW)).toBeNull();
    expect(noteShopExit(db, "N37502", "UA", leg("KMLB", "UA1875"), NOW)).toBeNull();
    // Denver is no fit line: a ferry number there is a reposition, not an exit.
    expect(noteShopExit(db, "N37502", "UA", leg("KDEN"), NOW)).toBeNull();
    expect(stamp(db, "N37502").shop_exit_at).toBeNull();
    // A line the install pipeline names is kept, to be measured, but counts nothing yet.
    db.query(
      `INSERT INTO fleet_progress_tails (airline, segment, type_code, tail, state, mod_location, fetched_at)
       VALUES ('UA', 'mainline', '7M9', 'N37502', 'in_mod', 'MIA', 1)`
    ).run();
    expect(noteShopExit(db, "N37502", "UA", leg("KMIA"), NOW)?.station).toBe("MIA");
    expect(counted(db, "N37502")).toBe(false);
    db.close();
  });

  test("a UA3900s ferry out of a fit line is an exit; the same numbers anywhere else are not", () => {
    const db = makeFreshDb();
    listedJet(db, "N37521");
    // N37510's shape: UA3918 MLB-IAD on 15 Dec.
    ferry(db, "N37521", NOW + HOUR, { flight: "UA3918", to: "KIAD" });
    expect(stamp(db, "N37521")).toMatchObject({
      shop_exit_station: "MLB",
      shop_exit_flight: "UA3918",
    });
    expect(counted(db, "N37521")).toBe(true);

    // The block's ordinary repositions, seen on the same days: no fit line, no exit.
    const repositions: Array<[tail: string, flight: string, from: string, to: string]> = [
      ["N37522", "UA3907", "EGLL", "KEWR"],
      ["N37523", "UA3912", "KSEA", "KSFO"],
      ["N37524", "UA3918", "KLAX", "KDEN"],
      // Past the block: a 3900s number from a fit line that no fit has flown.
      ["N37525", "UA3926", "KMLB", "KIAH"],
    ];
    for (const [tail, flight, from, to] of repositions) {
      listedJet(db, tail);
      ferry(db, tail, NOW + HOUR, { flight, from, to });
      expect(stamp(db, tail).shop_exit_at, tail).toBeNull();
      expect(counted(db, tail), tail).toBe(false);
    }

    // Out of a fit line on a type it hasn't measured: kept to be measured, never counted.
    listedJet(db, "N37526", { type: "Boeing 737-924ER" });
    ferry(db, "N37526", NOW + HOUR, { flight: "UA3905", from: "KIAB", to: "KEWR" });
    expect(stamp(db, "N37526").shop_exit_flight).toBe("UA3905");
    expect(counted(db, "N37526")).toBe(false);
    db.close();
  });

  test("the flight updater keeps the exit while it stores the legs", () => {
    const db = makeFreshDb();
    listedJet(db, "N37503");
    ferry(db, "N37503", NOW + 4 * HOUR);
    expect(stamp(db, "N37503")).toMatchObject({
      shop_exit_station: "MLB",
      shop_exit_flight: "UA3875",
    });
    db.close();
  });
});

describe("the count stands for five days from the ferry's departure", () => {
  test("a listed MAX 9 seen leaving Melbourne counts over a settled reading of Thales", () => {
    const db = makeFreshDb();
    listedJet(db, "N37504");
    expect(counted(db, "N37504")).toBe(false);
    const departs = NOW + 3 * HOUR;
    ferry(db, "N37504", departs);
    expect(counted(db, "N37504")).toBe(true);
    expect(countStarlinkPlanes(db, "UA")).toBe(1);
    // Five days from the departure, not from the sighting or the listing.
    expect(countedAt(db, "N37504", departs + SHOP_EXIT_STANDS_SECS - 1)).toBe(true);
    expect(countedAt(db, "N37504", departs + SHOP_EXIT_STANDS_SECS)).toBe(false);
    db.close();
  });

  test("the JS twin ends at the same second", () => {
    const s = {
      shop_exit_at: NOW,
      shop_exit_station: "MLB",
      shop_exit_family: "B737-MAX9",
      sheet_listed_at: NOW - HOUR,
    };
    const ua = { airline: "UA", sheet_gid: "100" };
    expect(shopExitCounts(ua, s, NOW + SHOP_EXIT_STANDS_SECS - 1)).toBe(true);
    expect(shopExitCounts(ua, s, NOW + SHOP_EXIT_STANDS_SECS)).toBe(false);
    expect(shopExitEndsAt({ departsAt: NOW })).toBe(NOW + 5 * DAY_SEC);
  });

  test("only the measured lines and types count; the rest wait for United", () => {
    expect(SHOP_EXIT_LINES.map((l) => `${l.station} ${l.family}`)).toEqual([
      "MLB B737-MAX9",
      "IAB B737-800",
      "IAB B737-MAX8",
    ]);
    const db = makeFreshDb();
    const cases: Array<[tail: string, type: string, from: string, counts: boolean]> = [
      // Wichita's 737-800s closed on 19 Dec 2026, after N12221's miss.
      ["N37505", "Boeing 737-824", "KIAB", false],
      ["N37506", "Boeing 737 MAX 8", "KIAB", true],
      // Wichita's 737-900s went 1 of 2: N32404 still read Thales a week on.
      ["N37507", "Boeing 737-924ER", "KIAB", false],
      // Melbourne has fitted only MAX 9s in our record.
      ["N37508", "Boeing 737-824", "KMLB", false],
    ];
    for (const [tail, type, from] of cases) {
      listedJet(db, tail, { type });
      ferry(db, tail, NOW + HOUR, { from, to: "KORD" });
    }
    for (const [tail, , , counts] of cases) expect(counted(db, tail), tail).toBe(counts);
    db.close();
  });

  test("the exit must fall within three days of the listing, either side", () => {
    const db = makeFreshDb();
    listedJet(db, "N37509", { listedAt: NOW - 2 * HOUR });
    ferry(db, "N37509", NOW - 4 * DAY_SEC);
    expect(counted(db, "N37509")).toBe(false);
    listedJet(db, "N37510", { listedAt: NOW - 2 * HOUR });
    // N17306's shape: seen leaving two days before the sheet listed it.
    ferry(db, "N37510", NOW - 2 * DAY_SEC);
    expect(counted(db, "N37510")).toBe(true);
    db.close();
  });

  test("never on a row our own discovery wrote, and never off United", () => {
    const db = makeFreshDb();
    listedJet(db, "N37511", { gid: "discovery" });
    ferry(db, "N37511", NOW + HOUR);
    expect(stamp(db, "N37511").shop_exit_at).not.toBeNull();
    expect(counted(db, "N37511")).toBe(false);
    const s = {
      shop_exit_at: NOW,
      shop_exit_station: "MLB",
      shop_exit_family: "B737-MAX9",
      sheet_listed_at: NOW,
    };
    expect(shopExitCounts({ airline: "AS", sheet_gid: "100" }, s, NOW)).toBe(false);
    expect(shopExitCounts({ airline: "UA", sheet_gid: "type_deterministic" }, s, NOW)).toBe(false);
    db.close();
  });

  test("it outranks a settled reading, a listing's other provider and a hangar note, never Starlink", () => {
    const listed = { verified_wifi: "Thales" };
    const negative = { starlink_status: "negative" };
    expect(tailEvidence({ listed, fleet: negative, shopExit: true })).toBe("shop_exit");
    expect(tailEvidence({ listed, fleet: null, shopExit: true })).toBe("shop_exit");
    expect(
      tailEvidence({ listed: { verified_wifi: null }, fleet: null, inMod: true, shopExit: true })
    ).toBe("shop_exit");
    // Where a lasting count stands the exit adds nothing, and can take nothing back.
    expect(
      tailEvidence({ listed: { verified_wifi: "Starlink" }, fleet: null, shopExit: true })
    ).toBe("verified");
    expect(tailEvidence({ listed: { verified_wifi: null }, fleet: null, shopExit: true })).toBe(
      "listed"
    );
    expect(tailEvidence({ listed: null, fleet: negative, shopExit: true })).toBe(
      "settled_negative"
    );
  });

  test("an exit on a jet the listing already counts never says it may be taken back", async () => {
    const db = makeFreshDb();
    listedJet(db, "N37512", { settled: false });
    ferry(db, "N37512", NOW + HOUR);
    expect(counted(db, "N37512")).toBe(true);
    const page = await (await createApp(db).dispatch(req("/fleet/N37512", HOST))).text();
    expect(page).not.toContain("Counted on two sources");
    expect(page).not.toContain("taken back");
    db.close();
  });

  test("names no first flight: a count that can end in five days must not leave a record behind", () => {
    const db = makeFreshDb();
    const flown = (tail: string, fn: string) =>
      db
        .query(
          `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport,
             departure_time, arrival_time, last_updated, airline)
           VALUES (?, ?, 'KIAH', 'KEWR', ?, ?, ?, 'UA')`
        )
        .run(tail, fn, NOW - HOUR, NOW + 2 * HOUR, NOW - 2 * HOUR);
    // Listed yesterday; the ferry left the day before; a revenue leg has just flown.
    listedJet(db, "N37513", { listedAt: NOW - DAY_SEC });
    ferry(db, "N37513", NOW - 2 * DAY_SEC);
    flown("N37513", "UA1234");
    expect(counted(db, "N37513")).toBe(true);
    // The same leg on a jet the listing itself counts is recorded.
    listedJet(db, "N37519", { listedAt: NOW - DAY_SEC, settled: false });
    flown("N37519", "UA1235");
    expect(recordFirstFlights(db, NOW).map((f) => f.tail_number)).toEqual(["N37519"]);
    db.close();
  });
});

describe("what a visitor is told, and the take-back", () => {
  beforeAll(() => setAssignmentFetcher(async () => []));
  afterAll(() => setAssignmentFetcher(null));

  const get = async (db: Database, path: string) => {
    const res = await createApp(db).dispatch(req(path, HOST));
    // The feed is XML, which escapes an apostrophe its own way.
    return { status: res.status, body: readableText(await res.text()).replace(/&apos;/g, "'") };
  };

  test("while it stands: check-flight, the tail page, the install log and the feed say how it is known", async () => {
    const db = makeFreshDb();
    listedJet(db, "N37514");
    const departs = NOW - 2 * HOUR;
    ferry(db, "N37514", departs);
    const revenue = revenueLeg();
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport,
         departure_time, arrival_time, last_updated, airline)
       VALUES ('N37514', 'UA100', 'KSFO', 'KEWR', ?, ?, ?, 'UA')`
    ).run(revenue, revenue + 5 * HOUR, NOW);
    const facts = { station: "MLB", to: "IAH", flight: "UA3875", departsAt: departs };
    const note = shopExitNote(facts);
    expect(note).toContain("Counted on two sources");
    expect(note).toContain("ferry flight UA3875 from MLB (Melbourne, FL) to IAH");
    expect(note).toContain(mlbDay(departs + 5 * DAY_SEC));

    const check = JSON.parse(
      (await get(db, `/api/check-flight?flight_number=UA100&date=${day(revenue)}`)).body
    );
    expect(check.hasStarlink).toBe(true);
    expect(check.confidence).not.toBe("verified");
    expect(check.shop_exit).toEqual({
      tail_number: "N37514",
      station: "MLB",
      to: "IAH",
      flight_number: "UA3875",
      departs_at: departs,
      counted_until: departs + 5 * DAY_SEC,
      note,
    });

    // The assistant's answer carries the same sentence.
    const mcp = await createApp(db).dispatch(
      mcpReq(
        HOST,
        "tools/call",
        {
          name: "check_flight",
          arguments: { flight_number: "UA100", date: day(revenue) },
        },
        { headers: { "cf-connecting-ip": "127.0.0.1" } }
      )
    );
    expect(toolText(await mcp.json()).text).toContain(note);

    const page = await get(db, "/fleet/N37514");
    expect(page.status).toBe(200);
    expect(page.body).toContain("Yes, not yet verified");
    expect(page.body).toContain("Counted on two sources");

    const installs = getRecentInstalls(db, "UA");
    expect(installs.map((i) => i.TailNumber)).toEqual(["N37514"]);
    expect(await get(db, "/newly-equipped").then((r) => r.body)).toContain(
      "Counted on two sources"
    );
    const entry =
      (await get(db, "/feed.xml")).body.split("<entry>").find((e) => e.includes("N37514")) ?? "";
    expect(entry).toContain("listed with Starlink, not yet verified");
    expect(entry).not.toContain("now has Starlink");
    expect(entry).toContain("Counted on two sources");
    expect((await get(db, "/data/starlink-tails.csv")).body).toContain("N37514");
    db.close();
  });

  test("five days on with no Starlink read: out of every count, and every page says it was taken back", async () => {
    const db = makeFreshDb();
    const departs = NOW - 5 * DAY_SEC - 60;
    listedJet(db, "N37515", { listedAt: departs - HOUR });
    ferry(db, "N37515", departs);
    const revenue = revenueLeg();
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport,
         departure_time, arrival_time, last_updated, airline)
       VALUES ('N37515', 'UA100', 'KSFO', 'KEWR', ?, ?, ?, 'UA')`
    ).run(revenue, revenue + 5 * HOUR, NOW);
    // The ferry was stored before it flew, as the updater stores it.
    db.query("UPDATE united_fleet SET shop_exit_seen_at = ? WHERE tail_number = 'N37515'").run(
      departs - 6 * HOUR
    );
    // A jet the sheet's listing counts, so the install log has a page.
    listedJet(db, "N37599", { settled: false });

    expect(counted(db, "N37515")).toBe(false);
    expect(countStarlinkPlanes(db, "UA")).toBe(1);
    expect(getRecentInstalls(db, "UA").map((i) => i.TailNumber)).toEqual(["N37599"]);
    const [row] = getListedNotCounted(db, "UA");
    expect(row).toMatchObject({
      TailNumber: "N37515",
      reason: "other_provider",
      shop_exit_taken_back: { station: "MLB", to: "IAH", flight: "UA3875", departsAt: departs },
    });
    const correction = shopExitTakenBackNote({
      station: "MLB",
      to: "IAH",
      flight: "UA3875",
      departsAt: departs,
    });
    expect(correction).toContain(`Correction (${mlbDay(departs + 5 * DAY_SEC)})`);
    expect(correction).toContain("so the count was taken back");

    const check = JSON.parse(
      (await get(db, `/api/check-flight?flight_number=UA100&date=${day(revenue)}`)).body
    );
    expect(check.hasStarlink).toBe(false);
    expect(check.shop_exit).toBeUndefined();
    expect((await get(db, "/fleet/N37515")).body).toContain(correction);
    expect((await get(db, "/newly-equipped")).body).toContain(correction);
    const entry =
      (await get(db, "/feed.xml")).body.split("<entry>").find((e) => e.includes("N37515")) ?? "";
    expect(entry).toContain("reported with Starlink, not yet confirmed");
    expect(entry).toContain(correction);
    expect((await get(db, "/data/starlink-tails.csv")).body).not.toContain("N37515");
    db.close();
  });

  test("no correction for a count that never stood: an exit we saw only after its five days", () => {
    const db = makeFreshDb();
    const departs = NOW - 6 * DAY_SEC;
    listedJet(db, "N37516", { listedAt: departs });
    ferry(db, "N37516", departs);
    expect(stamp(db, "N37516").shop_exit_seen_at).toBeGreaterThan(departs + 5 * DAY_SEC);
    const [row] = getListedNotCounted(db, "UA");
    expect(row.TailNumber).toBe("N37516");
    expect(row.shop_exit_taken_back).toBeNull();
    db.close();
  });

  test("a Starlink read inside the five days turns it into a lasting count, with no take-back", async () => {
    const db = makeFreshDb();
    listedJet(db, "N37517", { settled: false, provider: "Thales" });
    db.query(
      "UPDATE starlink_planes SET verified_wifi = 'Thales' WHERE TailNumber = 'N37517'"
    ).run();
    ferry(db, "N37517", NOW - DAY_SEC);
    expect(counted(db, "N37517")).toBe(true);
    // Two reads of Starlink settle the listing.
    for (const at of [NOW - 20 * HOUR, NOW - 2 * HOUR]) {
      db.query(
        `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, airline)
         VALUES ('N37517', 'united', ?, 1, 'Starlink', 1, 'UA')`
      ).run(at);
    }
    db.query(
      "UPDATE starlink_planes SET verified_wifi = 'Starlink' WHERE TailNumber = 'N37517'"
    ).run();
    expect(countedAt(db, "N37517", NOW + 30 * DAY_SEC)).toBe(true);
    expect((await get(db, "/fleet/N37517")).body).not.toContain("Counted on two sources");
    db.close();
  });
});

describe("every check keeps the leg it read", () => {
  const result = (provider: string) =>
    classifyCheckResult(
      {
        hasStarlink: provider === "Starlink",
        wifiProvider: provider,
        tailNumber: "N37518",
        shipNumber: null,
        aircraftType: "737 MAX 9",
        flightNumber: "UA100",
        date: day(NOW),
        origin: "SFO",
        destination: "EWR",
      },
      "N37518",
      new Map()
    );
  const routes = (db: Database) =>
    (
      db
        .query(
          "SELECT route FROM starlink_verification_log WHERE tail_number = 'N37518' ORDER BY id"
        )
        .all() as { route: string | null }[]
    ).map((r) => r.route);

  test("a read and a failed check both store the route, so an exit is never lost with them", () => {
    const db = makeFreshDb();
    listedJet(db, "N37518");
    applyUnitedObservation(db, result("Thales"), {
      flightNumber: "UA100",
      route: "SFO-EWR",
      aircraftType: "737 MAX 9",
    });
    logUnitedCheckFailure(db, "N37518", "Timeout after 90s", {
      flightNumber: "UA3875",
      route: "MLB-IAH",
      aircraftType: "737 MAX 9",
    });
    expect(routes(db)).toEqual(["SFO-EWR", "MLB-IAH"]);
    db.close();
  });
});
