/**
 * A United jet our flight data saw leave a Starlink fit line that no list
 * names yet: shown as likely on /fleet's pipeline and the newly-equipped log,
 * with the ferry's day at the fit line, and in no count, tail list, API,
 * feed or flight answer.
 *
 * Every read is one our own checks would have stored: nothing here opens
 * united.com. The list reads the real clock, so each case is dated from it.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import {
  getLikelyShopExits,
  getListedNotCounted,
  getRecentInstalls,
  getStarlinkPlanes,
  noteListingsDropped,
  updateDatabase,
} from "../src/database/database";
import {
  likelyShopExitDays,
  likelyShopExitOf,
  noteShopExit,
  shopExitRecordsPhrase,
} from "../src/database/shop-exit";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { COUNTERS } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { readViewLine } from "../src/server/view-count";
import type { FleetStats } from "../src/types";
import { makeFreshDb, readableText, req } from "./helpers";

const HOUR = 3600;
const NOW = unixNow();
const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const words = (html: string) =>
  readableText(html.replace(/<!-- -->/g, "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");

/** On United's roster, settled on Viasat by an old read of ours, on no list. */
function rosterJet(db: Database, tail: string, type = "Boeing 737 MAX 9") {
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
       fleet, operated_by, starlink_status, verified_wifi, verified_at, airline)
     VALUES (?, ?, 'test', 1, 1, 'mainline', 'United Airlines', 'negative', 'Viasat', ?, 'UA')`
  ).run(tail, type, NOW - 30 * DAY_SEC);
  unitedRead(db, tail, NOW - 30 * DAY_SEC, false);
}

function unitedRead(db: Database, tail: string, at: number, starlink: boolean) {
  db.query(
    `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider,
       tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, 1, 'UA')`
  ).run(tail, at, starlink ? 1 : 0, starlink ? "Starlink" : "Viasat");
}

function listOnSheet(db: Database, tail: string, gid = "100") {
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet, airline)
     VALUES ('Boeing 737 MAX 9', 'StrLnk', ?, ?, ?, 'United Airlines', 'mainline', 'UA')`
  ).run(gid, new Date(NOW * 1000).toISOString().slice(0, 10), tail);
}

/** A ferry out of `from` seen at `seenAt`, departing `departsAt`. */
function exitSeen(db: Database, tail: string, departsAt: number, seenAt: number, from = "KMLB") {
  noteShopExit(
    db,
    tail,
    "UA",
    [
      {
        flight_number: "UA3875",
        departure_airport: from,
        arrival_airport: "KIAH",
        departure_time: departsAt,
      },
    ],
    seenAt
  );
}

const likelyTails = (db: Database) => getLikelyShopExits(db, "UA").map((r) => r.tail);

