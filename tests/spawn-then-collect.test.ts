/**
 * A test that starts a child process collects straight after it, through
 * closeBrowser (tests/helpers.ts has the why: Bun 1.3.13 closes the child's
 * pipe descriptors twice, and the second close can land on a later file's
 * snapshot handle). On 4 Dec 2026 CI failed 14 integration tests with "disk I/O
 * error" once; the one spawn of the suite without the collect then was
 * outbound-url's. A browser launch is closed through closeBrowser too, in a hook
 * with time enough for a slow close.
 *
 * Read from code alone: comments go with the transpiler, and the text of
 * strings, templates and regular expressions is blanked before the search.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

const ROOT = join(import.meta.dir, "..");
const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

const KEYWORDS_BEFORE_REGEX = new Set([
  "return",
  "typeof",
  "case",
  "do",
  "else",
  "in",
  "of",
  "void",
  "yield",
  "await",
  "delete",
  "instanceof",
  "new",
  "throw",
]);

/** The code with every literal's text replaced by spaces; same length, same lines. */
function codeOnly(js: string): string {
  const out = js.split("");
  const n = js.length;
  const blank = (from: number, to: number) => {
    for (let k = from; k < to && k < n; k++) if (out[k] !== "\n") out[k] = " ";
  };
  const templateDepths: number[] = [];
  let depth = 0;
  let prev = "";
  let word = "";

  // From just inside a template's text: blank to its end or its next ${.
  const template = (from: number): number => {
    let k = from;
    while (k < n) {
      if (js[k] === "\\") {
        k += 2;
        continue;
      }
      if (js[k] === "`") {
        blank(from, k);
        return k + 1;
      }
      if (js[k] === "$" && js[k + 1] === "{") {
        blank(from, k);
        templateDepths.push(depth);
        depth++;
        return k + 2;
      }
      k++;
    }
    blank(from, n);
    return n;
  };

  let i = 0;
  while (i < n) {
    const c = js[i];
    if (c === '"' || c === "'") {
      let k = i + 1;
      while (k < n && js[k] !== c && js[k] !== "\n") k += js[k] === "\\" ? 2 : 1;
      blank(i + 1, k);
      i = k + 1;
      prev = "a";
      word = "";
      continue;
    }
    if (c === "`") {
      i = template(i + 1);
      prev = "a";
      word = "";
      continue;
    }
    if (c === "/" && js[i + 1] === "/") {
      const k = js.indexOf("\n", i);
      blank(i, k === -1 ? n : k);
      i = k === -1 ? n : k;
      continue;
    }
    if (c === "/" && js[i + 1] === "*") {
      const k = js.indexOf("*/", i + 2);
      blank(i, k === -1 ? n : k + 2);
      i = k === -1 ? n : k + 2;
      continue;
    }
    if (
      c === "/" &&
      (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev) || KEYWORDS_BEFORE_REGEX.has(word))
    ) {
      let k = i + 1;
      let inClass = false;
      while (k < n && js[k] !== "\n") {
        if (js[k] === "\\") {
          k += 2;
          continue;
        }
        if (js[k] === "[") inClass = true;
        else if (js[k] === "]") inClass = false;
        else if (js[k] === "/" && !inClass) break;
        k++;
      }
      blank(i + 1, k);
      i = k + 1;
      while (i < n && /[a-z]/i.test(js[i])) i++;
      prev = "a";
      word = "";
      continue;
    }
    if (c === "{") depth++;
    if (c === "}") {
      depth--;
      if (templateDepths.length > 0 && templateDepths[templateDepths.length - 1] === depth) {
        templateDepths.pop();
        i = template(i + 1);
        prev = "a";
        word = "";
        continue;
      }
    }
    if (/[\w$]/.test(c)) word = /[\w$]/.test(prev) ? word + c : c;
    else if (!/\s/.test(c)) word = "";
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out.join("");
}

/** The innermost block around `at`: its opening and closing brace. */
function enclosingBlock(code: string, at: number): [number, number] {
  let open = -1;
  for (let k = at - 1, d = 0; k >= 0; k--) {
    if (code[k] === "}") d++;
    else if (code[k] === "{") {
      if (d === 0) {
        open = k;
        break;
      }
      d--;
    }
  }
  if (open === -1) return [-1, code.length];
  for (let k = open + 1, d = 0; k < code.length; k++) {
    if (code[k] === "{") d++;
    else if (code[k] === "}") {
      if (d === 0) return [open, k];
      d--;
    }
  }
  return [open, code.length];
}

