/**
 * A deploy starts the new container while the old one still serves and writes
 * to the same database file. A one-off step at boot has to wait its turn.
 */

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDatabase } from "../src/database/database";
import { addPlane, closeBrowser, openFileDb } from "./helpers";

const STEP = "schema:backfill_alaska_regional_operators";

// Another process, not a second handle here: migrate blocks this thread while
// it waits, so a holder in this process could never let go.
const HOLDER = `
  import { Database } from "bun:sqlite";
  const db = new Database(process.env.HELD_DB);
  db.exec("BEGIN IMMEDIATE");
  db.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('test:holder', 'done')");
  console.log("held");
  await Bun.sleep(1000);
  db.exec("COMMIT");
`;

test("a one-off boot step waits for another process's write instead of failing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "migrate-lock-"));
  const path = join(dir, "plane-data.sqlite");
  const seed = openFileDb(path);
  addPlane(seed, "N199SY", null, { airline: "AS" });
  seed.query("DELETE FROM meta WHERE key = ?").run(STEP);
  seed.close();

  const db = openDatabase(path);
  const holder = Bun.spawn([process.execPath, "-e", HOLDER], {
    env: { ...process.env, HELD_DB: path },
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    const { value } = await holder.stdout.getReader().read();
    expect(new TextDecoder().decode(value)).toContain("held");

    migrate(db);

    const meta = (key: string) => db.query("SELECT value FROM meta WHERE key = ?").get(key);
    expect(meta(STEP)).not.toBeNull();
    // The holder's write landed first, so the step did wait for it.
    expect(meta("test:holder")).toEqual({ value: "done" });
    expect(db.query("SELECT OperatedBy AS o FROM starlink_planes").get()).toEqual({
      o: "SkyWest Airlines",
    });
  } finally {
    holder.kill();
    await holder.exited;
    // Collects the child, which every test file that starts one has to do (helpers.ts).
    await closeBrowser(undefined);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
