/**
 * A plane counted on its shop exit, told as three dated facts on the
 * newly-equipped log, its feed and /fleet's pipeline: the ferry out of the fit
 * line, the day we counted it, and the day our checks of united.com first
 * read Starlink on it. A count taken back, a withdrawn ferry, or a tail the
 * exit did not count shows no such line.
 *
 * Every read is one our own checks would have stored: nothing here opens
 * united.com. The rule reads SQLite's own `now`, so each stored case is dated
 * from the real clock; the wording cases use fixed times.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { getRecentInstalls, getRecentShopExits } from "../src/database/database";
import {
  type ShopExitTimeline,
  noteShopExit,
  shopExitTimelineDays,
  shopExitTimelineOf,
  shopExitTimelineSentence,
} from "../src/database/shop-exit";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { makeFreshDb, readableText, req } from "./helpers";

const HOUR = 3600;
const NOW = unixNow();
const HOST = SITES.united.canonicalHost;
const utcDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
/** A page's words alone: no tags, no React text breaks. */
const words = (html: string) =>
  readableText(html.replace(/<!-- -->/g, "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");

/** On the roster, settled on Thales after a read of ours, and on the sheet since `listedAt`. */
function listedJet(db: Database, tail: string, listedAt: number, o: { read?: boolean } = {}) {
  const settledAt = listedAt - 20 * DAY_SEC;
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
       fleet, operated_by, starlink_status, verified_wifi, verified_at, sheet_listed_at, airline)
     VALUES (?, 'Boeing 737 MAX 9', 'test', 1, 1, 'mainline', 'United Airlines', 'negative', 'Thales', ?, ?, 'UA')`
  ).run(tail, settledAt, listedAt);
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet,
       verified_wifi, verified_at, airline)
     VALUES ('Boeing 737 MAX 9', 'StrLnk', '100', ?, ?, 'United Airlines', 'mainline', 'Thales', ?, 'UA')`
  ).run(utcDay(listedAt), tail, settledAt);
  if (o.read !== false) unitedRead(db, tail, settledAt, false);
}

function unitedRead(db: Database, tail: string, at: number, starlink: boolean) {
  db.query(
    `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider,
       tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, 1, 'UA')`
  ).run(tail, at, starlink ? 1 : 0, starlink ? "Starlink" : "Thales");
}

/** Our checks settled Starlink on it: the listing and the roster both name it. */
function settleStarlink(db: Database, tail: string) {
  db.query("UPDATE starlink_planes SET verified_wifi = 'Starlink' WHERE TailNumber = ?").run(tail);
  db.query(
    "UPDATE united_fleet SET starlink_status = 'confirmed', verified_wifi = 'Starlink' WHERE tail_number = ?"
  ).run(tail);
}

const ferry = (departsAt: number, flight = "UA3875") => ({
  flight_number: flight,
  departure_airport: "KMLB",
  arrival_airport: "KIAH",
  departure_time: departsAt,
});

/** The tail's exit, first seen `seenAt`, departing `departsAt`. */
function exitSeen(db: Database, tail: string, departsAt: number, seenAt: number) {
  expect(noteShopExit(db, tail, "UA", [ferry(departsAt)], seenAt)).not.toBeNull();
}

const installRow = (db: Database, tail: string) =>
  getRecentInstalls(db, ["UA"], 50).find((r) => r.TailNumber === tail);

