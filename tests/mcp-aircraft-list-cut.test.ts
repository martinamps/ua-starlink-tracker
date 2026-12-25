/**
 * list_starlink_aircraft stops at its limit, 500 at most, while United has over
 * 800 equipped planes. An assistant looking for one tail read a plane left out
 * as one without Starlink, so a cut list says that it is cut.
 */

import { expect, test } from "bun:test";
import { createReaderFactory } from "../src/database/reader";
import { addPlane, makeSyntheticDb, mcpDirect, toolText } from "./helpers";

test("a cut aircraft list says a missing tail may still have Starlink; a whole one doesn't", async () => {
  const db = makeSyntheticDb();
  for (const tail of ["N901ZZ", "N902ZZ", "N903ZZ"]) addPlane(db, tail, "Starlink");
  const list = async (limit: number) =>
    toolText(
      await mcpDirect("UA", createReaderFactory(db), "tools/call", {
        name: "list_starlink_aircraft",
        arguments: { limit },
      })
    ).text;
  try {
    expect(await list(1)).toContain(
      "2 more are not shown: a tail missing from this list may still"
    );
    expect(await list(50)).not.toContain("not shown");
  } finally {
    db.close();
  }
});
