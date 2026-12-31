/**
 * The progress grid is read once a day, the fleet tabs every hour. When the
 * sheet takes a Starlink row back, the stored pipeline row for that tail was
 * read before the sheet changed its mind, and the tail page went on saying
 * "the community progress sheet lists N… as fitted with Starlink" until the
 * next daily read (N69840, 1 Dec 2026).
 */
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { buildTailPage } from "../src/api/tail-page";
import {
  getFleetProgressTails,
  insertPipelineEvents,
  replaceFleetProgressTails,
  updateDatabase,
} from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { getTailIndex, getTailRecord } from "../src/database/tails";
import { refreshPipelineAfterTakeBack } from "../src/scripts/fleet-progress-tails";
import { runSheetScrape } from "../src/scripts/sheet-scrape";
import type { FleetStats } from "../src/types";
import type { fetchAllSheets } from "../src/utils/utils";
import { addFleet, makeSyntheticDb } from "./helpers";

const STATS: FleetStats = {
  express: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
  mainline: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
};

const KEPT = ["N37501", "N37502", "N37503"];
const TAKEN_BACK = "N69840";
/** In the pipeline, never listed: a take-back of another tail leaves it be. */
const BYSTANDER = "N47524";

const sheetRow = (tail: string) => ({
  TailNumber: tail,
  Aircraft: "737-900",
  WiFi: "StrLnk",
  sheet_gid: "300",
  sheet_type: "739",
  fleet: "mainline" as const,
  OperatedBy: "United Airlines",
});

/** A row that isn't among `tails` is there, and names another system. */
const sheetOf = (tails: string[]) =>
  (async () => ({
    totalAircraftCount: 900,
    starlinkAircraft: tails.map(sheetRow),
    fleetStats: STATS,
    modNotes: [],
    sheetOrder: null,
    readTails: new Set([...KEPT, TAKEN_BACK]),
  })) as unknown as typeof fetchAllSheets;

const pipelineRow = (tail: string) => ({
  segment: "mainline_nb" as const,
  type_code: "739",
  tail,
  state: "verification_needed" as const,
  mod_location: null,
  sheet_updated: "11/29 1am",
});

/** The sheet lists the tail, the grid read marks it fitted, our check reads
 * Viasat. Rows are aged so a re-read in the same second still counts as later. */
function listedAndInPipeline(): Database {
  const db = makeSyntheticDb();
  for (const t of [...KEPT, TAKEN_BACK, BYSTANDER]) {
    addFleet(db, t, "negative", { verifiedWifi: "Viasat" });
  }
  expect(updateDatabase(db, 900, [...KEPT, TAKEN_BACK].map(sheetRow), STATS, "UA", [])).toBeNull();
  replaceFleetProgressTails(db, "UA", "mainline_nb", [
    pipelineRow(TAKEN_BACK),
    pipelineRow(BYSTANDER),
  ]);
  db.query("UPDATE fleet_progress_tails SET fetched_at = fetched_at - 3600").run();
  return db;
}

const pipelineTails = (db: Database) => getFleetProgressTails(db, "UA").map((r) => r.tail);

const tailPage = (db: Database, tail: string) => {
  const page = buildTailPage(AIRLINES.UA, createReaderFactory(db)("UA"), tail);
  if (!page) throw new Error(`no page for ${tail}`);
  return page;
};

describe("a tail the sheet took back", () => {
  test("is reported by the roster replace", () => {
    const db = listedAndInPipeline();
    const takenBack: string[] = [];
    expect(updateDatabase(db, 900, KEPT.map(sheetRow), STATS, "UA", [], takenBack)).toBeNull();
    expect(takenBack).toEqual([TAKEN_BACK]);

    const again: string[] = [];
    updateDatabase(db, 900, KEPT.map(sheetRow), STATS, "UA", [], again);
    expect(again).toEqual([]);
  });

  test("loses the pipeline row read before the take-back, on every reader", async () => {
    const db = listedAndInPipeline();
    expect(tailPage(db, TAKEN_BACK).answer).toContain("community");

    // No grid read lands (no key, or the tab failed): the old row must not stand.
    const result = await runSheetScrape(db, sheetOf(KEPT), undefined, (d, tails) =>
      refreshPipelineAfterTakeBack(d, tails, async () => {})
    );
    expect(result.outcome).toBe("success");

    expect(pipelineTails(db)).toEqual([BYSTANDER]);
    expect(getTailRecord(db, "UA", TAKEN_BACK)?.pipeline).toBeNull();
    const page = tailPage(db, TAKEN_BACK);
    expect(page.installStatus).toBeNull();
    expect(page.indexable).toBe(false);
    expect(`${page.answer} ${page.note ?? ""}`).not.toMatch(/sheet/i);
    expect(page.evidence.map((f) => f.label)).not.toContain("Install status");
    expect(getTailIndex(db, "UA").find((t) => t.tail === TAKEN_BACK)?.indexable).toBe(false);

    expect(tailPage(db, BYSTANDER).installStatus).not.toBeNull();
  });

  test("keeps the row when the grid, read again, still marks the tail", async () => {
    const db = listedAndInPipeline();
    await runSheetScrape(db, sheetOf(KEPT), undefined, (d, tails) =>
      refreshPipelineAfterTakeBack(d, tails, async (inner) => {
        replaceFleetProgressTails(inner, "UA", "mainline_nb", [
          pipelineRow(TAKEN_BACK),
          pipelineRow(BYSTANDER),
        ]);
      })
    );
    expect(pipelineTails(db).sort()).toEqual([BYSTANDER, TAKEN_BACK].sort());
    expect(tailPage(db, TAKEN_BACK).installStatus).not.toBeNull();
  });

  test("is not told as new when a later read marks it again", async () => {
    const db = listedAndInPipeline();
    await runSheetScrape(db, sheetOf(KEPT), undefined, (d, tails) =>
      refreshPipelineAfterTakeBack(d, tails, async () => {})
    );
    expect(pipelineTails(db)).toEqual([BYSTANDER]);
    const back = { tail: TAKEN_BACK, type_code: "738", segment: "mainline_nb", mod_location: null };
    expect(insertPipelineEvents(db, "UA", [{ ...back, event: "to_verification" }])).toBe(0);
    expect(insertPipelineEvents(db, "UA", [{ ...back, event: "entered_mod" }])).toBe(1);
  });

  test("a failed re-read drops the row and does not fail the scrape", async () => {
    const db = listedAndInPipeline();
    const result = await runSheetScrape(db, sheetOf(KEPT), undefined, (d, tails) =>
      refreshPipelineAfterTakeBack(d, tails, async () => {
        throw new Error("sheets grid HTTP 500");
      })
    );
    expect(result.outcome).toBe("success");
    expect(pipelineTails(db)).toEqual([BYSTANDER]);
  });

  test("a read with no take-back starts no grid read", async () => {
    const db = listedAndInPipeline();
    let calls = 0;
    await runSheetScrape(db, sheetOf([...KEPT, TAKEN_BACK]), undefined, async () => {
      calls++;
      return 0;
    });
    expect(calls).toBe(0);
    expect(pipelineTails(db).sort()).toEqual([BYSTANDER, TAKEN_BACK].sort());
  });
});
