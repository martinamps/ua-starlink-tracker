/**
 * What a browser without color-mix() paints where the site writes a tint.
 *
 * Tailwind gives such a browser (Safari before 16.2) the whole colour in place
 * of `bg-accent/20`. The words on it are in that same colour, so on an iPhone
 * that ends at iOS 15 every main button was a blue block with nothing on it.
 * The last block of src/styles/tailwind.css gives each of those a dark surface
 * instead. This reads the compiled stylesheet and fails when a new tint is
 * missing from that block, unless it is listed here as one nobody writes on.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// `bun run build:css` writes it, and `bun run test` runs that first.
const css = readFileSync(join(import.meta.dir, "..", "static", "tailwind.css"), "utf8");

/** Tints that no text sits on, or whose whole colour is the page's own grey. */
const NOTHING_WRITTEN_ON_IT = new Set([
  ".bg-accent/30", // a segment of the home page's bar, split by a gap
  ".bg-accent/50", // the same bar
  ".bg-surface-elevated/50", // the head of the aircraft table, a grey
  ".bar-inmod", // a bar on the fleet page
  ".wifi-viasat", // an aircraft's square
]);

const HAS = "@supports (color:color-mix(in lab, red, red)){";
const HAS_NOT = "@supports not (color:color-mix(in lab, red, red)){";

/** The text of each block that opens with `head`, braces matched. */
function blocks(head: string): string[] {
  const out: string[] = [];
  for (let at = css.indexOf(head); at >= 0; at = css.indexOf(head, at + 1)) {
    const start = at + head.length;
    let end = start;
    for (let depth = 1; depth > 0; end++) {
      if (css[end] === "{") depth++;
      else if (css[end] === "}") depth--;
    }
    out.push(css.slice(start, end - 1));
  }
  return out;
}

function backgrounds(block: string): { selector: string; value: string }[] {
  return [...block.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, selectors, body]) => {
    const value = /(?:^|;)background(?:-color)?:([^;]+)/.exec(body)?.[1];
    if (!value) return [];
    return selectors
      .split(",")
      .map((s) => ({ selector: s.replaceAll("\\", "").replaceAll('"', "").trim(), value }));
  });
}

const tints = blocks(HAS)
  .flatMap(backgrounds)
  .filter((b) =>
    /^color-mix\(in \w+, ?var\(--color-[\w-]+\) [\d.]+%, ?transparent\)$/.test(b.value)
  );

test("the compiled stylesheet holds tints, and one block for browsers without them", () => {
  expect(tints.map((t) => t.selector)).toContain(".bg-accent/20");
  expect(blocks(HAS_NOT)).toHaveLength(1);
});

test("every tint that text sits on has a readable stand-in", () => {
  const covered = new Map(
    blocks(HAS_NOT)
      .flatMap(backgrounds)
      .map((b) => [b.selector, b.value])
  );
  const missing = tints
    .map((t) => t.selector)
    .filter((s) => !covered.has(s) && !NOTHING_WRITTEN_ON_IT.has(s));
  expect(missing).toEqual([]);
  for (const [selector, value] of covered) {
    expect([selector, value]).toEqual([
      selector,
      expect.stringMatching(/^var\(--color-(surface-elevated|accent-dim)\)$/),
    ]);
  }
});
