// The Alaska 737s a forum thread named were imported as if we had read their
// Wi-Fi (verified_wifi 'Starlink'), so their flights answered "verified" while
// their own pages said our checks can't confirm it. The one-time migration
// takes the mark back: the same yes, as "likely", in the same shape.

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import {
  clearAlaskaForumWifiMarks,
  getSubfleetPenetration,
  getVerificationSummary,
  reconcileConsensus,
  setupTables,
  syncSpreadsheetToFleet,
} from "../src/database/database";
import { createApp } from "../src/server/app";
import { airportLocalDate } from "../src/utils/airport-tz";
import { addFleet, addFlight, makeSyntheticDb, mcpTool, req } from "./helpers";

const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const now = Math.floor(Date.now() / 1000);
const DEPARTS = now + 3 * 3600;
const DATE = airportLocalDate("SEA", DEPARTS);
const FORUM = ["N823AK", "N838AK"];
const MAX8 = "Boeing 737 MAX 8";
const E175 = "Embraer E175LR";

function list(db: Database, tail: string, gid: string, airline: string, wifi: string | null) {
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet,
       verified_wifi, verified_at, starlink_settled_at, airline)
     VALUES (?, 'StrLnk', ?, '2026-05-18', ?, 'Operator', 'mainline', ?, ?, ?, ?)`
  ).run(tail.endsWith("QX") ? E175 : MAX8, gid, tail, wifi, wifi && 1000, wifi && 1000, airline);
}

const listing = (db: Database, tail: string) =>
  db
    .query(
      "SELECT verified_wifi, verified_at, starlink_settled_at, DateFound, sheet_gid FROM starlink_planes WHERE TailNumber = ?"
    )
    .get(tail) as Record<string, unknown>;
const rosterRow = (db: Database, tail: string) =>
  db
    .query(
      "SELECT starlink_status, verified_wifi, verified_at FROM united_fleet WHERE tail_number = ?"
    )
    .get(tail) as Record<string, unknown>;

let db: Database;

beforeEach(() => {
  db = makeSyntheticDb();
  const marked = { verifiedWifi: "Starlink", verifiedAt: now - 3600 };
  for (const tail of FORUM) {
    addFleet(db, tail, "confirmed", { airline: "AS", aircraftType: MAX8, ...marked });
    list(db, tail, "flyertalk_as", "AS", "Starlink");
  }
  addFleet(db, "N801AK", "unknown", { airline: "AS", aircraftType: MAX8, verifiedAt: null });
  // An E175 the type rule settled: the Alaska checker marks its roster row.
  addFleet(db, "N623QX", "confirmed", { airline: "AS", aircraftType: E175, ...marked });
  list(db, "N623QX", "as_seed", "AS", null);
  // Marks that are not Alaska's forum import.
  list(db, "N802AK", "discovery", "AS", "Starlink");
  list(db, "N37502", "13", "UA", "Starlink");
  list(db, "F-GSQA", "flyertalk_af", "AF", "Starlink");
  addFlight(db, "N823AK", "AS488", "SEA", DEPARTS, { arrivalAirport: "LAX", airline: "AS" });
});

const answer = async (host: string, path: string) => {
  const res = await createApp(db).dispatch(req(`${path}?flight_number=AS488&date=${DATE}`, host));
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown> & { flights: Record<string, unknown>[] };
};

/** Every key path of a JSON value: the shape, with no values. */
const shape = (v: unknown, at = ""): string[] =>
  v !== null && typeof v === "object"
    ? Object.entries(v).flatMap(([k, x]) => [`${at}.${k}`, ...shape(x, `${at}.${k}`)])
    : [];

describe("a forum-named Alaska 737", () => {
  for (const [host, path] of [
    [AS, "/api/check-flight"],
    [HUB, "/api/check-flight"],
    [HUB, "/api/check-any-flight"],
  ] as const) {
    test(`answers a likely yes, marked or not, in the same shape: ${host}${path}`, async () => {
      const before = await answer(host, path);
      expect(before).toMatchObject({ hasStarlink: true, confidence: "likely" });
      clearAlaskaForumWifiMarks(db);
      const after = await answer(host, path);
      expect(after).toMatchObject({ hasStarlink: true, confidence: "likely" });
      expect(after.flights.map((f) => f.tail_number)).toEqual(
        before.flights.map((f) => f.tail_number)
      );
      expect(shape(after)).toEqual(shape(before));
    });
  }

  test("MCP check_flight no longer calls the aircraft verified", async () => {
    clearAlaskaForumWifiMarks(db);
    const { text, isError } = await mcpTool(createApp(db), AS, "check_flight", {
      flight_number: "AS488",
      date: DATE,
    });
    expect(isError).toBe(false);
    expect(text).toContain("N823AK");
    expect(text).toMatch(/likely yes/i);
    expect(text).not.toMatch(/verified Starlink/i);
  });

  test("stays in every count, and only the verified tally drops", () => {
    const counted = () => [...getSubfleetPenetration(db, "AS").values()];
    const before = { counted: counted(), summary: getVerificationSummary(db, "AS") };
    expect(clearAlaskaForumWifiMarks(db)).toBe(FORUM.length);
    const after = { counted: counted(), summary: getVerificationSummary(db, "AS") };
    expect(after.counted).toEqual(before.counted);
    expect(after.summary.total_planes).toBe(before.summary.total_planes);
    expect(after.summary.verified_starlink).toBe(before.summary.verified_starlink - FORUM.length);
  });

  test("keeps its listing, status and the checker's own clock", () => {
    const { verified_at } = rosterRow(db, "N823AK");
    clearAlaskaForumWifiMarks(db);
    expect(listing(db, "N823AK")).toEqual({
      verified_wifi: null,
      verified_at: null,
      starlink_settled_at: null,
      DateFound: "2026-05-18",
      sheet_gid: "flyertalk_as",
    });
    expect(rosterRow(db, "N823AK")).toEqual({
      starlink_status: "confirmed",
      verified_wifi: null,
      verified_at,
    });
  });

  test("the hourly sync and reconcile don't bring the mark back", () => {
    clearAlaskaForumWifiMarks(db);
    syncSpreadsheetToFleet(db, "AS");
    reconcileConsensus(db);
    for (const tail of FORUM) {
      expect(listing(db, tail).verified_wifi).toBeNull();
      expect(rosterRow(db, tail)).toMatchObject({
        starlink_status: "confirmed",
        verified_wifi: null,
      });
    }
  });
});

test("no other row is touched", () => {
  const others = () => ({
    planes: db
      .query("SELECT * FROM starlink_planes WHERE sheet_gid <> 'flyertalk_as' ORDER BY id")
      .all(),
    fleet: db
      .query("SELECT * FROM united_fleet WHERE tail_number IN ('N801AK', 'N623QX') ORDER BY id")
      .all(),
  });
  const before = others();
  expect(before.planes.length).toBe(4);
  clearAlaskaForumWifiMarks(db);
  expect(others()).toEqual(before);
});

test("migrate runs it once, so a mark a later reading makes stands", () => {
  // makeSyntheticDb migrated an empty database; this one is as production is.
  db.query("DELETE FROM meta WHERE key LIKE '%clear_alaska_forum_wifi_marks'").run();
  setupTables(db);
  expect(listing(db, "N823AK").verified_wifi).toBeNull();

  db.query(
    "UPDATE starlink_planes SET verified_wifi = 'Starlink' WHERE TailNumber = 'N823AK'"
  ).run();
  setupTables(db);
  expect(listing(db, "N823AK").verified_wifi).toBe("Starlink");
  expect(listing(db, "N838AK").verified_wifi).toBeNull();
});
