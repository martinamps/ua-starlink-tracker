/**
 * A flight page's list of routes says when a flight was last seen, and not how
 * often. AS3293's read "Seen 263 times" and, later the same hour, "Seen 287
 * times", both "last seen Jun 8, 2026". The stored count rises each time the
 * same flight is read again. It also adds up an operator's spellings of the
 * number, each counted only while the schedule holds that spelling.
 *
 * Made-up numbers on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { shortDate } from "../src/components/ui/format";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { getFlightRoutePairs, updateFlights } from "../src/database/database";
import { DAY_SEC } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf, makeFreshDb, readableText, sectionOf } from "./helpers";

const HOUR = 3600;
const now = Date.parse("2027-01-02T13:12:00Z") / 1000;
const SPELLINGS = ["AS3293", "OO3293", "SKW3293"];

let db: Database;

beforeEach(() => {
  setSystemTime(new Date(now * 1000));
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  for (const tail of ["N178SY", "N183SY"]) {
    addPlane(db, tail, "Starlink", { airline: "AS", aircraft: "E175" });
    addFleet(db, tail, "confirmed", { airline: "AS", aircraftType: "E175" });
  }
});
afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

const read = (tail: string, flight_number: string, departure_time: number) =>
  updateFlights(db, tail, [
    {
      flight_number,
      departure_airport: "AUS",
      arrival_airport: "SAN",
      departure_time,
      arrival_time: departure_time + 3 * HOUR,
    },
  ]);

/** The list as a reader has it, from a server that has kept nothing. */
async function routes(): Promise<string> {
  const { status, text } = await bodyOf(
    createApp(db),
    "/check-flight/AS3293",
    SITES.alaska.canonicalHost
  );
  expect(status).toBe(200);
  return sectionOf(readableText(text.replace(/<!-- -->/g, "")), "Routes AS3293 flies");
}

const count = (from: string) =>
  getFlightRoutePairs(db, SPELLINGS, "AS", now).find((r) => r.departure_airport === from)?.times;

test("one flight read again and again is no more flights", async () => {
  const departs = now + 20 * HOUR;
  read("N178SY", "OO3293", departs);
  const [first, before] = [await routes(), count("AUS") ?? 0];
  for (let i = 0; i < 5; i++) read("N178SY", "OO3293", departs);
  expect(count("AUS")).toBe(before + 5);
  expect(await routes()).toBe(first);
  expect(first).not.toMatch(/seen\s+[\d,]+\s+time/i);
  expect(first).toContain(`Last seen ${shortDate("2027-01-02")}`);
});

test("an operator's spelling joining the schedule changes nothing on an old route", async () => {
  const june = Date.parse("2026-06-08T18:00:00Z") / 1000;
  for (const [fn, times] of [
    ["OO3293", 263],
    ["SKW3293", 24],
  ])
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, 'SEA', 'IDA', 6660, ?, ?, ?)`
    ).run(fn, june - 28 * DAY_SEC, june, times);
  read("N178SY", "OO3293", now + 20 * HOUR);
  const old = async () => (await routes()).split("<li").find((li) => li.includes("SEA → IDA"));
  const [row, before] = [await old(), count("SEA")];
  // The flight about to leave is listed by its callsign.
  read("N183SY", "SKW3293", now + HOUR / 2);
  expect([before, count("SEA")]).toEqual([263, 287]);
  expect(await old()).toBe(row);
  expect(row).toContain("Last seen Jun 8, 2026");
});