const CHILD_PROCESS_CALL = /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*\(/g;
const BROWSER_LAUNCH =
  /\b(?:chromium|firefox|webkit)\s*\.\s*(?:launch|launchPersistentContext|launchServer)\s*\(/;
const COLLECT = /\bawait\s+closeBrowser\s*\(/;

interface SpawnReport {
  /** Each child-process start, as the code spells it. */
  spawns: string[];
  /** The starts with no `await closeBrowser(…)` after them in their own block. */
  uncollected: string[];
  /** A browser is launched and never closed through closeBrowser. */
  browserUnclosed: boolean;
}

function spawnReport(source: string, loader: "ts" | "tsx" = "ts"): SpawnReport {
  const transpiler = transpilers[loader];
  const js = transpiler.transformSync(source);
  const code = codeOnly(js);
  const imports = transpiler.scan(source).imports.map((i) => i.path);
  const patterns = [/\bBun\s*\.\s*(?:spawn|spawnSync)\s*\(/g, /\bBun\s*\.\s*\$\s*`/g];
  if (imports.includes("bun")) patterns.push(/(?<![\w$.])\$\s*`/g);
  if (imports.some((p) => p === "child_process" || p === "node:child_process")) {
    patterns.push(CHILD_PROCESS_CALL);
  }
  const spawns: string[] = [];
  const uncollected: string[] = [];
  for (const pattern of patterns) {
    for (const m of code.matchAll(pattern)) {
      const at = m.index ?? 0;
      const said = m[0].replace(/\s+/g, "");
      spawns.push(said);
      const [, close] = enclosingBlock(code, at);
      if (!COLLECT.test(code.slice(at + m[0].length, close))) uncollected.push(said);
    }
  }
  const browserUnclosed = BROWSER_LAUNCH.test(code) && !/\bcloseBrowser\s*\(/.test(code);
  return { spawns, uncollected, browserUnclosed };
}

/** The shortest wait a hook that closes a browser may set, in ms. */
const CLOSE_PATIENCE_MS = 30_000;
/** Written before this rule, in a pull request not yet merged (#905). */
const BEFORE_THE_RULE = new Set(["tests/typed-text-stays-out-in-browser.test.ts"]);

/**
 * The afterAll hooks that close a browser on less than CLOSE_PATIENCE_MS. With
 * no wait of its own a hook gets Bun's 5 seconds, and on 31 Dec 2026 a slow
 * close on CI failed a file whose every test had passed.
 */
function hurriedCloses(source: string, loader: "ts" | "tsx" = "ts"): number {
  const code = codeOnly(transpilers[loader].transformSync(source));
  let hurried = 0;
  for (const m of code.matchAll(/\bafterAll\s*\(/g)) {
    const from = m.index + m[0].length;
    let to = from;
    for (let d = 1; to < code.length; to++) {
      if (code[to] === "(") d++;
      else if (code[to] === ")" && --d === 0) break;
    }
    const hook = code.slice(from, to);
    const wait = Number(/,\s*([\d.e]+)\s*,?\s*$/.exec(hook)?.[1] ?? 0);
    if (/\bcloseBrowser\s*\(/.test(hook) && wait < CLOSE_PATIENCE_MS) hurried++;
  }
  return hurried;
}

describe("the rule's reader", () => {
  test("a spawn with no collect after it is caught", () => {
    const r = spawnReport(`
      test("x", () => {
        const child = Bun.spawnSync({ cmd: ["true"] });
        expect(child.exitCode).toBe(0);
      });`);
    expect(r.spawns).toEqual(["Bun.spawnSync("]);
    expect(r.uncollected).toEqual(["Bun.spawnSync("]);
  });

  test("the collect straight after the spawn, in the same block, passes", () => {
    const r = spawnReport(`
      import { closeBrowser } from "./helpers";
      test("x", async () => {
        const child = Bun.spawnSync({ cmd: ["true"] });
        const code = child.exitCode;
        await closeBrowser(undefined);
        expect(code).toBe(0);
      });`);
    expect(r.spawns).toEqual(["Bun.spawnSync("]);
    expect(r.uncollected).toEqual([]);
  });

  test("a collect before the spawn, or in another test, does not count", () => {
    const before = spawnReport(`
      test("x", async () => {
        await closeBrowser(undefined);
        const proc = Bun.spawn(["true"]);
        await proc.exited;
      });`);
    expect(before.uncollected).toEqual(["Bun.spawn("]);
    const elsewhere = spawnReport(`
      test("x", () => { Bun.spawnSync(["true"]); });
      test("y", async () => { await closeBrowser(undefined); });`);
    expect(elsewhere.uncollected).toEqual(["Bun.spawnSync("]);
  });

  test("comments, strings, templates and regular expressions are not spawns", () => {
    const r = spawnReport(`
      // Bun.spawnSync(["a"]) in a line comment
      /* Bun.spawn(["a"]) in a block comment */
      /** closeBrowser: Bun closes a spawned child's pipes twice. Bun.spawn( */
      const a = "Bun.spawnSync(['a'])";
      const b = 'Bun.spawn(["a"])';
      const c = \`Bun.spawnSync(\${a}) then Bun.spawn(\`;
      const d = /Bun\\.spawnSync\\(/;
      const e = [/Bun.spawn\\(/g, "x"];
      const g = /Bun.spawnSync(["a"])/;
      const h = () => { return /Bun.spawn(["b"])/i; };
      export function spawnLike(s: string) { return s.length; }
      const f = spawnLike("x");`);
    expect(r).toEqual({ spawns: [], uncollected: [], browserUnclosed: false });
  });

  test("code inside a template's ${…} is still read", () => {
    const r = spawnReport(`
      test("x", () => {
        const s = \`out: \${Bun.spawnSync(["true"]).stdout}\`;
      });`);
    expect(r.uncollected).toEqual(["Bun.spawnSync("]);
  });

  test("node's child_process and Bun's shell count as spawns", () => {
    const cp = spawnReport(`
      import { execSync, spawn } from "node:child_process";
      test("x", () => { execSync("true"); });
      test("y", async () => { spawn("true"); await closeBrowser(undefined); });`);
    expect(cp.spawns).toEqual(["execSync(", "spawn("]);
    expect(cp.uncollected).toEqual(["execSync("]);
    const shell = spawnReport(`
      import { $ } from "bun";
      test("x", async () => { await $\`true\`; });
      test("y", async () => { await Bun.$\`true\`; });`);
    expect(shell.uncollected).toEqual(["Bun.$`", "$`"]);
  });

  test("a browser launched and never closed through closeBrowser is caught", () => {
    const open = spawnReport(`
      import { chromium } from "playwright";
      let browser;
      beforeAll(async () => { browser = await chromium.launch(); });
      afterAll(() => browser.close());`);
    expect(open.browserUnclosed).toBe(true);
    const closed = spawnReport(`
      import { chromium } from "playwright";
      let browser;
      beforeAll(async () => { browser = await chromium.launch(); });
      afterAll(() => closeBrowser(browser));`);
    expect(closed.browserUnclosed).toBe(false);
  });

  test("a hook that closes a browser on Bun's own 5 seconds is caught", () => {
    const hook = (end: string) =>
      hurriedCloses(`afterAll(async () => {
        await closeBrowser(browser);
        server?.stop(true);
      }${end});`);
    expect(hook("")).toBe(1);
    expect(hook(", 5_000")).toBe(1);
    expect(hook(", 40_000")).toBe(0);
    expect(hurriedCloses("afterAll(() => closeBrowser(browser));")).toBe(1);
    expect(hurriedCloses("afterAll(() => db.close());")).toBe(0);
  });
});

describe("every test file that starts a child process collects after it", () => {
  async function scan(): Promise<Map<string, SpawnReport>> {
    const reports = new Map<string, SpawnReport>();
    for await (const file of new Glob("tests/**/*.{ts,tsx}").scan({ cwd: ROOT })) {
      const loader = file.endsWith(".tsx") ? "tsx" : "ts";
      reports.set(file, spawnReport(readFileSync(join(ROOT, file), "utf8"), loader));
    }
    return reports;
  }

  test("finds the suite's known spawns, so a blind reader cannot pass", async () => {
    const reports = await scan();
    expect(reports.get("tests/outbound-url.test.ts")?.spawns).toEqual(["Bun.spawnSync("]);
    expect(reports.get("tests/no-outside-hosts.test.ts")?.spawns).toEqual(["Bun.spawnSync("]);
    expect(reports.get("tests/helpers.ts")?.spawns).toEqual([]);
  });

  test("no spawn is left uncollected and no browser is closed another way", async () => {
    const faults: string[] = [];
    for (const [file, r] of await scan()) {
      for (const call of r.uncollected) {
        faults.push(`${file}: ${call}…) with no await closeBrowser(undefined) after it`);
      }
      if (r.browserUnclosed) faults.push(`${file}: a browser launched, never closeBrowser'd`);
    }
    expect(faults).toEqual([]);
  });

  test("every hook that closes a browser gives it time to close", async () => {
    const hurried: string[] = [];
    for await (const file of new Glob("tests/**/*.{ts,tsx}").scan({ cwd: ROOT })) {
      const source = readFileSync(join(ROOT, file), "utf8");
      if (BEFORE_THE_RULE.has(file)) continue;
      if (hurriedCloses(source, file.endsWith(".tsx") ? "tsx" : "ts") > 0) hurried.push(file);
    }
    expect(hurried.sort()).toEqual([]);
  });
});
