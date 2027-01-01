/**
 * The mainline sheet tabs carry no Aircraft column, so a listed tail's type
 * came only from FR24's fleet sync. N94750, an A321neo listed on 3 Dec 2026
 * before FR24 named it, went out in the public tail CSV with an empty
 * Aircraft cell. The tab names the type; it is the last fallback.
 */
import { describe, expect, test } from "bun:test";
import { aircraftName, normalizeAircraftType } from "../src/airlines/aircraft-families";
import { SITES } from "../src/airlines/registry";
import {
  addDiscoveredStarlinkPlane,
  syncSpreadsheetToFleet,
  updateDatabase,
  upsertFleetAircraft,
} from "../src/database/database";
import { createApp } from "../src/server/app";
import type { FleetStats } from "../src/types";
import {
  FLEET_SHEETS,
  MAINLINE_TAB_AIRCRAFT,
  fetchAllSheets,
  mainlineSubfleetCode,
  mainlineTabAircraft,
} from "../src/utils/utils";
import { addFleet, bodyOf, makeSyntheticDb } from "./helpers";

const MAINLINE = FLEET_SHEETS.find((s) => s.fleet === "mainline");
if (!MAINLINE) throw new Error("no mainline sheet");
const A321_TAB = 948315825;
const MAX9_TAB = 70572532;

const STATS: FleetStats = {
  express: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
  mainline: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
};

/** The live A321neo tab's header and rows, cut to the columns the read uses:
 * the first header is blank, and each row opens on its subfleet code. */
const A321_CSV = [
  " ,Reg #,AC #,WiFi,Status - Mod",
  "21C,N94750,4750,Starlink,Enroute TPA Induction 12/4/26",
  "21N,N14502,4502,Starlink,",
  "21N,N14503,4503,ViaSatKA,",
].join("\n");
const MAX9_CSV = ["39M,Reg #,AC #,WiFi", "37X,N37535,7535,Starlink"].join("\n");

async function readSheet() {
  return fetchAllSheets({
    today: "2026-12-03",
    fetchTabs: async () => null,
    fetchCsv: async (doc, gid) => {
      if (doc !== MAINLINE?.docId) return "Aircraft,Reg #,WiFi\n";
      if (gid === A321_TAB) return A321_CSV;
      if (gid === MAX9_TAB) return MAX9_CSV;
      return "x,Reg #,WiFi\n";
    },
  });
}

const storedType = (db: ReturnType<typeof makeSyntheticDb>, tail: string) =>
  (
    db.query("SELECT aircraft FROM starlink_planes WHERE TailNumber = ?").get(tail) as {
      aircraft: string | null;
    }
  )?.aircraft;

describe("the type a mainline tab names", () => {
  test("every mainline tab read has one, and each is a known family", () => {
    for (const gid of MAINLINE.gids) {
      const type = MAINLINE_TAB_AIRCRAFT[gid];
      expect(type).toBeTruthy();
      expect(["other", "unknown"]).not.toContain(normalizeAircraftType(type));
    }
  });

  test("the 787 tab's row code names the variant", () => {
    expect(mainlineTabAircraft(13, "787-10")).toBe("Boeing 787-10");
    expect(mainlineTabAircraft(13, "787-8")).toBe("Boeing 787-8");
    expect(mainlineTabAircraft(A321_TAB, "21C")).toBe("Airbus A321neo");
    expect(mainlineTabAircraft(424242, "21C")).toBe("");
  });

  test("the sheet read carries each Starlink row's tab type", async () => {
    const read = await readSheet();
    const byTail = new Map(read.starlinkAircraft.map((a) => [a.TailNumber, a]));
    expect(byTail.get("N94750")?.tab_aircraft).toBe("Airbus A321neo");
    expect(byTail.get("N37535")?.tab_aircraft).toBe("Boeing 737 MAX 9");
  });
});

describe("a listed tail FR24 doesn't know yet", () => {
  test("is listed with its tab's type, and the public CSV shows it", async () => {
    const db = makeSyntheticDb();
    // N14502 is in FR24's fleet under its full name; N94750 is not.
    addFleet(db, "N14502", "unknown", { aircraftType: "Airbus A321-271NX" });
    const read = await readSheet();
    // N94750's own induction note would hold it out of the CSV until its day
    // has passed (sheet-induction-hold.test.ts); the type is this test's business.
    expect(read.modNotes.map((n) => n.tail)).toEqual(["N94750"]);
    expect(updateDatabase(db, 900, read.starlinkAircraft, STATS, "UA", [])).toBeNull();

    expect(storedType(db, "N94750")).toBe("Airbus A321neo");
    expect(storedType(db, "N14502")).toBe("Airbus A321-271NX");

    const csv = await bodyOf(createApp(db), "/data/starlink-tails.csv", SITES.united.canonicalHost);
    expect(csv.status).toBe(200);
    const rows = csv.text.trim().split("\r\n").slice(1);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.split(",")[1]).not.toBe("");
    expect(rows.find((r) => r.startsWith("N94750,"))).toStartWith("N94750,Airbus A321neo,");
  });

  test("takes FR24's fuller name once FR24 has one", async () => {
    const db = makeSyntheticDb();
    const read = await readSheet();
    updateDatabase(db, 900, read.starlinkAircraft, STATS, "UA", read.modNotes);
    expect(storedType(db, "N94750")).toBe("Airbus A321neo");

    db.query("UPDATE united_fleet SET aircraft_type = ? WHERE tail_number = ?").run(
      "Airbus A321-271NX",
      "N94750"
    );
    if (!db.query("SELECT 1 FROM united_fleet WHERE tail_number = 'N94750'").get()) {
      addFleet(db, "N94750", "unknown", { aircraftType: "Airbus A321-271NX" });
    }
    updateDatabase(db, 900, read.starlinkAircraft, STATS, "UA", read.modNotes);
    expect(storedType(db, "N94750")).toBe("Airbus A321-271NX");
  });
});