describe("the stored account", () => {
  test("a standing count carries the day it began and no confirmation yet", () => {
    const db = makeFreshDb();
    const listedAt = NOW - 30 * HOUR;
    listedJet(db, "N37601", listedAt);
    const departs = NOW - 20 * HOUR;
    exitSeen(db, "N37601", departs, NOW - 26 * HOUR);
    const row = installRow(db, "N37601");
    expect(row?.shop_exit).toBe(1);
    // The later of the listing and the ferry's first sighting.
    expect(row?.shop_exit_counted_at).toBe(NOW - 26 * HOUR);
    expect(row?.shop_exit_confirmed_at ?? null).toBeNull();
    const t = shopExitTimelineOf(row);
    expect(t?.exit).toMatchObject({ station: "MLB", to: "IAH", flight: "UA3875" });
    expect(t?.exit.departsAt).toBe(departs);
    expect(t?.confirmedAt).toBeNull();
    expect(getRecentShopExits(db, "UA").map((r) => r.tail)).toEqual(["N37601"]);
  });

  test("our first clean Starlink read since the count is the day united.com showed it", () => {
    const db = makeFreshDb();
    listedJet(db, "N37602", NOW - 4 * DAY_SEC);
    exitSeen(db, "N37602", NOW - 3.5 * DAY_SEC, NOW - 4.2 * DAY_SEC);
    // A read that errored is no read; a read of Starlink later is.
    db.query(
      `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, tail_confirmed, airline, error)
       VALUES ('N37602', 'united', ?, 1, 1, 'UA', 'timeout')`
    ).run(NOW - 3 * DAY_SEC);
    unitedRead(db, "N37602", NOW - 2 * DAY_SEC, true);
    unitedRead(db, "N37602", NOW - DAY_SEC, true);
    const t = shopExitTimelineOf(installRow(db, "N37602"));
    expect(t?.countedAt).toBe(NOW - 4 * DAY_SEC);
    expect(t?.confirmedAt).toBe(NOW - 2 * DAY_SEC);
  });

  test("a count our reads upheld keeps its account after the five days", () => {
    const db = makeFreshDb();
    listedJet(db, "N37603", NOW - 8 * DAY_SEC);
    exitSeen(db, "N37603", NOW - 7.5 * DAY_SEC, NOW - 8.2 * DAY_SEC);
    unitedRead(db, "N37603", NOW - 6 * DAY_SEC, true);
    settleStarlink(db, "N37603");
    const row = installRow(db, "N37603");
    expect(row?.shop_exit).toBe(0);
    const t = shopExitTimelineOf(row);
    expect(t?.countedAt).toBe(NOW - 8 * DAY_SEC);
    expect(t?.confirmedAt).toBe(NOW - 6 * DAY_SEC);
    expect(getRecentShopExits(db, "UA").map((r) => r.tail)).toEqual(["N37603"]);
  });

  test("a count taken back drops the account, even once a later read counts the tail", () => {
    const db = makeFreshDb();
    listedJet(db, "N37604", NOW - 8 * DAY_SEC);
    exitSeen(db, "N37604", NOW - 7.5 * DAY_SEC, NOW - 8.2 * DAY_SEC);
    // Five days ran out with no Starlink read: not counted, not on the log.
    expect(installRow(db, "N37604")).toBeUndefined();
    expect(getRecentShopExits(db, "UA")).toEqual([]);
    // Read on Starlink a day after the end, and settled: counted again, on
    // its reads, with no "left the shop" line.
    unitedRead(db, "N37604", NOW - 1.5 * DAY_SEC, true);
    settleStarlink(db, "N37604");
    const row = installRow(db, "N37604");
    expect(row).toBeDefined();
    expect(row?.shop_exit_counted_at ?? null).toBeNull();
    expect(shopExitTimelineOf(row)).toBeNull();
    expect(getRecentShopExits(db, "UA")).toEqual([]);
  });

  test("a withdrawn ferry never left, so it has no account", () => {
    const db = makeFreshDb();
    listedJet(db, "N37605", NOW - 30 * HOUR);
    exitSeen(db, "N37605", NOW + 30 * HOUR, NOW - 26 * HOUR);
    db.query("UPDATE united_fleet SET shop_exit_withdrawn_at = ? WHERE tail_number = ?").run(
      NOW - HOUR,
      "N37605"
    );
    unitedRead(db, "N37605", NOW - HOUR / 2, true);
    settleStarlink(db, "N37605");
    expect(shopExitTimelineOf(installRow(db, "N37605"))).toBeNull();
  });

  test("a tail the exit did not count has no account", () => {
    // Never read by us: the listing alone counts it, not the exit.
    const db = makeFreshDb();
    listedJet(db, "N37606", NOW - 30 * HOUR, { read: false });
    settleStarlink(db, "N37606");
    exitSeen(db, "N37606", NOW - 20 * HOUR, NOW - 26 * HOUR);
    expect(installRow(db, "N37606")?.shop_exit_counted_at ?? null).toBeNull();
    // Already read on Starlink before the count began.
    listedJet(db, "N37607", NOW - 30 * HOUR);
    unitedRead(db, "N37607", NOW - 28 * HOUR, true);
    exitSeen(db, "N37607", NOW - 20 * HOUR, NOW - 26 * HOUR);
    expect(installRow(db, "N37607")?.shop_exit_counted_at ?? null).toBeNull();
  });

  test("the pipeline lists only ferries of the last 14 days, newest first", () => {
    const db = makeFreshDb();
    for (const [tail, ago] of [
      ["N37608", 2],
      ["N37609", 1],
      ["N37610", 16],
    ] as const) {
      listedJet(db, tail, NOW - (ago + 0.5) * DAY_SEC);
      exitSeen(db, tail, NOW - ago * DAY_SEC, NOW - (ago + 0.6) * DAY_SEC);
      unitedRead(db, tail, NOW - (ago - 0.5) * DAY_SEC, true);
      settleStarlink(db, tail);
    }
    expect(getRecentShopExits(db, "UA").map((r) => r.tail)).toEqual(["N37609", "N37608"]);
    expect(getRecentShopExits(db, "AS")).toEqual([]);
  });
});

