/**
 * A sheet row can list a jet with Starlink while its own note says the jet is
 * only due in for the work ("Enroute TPA Induction 12/4/26", N94750 on 3 Dec
 * 2026). Such a listing is held out of the count through the shop visit: from
 * the note's day it holds as an undated hangar visit does, and it outlives the
 * sheet clearing or rewording its cell. It ends at that cap, at a new note
 * for the tail, when the sheet drops the listing, or at one Starlink read of
 * ours. Every other listing counts as before, so new tails are not slowed.
 */

import { describe, expect, test } from "bun:test";
import { fittingPhrase } from "../src/components/fleet/pipeline";
import { countStarlinkPlanes, getListedNotCounted, updateDatabase } from "../src/database/database";
import { settleListings } from "../src/database/listing-rule";
import { getSheetModNotes, replaceSheetModNotes } from "../src/database/sheet-mod-notes";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { getTailRecord } from "../src/database/tails";
import { reportedClause } from "../src/utils/reported-reason";
import {
  MOD_UNDATED_DAYS,
  type ParsedModNote,
  addDays,
  modHoldsUntil,
  parseModNote,
  utcToday,
} from "../src/utils/sheet-mod-note";
import { FLEET_SHEETS, fetchAllSheets } from "../src/utils/utils";
import { makeSyntheticDb } from "./helpers";

const TODAY = "2026-12-03";
const onStarlinkRow = (note: string, today = TODAY) =>
  parseModNote({ note, listsStarlink: true }, today);

describe("parseModNote: induction notes", () => {
  test("reads the sheet's three forms on a Starlink row", () => {
    expect(onStarlinkRow("Enroute TPA Induction 12/4/26")).toEqual({
      station: "TPA",
      started: "2026-12-04",
      due_back: null,
      unsure: false,
      induction: true,
    });
    expect(onStarlinkRow("Expected TPA Induction 12/5/26")?.started).toBe("2026-12-05");
    expect(onStarlinkRow("PDX Induction 11/30/26")?.started).toBe("2026-11-30");
    // Spacing and case as hands type them; a year left off takes the nearest.
    expect(onStarlinkRow("  enroute  tpa INDUCTION 12/4 ")?.started).toBe("2026-12-04");
  });

  test("names no work, so it speaks only for a row the sheet lists with Starlink", () => {
    expect(parseModNote({ note: "Enroute TPA Induction 12/4/26" }, TODAY)).toBeNull();
    expect(
      parseModNote({ note: "Enroute TPA Induction 12/4/26", listsStarlink: false }, TODAY)
    ).toBeNull();
  });

  test("returns nothing for a cell it isn't sure of", () => {
    for (const cell of [
      "Enroute TPA Induction", // no date: nothing to hold until
      "TPA Induction 13/4/26", // no month 13
      "TPA Induction 2/30/27", // no Feb 30
      "TPA Induction 12/4/19", // years away
      "TPA Induction 3/4/27", // further ahead than a start may be
      "Enroute TPA Induction 12/4/26 then MIA",
      "Arriving TPA Induction 12/4/26", // a lead word we don't know
      "TAMPA Induction 12/4/26",
      "TPA Inducted 12/4/26",
      "Enroute TPA Induction 12/4/26<img src=x onerror=alert(1)>",
    ]) {
      expect(onStarlinkRow(cell), cell).toBeNull();
    }
  });

  test("a hangar note on a Starlink row reads as before", () => {
    expect(onStarlinkRow("MIA Mod SL 11/2/26 ERS 12/17")).toEqual({
      station: "MIA",
      started: "2026-11-02",
      due_back: "2026-12-17",
      unsure: false,
    });
  });

  test("holds through the visit: as long as an undated hangar note from its day", () => {
    const n = onStarlinkRow("Enroute TPA Induction 12/4/26") as ParsedModNote;
    expect(modHoldsUntil(n)).toBe(addDays("2026-12-04", MOD_UNDATED_DAYS));
    const mod = onStarlinkRow("TPA Mod SL 12/4/26 ERS") as ParsedModNote;
    expect(modHoldsUntil(n)).toBe(modHoldsUntil(mod));
    // The sheet's longest dated visit on 3 Dec 2026 was 75 days.
    expect(MOD_UNDATED_DAYS).toBeGreaterThanOrEqual(75);
  });
});