describe("which seen exits are likely", () => {
  test("an unlisted jet that left a measured line is likely, and in no count", () => {
    const db = makeFreshDb();
    rosterJet(db, "N37701");
    exitSeen(db, "N37701", NOW - 10 * HOUR, NOW - 20 * HOUR);
    const [row] = getLikelyShopExits(db, "UA");
    expect(row).toMatchObject({
      tail: "N37701",
      shop_exit_station: "MLB",
      shop_exit_to: "IAH",
      shop_exit_flight: "UA3875",
      shop_exit_family: "B737-MAX9",
      read_starlink_at: null,
    });
    expect(likelyShopExitOf(row)?.record).toBe("11 of 11");
    expect(getStarlinkPlanes(db, ["UA"]).map((p) => p.TailNumber)).not.toContain("N37701");
    expect(getRecentInstalls(db, ["UA"], 50)).toEqual([]);
    expect(getListedNotCounted(db, "UA")).toEqual([]);
    expect(getLikelyShopExits(db, "AS")).toEqual([]);
  });

  test("a listed jet is not likely: it is counted, or held with its reason", () => {
    const db = makeFreshDb();
    for (const [tail, gid] of [
      ["N37702", "100"],
      ["N37703", "discovery"],
      ["N37704", "type_deterministic"],
    ] as const) {
      rosterJet(db, tail);
      listOnSheet(db, tail, gid);
      exitSeen(db, tail, NOW - 10 * HOUR, NOW - 20 * HOUR);
    }
    expect(likelyTails(db)).toEqual([]);
  });

  test("an unmeasured line or type is never likely on a guess", () => {
    const db = makeFreshDb();
    // Wichita's 737-900s went 1 of 2.
    rosterJet(db, "N37705", "Boeing 737-924(ER)");
    exitSeen(db, "N37705", NOW - 10 * HOUR, NOW - 20 * HOUR, "KIAB");
    // Lake City is a general maintenance shop.
    rosterJet(db, "N37706");
    exitSeen(db, "N37706", NOW - 10 * HOUR, NOW - 20 * HOUR, "KLCQ");
    // Wichita's 737-800s closed on 19 Dec 2026, after N12221's miss.
    rosterJet(db, "N37704", "Boeing 737-824");
    exitSeen(db, "N37704", NOW - 10 * HOUR, NOW - 20 * HOUR, "KIAB");
    // A Wichita 737 MAX 8 is a measured pair.
    rosterJet(db, "N37707", "Boeing 737 MAX 8");
    exitSeen(db, "N37707", NOW - 10 * HOUR, NOW - 20 * HOUR, "KIAB");
    expect(likelyTails(db)).toEqual(["N37707"]);
  });

  test("a withdrawn ferry never left, and the list ends five days after the ferry", () => {
    const db = makeFreshDb();
    rosterJet(db, "N37708");
    exitSeen(db, "N37708", NOW + 30 * HOUR, NOW - 2 * HOUR);
    db.query("UPDATE united_fleet SET shop_exit_withdrawn_at = ? WHERE tail_number = ?").run(
      NOW - HOUR,
      "N37708"
    );
    rosterJet(db, "N37709");
    exitSeen(db, "N37709", NOW - 5 * DAY_SEC - HOUR, NOW - 6 * DAY_SEC);
    rosterJet(db, "N37710");
    exitSeen(db, "N37710", NOW - 4 * DAY_SEC, NOW - 5 * DAY_SEC);
    expect(likelyTails(db)).toEqual(["N37710"]);
  });

  test("a read of the old Wi-Fi after the ferry keeps it; a Starlink read is named", () => {
    const db = makeFreshDb();
    rosterJet(db, "N37711");
    exitSeen(db, "N37711", NOW - 2 * DAY_SEC, NOW - 2.5 * DAY_SEC);
    unitedRead(db, "N37711", NOW - DAY_SEC, false);
    rosterJet(db, "N37712");
    exitSeen(db, "N37712", NOW - 3 * DAY_SEC, NOW - 3.5 * DAY_SEC);
    unitedRead(db, "N37712", NOW - 2 * DAY_SEC, false);
    unitedRead(db, "N37712", NOW - DAY_SEC, true);
    const rows = getLikelyShopExits(db, "UA");
    expect(rows.map((r) => r.tail)).toEqual(["N37711", "N37712"]);
    expect(rows[0].read_starlink_at).toBeNull();
    expect(rows[1].read_starlink_at).toBe(NOW - DAY_SEC);
  });

  test("a ferry still ahead is due out, newest first", () => {
    const db = makeFreshDb();
    rosterJet(db, "N37713");
    exitSeen(db, "N37713", NOW + 20 * HOUR, NOW - HOUR);
    rosterJet(db, "N37714");
    exitSeen(db, "N37714", NOW - 20 * HOUR, NOW - 30 * HOUR);
    const rows = getLikelyShopExits(db, "UA");
    expect(rows.map((r) => r.tail)).toEqual(["N37713", "N37714"]);
    const due = likelyShopExitOf(rows[0]);
    expect(due && likelyShopExitDays(due).departed).toBe(false);
  });
});

