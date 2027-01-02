/**
 * United's Coastliner A321neos (subfleet 21C on the community fleet sheet)
 * have Starlink, per United's 17 Dec 2026 release, and fly from early January
 * 2027. Before then our checks of united.com read Viasat on N74751, N74753,
 * N74755 and N74756, jets still being readied, and settled them 'negative':
 * every flight they fly as Coastliners would have answered a firm "no".
 *
 * From 1 Jan those reads stop counting for a tail the sheet lists in the
 * subfleet; reads from then on decide it as any other tail's. Before 1 Jan,
 * nothing changes.
 *
 * Synthetic data. The January clock is 7 Jan 2027, 15:00 UTC, the first day
 * of the Coastliner's full schedule.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { OBSERVED_WIFI_SOURCES } from "../src/airlines/registry";
import { AIRLINES } from "../src/airlines/registry";
import { resolveFlightVerdict, verdictSummary } from "../src/api/check-flight-core";
import { resolveTailVerdict, setAssignmentFetcher } from "../src/api/flight-verdict";
import { buildTailPage } from "../src/api/tail-page";
import { tailStarlinkFlag } from "../src/database/assignment-log";
import { computeWifiConsensus, reconcileConsensus } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { addFleet, addFlight, makeFreshDb, utc } from "./helpers";

const DEC_20 = utc("2026-12-20T15:00:00Z");
const NOW = utc("2027-01-07T15:00:00Z");
const A321_GID = "948315825";
const SERVICE = "the start of United's Coastliner service (early January 2027)";

function list(
  db: Database,
  tail: string,
  subfleet: string,
  wifi: string | null,
  airline = "UA",
  aircraft = "Airbus A321-252NX"
): void {
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, verified_at, airline, sheet_gid, sheet_subfleet)
     VALUES (?, 'Starlink', '2026-12-03', ?, 'United Airlines', 'mainline', ?, ?, ?, ?, ?)`
  ).run(aircraft, tail, wifi, wifi ? DEC_20 - 6 * 86400 : null, airline, A321_GID, subfleet);
}

function read(
  db: Database,
  tail: string,
  iso: string,
  wifi: "Viasat" | "Starlink",
  airline = "UA"
): void {
  db.query(
    `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, 'UA1321', 1, ?)`
  ).run(tail, utc(iso), wifi === "Starlink" ? 1 : 0, wifi, airline);
}

/** A tail our December reads settled on Viasat: roster and listing agree. */
function settledViasat(db: Database, tail: string, subfleet: string, reads: string[]): void {
  addFleet(db, tail, "negative", {
    aircraftType: "Airbus A321-252NX",
    verifiedWifi: "Viasat",
    verifiedAt: utc(reads[reads.length - 1]),
  });
  list(db, tail, subfleet, "Viasat");
  for (const at of reads) read(db, tail, at, "Viasat");
}

/** The fleet as it stood on 18 Dec 2026. */
function seedDecember(db: Database): void {
  settledViasat(db, "N74751", "21C", ["2026-12-10T12:00:00Z", "2026-12-13T12:00:00Z"]);
  settledViasat(db, "N74753", "21C", ["2026-12-13T12:00:00Z", "2026-12-14T12:00:00Z"]);
  settledViasat(db, "N74755", "21C", ["2026-12-16T12:00:00Z"]);
  read(db, "N74755", "2026-12-12T12:00:00Z", "Viasat");
  settledViasat(db, "N74756", "21C", ["2026-12-16T12:00:00Z", "2026-12-17T00:36:00Z"]);
  // The sheet's hangar note: "MLB Mod SL 12/17/26 ERS", with no return date.
  // It holds past any real day: SQL's date('now') reads the real clock, not the
  // one set here. With its own last day, 2027-03-17, this failed from March 18.
  db.query(
    `INSERT INTO sheet_mod_notes (airline, tail_number, station, started, due_back, unsure, holds_until, read_at)
     VALUES ('UA', 'N74756', 'MLB', '2026-12-17', NULL, 0, '2999-01-01', ?)`
  ).run(utc("2026-12-18T12:00:00Z"));
  // Viasat until its fit, Starlink since: unsettled while both count.
  addFleet(db, "N94750", "unknown", { aircraftType: "Airbus A321-252NX", verifiedAt: null });
  list(db, "N94750", "21C", null);
  read(db, "N94750", "2026-12-09T12:00:00Z", "Viasat");
  read(db, "N94750", "2026-12-10T12:00:00Z", "Viasat");
  read(db, "N94750", "2026-12-15T12:00:00Z", "Starlink");
  read(db, "N94750", "2026-12-16T12:00:00Z", "Starlink");
  // A regular A321neo the sheet lists with Starlink, read Viasat: no
  // Coastliner, so its reads stand.
  settledViasat(db, "N14599", "21N", ["2026-12-13T12:00:00Z", "2026-12-14T12:00:00Z"]);
  // An A321XLR (21L), read Viasat the same way.
  settledViasat(db, "N54399", "21L", ["2026-12-13T12:00:00Z", "2026-12-14T12:00:00Z"]);
}