/**
 * The daily fleet pull writes FR24's exact names, then ends on the listing's
 * sync. That sync wrote the listing's older, shorter name back each time, so 42
 * listed planes never got theirs (1 Jan 2027).
 */
describe("a day of fleet pull and sheet reads", () => {
  type Db = ReturnType<typeof makeSyntheticDb>;
  const fleetType = (db: Db, tail: string) =>
    (
      db.query("SELECT aircraft_type FROM united_fleet WHERE tail_number = ?").get(tail) as {
        aircraft_type: string | null;
      } | null
    )?.aircraft_type;

  const sheetRead = async (db: Db) => {
    const read = await readSheet();
    updateDatabase(db, 900, read.starlinkAircraft, STATS, "UA", read.modNotes);
    syncSpreadsheetToFleet(db, "UA");
  };
  const fleetPull = (db: Db, tail: string, type: string) => {
    upsertFleetAircraft(db, tail, type, "fr24", "mainline", null, "UA");
    syncSpreadsheetToFleet(db, "UA");
  };

  test("FR24's exact name outlives the syncs on both tables", async () => {
    const db = makeSyntheticDb();
    await sheetRead(db);
    expect(fleetType(db, "N94750")).toBe("Airbus A321neo");

    const exact = "Airbus A321-271NY(XLR)";
    fleetPull(db, "N94750", exact);
    expect(fleetType(db, "N94750")).toBe(exact);
    await sheetRead(db);
    expect(storedType(db, "N94750")).toBe(exact);
    expect(fleetType(db, "N94750")).toBe(exact);
  });

  test("also where the listing's old name isn't the tab's", async () => {
    const db = makeSyntheticDb();
    addDiscoveredStarlinkPlane(db, "N14502", "Airbus A321", "Starlink", null, "mainline", {
      airline: "UA",
      evidence: "observed",
    });
    await sheetRead(db);
    fleetPull(db, "N14502", "Airbus A321-271NX");
    await sheetRead(db);
    expect(storedType(db, "N14502")).toBe("Airbus A321-271NX");
  });

  test("a listing still names a plane the fleet holds without a type", async () => {
    const db = makeSyntheticDb();
    addFleet(db, "N94750", "unknown", { aircraftType: null });
    await sheetRead(db);
    expect(fleetType(db, "N94750")).toBe("Airbus A321neo");
  });
});

test("an A321XLR goes by the A321neo's name, whichever way it is spelled", () => {
  for (const raw of ["Airbus A321XLR", "Airbus A321-271NY(XLR)", "Airbus A321neo"]) {
    expect(aircraftName(raw)).toBe("A321neo");
  }
});

/**
 * The row's subfleet code says which jets are United's Coastliners (21C),
 * which United announced with Starlink (src/airlines/announced-subfleets.ts):
 * the listing keeps it.
 */
describe("the subfleet code a mainline row opens on", () => {
  const storedSubfleet = (db: ReturnType<typeof makeSyntheticDb>, tail: string) =>
    (
      db.query("SELECT sheet_subfleet FROM starlink_planes WHERE TailNumber = ?").get(tail) as {
        sheet_subfleet: string | null;
      } | null
    )?.sheet_subfleet;

  test("only a code's shape is kept", () => {
    expect(mainlineSubfleetCode(" 21c ")).toBe("21C");
    expect(mainlineSubfleetCode("37X")).toBe("37X");
    expect(mainlineSubfleetCode("787-10")).toBe("787-10");
    expect(mainlineSubfleetCode("Coastliner")).toBe("");
    expect(mainlineSubfleetCode("")).toBe("");
    expect(mainlineSubfleetCode(undefined)).toBe("");
  });

  test("is stored on each mainline listing", async () => {
    const db = makeSyntheticDb();
    const read = await readSheet();
    updateDatabase(db, 900, read.starlinkAircraft, STATS, "UA", read.modNotes);
    expect(storedSubfleet(db, "N94750")).toBe("21C");
    expect(storedSubfleet(db, "N14502")).toBe("21N");
    expect(storedSubfleet(db, "N37535")).toBe("37X");
  });

  test("and on a tail our discovery found before the sheet listed it", async () => {
    const db = makeSyntheticDb();
    addDiscoveredStarlinkPlane(db, "N94750", "Airbus A321neo", "Starlink", null, "mainline", {
      airline: "UA",
      evidence: "observed",
    });
    expect(storedSubfleet(db, "N94750")).toBeNull();
    const read = await readSheet();
    updateDatabase(db, 900, read.starlinkAircraft, STATS, "UA", read.modNotes);
    expect(storedSubfleet(db, "N94750")).toBe("21C");
  });
});
