/**
 * The Chromium the browser tests drive, and the record of a file that found
 * none.
 *
 * Playwright looks only for the build its own version pins (chromium-<rev>)
 * under PLAYWRIGHT_BROWSERS_PATH. A machine whose browsers came with another
 * Playwright has a chromium-<other rev> there and nothing at the pinned path,
 * so every browser test skipped on it. Any installed Chrome for Testing build
 * drives these pages, so the newest one found stands in.
 *
 * Order: EXTENSION_TEST_CHROMIUM, then Playwright's own build, then the newest
 * chromium-<rev> under PLAYWRIGHT_BROWSERS_PATH, /opt/pw-browsers or
 * ~/.cache/ms-playwright. In CI a file that finds none fails the run: CI
 * installs Playwright's browser, so a miss there is a broken install.
 */

import { describe as bunDescribe, test as bunTest } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { chromium } from "playwright";
import { type FileSkip, noteFileSkip, noteStandInChromium } from "./skipped-browser-tests";

const ROOT = join(import.meta.dir, "..");

/** Where each platform's Chrome for Testing keeps its binary inside chromium-<rev>. */
const BINARIES = [
  "chrome-linux64/chrome",
  "chrome-linux/chrome",
  "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  "chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
  "chrome-win64/chrome.exe",
  "chrome-win/chrome.exe",
];

export function browserFolders(env = process.env): string[] {
  const dirs = [
    env.PLAYWRIGHT_BROWSERS_PATH,
    "/opt/pw-browsers",
    join(homedir(), ".cache", "ms-playwright"),
  ];
  return [...new Set(dirs.filter((d): d is string => !!d))];
}

/** The newest chromium-<rev> build in any of these folders, or null. */
export function installedChromium(folders: string[]): string | null {
  let best: { rev: number; path: string } | null = null;
  for (const dir of folders) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const rev = /^chromium-(\d+)$/.exec(name)?.[1];
      if (!rev || (best && best.rev >= Number(rev))) continue;
      const bin = BINARIES.map((b) => join(dir, name, b)).find((p) => existsSync(p));
      if (bin) best = { rev: Number(rev), path: bin };
    }
  }
  return best?.path ?? null;
}

function playwrightOwn(): string | null {
  try {
    const own = chromium.executablePath();
    return existsSync(own) ? own : null;
  } catch {
    return null;
  }
}

function findChromium(): string | null {
  const named = process.env.EXTENSION_TEST_CHROMIUM;
  if (named) return named;
  const own = playwrightOwn();
  if (own) return own;
  const stand_in = installedChromium(browserFolders());
  if (stand_in) noteStandInChromium(stand_in);
  return stand_in;
}

const CHROMIUM = findChromium();

/** Why no Chromium was found, in words for the end-of-run line. */
function noChromium(): string {
  let pinned = "Playwright's pinned build";
  try {
    pinned = chromium.executablePath();
  } catch {}
  return `no Chromium: EXTENSION_TEST_CHROMIUM unset, nothing at ${pinned}, no chromium-* under ${browserFolders().join(", ")}`;
}

let current: FileSkip | null = null;
/** The record a test registers into while a skipped browser block's callback runs. */
let into: FileSkip | null = null;

/**
 * The Chromium for this file, or null after recording that its browser blocks
 * skip.
 */
export function chromiumFor(file: string, part = ""): string | null {
  if (!CHROMIUM) browserSkip(file, noChromium(), part);
  return CHROMIUM;
}

/**
 * Record that `file`'s browser blocks skip, for `reason`. In CI this throws
 * instead: a browser test that cannot run there is a broken install.
 */
export function browserSkip(file: string, reason: string, part = ""): void {
  const name = relative(ROOT, file);
  if (process.env.CI) throw new Error(`${name} cannot run its browser tests: ${reason}`);
  console.warn(`SKIPPED ${part ? `${part} of ` : ""}${name}: ${reason}.`);
  current = noteFileSkip(name, reason);
}

function within<A extends unknown[], R>(record: FileSkip | null, fn: (...a: A) => R) {
  return (...a: A): R => {
    const outer = into;
    into = record;
    try {
      return fn(...a);
    } finally {
      into = outer;
    }
  };
}

/**
 * A describe block that needs the browser: it runs when `runs` is truthy, and
 * otherwise skips and counts its tests into the file's skip record, which
 * browserSkip (or chromiumFor) has made earlier in the same file.
 */
export function browserDescribe(runs: unknown, name: string, fn: () => void): void {
  if (runs) describe(name, fn);
  else bunDescribe.skip(name, within(current, fn));
}

/**
 * bun:test's describe and test, for files with browser blocks. Bun runs a
 * nested block's callback after its parent's returns, so describe carries the
 * count along, and test counts what registers while it is set. Outside a
 * skipped browser block both are bun's own.
 */
/** describe.skipIf and the like check that `this` is bun's own, not the proxy. */
function own(target: object, key: string | symbol): unknown {
  const value = Reflect.get(target, key);
  return typeof value === "function" ? value.bind(target) : value;
}

export const describe = new Proxy(bunDescribe, {
  apply(target, self, [name, fn, ...rest]: unknown[]) {
    const body = typeof fn === "function" ? within(into, fn as () => void) : fn;
    return Reflect.apply(target, self, [name, body, ...rest]);
  },
  get: own,
});

export const test = new Proxy(bunTest, {
  apply(target, self, args: unknown[]) {
    if (into) into.tests++;
    return Reflect.apply(target, self, args);
  },
  get(target, key) {
    const value = own(target, key);
    if (key !== "each") return value;
    return (table: readonly unknown[]) => {
      const register = (value as typeof bunTest.each)(table as unknown[]);
      return (...args: Parameters<typeof register>) => {
        if (into) into.tests += table.length;
        return register(...args);
      };
    };
  },
});
