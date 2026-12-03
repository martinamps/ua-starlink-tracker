/**
 * One unreadable tab must not stop new tails on every other tab. From 27 Oct
 * to 17 Nov 2026 a tab deleted upstream failed every hourly read, so no new
 * tail from any tab got in for three weeks; the mend then covered only a
 * deleted tab that listed nothing. A deleted tab that still lists tails, or a
 * tab that fails to load, now has its stored listings held while the rest of
 * the sheet is read, and the hold is loud until a person sorts it.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { updateDatabase } from "../src/database/database";
import { getSheetModNotes } from "../src/database/sheet-mod-notes";
import { readSourceState } from "../src/database/source-health";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { runSheetScrape } from "../src/scripts/sheet-scrape";
import type { FleetStats } from "../src/types";
import * as modNote from "../src/utils/sheet-mod-note";
import { FLEET_SHEETS, MAX_HELD_SHEET_TABS, fetchAllSheets, sheetTabKey } from "../src/utils/utils";
import { makeSyntheticDb } from "./helpers";

const STATS: FleetStats = {
  express: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
  mainline: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
};

const EXPRESS = FLEET_SHEETS[0];
const GONE = EXPRESS.gids[0];
const LIVE = EXPRESS.gids[2];
const OTHER = EXPRESS.gids[3];

const csvOf = (tails: string[]) =>
  ["Aircraft,Reg #,WiFi", ...tails.map((t) => `ERJ-175,${t},StrLnk`)].join("\n");

/** The live tab lists, less the express tabs named. The mainline workbook
 * reuses small gids, so it stays whole. */
const tabsWithout =
  (...gone: number[]) =>
  async (docId: string) =>
    FLEET_SHEETS.find((s) => s.docId === docId)
      ?.gids.filter((g) => docId !== EXPRESS.docId || !gone.includes(g))
      .map((gid) => ({ gid, name: String(gid) })) ?? null;

/** Each express tab's export: the tails given for it, an empty tab
 * otherwise, and a 503 for the gids listed as failing. Mainline tabs list
 * nothing. */
const exportsOf =
  (byGid: Record<number, string[]>, failing: number[] = []) =>
  async (doc: string, gid: number) => {
    if (doc !== EXPRESS.docId) return csvOf([]);
    if (failing.includes(gid)) throw new Error("HTTP error! Status: 503");
    return csvOf(byGid[gid] ?? []);
  };

const sheetWith =
  (
    fetchTabs: ReturnType<typeof tabsWithout>,
    fetchCsv: ReturnType<typeof exportsOf>
  ): typeof fetchAllSheets =>
  (opts = {}) =>
    fetchAllSheets({ ...opts, fetchTabs, fetchCsv });

const row = (gid: number, tail: string) => ({
  TailNumber: tail,
  Aircraft: "ERJ-175",
  WiFi: "StrLnk",
  sheet_gid: String(gid),
  sheet_type: "ERJ",
  fleet: "express" as const,
  OperatedBy: "SkyWest dba UAX",
});

/** Stored listings by tab, as the last accepted read left them. */
function seeded(byGid: Record<number, string[]>): Database {
  const db = makeSyntheticDb();
  const rows = Object.entries(byGid).flatMap(([gid, tails]) =>
    tails.map((t) => row(Number(gid), t))
  );
  expect(updateDatabase(db, 900, rows, STATS, "UA", [])).toBeNull();
  db.query("UPDATE starlink_planes SET DateFound = '2026-01-05' WHERE airline = 'UA'").run();
  return db;
}

const listedBy = (db: Database) => {
  const out: Record<string, string[]> = {};
  for (const r of db
    .query(
      "SELECT sheet_gid, TailNumber FROM starlink_planes WHERE airline = 'UA' AND sheet_gid != 'discovery' ORDER BY TailNumber"
    )
    .all() as { sheet_gid: string; TailNumber: string }[]) {
    out[r.sheet_gid] = [...(out[r.sheet_gid] ?? []), r.TailNumber];
  }
  return out;
};

