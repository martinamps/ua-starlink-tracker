/**
 * The Chromium the browser tests drive, and the record of every browser block
 * that skips.
 *
 * Playwright looks only for the build its own version pins (chromium-<rev>)
 * under PLAYWRIGHT_BROWSERS_PATH. A machine whose browsers came with another
 * Playwright has a chromium-<other rev> there and nothing at the pinned path,
 * so every browser test skipped on it. Any installed Chrome for Testing build
 * drives these pages, so off CI the newest one found stands in.
 *
 * Order: EXTENSION_TEST_CHROMIUM, then Playwright's own build, then (off CI
 * only) the newest chromium-<rev> under PLAYWRIGHT_BROWSERS_PATH,
 * /opt/pw-browsers or ~/.cache/ms-playwright. CI installs Playwright's own
 * build, so there a missing one fails the run before any test does, rather
 * than letting an older browser pass the flows; and any browser block that
 * would skip in CI fails too.
 */

import { describe as bunDescribe, test as bunTest } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { chromium } from "playwright";
import { type FileSkip, noteFileSkip, noteStandInChromium } from "./skipped-browser-tests";

type Env = Record<string, string | undefined>;

/** Why a browser block can't run here, or null when it can. */
export type WhyNot = string | null;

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

/**
 * A CI run, where a skipped or stand-in browser test would let the check pass
 * without the flows having run. GitHub sets GITHUB_ACTIONS; other CIs set CI.
 * A GITHUB_TOKEN alone is not CI: the cloud machines carry one.
 */
export function onCI(env: Env = process.env): boolean {
  if (env.GITHUB_ACTIONS === "true") return true;
  const ci = env.CI?.trim().toLowerCase();
  return !!ci && ci !== "false" && ci !== "0";
}

function playwrightPinned(): string | null {
  try {
    return chromium.executablePath();
  } catch {
    return null;
  }
}

interface ChromiumChoice {
  path: string | null;
  /** True when the path is a build other than the one Playwright pins. */
  standIn: boolean;
}

/**
 * Which Chromium the browser blocks drive. `pinned` is where Playwright's own
 * build lives (null if Playwright can't say), `pinnedThere` whether it is
 * installed. In CI a missing pinned build throws.
 */
export function chooseChromium(
  env: Env,
  pinned: string | null,
  pinnedThere: boolean,
  folders: string[]
): ChromiumChoice {
  if (env.EXTENSION_TEST_CHROMIUM) return { path: env.EXTENSION_TEST_CHROMIUM, standIn: false };
  if (pinned && pinnedThere) return { path: pinned, standIn: false };
  if (onCI(env)) {
    throw new Error(
      `!!! BROWSER TESTS CANNOT RUN IN CI: Playwright's pinned Chromium is not installed (${pinned ?? "Playwright gave no path"}). CI runs the browser tests only on that build, never on an older one found on the machine. Install it with \`playwright install chromium\` under the same PLAYWRIGHT_BROWSERS_PATH (${env.PLAYWRIGHT_BROWSERS_PATH ?? "unset"}).`
    );
  }
  const standIn = installedChromium(folders);
  return { path: standIn, standIn: !!standIn };
}

function findChromium(): string | null {
  const pinned = playwrightPinned();
  const choice = chooseChromium(
    process.env,
    pinned,
    !!pinned && existsSync(pinned),
    browserFolders()
  );
  if (choice.standIn && choice.path) noteStandInChromium(choice.path);
  return choice.path;
}

/** The Chromium the browser blocks launch, or null when none was found. */
export const CHROMIUM = findChromium();

/** Why the Chromium-gated browser blocks can't run here, or null when they can. */
export const NO_CHROMIUM: WhyNot = CHROMIUM
  ? null
  : `no Chromium: EXTENSION_TEST_CHROMIUM unset, nothing at ${playwrightPinned() ?? "Playwright's pinned path"}, no chromium-* under ${browserFolders().join(", ")}`;

/** The record a test registers into while a skipped browser block's callback runs. */
let into: FileSkip | null = null;

/**
 * Record that a browser block in `file` skips, for `reason`, and return the
 * record its tests count into. In CI this throws instead: CI is the check that
 * the browser flows ran.
 */
function browserSkip(file: string, reason: string, block: string): FileSkip {
  const name = relative(ROOT, file);
  if (onCI()) {
    throw new Error(`${name} cannot run its browser block "${block}" in CI: ${reason}`);
  }
  console.warn(`SKIPPED "${block}" in ${name}: ${reason}.`);
  return noteFileSkip(name, reason);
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
 * A describe block that needs the browser. `file` is the calling file
 * (import.meta.path), so its skip is counted under its own name; `whyNot` is
 * null when the block can run here, else the reason it skips, which the
 * end-of-run line prints beside the file.
 */
export function browserDescribe(file: string, whyNot: WhyNot, name: string, fn: () => void): void {
  if (whyNot === null) {
    describe(name, fn);
    return;
  }
  bunDescribe.skip(name, within(browserSkip(file, whyNot, name), fn));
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

/**
 * What a promise rejects with, or a small plain object when it doesn't. A page,
 * a response or a browser must not reach expect: printed by a failed test, one
 * is about 100 MB of log.
 */
export const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => ({ rejected: false }),
    (e) => e
  );
