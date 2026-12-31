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

  test("our first clean Starlink read since the count is the day our check first read it", () => {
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
      /Left the fit line MLB \(Melbourne, FL\) on UA3875 ?, \w{3} \d{1,2} · Counted \w{3} \d{1,2} · Our check of united\.com first read Starlink \w{3} \d{1,2}/
    );
    expect(body).toContain(
      "as that line's local days. Its found date is a UTC day, the one the open tail file gives."
    );
    expect(body).not.toContain("first showed Starlink");
    // The plane taken back is no install: one row tells a fit line's dates.
    expect(body.split("Left the fit line").length - 1).toBe(1);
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
    expect(panel).toMatch(/Our check of united\.com first read Starlink/);
    expect(panel).toContain("can be days after the airline's site first showed it");
    expect(panel.slice(0, panel.indexOf("local day"))).not.toContain("N37612");
  });
});

describe("one clock on a row", () => {
  /**
   * The usual path, pinned to US-evening hours: held as Viasat, listed at
   * 02:10 UTC (21:10 the evening before at Melbourne), its ferry out 20 h
   * later, then one Starlink read at 01:30 UTC two days on, which the
   * first-read rule counts (as applyFirstRead leaves the rows), and a first
   * passenger flight at 03:00 UTC. In UTC every one of those lands a day
   * after its Melbourne day.
   */
  const LISTED = Math.floor((NOW - 3 * DAY_SEC) / DAY_SEC) * DAY_SEC + 2 * HOUR + 10 * 60;
  const FERRY = LISTED + 20 * HOUR;
  const READ = LISTED + 2 * DAY_SEC - 40 * 60;
  const FLOWN = FERRY + DAY_SEC + 5 * HOUR - 10 * 60;
  const local = (sec: number) => utcDay(sec - 5 * HOUR);
  const md = (day: string) =>
    new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });

  function eveningPlane(): Database {
    const db = makeFreshDb();
    listedJet(db, "N37699", LISTED);
    db.query("UPDATE united_fleet SET verified_wifi = 'Viasat' WHERE tail_number = 'N37699'").run();
    exitSeen(db, "N37699", FERRY, LISTED - HOUR);
    unitedRead(db, "N37699", READ, true);
    db.query("UPDATE starlink_planes SET verified_wifi = NULL WHERE TailNumber = 'N37699'").run();
    db.query(
      `UPDATE united_fleet SET starlink_status = 'unknown', verified_wifi = NULL,
         first_read_counted_at = ? WHERE tail_number = 'N37699'`
    ).run(READ);
    db.query(
      `INSERT INTO first_flights (tail_number, airline, flight_number, origin, destination, departed_at, recorded_at)
       VALUES ('N37699', 'UA', 'UAL1234', 'IAH', 'SFO', ?, ?)`
    ).run(FLOWN, FLOWN + HOUR);
    return db;
  }

  test("the fixture is the case the old lines split", () => {
    // Each instant's UTC day is a day after its Melbourne day.
    for (const sec of [LISTED, READ, FLOWN]) expect(utcDay(sec)).not.toBe(local(sec));
    const row = installRow(eveningPlane(), "N37699");
    expect(row?.first_read_at).toBe(READ);
    expect(row?.DateFound).toBe(utcDay(LISTED));
    const t = shopExitTimelineOf(row);
    expect(t?.countedAt).toBe(LISTED);
    expect(t?.confirmedAt).toBe(READ);
  });

  test("the log row names each instant by one day, Melbourne's, and its found day the file's", async () => {
    const res = await createApp(eveningPlane()).dispatch(req("/newly-equipped", HOST));
    const body = words(await res.text());
    const row = body.slice(body.indexOf("N37699"), body.indexOf("the count is taken back"));
    // The found day is the listing's, the tail file's DateFound; the count is an instant.
    expect(row).toContain(`Found ${md(utcDay(LISTED))}, `);
    expect(row).not.toContain(`Found ${md(local(LISTED))}`);
    expect(row).toContain(`Counted ${md(local(LISTED))} ·`);
    expect(row).toContain(`first read Starlink ${md(local(READ))}`);
    expect(row).toContain(`read Starlink on ${local(READ)}.`);
    expect(row).toMatch(new RegExp(`UA1234 IAH → SFO ?, ${md(local(FLOWN))}`));
    // What the UTC days made of the same instants.
    expect(row).not.toContain(`read Starlink on ${utcDay(READ)}`);
    expect(row).not.toMatch(new RegExp(`SFO ?, ${md(utcDay(FLOWN))}`));
  });

  test("the feed entry names each instant by one day, Melbourne's", async () => {
    const res = await createApp(eveningPlane()).dispatch(req("/feed.xml", HOST));
    const xml = readableText((await res.text()).replace(/&apos;/g, "'"));
    const entry = xml.slice(xml.indexOf("<entry>"), xml.indexOf("</entry>"));
    expect(entry).toContain(`<updated>${local(LISTED)}T12:00:00Z</updated>`);
    expect(entry).toContain(`This tracker counted it on ${local(LISTED)}, not necessarily`);
    expect(entry).toContain(`counted by this tracker on ${local(LISTED)}`);
    expect(entry).toContain(`first read Starlink on it on ${local(READ)}`);
    expect(entry).toContain(`read Starlink on ${local(READ)}.`);
    expect(entry).toContain(`UA1234 IAH → SFO on ${local(FLOWN)}.`);
    // What the UTC days made of the same instants.
    expect(entry).not.toContain(`counted it on ${utcDay(LISTED)}`);
    expect(entry).not.toContain(`read Starlink on ${utcDay(READ)}`);
    expect(entry).not.toContain(`SFO on ${utcDay(FLOWN)}`);
    expect(entry).not.toContain(`<updated>${utcDay(LISTED)}`);
  });

  /** The plane's own page, linked from its log row: its words, from the answer on. */
  async function planePage(db: Database): Promise<string> {
    const html = await (await createApp(db).dispatch(req("/fleet/N37699", HOST))).text();
    const body = words(html.replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/g, ""));
    return body.slice(body.indexOf("N37699 probably has Starlink"));
  }

  test("the plane's own page gives the row's day for each instant", async () => {
    const db = eveningPlane();
    const log = await (await createApp(db).dispatch(req("/newly-equipped", HOST))).text();
    expect(log).toContain('href="/fleet/N37699"');
    const page = await planePage(db);
    // The first-read sentence the log row carries, word for word, with its day.
    expect(page).toContain(`read Starlink on ${local(READ)}.`);
    expect(page).toContain(
      `On our list since ${md(utcDay(LISTED))}, ${utcDay(LISTED).slice(0, 4)}`
    );
    expect(page).toContain(`Latest check ${md(local(READ))}, ${local(READ).slice(0, 4)}`);
    expect(page).toMatch(new RegExp(`SFO ?, ${md(local(FLOWN))}, `));
    expect(page).toContain("Dates are local days at MLB (Melbourne, FL)");
    // What the UTC days made of the same instants.
    expect(page).not.toContain(`read Starlink on ${utcDay(READ)}`);
    expect(page).not.toContain(`On our list since ${md(local(LISTED))}`);
    expect(page).not.toContain(`Latest check ${md(utcDay(READ))}`);
    expect(page).not.toMatch(new RegExp(`SFO ?, ${md(utcDay(FLOWN))}, `));
  });

  test("a plane with no fit-line dates keeps UTC days on its page", async () => {
    const db = eveningPlane();
    db.query(
      "UPDATE united_fleet SET shop_exit_at = NULL, shop_exit_station = NULL WHERE tail_number = 'N37699'"
    ).run();
    const page = await planePage(db);
    expect(page).toContain(`read Starlink on ${utcDay(READ)}.`);
    expect(page).toContain(`On our list since ${md(utcDay(LISTED))}`);
    expect(page).not.toContain("Dates are local days");
  });

  test("a row with no fit-line dates keeps its UTC days", async () => {
    const db = eveningPlane();
    db.query(
      "UPDATE united_fleet SET shop_exit_at = NULL, shop_exit_station = NULL WHERE tail_number = 'N37699'"
    ).run();
    const body = words(await (await createApp(db).dispatch(req("/newly-equipped", HOST))).text());
    expect(body).not.toContain("Left the fit line");
    expect(body).toContain(`read Starlink on ${utcDay(READ)}.`);
  });
});

