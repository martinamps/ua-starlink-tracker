/** The row keys we set ourselves, through the real tab read and sheet job. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { runSheetScrape } from "../src/scripts/sheet-scrape";
import * as logger from "../src/utils/logger";
import { FLEET_SHEETS, fetchAllSheets } from "../src/utils/utils";
import { makeSyntheticDb } from "./helpers";

let quiet: Array<{ mockRestore(): void }> = [];
beforeEach(() => {
  quiet = [
    spyOn(logger, "warn").mockImplementation(() => {}),
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
  ];
});
afterEach(() => {
  for (const q of quiet) q.mockRestore();
});

const EXPRESS_GID = 13;

const honest = "Aircraft,Reg #,WiFi,Operated By\nERJ-175,N101SY,StrLnk,SkyWest dba UAX";
const run = (db: ReturnType<typeof makeSyntheticDb>, express: string) =>
  runSheetScrape(
    db,
    (opts) =>
      fetchAllSheets({
        ...opts,
        fetchTabs: async (doc) =>
          FLEET_SHEETS.filter((s) => s.docId === doc).flatMap((s) =>
            s.gids.map((gid) => ({ gid, name: "tab" }))
          ),
        fetchCsv: async (_doc, gid) =>
          gid === EXPRESS_GID
            ? express
            : `Aircraft,Reg #,WiFi\nx,N9${String(gid).slice(-2).padStart(2, "0")}ZZ,Viasat`,
      }),
    undefined,
    (async () => {}) as never
  );
const row = (db: ReturnType<typeof makeSyntheticDb>) =>
  db
    .query("SELECT aircraft, DateFound, sheet_subfleet FROM starlink_planes WHERE TailNumber = ?")
    .get("N101SY") as { aircraft: string; DateFound: string; sheet_subfleet: string | null };

test("the day a plane was first listed stays, whatever a DateFound column says", async () => {
  const db = makeSyntheticDb();
  await run(db, honest);
  db.query("UPDATE starlink_planes SET DateFound = '2026-11-03'").run();
  await run(
    db,
    "Aircraft,Reg #,WiFi,Operated By,DateFound\nERJ-175,N101SY,StrLnk,SkyWest dba UAX,2024-01-01"
  );
  expect(row(db).DateFound).toBe("2026-11-03");
  db.close();
});

test("a new plane is dated by us, whatever a DateFound column says", async () => {
  const db = makeSyntheticDb();
  await run(db, "Aircraft,Reg #,WiFi,DateFound\nERJ-175,N101SY,StrLnk,soon");
  expect(row(db).DateFound).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  db.close();
});

test("type and subfleet come from the tab, whatever columns the sheet has", async () => {
  const db = makeSyntheticDb();
  await run(
    db,
    "Aircraft,Reg #,WiFi,tab_aircraft,sheet_subfleet\n,N101SY,StrLnk,some text,some text"
  );
  expect(JSON.stringify(row(db))).not.toContain("some text");
  db.close();
});