describe("a listing taken back keeps it off", () => {
  const STATS: FleetStats = {
    express: { total: 100, starlink: 0, unverified: 0, percentage: 0 },
    mainline: { total: 100, starlink: 3, unverified: 0, percentage: 3 },
  };
  const sheetRow = (tail: string) => ({
    TailNumber: tail,
    Aircraft: "Boeing 737 MAX 9",
    WiFi: "StrLnk",
    sheet_gid: "100",
    sheet_type: "7M9",
    fleet: "mainline" as const,
    OperatedBy: "United Airlines",
  });
  const sheet = (db: Database, tails: string[]) =>
    expect(updateDatabase(db, 900, tails.map(sheetRow), STATS, "UA", [])).toBeNull();
  const droppedAt = (db: Database, tail: string) =>
    (
      db
        .query("SELECT listing_dropped_at AS t FROM united_fleet WHERE tail_number = ?")
        .get(tail) as {
        t: number | null;
      }
    ).t;

  test("the sheet lists a jet after its ferry, then takes it back: off the list", () => {
    const db = makeFreshDb();
    for (const t of ["N37730", "N37731", "N37732"]) {
      rosterJet(db, t);
      exitSeen(db, t, NOW - 10 * HOUR, NOW - 20 * HOUR);
    }
    expect(likelyTails(db)).toEqual(["N37730", "N37731", "N37732"]);
    sheet(db, ["N37730", "N37731"]);
    expect(likelyTails(db)).toEqual(["N37732"]);
    // The next read drops N37730: the sheet took its listing back.
    sheet(db, ["N37731"]);
    expect(droppedAt(db, "N37730")).toBeGreaterThanOrEqual(NOW);
    expect(droppedAt(db, "N37731")).toBeNull();
    expect(droppedAt(db, "N37732")).toBeNull();
    expect(likelyTails(db)).toEqual(["N37732"]);
    // Nothing else moved: N37731 is still the one listing, N37730 in no count.
    expect(getStarlinkPlanes(db, ["UA"]).map((p) => p.TailNumber)).toEqual(["N37731"]);
  });

  test("a discovery listing purged on a later read is taken back too", () => {
    const db = makeFreshDb();
    rosterJet(db, "N37733");
    exitSeen(db, "N37733", NOW - 10 * HOUR, NOW - 20 * HOUR);
    listOnSheet(db, "N37733", "discovery");
    db.query(
      "UPDATE starlink_planes SET verified_wifi = 'Viasat' WHERE TailNumber = 'N37733'"
    ).run();
    rosterJet(db, "N37734");
    sheet(db, ["N37734"]);
    expect(getStarlinkPlanes(db, ["UA"]).map((p) => p.TailNumber)).not.toContain("N37733");
    expect(droppedAt(db, "N37733")).toBeGreaterThanOrEqual(NOW);
    expect(likelyTails(db)).toEqual([]);
  });

  test("only a drop since the ferry was seen counts; a new ferry is news", () => {
    const db = makeFreshDb();
    // Dropped three days before this ferry was first seen: the ferry is news.
    rosterJet(db, "N37735");
    exitSeen(db, "N37735", NOW - 10 * HOUR, NOW - 20 * HOUR);
    db.query("UPDATE united_fleet SET listing_dropped_at = ? WHERE tail_number = 'N37735'").run(
      NOW - 4 * DAY_SEC
    );
    // Dropped after it: the ferry was weighed and withdrawn.
    rosterJet(db, "N37736");
    exitSeen(db, "N37736", NOW - 3 * DAY_SEC, NOW - 3.5 * DAY_SEC);
    db.query("UPDATE united_fleet SET listing_dropped_at = ? WHERE tail_number = 'N37736'").run(
      NOW - 2 * DAY_SEC
    );
    expect(likelyTails(db)).toEqual(["N37735"]);
    // N37736 leaves a fit line again: a new sighting after the drop.
    exitSeen(db, "N37736", NOW + 20 * HOUR, NOW - HOUR);
    expect(likelyTails(db)).toEqual(["N37736", "N37735"]);
  });

  test("a sheet listing of this fit that is gone keeps it off with no stamp", () => {
    // A take-back from before the stamp was kept: the roster row still says
    // the sheet listed the jet within three days of its ferry.
    const db = makeFreshDb();
    rosterJet(db, "N37737");
    exitSeen(db, "N37737", NOW - 10 * HOUR, NOW - 20 * HOUR);
    db.query("UPDATE united_fleet SET sheet_listed_at = ? WHERE tail_number = 'N37737'").run(
      NOW - 30 * HOUR
    );
    // A listing of an earlier visit, weeks before, says nothing of this one.
    rosterJet(db, "N37738");
    exitSeen(db, "N37738", NOW - 10 * HOUR, NOW - 20 * HOUR);
    db.query("UPDATE united_fleet SET sheet_listed_at = ? WHERE tail_number = 'N37738'").run(
      NOW - 20 * DAY_SEC
    );
    expect(likelyTails(db)).toEqual(["N37738"]);
  });

  test("the stamp goes only on a tail no listing names", () => {
    const db = makeFreshDb();
    rosterJet(db, "N37739");
    rosterJet(db, "N37740");
    listOnSheet(db, "N37740");
    noteListingsDropped(db, "UA", ["N37739", "N37740"], NOW);
    expect(droppedAt(db, "N37739")).toBe(NOW);
    expect(droppedAt(db, "N37740")).toBeNull();
    // Another airline's call stamps nothing on United's roster.
    noteListingsDropped(db, "AS", ["N37739"], NOW + 1);
    expect(droppedAt(db, "N37739")).toBe(NOW);
  });
});

describe("the words", () => {
  // 21:00 EST on 6 Dec 2026 at Melbourne, FL: 02:00 UTC on the 7th.
  const DEPARTS = Date.UTC(2026, 11, 7, 2, 0) / 1000;

  test("every day is the fit line's own", () => {
    const likely = likelyShopExitOf({
      shop_exit_at: DEPARTS,
      shop_exit_station: "MLB",
      shop_exit_to: "IAH",
      shop_exit_flight: "UA3875",
      shop_exit_family: "B737-MAX9",
      read_starlink_at: DEPARTS + 2 * DAY_SEC,
    });
    expect(likely && likelyShopExitDays(likely, DEPARTS + HOUR)).toEqual({
      left: "2026-12-06",
      departed: true,
      shownUntil: "2026-12-11",
      atLatest: false,
      readStarlink: "2026-12-08",
    });
  });

  test("the records name each line and type that makes a plane likely", () => {
    // Not Wichita's 737-800s: that line closed on 19 Dec 2026.
    expect(shopExitRecordsPhrase()).toBe(
      "737 MAX 9s from Melbourne, FL: 11 of 11; 737 MAX 8s from Wichita, KS: 2 of 2"
    );
  });
});