describe("fittingPhrase: induction notes", () => {
  test("says the jet is due in, and claims no fit", () => {
    const phrase = fittingPhrase(
      {
        airline: "UA",
        tail: "N94750",
        station: "TPA",
        started: "2026-12-04",
        due_back: null,
        unsure: false,
        induction: true,
        holds_until: "2026-12-04",
        read_at: 1,
      },
      TODAY
    );
    expect(phrase).toBe("due in a hangar at TPA (Tampa, FL) about Dec 4");
    expect(phrase).not.toContain("fitted");
  });

  test("past its day says only that the visit was listed, not that it began", () => {
    const phrase = fittingPhrase(
      {
        airline: "UA",
        tail: "N94750",
        station: "TPA",
        started: "2026-12-04",
        due_back: null,
        unsure: false,
        induction: true,
        holds_until: addDays("2026-12-04", MOD_UNDATED_DAYS),
        read_at: 1,
      },
      "2026-12-09"
    );
    expect(phrase).toBe("listed for a hangar visit at TPA (Tampa, FL) from about Dec 4");
    expect(phrase).not.toContain("fitted");
  });
});

const MAINLINE_DOC = FLEET_SHEETS.find((s) => s.fleet === "mainline")?.docId;
const A321NEO_GID = 948315825;

describe("sheet read", () => {
  test("keeps an induction note on the Starlink row, not on another", async () => {
    const header =
      ' ,Reg #,AC #,WiFi,"Status - Mod , Paint, New, Stored ONLY",PARK,Stored,DATE,NEXT,Starlink';
    // Rows as the A321neo tab gives them on 3 Dec 2026, trimmed to the columns read.
    const tab = [
      header,
      "21C,N94750,4750,Starlink,Enroute TPA Induction 12/4/26,,TPA,12/4/26,11/6/26,",
      "21C,N74753,4753,Starlink,Expected TPA Induction 12/5/26,,TPA,12/5/26,11/6/26,",
      "21C,N74751,4751,ViaSatKA,Expected TPA Induction 12/6/26,,TPA,12/6/26,,",
      "21N,N44550,4550,Starlink, 100 Year Sticker,,,,,10/25/25",
    ].join("\n");
    const read = await fetchAllSheets({
      today: TODAY,
      fetchTabs: async () => null,
      fetchCsv: async (doc, gid) => (doc === MAINLINE_DOC && gid === A321NEO_GID ? tab : header),
    });
    expect(read.modNotes.map((n) => [n.tail, n.induction, n.started]).sort()).toEqual([
      ["N74753", true, "2026-12-05"],
      ["N94750", true, "2026-12-04"],
    ]);
    // The read still lists all three Starlink rows: the hold is the count's business.
    expect(read.starlinkAircraft.map((a) => a.TailNumber).sort()).toEqual([
      "N44550",
      "N74753",
      "N94750",
    ]);
  });
});

const STATS = {
  express: { total: 0, starlink: 0, unverified: 0, percentage: 0 },
  mainline: { total: 2, starlink: 2, unverified: 0, percentage: 0 },
  combined: { total: 2, starlink: 2, unverified: 0, percentage: 0 },
};
const listing = (tail: string) => ({
  TailNumber: tail,
  Aircraft: "Airbus A321neo",
  WiFi: "Starlink",
  sheet_gid: String(A321NEO_GID),
  sheet_type: "21C",
  fleet: "mainline",
  OperatedBy: "United Airlines",
});

