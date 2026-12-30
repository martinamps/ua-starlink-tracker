// Pins the color-grid decode of per-tail install states: the legend-driven
// classification, the count-validation gate that keeps community color drift
// out of the DB, and the segment-scoped storage path.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeFleetMovements,
  getFleetProgressTails,
  getPipelineEvents,
  insertPipelineEvents,
  openDatabase,
  replaceFleetProgressTails,
} from "../src/database/database";
import {
  type GridCell,
  type StoredTailRow,
  diffPipelineEvents,
  parseProgressTailGrid,
  runFleetProgressTailsSync,
} from "../src/scripts/fleet-progress-tails";
import { makeSyntheticDb, openFileDb } from "./helpers";

const BLUE = "60,120,216"; // complete
const OFF_BLUE = "61,133,198"; // hand-picked "same" blue
const GREEN = "0,255,0"; // verification needed
const PINK = "244,204,204"; // in mod (no location)
const MLB = "102,102,102"; // an open mod line
const ILN = "182,215,168"; // a future mod line
const MYSTERY = "13,37,73"; // in no legend

const c = (v: string, bg = ""): GridCell => ({ v, bg });

// Mirrors the real tab shape: summary block with colored labels in column A,
// then the per-tail grid with the mod-location legend running down column A.
const MAINLINE_GRID: GridCell[][] = [
  [c("Type"), c("738"), c("739"), c("Totals"), c("Of Total")],
  [c("Total"), c("4"), c("3"), c("7"), c("100.0%")],
  [c("Starlink Complete", BLUE), c("1"), c("1"), c("2"), c("28.6%")],
  [c("Verification needed ", GREEN), c("1"), c("0"), c("1"), c("14.3%")],
  [c("In Mod", PINK), c("1"), c("1"), c("2"), c("28.6%")],
  [c("Updated ET"), c("8/31 1am"), c("8/31 1am"), c("")],
  [c(""), c("N76269", BLUE), c("N37281", MLB)],
  [c("Mod locations"), c("N87512", GREEN), c("N24519", PINK)],
  [c("MLB (DG3)", MLB), c("N33262", OFF_BLUE), c("N37282")],
  [c("Future locations??"), c("N14228")],
  [c("ILN (G3)", ILN), c("N79279", ILN)],
];

// The 2026-11-13 WB shape: its legend gives Verification needed and SAL (G1)
// the same green; 77W's rollup says 1 In Mod, 0 Verification, 788's the reverse.
const WIDEBODY_GRID: GridCell[][] = [
  [c("Type"), c("77W"), c("788"), c("Totals")],
  [c("In Mod", PINK), c("1"), c("0"), c("1")],
  [c("Verification needed", GREEN), c("0"), c("1"), c("1")],
  [c("SAL (G1)", GREEN)],
  [c("Future locations??")],
  [c("ILN (G3)", ILN)],
  [c(""), c("N2846U", GREEN), c("N28912", GREEN)],
];

