/**
 * Write-path guards from the 2026-11 incidents: an FR24 redesign turned type
 * names into united_fleet tails, a deleted sheet tab stalled the UA scrape
 * for two weeks, and an untyped sheet tail turned out to be a balloon.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { flownType } from "../src/airlines/type-conversions";
import {
  addDiscoveredStarlinkPlane,
  backfillFlownTypes,
  getFleetStats,
  keepsRebuiltType,
  reconcileTypeDeterministicFleets,
  refreshFleetMeta,
  syncSpreadsheetToFleet,
  upsertFleetAircraft,
} from "../src/database/database";
import { fleetRejectReason, isAirlinerModel } from "../src/database/fleet-admission";
import { buildRoster } from "../src/scripts/fleet-sync";
import { parseExpectedFleetSize, parseFleetRows } from "../src/scripts/flightradar24-scraper";
import { findInvalidFleetRows, pruneInvalidFleetRows } from "../src/scripts/prune-invalid-fleet";
import {
  FLEET_SHEETS,
  type SheetTab,
  fetchAllSheets,
  parseSheetTabs,
  reconcileSheetTabs,
  sheetTabKey,
} from "../src/utils/utils";
import { addFleet, addPlane, makeSyntheticDb } from "./helpers";

const ac = (slug: string) => `https://www.flightradar24.com/data/aircraft/${slug}`;

describe("parseFleetRows", () => {
  test("role=row layout: registration by slug identity, type from its link", () => {
    const rows = [
      {
        links: [
          { text: "N202HA", href: ac("n202ha") },
          { text: "Airbus A321-271N", href: ac("a21n") },
          { text: "History", href: ac("n202ha") },
        ],
        cells: ["MSN", "Airbus A321-271N", "2017-12-01", "8.9 years", "History"],
      },
      {
        links: [
          { text: "N204HA", href: ac("n204ha") },
          { text: "Airbus A321-271N", href: ac("a21n") },
          { text: "History", href: ac("n204ha") },
        ],
        cells: [],
      },
    ];
    expect(parseFleetRows(rows)).toEqual([
      { registration: "N202HA", aircraftType: "Airbus A321-271N" },
      { registration: "N204HA", aircraftType: "Airbus A321-271N" },
    ]);
  });

  test("type without a link falls back to the type cell", () => {
    const rows = [
      {
        links: [
          { text: "N475HA", href: ac("n475ha") },
          { text: "History", href: ac("n475ha") },
        ],
        cells: ["MSN", "Boeing 717-22A", "2001-01-01", "", "History"],
      },
    ];
    expect(parseFleetRows(rows)).toEqual([
      { registration: "N475HA", aircraftType: "Boeing 717-22A" },
    ]);
  });

  test("legacy table rows and hyphenated registrations still parse", () => {
    const rows = [
      { links: [{ text: "F-HPJA", href: ac("f-hpja") }], cells: ["", "Airbus A380-861"] },
      { links: [{ text: "Airbus A380-861", href: ac("a388") }], cells: ["Airbus A380-861", "10"] },
    ];
    expect(parseFleetRows(rows)).toEqual([
      { registration: "F-HPJA", aircraftType: "Airbus A380-861" },
    ]);
  });

  test("text without a number in a type's place is no type", () => {
    for (const later of ["-", "Loading...", "N/A"]) {
      const reg = { text: "N475HA", href: ac("n475ha") };
      const typeLink = { text: later, href: ac("b712") };
      const bare = { registration: "N475HA", aircraftType: "" };
      expect(parseFleetRows([{ links: [reg], cells: ["N475HA", later] }])).toEqual([bare]);
      expect(parseFleetRows([{ links: [reg, typeLink], cells: [] }])).toEqual([bare]);
    }
  });

  test("fleet size header in both layouts", () => {
    expect(parseExpectedFleetSize("Number of aircraft in fleet: 1644")).toBe(1644);
    expect(parseExpectedFleetSize("Hawaiian FleetNumber of aircraft62Aircraft")).toBe(62);
    expect(parseExpectedFleetSize("Number of aircraft1,644")).toBe(1644);
    expect(parseExpectedFleetSize("nothing")).toBe(-1);
  });
});

describe("fleet admission", () => {
  test("registrations must match the airline's pattern", () => {
    const db = makeSyntheticDb();
    const opts = { aircraftType: "Boeing 757-224", isNew: true };
    expect(fleetRejectReason(db, "UA", "Boeing 757-224", opts)).toBe("invalid_registration");
    expect(fleetRejectReason(db, "UA", "History", opts)).toBe("invalid_registration");
    expect(fleetRejectReason(db, "UA", "A7-ALA", opts)).toBe("invalid_registration");
    expect(fleetRejectReason(db, "UA", "N12345", opts)).toBeNull();
    expect(fleetRejectReason(db, "AF", "F-HPJA", opts)).toBeNull();
    expect(fleetRejectReason(db, "QR", "A7-ALA", opts)).toBeNull();
    db.close();
  });

  test("an untyped newcomer the FAA file calls a non-airliner is refused", () => {
    const db = makeSyntheticDb();
    db.query(
      "INSERT INTO faa_registry (tail_number, faa_status, faa_model, last_refreshed) VALUES (?, 'V', ?, 1)"
    ).run("N99971", "AEROSTAR INTERNATIONAL INC RX 8");
    const untypedNew = { aircraftType: null, isNew: true };
    expect(fleetRejectReason(db, "UA", "N99971", untypedNew)).toBe("non_airliner");
    // Typed, already a member, or absent from the FAA file: not this gate's call.
    expect(fleetRejectReason(db, "UA", "N99971", { aircraftType: "E175", isNew: true })).toBeNull();
    expect(fleetRejectReason(db, "UA", "N99971", { aircraftType: null, isNew: false })).toBeNull();
    expect(fleetRejectReason(db, "UA", "N99972", untypedNew)).toBeNull();
    db.close();
  });

  test("FAA legal-entity names for airliner makers pass", () => {
    for (const model of [
      "YABORA INDUSTRIA AERONAUTICA S ERJ 170-200 LL",
      "MHI RJ AVIATION ULC CL-600-2C10",
      "BOEING 737-924ER",
      "AIRBUS A321-271NX",
      "EMBRAER S A ERJ 170-200 LR",
      "DE HAVILLAND AIRCRAFT OF CANADA DHC-8-402",
    ]) {
      expect(isAirlinerModel(model)).toBe(true);
    }
    expect(isAirlinerModel("AEROSTAR INTERNATIONAL INC RX 8")).toBe(false);
    expect(isAirlinerModel("CESSNA 172S")).toBe(false);
  });

  test("upsertFleetAircraft refuses a type name and writes nothing", () => {
    const db = makeSyntheticDb();
    const ok = upsertFleetAircraft(db, "Boeing 757-224", "", "fr24", "mainline", null, "UA");
    expect(ok).toBe(false);
    expect(db.query("SELECT 1 FROM united_fleet WHERE tail_number = 'Boeing 757-224'").get()).toBe(
      null
    );
    expect(
      upsertFleetAircraft(db, "N99973", "Boeing 757-224", "fr24", "mainline", null, "UA")
    ).toBe(true);
    db.close();
  });

  test("sheet sync skips an untyped balloon but keeps typed tails", () => {
    const db = makeSyntheticDb();
    db.query(
      "INSERT INTO faa_registry (tail_number, faa_status, faa_model, last_refreshed) VALUES (?, 'V', ?, 1)"
    ).run("N99974", "AEROSTAR INTERNATIONAL INC RX 8");
    addPlane(db, "N99974", null, { aircraft: "" });
    addPlane(db, "N99975", null, { aircraft: "Boeing 737-900" });
    syncSpreadsheetToFleet(db, "UA");
    const tails = (
      db
        .query("SELECT tail_number FROM united_fleet WHERE tail_number IN ('N99974','N99975')")
        .all() as {
        tail_number: string;
      }[]
    ).map((r) => r.tail_number);
    expect(tails).toEqual(["N99975"]);
    db.close();
  });
});

describe("FR24 does not undo a CRJ-550", () => {
  const typeOf = (db: ReturnType<typeof makeSyntheticDb>, tail: string) =>
    (
      db.query("SELECT aircraft_type FROM united_fleet WHERE tail_number = ?").get(tail) as {
        aircraft_type: string | null;
      }
    ).aircraft_type;

  test("FR24's airframe name leaves a sheet CRJ-550 as it is, across sync and re-sync", () => {
    const db = makeSyntheticDb();
    addPlane(db, "N779SK", "Starlink", { aircraft: "CRJ-550" });
    syncSpreadsheetToFleet(db, "UA");
    expect(typeOf(db, "N779SK")).toBe("CRJ-550");
    expect(
      upsertFleetAircraft(db, "N779SK", "Mitsubishi CRJ-701ER", "fr24", "express", null, "UA")
    ).toBe(true);
    expect(typeOf(db, "N779SK")).toBe("CRJ-550");
    syncSpreadsheetToFleet(db, "UA");
    expect(typeOf(db, "N779SK")).toBe("CRJ-550");
    db.close();
  });

  test("every other type change from FR24 still lands", () => {
    const db = makeSyntheticDb();
    upsertFleetAircraft(db, "N517GJ", "Mitsubishi CRJ-701ER", "fr24", "express", null, "UA");
    upsertFleetAircraft(db, "N517GJ", "Mitsubishi CRJ-550", "fr24", "express", null, "UA");
    expect(typeOf(db, "N517GJ")).toBe("Mitsubishi CRJ-550");
    upsertFleetAircraft(db, "N99976", "Boeing 737-924", "fr24", "mainline", null, "UA");
    upsertFleetAircraft(db, "N99976", "Boeing 737-924(ER)", "fr24", "mainline", null, "UA");
    expect(typeOf(db, "N99976")).toBe("Boeing 737-924(ER)");
    db.close();
  });

  test("a sheet that moves a tail back to CRJ-700 still wins", () => {
    const db = makeSyntheticDb();
    upsertFleetAircraft(db, "N99977", "Mitsubishi CRJ-550", "fr24", "express", null, "UA");
    addPlane(db, "N99977", "Starlink", { aircraft: "CRJ-700" });
    syncSpreadsheetToFleet(db, "UA");
    expect(typeOf(db, "N99977")).toBe("CRJ-700");
    db.close();
  });

  test("a tail FR24 first names by its airframe joins United as a CRJ-550", () => {
    const db = makeSyntheticDb();
    for (let pass = 0; pass < 2; pass++) {
      upsertFleetAircraft(db, "N584GJ", "Mitsubishi CRJ-701ER", "fr24", "express", null, "UA");
      expect(typeOf(db, "N584GJ")).toBe("CRJ-550");
    }
    db.close();
  });

  test("a find united.com names by its airframe is listed, and stays, a CRJ-550", () => {
    const db = makeSyntheticDb();
    upsertFleetAircraft(db, "N584GJ", "Mitsubishi CRJ-701ER", "fr24", "express", null, "UA");
    addDiscoveredStarlinkPlane(
      db,
      "N584GJ",
      "Bombardier CRJ-700",
      "Starlink",
      "GoJet dba UAX",
      "express",
      { airline: "UA", evidence: "observed" }
    );
    syncSpreadsheetToFleet(db, "UA");
    expect(typeOf(db, "N584GJ")).toBe("CRJ-550");
    db.close();
  });

  test("the backfill renames stored United CRJ-700s and nothing else", () => {
    const db = makeSyntheticDb();
    addFleet(db, "N517GJ", "unknown", { aircraftType: "Mitsubishi CRJ-701ER" });
    addFleet(db, "N963SW", "unknown", { aircraftType: "Mitsubishi CRJ-200LR" });
    addFleet(db, "N99978", "unknown", { aircraftType: "Boeing 737-724" });
    expect(backfillFlownTypes(db)).toBe(1);
    expect(typeOf(db, "N517GJ")).toBe("CRJ-550");
    expect(typeOf(db, "N963SW")).toBe("Mitsubishi CRJ-200LR");
    expect(typeOf(db, "N99978")).toBe("Boeing 737-724");
    expect(backfillFlownTypes(db)).toBe(0);
    db.close();
  });

  test("flownType renames only United's CRJ-700s", () => {
    expect(flownType("UA", "Mitsubishi CRJ-701ER")).toBe("CRJ-550");
    expect(flownType("UA", "Bombardier CRJ-550")).toBe("Bombardier CRJ-550");
    expect(flownType("UA", "Mitsubishi CRJ-200LR")).toBe("Mitsubishi CRJ-200LR");
    expect(flownType("UA", null)).toBeNull();
    expect(flownType("AS", "CRJ-700")).toBe("CRJ-700");
  });

  test("keepsRebuiltType keeps only a rebuilt type over its airframe", () => {
    expect(keepsRebuiltType("CRJ-550", "Mitsubishi CRJ-701ER")).toBe(true);
    expect(keepsRebuiltType("Bombardier CRJ-550", "CRJ-700")).toBe(true);
    expect(keepsRebuiltType("Mitsubishi CRJ-701ER", "CRJ-550")).toBe(false);
    expect(keepsRebuiltType(null, "Mitsubishi CRJ-701ER")).toBe(false);
    expect(keepsRebuiltType("CRJ-550", "Mitsubishi CRJ-200")).toBe(false);
    expect(keepsRebuiltType("CRJ-550", null)).toBe(false);
    // A CRJ450 is a rebuilt CRJ200: FR24's airframe name never undoes it.
    expect(keepsRebuiltType("CRJ450", "Bombardier CRJ-200LR")).toBe(true);
    expect(keepsRebuiltType("Mitsubishi CRJ-450", "CRJ2")).toBe(true);
    expect(keepsRebuiltType("Bombardier CRJ-200LR", "CRJ450")).toBe(false);
    expect(keepsRebuiltType("CRJ450", "Mitsubishi CRJ-701ER")).toBe(false);
  });
});

describe("sheet tab reconciliation", () => {
  test("parses the htmlview tab list", () => {
    const html = `items.push({name: "E175", pageUrl: "x", gid: "13",initialSheet: ("13" == gid)});
      items.push({name: "63\\/4", pageUrl: "x", gid: "10",initialSheet: ("10" == gid)});`;
    expect(parseSheetTabs(html)).toEqual([
      { gid: 13, name: "E175" },
      { gid: 10, name: "63/4" },
    ]);
  });

  test("vanished tabs split on whether anything is listed from them", () => {
    const live: SheetTab[] = [
      { gid: 1, name: "a" },
      { gid: 4, name: "Future" },
    ];
    const r = reconcileSheetTabs([1, 2, 3], live, new Set(["3"]));
    expect(r.fetch).toEqual([1]);
    expect(r.vanishedEmpty).toEqual([2]);
    expect(r.vanishedListed).toEqual([3]);
    expect(r.added).toEqual([{ gid: 4, name: "Future" }]);
  });

  test("ignored tabs are neither fetched nor reported as new", () => {
    const live: SheetTab[] = [
      { gid: 1, name: "a" },
      { gid: 7, name: "Orders" },
      { gid: 8, name: "Brand new" },
    ];
    const r = reconcileSheetTabs([1], live, new Set(), [7]);
    expect(r.fetch).toEqual([1]);
    expect(r.added).toEqual([{ gid: 8, name: "Brand new" }]);
  });

  test("mainline's known unread tabs stay quiet while an unknown tab still surfaces", () => {
    const mainline = FLEET_SHEETS.find((s) => s.fleet === "mainline");
    if (!mainline) throw new Error("no mainline sheet");
    const known: SheetTab[] = [
      { gid: 1855629492, name: "FutureMAX" },
      { gid: 735685210, name: "Future321" },
      { gid: 1151318329, name: "FutureWB" },
      { gid: 636589161, name: "Starlink Summary" },
    ];
    const unknown = { gid: 424242, name: "New tab" };
    const live = [...mainline.gids.map((gid) => ({ gid, name: String(gid) })), ...known, unknown];
    const r = reconcileSheetTabs(mainline.gids, live, new Set(), mainline.ignoredGids);
    expect(r.added).toEqual([unknown]);
    expect(r.fetch).toEqual([...mainline.gids]);
    for (const sheet of FLEET_SHEETS)
      for (const gid of sheet.ignoredGids)
        expect(sheet.gids as readonly number[]).not.toContain(gid);
  });

  test("unreadable tab list falls back to every known gid", () => {
    expect(reconcileSheetTabs([1, 2], null, new Set()).fetch).toEqual([1, 2]);
  });

  const csv = "Aircraft,Reg #,WiFi\nE175,N12345,StrLnk\n";
  const liveMinus = (gone: number) => async (docId: string) =>
    FLEET_SHEETS.find((s) => s.docId === docId)
      ?.gids.filter((g) => g !== gone)
      .map((gid) => ({ gid, name: String(gid) })) ?? null;
  const goneGid = FLEET_SHEETS[0].gids[3];

  test("a deleted empty tab is skipped and the scrape succeeds", async () => {
    const fetched: number[] = [];
    const result = await fetchAllSheets({
      fetchTabs: liveMinus(goneGid),
      fetchCsv: async (_doc, gid) => {
        fetched.push(gid);
        return csv;
      },
    });
    expect(fetched).not.toContain(goneGid);
    expect(result.starlinkAircraft.length).toBeGreaterThan(0);
  });

  // The hold itself, end to end through the roster replace, is in
  // tests/sheet-tab-hold.test.ts.
  test("a deleted tab that still has listings is held, not read", async () => {
    const result = await fetchAllSheets({
      listedTabs: new Set([sheetTabKey("express", goneGid)]),
      fetchTabs: liveMinus(goneGid),
      fetchCsv: async () => csv,
    });
    expect(result.held).toEqual([{ gid: goneGid, fleet: "express", reason: "vanished" }]);
    expect(result.starlinkAircraft.length).toBeGreaterThan(0);
  });

  test("an error on a live tab holds that tab, not the whole run", async () => {
    const result = await fetchAllSheets({
      fetchTabs: liveMinus(-1),
      fetchCsv: async (_doc, gid) => {
        if (gid === 13) throw new Error("HTTP error! Status: 503");
        return csv;
      },
    });
    expect(result.held).toContainEqual({ gid: 13, fleet: "express", reason: "failed" });
    expect(result.held.every((h) => h.gid === 13 && h.reason === "failed")).toBe(true);
    expect(result.starlinkAircraft.length).toBeGreaterThan(0);
  });
});

describe("a plane's first type files it in its fleet", () => {
  // One day's fleet page as the daily sync stores it.
  const sync = (db: Database, code: "AS" | "UA", listed: Record<string, string>) => {
    const aircraft = Object.entries(listed).map(([registration, aircraftType]) => ({
      registration,
      aircraftType,
    }));
    for (const r of buildRoster(AIRLINES[code], [{ aircraft }])) {
      upsertFleetAircraft(db, r.registration, r.aircraftType, "fr24", r.subfleet, r.operator, code);
    }
  };
  const fleetOf = (db: Database, tail: string) =>
    (
      db.query("SELECT fleet FROM united_fleet WHERE tail_number = ?").get(tail) as {
        fleet: string;
      }
    ).fleet;

  test("an Alaska E175 first listed without a type moves to Horizon, and both counts follow", () => {
    const db = makeSyntheticDb();
    sync(db, "AS", { N651QX: "Embraer E175LR", N652QX: "", N801AK: "Boeing 737 MAX 8" });
    expect(fleetOf(db, "N652QX")).toBe("mainline");

    sync(db, "AS", {
      N651QX: "Embraer E175LR",
      N652QX: "Embraer E175LR",
      N801AK: "Boeing 737 MAX 8",
    });
    expect(fleetOf(db, "N652QX")).toBe("horizon");
    reconcileTypeDeterministicFleets(db);
    refreshFleetMeta(db, "AS");
    const stats = getFleetStats(db, "AS");
    expect(stats.express).toMatchObject({ total: 2, starlink: 2 });
    expect(stats.mainline).toMatchObject({ total: 1, starlink: 0 });
    db.close();
  });

  test("a jet first listed without a type stays mainline", () => {
    const db = makeSyntheticDb();
    sync(db, "AS", { N801AK: "" });
    sync(db, "AS", { N801AK: "Boeing 737 MAX 8" });
    expect(fleetOf(db, "N801AK")).toBe("mainline");
    db.close();
  });

  test("a typed plane stays where it is, whatever a later reading calls it", () => {
    const db = makeSyntheticDb();
    sync(db, "AS", { N651QX: "Embraer E175LR", N801AK: "Boeing 737 MAX 8" });
    sync(db, "UA", { N37502: "Boeing 737 MAX 9", N88301: "Embraer E175LR" });
    sync(db, "AS", { N651QX: "", N801AK: "" });
    sync(db, "UA", { N37502: "", N88301: "" });
    sync(db, "AS", { N651QX: "Boeing 737 MAX 8", N801AK: "Embraer E175LR" });
    sync(db, "UA", { N37502: "Embraer E175LR", N88301: "Boeing 737 MAX 9" });
    expect(fleetOf(db, "N651QX")).toBe("horizon");
    expect(fleetOf(db, "N801AK")).toBe("mainline");
    expect(fleetOf(db, "N37502")).toBe("mainline");
    expect(fleetOf(db, "N88301")).toBe("express");
    db.close();
  });

  // A new mainline jet ferried on an Express number is first filed by it.
  test("a United plane filed by its flight number is refiled by its type, if we can place that", () => {
    const db = makeSyntheticDb();
    for (const tail of ["N37502", "N88301", "N99979"]) {
      upsertFleetAircraft(db, tail, null, "sighting", "express", null, "UA");
    }
    sync(db, "UA", { N37502: "Boeing 737 MAX 9", N88301: "Embraer E175LR", N99979: "Airbus A220" });
    expect(fleetOf(db, "N37502")).toBe("mainline");
    expect(fleetOf(db, "N88301")).toBe("express");
    expect(fleetOf(db, "N99979")).toBe("express");
    db.close();
  });

  test("another airline's list doesn't put a United plane in its own fleet", () => {
    const db = makeSyntheticDb();
    upsertFleetAircraft(db, "N703SY", null, "bts", "express", null, "UA");
    sync(db, "AS", { N703SY: "Embraer E175LR" });
    expect(fleetOf(db, "N703SY")).toBe("express");
    db.close();
  });

  test("a second reading without a type moves nothing", () => {
    const db = makeSyntheticDb();
    upsertFleetAircraft(db, "N88301", null, "sighting", "express", null, "UA");
    upsertFleetAircraft(db, "N88301", null, "sighting", "mainline", null, "UA");
    upsertFleetAircraft(db, "N88301", "Unknown", "fr24", "mainline", null, "UA");
    expect(fleetOf(db, "N88301")).toBe("express");
    db.close();
  });
});

describe("prune-invalid-fleet", () => {
  test("a refused row takes its held legs along, and another plane keeps its own", () => {
    const db = makeSyntheticDb();
    const bad = "Boeing 757-224";
    const hold = db.query(
      "INSERT INTO overlap_held_legs (tail_number, airline, departure_time, held_at) VALUES (?, 'UA', 1000, 900)"
    );
    for (const [tail, type] of [
      [bad, null],
      ["N17752", "Boeing 737-824"],
    ] as const) {
      db.query(
        "INSERT INTO united_fleet (tail_number, airline, aircraft_type, first_seen_source, first_seen_at, last_seen_at) VALUES (?, 'UA', ?, 'fr24', 1, 1)"
      ).run(tail, type);
      hold.run(tail);
    }
    const found = findInvalidFleetRows(db);
    expect(found.map((c) => c.tail)).toEqual([bad]);
    expect(pruneInvalidFleetRows(db, found)).toMatchObject({
      overlap_held_legs: 1,
      united_fleet: 1,
    });
    expect(db.query("SELECT tail_number FROM overlap_held_legs").all()).toEqual([
      { tail_number: "N17752" },
    ]);
  });
});