describe("the pages", () => {
  /** N37721 left a fit line, unlisted; N37720 is a counted install, so the log has a page. */
  function onePlane({ exit = true } = {}): Database {
    const db = makeFreshDb();
    rosterJet(db, "N37720");
    listOnSheet(db, "N37720");
    db.query(
      "UPDATE starlink_planes SET verified_wifi = 'Starlink' WHERE TailNumber = 'N37720'"
    ).run();
    db.query(
      "UPDATE united_fleet SET starlink_status = 'confirmed', verified_wifi = 'Starlink' WHERE tail_number = 'N37720'"
    ).run();
    rosterJet(db, "N37721");
    if (exit) exitSeen(db, "N37721", NOW - 10 * HOUR, NOW - 20 * HOUR);
    return db;
  }

  test("the fleet pipeline lists it as likely, not counted", async () => {
    const plain = words(
      await (await createApp(onePlane({ exit: false })).dispatch(req("/fleet", UA))).text()
    );
    expect(plain).not.toContain("Likely Starlink");
    const html = await (await createApp(onePlane()).dispatch(req("/fleet", UA))).text();
    expect(html).toContain('id="likely-starlink"');
    const body = words(html);
    const panel = body.slice(body.indexOf("Likely Starlink, not counted yet"));
    expect(panel).toMatch(
      /N37721 737 MAX 9 Left the fit line MLB \(Melbourne, FL\) on UA3875 ?, \w{3} \d{1,2} · Not in our count · Shown until \w{3} \d{1,2}/
    );
    expect(panel).toContain("none is in our count, the tail list or any flight answer");
    expect(panel).toContain("737 MAX 9s from Melbourne, FL: 11 of 11");
    // The page's figures are the ones it had without the plane.
    // Every figure on the page, the list aside, is the one it had without the plane.
    const start = body.indexOf("Likely Starlink, not counted yet");
    const end = body.indexOf("fit line's local day.", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const figures = (s: string) => s.match(/\d[\d,.]*%?/g);
    expect(figures(body.slice(0, start) + body.slice(end))).toEqual(figures(plain));
  });

  test("the newly-equipped log lists it apart from both lists", async () => {
    const res = await createApp(onePlane()).dispatch(req("/newly-equipped", UA));
    const html = await res.text();
    expect(html).toContain('id="likely-starlink"');
    const body = words(html);
    const installs = body.slice(0, body.indexOf("Likely Starlink"));
    expect(installs).toContain("N37720");
    expect(installs).not.toContain("N37721");
    const section = body.slice(body.indexOf("Likely Starlink, not counted yet"));
    expect(section).toMatch(/N37721 737 MAX 9 Left the fit line MLB/);
    expect(section).toContain("Not in our count");
    expect(html).toMatch(
      /<script src="\/static\/newly-equipped\.[a-z0-9]+\.js" defer=""><\/script>/
    );
  });

  test("no list but these two names it", async () => {
    const app = createApp(onePlane());
    // The hub's fleet registry names every tail; neither hub page has the list.
    for (const path of ["/newly-equipped", "/fleet"]) {
      const res = await app.dispatch(req(path, HUB));
      expect(res.status).toBe(200);
      expect(await res.text(), `hub ${path}`).not.toContain("Likely Starlink");
    }
    for (const [path, host] of [
      ["/feed.xml", UA],
      ["/data/starlink-tails.csv", UA],
      ["/api/data", UA],
      ["/api/mismatches", UA],
      ["/api/fleet-discovery", UA],
    ] as const) {
      const res = await app.dispatch(req(path, host));
      expect(await res.text(), `${host}${path}`).not.toContain("N37721");
    }
  });
});

describe("its view count", () => {
  test("the pipeline's list is a part of the fleet list", () => {
    expect(readViewLine("likely narrow")).toEqual({
      counter: COUNTERS.FLEET_PAGE_VIEW,
      tags: { part: "likely", screen: "narrow" },
    });
  });

  test("the log's list is the log's view with part:likely", () => {
    expect(readViewLine("loglikely wide")).toEqual({
      counter: COUNTERS.NEWLY_EQUIPPED_VIEW,
      tags: { part: "likely", screen: "wide" },
    });
    for (const bad of ["loglikely", "loglikely tall", "loglikely wide narrow", "Loglikely wide"]) {
      expect(readViewLine(bad), bad).toBeNull();
    }
    for (const screen of ["narrow", "wide"]) {
      expect(`loglikely ${screen}`.length).toBeLessThanOrEqual(16);
    }
  });
});