describe("parseProgressTailGrid", () => {
  test("decodes states from the tab's own legend and keeps complete out of storage", () => {
    const parse = parseProgressTailGrid(MAINLINE_GRID, "mainline_nb");
    expect(parse.rejected).toEqual([]);
    const byTail = new Map(parse.rows.map((r) => [r.tail, r]));

    // MLB's color means "in mod at MLB"; the plain pink means in mod, line unknown.
    expect(byTail.get("N37281")).toMatchObject({ state: "in_mod", mod_location: "MLB" });
    expect(byTail.get("N24519")).toMatchObject({ state: "in_mod", mod_location: null });
    expect(byTail.get("N87512")).toMatchObject({ state: "verification_needed" });
    // A future-location color is queued, not in mod.
    expect(byTail.get("N79279")).toMatchObject({ state: "scheduled", mod_location: "ILN" });
    // Complete (exact blue or an editor's near-blue) is tallied for validation
    // but never stored; unpainted tails don't appear at all.
    expect(byTail.has("N76269")).toBe(false);
    expect(byTail.has("N33262")).toBe(false);
    expect(byTail.has("N37282")).toBe(false);
    expect(parse.rows).toHaveLength(4);
    expect(parse.rows.every((r) => r.sheet_updated === "8/31 1am")).toBe(true);
  });

  test("a color the legend doesn't know is reported, not guessed at", () => {
    const grid = MAINLINE_GRID.map((row) => [...row]);
    grid[8] = [c("MLB (DG3)", MLB), c("N33262", MYSTERY), c("N37282")];
    const parse = parseProgressTailGrid(grid, "mainline_nb");
    expect(parse.unknownColors).toEqual([{ color: MYSTERY, count: 1 }]);
    expect(parse.rows.some((r) => r.tail === "N33262")).toBe(false);
  });

  test("a color both Verification and a station use follows its column's rollup", () => {
    const parse = parseProgressTailGrid(WIDEBODY_GRID, "mainline_wb");
    const byTail = new Map(parse.rows.map((r) => [r.tail, r]));
    // 77W has In Mod room and no Verification room: the green is SAL.
    expect(byTail.get("N2846U")).toMatchObject({ state: "in_mod", mod_location: "SAL" });
    // 788 is the reverse: the same green is the state, with no station.
    expect(byTail.get("N28912")).toMatchObject({
      state: "verification_needed",
      mod_location: null,
    });
    expect(parse.heldOut).toEqual([]);
    expect(parse.rejected).toEqual([]);
  });

  test("a shared-color tail whose column fits both readings is held out, not guessed", () => {
    const grid = WIDEBODY_GRID.map((row) => [...row]);
    grid[2] = [c("Verification needed", GREEN), c("1"), c("1"), c("2")];
    const parse = parseProgressTailGrid(grid, "mainline_wb");
    expect(parse.rows.some((r) => r.tail === "N2846U")).toBe(false);
    expect(parse.heldOut).toEqual([{ tail: "N2846U", type_code: "77W", station: "SAL" }]);
  });

  test("a queued tail takes its column's In Mod room, so a shared-color tail is held out", () => {
    const grid = WIDEBODY_GRID.map((row) => [...row]);
    grid.push([c(""), c("N2847U", ILN)]);
    const parse = parseProgressTailGrid(grid, "mainline_wb");
    const byTail = new Map(parse.rows.map((r) => [r.tail, r]));
    expect(byTail.get("N2847U")).toMatchObject({ state: "scheduled", mod_location: "ILN" });
    expect(byTail.has("N2846U")).toBe(false);
    expect(parse.heldOut.map((h) => h.tail)).toEqual(["N2846U"]);
  });

  test("shared-color tails in one column get one answer, whatever their order", () => {
    for (const second of [0, 1]) {
      const grid = WIDEBODY_GRID.map((row) => [...row]);
      grid[6] = [c(""), c(second ? "N2847U" : "N2846U", GREEN), c("N28912", GREEN)];
      grid.push([c(""), c(second ? "N2846U" : "N2847U", GREEN)]);
      // One In Mod slot for two green tails: no reading covers both.
      const short = parseProgressTailGrid(grid, "mainline_wb");
      expect(short.heldOut.map((h) => h.tail).sort()).toEqual(["N2846U", "N2847U"]);
      // Two In Mod slots: both at SAL.
      grid[1] = [c("In Mod", PINK), c("2"), c("0"), c("2")];
      const room = parseProgressTailGrid(grid, "mainline_wb");
      const atSal = room.rows.filter((r) => r.mod_location === "SAL").map((r) => r.tail);
      expect(atSal.sort()).toEqual(["N2846U", "N2847U"]);
    }
  });

  test("without per-column rollup numbers a shared-color tail keeps the legend's state", () => {
    const grid = WIDEBODY_GRID.map((row) => [...row]);
    grid[1] = [c("In Mod", PINK), c(""), c(""), c("0")];
    grid[2] = [c("Verification needed", GREEN), c(""), c(""), c("2")];
    const parse = parseProgressTailGrid(grid, "mainline_wb");
    const byTail = new Map(parse.rows.map((r) => [r.tail, r]));
    expect(byTail.get("N2846U")).toMatchObject({ state: "verification_needed" });
    expect(parse.heldOut).toEqual([]);
  });

  test("a duplicated tail is only counted once", () => {
    const grid = MAINLINE_GRID.map((row) => [...row]);
    grid.push([c(""), c("N37281", MLB)]);
    const parse = parseProgressTailGrid(grid, "mainline_nb");
    expect(parse.rows.filter((r) => r.tail === "N37281")).toHaveLength(1);
    expect(parse.rejected).toEqual([]);
  });

  // The express tab reuses mainline's "W/O Starlink" yellow as its In Mod
  // label color, painting excluded airframes as false in-mod positives — the
  // count gate must drop the state (and scheduled with it) rather than serve it.
  test("a state whose color tally contradicts the summary rollup is dropped", () => {
    const YELLOW = "255,242,204";
    const grid: GridCell[][] = [
      [c("Type"), c("CRJ2"), c("Totals")],
      [c("Total (no Exit/Fltr)"), c("5"), c("5")],
      [c("Starlink", BLUE), c("0"), c("0")],
      [c("In Mod", YELLOW), c("0"), c("0")],
      [c("Updated EST"), c("6/14 1am")],
      [c(""), c("N920EV", YELLOW)],
      [c(""), c("N921EV", YELLOW)],
      [c(""), c("N922EV", YELLOW)],
      [c(""), c("N923EV", YELLOW)],
    ];
    const parse = parseProgressTailGrid(grid, "express");
    expect(parse.rows).toEqual([]);
    expect(parse.rejected).toContainEqual({ state: "in_mod", parsed: 4, expected: 0 });
  });

  test("a state missing from the summary block only passes when no tails claim it", () => {
    // No "Verification needed" summary row: green tails have nothing to
    // validate against and must be dropped.
    const grid: GridCell[][] = [
      [c("Type"), c("777"), c("Totals")],
      [c("Total"), c("2"), c("2")],
      [c("In Mod", PINK), c("1"), c("1")],
      [c(""), c("N78002", PINK)],
      [c(""), c("N78008", GREEN)],
    ];
    const parse = parseProgressTailGrid(grid, "mainline_wb");
    expect(parse.rows).toEqual([
      {
        segment: "mainline_wb",
        type_code: "777",
        tail: "N78002",
        state: "in_mod",
        mod_location: null,
        sheet_updated: null,
      },
    ]);
    expect(parse.rejected).toContainEqual({
      state: "verification_needed",
      parsed: 1,
      expected: null,
    });
  });

  // Live express legend (2026-09-20): In Mod and In Operation share the yellow,
  // the summary says 0 in mod, and 17 unequipped CRJs wear it.
  test("a legend color shared with In Operation is idle, not in mod", () => {
    const YELLOW = "255,242,204";
    const grid: GridCell[][] = [
      [c("Type"), c("CRJ2"), c("Totals")],
      [c("Total (no Exit/Fltr)"), c("3"), c("3")],
      [c("Starlink", BLUE), c("0"), c("0")],
      [c("In Mod", YELLOW), c("0"), c("0")],
      [c("In Operation", YELLOW), c("3"), c("3")],
      [c(""), c("N920EV", YELLOW)],
      [c(""), c("N921EV", YELLOW)],
      [c(""), c("N922EV", YELLOW)],
    ];
    const parse = parseProgressTailGrid(grid, "express");
    expect(parse).toMatchObject({ rows: [], rejected: [], unknownColors: [], heldOut: [] });
  });

  // Live mainline_nb (2026-09-20): the rollup's In Mod reconciles only when
  // tails at the "Future locations??" stations count as in mod.
  test("future-station tails become in_mod when only that matches the rollup", () => {
    const grid: GridCell[][] = [
      [c("Type"), c("739"), c("Totals")],
      [c("Total"), c("6"), c("6")],
      [c("In Mod", PINK), c("6"), c("6")],
      [c("Mod locations"), c("N37281", MLB)],
      [c("MLB (DG3)", MLB), c("N37282", MLB)],
      [c("Future locations??"), c("N79279", ILN)],
      [c("ILN (G3)", ILN), c("N79280", ILN)],
      [c(""), c("N79281", ILN)],
      [c(""), c("N79282", ILN)],
    ];
    const parse = parseProgressTailGrid(grid, "mainline_nb");
    expect(parse.rejected).toEqual([]);
    expect(parse.rows).toHaveLength(6);
    expect(parse.rows.every((r) => r.state === "in_mod")).toBe(true);
    expect(parse.rows.find((r) => r.tail === "N79279")?.mod_location).toBe("ILN");
  });

  test("the darker complete blues are complete, not unknown", () => {
    const grid = MAINLINE_GRID.map((row) => [...row]);
    grid[8] = [c("MLB (DG3)", MLB), c("N33262", "17,85,204"), c("N37282", "0,0,255")];
    const parse = parseProgressTailGrid(grid, "mainline_nb");
    expect(parse.unknownColors).toEqual([]);
    expect(parse.rows.some((r) => r.tail === "N33262" || r.tail === "N37282")).toBe(false);
  });

  test("returns nothing for a grid without a Totals header", () => {
    expect(parseProgressTailGrid([[c("nope")]], "express")).toMatchObject({ rows: [] });
  });
});