const counted: Array<{ name: string; tags: Record<string, string | number> }> = [];
const takeBacks: string[][] = [];
const realIncrement = metrics.increment;
beforeEach(() => {
  metrics.increment = (name, tags) => {
    counted.push({ name, tags: tags ?? {} });
  };
});
afterEach(() => {
  metrics.increment = realIncrement;
  counted.length = 0;
  // A held tab's tails are never taken back.
  expect(takeBacks).toEqual([]);
  takeBacks.length = 0;
});

const neverTakesBack = async (_db: Database, tails: string[]) => {
  takeBacks.push(tails);
};

describe("a listed tab deleted upstream", () => {
  test("is held while the other tabs' new tails come in", async () => {
    const db = seeded({ [GONE]: ["N801SK", "N802SK"], [LIVE]: ["N811SK", "N812SK"] });

    const result = await runSheetScrape(
      db,
      sheetWith(tabsWithout(GONE), exportsOf({ [LIVE]: ["N811SK", "N812SK", "N813SK"] })),
      undefined,
      neverTakesBack
    );

    expect(result.outcome).toBe("success");
    expect(result.held).toBe(1);
    expect(listedBy(db)).toEqual({
      [String(GONE)]: ["N801SK", "N802SK"],
      [String(LIVE)]: ["N811SK", "N812SK", "N813SK"],
    });
    const kept = db
      .query("SELECT DateFound FROM starlink_planes WHERE TailNumber = 'N801SK'")
      .get() as { DateFound: string };
    expect(kept.DateFound).toBe("2026-01-05");
    db.close();
  });

  test("stays held on the next read, and says so each time", async () => {
    const db = seeded({ [GONE]: ["N801SK"], [LIVE]: ["N811SK"] });
    const read = sheetWith(tabsWithout(GONE), exportsOf({ [LIVE]: ["N811SK"] }));

    for (let hour = 0; hour < 2; hour++) {
      expect((await runSheetScrape(db, read, undefined, neverTakesBack)).held).toBe(1);
    }
    expect(listedBy(db)[String(GONE)]).toEqual(["N801SK"]);

    const held = counted.filter((c) => c.name === COUNTERS.SHEET_TAB_HELD);
    expect(held.length).toBe(2);
    for (const c of held) expect(c.tags).toEqual({ airline: "united", reason: "vanished" });
    const syncs = counted.filter(
      (c) => c.name === COUNTERS.SCRAPER_SYNC && c.tags.source === "sheet"
    );
    expect(syncs.map((c) => c.tags.status)).toEqual(["partial", "partial"]);
    db.close();
  });

  test("keeps the sheet fresh but the every-tab source failing, so a long hold alarms", async () => {
    const db = seeded({ [GONE]: ["N801SK"], [LIVE]: ["N811SK"] });
    await runSheetScrape(
      db,
      sheetWith(tabsWithout(GONE), exportsOf({ [LIVE]: ["N811SK", "N813SK"] })),
      undefined,
      neverTakesBack
    );
    expect(readSourceState(db, "sheet_scrape", "UA")?.lastSuccessAt).not.toBeNull();
    const tabs = readSourceState(db, "sheet_tabs", "UA");
    expect(tabs?.lastSuccessAt).toBeNull();
    expect(tabs?.lastFailureKind).toBe("partial");

    // Every tab read again: the every-tab source is good.
    await runSheetScrape(
      db,
      sheetWith(tabsWithout(), exportsOf({ [GONE]: ["N801SK"], [LIVE]: ["N811SK", "N813SK"] })),
      undefined,
      neverTakesBack
    );
    expect(readSourceState(db, "sheet_tabs", "UA")?.lastSuccessAt).not.toBeNull();
    db.close();
  });

  test("a tail that moved to a tab that was read is listed once, from that tab", async () => {
    const db = seeded({ [GONE]: ["N801SK", "N802SK"], [LIVE]: ["N811SK"] });
    await runSheetScrape(
      db,
      sheetWith(tabsWithout(GONE), exportsOf({ [LIVE]: ["N811SK", "N802SK"] })),
      undefined,
      neverTakesBack
    );
    expect(listedBy(db)).toEqual({
      [String(GONE)]: ["N801SK"],
      [String(LIVE)]: ["N802SK", "N811SK"],
    });
    const moved = db
      .query("SELECT DateFound FROM starlink_planes WHERE TailNumber = 'N802SK'")
      .all() as { DateFound: string }[];
    expect(moved).toEqual([{ DateFound: "2026-01-05" }]);
    db.close();
  });

  test("a deleted tab that listed nothing is still skipped without a hold", async () => {
    const result = await fetchAllSheets({
      fetchTabs: tabsWithout(GONE),
      fetchCsv: exportsOf({ [LIVE]: ["N811SK"] }),
    });
    expect(result.held).toEqual([]);
    expect(result.starlinkAircraft.map((a) => a.TailNumber)).toEqual(["N811SK"]);
  });
});

