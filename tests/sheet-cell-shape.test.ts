/**
 * The hourly read stores a fleet sheet row's tail, Aircraft and Operated By
 * cells, and anyone who can edit the sheet writes them. A cell is stored only
 * in a plain shape (a registration, a model name, an operator name). A cell
 * of any other shape never costs its plane its listing: the row is kept by
 * its registration, the cell reads as empty (the type and operator stored
 * before stand), and the read counts it.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { looksLikeValidTailNumber } from "../src/airlines/registry";
import { updateDatabase } from "../src/database/database";
import { COUNTERS, metrics } from "../src/observability/metrics";
import type { FleetStats } from "../src/types";
import { plainOperatorName, plainTypeName } from "../src/utils/outside-text";
import { FLEET_SHEETS, fetchAllSheets } from "../src/utils/utils";
import { makeSyntheticDb, openSnapshot } from "./helpers";

const EXPRESS = FLEET_SHEETS.find((s) => s.fleet === "express");
if (!EXPRESS) throw new Error("no express sheet");
const E175_TAB = 13;

const STATS: FleetStats = {
  express: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
  mainline: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
};

type SheetRow = { aircraft: string; tail: string; operator: string };

/** One express tab in the live tab's column order, cut to the columns the
 * read uses; every other tab is empty. Cells are written as they are. */
function readTab(rows: SheetRow[]) {
  const csv = [
    "Aircraft,Reg #,AC #,WiFi,Operated By",
    ...rows.map((r, i) => `${r.aircraft},${r.tail},${100 + i},StrLnk,${r.operator}`),
  ].join("\n");
  return fetchAllSheets({
    today: "2026-12-06",
    fetchTabs: async () => null,
    fetchCsv: async (doc, gid) =>
      doc === EXPRESS?.docId && gid === E175_TAB ? csv : "Aircraft,Reg #,WiFi\n",
  });
}

function stored(db: Database) {
  return db
    .query("SELECT TailNumber, aircraft, OperatedBy FROM starlink_planes WHERE airline = 'UA'")
    .all() as Array<{ TailNumber: string; aircraft: string | null; OperatedBy: string | null }>;
}

const plainOrEmpty = (v: string | null, plain: (s: string) => string | null) =>
  v === null || v === "" || plain(v) === v;

const counted: Array<{ name: string; tags: Record<string, string | number> }> = [];
const realIncrement = metrics.increment;
beforeEach(() => {
  metrics.increment = (name, tags) => {
    counted.push({ name, tags: tags ?? {} });
  };
});
afterEach(() => {
  metrics.increment = realIncrement;
  counted.length = 0;
});
const dropped = () =>
  counted.filter((c) => c.name === COUNTERS.SHEET_CELL_DROPPED).map((c) => c.tags);

// Cells of a shape no real cell has had: markup, a hidden or control
// character, a tab, a formula's opening, a look-alike hyphen, and length.
const ODD_CELLS = [
  "<b>ERJ-175</b>",
  "ERJ-175​",
  "ERJ-175\u0007",
  "ERJ\t175",
  "=ERJ-175",
  "ERJ‑175",
  "E".repeat(61),
];