// The mainline tab of late Dec 2026 in small: `open` planes at MLB, and planes
// at stations that the legend still lists under "Future locations??". `inMod`
// is the total the volunteers typed.
const INT = "194,123,160"; // another future mod line
const openTails = (n: number) => Array.from({ length: n }, (_, i) => `N${37200 + i}`);
const futureTails = (n: number) => Array.from({ length: n }, (_, i) => `N${73200 + i}`);
const stationTab = (inMod: number, open: string[], future: string[], line = ILN): GridCell[][] => [
  [c("Type"), c("738"), c("Totals")],
  [c("In Mod", PINK), c(String(inMod)), c(String(inMod))],
  [c("Verification needed", GREEN), c("0"), c("0")],
  [c("Mod locations")],
  [c("MLB (DG3)", MLB)],
  [c("Future locations??")],
  [c("ILN (G3)", ILN)],
  [c("INT (M4)", INT)],
  ...open.map((tail) => [c(""), c(tail, MLB)]),
  // Both lines: ILN is stored without its name, INT with it.
  ...future.map((tail, i) => [c(""), c(tail, i % 2 ? INT : line)]),
];

describe("planes at a station the legend still calls future", () => {
  const statesOf = (grid: GridCell[][], stored: StoredTailRow[] = []) => {
    const parse = parseProgressTailGrid(grid, "mainline_nb", stored);
    expect(parse.rejected).toEqual([]);
    return new Map(parse.rows.map((r) => [r.tail, r.state]));
  };
  const queued = (states: Map<string, string>) =>
    [...states].filter(([, state]) => state === "scheduled").map(([tail]) => tail);
  const stored = (tail: string, mod_location: string | null): StoredTailRow => ({
    tail,
    state: "in_mod",
    mod_location,
  });

  test("8 of 31 and 9 of 32 read alike when the total counts them", () => {
    for (const n of [8, 9]) {
      const states = statesOf(stationTab(23 + n, openTails(23), futureTails(n)));
      expect(states.size).toBe(23 + n);
      expect(queued(states)).toEqual([]);
    }
  });

  test("a total that leaves them out keeps them queued, or sends them back", () => {
    const grid = stationTab(23, openTails(23), futureTails(4));
    expect(queued(statesOf(grid))).toEqual(futureTails(4));
    const before = futureTails(4).map((tail, i) => stored(tail, i % 2 ? "INT" : null));
    expect(queued(statesOf(grid, before))).toEqual(futureTails(4));
  });

  test("a total one off moves no plane that was in the shop there", () => {
    const [tail] = futureTails(1);
    const grid = stationTab(23, openTails(23), [tail]);
    expect(queued(statesOf(grid, [stored(tail, null)]))).toEqual([]);
    // Not in the shop before, or at another station: the total decides.
    expect(queued(statesOf(grid))).toEqual([tail]);
    expect(queued(statesOf(grid, [stored(tail, "MLB")]))).toEqual([tail]);
    expect(queued(statesOf(grid, [{ ...stored(tail, null), state: "scheduled" }]))).toEqual([tail]);
  });

  test("the total sends back three planes that stayed, not two", () => {
    for (const [n, back] of [
      [2, 0],
      [3, 3],
    ]) {
      const grid = stationTab(23, openTails(23), futureTails(n));
      const before = futureTails(n).map((tail, i) => stored(tail, i % 2 ? "INT" : null));
      expect(queued(statesOf(grid, before))).toHaveLength(back);
    }
  });
});