describe("a tab that fails to load", () => {
  test("is held while the other tabs' new tails come in", async () => {
    const db = seeded({ [LIVE]: ["N811SK", "N812SK"], [OTHER]: ["N821SK"] });
    const result = await runSheetScrape(
      db,
      sheetWith(tabsWithout(), exportsOf({ [OTHER]: ["N821SK", "N822SK"] }, [LIVE])),
      undefined,
      neverTakesBack
    );
    expect(result.outcome).toBe("success");
    expect(listedBy(db)).toEqual({
      [String(LIVE)]: ["N811SK", "N812SK"],
      [String(OTHER)]: ["N821SK", "N822SK"],
    });
    expect(counted.find((c) => c.name === COUNTERS.SHEET_TAB_HELD)?.tags.reason).toBe("failed");
    db.close();
  });

  test("a sign-in page in place of the export is a failed load, not an empty tab", async () => {
    const db = seeded({ [LIVE]: ["N811SK", "N812SK"], [OTHER]: ["N821SK"] });
    const exports = exportsOf({ [OTHER]: ["N821SK"] });
    const result = await runSheetScrape(
      db,
      sheetWith(tabsWithout(), async (doc, gid) =>
        doc === EXPRESS.docId && gid === LIVE
          ? "<!DOCTYPE html><html><body>Sign in</body></html>"
          : exports(doc, gid)
      ),
      undefined,
      neverTakesBack
    );
    expect(result.held).toBe(1);
    expect(listedBy(db)[String(LIVE)]).toEqual(["N811SK", "N812SK"]);
    db.close();
  });

  test("a deleted tab and a failing one together are both held", async () => {
    const result = await fetchAllSheets({
      listedTabs: new Set([sheetTabKey("express", GONE)]),
      fetchTabs: tabsWithout(GONE),
      fetchCsv: exportsOf({ [OTHER]: ["N821SK"] }, [LIVE]),
    });
    expect(result.held.map((h) => [h.gid, h.reason])).toEqual([
      [GONE, "vanished"],
      [LIVE, "failed"],
    ]);
    expect(result.starlinkAircraft.map((a) => a.TailNumber)).toEqual(["N821SK"]);
    expect(result.readTails.has("N821SK")).toBe(true);
  });
});

