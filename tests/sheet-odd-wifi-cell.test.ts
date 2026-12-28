/** An unrecognised WiFi cell is warned of in one short, printable line. */
import { expect, spyOn, test } from "bun:test";
import * as logger from "../src/utils/logger";
import { FLEET_SHEETS, fetchAllSheets } from "../src/utils/utils";

test("the warning for an odd cell is short and printable", async () => {
  const warned = spyOn(logger, "warn").mockImplementation(() => {});
  try {
    await fetchAllSheets({
      fetchTabs: async (doc) =>
        FLEET_SHEETS.filter((s) => s.docId === doc).flatMap((s) =>
          s.gids.map((gid) => ({ gid, name: "tab" }))
        ),
      fetchCsv: async (_doc, gid) =>
        gid === 13
          ? `Aircraft,Reg #,WiFi\nERJ-175,N102SY,SL \u202e${"x".repeat(5000)}`
          : "Aircraft,Reg #,WiFi\nx,N999ZZ,Viasat",
    });
    const lines = warned.mock.calls.map(([l]) => String(l)).filter((l) => l.includes("WiFi value"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^[\x20-\x7e]{1,300}$/);
  } finally {
    warned.mockRestore();
  }
});