const statusOf = (db: Database, tail: string) =>
  (
    db
      .query("SELECT starlink_status FROM united_fleet WHERE tail_number = ? AND airline = 'UA'")
      .get(tail) as { starlink_status: string | null }
  ).starlink_status;

const listedWifi = (db: Database, tail: string) =>
  (
    db
      .query("SELECT verified_wifi FROM starlink_planes WHERE TailNumber = ? AND airline = 'UA'")
      .get(tail) as { verified_wifi: string | null }
  ).verified_wifi;

const consensus = (db: Database, tail: string, now: number) =>
  computeWifiConsensus(db, tail, { sources: OBSERVED_WIFI_SOURCES, airline: "UA", now }).verdict;

const reader = (db: Database) => createReaderFactory(db)("UA");

afterAll(() => {
  setAssignmentFetcher(null);
  setSystemTime();
});

describe("before the Coastliner flies (20 Dec 2026)", () => {
  let db: Database;
  beforeAll(() => {
    setSystemTime(new Date(DEC_20 * 1000));
    db = makeFreshDb();
    seedDecember(db);
  });

  test("its December reads still settle it", () => {
    expect(consensus(db, "N74753", DEC_20)).toBe("Viasat");
    expect(consensus(db, "N94750", DEC_20)).toBeNull();
  });

  test("the hourly sweep leaves every settle as it was", () => {
    reconcileConsensus(db, DEC_20);
    for (const tail of ["N74751", "N74753", "N74755", "N74756", "N14599", "N54399"]) {
      expect(statusOf(db, tail)).toBe("negative");
      expect(listedWifi(db, tail)).toBe("Viasat");
    }
  });

  test("a tail's page dates nothing yet", () => {
    const m = buildTailPage(AIRLINES.UA, reader(db), "N74753", { nowSec: DEC_20 });
    const latest = m?.evidence.find((f) => f.label === "Latest check")?.value ?? "";
    expect(latest).toContain("united.com showed Viasat");
    expect(latest).not.toContain("Coastliner");
  });
});

