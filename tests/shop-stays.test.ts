/**
 * The hangar's "being fitted" words come from volunteers' sheets, cleared by
 * hand some time after a jet leaves. Once our own flight data has seen the
 * ferry out, /fleet stops repeating them (shopStays, database/shop-exit.ts).
 * No count moves with it, the plane's own page keeps its "Not yet", and the
 * workbook's "ILN" is never printed as a place.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import {
  countStarlinkPlanes,
  getFleetPageData,
  getFleetProgressTails,
  getPipelineEvents,
  insertPipelineEvents,
} from "../src/database/database";
import { getSheetModNotes, replaceSheetModNotes } from "../src/database/sheet-mod-notes";
import { shopStays } from "../src/database/shop-exit";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { getTailIndex, getTailRecord } from "../src/database/tails";
import { createApp } from "../src/server/app";
import { airportLocalDate } from "../src/utils/airport-tz";
import { addDays } from "../src/utils/sheet-mod-note";
import { addFleet, bodyOf, makeFreshDb, readableText } from "./helpers";

const NOW = unixNow();
const HOUR = 3600;
const UNITED = SITES.united.canonicalHost;

const stamp = (
  db: Database,
  tail: string,
  station: string,
  at: number,
  withdrawn = false,
  to = "SFO"
) =>
  db
    .query(
      `UPDATE united_fleet SET shop_exit_at = ?, shop_exit_station = ?, shop_exit_to = ?,
         shop_exit_flight = 'UA3875', shop_exit_seen_at = ?, shop_exit_withdrawn_at = ?
       WHERE tail_number = ? AND airline = 'UA'`
    )
    .run(at, station, to, at - 6 * HOUR, withdrawn ? NOW : null, tail);

const progressRow = (db: Database, tail: string, state: string, station: string | null) =>
  db
    .query(
      `INSERT INTO fleet_progress_tails (airline, segment, type_code, tail, state, mod_location, fetched_at)
       VALUES ('UA', 'mainline_nb', '738', ?, ?, ?, ?)`
    )
    .run(tail, state, station, NOW);

const dayAt = (station: string, at: number) => airportLocalDate(station, at) as string;

describe("a sheet note beside our own flight data", () => {
  const left = NOW - 20 * HOUR;
  const leftOn = dayAt("SAT", left);
  // [tail, what happened, still in the shop?]
  const CASES: Array<[string, string, (db: Database, tail: string) => void, string, boolean]> = [
    ["N26901", "no ferry seen", () => {}, addDays(leftOn, -20), true],
    [
      "N26902",
      "a ferry out of the note's station",
      (db, t) => stamp(db, t, "SAT", left),
      addDays(leftOn, -20),
      false,
    ],
    [
      "N26903",
      "a ferry out of another station",
      (db, t) => stamp(db, t, "RFD", left),
      addDays(leftOn, -20),
      true,
    ],
    [
      "N26904",
      "a ferry still to come",
      (db, t) => stamp(db, t, "SAT", NOW + 5 * HOUR),
      addDays(leftOn, -20),
      true,
    ],
    [
      "N26905",
      "a ferry called off",
      (db, t) => stamp(db, t, "SAT", left, true),
      addDays(leftOn, -20),
      true,
    ],
    [
      "N26906",
      "a visit that began on the day of the ferry",
      (db, t) => stamp(db, t, "SAT", left),
      leftOn,
      true,
    ],
    [
      "N26907",
      "a test flight back to the same station",
      (db, t) => stamp(db, t, "SAT", left, false, "SAT"),
      addDays(leftOn, -20),
      true,
    ],
  ];

  test("ends with a ferry out of its own station, and with nothing else", () => {
    const db = makeFreshDb();
    const notes = CASES.map(([tail, , , started]) => ({
      tail,
      station: "SAT",
      started,
      due_back: addDays(dayAt("SAT", NOW), 9),
      unsure: false,
    }));
    for (const [tail, , set] of CASES) {
      addFleet(db, tail, "UA");
      set(db, tail);
    }
    const counted = countStarlinkPlanes(db, "UA");
    replaceSheetModNotes(db, "UA", notes);

    const shown = new Set(getFleetPageData(db, "UA").sheetFitting.map((n) => n.tail));
    for (const [tail, what, , , stays] of CASES) {
      expect(shown.has(tail), `/fleet, ${what}`).toBe(stays);
      expect(getTailRecord(db, "UA", tail)?.fitting, `tail page, ${what}`).not.toBeNull();
    }
    // The note itself is kept: what it holds out of the count is not this rule's to change.
    expect(getSheetModNotes(db, "UA").map((n) => n.tail)).toContain("N26902");
    expect(countStarlinkPlanes(db, "UA")).toBe(counted);
    db.close();
  });
});

describe("a workbook row beside our own flight data", () => {
  test("an install ends with a ferry out of its station, for fourteen days", () => {
    const db = makeFreshDb();
    const rows: Array<[string, string, string | null, string, number, boolean]> = [
      ["N27501", "in_mod", "RFD", "RFD", NOW - 2 * DAY_SEC, false],
      ["N27502", "in_mod", "RFD", "MLB", NOW - 2 * DAY_SEC, true],
      // The workbook dates no visit: an old exit can't speak for a new one.
      ["N27503", "in_mod", "RFD", "RFD", NOW - 15 * DAY_SEC, true],
      ["N27504", "in_mod", "RFD", "RFD", NOW + 2 * HOUR, true],
      // Waiting for a check after the ferry is what the row should say.
      ["N27505", "verification_needed", "RFD", "RFD", NOW - 2 * DAY_SEC, true],
      ["N27506", "scheduled", "RFD", "RFD", NOW - 2 * DAY_SEC, true],
      // The workbook's Wilmington is Wichita.
      ["N27507", "in_mod", "ILN", "IAB", NOW - 2 * DAY_SEC, false],
      ["N27508", "in_mod", "ILN", "RFD", NOW - 2 * DAY_SEC, true],
    ];
    for (const [tail, state, at, exit, when] of rows) {
      addFleet(db, tail, "UA");
      stamp(db, tail, exit, when);
      progressRow(db, tail, state, at);
    }
    const shown = new Set(getFleetPageData(db, "UA").progressTails.map((r) => r.tail));
    for (const [tail, , , , , stays] of rows) {
      expect(shown.has(tail), `/fleet, ${tail}`).toBe(stays);
      expect(getTailRecord(db, "UA", tail)?.pipeline, `tail page, ${tail}`).not.toBeNull();
    }
    // The daily sync reads the stored rows to tell what moved: it still sees all.
    expect(getFleetProgressTails(db, "UA")).toHaveLength(rows.length);
    db.close();
  });

  test("another airline's exit says nothing about United's rows", () => {
    const db = makeFreshDb();
    addFleet(db, "N27509", "UA");
    stamp(db, "N27509", "RFD", NOW - DAY_SEC);
    const row = { tail: "N27509", state: "in_mod" as const, mod_location: "RFD" };
    expect(shopStays(db, "UA").row(row)).toBe(false);
    expect(shopStays(db, "HA").row(row)).toBe(true);
    db.close();
  });
});

describe("the page of a plane that has just left the shop", () => {
  test('keeps its "Not yet" and its place in search, whatever our older reading says', async () => {
    const db = makeFreshDb();
    addFleet(db, "N69841", "negative", { verifiedWifi: "Viasat", verifiedAt: NOW - 7 * DAY_SEC });
    stamp(db, "N69841", "RFD", NOW - 12 * HOUR);
    replaceSheetModNotes(db, "UA", [
      {
        tail: "N69841",
        station: "RFD",
        started: addDays(dayAt("RFD", NOW), -5),
        due_back: null,
        unsure: false,
      },
    ]);
    expect(getFleetPageData(db, "UA").sheetFitting).toEqual([]);
    const { text } = await bodyOf(createApp(db), "/fleet/N69841", UNITED);
    expect(text).toContain(">Not yet<");
    expect(text).not.toContain("does not have Starlink");
    expect(text).not.toContain('content="noindex');
    expect(getTailIndex(db, "UA").find((t) => t.tail === "N69841")?.indexable).toBe(true);
    db.close();
  });
});

describe("the workbook's Wilmington", () => {
  test("no page prints it as a place", async () => {
    const db = makeFreshDb();
    for (const [tail, state] of [
      ["N76501", "in_mod"],
      ["N76502", "scheduled"],
    ]) {
      addFleet(db, tail, "UA");
      progressRow(db, tail, state, "ILN");
    }
    db.query(
      `INSERT INTO fleet_progress (airline, segment, type_code, total, starlink_complete, in_mod, fetched_at)
       VALUES ('UA', 'mainline_nb', 'Totals', 10, 2, 1, ?)`
    ).run(NOW);
    insertPipelineEvents(db, "UA", [
      {
        tail: "N76501",
        type_code: "738",
        segment: "mainline_nb",
        event: "entered_mod",
        mod_location: "ILN",
      },
    ]);
    expect(getPipelineEvents(db, "UA").map((e) => e.mod_location)).toEqual([null]);

    const app = createApp(db);
    for (const path of ["/fleet", "/fleet/N76501", "/fleet/N76502"]) {
      const { status, text } = await bodyOf(app, path, UNITED);
      expect(status, path).toBe(200);
      expect(readableText(text), path).toContain("N7650");
      expect(text, path).not.toMatch(/\bILN\b|Wilmington/);
    }
    const fleet = await bodyOf(app, "/fleet", UNITED);
    expect(fleet.text).toContain("Install pipeline");
    expect(fleet.text).toContain("being installed");
    db.close();
  });
});