describe("fleet_progress_tails storage", () => {
  test("replace is segment-scoped and reads are airline-scoped", () => {
    const db = makeSyntheticDb();
    const parse = parseProgressTailGrid(MAINLINE_GRID, "mainline_nb");
    replaceFleetProgressTails(db, "UA", "mainline_nb", parse.rows);
    replaceFleetProgressTails(db, "UA", "mainline_nb", parse.rows); // idempotent
    replaceFleetProgressTails(db, "UA", "mainline_wb", [
      {
        segment: "mainline_wb",
        type_code: "777",
        tail: "N78002",
        state: "in_mod",
        mod_location: "HKG",
        sheet_updated: null,
      },
    ]);
    expect(getFleetProgressTails(db, "UA")).toHaveLength(parse.rows.length + 1);

    // A segment whose next read has no tail in the pipeline serves none.
    replaceFleetProgressTails(db, "UA", "mainline_nb", []);
    const remaining = getFleetProgressTails(db, "UA");
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ tail: "N78002", state: "in_mod", mod_location: "HKG" });
    expect(remaining[0].fetched_at).toBeGreaterThan(0);
    expect(getFleetProgressTails(db, "HA")).toEqual([]);
  });
});

describe("diffPipelineEvents", () => {
  const row = (
    tail: string,
    state: "in_mod" | "verification_needed" | "scheduled",
    loc: string | null = null
  ) => ({
    segment: "mainline_nb" as const,
    type_code: "738",
    tail,
    state,
    mod_location: loc,
    sheet_updated: null,
  });

  test("announces entries, install completions, and queue assignments", () => {
    const old = [row("N11111", "in_mod"), row("N22222", "in_mod"), row("N44444", "scheduled")];
    const next = [
      row("N11111", "in_mod", "MLB"), // unchanged state — silent
      row("N22222", "verification_needed"), // finished install
      row("N33333", "in_mod", "RFD"), // new arrival
      row("N44444", "in_mod", "ILN"), // queued tail reached its line
      row("N55555", "scheduled", "INT"), // newly queued
    ];
    const events = diffPipelineEvents(old, next, "mainline_nb");
    expect(events.map((e) => `${e.tail}:${e.event}`).sort()).toEqual([
      "N22222:to_verification",
      "N33333:entered_mod",
      "N44444:entered_mod",
      "N55555:queued",
    ]);
    expect(events.find((e) => e.tail === "N33333")?.mod_location).toBe("RFD");
  });

  test("an empty previous snapshot emits nothing (bootstrap)", () => {
    expect(diffPipelineEvents([], [row("N11111", "in_mod")], "mainline_nb")).toEqual([]);
  });
});

