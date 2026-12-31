import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Glob } from "bun";
import { chooseChromium, installedChromium, onCI } from "./browser";
import { type FileSkip, skipRecord, skipSummary } from "./skipped-browser-tests";

const ROOT = join(import.meta.dir, "..");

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

describe("telling a CI run from a local one", () => {
  test("GitHub Actions, or CI set to anything but false or 0", () => {
    expect(onCI({ GITHUB_ACTIONS: "true" })).toBe(true);
    expect(onCI({ CI: "true" })).toBe(true);
    expect(onCI({ CI: "1" })).toBe(true);
    expect(onCI({ CI: "false" })).toBe(false);
    expect(onCI({ CI: "0" })).toBe(false);
    expect(onCI({ CI: "" })).toBe(false);
  });

  test("a GitHub token alone is not CI: the cloud machines carry one", () => {
    expect(onCI({ GITHUB_TOKEN: "x" })).toBe(false);
  });
});

describe("choosing the Chromium", () => {
  const PINNED = "/pw/chromium-1255/chrome-linux64/chrome";
  const withStandIn = <T>(fn: (folder: string, bin: string) => T): T => {
    const folder = mkdtempSync(join(tmpdir(), "pw-choose-"));
    try {
      const bin = join(folder, "chromium-1243", "chrome-linux64", "chrome");
      mkdirSync(join(bin, ".."), { recursive: true });
      writeFileSync(bin, "");
      return fn(folder, bin);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  };

  test("a named binary wins, in CI too", () => {
    const env = { CI: "true", EXTENSION_TEST_CHROMIUM: "/named/chrome" };
    expect(chooseChromium(env, PINNED, false, [])).toEqual({
      path: "/named/chrome",
      standIn: false,
    });
  });

  test("Playwright's own build when it is installed", () => {
    for (const env of [{}, { CI: "true" }, { GITHUB_ACTIONS: "true" }]) {
      expect(chooseChromium(env, PINNED, true, [])).toEqual({ path: PINNED, standIn: false });
    }
  });

  test("off CI, an older installed build stands in for a missing pinned one", () => {
    withStandIn((folder, bin) => {
      expect(chooseChromium({}, PINNED, false, [folder])).toEqual({ path: bin, standIn: true });
    });
  });

  test("in CI, a missing pinned build fails loudly, even with an older one installed", () => {
    withStandIn((folder) => {
      for (const env of [{ CI: "true" }, { GITHUB_ACTIONS: "true" }]) {
        expect(() => chooseChromium(env, PINNED, false, [folder])).toThrow(
          `!!! BROWSER TESTS CANNOT RUN IN CI: Playwright's pinned Chromium is not installed (${PINNED})`
        );
      }
    });
  });
});

describe("files with browser blocks", () => {
  test("name their own file in every browserDescribe, so a skip is counted under it", () => {
    const dir = import.meta.dir;
    for (const f of new Glob("*.test.{ts,tsx}").scanSync(dir)) {
      const text = readFileSync(join(dir, f), "utf8");
      const blocks = text.match(/^browserDescribe\(/gm)?.length ?? 0;
      const named = text.match(/^browserDescribe\(\s*import\.meta\.path,/gm)?.length ?? 0;
      expect({ f, named }).toEqual({ f, named: blocks });
    }
  });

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

  test("one line with the total, then a line per file and reason, sorted by file", () => {
    const lines = skipSummary([
      { file: "tests/b.test.ts", reason: "no headless shell", tests: 2 },
      { file: "tests/a.test.ts", reason: "no Chromium", tests: 4 },
      { file: "tests/b.test.ts", reason: "running as the browser's own user", tests: 1 },
    ]);
    expect(lines[0]).toStartWith(
      "!!! BROWSER TESTS SKIPPED: 7 browser tests in 2 files did not run."
    );
    expect(lines.slice(1)).toEqual([
      "    tests/a.test.ts: 4 skipped (no Chromium)",
      "    tests/b.test.ts: 2 skipped (no headless shell)",
      "    tests/b.test.ts: 1 skipped (running as the browser's own user)",
    ]);
  });
});

describe("the skip record", () => {
  test("one per file and reason: a second block skipped for the same reason adds to it", () => {
    const files: FileSkip[] = [];
    skipRecord(files, "tests/a.test.ts", "no Chromium").tests += 3;
    skipRecord(files, "tests/a.test.ts", "no Chromium").tests += 2;
    expect(files).toEqual([{ file: "tests/a.test.ts", reason: "no Chromium", tests: 5 }]);
  });

  test("never another file's: each file and each reason keeps its own count", () => {
    const files: FileSkip[] = [];
    skipRecord(files, "tests/a.test.ts", "no Chromium").tests += 2;
    skipRecord(files, "tests/b.test.ts", "no Chromium").tests += 3;
    skipRecord(files, "tests/a.test.ts", "not Linux").tests += 1;
    expect(files).toEqual([
      { file: "tests/a.test.ts", reason: "no Chromium", tests: 2 },
      { file: "tests/b.test.ts", reason: "no Chromium", tests: 3 },
      { file: "tests/a.test.ts", reason: "not Linux", tests: 1 },
    ]);
  });
});

/**
 * Bun's expect(promise).resolves and .rejects run the event loop inside the
 * call until the promise settles, so callbacks queued during that wait overtake
 * those queued before it. Playwright passes every message between its two halves
 * by setImmediate and needs them in order: a response's "requestFinished" that
 * overtakes its "__create__" throws "Object with guid response@… was not bound
 * in the connection" into whichever test is running. `expect(await promise)`
 * waits in the ordinary queue.
 */
describe("waiting for a promise beside a browser", () => {
  const SPINS = /\.\s*(resolves|rejects)\b/;
  const DRIVES = /from\s+"(playwright[^"]*|\.\/browser)"/;

  test("no file that can drive one waits inside expect", async () => {
    const drivers: string[] = [];
    const spinning: string[] = [];
    for await (const file of new Glob("tests/**/*.{ts,tsx}").scan({ cwd: ROOT })) {
      const text = readFileSync(join(ROOT, file), "utf8");
      if (!DRIVES.test(text)) continue;
      drivers.push(file);
      if (file !== "tests/browser.test.ts" && SPINS.test(text)) spinning.push(file);
    }
    expect(drivers).toContain("tests/since-visit-in-browser.test.ts");
    expect(
      spinning,
      "write expect(await promise), or expect(await rejection(promise)) from ./browser"
    ).toEqual([]);
  });
});
