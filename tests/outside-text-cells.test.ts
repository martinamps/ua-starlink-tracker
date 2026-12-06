/**
 * The three ways text we did not write is made safe where it leaves
 * (src/utils/outside-text.ts), and the promise each makes: a value with
 * nothing to make safe comes back as it went in, so no ordinary answer
 * changes by a byte.
 */

import { describe, expect, test } from "bun:test";
import {
  TOOL_CELL_MAX,
  csvCell,
  escapeHeadMarkup,
  escapeHeadText,
  toolCell,
} from "../src/utils/outside-text";
import { openSnapshot } from "./helpers";

// Every Aircraft and Operated By cell on the public tail list, 5 Dec 2026.
const REAL_CELLS = [
  "Boeing 737-824",
  "Boeing 737 MAX 8",
  "CRJ-550",
  "Boeing 737 MAX 9",
  "Airbus A321-271NX",
  "Boeing 737-924(ER)",
  "Boeing 767-322(ER)",
  "Boeing 777-222(ER)",
  "Boeing 737-924",
  "Boeing 777-224(ER)",
  "Boeing 787-8 Dreamliner",
  "Airbus A321neo",
  "Boeing 737-900",
  "Boeing 737-800",
  "Boeing 737-900ER",
  "Airbus A321XLR",
  "Boeing 777-300ER",
  "E175SC",
  "Airbus A321-271NY(XLR)",
  "Boeing 737-932(ER)",
  "ERJ-175",
  "United Airlines",
  "SkyWest dba UAX",
  "GoJet dba UAX",
  "SkyWest floater",
  "Republic dba UAX",
  "Mesa dba UAX",
];

function snapshotCells(): string[] {
  const db = openSnapshot();
  const rows = db
    .query(
      `SELECT aircraft AS v FROM starlink_planes UNION SELECT OperatedBy FROM starlink_planes
       UNION SELECT TailNumber FROM starlink_planes UNION SELECT DateFound FROM starlink_planes
       UNION SELECT fleet FROM starlink_planes UNION SELECT aircraft_type FROM united_fleet
       UNION SELECT operated_by FROM united_fleet`
    )
    .all() as { v: string | null }[];
  db.close();
  return rows.map((r) => r.v).filter((v): v is string => typeof v === "string");
}

describe("an ordinary cell comes back as it went in", () => {
  const cells = [...new Set([...REAL_CELLS, ...snapshotCells()])];

  test("from every function", () => {
    expect(cells.length).toBeGreaterThan(REAL_CELLS.length);
    for (const cell of cells) {
      expect(escapeHeadText(cell), cell).toBe(cell);
      expect(escapeHeadMarkup(cell), cell).toBe(cell);
      expect(toolCell(cell), cell).toBe(cell);
      expect(csvCell(cell), cell).toBe(cell);
    }
  });
});

describe("escapeHeadText", () => {
  test("the four characters that are markup in a title or a quoted attribute", () => {
    expect(escapeHeadText('<b>"a"</b>')).toBe("&lt;b&gt;&quot;a&quot;&lt;/b&gt;");
  });

  test("an ampersand that could begin a character reference", () => {
    expect(escapeHeadText("&lt;")).toBe("&amp;lt;");
    expect(escapeHeadText("&#60;")).toBe("&amp;#60;");
    expect(escapeHeadText("&copy")).toBe("&amp;copy");
    expect(escapeHeadText("AT&T")).toBe("AT&amp;T");
    expect(escapeHeadText("ends on &")).toBe("ends on &amp;");
  });

  test("an ampersand HTML reads as itself is left as written", () => {
    expect(escapeHeadText("Full List & Comparison")).toBe("Full List & Comparison");
    expect(escapeHeadText("a &, b && c &- d")).toBe("a &, b && c &- d");
  });

  test("a bracket before a digit is the server's own figure, and stays", () => {
    expect(escapeHeadText("102 of 103 have Starlink (>99%)")).toBe(
      "102 of 103 have Starlink (>99%)"
    );
    expect(escapeHeadText("1 of 150 (<1%)")).toBe("1 of 150 (<1%)");
  });

  test("a bracket before anything else is escaped", () => {
    expect(escapeHeadText("<1><b></b><!-- <? < >")).toBe(
      "<1&gt;&lt;b&gt;&lt;/b&gt;&lt;!-- &lt;? &lt; &gt;"
    );
    expect(escapeHeadText("ends on <")).toBe("ends on &lt;");
  });

  test("an apostrophe is not markup inside double quotes", () => {
    expect(escapeHeadText("Each Airline's Terms")).toBe("Each Airline's Terms");
  });
});

