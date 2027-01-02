/**
 * One line at the end of a run that skipped browser tests, saying how many
 * and why. Loaded as a test preload (bunfig.toml), so its afterAll runs once,
 * after every file. Where files run beside each other (`bun run test`) it runs
 * after each of them, in each of Bun's processes, and prints what that process
 * has skipped so far whenever that has grown; Bun's own list of skipped tests
 * ends the run.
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
  /** What was printed last, so that it is not printed again after every file. */
  told: string;
}

const KEY = Symbol.for("ua-starlink-tracker.browser-skips");

function ledger(): Ledger {
  const g = globalThis as { [KEY]?: Ledger };
  g[KEY] ??= { files: [], stand_in: null, hooked: false, told: "" };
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
    const lines = skipSummary(book.files);
    const text = [
      ...(book.stand_in
        ? [`Chromium for browser tests: ${book.stand_in} (not the build Playwright pins).`]
        : []),
      ...(lines.length > 0 ? [`\n${lines.join("\n")}\n`] : []),
    ].join("\n");
    if (text === book.told) return;
    book.told = text;
    console.error(text);
  });
}
