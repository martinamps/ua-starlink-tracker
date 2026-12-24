/**
 * The day a /fleet/{slug} page prints beside its count. It may move only on a
 * check the airline's site answered, and is held back while a source behind
 * the airline's pages is quiet, as /fleet's own date is. The failing checks
 * here are written by the verifiers themselves, so the rows are the shapes an
 * outage leaves in the log.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { formatFactDate } from "../src/airlines/rollout-facts";
import type { AlaskaFlightStatus, fetchAlaskaFlightStatus } from "../src/api/alaska-status";
import { getAircraftTypePageData, setMeta } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { checkSourceHealth, recordSourceSuccess } from "../src/database/source-health";
import { checkOne } from "../src/scripts/alaska-verifier";
import {
  applyUnitedObservation,
  classifyCheckResult,
  logUnitedCheckFailure,
} from "../src/scripts/united-verdict";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, makeSyntheticDb, req } from "./helpers";

const DAY = 86400;
const NOW = Math.floor(Date.now() / 1000);
const GOOD = NOW - 3 * DAY;
const OPTS = { flightNumber: "UA5001", aircraftType: "ERJ-175" };

function logRow(
  db: Database,
  airline: "UA" | "AS",
  tail: string,
  checkedAt: number,
  row: { provider?: string | null; error?: string | null } = {}
) {
  const provider = row.provider === undefined ? "Starlink" : row.provider;
  db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, error,
        tail_confirmed, airline)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`
  ).run(
    tail,
    airline === "AS" ? "alaska" : "united",
    checkedAt,
    provider === null ? null : provider === "Starlink" ? 1 : 0,
    provider,
    airline === "AS" ? "QX2117" : "UA5001",
    row.error ?? null,
    airline
  );
}

/** Five United E175s, one good read of united.com three days ago. */
function united(goodAt = GOOD): Database {
  const db = makeSyntheticDb();
  addFleet(db, "N101SY", "confirmed", { aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
  addFleet(db, "N102SY", "confirmed", { aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
  addFleet(db, "N103SY", "negative", { aircraftType: "ERJ-175", verifiedWifi: "Viasat" });
  addFleet(db, "N104SY", "unknown", { aircraftType: "E175SC", verifiedWifi: null });
  addFleet(db, "N105SY", "negative", { aircraftType: "E175SC", verifiedWifi: "None" });
  logRow(db, "UA", "N101SY", goodAt);
  return db;
}

/** Five Alaska E175s with one good read three days ago, and a mainline 737
 * that is next in the verifier's queue. */
function alaska(): Database {
  const db = makeSyntheticDb();
  for (let i = 0; i < 5; i++) {
    addFleet(db, `N60${i}QX`, "confirmed", {
      airline: "AS",
      aircraftType: "Embraer E175LR",
      verifiedWifi: "Starlink",
    });
  }
  logRow(db, "AS", "N600QX", GOOD);
  addFleet(db, "N644AS", "unknown", {
    airline: "AS",
    aircraftType: "Boeing 737-890",
    verifiedAt: null,
  });
  // The site check reads an Alaska mainline plane only where we list it: the
  // roster lap's unlisted planes are left out of it.
  addPlane(db, "N644AS", null, { airline: "AS", aircraft: "Boeing 737-890" });
  addFlight(db, "N644AS", "AS123", "SEA", NOW + 6 * 3600, { arrivalAirport: "PDX", airline: "AS" });
  return db;
}

const statedClock = (db: Database, airline: "UA" | "AS" = "UA") =>
  getAircraftTypePageData(db, airline, "e175")?.dataClock;

const newestRow = (db: Database, airline: "UA" | "AS" = "UA") =>
  (
    db
      .query("SELECT MAX(checked_at) AS t FROM starlink_verification_log WHERE airline = ?")
      .get(airline) as { t: number }
  ).t;

/** What the checker hands the verifier for one united.com page. */
function unitedPage(
  tail: string,
  page: { provider: string | null; error?: string; tailOnPage?: string | null }
) {
  return classifyCheckResult(
    {
      hasStarlink: page.error ? null : page.provider === "Starlink",
      wifiProvider: page.provider,
      tailNumber: page.tailOnPage === undefined ? tail : page.tailOnPage,
      shipNumber: null,
      aircraftType: "ERJ-175",
      error: page.error,
    } as unknown as Parameters<typeof classifyCheckResult>[0],
    tail,
    new Map<string, string>()
  );
}

describe("a United type page's day", () => {
  test("is the newest check united.com answered", () => {
    const db = united();
    expect(statedClock(db)).toBe(GOOD);
    db.close();
  });

  test.each<[string, (db: Database) => void]>([
    ["threw", (db) => logUnitedCheckFailure(db, "N101SY", "Timeout 30000ms exceeded", OPTS)],
    [
      "came back with an error",
      (db) =>
        applyUnitedObservation(
          db,
          unitedPage("N101SY", { provider: null, error: "wifi section not found" }),
          OPTS
        ),
    ],
    [
      "loaded the flight without its Wi-Fi section",
      (db) => applyUnitedObservation(db, unitedPage("N101SY", { provider: null }), OPTS),
    ],
    [
      "loaded a page that names no aircraft and no provider",
      (db) =>
        applyUnitedObservation(
          db,
          unitedPage("N101SY", { provider: null, tailOnPage: null }),
          OPTS
        ),
    ],
  ])("stays where it was when a check %s", (_what, failedCheck) => {
    const db = united();
    failedCheck(db);
    // The check did write a row: that row is what used to move the day.
    expect(newestRow(db)).toBeGreaterThanOrEqual(NOW);
    expect(statedClock(db)).toBe(GOOD);
    db.close();
  });

  test("moves again with the next answered check, whatever the provider", () => {
    const db = united();
    logUnitedCheckFailure(db, "N101SY", "Timeout 30000ms exceeded", OPTS);
    applyUnitedObservation(db, unitedPage("N103SY", { provider: "Viasat" }), OPTS);
    expect(statedClock(db)).toBeGreaterThanOrEqual(NOW);
    db.close();
  });

  test("is not moved by another airline's reads", () => {
    const db = united();
    // The shape Alaska's verifier logs for a mainline tail, newer than any United read.
    logRow(db, "AS", "N644AS", NOW, { provider: null });
    expect(statedClock(db)).toBe(GOOD);
    db.close();
  });

  // The page then prints the stored last-updated date, itself held by quiet sources.
  test("is empty, not the failed check's time, when no check has ever been answered", () => {
    const db = united();
    db.query("DELETE FROM starlink_verification_log").run();
    logUnitedCheckFailure(db, "N101SY", "Timeout 30000ms exceeded", OPTS);
    expect(statedClock(db)).toBeNull();
    db.close();
  });
});

describe("an Alaska type page's day", () => {
  const status = (tail: string, type: string) =>
    (async (): Promise<AlaskaFlightStatus> => ({
      flightNumber: "AS123",
      tailNumber: tail,
      carrierCode: "AS",
      equipmentType: type,
      equipmentName: null,
      operatingAirlineCode: "AS",
      isHawaiian: false,
      codeshares: [],
    })) as unknown as typeof fetchAlaskaFlightStatus;

  test.each<[string, string, typeof fetchAlaskaFlightStatus]>([
    [
      "could not reach alaskaair.com",
      "error",
      (async () => {
        throw new Error("ECONNRESET");
      }) as unknown as typeof fetchAlaskaFlightStatus,
    ],
    [
      "found no flight published",
      "not_published",
      (async () => null) as unknown as typeof fetchAlaskaFlightStatus,
    ],
  ])("stays where it was when a check %s", async (_what, result, fetchStatus) => {
    const db = alaska();
    expect(await checkOne(db, "AS", fetchStatus)).toBe(result);
    expect(newestRow(db, "AS")).toBeGreaterThanOrEqual(NOW);
    expect(statedClock(db, "AS")).toBe(GOOD);
    db.close();
  });

  test("moves on a read that finds the flight, though a mainline tail's read names no provider", async () => {
    const db = alaska();
    expect(await checkOne(db, "AS", status("N644AS", "Boeing 737-890"))).toBe("success");
    const row = db
      .query(
        "SELECT has_starlink, wifi_provider, error FROM starlink_verification_log WHERE tail_number = 'N644AS'"
      )
      .get() as { has_starlink: number | null; wifi_provider: string | null; error: string | null };
    expect(row).toEqual({ has_starlink: null, wifi_provider: null, error: null });
    expect(statedClock(db, "AS")).toBeGreaterThanOrEqual(NOW);
    db.close();
  });
});

describe("a quiet source behind the airline's pages", () => {
  const HOUR_MS = 3600 * 1000;
  const nowMs = NOW * 1000;
  const quietFrom = nowMs - 2 * DAY * 1000;

  /** united.com answered an hour ago; the sheet scrape last worked two days
   * ago, unless `sheetBack`. */
  async function scene(sheetBack: boolean): Promise<Database> {
    const db = united(NOW - 3600);
    setMeta(db, "lastUpdated", new Date(nowMs).toISOString(), "UA");
    recordSourceSuccess(db, "sheet_scrape", "UA", quietFrom);
    recordSourceSuccess(db, "united_site", "UA", nowMs - HOUR_MS);
    recordSourceSuccess(db, "flight_schedule", "ALL", nowMs);
    recordSourceSuccess(db, "fleet_roster", "UA", nowMs);
    const quiet = async () => checkSourceHealth(db, { now: nowMs, notify: async () => true });
    await quiet();
    if (sheetBack) {
      recordSourceSuccess(db, "sheet_scrape", "UA", nowMs);
      await quiet();
    }
    return db;
  }

  test("holds the day at that source's last good read, where /fleet's date is held", async () => {
    const db = await scene(false);
    expect(statedClock(db)).toBe(quietFrom / 1000);
    expect(createReaderFactory(db)("UA").getLastUpdatedRaw()).toBe(
      new Date(quietFrom).toISOString()
    );
    db.close();
  });

  test("lets it go when the source returns", async () => {
    const db = await scene(true);
    expect(statedClock(db)).toBe(NOW - 3600);
    db.close();
  });

  test("never moves the day later than the newest answered check", async () => {
    const db = united();
    // united.com quiet since yesterday; its last answered row is older still.
    recordSourceSuccess(db, "united_site", "UA", nowMs - DAY * 1000);
    await checkSourceHealth(db, { now: nowMs, notify: async () => true });
    expect(statedClock(db)).toBe(GOOD);
    db.close();
  });
});

describe("what still runs on the log's own clock", () => {
  test("a stale install sheet is dropped through an outage, when only failed checks tell the time", () => {
    const db = makeSyntheticDb();
    for (let i = 0; i < 12; i++) {
      addFleet(db, `N2095${i}`, "negative", {
        aircraftType: "Boeing 787-9 Dreamliner",
        verifiedWifi: "Panasonic",
      });
    }
    logRow(db, "UA", "N20950", NOW - 20 * DAY, { provider: "Panasonic" });
    logRow(db, "UA", "N20950", NOW, { provider: null, error: "Timeout 30000ms exceeded" });
    db.query(
      `INSERT INTO fleet_progress (airline, segment, type_code, total, starlink_complete, in_mod,
         verification_needed, sheet_updated, fetched_at)
       VALUES ('UA', 'mainline_wb', '788', 12, 0, 1, 0, '8/29 1am', ?)`
    ).run(NOW - 15 * DAY);
    const d = getAircraftTypePageData(db, "UA", "787");
    expect(d?.dataClock).toBe(NOW - 20 * DAY);
    expect(d?.logClock).toBe(NOW);
    expect(d?.pipeline).toBeNull();
    db.close();
  });
});

describe("the page itself", () => {
  test("prints the day of the last answered check, not the day of a failed one", async () => {
    const answered = Date.UTC(2026, 10, 1, 12) / 1000;
    const db = united(answered);
    logRow(db, "UA", "N102SY", answered + 30 * 3600, { provider: null, error: "Timeout" });
    const html = (
      await (await createApp(db).dispatch(req("/fleet/e175", SITES.united.canonicalHost))).text()
    ).replace(/<!-- -->/g, "");
    expect(html).toContain(`As of ${formatFactDate("2026-11-01")}.`);
    expect(html).not.toContain(`As of ${formatFactDate("2026-11-02")}.`);
    db.close();
  });
});
