/** A production start without its database stops, before it can make an empty one. */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, storedDatabaseMissing } from "../src/database/database";

const production = { NODE_ENV: "production" };
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "stored-database-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("storedDatabaseMissing", () => {
  test("a missing or empty file stops production, and nothing is made", () => {
    const missing = join(dir, "missing.sqlite");
    expect(storedDatabaseMissing(missing, production)).toBe(true);
    // A restart has to find it missing again.
    expect(existsSync(missing)).toBe(false);
    const empty = join(dir, "empty.sqlite");
    writeFileSync(empty, "");
    expect(storedDatabaseMissing(empty, production)).toBe(true);
  });

  test("a stored database starts", () => {
    const path = join(dir, "stored.sqlite");
    openDatabase(path).close();
    expect(storedDatabaseMissing(path, production)).toBe(false);
  });

  test("a first install, development and tests start without one", () => {
    const missing = join(dir, "missing.sqlite");
    expect(storedDatabaseMissing(missing, { ...production, NEW_DATABASE: "1" })).toBe(false);
    for (const env of [{}, { NODE_ENV: "development" }, { NODE_ENV: "test" }]) {
      expect(storedDatabaseMissing(missing, env)).toBe(false);
    }
  });

  // The server itself can't start in production mode outside its image.
  test("server.ts asks before it opens the database, and exits", () => {
    const src = readFileSync(join(import.meta.dir, "..", "server.ts"), "utf8");
    const asked = src.indexOf("if (storedDatabaseMissing())");
    const exits = src.indexOf("process.exit(1)", asked);
    expect(asked).toBeGreaterThan(-1);
    expect(exits).toBeGreaterThan(asked);
    expect(src.indexOf("const db = openDatabase()")).toBeGreaterThan(exits);
  });
});