describe("on the Coastliner's first full day (7 Jan 2027)", () => {
  let db: Database;
  const verdict = (fn: string) =>
    resolveFlightVerdict(AIRLINES.UA, reader(db), fn, "2027-01-07", {
      now: NOW,
      lookupTail: null,
    });

  beforeAll(() => {
    setSystemTime(new Date(NOW * 1000));
    setAssignmentFetcher(async () => []);
    db = makeFreshDb();
    seedDecember(db);
    // One Viasat read since service began: too few to settle it.
    read(db, "N74751", "2027-01-06T12:00:00Z", "Viasat");
    // Two since service began: a settle of the jet as it flies now.
    read(db, "N74755", "2027-01-03T12:00:00Z", "Viasat");
    read(db, "N74755", "2027-01-05T12:00:00Z", "Viasat");
    db.query("UPDATE united_fleet SET verified_at = ? WHERE tail_number = 'N74755'").run(
      utc("2027-01-05T12:00:00Z")
    );

    addFlight(db, "N74753", "UA1321", "EWR", utc("2027-01-07T23:00:00Z"), {
      arrivalAirport: "LAX",
    });
    addFlight(db, "N74755", "UA1700", "EWR", utc("2027-01-07T20:00:00Z"), {
      arrivalAirport: "SFO",
    });
    addFlight(db, "N14599", "UA1800", "EWR", utc("2027-01-07T21:00:00Z"), {
      arrivalAirport: "MCO",
    });
    addFlight(db, "N74756", "UA2482", "SFO", utc("2027-01-08T07:05:00Z"), {
      arrivalAirport: "EWR",
    });
  });

  test("before the hourly sweep, the stored December settle answers a firm no (the fault)", async () => {
    const v = await verdict("UA1321");
    expect(v.kind).toBe("scheduled_no");
  });

  test("no consensus counts a Coastliner's pre-service reads of another provider", () => {
    expect(consensus(db, "N74753", NOW)).toBeNull();
    expect(consensus(db, "N74756", NOW)).toBeNull();
    expect(consensus(db, "N74751", NOW)).toBeNull();
  });

  test("its Starlink reads before then still count", () => {
    expect(consensus(db, "N94750", NOW)).toBe("Starlink");
  });

  test("two reads of another provider since service began still settle it", () => {
    expect(consensus(db, "N74755", NOW)).toBe("Viasat");
  });

  test("other subfleets' reads all count", () => {
    expect(consensus(db, "N14599", NOW)).toBe("Viasat");
    expect(consensus(db, "N54399", NOW)).toBe("Viasat");
  });

  test("the sweep drops the settles the December reads made, and no others", () => {
    reconcileConsensus(db, NOW);
    for (const tail of ["N74751", "N74753", "N74756"]) {
      expect(statusOf(db, tail)).toBe("unknown");
      expect(listedWifi(db, tail)).toBeNull();
    }
    expect(statusOf(db, "N74755")).toBe("negative");
    expect(statusOf(db, "N14599")).toBe("negative");
    expect(statusOf(db, "N54399")).toBe("negative");
    expect(listedWifi(db, "N94750")).toBe("Starlink");
  });

  test("the demoted tails are not moved up the re-check queue", () => {
    const row = db
      .query(
        "SELECT next_check_after, discovery_priority FROM united_fleet WHERE tail_number = 'N74753'"
      )
      .get() as { next_check_after: number | null; discovery_priority: number | null };
    expect(row.next_check_after ?? 0).toBeLessThan(NOW);
    expect(row.discovery_priority ?? 0).toBeLessThan(0.9);
  });

  test("a second sweep leaves them unsettled", () => {
    reconcileConsensus(db, NOW + 3600);
    expect(statusOf(db, "N74753")).toBe("unknown");
    expect(statusOf(db, "N74756")).toBe("unknown");
  });

  test("a Coastliner's flight answers with the sheet's listing, not a firm no", async () => {
    const v = await verdict("UA1321");
    expect(v.kind).toBe("scheduled");
    expect(verdictSummary(v).hasStarlink).toBe(true);
  });

  test("a Coastliner found on a flight by lookup answers the same", () => {
    const t = resolveTailVerdict(reader(db), "N74753", NOW, false);
    expect(t.hasStarlink).toBe(true);
    expect(t.confidence).not.toBe("verified");
  });

  test("the look-up of one the sheet's hangar note still holds is no yes, like the count", () => {
    expect(resolveTailVerdict(reader(db), "N74756", NOW, false).hasStarlink).toBeNull();
    expect(tailStarlinkFlag(db, "N74756", "UA")).not.toBe(1);
  });

  test("one still under the sheet's hangar note gets no firm no, and its page says so", async () => {
    const v = await verdict("UA2482");
    expect(v.kind).not.toBe("scheduled_no");
    expect(verdictSummary(v).hasStarlink).not.toBe(false);
    const m = buildTailPage(AIRLINES.UA, reader(db), "N74756", { nowSec: NOW });
    expect(m?.answer).toContain("being fitted with Starlink");
    expect(m?.answer).not.toMatch(/reads Viasat/);
  });

  test("a Coastliner read Viasat twice since service began still answers no", async () => {
    const v = await verdict("UA1700");
    expect(v.kind).toBe("scheduled_no");
    expect(verdictSummary(v).hasStarlink).toBe(false);
  });

  test("a regular A321neo read Viasat still answers no", async () => {
    const v = await verdict("UA1800");
    expect(v.kind).toBe("scheduled_no");
    expect(verdictSummary(v).hasStarlink).toBe(false);
    expect(resolveTailVerdict(reader(db), "N54399", NOW, false).hasStarlink).toBe(false);
  });

  test("its page dates the December checks against the start of service", () => {
    const m = buildTailPage(AIRLINES.UA, reader(db), "N74753", { nowSec: NOW });
    if (!m) throw new Error("no page for N74753");
    const fact = (label: string) => m.evidence.find((f) => f.label === label)?.value ?? "";
    expect(fact("Latest check")).toEndWith(`, before ${SERVICE}`);
    expect(fact("Checks on record")).toMatch(
      new RegExp(`^0 of 2 read Starlink, since .+, all before ${SERVICE.replace(/[()]/g, "\\$&")}$`)
    );
    expect(m.answer).not.toMatch(/still reads Viasat/);
  });

  test("a regular A321neo's page dates nothing", () => {
    const m = buildTailPage(AIRLINES.UA, reader(db), "N14599", { nowSec: NOW });
    const latest = m?.evidence.find((f) => f.label === "Latest check")?.value ?? "";
    expect(latest).not.toContain("Coastliner");
  });

  test("Starlink reads since service began settle it Starlink", () => {
    read(db, "N74756", "2027-01-07T10:00:00Z", "Starlink");
    read(db, "N74756", "2027-01-07T13:00:00Z", "Starlink");
    expect(consensus(db, "N74756", NOW)).toBe("Starlink");
    reconcileConsensus(db, NOW + 7200);
    expect(listedWifi(db, "N74756")).toBe("Starlink");
  });

  test("a second read of another provider since service began settles it no", () => {
    read(db, "N74751", "2027-01-07T12:00:00Z", "Viasat");
    expect(consensus(db, "N74751", NOW)).toBe("Viasat");
    reconcileConsensus(db, NOW + 10800);
    expect(listedWifi(db, "N74751")).toBe("Viasat");
    expect(statusOf(db, "N74751")).toBe("negative");
    reconcileConsensus(db, NOW + 14400);
    expect(statusOf(db, "N74751")).toBe("negative");
  });

  test("its page does not date that settle before the start of service", () => {
    const m = buildTailPage(AIRLINES.UA, reader(db), "N74751", { nowSec: NOW });
    const settled = m?.evidence.find((f) => f.label === "Settled reading")?.value ?? "";
    expect(settled).toStartWith("Viasat Wi-Fi, as of");
    expect(settled).not.toContain("before");
  });

  test("a read from 00:00 UTC on the first day counts", () => {
    addFleet(db, "N74754", "unknown", { aircraftType: "Airbus A321-252NX", verifiedAt: null });
    list(db, "N74754", "21C", null);
    read(db, "N74754", "2026-12-31T23:59:59Z", "Viasat");
    read(db, "N74754", "2027-01-01T00:00:00Z", "Viasat");
    expect(consensus(db, "N74754", NOW)).toBeNull();
    read(db, "N74754", "2027-01-02T12:00:00Z", "Viasat");
    expect(consensus(db, "N74754", NOW)).toBe("Viasat");
  });

  test("the code counts only on the airline that announced it", () => {
    addFleet(db, "N99921", "unknown", {
      airline: "HA",
      aircraftType: "Airbus A321-271N",
      verifiedAt: null,
    });
    list(db, "N99921", "21C", null, "HA");
    read(db, "N99921", "2026-12-13T12:00:00Z", "Viasat", "HA");
    read(db, "N99921", "2026-12-14T12:00:00Z", "Viasat", "HA");
    expect(
      computeWifiConsensus(db, "N99921", {
        sources: OBSERVED_WIFI_SOURCES,
        airline: "HA",
        now: NOW,
      }).verdict
    ).toBe("Viasat");
  });

  test("a Coastliner the sheet drops answers by every read again", () => {
    db.query("DELETE FROM starlink_planes WHERE TailNumber = 'N74753'").run();
    expect(consensus(db, "N74753", NOW)).toBe("Viasat");
  });
});