describe("what a hold never does", () => {
  test(`more than ${MAX_HELD_SHEET_TABS} unreadable tabs fail the read closed`, async () => {
    const failing = EXPRESS.gids.slice(0, MAX_HELD_SHEET_TABS + 1);
    await expect(
      fetchAllSheets({ fetchTabs: tabsWithout(), fetchCsv: exportsOf({}, [...failing]) })
    ).rejects.toThrow(/partial DELETE/);

    const db = seeded({ [LIVE]: ["N811SK"], [OTHER]: ["N821SK"] });
    const before = listedBy(db);
    const result = await runSheetScrape(
      db,
      sheetWith(tabsWithout(), exportsOf({ [OTHER]: ["N821SK", "N822SK"] }, [...failing])),
      undefined,
      neverTakesBack
    );
    expect(result.outcome).toBe("error");
    expect(listedBy(db)).toEqual(before);
    db.close();
  });

  test("so many deleted tabs at once fail before any tab is fetched", async () => {
    const gone = EXPRESS.gids.slice(0, MAX_HELD_SHEET_TABS + 1);
    let fetched = 0;
    await expect(
      fetchAllSheets({
        listedTabs: new Set(gone.map((g) => sheetTabKey("express", g))),
        fetchTabs: tabsWithout(...gone),
        fetchCsv: async () => {
          fetched++;
          return csvOf([]);
        },
      })
    ).rejects.toThrow(/more than the/);
    expect(fetched).toBe(0);
  });

  test("lets the other tabs, read nearly empty, past the floor", () => {
    const live = Array.from({ length: 30 }, (_, i) => `N8${String(i).padStart(2, "0")}SK`);
    const gone = Array.from({ length: 30 }, (_, i) => `N9${String(i).padStart(2, "0")}SK`);
    const db = seeded({ [GONE]: gone, [LIVE]: live });
    const before = listedBy(db);
    const hold = {
      tabs: [{ gid: String(GONE), fleet: "express" }],
      readTails: new Set(live.slice(0, 5)),
    };

    // Held rows don't count toward the read: 5 of the 30 rows it replaces.
    expect(
      updateDatabase(
        db,
        900,
        live.slice(0, 5).map((t) => row(LIVE, t)),
        STATS,
        "UA",
        [],
        [],
        hold
      )
    ).toMatch(/< 50% of existing 30/);
    expect(updateDatabase(db, 900, [], STATS, "UA", [], [], hold)).toBe("parsed 0 rows");
    expect(listedBy(db)).toEqual(before);
    db.close();
  });

  test("keeps a held tail's hangar note, replaces the notes of tails it read", () => {
    const db = seeded({ [GONE]: ["N801SK"], [LIVE]: ["N811SK", "N812SK"] });
    const hold = {
      tabs: [{ gid: String(GONE), fleet: "express" }],
      readTails: new Set(["N811SK", "N812SK"]),
    };
    const note = (tail: string, station: string) => ({
      tail,
      station,
      started: "2026-12-01",
      due_back: null,
      unsure: false,
    });
    const liveRows = [row(LIVE, "N811SK"), row(LIVE, "N812SK")];
    expect(
      updateDatabase(
        db,
        900,
        liveRows,
        STATS,
        "UA",
        [note("N801SK", "MCI"), note("N812SK", "TUL")],
        [],
        hold
      )
    ).toBeNull();

    const takenBack: string[] = [];
    expect(
      updateDatabase(db, 900, liveRows, STATS, "UA", [note("N811SK", "IAH")], takenBack, hold)
    ).toBeNull();
    expect(takenBack).toEqual([]);
    expect(listedBy(db)[String(GONE)]).toEqual(["N801SK"]);
    const notes = getSheetModNotes(db, "UA", "2026-12-02").map((n) => [n.tail, n.station]);
    expect(notes).toEqual([
      ["N801SK", "MCI"],
      ["N811SK", "IAH"],
    ]);
    db.close();
  });
});

