import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Glob } from "bun";
import { installedChromium } from "./browser";
import { skipSummary } from "./skipped-browser-tests";

describe("finding an installed Chromium", () => {
  const made = (dir: string, rev: number) => {
    const bin = join(dir, `chromium-${rev}`, "chrome-linux64", "chrome");
    mkdirSync(join(bin, ".."), { recursive: true });
    writeFileSync(bin, "");
    return bin;
  };

  test("takes the newest revision across folders, and passes over a folder that isn't there", () => {
    const a = mkdtempSync(join(tmpdir(), "pw-a-"));
    const b = mkdtempSync(join(tmpdir(), "pw-b-"));
    try {
      made(a, 1200);
      const newest = made(b, 1243);
      mkdirSync(join(a, "chromium-1300"));
      mkdirSync(join(a, "chromium_headless_shell-1400"));
      expect(installedChromium([join(a, "gone"), a, b])).toBe(newest);
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });

  test("none, where no folder holds a build", () => {
    const a = mkdtempSync(join(tmpdir(), "pw-none-"));
    try {
      expect(installedChromium([a])).toBeNull();
    } finally {
      rmSync(a, { recursive: true, force: true });
    }
  });
});

describe("files with browser blocks", () => {
  test("take describe and test from ./browser, so a skipped block's tests are counted", () => {
    const dir = import.meta.dir;
    const gated = [...new Glob("*.test.{ts,tsx}").scanSync(dir)].filter((f) =>
      /^browserDescribe\(/m.test(readFileSync(join(dir, f), "utf8"))
    );
    expect(gated.length).toBeGreaterThan(0);
    for (const f of gated) {
      const bun = /import \{([^}]*)\} from "bun:test"/.exec(readFileSync(join(dir, f), "utf8"));
      const fromBun = (bun?.[1] ?? "").split(",").map((n) => n.trim());
      expect({ f, fromBun: fromBun.filter((n) => n === "describe" || n === "test") }).toEqual({
        f,
        fromBun: [],
      });
    }
  });
});

describe("the end-of-run line", () => {
  test("nothing when nothing skipped", () => {
    expect(skipSummary([])).toEqual([]);
  });

  test("one line with the total and why, then a line per file", () => {
    const lines = skipSummary([
      { file: "tests/a.test.ts", reason: "no Chromium", tests: 4 },
      { file: "tests/b.test.ts", reason: "no headless shell", tests: 2 },
    ]);
    expect(lines[0]).toStartWith("!!! BROWSER TESTS SKIPPED: 6 browser tests in 2 files");
    expect(lines[0]).toContain("(no Chromium; no headless shell)");
    expect(lines.slice(1)).toEqual([
      "    tests/a.test.ts: 4 skipped",
      "    tests/b.test.ts: 2 skipped",
    ]);
  });
});