describe("a sheet cell of the wrong shape", () => {
  for (const odd of ODD_CELLS) {
    test(`is not stored, and its plane keeps its listing: ${JSON.stringify(odd.slice(0, 16))}`, async () => {
      const db = makeSyntheticDb();
      const first = await readTab([
        { aircraft: "ERJ-175", tail: "N101SY", operator: "Skywest dba UAX" },
        { aircraft: "ERJ-175", tail: "N103SY", operator: "Mesa dba UAX" },
      ]);
      expect(updateDatabase(db, 900, first.starlinkAircraft, STATS, "UA", [])).toBeNull();
      const before = new Map(stored(db).map((r) => [r.TailNumber, r]));
      counted.length = 0;

      const read = await readTab([
        { aircraft: odd, tail: "N101SY", operator: odd },
        { aircraft: odd, tail: "N102SY", operator: odd },
        { aircraft: "ERJ-175", tail: "N103SY", operator: "Mesa dba UAX" },
      ]);
      expect(read.starlinkAircraft.map((a) => a.TailNumber)).toEqual([
        "N101SY",
        "N102SY",
        "N103SY",
      ]);
      expect(updateDatabase(db, 900, read.starlinkAircraft, STATS, "UA", [])).toBeNull();

      const after = stored(db);
      expect(after.map((r) => r.TailNumber).sort()).toEqual(["N101SY", "N102SY", "N103SY"]);
      for (const r of after) {
        expect(r.aircraft === odd || r.OperatedBy === odd).toBe(false);
        expect(plainOrEmpty(r.aircraft, plainTypeName)).toBe(true);
        expect(plainOrEmpty(r.OperatedBy, plainOperatorName)).toBe(true);
      }
      // A listed plane keeps the type and operator it had; the plain row is untouched.
      const byTail = new Map(after.map((r) => [r.TailNumber, r]));
      expect(byTail.get("N101SY")).toEqual(before.get("N101SY"));
      expect(byTail.get("N103SY")).toEqual(before.get("N103SY"));
      // A plane new this read is listed as a blank cell would list it.
      expect(byTail.get("N102SY")?.OperatedBy).toBe("United Airlines");

      // Counted by field: both cells of both rows, and the tab's type, which
      // the read takes from its first row.
      expect(
        dropped()
          .map((t) => t.field)
          .sort()
      ).toEqual(["aircraft", "aircraft", "operated_by", "operated_by", "sheet_type"]);
      for (const tags of dropped()) expect(tags.airline).toBe("united");
    });
  }

  test("in the tab's first row leaves the tab's type blank", async () => {
    const read = await readTab([
      { aircraft: "<i>CRJ</i>-550", tail: "N501GJ", operator: "GoJet dba UAX" },
    ]);
    expect(read.starlinkAircraft[0].sheet_type).toBe("");
    expect(
      dropped()
        .map((t) => t.field)
        .sort()
    ).toEqual(["aircraft", "sheet_type"]);
  });

  test("a tail cell that is no registration skips its row, and is counted", async () => {
    const db = makeSyntheticDb();
    const read = await readTab([
      { aircraft: "ERJ-175", tail: "N101SY", operator: "SkyWest dba UAX" },
      { aircraft: "ERJ-175", tail: "N10<1SY", operator: "SkyWest dba UAX" },
    ]);
    updateDatabase(db, 900, read.starlinkAircraft, STATS, "UA", []);
    expect(stored(db).map((r) => r.TailNumber)).toEqual(["N101SY"]);
    expect(dropped().map((t) => t.field)).toEqual(["tail"]);
  });

  test("a registration typed in lower case is the same plane", async () => {
    const db = makeSyntheticDb();
    const read = await readTab([
      { aircraft: "ERJ-175", tail: "n104sy", operator: "SkyWest dba UAX" },
    ]);
    updateDatabase(db, 900, read.starlinkAircraft, STATS, "UA", []);
    expect(stored(db).map((r) => r.TailNumber)).toEqual(["N104SY"]);
    expect(read.readTails.has("N104SY")).toBe(true);
    expect(dropped()).toEqual([]);
  });

  test("stored before cells were checked, it is not kept as a fallback", async () => {
    const db = makeSyntheticDb();
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet, airline)
       VALUES ('<b>x</b>', 'StrLnk', '13', '2026-01-01', 'N105SY', '<b>y</b>', 'express', 'UA')`
    ).run();
    const read = await readTab([{ aircraft: "", tail: "N105SY", operator: "" }]);
    updateDatabase(db, 900, read.starlinkAircraft, STATS, "UA", []);
    const [row] = stored(db);
    expect(row.TailNumber).toBe("N105SY");
    expect(plainOrEmpty(row.aircraft, plainTypeName)).toBe(true);
    expect(plainOrEmpty(row.OperatedBy, plainOperatorName)).toBe(true);
  });
});

describe("every cell stored today comes back as it went in", () => {
  // The test snapshot's United listings, read back through the sheet read and
  // the store: each tail, type and operator must come out byte for byte.
  function snapshotRows(): SheetRow[] {
    const db = openSnapshot();
    const rows = db
      .query(
        `SELECT TailNumber AS tail, aircraft, OperatedBy AS operator FROM starlink_planes
         WHERE airline = 'UA' AND sheet_gid <> 'discovery'
           AND COALESCE(aircraft, '') <> '' AND COALESCE(OperatedBy, '') <> ''`
      )
      .all() as SheetRow[];
    db.close();
    return rows;
  }

  test("through the read and the store", async () => {
    const rows = snapshotRows();
    expect(rows.length).toBeGreaterThan(0);
    const db = makeSyntheticDb();
    const read = await readTab(rows);
    expect(updateDatabase(db, 900, read.starlinkAircraft, STATS, "UA", [])).toBeNull();
    const back = new Map(stored(db).map((r) => [r.TailNumber, r]));
    for (const r of rows) {
      expect(back.get(r.tail), r.tail).toEqual({
        TailNumber: r.tail,
        aircraft: r.aircraft,
        OperatedBy: r.operator.replace(/^Skywest\b/, "SkyWest"),
      });
    }
    expect(dropped()).toEqual([]);
  });

  test("each stored United cell has the plain shape", () => {
    const db = openSnapshot();
    const rows = db
      .query(
        `SELECT TailNumber, aircraft, OperatedBy FROM starlink_planes WHERE airline = 'UA'
         UNION ALL SELECT tail_number, aircraft_type, operated_by FROM united_fleet WHERE airline = 'UA'`
      )
      .all() as Array<{ TailNumber: string; aircraft: string | null; OperatedBy: string | null }>;
    db.close();
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(looksLikeValidTailNumber(r.TailNumber), r.TailNumber).toBe(true);
      expect(plainOrEmpty(r.aircraft, plainTypeName), String(r.aircraft)).toBe(true);
      expect(plainOrEmpty(r.OperatedBy, plainOperatorName), String(r.OperatedBy)).toBe(true);
    }
  });
});

describe("plainOperatorName", () => {
  // Every Operated By cell on the fleet sheet's express tabs, 25 Nov to
  // 5 Dec 2026, Starlink rows or not (most of these are notes, not operators).
  const SHEET_OPERATOR_CELLS = [
    "SkyWest dba UAX",
    "Skywest dba UAX",
    "SkyWest floater",
    "Republic dba UAX",
    "Mesa dba UAX",
    "GoJet dba UAX",
    "Commutair dba UAX",
    "United Airlines",
    "Temp -Skywest UAX",
    "Ex QX(Was N217AG)",
    "Ex N683SK",
    "Ex L5",
    "5N-CCK",
    "F-GRZN",
    "Maybe 1st Mod",
    "Blue Evolution Livery",
    "Below Float iwth other carriers - In Skywest Livery",
  ];

  test("passes every cell the sheet has held, as written", () => {
    for (const cell of SHEET_OPERATOR_CELLS) expect(plainOperatorName(cell)).toBe(cell);
  });

  test("passes no cell of another shape", () => {
    for (const cell of [
      ...ODD_CELLS,
      "",
      " SkyWest",
      "SkyWest, UAX",
      "SkyWest & Co",
      "SkyWest dba UAX",
    ]) {
      expect(plainOperatorName(cell)).toBeNull();
    }
    expect(plainOperatorName(null)).toBeNull();
  });
});