describe("what a hold gives way to", () => {
  test("a held tail read on another tab without Starlink is taken back", () => {
    const db = seeded({ [GONE]: ["N801SK", "N802SK"], [LIVE]: ["N811SK"] });
    const takenBack: string[] = [];
    const refusal = updateDatabase(db, 900, [row(LIVE, "N811SK")], STATS, "UA", [], takenBack, {
      tabs: [{ gid: String(GONE), fleet: "express" }],
      readTails: new Set(["N811SK", "N802SK"]),
    });
    expect(refusal).toBeNull();
    expect(takenBack).toEqual(["N802SK"]);
    expect(listedBy(db)).toEqual({
      [String(GONE)]: ["N801SK"],
      [String(LIVE)]: ["N811SK"],
    });
    db.close();
  });

  test("a stored row with no fleet is held as express, not duplicated", () => {
    const db = seeded({ [GONE]: ["N801SK", "N802SK"], [LIVE]: ["N811SK"] });
    db.query(
      "UPDATE starlink_planes SET fleet = NULL WHERE TailNumber IN ('N801SK', 'N802SK')"
    ).run();
    const takenBack: string[] = [];
    updateDatabase(
      db,
      900,
      [row(LIVE, "N811SK"), row(LIVE, "N802SK")],
      STATS,
      "UA",
      [],
      takenBack,
      { tabs: [{ gid: String(GONE), fleet: "express" }], readTails: new Set(["N811SK", "N802SK"]) }
    );
    expect(takenBack).toEqual([]);
    expect(listedBy(db)).toEqual({
      [String(GONE)]: ["N801SK"],
      [String(LIVE)]: ["N802SK", "N811SK"],
    });
    db.close();
  });

  test("a deleted express tab is not held for the mainline tab that shares its gid", async () => {
    const shared = FLEET_SHEETS[1].gids.find((g) =>
      (EXPRESS.gids as readonly number[]).includes(g)
    );
    if (shared === undefined) throw new Error("the workbooks no longer share a gid");
    const exports = exportsOf({ [LIVE]: ["N811SK"] });
    const result = await fetchAllSheets({
      listedTabs: new Set([sheetTabKey("mainline", shared)]),
      fetchTabs: tabsWithout(shared),
      // The mainline tab still lists its tail; only the express one is gone.
      fetchCsv: async (doc, gid) =>
        doc !== EXPRESS.docId && gid === shared ? csvOf(["N37502"]) : exports(doc, gid),
    });
    expect(result.held).toEqual([]);
  });
});

describe("an export that is no tab's rows", () => {
  /** LIVE answers `body`; OTHER is read as usual. */
  const liveAnswers = (body: string) => {
    const exports = exportsOf({ [OTHER]: ["N821SK"] });
    return sheetWith(tabsWithout(), async (doc, gid) =>
      doc === EXPRESS.docId && gid === LIVE ? body : exports(doc, gid)
    );
  };

  test.each([
    ["an empty body", ""],
    ["a plain-text error", "Rate limit exceeded. Try again later."],
    ["a renamed tail column", "Aircraft,Registration,WiFi\nERJ-175,N811SK,StrLnk"],
    ["a renamed Wi-Fi column", "Aircraft,Reg #,Internet\nERJ-175,N811SK,StrLnk"],
  ])("%s is a failed load, held, not an empty tab", async (_what, body) => {
    const db = seeded({ [LIVE]: ["N811SK", "N812SK"], [OTHER]: ["N821SK"] });
    const result = await runSheetScrape(db, liveAnswers(body), undefined, neverTakesBack);
    expect(result.outcome).toBe("success");
    expect(result.held).toBe(1);
    expect(listedBy(db)[String(LIVE)]).toEqual(["N811SK", "N812SK"]);
    expect(counted.find((c) => c.name === COUNTERS.SHEET_TAB_HELD)?.tags.reason).toBe("failed");
    db.close();
  });

  test("a header row and nothing under it, on a tab listings cite, is a failed load", async () => {
    const db = seeded({ [LIVE]: ["N811SK", "N812SK"], [OTHER]: ["N821SK"] });
    const result = await runSheetScrape(db, liveAnswers(csvOf([])), undefined, neverTakesBack);
    expect(result.held).toBe(1);
    expect(listedBy(db)[String(LIVE)]).toEqual(["N811SK", "N812SK"]);
    db.close();
  });

  test("a header row alone, on a tab no listing cites, is an empty tab", async () => {
    const result = await fetchAllSheets({
      listedTabs: new Set([sheetTabKey("express", OTHER)]),
      fetchTabs: tabsWithout(),
      fetchCsv: exportsOf({ [OTHER]: ["N821SK"] }),
    });
    expect(result.held).toEqual([]);
  });

  test("every column the read needs is on every tab's header the fixtures use", async () => {
    const result = await fetchAllSheets({
      fetchTabs: tabsWithout(),
      fetchCsv: exportsOf({ [LIVE]: ["N811SK"] }),
    });
    expect(result.held).toEqual([]);
    expect(result.starlinkAircraft.map((a) => a.TailNumber)).toEqual(["N811SK"]);
  });
});

