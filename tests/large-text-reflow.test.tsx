/**
 * Things that once made a phone's page wider than its screen, held as markup:
 * a tooltip centered on a trigger that can sit near the right edge, and a pill
 * or a button that could not wrap at a large text size. Shapes, not values.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import { ButtonLink } from "../src/components/layout";
import { Pill } from "../src/components/ui/tone";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot } from "./helpers";

const ROOT = join(import.meta.dir, "..");
const HUB = SITES.airline.canonicalHost;

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

describe("the route comparison's tooltips", () => {
  const source = readFileSync(join(ROOT, "src/client/route-compare.ts"), "utf8");
  const shell = readFileSync(join(ROOT, "index.html"), "utf8");

  test("none is centered on its trigger: each is anchored to its row or flows left", () => {
    // A bubble centered on a trigger near the right edge ran past the screen,
    // and a hidden bubble still widens the page it overflows.
    const classes = [...source.matchAll(/\btip\(\s*"([^"]*)"/g)].map((m) => m[1]);
    expect(classes.length).toBeGreaterThan(0);
    for (const cls of classes) expect(cls).toMatch(/\btip-(row|l)\b/);
  });

  test("a row-anchored tooltip has a positioned row to anchor to", () => {
    expect(shell).toContain(".tip-row { position: static; }");
    const rows = [...source.matchAll(/<div class="([^"]*)">(?:<span>)?\$\{tip\("tip-row/g)];
    expect(rows.length).toBeGreaterThan(0);
    for (const [, cls] of rows) expect(cls).toMatch(/\brelative\b/);
  });
});

describe("a pill or a button that may wrap", () => {
  test("a pill keeps one line by default and drops the rule only when asked; a button always may wrap", () => {
    const plain = renderToStaticMarkup(<Pill tone="success">Installing</Pill>);
    const wraps = renderToStaticMarkup(
      <Pill tone="success" wrap>
        Installing
      </Pill>
    );
    expect(plain).toContain("whitespace-nowrap");
    expect(wraps).not.toContain("whitespace-nowrap");
    expect(wraps).toContain("max-w-full");

    // Every button: a label wider than a phone at a large font wrapped on
    // only the two that asked, and widened /chrome, /mcp and the 404 page.
    const button = renderToStaticMarkup(<ButtonLink href="/">Go</ButtonLink>);
    expect(button).not.toContain("whitespace-nowrap");
    expect(button).toContain("max-w-full");
  });

  test("an airline page's status row wraps, and its pill and its buttons can", async () => {
    for (const path of ["/airlines/alaska", "/airlines/hawaiian", "/airlines/delta"]) {
      const { status, text } = await bodyOf(app, path, HUB);
      expect(status).toBe(200);
      const main = text.slice(text.indexOf("<main"), text.indexOf("</main>"));
      const row = main.match(
        /<div class="([^"]*)"><(span|h2) class="[^"]*">(?:Rollout status|What they run instead)<\/\2>\s*<span class="([^"]*)"/
      );
      expect(row).not.toBeNull();
      expect(row?.[1]).toMatch(/\bflex-wrap\b/);
      expect(row?.[3]).not.toContain("whitespace-nowrap");
      for (const [tag] of main.matchAll(/<a [^>]*class="inline-flex cursor-pointer[^"]*"[^>]*>/g))
        expect(tag).not.toContain("whitespace-nowrap");
    }
  });
});

describe("the home page's by-type heading", () => {
  test("its link to the fleet page can drop under the heading", async () => {
    const { text } = await bodyOf(app, "/", SITES.united.canonicalHost);
    const at = text.indexOf('id="home-type-shares"');
    expect(at).toBeGreaterThan(-1);
    const head = text.slice(at, at + 400).match(/<div class="([^"]*)"><h2/);
    expect(head?.[1]).toMatch(/\bflex-wrap\b/);
  });
});
