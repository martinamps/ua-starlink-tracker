/**
 * Data-layer accuracy fixes, each on a synthetic fixture shaped like the
 * production row that exposed it. Shapes and invariants, not live values.
 */

import { type Database, Database as SqliteDatabase } from "bun:sqlite";
import { describe, expect, setSystemTime, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OBSERVED_WIFI_SOURCES } from "../src/airlines/registry";
import { logFlightAssignments } from "../src/database/assignment-log";
import {
  addDiscoveredStarlinkPlane,
  alaskaOperatorFromTail,
  backfillAlaskaRegionalOperators,
  computeWifiConsensus,
  demoteRetrofittedNegatives,
  equippedCountsByAirline,
  getFirstFlights,
  getFleetPageData,
  getRouteFlightNumbers,
  isScheduledLeg,
  migrate,
  reconcileConsensus,
  recordFirstFlights,
  syncSpreadsheetToFleet,
} from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, elementAttrs, makeSyntheticDb, req } from "./helpers";

const NOW = Math.floor(Date.now() / 1000);

function check(db: Database, tail: string, at: number, provider: string) {
  db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, error, airline)
     VALUES (?, 'united', ?, ?, ?, 1, NULL, 'UA')`
  ).run(tail, at, provider === "Starlink" ? 1 : 0, provider);
}

const statusOf = (db: Database, tail: string) =>
  (
    db.query("SELECT starlink_status AS s FROM united_fleet WHERE tail_number = ?").get(tail) as {
      s: string;
    }
  ).s;

describe("a negative settle yields to a retrofit", () => {
  test("two newest clean checks on Starlink demote negative to unknown", () => {
    const db = makeSyntheticDb();
    addFleet(db, "N37532", "negative", { aircraftType: "Boeing 737-824" });
    for (const [d, p] of [
      [40, "Viasat"],
      [20, "Viasat"],
      [3, "Starlink"],
      [1, "Starlink"],
    ] as const) {
      check(db, "N37532", NOW - d * 86400, p);
    }
    // Retrofit not yet proven: newest check Starlink, the one before Viasat.
    addFleet(db, "N37440", "negative", { aircraftType: "Boeing 737-824" });
    check(db, "N37440", NOW - 5 * 86400, "Viasat");
    check(db, "N37440", NOW - 86400, "Starlink");

    expect(demoteRetrofittedNegatives(db, NOW)).toBe(1);
    expect(statusOf(db, "N37532")).toBe("unknown");
    expect(statusOf(db, "N37440")).toBe("negative");
    expect(demoteRetrofittedNegatives(db, NOW)).toBe(0);
    db.close();
  });

  test("checks outside the trailing window or on another airline don't demote", () => {
    const db = makeSyntheticDb();
    addFleet(db, "N1OLD", "negative");
    check(db, "N1OLD", NOW - 45 * 86400, "Starlink");
    check(db, "N1OLD", NOW - 40 * 86400, "Starlink");
    addFleet(db, "N2MIX", "negative");
    check(db, "N2MIX", NOW - 3 * 86400, "Starlink");
    db.query(
      `INSERT INTO starlink_verification_log
         (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, error, airline)
       VALUES ('N2MIX', 'united', ?, 1, 'Starlink', 1, NULL, 'AS')`
    ).run(NOW - 86400);
    expect(demoteRetrofittedNegatives(db, NOW)).toBe(0);
    db.close();
  });

  test("an errored newest check is skipped; unconfirmed tails and non-observing sources never count", () => {
    const db = makeSyntheticDb();
    const log = (
      tail: string,
      at: number,
      opts: { starlink?: boolean; error?: string; confirmed?: 0 | 1; source?: string } = {}
    ) =>
      db
        .query(
          `INSERT INTO starlink_verification_log
             (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, error, airline)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'UA')`
        )
        .run(
          tail,
          opts.source ?? "united",
          at,
          opts.error ? null : opts.starlink === false ? 0 : 1,
          opts.error ? null : opts.starlink === false ? "Viasat" : "Starlink",
          opts.confirmed ?? 1,
          opts.error ?? null
        );
    addFleet(db, "N1ERR", "negative");
    log("N1ERR", NOW - 3 * 86400);
    log("N1ERR", NOW - 2 * 86400);
    log("N1ERR", NOW - 86400, { error: "timeout" });
    addFleet(db, "N2UNC", "negative");
    log("N2UNC", NOW - 3 * 86400);
    log("N2UNC", NOW - 86400, { confirmed: 0 });
    addFleet(db, "N3SRC", "negative");
    log("N3SRC", NOW - 3 * 86400);
    log("N3SRC", NOW - 86400, { source: "spreadsheet" });
    expect(OBSERVED_WIFI_SOURCES).not.toContain("spreadsheet");

    expect(demoteRetrofittedNegatives(db, NOW)).toBe(1);
    expect(statusOf(db, "N1ERR")).toBe("unknown");
    expect(statusOf(db, "N2UNC")).toBe("negative");
    expect(statusOf(db, "N3SRC")).toBe("negative");
    db.close();
  });

  test("a demotion queues a prompt re-check and clears the contradicting listing", () => {
    const db = makeSyntheticDb();
    addPlane(db, "N37532", "Viasat", { aircraft: "Boeing 737-824" });
    addFleet(db, "N37532", "negative", { aircraftType: "Boeing 737-824", verifiedWifi: "Viasat" });
    db.query(
      "UPDATE united_fleet SET next_check_after = ?, discovery_priority = 0.1 WHERE tail_number = 'N37532'"
    ).run(NOW + 30 * 86400);
    for (const d of [3, 1]) check(db, "N37532", NOW - d * 86400, "Starlink");
    expect(demoteRetrofittedNegatives(db, NOW)).toBe(1);
    expect(
      db
        .query(
          `SELECT f.starlink_status, f.verified_wifi AS fleet_wifi, f.next_check_after,
                  f.discovery_priority, sp.verified_wifi AS listing_wifi
           FROM united_fleet f JOIN starlink_planes sp ON sp.TailNumber = f.tail_number
           WHERE f.tail_number = 'N37532'`
        )
        .get()
    ).toEqual({
      starlink_status: "unknown",
      fleet_wifi: null,
      next_check_after: NOW,
      discovery_priority: 0.9,
      listing_wifi: null,
    });
    db.close();
  });

  test("the hourly sync → reconcile cycle reaches a fixed point", () => {
    const db = makeSyntheticDb();
    // The listing still says Viasat and the 30-day window leans Viasat, so
    // consensus alone would keep re-settling it; the newest two say Starlink.
    addPlane(db, "N37532", "Viasat", { aircraft: "Boeing 737-824" });
    addFleet(db, "N37532", "negative", { aircraftType: "Boeing 737-824", verifiedWifi: "Viasat" });
    for (const d of [25, 22, 18, 12, 8]) check(db, "N37532", NOW - d * 86400, "Viasat");
    for (const d of [3, 1]) check(db, "N37532", NOW - d * 86400, "Starlink");

    const state = () =>
      db
        .query(
          `SELECT f.starlink_status, f.next_check_after, sp.verified_wifi FROM united_fleet f
           JOIN starlink_planes sp ON sp.TailNumber = f.tail_number AND sp.airline = f.airline
           WHERE f.tail_number = 'N37532'`
        )
        .get();
    const cycle = (at: number) => {
      syncSpreadsheetToFleet(db, "UA");
      return reconcileConsensus(db, at);
    };

    expect(cycle(NOW)).toBeGreaterThan(0);
    const settled = state();
    expect(settled).toMatchObject({ starlink_status: "unknown", verified_wifi: null });
    for (const hour of [1, 2, 3]) {
      expect(cycle(NOW + hour * 3600)).toBe(0);
      expect(state()).toEqual(settled);
    }
    db.close();
  });
});

describe("the batched consensus sweep agrees with the per-tail settle", () => {
  test("streak, flap, ambiguous, settled, legacy-only and cross-airline fixtures", () => {
    const db = makeSyntheticDb();
    const log = (
      tail: string,
      daysAgo: number,
      provider: string,
      opts: { confirmed?: 1 | null; airline?: string } = {}
    ) =>
      db
        .query(
          `INSERT INTO starlink_verification_log
             (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, error, airline)
           VALUES (?, 'united', ?, ?, ?, ?, NULL, ?)`
        )
        .run(
          tail,
          NOW - daysAgo * 86400,
          provider === "Starlink" ? 1 : 0,
          provider,
          opts.confirmed === undefined ? 1 : opts.confirmed,
          opts.airline ?? "UA"
        );
    const fixtures: Record<string, Array<[number, string]>> = {
      N1STRK: [
        [20, "Viasat"],
        [15, "Viasat"],
        [10, "Viasat"],
        [5, "Starlink"],
        [3, "Starlink"],
        [1, "Starlink"],
      ],
      N2FLAP: [
        [60, "Starlink"],
        [9, "Starlink"],
        [6, "None"],
        [4, "Starlink"],
        [2, "None"],
      ],
      N3AMBG: [
        [8, "Starlink"],
        [6, "Viasat"],
        [4, "Starlink"],
        [2, "Viasat"],
      ],
      N4NEG: [
        [9, "Viasat"],
        [6, "Viasat"],
        [3, "Viasat"],
      ],
      N7ENDD: [
        [105, "Starlink"],
        [104, "Starlink"],
        ...Array.from({ length: 12 }, (_, i): [number, string] => [40 - i * 3, "None"]),
      ],
    };
    for (const [tail, obs] of Object.entries(fixtures)) {
      addPlane(db, tail, "Initial");
      for (const [d, p] of obs) log(tail, d, p);
    }
    addPlane(db, "N5LEGC", "Initial");
    for (const d of [6, 4, 2]) log("N5LEGC", d, "Viasat", { confirmed: null });
    addPlane(db, "N6XAIR", "Initial");
    for (const d of [6, 4]) log("N6XAIR", d, "Starlink");
    for (const d of [3, 2, 1]) log("N6XAIR", d, "Viasat", { airline: "AS" });

    const tails = [...Object.keys(fixtures), "N5LEGC", "N6XAIR"];
    const expected = new Map(
      tails.map((t) => [
        t,
        computeWifiConsensus(db, t, { sources: OBSERVED_WIFI_SOURCES, airline: "UA" }).verdict,
      ])
    );
    expect([...expected.values()].some((v) => v === null)).toBe(true);
    expect([...expected.values()].some((v) => v === "Starlink")).toBe(true);
    reconcileConsensus(db, NOW);
    for (const t of tails) {
      const row = db
        .query("SELECT verified_wifi AS v FROM starlink_planes WHERE TailNumber = ?")
        .get(t) as { v: string | null };
      expect(row.v, t).toBe(expected.get(t) ?? "Initial");
    }
    db.close();
  });
});

describe("a regional flap that has ended", () => {
  test("the sweep settles the listed tail on no Wi-Fi and it leaves the count; Starlink brings it back", () => {
    const db = makeSyntheticDb();
    const counted = () =>
      equippedCountsByAirline(db).find((r) => r.airline === "UA")?.equipped ?? 0;
    const listing = () =>
      db
        .query(
          `SELECT f.starlink_status, sp.verified_wifi FROM united_fleet f
           JOIN starlink_planes sp ON sp.TailNumber = f.tail_number AND sp.airline = f.airline
           WHERE f.tail_number = 'N641SY'`
        )
        .get();
    addPlane(db, "N641SY", null, { aircraft: "Embraer E175" });
    addFleet(db, "N641SY", "unknown", { aircraftType: "Embraer E175" });
    for (const d of [105, 104]) check(db, "N641SY", NOW - d * 86400, "Starlink");
    for (let d = 100; d >= 1; d -= 3) check(db, "N641SY", NOW - d * 86400, "None");
    const before = counted();

    expect(reconcileConsensus(db, NOW)).toBe(1);
    expect(listing()).toEqual({ starlink_status: "negative", verified_wifi: "None" });
    expect(counted()).toBe(before - 1);
    expect(reconcileConsensus(db, NOW + 3600)).toBe(0);

    for (const h of [2, 1]) check(db, "N641SY", NOW + 3600 * h, "Starlink");
    expect(reconcileConsensus(db, NOW + 3 * 3600)).toBeGreaterThan(0);
    expect(listing()).toMatchObject({ verified_wifi: "Starlink" });
    expect(statusOf(db, "N641SY")).not.toBe("negative");
    expect(counted()).toBe(before);
    db.close();
  });

  test("on an established history it writes nothing: a listing settled off Starlink stays out, an unsettled one stays listed", () => {
    const db = makeSyntheticDb();
    const counted = () =>
      equippedCountsByAirline(db).find((r) => r.airline === "UA")?.equipped ?? 0;
    const wifiOf = (tail: string) =>
      (
        db
          .query("SELECT verified_wifi AS w FROM starlink_planes WHERE TailNumber = ?")
          .get(tail) as {
          w: string | null;
        }
      ).w;
    addPlane(db, "N7OFF", "None", { aircraft: "Embraer E175" });
    addFleet(db, "N7OFF", "negative", {
      aircraftType: "Embraer E175",
      verifiedWifi: "None",
      verifiedAt: NOW - 200 * 86400,
    });
    addPlane(db, "N7HLD", null, { aircraft: "Embraer E175" });
    addFleet(db, "N7HLD", "unknown", { aircraftType: "Embraer E175" });
    for (const tail of ["N7OFF", "N7HLD"]) {
      for (const d of [130, 127, 124]) check(db, tail, NOW - d * 86400, "Starlink");
      for (let d = 100; d >= 1; d -= 3) check(db, tail, NOW - d * 86400, "None");
    }
    const before = counted();

    expect(reconcileConsensus(db, NOW)).toBe(0);
    expect(counted()).toBe(before);
    expect(wifiOf("N7OFF")).toBe("None");
    expect(statusOf(db, "N7OFF")).toBe("negative");
    expect(wifiOf("N7HLD")).toBeNull();
    db.close();
  });
});

describe("a run of another provider after Starlink", () => {
  test("does not settle a Starlink tail negative; the percentage still decides", () => {
    const db = makeSyntheticDb();
    const log = (tail: string, daysAgo: number, provider: string) =>
      db
        .query(
          `INSERT INTO starlink_verification_log
             (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, error, airline)
           VALUES (?, 'united', ?, ?, ?, 1, NULL, 'UA')`
        )
        .run(tail, NOW - daysAgo * 86400, provider === "Starlink" ? 1 : 0, provider);
    const verdict = (tail: string) =>
      computeWifiConsensus(db, tail, { sources: OBSERVED_WIFI_SOURCES, airline: "UA" }).verdict;

    // Established history: the ambiguous window is held on Starlink.
    for (const d of [20, 15, 10, 8]) log("N1LAG", d, "Starlink");
    for (const d of [5, 3, 1]) log("N1LAG", d, "Viasat");
    expect(verdict("N1LAG")).toBe("Starlink");

    for (const d of [10, 8]) log("N2LAG", d, "Starlink");
    for (const d of [7, 6, 5, 3, 2, 1]) log("N2LAG", d, "Viasat");
    expect(verdict("N2LAG")).toBe("Viasat");

    for (const d of [5, 3, 1]) log("N3OLD", d, "Viasat");
    expect(verdict("N3OLD")).toBe("Viasat");
    db.close();
  });
});

describe("an established Starlink tail is not settled negative by a noisy feed", () => {
  const consensus = (db: Database, tail: string) =>
    computeWifiConsensus(db, tail, { sources: OBSERVED_WIFI_SOURCES, airline: "UA" });
  const listing = (db: Database, tail: string) =>
    db
      .query(
        `SELECT f.starlink_status, sp.verified_wifi FROM united_fleet f
         JOIN starlink_planes sp ON sp.TailNumber = f.tail_number AND sp.airline = f.airline
         WHERE f.tail_number = ?`
      )
      .get(tail);

  test("a retrofit followed by a burst of Viasat stays Starlink, and the sweep restores it", () => {
    const db = makeSyntheticDb();
    addPlane(db, "N34460", "Viasat");
    addFleet(db, "N34460", "negative", { verifiedWifi: "Viasat" });
    for (const d of [80, 70, 60]) check(db, "N34460", NOW - d * 86400, "Viasat");
    for (const d of [28, 24, 20, 16]) check(db, "N34460", NOW - d * 86400, "Starlink");
    for (let d = 10; d >= 1; d--) check(db, "N34460", NOW - d * 86400 + 3600, "Viasat");

    expect(consensus(db, "N34460")).toMatchObject({ verdict: "Starlink", rule: "disputed_hold" });
    expect(reconcileConsensus(db, NOW)).toBe(1);
    expect(listing(db, "N34460")).toEqual({
      starlink_status: "confirmed",
      verified_wifi: "Starlink",
    });
    expect(reconcileConsensus(db, NOW + 3600)).toBe(0);
    db.close();
  });

  test("a flapping tail stays Starlink", () => {
    const db = makeSyntheticDb();
    addPlane(db, "N35260", null);
    addFleet(db, "N35260", "negative");
    const reads: Array<[number, string]> = [
      [25, "Starlink"],
      [20, "Starlink"],
      [15, "Starlink"],
      [10, "Thales"],
      [9, "Thales"],
      [8, "Thales"],
      [7, "Thales"],
      [5, "Starlink"],
      [3, "Thales"],
      [2, "Thales"],
    ];
    for (const [d, p] of reads) check(db, "N35260", NOW - d * 86400, p);

    expect(consensus(db, "N35260")).toMatchObject({ verdict: "Starlink", rule: "disputed_hold" });
    reconcileConsensus(db, NOW);
    expect(listing(db, "N35260")).toEqual({
      starlink_status: "confirmed",
      verified_wifi: "Starlink",
    });
    db.close();
  });

  test("Starlink only before the window and sustained other reads since, unlisted, settles negative", () => {
    const db = makeSyntheticDb();
    for (const d of [60, 55, 50]) check(db, "N15710", NOW - d * 86400, "Starlink");
    for (let d = 24; d >= 2; d -= 2) check(db, "N15710", NOW - d * 86400, "Viasat");
    expect(consensus(db, "N15710")).toMatchObject({ verdict: "Viasat", rule: "sustained_other" });

    // The same evidence on a tail the community sheet still lists is held.
    addPlane(db, "N15710", null);
    expect(consensus(db, "N15710")).toMatchObject({ verdict: "Starlink", rule: "disputed_hold" });
    db.close();
  });

  test("too few other reads since the last Starlink one is not sustained", () => {
    const db = makeSyntheticDb();
    for (const d of [60, 55, 50]) check(db, "N34131", NOW - d * 86400, "Starlink");
    for (const d of [20, 15, 10, 5]) check(db, "N34131", NOW - d * 86400, "Panasonic");
    expect(consensus(db, "N34131")).toMatchObject({ verdict: "Starlink", rule: "disputed_hold" });
    db.close();
  });

  /** Settle the tail as it stands `days` from now: its own verdict and the hourly sweep's. */
  const settledIn = (db: Database, tail: string, days: number) => {
    const now = NOW + days * 86400;
    setSystemTime(new Date(now * 1000));
    try {
      reconcileConsensus(db, now);
      return { days, ...consensus(db, tail), status: statusOf(db, tail) };
    } finally {
      setSystemTime();
    }
  };

  test("days without a check don't make a disputed run a sustained one", () => {
    const db = makeSyntheticDb();
    addFleet(db, "N15711", "confirmed", { verifiedWifi: "Starlink" });
    for (const d of [30, 27, 25]) check(db, "N15711", NOW - d * 86400, "Starlink");
    for (let d = 20; d >= 1; d--) check(db, "N15711", NOW - d * 86400, "Viasat");
    const held = { verdict: "Starlink", rule: "disputed_hold", status: "confirmed" };
    for (const days of [0, 6, 15, 28]) {
      expect(settledIn(db, "N15711", days)).toMatchObject({ days, ...held });
    }
    // Past the window nothing is left to settle by, and the roster keeps its word.
    expect(settledIn(db, "N15711", 60)).toMatchObject({ verdict: null, status: "confirmed" });

    // A check a month after the last Starlink read is what ends the hold.
    check(db, "N15711", NOW + 6 * 86400, "Viasat");
    expect(settledIn(db, "N15711", 6)).toMatchObject({
      verdict: "Viasat",
      rule: "sustained_other",
    });
    db.close();
  });

  test("a Starlink read that ages out of the window doesn't leave a verdict of another provider", () => {
    const db = makeSyntheticDb();
    addPlane(db, "N15712", null);
    addFleet(db, "N15712", "unknown");
    check(db, "N15712", NOW - 28 * 86400, "Starlink");
    check(db, "N15712", NOW - 27 * 86400, "Starlink");
    for (const d of [10, 9, 8, 7]) check(db, "N15712", NOW - d * 86400, "Viasat");
    for (const days of [0, 4, 12, 40]) {
      expect(settledIn(db, "N15712", days)).toMatchObject({
        days,
        verdict: null,
        status: "unknown",
      });
    }
    // Read again once the two are a month old, it settles on what that check saw.
    check(db, "N15712", NOW + 5 * 86400, "Viasat");
    expect(settledIn(db, "N15712", 5)).toMatchObject({ verdict: "Viasat", status: "negative" });
    db.close();
  });

  test("one that was outvoted while it counted leaves the verdict as it was", () => {
    const db = makeSyntheticDb();
    addFleet(db, "N15713", "negative", { verifiedWifi: "Viasat" });
    check(db, "N15713", NOW - 28 * 86400, "Starlink");
    for (let d = 20; d >= 1; d--) check(db, "N15713", NOW - d * 86400, "Viasat");
    for (const days of [0, 4, 12]) {
      expect(settledIn(db, "N15713", days)).toMatchObject({
        days,
        verdict: "Viasat",
        status: "negative",
      });
    }
    db.close();
  });

  test("a thin Starlink history (one swap-misattributed flight) does not hold", () => {
    const db = makeSyntheticDb();
    check(db, "N1THIN", NOW - 20 * 86400, "Starlink");
    check(db, "N1THIN", NOW - 19 * 86400, "Starlink");
    for (const d of [9, 7, 5, 3, 1]) check(db, "N1THIN", NOW - d * 86400, "Viasat");
    expect(consensus(db, "N1THIN")).toMatchObject({ verdict: "Viasat", rule: "majority_other" });
    db.close();
  });

  test("history is airline-scoped and errored rows never count", () => {
    const db = makeSyntheticDb();
    for (const d of [28, 24, 20]) {
      db.query(
        `INSERT INTO starlink_verification_log
           (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, error, airline)
         VALUES ('N2SCOP', 'united', ?, 1, 'Starlink', 1, NULL, 'AS')`
      ).run(NOW - d * 86400);
      db.query(
        `INSERT INTO starlink_verification_log
           (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, error, airline)
         VALUES ('N2SCOP', 'united', ?, 1, 'Starlink', 1, 'timeout', 'UA')`
      ).run(NOW - d * 86400);
    }
    for (const d of [9, 6, 3, 1]) check(db, "N2SCOP", NOW - d * 86400, "Viasat");
    expect(consensus(db, "N2SCOP").verdict).toBe("Viasat");
    db.close();
  });
});

describe("/fleet operating carriers", () => {
  test("express tails naming no regional count under one row; totals add up", () => {
    const db = makeSyntheticDb();
    const express = (tail: string, op: string | null, status: string) => {
      addFleet(db, tail, status, { aircraftType: "Bombardier CRJ-200" });
      db.query(
        "UPDATE united_fleet SET fleet = 'express', operated_by = ? WHERE tail_number = ?"
      ).run(op, tail);
    };
    express("N1SK", "SkyWest dba UAX", "confirmed");
    express("N2SK", "Skywest dba UAX", "unknown");
    express("N3UA", "United Airlines", "unknown");
    express("N4UA", null, "unknown");
    const { carriers } = getFleetPageData(db, "UA");
    expect(carriers.map((c) => c.name)).toEqual(["SkyWest", "Unattributed"]);
    expect(carriers.at(-1)).toMatchObject({ total: 2, unattributed: true });
    expect(carriers.reduce((s, c) => s + c.total, 0)).toBe(4);
    db.close();
  });
});

describe("first observed Starlink flight", () => {
  const recentDay = new Date((NOW - 3 * 86400) * 1000).toISOString().slice(0, 10);
  const installed = Math.floor(Date.parse(`${recentDay}T00:00:00Z`) / 1000);

  function seed(db: Database, tail: string, gid: string, leg: [string, string, string]) {
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
       VALUES ('B737','Starlink',?,'UA-mainline',?,?,'United','mainline','Starlink','UA')`
    ).run(gid, recentDay, tail);
    addFlight(db, tail, leg[0], leg[1], installed + 10000, { arrivalAirport: leg[2] });
  }
  const modStation = (db: Database, station: string) =>
    db
      .query(
        `INSERT INTO fleet_progress_tails (airline, segment, type_code, tail, state, mod_location, fetched_at)
         VALUES ('UA', 'mainline', '737', ?, 'in_mod', ?, 1)`
      )
      .run(`N${station}`, station);
  const routeSeen = (db: Database, fn: string, o: string, d: string, spanDays: number) =>
    db
      .query(
        `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
         VALUES (?, ?, ?, 3600, ?, ?, 3)`
      )
      .run(fn, o, d, NOW - 40 * 86400, NOW - 40 * 86400 + spanDays * 86400);

  test("a ferry off the mod station and a charter are not first flights; forum dates never are", () => {
    const db = makeSyntheticDb();
    db.query(
      "INSERT INTO bts_monthly_routes (month, origin, dest, performed) VALUES ('2026-08', 'ORD', 'GRB', 90)"
    ).run();
    modStation(db, "MLB");
    routeSeen(db, "UA6088", "BOI", "GNV", 0.4);
    seed(db, "N64572", "948315825", ["UAL3878", "MLB", "ORD"]);
    seed(db, "N640SY", "1106195214", ["OO6088", "BOI", "GNV"]);
    seed(db, "N587GJ", "6", ["GJS4574", "ORD", "GRB"]);
    // International legs sit outside the domestic census and still count.
    seed(db, "N17326", "6", ["UAL873", "GUM", "NRT"]);
    seed(db, "N846AK", "flyertalk_as", ["UAL1703", "ORD", "GRB"]);

    const recorded = recordFirstFlights(db, NOW).map((f) => f.tail_number);
    expect(recorded.sort()).toEqual(["N17326", "N587GJ"]);
    db.close();
  });

  test("rows recorded before the rules are held to them on read", () => {
    const db = makeSyntheticDb();
    db.query(
      "INSERT INTO bts_monthly_routes (month, origin, dest, performed) VALUES ('2026-08', 'ORD', 'GRB', 90)"
    ).run();
    modStation(db, "MLB");
    addPlane(db, "N64572", "Starlink");
    addPlane(db, "N587GJ", "Starlink");
    const ins = db.query(
      `INSERT INTO first_flights (tail_number, airline, flight_number, origin, destination, departed_at, recorded_at)
       VALUES (?, 'UA', ?, ?, ?, ?, ?)`
    );
    ins.run("N64572", "UAL3878", "MLB", "ORD", NOW - 86400, NOW);
    ins.run("N587GJ", "GJS4574", "ORD", "GRB", NOW - 86400, NOW);
    expect(getFirstFlights(db, ["N64572", "N587GJ"], "UA").map((f) => f.tail_number)).toEqual([
      "N587GJ",
    ]);
    db.close();
  });

  test("a pair missing from the census is scheduled unless something says otherwise", () => {
    const db = makeSyntheticDb();
    db.query(
      "INSERT INTO bts_monthly_routes (month, origin, dest, performed) VALUES ('2026-06', 'ORD', 'GRB', 90)"
    ).run();
    modStation(db, "MLB");
    routeSeen(db, "UA4730", "BFL", "LAX", 40);
    routeSeen(db, "UA3781", "LGB", "SMF", 2);
    routeSeen(db, "UA3870", "MLB", "ORD", 1);
    routeSeen(db, "UA3870", "IAB", "ORD", 60);
    routeSeen(db, "UA6088", "BOI", "GNV", 0.4);
    expect(isScheduledLeg(db, "UA", "BFL", "LAX")).toBe(true);
    expect(isScheduledLeg(db, "UA", "LGB", "SMF")).toBe(true);
    expect(isScheduledLeg(db, "UA", "SBP", "SFO")).toBe(true);
    expect(isScheduledLeg(db, "UA", "MLB", "ORD")).toBe(false);
    expect(isScheduledLeg(db, "UA", "IAB", "ORD")).toBe(false);
    expect(isScheduledLeg(db, "UA", "BOI", "GNV")).toBe(false);
    expect(isScheduledLeg(db, "UA", "ORD", "GRB")).toBe(true);
    db.close();
  });
});