describe("pipeline_events storage + movements feed", () => {
  test("insert dedupes repeats within the window and the feed merges installs", () => {
    const db = makeSyntheticDb();
    const draft = {
      tail: "N33333",
      type_code: "738",
      segment: "mainline_nb",
      event: "entered_mod" as const,
      mod_location: "RFD",
    };
    expect(insertPipelineEvents(db, "UA", [draft])).toBe(1);
    expect(insertPipelineEvents(db, "UA", [draft])).toBe(0); // sheet flap — silent
    expect(getPipelineEvents(db, "UA")).toHaveLength(1);
    expect(getPipelineEvents(db, "HA")).toEqual([]);

    // A fresh confirmed install joins the feed alongside the sheet event.
    const today = new Date().toISOString().slice(0, 10);
    db.query(`
      INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
      VALUES ('737-924ER', 'Starlink', 'discovery', 'UA-mainline', ?, 'N44501', 'United Airlines', 'mainline', 'Starlink', 'UA')
    `).run(today);
    const movements = computeFleetMovements(db, ["UA"]);
    const kinds = new Map(movements.map((m) => [m.tail, m.kind]));
    expect(kinds.get("N33333")).toBe("entered_mod");
    expect(kinds.get("N44501")).toBe("confirmed");
    // Newest first, and every row carries a displayable date.
    const dates = movements.map((m) => m.date);
    expect([...dates].sort().reverse()).toEqual(dates);
    expect(dates.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))).toBe(true);
  });
});