describe("the rule holds only for the Coastliner's type (7 Jan 2027)", () => {
  let db: Database;

  /** Settled on two December Viasat reads, its row marked 21C on the sheet. */
  function marked(tail: string, roster: string | null, listing: string): void {
    addFleet(db, tail, "negative", {
      aircraftType: roster as string,
      verifiedWifi: "Viasat",
      verifiedAt: utc("2026-12-14T12:00:00Z"),
    });
    list(db, tail, "21C", "Viasat", "UA", listing);
    read(db, tail, "2026-12-13T12:00:00Z", "Viasat");
    read(db, tail, "2026-12-14T12:00:00Z", "Viasat");
  }

  beforeAll(() => {
    setSystemTime(new Date(NOW * 1000));
    setAssignmentFetcher(async () => []);
    db = makeFreshDb();
    // A 737 whose row the sheet marks 21C by mistake.
    marked("N37502", "Boeing 737-924(ER)", "Boeing 737-924(ER)");
    // A 737 the sheet lists on the A321neo tab, marked 21C: the roster's type wins.
    marked("N37503", "Boeing 737-924(ER)", "Airbus A321neo");
    // A Coastliner the roster has no type for: the listing's type decides.
    marked("N74757", null, "Airbus A321neo");
    // A Coastliner as the five are stored.
    marked("N74758", "Airbus A321-252NX", "Airbus A321neo");
    addFlight(db, "N37502", "UA1900", "EWR", utc("2027-01-07T22:00:00Z"), {
      arrivalAirport: "DEN",
    });
  });

  test("a plane of another type marked 21C keeps its December readings", () => {
    expect(consensus(db, "N37502", NOW)).toBe("Viasat");
    expect(consensus(db, "N37503", NOW)).toBe("Viasat");
  });

  test("an A321 marked 21C still loses them, by the listing's type if the roster has none", () => {
    expect(consensus(db, "N74758", NOW)).toBeNull();
    expect(consensus(db, "N74757", NOW)).toBeNull();
  });

  test("the sweep drops only the A321s' settles", () => {
    reconcileConsensus(db, NOW);
    expect(statusOf(db, "N37502")).toBe("negative");
    expect(statusOf(db, "N37503")).toBe("negative");
    expect(listedWifi(db, "N37502")).toBe("Viasat");
    expect(statusOf(db, "N74758")).toBe("unknown");
    expect(statusOf(db, "N74757")).toBe("unknown");
  });

  test("the mis-marked plane's flight still answers no", async () => {
    const v = await resolveFlightVerdict(AIRLINES.UA, reader(db), "UA1900", "2027-01-07", {
      now: NOW,
      lookupTail: null,
    });
    expect(v.kind).toBe("scheduled_no");
    expect(verdictSummary(v).hasStarlink).toBe(false);
  });

  test("its page dates nothing against the Coastliner's service", () => {
    for (const tail of ["N37502", "N37503"]) {
      const m = buildTailPage(AIRLINES.UA, reader(db), tail, { nowSec: NOW });
      const latest = m?.evidence.find((f) => f.label === "Latest check")?.value ?? "";
      expect(latest).toContain("united.com showed Viasat");
      expect(latest).not.toContain("Coastliner");
    }
    const m = buildTailPage(AIRLINES.UA, reader(db), "N74758", { nowSec: NOW });
    expect(m?.evidence.find((f) => f.label === "Latest check")?.value ?? "").toEndWith(
      `, before ${SERVICE}`
    );
  });
});