describe("the words", () => {
  // 21:00 EST on 6 Dec 2026 at Melbourne, FL: 02:00 UTC on the 7th.
  const DEPARTS = Date.UTC(2026, 11, 7, 2, 0) / 1000;
  const timeline = (o: Partial<ShopExitTimeline> = {}): ShopExitTimeline => ({
    exit: { station: "MLB", to: "IAH", flight: "UA3875", departsAt: DEPARTS },
    countedAt: DEPARTS - 20 * HOUR,
    confirmedAt: DEPARTS + 2 * DAY_SEC,
    ...o,
  });

  test("every day is the fit line's own", () => {
    expect(shopExitTimelineDays(timeline(), DEPARTS + 3 * DAY_SEC)).toEqual({
      left: "2026-12-06",
      departed: true,
      counted: "2026-12-06",
      confirmed: "2026-12-08",
    });
  });

  test("the feed states the three facts, plainly", () => {
    expect(shopExitTimelineSentence(timeline(), "united.com", DEPARTS + 3 * DAY_SEC)).toBe(
      "Timeline, in local dates at MLB (Melbourne, FL): left the Starlink installation line on ferry flight UA3875 to IAH on 2026-12-06; counted by this tracker on 2026-12-06; this tracker's checks of united.com first read Starlink on it on 2026-12-08."
    );
  });

  test("a ferry still ahead is due, and an unread plane claims no confirmation", () => {
    const s = shopExitTimelineSentence(
      timeline({ confirmedAt: null }),
      "united.com",
      DEPARTS - HOUR
    );
    expect(s).toContain("due to leave the Starlink installation line");
    expect(s).not.toContain("first read Starlink");
    expect(s).not.toMatch(/\bfirst\b(?! read)/i);
  });
});

describe("the pages", () => {
  /** One plane counted on its exit and confirmed, one taken back. */
  function twoPlanes(): Database {
    const db = makeFreshDb();
    listedJet(db, "N37611", NOW - 4 * DAY_SEC);
    exitSeen(db, "N37611", NOW - 3.5 * DAY_SEC, NOW - 4.2 * DAY_SEC);
    unitedRead(db, "N37611", NOW - 2 * DAY_SEC, true);
    settleStarlink(db, "N37611");
    listedJet(db, "N37612", NOW - 8 * DAY_SEC);
    exitSeen(db, "N37612", NOW - 7.5 * DAY_SEC, NOW - 8.2 * DAY_SEC);
    return db;
  }

  test("the newly-equipped log gives the dated account and counts its view", async () => {
    const res = await createApp(twoPlanes()).dispatch(req("/newly-equipped", HOST));
    expect(res.status).toBe(200);
    const html = await res.text();
    const body = words(html);
    expect(body).toMatch(
      /Left the fit line MLB \(Melbourne, FL\) on UA3875 ?, \w{3} \d{1,2} · Counted \w{3} \d{1,2} · united\.com first showed Starlink \w{3} \d{1,2}/
    );
    expect(body).toContain("gives that line's local dates");
    // The plane taken back is no install, and its row says nothing of leaving.
    const taken = body.slice(body.indexOf("N37612"));
    expect(taken).not.toContain("Left the fit line");
    expect(html).toMatch(
      /<script src="\/static\/newly-equipped\.[a-z0-9]+\.js" defer=""><\/script>/
    );
  });

  test("the feed's entry carries the timeline sentence", async () => {
    const res = await createApp(twoPlanes()).dispatch(req("/feed.xml", HOST));
    const xml = readableText((await res.text()).replace(/&apos;/g, "'"));
    const entry = xml.slice(xml.indexOf("N37611"), xml.indexOf("</entry>", xml.indexOf("N37611")));
    expect(entry).toContain(
      "Timeline, in local dates at MLB (Melbourne, FL): left the Starlink installation line on ferry flight UA3875 to IAH on"
    );
    expect(entry).toContain("this tracker's checks of united.com first read Starlink on it on");
    expect(xml.split("Timeline, in local dates").length - 1).toBe(1);
  });

  test("the fleet pipeline lists the plane that left, not the one taken back", async () => {
    const res = await createApp(twoPlanes()).dispatch(req("/fleet", HOST));
    const body = words(await res.text());
    const panel = body.slice(body.indexOf("Left the fit line, last 14 days"));
    expect(body).toContain("Left the fit line, last 14 days");
    expect(panel).toContain("N37611");
    expect(panel).toMatch(/united\.com first showed Starlink/);
    expect(panel.slice(0, panel.indexOf("local day"))).not.toContain("N37612");
  });
});