describe("one found day", () => {
  /**
   * The look at #612's third case: listed at 21:00 at Melbourne (02:00 UTC,
   * the next UTC day), its ferry first seen a day after the listing, so the
   * day we counted it is two UTC days past the tail file's DateFound. The log,
   * the plane's page and the file still give one found day: the listing's.
   */
  const LISTED = Math.floor((NOW - 3 * DAY_SEC) / DAY_SEC) * DAY_SEC + 2 * HOUR;
  const SEEN = LISTED + 30 * HOUR;
  const md = (day: string) =>
    new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });

  function lateFerryPlane(): Database {
    const db = makeFreshDb();
    listedJet(db, "N37698", LISTED);
    exitSeen(db, "N37698", SEEN + 10 * HOUR, SEEN);
    return db;
  }

  test("the count trails the listing by more than a day", () => {
    const row = installRow(lateFerryPlane(), "N37698");
    expect(row?.DateFound).toBe(utcDay(LISTED));
    expect(shopExitTimelineOf(row)?.countedAt).toBe(SEEN);
    expect(utcDay(SEEN - 5 * HOUR)).not.toBe(utcDay(LISTED));
  });

  test("the log, the plane's page and the tail file give the same found day", async () => {
    const app = createApp(lateFerryPlane());
    const csv = await (await app.dispatch(req("/data/starlink-tails.csv", HOST))).text();
    const line = csv.split("\r\n").find((l) => l.startsWith("N37698,"));
    const fileDay = line?.split(",").at(-2);
    expect(fileDay).toBe(utcDay(LISTED));
    const day = fileDay ?? "";

    const log = words(await (await app.dispatch(req("/newly-equipped", HOST))).text());
    const row = log.slice(log.indexOf("N37698"));
    expect(row).toContain(`Found ${md(day)}, ${day.slice(0, 4)}`);
    expect(row).toContain(`Counted ${md(utcDay(SEEN - 5 * HOUR))} ·`);

    const html = await (await app.dispatch(req("/fleet/N37698", HOST))).text();
    const page = words(html.replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/g, ""));
    expect(page).toContain(`On our list since ${md(day)}, ${day.slice(0, 4)}`);
    expect(page).toContain(
      "except the day it went on our list, a UTC day as in the open tail file"
    );
  });
});
