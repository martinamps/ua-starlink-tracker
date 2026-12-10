/**
 * One line at the end of a run that skipped browser tests, saying how many
 * and why. Loaded as a test preload (bunfig.toml), so its afterAll runs once,
 * after every file.
 *
 * Each browser file used to print its own SKIPPED line while it loaded, and
 * those scrolled away under ~8,000 passes: a machine whose only Chromium came
 * with another Playwright skipped ~120 browser tests on every run, and every
 * run still read green.
 */

import { afterAll } from "bun:test";

export interface FileSkip {
  file: string;
  reason: string;
  /** Tests registered inside the file's skipped browser blocks. */
  tests: number;
}

interface Ledger {
  files: FileSkip[];
  /** Set when a run drives a Chromium other than the build its Playwright pins. */
  stand_in: string | null;
  hooked: boolean;
}

const KEY = Symbol.for("ua-starlink-tracker.browser-skips");

function ledger(): Ledger {
  const g = globalThis as { [KEY]?: Ledger };
  g[KEY] ??= { files: [], stand_in: null, hooked: false };
  return g[KEY];
}

/**
 * The record for this file and reason, made on first use: every block a file
 * skips for the same reason counts into one record, and no file's blocks count
 * into another's.
 */
export function skipRecord(files: FileSkip[], file: string, reason: string): FileSkip {
  const found = files.find((s) => s.file === file && s.reason === reason);
  if (found) return found;
  const skip = { file, reason, tests: 0 };
  files.push(skip);
  return skip;
}

export function noteFileSkip(file: string, reason: string): FileSkip {
  return skipRecord(ledger().files, file, reason);
}

export function noteStandInChromium(path: string): void {
  ledger().stand_in = path;
}

export function skipSummary(skips: FileSkip[]): string[] {
  if (skips.length === 0) return [];
  const tests = skips.reduce((n, s) => n + s.tests, 0);
  const files = new Set(skips.map((s) => s.file)).size;
  const sorted = [...skips].sort(
    (a, b) => a.file.localeCompare(b.file) || a.reason.localeCompare(b.reason)
  );
  return [
    `!!! BROWSER TESTS SKIPPED: ${tests} browser test${tests === 1 ? "" : "s"} in ${files} file${files === 1 ? "" : "s"} did not run. Set EXTENSION_TEST_CHROMIUM to a Chrome binary, or run \`bun run install-browser\`; other reasons are given per file.`,
    ...sorted.map((s) => `    ${s.file}: ${s.tests} skipped (${s.reason})`),
  ];
}

const book = ledger();
if (!book.hooked) {
  book.hooked = true;
  afterAll(() => {
    if (book.stand_in) {
      console.error(
        `Chromium for browser tests: ${book.stand_in} (not the build Playwright pins).`
      );
    }
    const lines = skipSummary(book.files);
    if (lines.length > 0) console.error(`\n${lines.join("\n")}\n`);
  });
}
