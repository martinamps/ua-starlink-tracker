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

/** The record its skipped blocks count into. */
export function noteFileSkip(file: string, reason: string): FileSkip {
  const skip = { file, reason, tests: 0 };
  ledger().files.push(skip);
  return skip;
}

export function noteStandInChromium(path: string): void {
  ledger().stand_in = path;
}

export function skipSummary(files: FileSkip[]): string[] {
  if (files.length === 0) return [];
  const tests = files.reduce((n, s) => n + s.tests, 0);
  const reasons = [...new Set(files.map((s) => s.reason))];
  return [
    `!!! BROWSER TESTS SKIPPED: ${tests} browser tests in ${files.length} files did not run (${reasons.join("; ")}). Set EXTENSION_TEST_CHROMIUM to a Chrome binary, or run \`bun run install-browser\`.`,
    ...files.map((s) => `    ${s.file}: ${s.tests} skipped`),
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