function seeded() {
  const db = makeSyntheticDb();
  for (const tail of ["N94750", "N44550"]) {
    db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
       VALUES (?, 'Airbus A321neo', 'fr24', 1, 1, 'mainline', 'unknown', 'UA')`
    ).run(tail);
  }
  const rows = [listing("N94750"), listing("N44550")];
  updateDatabase(db, 2, rows, STATS, "UA", []);
  return { db, rows };
}

const induction = (started: string) => ({
  tail: "N94750",
  station: "TPA",
  started,
  due_back: null,
  unsure: false,
  induction: true as const,
});

const read = (db: ReturnType<typeof makeSyntheticDb>, tail: string, hasStarlink: 0 | 1) =>
  db
    .query(
      `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, airline)
       VALUES (?, 'united', 1, ?, ?, 1, 'UA')`
    )
    .run(tail, hasStarlink, hasStarlink ? "Starlink" : "Viasat");

const heldReason = (db: ReturnType<typeof makeSyntheticDb>) =>
  getListedNotCounted(db, "UA").find((r) => r.TailNumber === "N94750")?.reason ?? null;

describe("the hold", () => {
  test("a date still ahead holds the listing, with its reason stated", () => {
    const { db, rows } = seeded();
    expect(countStarlinkPlanes(db, "UA")).toBe(2);
    updateDatabase(db, 2, rows, STATS, "UA", [induction(addDays(utcToday(), 1))]);
    expect(countStarlinkPlanes(db, "UA")).toBe(1);
    expect(heldReason(db)).toBe("fit_pending");
    const listed = getListedNotCounted(db, "UA").find((r) => r.TailNumber === "N94750");
    expect(listed && reportedClause(listed)).toContain("still to come");
    const record = getTailRecord(db, "UA", "N94750");
    expect(record?.kind).not.toBe("listed");
    expect(record?.fitting?.induction).toBe(true);
    // The other listing is untouched.
    expect(getTailRecord(db, "UA", "N44550")?.kind).toBe("listed");
    db.close();
  });

  test("holds on its own day", () => {
    const { db, rows } = seeded();
    updateDatabase(db, 2, rows, STATS, "UA", [induction(utcToday())]);
    expect(countStarlinkPlanes(db, "UA")).toBe(1);
    db.close();
  });

  test("past its day the jet is in the shop: the hold stands", () => {
    const { db, rows } = seeded();
    updateDatabase(db, 2, rows, STATS, "UA", [induction(addDays(utcToday(), -1))]);
    expect(countStarlinkPlanes(db, "UA")).toBe(1);
    expect(heldReason(db)).toBe("fit_pending");
    db.close();
  });

  test("ends at its cap, counting as before", () => {
    const { db, rows } = seeded();
    updateDatabase(db, 2, rows, STATS, "UA", [induction(addDays(utcToday(), -MOD_UNDATED_DAYS))]);
    expect(countStarlinkPlanes(db, "UA")).toBe(1);
    updateDatabase(db, 2, rows, STATS, "UA", [
      induction(addDays(utcToday(), -MOD_UNDATED_DAYS - 1)),
    ]);
    expect(countStarlinkPlanes(db, "UA")).toBe(2);
    expect(getSheetModNotes(db, "UA")).toEqual([]);
    expect(heldReason(db)).toBeNull();
    db.close();
  });

  test("outlives the sheet clearing or rewording its cell", () => {
    const { db, rows } = seeded();
    updateDatabase(db, 2, rows, STATS, "UA", [induction(addDays(utcToday(), -2))]);
    // The next reads carry no note for the tail: blank, or words we don't parse.
    updateDatabase(db, 2, rows, STATS, "UA", []);
    updateDatabase(db, 2, rows, STATS, "UA", []);
    expect(countStarlinkPlanes(db, "UA")).toBe(1);
    expect(heldReason(db)).toBe("fit_pending");
    expect(getSheetModNotes(db, "UA").map((n) => [n.tail, n.induction])).toEqual([
      ["N94750", true],
    ]);
    db.close();
  });

  test("a note stored under the old one-day rule gets the visit's cap when kept", () => {
    const { db, rows } = seeded();
    const started = addDays(utcToday(), -1);
    db.query(
      `INSERT INTO sheet_mod_notes (airline, tail_number, station, started, due_back, unsure, holds_until, read_at, induction)
       VALUES ('UA', 'N94750', 'TPA', ?, NULL, 0, ?, 1, 1)`
    ).run(started, started);
    expect(countStarlinkPlanes(db, "UA")).toBe(2);
    updateDatabase(db, 2, rows, STATS, "UA", []);
    expect(getSheetModNotes(db, "UA").map((n) => n.holds_until)).toEqual([
      addDays(started, MOD_UNDATED_DAYS),
    ]);
    expect(countStarlinkPlanes(db, "UA")).toBe(1);
    db.close();
  });

  test("a mod note the sheet writes for the visit takes its place", () => {
    const { db, rows } = seeded();
    const today = utcToday();
    updateDatabase(db, 2, rows, STATS, "UA", [induction(addDays(today, -2))]);
    const mod = {
      tail: "N94750",
      station: "TPA",
      started: addDays(today, -2),
      due_back: addDays(today, -10),
      unsure: false,
    };
    // A return date already 10 days gone: the mod note has lapsed, and with it the hold.
    updateDatabase(db, 2, rows, STATS, "UA", [mod]);
    expect(getSheetModNotes(db, "UA")).toEqual([]);
    expect(countStarlinkPlanes(db, "UA")).toBe(2);
    // A later read with no note does not bring the induction note back.
    updateDatabase(db, 2, rows, STATS, "UA", []);
    expect(countStarlinkPlanes(db, "UA")).toBe(2);
    db.close();
  });

  test("ends when the sheet drops the listing", () => {
    const { db, rows } = seeded();
    updateDatabase(db, 2, rows, STATS, "UA", [induction(addDays(utcToday(), -2))]);
    const others = rows.filter((r) => r.TailNumber !== "N94750");
    updateDatabase(db, 2, others, STATS, "UA", []);
    expect(getSheetModNotes(db, "UA")).toEqual([]);
    // Listed again later, with no note: it counts as any listing does, a day on.
    updateDatabase(db, 2, rows, STATS, "UA", []);
    expect(countStarlinkPlanes(db, "UA")).toBe(1);
    settleListings(db, unixNow() + DAY_SEC, undefined, new Set(["N94750"]));
    expect(countStarlinkPlanes(db, "UA")).toBe(2);
    db.close();
  });

  test("an unreadable tab keeps the stored note, as for any note", () => {
    const { db, rows } = seeded();
    updateDatabase(db, 2, rows, STATS, "UA", [induction(addDays(utcToday(), -2))]);
    replaceSheetModNotes(db, "UA", [], undefined, new Set(["N44550"]), new Set(["N44550"]));
    expect(getSheetModNotes(db, "UA").map((n) => n.tail)).toEqual(["N94750"]);
    db.close();
  });

  test("a note with no date counts as before: it never parses", () => {
    const { db, rows } = seeded();
    const note = parseModNote({ note: "Enroute TPA Induction", listsStarlink: true }, utcToday());
    expect(note).toBeNull();
    updateDatabase(db, 2, rows, STATS, "UA", []);
    expect(countStarlinkPlanes(db, "UA")).toBe(2);
    db.close();
  });

  test("a Starlink read wins; a read of something else does not", () => {
    for (const day of [1, -3]) {
      const { db, rows } = seeded();
      updateDatabase(db, 2, rows, STATS, "UA", [induction(addDays(utcToday(), day))]);
      read(db, "N94750", 0);
      expect(countStarlinkPlanes(db, "UA")).toBe(1);
      read(db, "N94750", 1);
      expect(countStarlinkPlanes(db, "UA")).toBe(2);
      expect(getSheetModNotes(db, "UA")).toEqual([]);
      expect(heldReason(db)).toBeNull();
      expect(getTailRecord(db, "UA", "N94750")?.fitting).toBeNull();
      // Nor does the kept note come back on later reads.
      updateDatabase(db, 2, rows, STATS, "UA", []);
      expect(countStarlinkPlanes(db, "UA")).toBe(2);
      db.close();
    }
  });

  test("a listing with no note is untouched, however it reads", () => {
    // N47343 on 1 and 2 Dec 2026: listed, read Viasat twice, then Starlink.
    const { db } = seeded();
    read(db, "N44550", 0);
    expect(countStarlinkPlanes(db, "UA")).toBe(2);
    expect(getSheetModNotes(db, "UA")).toEqual([]);
    db.close();
  });

  test("a hangar note still doesn't yield to a single read", () => {
    const { db, rows } = seeded();
    const today = utcToday();
    updateDatabase(db, 2, rows, STATS, "UA", [
      {
        tail: "N94750",
        station: "MIA",
        started: addDays(today, -5),
        due_back: addDays(today, 20),
        unsure: false,
      },
    ]);
    read(db, "N94750", 1);
    expect(countStarlinkPlanes(db, "UA")).toBe(1);
    expect(heldReason(db)).toBe("fit_pending");
    db.close();
  });
});
