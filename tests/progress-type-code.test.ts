/** Which header of a progress tab names a type. */
import { expect, spyOn, test } from "bun:test";
import { getFleetProgressTails } from "../src/database/database";
import {
  PROGRESS_SHEETS,
  cleanTypeCode,
  parseProgressCsv,
  runFleetProgressSync,
} from "../src/scripts/fleet-progress";
import { type GridCell, runFleetProgressTailsSync } from "../src/scripts/fleet-progress-tails";
import * as logger from "../src/utils/logger";
import { makeSyntheticDb } from "./helpers";

const tab = (header: string) =>
  [
    `,38M,${header},Totals`,
    "Total,10,10,20",
    "Starlink Complete,4,4,8",
    "In Mod,1,1,2",
    "Verification needed,0,0,0",
  ].join("\n");

test("a code of the usual shape is kept, with its positional words dropped", () => {
  expect(["Tab#2 E175", "Bottom CRJ2", " 77W ", "787-9", "Totals"].map(cleanTypeCode)).toEqual([
    "E175",
    "CRJ2",
    "77W",
    "787-9",
    "Totals",
  ]);
});

test("the headers of 28 December 2026 give the codes they always gave", () => {
  const plain =
    "319 320 73G 738 739 38M 39M 753 321 752 Totals 763A/Q 763L 764S/U 788 78X 789 789L 772A/E 77W E175 E175SC E170 CRJ550 CRJ450 E145X CRJ2";
  for (const code of plain.split(" ")) expect(cleanTypeCode(code)).toBe(code);
  expect(["XLR/ Cstlnr", "772 PW", "772 GE"].map(cleanTypeCode)).toEqual(["Cstlnr", "PW", "GE"]);
});

test("marks and punctuation round a code are no part of it", () => {
  const codes = {
    "A320neo*": "A320neo",
    "Tab#2 77W†": "77W",
    "39M¹": "39M",
    "*39M": "39M",
    "see note:": "note",
    "787\u201110": "787-10",
    A330_neo: "A330-neo",
    "Boeing 737 MAX 8": "737 MAX 8",
  };
  expect(Object.keys(codes).map(cleanTypeCode)).toEqual(Object.values(codes));
});

test("a header with no word in it, or one far too long, is no type and is named in the log", () => {
  const warned = spyOn(logger, "warn").mockImplementation(() => {});
  try {
    for (const [cell, shown] of [
      ["?", '"?"'],
      ["* †", '"* \\u{2020}"'],
      ["\u202e", '"\\u{202e}"'],
      ["x".repeat(60), `"${"x".repeat(40)}..."`],
      ["?".repeat(50_000), `"${"?".repeat(40)}..."`],
    ]) {
      warned.mockClear();
      expect(cleanTypeCode(cell)).toBe("");
      const types = parseProgressCsv(tab(cell), "mainline_nb").map((r) => r.type_code);
      expect(types).toEqual(["38M", "Totals"]);
      expect(warned).toHaveBeenCalledTimes(1);
      const line = String(warned.mock.calls[0][0]);
      expect(line).toMatch(/^[\x20-\x7e]{1,200}$/);
      expect(line).toEndWith(` ${shown}`);
    }
  } finally {
    warned.mockRestore();
  }
});

// The tab as the two workbook jobs see it: counts from the CSV, one plane in
// the shop from the cell colours.
const PINK = "244,204,204";
const grid = (header: string): GridCell[][] =>
  [
    ["Type", "38M", header, "Totals"],
    ["Total", "10", "10", "20"],
    ["Starlink Complete", "4", "4", "8"],
    ["In Mod", "0", "1", "1"],
    ["Verification needed", "0", "0", "0"],
    ["", "N27251", "N17550", ""],
  ].map((row) => row.map((v) => ({ v, bg: v === "In Mod" || v === "N17550" ? PINK : "" })));

for (const [header, code] of [
  ["39M *", "39M"],
  ["39M:", "39M"],
  ["MAX 8", "MAX 8"],
  ["789L-High J", "789L-High J"],
  ["787\u201310", "787-10"],
]) {
  test(`${JSON.stringify(header)} keeps its counts and its plane in the shop`, async () => {
    const db = makeSyntheticDb();
    const first = PROGRESS_SHEETS[0].gid;
    const csv = grid(header)
      .map((row) => row.map((cell) => cell.v).join(","))
      .join("\n");
    await runFleetProgressSync(db, async (_doc, gid) => (gid === first ? csv : ""));
    await runFleetProgressTailsSync(
      db,
      async (_doc, gid) => (gid === first ? grid(header) : []),
      "k"
    );

    const counts = db.query(
      "SELECT total, starlink_complete, in_mod FROM fleet_progress WHERE type_code = ?"
    );
    expect(counts.all(code)).toEqual([{ total: 10, starlink_complete: 4, in_mod: 1 }]);
    expect(getFleetProgressTails(db, "UA")).toMatchObject([
      { tail: "N17550", type_code: code, state: "in_mod" },
    ]);
  });
}