describe("runFleetProgressTailsSync", () => {
  // Only the NB tab has data; a tail must not exist in two segments.
  const oneTab = (grid: GridCell[][]) => async (_doc: string, gid: number) =>
    gid === 96918390 ? grid : [[c("")]];

  // N37282 (unpainted) turns pink: it entered a mod line since yesterday.
  const changed = MAINLINE_GRID.map((row) =>
    row.map((cell) => (cell.v === "N37282" ? { ...cell, bg: PINK } : cell))
  );
  // Keep the summary honest: 738 column now has 2 in mod (3 total in Totals).
  changed[4] = [c("In Mod", PINK), c("1"), c("2"), c("3"), c("42.9%")];

  const stateOf = (db: Database, tail: string) =>
    getFleetProgressTails(db, "UA").find((r) => r.tail === tail)?.state;
  const announced = (db: Database) =>
    getPipelineEvents(db, "UA").map((e) => `${e.tail}:${e.event}`);

  /** Everything stored so far was stored `n` days earlier. */
  const daysPass = (db: Database, n: number) => {
    for (const [table, column] of [
      ["fleet_progress_tails", "fetched_at"],
      ["pipeline_last_seen", "seen_at"],
      ["pipeline_events", "observed_at"],
    ]) {
      db.query(`UPDATE ${table} SET ${column} = ${column} - ?`).run(n * 86400);
    }
  };

  test("writes validated rows from every sheet with an injected fetcher", async () => {
    const db = makeSyntheticDb();
    // Each tab needs its own tails — one airframe is never in two segments.
    let call = 0;
    const fetchGrid = async () => {
      const n = call++;
      return MAINLINE_GRID.map((row) =>
        row.map((cell) =>
          /^N\d{5}$/.test(cell.v) ? { ...cell, v: `N${n + 1}${cell.v.slice(2)}` } : cell
        )
      );
    };
    const result = await runFleetProgressTailsSync(db, fetchGrid, "test-key");
    expect(result.outcome).toBe("success");
    expect(result.rows).toBe(12);
    const stored = getFleetProgressTails(db, "UA");
    expect(new Set(stored.map((r) => r.segment))).toEqual(
      new Set(["mainline_nb", "mainline_wb", "express"])
    );
    expect(stored.every((r) => r.airline === "UA")).toBe(true);
  });

  test("second sync records transition events; the first (bootstrap) records none", async () => {
    const db = makeSyntheticDb();
    await runFleetProgressTailsSync(db, oneTab(MAINLINE_GRID), "test-key");
    expect(getPipelineEvents(db, "UA")).toEqual([]);

    await runFleetProgressTailsSync(db, oneTab(changed), "test-key");
    const events = getPipelineEvents(db, "UA");
    expect(events.some((e) => e.tail === "N37282" && e.event === "entered_mod")).toBe(true);
    // Unchanged tails re-announced nothing.
    expect(events.every((e) => e.tail === "N37282")).toBe(true);
  });

  test("no other write lands between a tail's new state and the event that tells of it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pipeline-events-"));
    const path = join(dir, "plane-data.sqlite");
    openFileDb(path).close();
    const db = openDatabase(path);
    // Doesn't wait: its write lands at once or is refused.
    const other = new Database(path);
    try {
      await runFleetProgressTailsSync(db, oneTab(MAINLINE_GRID), "test-key");

      const landed: boolean[] = [];
      const query = db.query.bind(db);
      db.query = ((sql: string) => {
        if (sql.includes("INSERT INTO pipeline_events")) {
          try {
            other.exec("INSERT INTO meta (key, value) VALUES ('test:between', 'done')");
            landed.push(true);
          } catch {
            landed.push(false);
          }
        }
        return query(sql);
      }) as typeof db.query;
      await runFleetProgressTailsSync(db, oneTab(changed), "test-key");

      expect(stateOf(db, "N37282")).toBe("in_mod");
      expect(announced(db)).toEqual(["N37282:entered_mod"]);
      expect(landed).toEqual([false]);
    } finally {
      other.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an event that could not be stored is told by the next read", async () => {
    const db = makeSyntheticDb();
    await runFleetProgressTailsSync(db, oneTab(MAINLINE_GRID), "test-key");
    db.exec(`CREATE TRIGGER refuse_events BEFORE INSERT ON pipeline_events
             BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    await runFleetProgressTailsSync(db, oneTab(changed), "test-key");
    expect(announced(db)).toEqual([]);

    db.exec("DROP TRIGGER refuse_events");
    await runFleetProgressTailsSync(db, oneTab(changed), "test-key");
    expect(stateOf(db, "N37282")).toBe("in_mod");
    expect(announced(db)).toEqual(["N37282:entered_mod"]);
  });

  // 27 to 29 Dec 2026: eight planes fell to "queued" for a day, and four of
  // them were told as new arrivals the day after.
  test("planes in the shop stay there from read to read, and only a new one is told", async () => {
    const db = makeSyntheticDb();
    const read = (grid: GridCell[][]) => runFleetProgressTailsSync(db, oneTab(grid), "test-key");
    const nine = futureTails(9);
    const eight = nine.slice(0, 8);

    await read(stationTab(32, openTails(24), eight));
    await read(stationTab(31, openTails(23), eight));
    expect(eight.map((tail) => stateOf(db, tail))).toEqual(eight.map(() => "in_mod"));
    await read(stationTab(32, openTails(23), nine));
    expect(nine.map((tail) => stateOf(db, tail))).toEqual(nine.map(() => "in_mod"));
    expect(announced(db)).toEqual([`${nine[8]}:entered_mod`]);
  });

  test("the last read's planes stay through a total that is short, whatever their station", async () => {
    const db = makeSyntheticDb();
    const read = (inMod: number) =>
      runFleetProgressTailsSync(
        db,
        oneTab(stationTab(inMod, openTails(23), futureTails(2))),
        "test-key"
      );
    for (const inMod of [25, 23, 25]) {
      await read(inMod);
      expect(futureTails(2).map((tail) => stateOf(db, tail))).toEqual(["in_mod", "in_mod"]);
    }
    expect(announced(db)).toEqual([]);
  });

  test("a plane that left the shop and is back months later is told again", async () => {
    const db = makeSyntheticDb();
    const read = (grid: GridCell[][]) => runFleetProgressTailsSync(db, oneTab(grid), "test-key");
    const [tail] = futureTails(1);
    await read(stationTab(23, openTails(23), []));
    await read(stationTab(24, openTails(23), [tail]));
    await read(stationTab(23, openTails(23), []));
    expect(stateOf(db, tail)).toBeUndefined();
    daysPass(db, 60);
    await read(stationTab(24, openTails(23), [tail]));
    expect(announced(db)).toEqual([`${tail}:entered_mod`, `${tail}:entered_mod`]);
  });

  test("a plane missing from one read is not told again, however long ago it came", async () => {
    const db = makeSyntheticDb();
    const read = (grid: GridCell[][]) => runFleetProgressTailsSync(db, oneTab(grid), "test-key");
    const [tail] = futureTails(1);
    const [verified] = openTails(24).slice(-1);
    const green = (grid: GridCell[][], bg = GREEN) => {
      grid[2] = [c("Verification needed", GREEN), c(bg ? "1" : "0"), c(bg ? "1" : "0")];
      return [...grid, [c(""), c(verified, bg)]];
    };
    await read(green(stationTab(23, openTails(23), []), ""));
    await read(green(stationTab(24, openTails(23), [tail])));
    const told = [`${tail}:entered_mod`, `${verified}:to_verification`].sort();
    expect(announced(db).sort()).toEqual(told);

    daysPass(db, 29);
    await read(green(stationTab(24, openTails(23), [tail])));
    await read(green(stationTab(23, openTails(23), []), ""));
    expect([stateOf(db, tail), stateOf(db, verified)]).toEqual([undefined, undefined]);
    daysPass(db, 29);
    await read(green(stationTab(24, openTails(23), [tail])));
    expect([stateOf(db, tail), stateOf(db, verified)]).toEqual(["in_mod", "verification_needed"]);
    expect(announced(db).sort()).toEqual(told);
  });

  describe("a read whose In Mod total is no number", () => {
    const total = (grid: GridCell[][], v = "") =>
      grid.map((row) => (row[0].v === "In Mod" ? [...row.slice(0, -1), c(v)] : row));
    const shop = [...openTails(23), ...futureTails(4)];
    const good = () => stationTab(27, openTails(23), futureTails(4));
    const start = async () => {
      const db = makeSyntheticDb();
      const read = (grid: GridCell[][]) => runFleetProgressTailsSync(db, oneTab(grid), "test-key");
      await read(good());
      return { db, read };
    };
    const inShop = (db: Database) =>
      getFleetProgressTails(db, "UA")
        .filter((r) => r.state === "in_mod")
        .map((r) => r.tail)
        .sort();

    for (const v of ["", "#REF!", "n/a"]) {
      test(`"${v}" moves no plane, and the next read tells none as new`, async () => {
        const { db, read } = await start();
        daysPass(db, 1);
        const before = getFleetProgressTails(db, "UA");
        await read(total(good(), v));
        // Kept as last read: the rows say themselves how old they are.
        expect(getFleetProgressTails(db, "UA")).toEqual(before);
        await read(good());
        expect(inShop(db)).toEqual(shop);
        expect(announced(db)).toEqual([]);
      });
    }

    test("still lets a plane go that the tab shows finished, or awaiting verification", async () => {
      const { db, read } = await start();
      const [done, awaiting] = shop;
      const moved = total(good()).map((row) =>
        row.map((x) => (x.v === done ? c(done, BLUE) : x.v === awaiting ? c(awaiting, GREEN) : x))
      );
      await read(moved);
      expect(stateOf(db, done)).toBeUndefined();
      expect(stateOf(db, awaiting)).toBe("verification_needed");
      expect(inShop(db)).toEqual(shop.slice(2));
      expect(announced(db)).toEqual([`${awaiting}:to_verification`]);
    });

    test("tells a plane that came meanwhile once, when a total counts it", async () => {
      const { db, read } = await start();
      const more = stationTab(28, openTails(24), futureTails(4));
      const tail = openTails(24)[23];
      await read(total(more));
      expect(announced(db)).toEqual([]);
      await read(more);
      await read(total(more));
      await read(more);
      expect(announced(db)).toEqual([`${tail}:entered_mod`]);
    });

    test("keeps no plane for more than 14 days, and tells none as new after that", async () => {
      const { db, read } = await start();
      daysPass(db, 13);
      await read(total(good()));
      expect(inShop(db)).toEqual(shop);
      daysPass(db, 2);
      await read(total(good()));
      expect(inShop(db)).toEqual([]);
      await read(good());
      expect(inShop(db)).toEqual(shop);
      expect(announced(db)).toEqual([]);
    });
  });

  test("skips without an API key and reports error when every fetch fails", async () => {
    const db = makeSyntheticDb();
    expect((await runFleetProgressTailsSync(db, async () => [], "")).outcome).toBe("skipped");
    const failing = async () => {
      throw new Error("HTTP 500");
    };
    expect((await runFleetProgressTailsSync(db, failing, "test-key")).outcome).toBe("error");
    expect(getFleetProgressTails(db, "UA")).toEqual([]);
  });
});
