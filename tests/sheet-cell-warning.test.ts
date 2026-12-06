/**
 * reportOddSheetCell's two outputs for a sheet cell the read does not store:
 * a count on every call, tagged by field, and one warning per distinct
 * (field, tail, value), written so nothing in the cell can hide or reorder
 * the log line, from a memory that starts over instead of growing.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { COUNTERS, type SheetCellField, metrics } from "../src/observability/metrics";
import * as logger from "../src/utils/logger";
import { MAX_LOGGED_ODD_CELLS, reportOddSheetCell } from "../src/utils/utils";

const counted: Array<{ name: string; tags: Record<string, string | number> }> = [];
const realIncrement = metrics.increment;
let warned: ReturnType<typeof spyOn<typeof logger, "warn">>;
beforeEach(() => {
  metrics.increment = (name, tags) => {
    counted.push({ name, tags: tags ?? {} });
  };
  warned = spyOn(logger, "warn").mockImplementation(() => {});
});
afterEach(() => {
  metrics.increment = realIncrement;
  counted.length = 0;
  warned.mockRestore();
});

const lines = () => warned.mock.calls.map(([line]) => String(line));
const dropped = () =>
  counted.filter((c) => c.name === COUNTERS.SHEET_CELL_DROPPED).map((c) => c.tags);
const WHERE = { tail: "N101SY", gid: 13, outcome: "kept the stored value" };

// The memory outlives a test, so every test reports values no other has.
let seq = 0;
const fresh = (label: string) => `${label}-${process.pid}-${seq++}`;

describe("the warning's text", () => {
  // Characters that hide, reorder, break or impersonate text in a log viewer.
  const HIDDEN = [
    ["right-to-left override", "‮"],
    ["zero-width space", "​"],
    ["bell", "\u0007"],
    ["escape", "\u001b[31m"],
    ["line separator", " "],
    ["no-break space", " "],
    ["accented letter", "é"],
    ["astral emoji", "\u{1f600}"],
  ] as const;

  for (const [name, ch] of HIDDEN) {
    test(`writes a ${name} as an escape, and holds only printable ASCII`, () => {
      const value = `${fresh("ERJ")}${ch}175`;
      reportOddSheetCell("aircraft", value, WHERE);
      expect(lines()).toHaveLength(1);
      const [line] = lines();
      expect(line).toMatch(/^[\x20-\x7e]*$/);
      expect(line).not.toContain(ch);
      for (const c of Array.from(ch).filter((c) => !/[\x20-\x7e]/.test(c))) {
        const code = c.codePointAt(0)?.toString(16) ?? "";
        // JSON.stringify writes C0 controls as \u00XX itself; everything else
        // outside printable ASCII is \u{XX} from the helper.
        expect(line.includes(`\\u{${code}}`) || line.includes(`\\u${code.padStart(4, "0")}`)).toBe(
          true
        );
      }
    });
  }

  test("a line break in the cell stays on one log line", () => {
    reportOddSheetCell("operated_by", `${fresh("SkyWest")}\r\ndba UAX`, WHERE);
    const [line] = lines();
    expect(line).not.toMatch(/[\r\n]/);
    expect(line).toContain("\\r\\n");
  });

  test("escapes the tail too, and cuts it to twelve characters", () => {
    const tail = `N1‮${fresh("SY")}`;
    reportOddSheetCell("tail", tail, { ...WHERE, tail });
    const [line] = lines();
    expect(line).toMatch(/^[\x20-\x7e]*$/);
    expect(line).toContain(`for ${JSON.stringify(tail.slice(0, 12)).replace("‮", "\\u{202e}")} `);
  });

  test("cuts a long value to forty characters, and still names its real length", () => {
    const value = `${fresh("E")}${"E".repeat(200)}`;
    const n = Array.from(value).length;
    reportOddSheetCell("aircraft", value, WHERE);
    const [line] = lines();
    expect(line).toContain(`${JSON.stringify(`${value.slice(0, 40)}...`)} (${n} chars)`);
    expect(line).not.toContain(value.slice(0, 41));
  });

  test("cuts by character, so an astral character is never split in half", () => {
    const value = `${"\u{1f600}".repeat(39)}${fresh("x")}`;
    reportOddSheetCell("aircraft", value, WHERE);
    const [line] = lines();
    expect(line).toContain(`"${"\\u{1f600}".repeat(39)}x..."`);
    expect(line).not.toMatch(/\\u\{d8[0-9a-f]{2}\}|\\ud8/i);
  });

  test("names the field, the tail, the tab and the outcome", () => {
    reportOddSheetCell("operated_by", `<b>${fresh("x")}</b>`, {
      tail: "N102SY",
      gid: 1234,
      outcome: "kept the stored value",
    });
    const [line] = lines();
    expect(line).toStartWith(
      'Sheet operated_by cell for "N102SY" (gid 1234) is not of a plain shape;'
    );
    expect(line).toContain("kept the stored value: ");
  });
});

describe("the warning's memory", () => {
  test(`starts over at ${MAX_LOGGED_ODD_CELLS} values`, () => {
    expect(MAX_LOGGED_ODD_CELLS).toBe(500);
  });

  test("warns of a value once, and counts it every time", () => {
    const value = `<b>${fresh("x")}</b>`;
    for (let i = 0; i < 3; i++) reportOddSheetCell("aircraft", value, WHERE);
    expect(lines()).toHaveLength(1);
    expect(dropped()).toHaveLength(3);
  });

  test("the same value is warned of again under another field or tail", () => {
    const value = `<b>${fresh("x")}</b>`;
    reportOddSheetCell("aircraft", value, WHERE);
    reportOddSheetCell("operated_by", value, WHERE);
    reportOddSheetCell("aircraft", value, { ...WHERE, tail: "N999SY" });
    expect(lines()).toHaveLength(3);
  });

  test("forgets a value once that many others have come by, so it is warned of again", () => {
    // Whatever earlier tests left in memory, a set that holds at most the
    // bound cannot keep `first` through that many new values without starting over.
    const first = `<b>${fresh("first")}</b>`;
    reportOddSheetCell("aircraft", first, WHERE);
    for (let i = 0; i < MAX_LOGGED_ODD_CELLS; i++) {
      reportOddSheetCell("aircraft", `<b>${fresh("filler")}</b>`, WHERE);
    }
    expect(lines()).toHaveLength(MAX_LOGGED_ODD_CELLS + 1);
    reportOddSheetCell("aircraft", first, WHERE);
    expect(lines()).toHaveLength(MAX_LOGGED_ODD_CELLS + 2);
    expect(dropped()).toHaveLength(MAX_LOGGED_ODD_CELLS + 2);
  });
});

describe("the count's tags", () => {
  const FIELDS: SheetCellField[] = ["tail", "aircraft", "operated_by", "sheet_type"];

  test("carry each field as itself, and the airline", () => {
    for (const field of FIELDS) reportOddSheetCell(field, `<b>${fresh(field)}</b>`, WHERE);
    expect(dropped()).toEqual(FIELDS.map((field) => ({ airline: "united", field })));
  });

  test("never carry the cell, the tail or the tab", () => {
    reportOddSheetCell("aircraft", `<b>${fresh("x")}</b>`, WHERE);
    expect(Object.keys(dropped()[0]).sort()).toEqual(["airline", "field"]);
  });

  test("a field outside the four is tagged other, so the tag stays bounded", () => {
    reportOddSheetCell("Aircraft" as SheetCellField, `<b>${fresh("x")}</b>`, WHERE);
    expect(dropped()).toEqual([{ airline: "united", field: "other" }]);
  });
});