describe("route flight numbers need corroboration", () => {
  test("a once-seen or mis-attributed history row is not a flight on the route", () => {
    const db = makeSyntheticDb();
    const route = db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, 'EWR', 'CDG', ?, ?, ?, ?)`
    );
    route.run("UA57", 26400, NOW - 90 * 86400, NOW - 86400, 40);
    route.run("UA8123", 26400, NOW - 9 * 86400, NOW - 9 * 86400, 1);
    route.run("UA3893", 27600, NOW - 60 * 86400, NOW - 86400, 6);
    addPlane(db, "N1", "Starlink");
    // Scheduled right now: the live window vouches for it even though it is new.
    addFlight(db, "N1", "UA9001", "EWR", NOW + 3600, { arrivalAirport: "CDG" });
    const fns = getRouteFlightNumbers(db, "EWR", "CDG", "UA").flightNumbers.map(
      (f) => f.flight_number
    );
    expect(fns).toContain("UA57");
    expect(fns).toContain("UA9001");
    expect(fns).not.toContain("UA8123");
    expect(fns).not.toContain("UA3893");
    db.close();
  });

  test("a mainline long-haul number seen once stands; a regional one does not", () => {
    const db = makeSyntheticDb();
    const route = db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, ?, ?, ?, 1)`
    );
    route.run("UA1", "SFO", "SIN", 59100, NOW - 50 * 86400, NOW - 50 * 86400);
    route.run("UA5201", "SFO", "SIN", 59100, NOW - 50 * 86400, NOW - 50 * 86400);
    route.run("UA2", "SFO", "SIN", 60, NOW - 50 * 86400, NOW - 50 * 86400);
    const fns = getRouteFlightNumbers(db, "SFO", "SIN", "UA").flightNumbers;
    expect(fns).toEqual([{ flight_number: "UA1", times: 1, scheduled: 0 }]);
    db.close();
  });

  test("spellings merge before the sighting rule", () => {
    const db = makeSyntheticDb();
    const route = db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, 'HNL', 'OGG', 2400, ?, ?, 1)`
    );
    route.run("HA0011", NOW - 9 * 86400, NOW - 9 * 86400);
    route.run("HA11", NOW - 2 * 86400, NOW - 2 * 86400);
    route.run("HA9101", NOW - 2 * 86400, NOW - 2 * 86400);
    const fns = getRouteFlightNumbers(db, "HNL", "OGG", "HA").flightNumbers;
    expect(fns).toEqual([{ flight_number: "HA11", times: 2, scheduled: 0 }]);
    db.close();
  });

  test("an Alaska number on Hawaiian metal is in Alaska's schedule for the pair", () => {
    const db = makeSyntheticDb();
    addPlane(db, "N373HA", "Starlink", { airline: "HA" });
    addFlight(db, "N373HA", "AS832", "HND", NOW + 3600, { arrivalAirport: "HNL", airline: "HA" });
    addFlight(db, "N373HA", "HA821", "HND", NOW + 7200, { arrivalAirport: "HNL", airline: "HA" });
    const fns = getRouteFlightNumbers(db, "HND", "HNL", "AS").flightNumbers;
    expect(fns).toEqual([{ flight_number: "AS832", times: 1, scheduled: 1 }]);
    db.close();
  });

  test("a SkyWest-for-Alaska row lists under the Alaska number it is sold as", () => {
    const db = makeSyntheticDb();
    addPlane(db, "N195SY", "Starlink", { airline: "AS" });
    addFlight(db, "N195SY", "OO3015", "ACV", NOW + 3600, { arrivalAirport: "SEA", airline: "AS" });
    addFlight(db, "N195SY", "SKW3015", "ACV", NOW + 90000, {
      arrivalAirport: "SEA",
      airline: "AS",
    });
    const fns = getRouteFlightNumbers(db, "ACV", "SEA", "AS").flightNumbers;
    expect(fns).toEqual([{ flight_number: "AS3015", times: 2, scheduled: 1 }]);
    db.close();
  });
});

describe("homepage list", () => {
  test("past the cap, the tabs count the whole list and the note says how many rows show", async () => {
    const sdb = makeSyntheticDb();
    for (let i = 0; i < 130; i++) addPlane(sdb, `N${String(i).padStart(3, "0")}CP`, "Starlink");
    const equipped = createReaderFactory(sdb)("UA").getStarlinkPlanes().length;
    expect(equipped).toBe(130);
    const html = (
      await (await createApp(sdb).dispatch(req("/", "unitedstarlinktracker.com"))).text()
    ).replace(/<!-- -->/g, "");
    sdb.close();
    const rows = (html.match(/class="js-aircraft-row /g) ?? []).length;
    expect(rows).toBeLessThan(equipped);
    const all = elementAttrs(html, "filter-all");
    expect(all["data-filter"]).toBe("all");
    expect(Number(all["data-count"])).toBe(rows);
    expect(html).toContain(`The ${rows} most recently flown of ${equipped}`);
    // A tab counts every aircraft of its kind, not the rendered rows: past the
    // cap a row count read as the airline's own ("EXPRESS (0)").
    expect(html).toMatch(new RegExp(`>ALL<span[^>]*> \\(${equipped}\\)</span></button>`));
    expect(elementAttrs(html, "search-count")["data-default"]).toBe(`${rows} of ${equipped}`);
    // The link sits in a paragraph, where the stylesheet underlines it at rest.
    expect(html).toMatch(
      /<p id="list-cap"[^>]*>[^<]*<a href="\/fleet" class="text-accent">See all\u00a0→<\/a><\/p>/
    );
  });
});

describe("Alaska regional operator by registration block", () => {
  const plane = (db: Database, tail: string, op: string) =>
    db
      .query(
        `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
         VALUES ('Embraer E175LR', 'Starlink', NULL, ?, ?, 'horizon', NULL, 'AS')`
      )
      .run(tail, op);
  const operators = (db: Database) =>
    db.query("SELECT TailNumber AS t, OperatedBy AS o FROM starlink_planes ORDER BY t").all() as {
      t: string;
      o: string;
    }[];

  test("N…SY reads SkyWest, N…QX Horizon, any other tail claims no operator", () => {
    expect(alaskaOperatorFromTail("N171SY")).toBe("SkyWest Airlines");
    expect(alaskaOperatorFromTail("N670QX")).toBe("Horizon Air");
    expect(alaskaOperatorFromTail("N839AK")).toBeNull();
  });

  test("backfill relabels mislabelled regional tails only; rerun is a no-op", () => {
    const db = makeSyntheticDb();
    plane(db, "N171SY", "Horizon Air");
    plane(db, "N670QX", "Alaska Airlines");
    plane(db, "N650QX", "Horizon Air");
    plane(db, "N839AK", "Alaska Airlines");
    expect(backfillAlaskaRegionalOperators(db)).toBeGreaterThan(0);
    expect(backfillAlaskaRegionalOperators(db)).toBe(0);
    for (const { t, o } of operators(db)) {
      expect(o).toBe(alaskaOperatorFromTail(t) ?? "Alaska Airlines");
    }
    db.close();
  });

  test("a type-rule listing takes the tail's operator, not the airline's name", () => {
    const db = makeSyntheticDb();
    for (const tail of ["N673QX", "N199SY", "N850AK"]) {
      addDiscoveredStarlinkPlane(
        db,
        tail,
        "Embraer E175LR",
        "Starlink",
        "Alaska Airlines",
        "horizon",
        {
          airline: "AS",
          evidence: "type_rule",
        }
      );
    }
    for (const { t, o } of operators(db)) {
      expect(o).toBe(alaskaOperatorFromTail(t) ?? "Alaska Airlines");
    }
    db.close();
  });
});

describe("migrate", () => {
  const meta = (db: Database, key: string) =>
    (db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null)
      ?.value ?? null;

  test("analyzes once per index set and runs one-off backfills once", () => {
    const db = makeSyntheticDb();
    migrate(db);
    const analyzed = meta(db, "schema:analyzed_indexes");
    expect(analyzed).toContain("idx_upf_route");
    expect(meta(db, "schema:backfill_alaska_regional_operators")).not.toBeNull();
    expect(meta(db, "schema:namespace_meta_keys")).not.toBeNull();

    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, airline)
       VALUES ('Embraer E175LR', 'Starlink', NULL, 'N199SY', 'Horizon Air', 'horizon', 'AS')`
    ).run();
    db.query("INSERT INTO meta (key, value) VALUES ('lastUpdated', 'x')").run();
    migrate(db);
    expect(meta(db, "schema:analyzed_indexes")).toBe(analyzed);
    expect(meta(db, "lastUpdated")).toBe("x");
    const op = db.query("SELECT OperatedBy AS o FROM starlink_planes WHERE TailNumber = 'N199SY'");
    expect(op.get()).toEqual({ o: "Horizon Air" });

    db.exec("CREATE INDEX idx_test_only ON meta(value)");
    migrate(db);
    expect(meta(db, "schema:analyzed_indexes")).toContain("idx_test_only");
    db.close();
  });

  test("the committed old-schema example migrates, twice, to the current index set", () => {
    const dir = mkdtempSync(join(tmpdir(), "migrate-example-"));
    const path = join(dir, "plane-data.sqlite");
    copyFileSync(join(import.meta.dir, "..", "plane-data.sqlite.example"), path);
    const db = new SqliteDatabase(path);
    try {
      const indexes = () =>
        new Set(
          (
            db
              .query(
                "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'"
              )
              .values() as [string][]
          ).map(([n]) => n)
        );
      expect(indexes().has("idx_fleet_tail")).toBe(true);
      expect(() => migrate(db)).not.toThrow();
      const once = indexes();
      expect(() => migrate(db)).not.toThrow();
      expect(indexes()).toEqual(once);
      for (const kept of ["idx_upf_route", "idx_vlog_flight", "idx_upf_tail"]) {
        expect(once.has(kept), kept).toBe(true);
      }
      for (const dropped of [
        "idx_fleet_tail",
        "idx_qs_flight",
        "idx_dl_airport",
        "idx_fleet_discovery",
      ]) {
        expect(once.has(dropped), dropped).toBe(false);
      }
      const stats = db.query("SELECT COUNT(*) AS n FROM sqlite_stat1").get() as { n: number };
      expect(stats.n).toBeGreaterThan(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("new Alaska SkyWest listings carry the SkyWest label", () => {
    const db = makeSyntheticDb();
    addDiscoveredStarlinkPlane(
      db,
      "N198SY",
      "Embraer E175LR",
      "Starlink",
      "Horizon Air",
      "horizon",
      {
        airline: "AS",
        evidence: "type_rule",
      }
    );
    const op = db.query("SELECT OperatedBy AS o FROM starlink_planes WHERE TailNumber = 'N198SY'");
    expect(op.get()).toEqual({ o: "SkyWest Airlines" });
    db.close();
  });
});

describe("assignment log on a registration listed twice", () => {
  test("the logging airline's listing decides the flag", () => {
    const db = makeSyntheticDb();
    addPlane(db, "N100SY", "Viasat", { airline: "UA" });
    addPlane(db, "N100SY", "Starlink", { airline: "AS" });
    const leg = {
      flight_number: "AS3015",
      departure_airport: "ACV",
      arrival_airport: "SEA",
      departure_time: NOW + 3600,
      arrival_time: NOW + 7200,
    };
    logFlightAssignments(db, "AS", "N100SY", [leg], NOW);
    logFlightAssignments(db, "UA", "N100SY", [{ ...leg, flight_number: "UA5236" }], NOW);
    const flags = db
      .query("SELECT airline, starlink FROM flight_assignment_log ORDER BY airline")
      .all();
    expect(flags).toEqual([
      { airline: "AS", starlink: 1 },
      { airline: "UA", starlink: 0 },
    ]);
    db.close();
  });
});
