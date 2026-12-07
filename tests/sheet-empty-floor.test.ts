/**
 * The progress workbook is a volunteer's document, and Google can answer 200
 * with a grid that is not the tab: empty, cut above its header, or another
 * tab's. Such a read used to delete the tab's stored pipeline rows and write
 * none, so every plane on it lost its install state until the next good read.
 */
import type { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { getFleetProgressTails, getPipelineEvents } from "../src/database/database";
import {
  type GridCell,
  refreshPipelineAfterTakeBack,
  runFleetProgressTailsSync,
} from "../src/scripts/fleet-progress-tails";
import { makeSyntheticDb } from "./helpers";

const BLUE = "60,120,216";
const GREEN = "0,255,0";
const PINK = "244,204,204";
const NB_GID = 96918390;

const c = (v: string, bg = ""): GridCell => ({ v, bg });

const HEADER = [c("Type"), c("738"), c("739"), c("Totals")];

/** 738 holds one tail awaiting verification and one in mod; 739 one in mod. */
const GOOD: GridCell[][] = [
  HEADER,
  [c("Starlink Complete", BLUE), c("1"), c("0"), c("1")],
  [c("Verification needed", GREEN), c("1"), c("0"), c("1")],
  [c("In Mod", PINK), c("1"), c("1"), c("2")],
  [c("Updated ET"), c("11/29 1am"), c("11/29 1am"), c("")],
  [c(""), c("N76269", BLUE), c("N24519", PINK)],
  [c(""), c("N87512", GREEN), c("N37282")],
  [c(""), c("N14228", PINK)],
];
const STORED = ["N14228", "N24519", "N87512"];

/** Another fleet's progress tab: a sound grid with none of this tab's tails or types. */
const OTHER_TAB: GridCell[][] = [
  [c("Type"), c("77W"), c("Totals")],
  [c("In Mod", PINK), c("1"), c("1")],
  [c("Verification needed", GREEN), c("0"), c("0")],
  [c(""), c("N2846U", PINK)],
];

const UNREADABLE: GridCell[][] = [[c("")]];

/** Only the narrow-body tab answers with `grid`; the other two are quiet. */
const nbAnswers = (grid: GridCell[][]) => async (_doc: string, gid: number) =>
  gid === NB_GID ? grid : UNREADABLE;

const nbTails = (db: Database) =>
  getFleetProgressTails(db, "UA")
    .filter((r) => r.segment === "mainline_nb")
    .map((r) => r.tail)
    .sort();

async function seeded(): Promise<Database> {
  const db = makeSyntheticDb();
  await runFleetProgressTailsSync(db, nbAnswers(GOOD), "test-key");
  expect(nbTails(db)).toEqual(STORED);
  return db;
}

/** WARN lines the read logged, as parsed records. */
async function warningsOf(run: () => Promise<unknown>): Promise<Array<{ message: string }>> {
  const lines: Array<{ level: string; message: string }> = [];
  const spy = spyOn(console, "error").mockImplementation((line: unknown) => {
    try {
      lines.push(JSON.parse(String(line)));
    } catch {}
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return lines.filter((l) => l.level === "warn");
}

describe("an answer that is not the tab keeps the stored rows", () => {
  const odd: Array<[string, GridCell[][]]> = [
    ["an empty grid", []],
    ["a grid with no header row", GOOD.slice(1)],
    ["a header and no data rows", [HEADER]],
    ["a header and summary rows, no tail rows", GOOD.slice(0, 5)],
    ["a short answer for another tab", OTHER_TAB],
  ];
  for (const [name, grid] of odd) {
    test(name, async () => {
      const db = await seeded();
      const before = getFleetProgressTails(db, "UA");
      const eventsBefore = getPipelineEvents(db, "UA").length;

      let result: Awaited<ReturnType<typeof runFleetProgressTailsSync>> | undefined;
      const warnings = await warningsOf(async () => {
        result = await runFleetProgressTailsSync(db, nbAnswers(grid), "test-key");
      });

      expect(getFleetProgressTails(db, "UA")).toEqual(before);
      expect(getPipelineEvents(db, "UA").length).toBe(eventsBefore);
      expect(result?.outcome).not.toBe("success");
      const held = warnings.filter(
        (w) => w.message.includes("mainline_nb") && w.message.includes("kept")
      );
      expect(held.length).toBe(1);
      expect(held[0].message).toContain(`${STORED.length} stored rows`);
    });
  }
});

describe("a real change on the tab still lands", () => {
  test("one tail leaving the pipeline drops its row alone", async () => {
    const db = await seeded();
    // N24519 is repainted white and the rollup follows: 739 has nobody in mod.
    const grid = GOOD.map((row) => row.map((cell) => (cell.v === "N24519" ? c("N24519") : cell)));
    grid[3] = [c("In Mod", PINK), c("1"), c("0"), c("1")];
    const result = await runFleetProgressTailsSync(db, nbAnswers(grid), "test-key");
    expect(result.rows).toBe(2);
    expect(nbTails(db)).toEqual(["N14228", "N87512"]);
  });

  test("a tail deleted from the sheet outright drops its row", async () => {
    const db = await seeded();
    const grid = GOOD.map((row) => row.filter((cell) => cell.v !== "N24519"));
    grid[3] = [c("In Mod", PINK), c("1"), c("0"), c("1")];
    await runFleetProgressTailsSync(db, nbAnswers(grid), "test-key");
    expect(nbTails(db)).toEqual(["N14228", "N87512"]);
  });

  test("a tab whose planes are all finished empties", async () => {
    const db = await seeded();
    const grid = GOOD.map((row) =>
      row.map((cell) => (/^N\d/.test(cell.v) ? c(cell.v, BLUE) : cell))
    );
    grid[1] = [c("Starlink Complete", BLUE), c("3"), c("2"), c("5")];
    grid[2] = [c("Verification needed", GREEN), c("0"), c("0"), c("0")];
    grid[3] = [c("In Mod", PINK), c("0"), c("0"), c("0")];
    const result = await runFleetProgressTailsSync(db, nbAnswers(grid), "test-key");
    expect(result.rows).toBe(0);
    expect(nbTails(db)).toEqual([]);
  });

  test("a tab whose type columns were all renamed is still that tab", async () => {
    const db = await seeded();
    const grid = GOOD.map((row) => [...row]);
    grid[0] = [c("Type"), c("73H"), c("73J"), c("Totals")];
    await runFleetProgressTailsSync(db, nbAnswers(grid), "test-key");
    const rows = getFleetProgressTails(db, "UA").filter((r) => r.segment === "mainline_nb");
    expect(rows.map((r) => r.tail).sort()).toEqual(STORED);
    expect(new Set(rows.map((r) => r.type_code))).toEqual(new Set(["73H", "73J"]));
  });

  test("a first read into an empty table writes its rows", async () => {
    const db = makeSyntheticDb();
    await runFleetProgressTailsSync(db, nbAnswers(GOOD), "test-key");
    expect(nbTails(db)).toEqual(STORED);
  });
});

describe("a held read after a sheet take-back", () => {
  test("still drops the taken-back tail's row, and only that one", async () => {
    const db = await seeded();
    db.query("UPDATE fleet_progress_tails SET fetched_at = fetched_at - 3600").run();
    const dropped = await refreshPipelineAfterTakeBack(db, ["N87512"], (inner) =>
      runFleetProgressTailsSync(inner, nbAnswers([]), "test-key")
    );
    expect(dropped).toBe(1);
    expect(nbTails(db)).toEqual(["N14228", "N24519"]);
  });
});
