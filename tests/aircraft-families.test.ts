/**
 * FAMILY_SQL's twins answer as normalizeAircraftType does, so a query that
 * tests a stored type in place (the Coastliner rule, announced-subfleets.ts)
 * and a page that tests it in JS never disagree on which tails are of a family.
 * Held over every type string in the snapshot and the spellings our sources
 * use for the family, its codes and its near misses.
 */

import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { FAMILY_SQL, normalizeAircraftType } from "../src/airlines/aircraft-families";
import { openSnapshot } from "./helpers";

const mem = new Database(":memory:");
afterAll(() => mem.close());

function sqlSays(family: keyof typeof FAMILY_SQL, raw: string | null): number {
  const row = mem
    .query(`SELECT ${FAMILY_SQL[family]("t.v")} AS hit FROM (SELECT ? AS v) t`)
    .get(raw) as {
    hit: number;
  };
  return row.hit;
}

function snapshotTypes(): string[] {
  const db = openSnapshot();
  try {
    const rows = db
      .query(
        `SELECT aircraft_type AS t FROM united_fleet WHERE aircraft_type IS NOT NULL
         UNION SELECT aircraft FROM starlink_planes WHERE aircraft IS NOT NULL`
      )
      .all() as Array<{ t: string }>;
    return rows.map((r) => r.t);
  } finally {
    db.close();
  }
}

// United's listings and roster as the live site showed them on 19 Dec 2026,
// the sheet's tab types, and the codes and cases the rule names.
const SPELLINGS = [
  "Airbus A321-271NX",
  "Airbus A321-252NX",
  "Airbus A321neo",
  "Airbus A321-271NY(XLR)",
  "Airbus A321XLR",
  "A321XLR/Coastliner",
  "A321neo",
  "a321neo",
  "Airbus A321-211",
  "A21N",
  "a21n",
  "A21N (neo)",
  "32Q",
  "A21NX",
  "32QX",
  " A21N",
  "Airbus A320-232",
  "Airbus A319-131",
  "Airbus A320neo",
  "Boeing 737-924(ER)",
  "Boeing 757-33N",
  "Boeing 737 MAX 9",
  "ERJ-175",
  "",
  "unknown",
];

describe("FAMILY_SQL.A321", () => {
  test.each(SPELLINGS)("%p matches as normalizeAircraftType says", (raw) => {
    expect(sqlSays("A321", raw)).toBe(normalizeAircraftType(raw) === "A321" ? 1 : 0);
  });

  test("United's Coastliner spellings match, and its other types don't", () => {
    expect(sqlSays("A321", "Airbus A321-252NX")).toBe(1);
    expect(sqlSays("A321", "Airbus A321neo")).toBe(1);
    expect(sqlSays("A321", "Boeing 737-924(ER)")).toBe(0);
    expect(sqlSays("A321", "Airbus A320-232")).toBe(0);
  });

  test("a NULL type is no A321, never NULL", () => {
    expect(sqlSays("A321", null)).toBe(0);
  });

  test("every type string in the snapshot matches as normalizeAircraftType says", () => {
    const types = snapshotTypes();
    expect(types.length).toBeGreaterThan(0);
    const disagree = types.filter(
      (raw) => sqlSays("A321", raw) !== (normalizeAircraftType(raw) === "A321" ? 1 : 0)
    );
    expect(disagree).toEqual([]);
  });
});
