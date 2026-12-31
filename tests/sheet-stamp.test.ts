/**
 * The progress workbook stamps each tab on its own ("Updated 12/10 1am", no
 * year), and one tab can lag the others by days: on 19 Dec 2026 the widebody
 * tab still read "12/10 1am" beside the narrowbody and express tabs'
 * "12/18 1am". A figure carries its own tab's day: /fleet dates each panel by
 * its segment's stamp, and a type page dates its sheet line by its columns'
 * stamp, never by another tab's or by the day we fetched the sheet.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { shortDate } from "../src/components/ui/format";
import { createApp } from "../src/server/app";
import { oldestSheetDay, sheetDated, sheetRowDated, sheetStampDay } from "../src/utils/sheet-stamp";
import { seedFullFleet } from "./fixtures/full-fleet";
import { bodyOf, makeFreshDb, readableText, utc } from "./helpers";

const UNITED = SITES.united.canonicalHost;
const DAY = 86_400;

describe("sheetStampDay", () => {
  const READ = utc("2026-12-19T14:04:24Z");
  test.each([
    ["12/10 1am", READ, "2026-12-10"],
    ["12/18 1am", READ, "2026-12-18"],
    ["12/19 1am", READ, "2026-12-19"],
    ["  12/10  ", READ, "2026-12-10"],
    // Typed with a year, as the express workbook once did.
    ["12/06/2026 09:00", READ, "2026-12-06"],
    ["12/6/26", READ, "2026-12-06"],
    // Alaska's tracker stores an ISO day.
    ["2026-10-26", READ, "2026-10-26"],
    // Across the new year: the latest such day not after the read.
    ["12/31 1am", utc("2027-01-02T03:00:00Z"), "2026-12-31"],
    ["12/31 1am", utc("2027-01-01T00:30:00Z"), "2026-12-31"],
    ["1/1 1am", utc("2027-01-01T06:00:00Z"), "2027-01-01"],
  ])("%p read at %p → %p", (stamp, read, day) => {
    expect(sheetStampDay(stamp, read)).toBe(day);
  });

  test.each([
    [null],
    [""],
    ["see tab"],
    ["Updated"],
    ["2/30 1am"],
    ["13/1 1am"],
    ["12/101am"],
    // A stamp with a year that names a day after the read is a typo.
    ["12/25/2026 1am"],
    ["2026-12-25"],
    // Ahead of the read: a typo, never a later day than we read it, nor
    // last year's day (a week ahead would be 359 days back).
    ["12/20 1am"],
    ["12/25 1am"],
  ])("%p does not read", (stamp) => {
    expect(sheetStampDay(stamp, READ)).toBeNull();
  });

  test("a new year's stamp read on New Year's Eve is a typo, not last January", () => {
    expect(sheetStampDay("1/1 1am", utc("2026-12-31T23:00:00Z"))).toBeNull();
  });

  test("a sum of columns is as old as its oldest column, and undated if any column is", () => {
    const at = READ;
    expect(
      oldestSheetDay([
        { sheet_updated: "12/18 1am", fetched_at: at },
        { sheet_updated: "12/10 1am", fetched_at: at },
      ])
    ).toBe("2026-12-10");
    expect(
      oldestSheetDay([
        { sheet_updated: "12/18 1am", fetched_at: at },
        { sheet_updated: null, fetched_at: at },
      ])
    ).toBeNull();
    expect(oldestSheetDay([])).toBeNull();
  });

  test("the date says which day it is: the stamp's, else the fetch's", () => {
    expect(sheetDated("2026-12-10", READ)).toEqual({ verb: "updated", date: "Dec 10, 2026" });
    expect(sheetDated(null, READ)).toEqual({ verb: "fetched", date: "Dec 19, 2026" });
    // One row, by its own column's stamp as typed.
    expect(sheetRowDated({ sheet_updated: "12/10 1am", fetched_at: READ })).toEqual({
      verb: "updated",
      date: "Dec 10, 2026",
    });
    expect(sheetRowDated({ sheet_updated: "see tab", fetched_at: READ })).toEqual({
      verb: "fetched",
      date: "Dec 19, 2026",
    });
  });
});

/** "M/D 1am", the way the sheet types its stamp, for a day `daysAgo` before `sec`. */
function stampDaysBefore(sec: number, daysAgo: number): string {
  const d = new Date((sec - daysAgo * DAY) * 1000);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} 1am`;
}
const dayBefore = (sec: number, daysAgo: number) => shortDate(sec - daysAgo * DAY);

describe("a tab that lags the others", () => {
  // Fetched an hour ago, all three tabs; the widebody tab stamped nine days
  // before the other two, as on 19 Dec 2026.
  const fetchedAt = Math.floor(Date.now() / 1000) - 3600;
  const STAMPS: Record<string, number> = { mainline_nb: 1, mainline_wb: 9, express: 1 };
  let fleet: string;
  let type787: string;

  beforeAll(async () => {
    const db = makeFreshDb();
    seedFullFleet(db);
    db.run("DELETE FROM fleet_progress");
    const row = db.query(
      `INSERT INTO fleet_progress (airline, segment, type_code, total, starlink_complete, in_mod,
         verification_needed, sheet_updated, fetched_at)
       VALUES ('UA', ?, ?, ?, ?, ?, 0, ?, ?)`
    );
    const stamp = (segment: string) => stampDaysBefore(fetchedAt, STAMPS[segment]);
    row.run("express", "Totals", 486, 355, 0, stamp("express"), fetchedAt);
    row.run("mainline_nb", "Totals", 916, 424, 32, stamp("mainline_nb"), fetchedAt);
    row.run("mainline_wb", "Totals", 248, 14, 7, stamp("mainline_wb"), fetchedAt);
    row.run("mainline_wb", "788", 12, 4, 1, stamp("mainline_wb"), fetchedAt);
    row.run("mainline_wb", "789L", 18, 0, 1, stamp("mainline_wb"), fetchedAt);
    const app = createApp(db);
    const [f, t] = await Promise.all([
      bodyOf(app, "/fleet", UNITED),
      bodyOf(app, "/fleet/787", UNITED),
    ]);
    expect(f.status).toBe(200);
    expect(t.status).toBe(200);
    fleet = f.text.replace(/<!-- -->/g, "");
    type787 = t.text.replace(/<!-- -->/g, "");
  });

  /** One /fleet pipeline panel's text, by its segment. */
  const panel = (segment: string) => {
    const at = fleet.indexOf(`data-segment="${segment}"`);
    expect(at, segment).toBeGreaterThan(-1);
    const next = fleet.indexOf("data-segment=", at + 1);
    return readableText(fleet.slice(at, next > -1 ? next : fleet.indexOf("</section>", at)));
  };

  test("/fleet dates each panel by its own tab", () => {
    for (const [segment, daysAgo] of Object.entries(STAMPS)) {
      expect(panel(segment), segment).toContain(`Sheet updated ${dayBefore(fetchedAt, daysAgo)}`);
    }
    // The widebody panel never takes the newer tabs' day, nor the fetch day.
    const wide = panel("mainline_wb");
    expect(wide).not.toContain(dayBefore(fetchedAt, STAMPS.mainline_nb));
    expect(wide).not.toContain(shortDate(fetchedAt));
  });

  test("/fleet's pipeline intro carries no one stamp for every panel", () => {
    const intro = fleet.slice(fleet.indexOf("Aircraft being installed now"));
    const text = readableText(intro.slice(0, intro.indexOf("</p>")));
    expect(text).not.toMatch(/\(updated [^)]*\)/);
    // The "By type" and "Queued for install" panels below carry no date of
    // their own, so the intro promises one only for the segments' panels.
    expect(text).toContain("each segment's panel carries the date of its part");
    expect(text).not.toContain("each panel carries");
  });

  test("a type page dates its sheet line by its tab's stamp, not the fetch day", () => {
    const line = type787.match(/Progress sheet \(([^)]*)\):/)?.[1];
    expect(line).toBe(`updated ${dayBefore(fetchedAt, STAMPS.mainline_wb)}`);
  });
});
