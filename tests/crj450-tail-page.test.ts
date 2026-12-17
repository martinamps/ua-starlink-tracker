/**
 * A rebuilt tail's page dates its old reads against the rebuild. N973SW read
 * "no Wi-Fi" on united.com in August 2026, before United announced the CRJ450
 * (Dec 16, 2026), a CRJ200 rebuilt with Starlink; its page listed those reads
 * as plain evidence, which read like a "no" for the jet as it flies now.
 * N963SW read Starlink once after the announcement, beside older reads.
 *
 * Synthetic data on a fresh database; every date is passed, no clock faked.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { buildTailPage } from "../src/api/tail-page";
import { createReaderFactory } from "../src/database/reader";
import { addFleet, makeFreshDb, utc } from "./helpers";

const NOW = utc("2026-12-18T15:00:00Z");
const AUG_28 = utc("2026-08-28T16:00:00Z");
const DEC_17 = utc("2026-12-17T07:00:00Z");
const CR4_GID = "1779940540";
const REBUILD = "United announced the CRJ450 rebuild";

let db: Database;

function list(tail: string, aircraft: string): void {
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline, sheet_gid)
     VALUES (?, 'StrLnk', '2026-12-17', ?, 'SkyWest Airlines', 'express', NULL, 'UA', ?)`
  ).run(aircraft, tail, CR4_GID);
}

function read(tail: string, at: number, wifi: "None" | "Starlink"): void {
  db.query(
    `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, 'UA5001', 1, 'UA')`
  ).run(tail, at, wifi === "Starlink" ? 1 : 0, wifi);
}

const page = (tail: string) => {
  const m = buildTailPage(AIRLINES.UA, createReaderFactory(db)("UA"), tail, { nowSec: NOW });
  if (!m) throw new Error(`no page for ${tail}`);
  return m;
};
const fact = (tail: string, label: string) =>
  page(tail).evidence.find((f) => f.label === label)?.value ?? "";

beforeAll(() => {
  db = makeFreshDb();
  // Every read from before the announcement.
  addFleet(db, "N973SW", "unknown", { aircraftType: "CRJ-450", verifiedAt: null });
  list("N973SW", "CRJ-450");
  read("N973SW", AUG_28 - 86400, "None");
  read("N973SW", AUG_28, "None");
  // Old reads, then one Starlink read after the announcement.
  addFleet(db, "N963SW", "unknown", { aircraftType: "CRJ-450", verifiedAt: null });
  list("N963SW", "CRJ-450");
  read("N963SW", AUG_28 - 3 * 86400, "None");
  read("N963SW", AUG_28 - 2 * 86400, "None");
  read("N963SW", DEC_17, "Starlink");
  // A CRJ450 read only after the announcement: nothing to date.
  addFleet(db, "N980SW", "unknown", { aircraftType: "CRJ-450", verifiedAt: null });
  list("N980SW", "CRJ-450");
  read("N980SW", DEC_17, "Starlink");
  // A CRJ450 whose August settle the hourly sweep has not dropped yet.
  addFleet(db, "N985SW", "negative", {
    aircraftType: "CRJ-450",
    verifiedWifi: "None",
    verifiedAt: AUG_28,
  });
  read("N985SW", AUG_28, "None");
  // A CRJ200 is no rebuilt type: its August reads are its own.
  addFleet(db, "N460SW", "negative", {
    aircraftType: "Bombardier CRJ-200LR",
    verifiedWifi: "None",
    verifiedAt: AUG_28,
  });
  read("N460SW", AUG_28, "None");
});

describe("a CRJ450 tail whose checks all predate the rebuild", () => {
  test("its latest check is dated before the rebuild", () => {
    const latest = fact("N973SW", "Latest check");
    expect(latest).toContain("united.com showed no Wi-Fi");
    expect(latest).toEndWith(`, before ${REBUILD} (Dec 16, 2026)`);
  });

  test("its checks on record are all before the rebuild", () => {
    expect(fact("N973SW", "Checks on record")).toMatch(
      new RegExp(`^0 of \\d+ read Starlink, since .+, all before ${REBUILD} \\(Dec 16, 2026\\)$`)
    );
  });

  test("its answer says no check of ours is of the rebuilt jet", () => {
    const m = page("N973SW");
    expect(m.kind).toBe("listed");
    expect(m.note).toContain(
      `has not confirmed it yet: every check of ours on record came before ${REBUILD}`
    );
  });
});

describe("a CRJ450 tail settled before the rebuild", () => {
  test("its settled reading is dated before the rebuild", () => {
    expect(fact("N985SW", "Settled reading")).toEndWith(`, before ${REBUILD} (Dec 16, 2026)`);
  });
});

describe("a CRJ450 tail read after the rebuild too", () => {
  test("its checks split at the announcement, newest first", () => {
    expect(fact("N963SW", "Checks on record")).toMatch(
      new RegExp(
        `^1 of 1 read Starlink since ${REBUILD} \\(Dec 16, 2026\\); before it, 0 of 2, since .+$`
      )
    );
  });

  test("its latest check, from after the announcement, carries no date note", () => {
    const latest = fact("N963SW", "Latest check");
    expect(latest).toContain("united.com showed Starlink");
    expect(latest).not.toContain(REBUILD);
  });

  test("its answer counts its Starlink read as before", () => {
    expect(page("N963SW").note).toStartWith("One check of ours on united.com read Starlink on it.");
  });
});

describe("tails with nothing to date", () => {
  test("a CRJ450 read only after the announcement reads as any tail", () => {
    expect(fact("N980SW", "Checks on record")).toMatch(
      /^1 of 1 read Starlink, since [^,]+, \d{4}$/
    );
    expect(page("N980SW").note).not.toContain(REBUILD);
  });

  test("a CRJ200's August reads are not dated against the rebuild", () => {
    expect(fact("N460SW", "Latest check")).not.toContain(REBUILD);
    expect(fact("N460SW", "Checks on record")).not.toContain(REBUILD);
    expect(fact("N460SW", "Settled reading")).not.toContain(REBUILD);
  });
});