describe("escapeHeadMarkup", () => {
  test("leaves the entities its writer made, and still closes nothing", () => {
    expect(escapeHeadMarkup("It&#39;s &amp; &lt;b&gt;")).toBe("It&#39;s &amp; &lt;b&gt;");
    expect(escapeHeadMarkup('a"><b>')).toBe("a&quot;&gt;&lt;b&gt;");
  });
});

describe("toolCell", () => {
  test("a line break or tab becomes one space", () => {
    expect(toolCell("ERJ\n175")).toBe("ERJ 175");
    expect(toolCell("ERJ\r\n\t175")).toBe("ERJ 175");
    expect(toolCell("ERJ\u2028175\u2029x\u0085y")).toBe("ERJ 175 x y");
  });

  test("control and invisible formatting characters are dropped", () => {
    expect(toolCell("ER\u0000J\u001b-1\u007f7\u009b5")).toBe("ERJ-175");
    expect(toolCell("ER\u200bJ\u202e-1\u20667\ufeff5")).toBe("ERJ-175");
  });

  test("a cell longer than a real name is cut, and says so", () => {
    const cut = toolCell("x".repeat(500));
    expect(Array.from(cut).length).toBe(TOOL_CELL_MAX);
    expect(cut.endsWith("…")).toBe(true);
    expect(toolCell("x".repeat(TOOL_CELL_MAX))).toBe("x".repeat(TOOL_CELL_MAX));
  });

  test("a character outside the basic plane is never cut in half", () => {
    const cut = toolCell("\u{1F6EB}".repeat(TOOL_CELL_MAX + 10));
    expect(cut.isWellFormed()).toBe(true);
    expect(Array.from(cut).length).toBe(TOOL_CELL_MAX);
  });

  test("letters of other scripts stay", () => {
    expect(toolCell("Société Air France — Île")).toBe("Société Air France — Île");
  });

  test("a missing cell prints as it did before", () => {
    expect(toolCell(null)).toBe(`${null}`);
  });
});

describe("csvCell", () => {
  test("a cell that opens like a formula gets a leading apostrophe", () => {
    for (const cell of ["=1+1", "+1", "-1", "@A1", "  =1+1", "\t=1+1", "\tx"]) {
      expect(csvCell(cell), JSON.stringify(cell)).toBe(`'${cell}`);
    }
    expect(csvCell("\rx")).toBe('"\'\rx"');
  });

  test("and is then quoted like any other", () => {
    expect(csvCell('=A1&","&B1')).toBe(`"'=A1&"",""&B1"`);
    expect(csvCell("=1+1\n=2+2")).toBe(`"'=1+1\n=2+2"`);
  });

  test("a sign inside a cell is not a formula", () => {
    for (const cell of ["CRJ-550", "A=B", "x@y", "Boeing 737-924(ER)", "2026-12-05", "7+1"]) {
      expect(csvCell(cell), cell).toBe(cell);
    }
  });

  test("quotes, commas and line breaks are quoted as before", () => {
    expect(csvCell('a "b", c')).toBe('"a ""b"", c"');
    expect(csvCell("a\r\nb")).toBe('"a\r\nb"');
    expect(csvCell(null)).toBe("");
    expect(csvCell("")).toBe("");
  });
});