describe("a tab that fails partway through its rows", () => {
  test("adds none of its tails to the read, so none of its held rows is dropped", async () => {
    const db = seeded({ [LIVE]: ["N811SK", "N812SK"], [OTHER]: ["N821SK"] });
    const live = [
      "Aircraft,Reg #,WiFi,Status - Mod",
      "ERJ-175,N811SK,StrLnk,",
      "ERJ-175,N812SK,StrLnk,BOOM",
    ].join("\n");
    const exports = exportsOf({ [OTHER]: ["N821SK"] });
    const real = modNote.parseModNote;
    const spy = spyOn(modNote, "parseModNote").mockImplementation((cell, today) => {
      if (cell.note === "BOOM") throw new Error("a row the loop could not read");
      return real(cell, today);
    });
    try {
      const result = await runSheetScrape(
        db,
        sheetWith(tabsWithout(), async (doc, gid) =>
          doc === EXPRESS.docId && gid === LIVE ? live : exports(doc, gid)
        ),
        undefined,
        neverTakesBack
      );
      expect(spy).toHaveBeenCalled();
      expect(result.held).toBe(1);
      expect(listedBy(db)[String(LIVE)]).toEqual(["N811SK", "N812SK"]);
    } finally {
      spy.mockRestore();
    }
    db.close();
  });

  test("its rows reach no total, Starlink list, order or note", async () => {
    const spy = spyOn(modNote, "parseModNote").mockImplementation(() => {
      throw new Error("a row the loop could not read");
    });
    try {
      const result = await fetchAllSheets({
        fetchTabs: tabsWithout(),
        fetchCsv: async (doc, gid) =>
          doc === EXPRESS.docId && gid === LIVE
            ? "Aircraft,Reg #,AC #,WiFi\nERJ-175,N811SK,101,StrLnk"
            : csvOf([]),
      });
      expect(result.held).toEqual([{ gid: LIVE, fleet: "express", reason: "failed" }]);
      expect(result.readTails.size).toBe(0);
      expect(result.starlinkAircraft).toEqual([]);
      expect(result.sheetOrder).toEqual([]);
      expect(result.totalAircraftCount).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("a refused read", () => {
  test("counts no held tab: it read nothing in, so it held nothing", async () => {
    const live = Array.from({ length: 30 }, (_, i) => `N8${String(i).padStart(2, "0")}SK`);
    const db = seeded({ [GONE]: ["N901SK"], [LIVE]: live });
    const before = listedBy(db);
    const result = await runSheetScrape(
      db,
      sheetWith(tabsWithout(GONE), exportsOf({ [LIVE]: live.slice(0, 2) })),
      undefined,
      neverTakesBack
    );
    expect(result.outcome).toBe("refused");
    expect(listedBy(db)).toEqual(before);
    expect(counted.filter((c) => c.name === COUNTERS.SHEET_TAB_HELD)).toEqual([]);
    db.close();
  });
});
