/**
 * What a search engine may show as the text under a result. On Bing, on
 * 4 Dec 2026, our home page's snippet was the menu ("Check a flight Route
 * planner Fleet Live routes…") and /routes' was the independence line. The
 * shell's chrome is marked `data-nosnippet`, on an element both engines
 * honour, and nothing a page answers with is.
 *
 * Shapes, on one page of each family of every site that shares the shell.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SITES } from "../src/airlines/registry";
import { independenceLine } from "../src/components/layout";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot } from "./helpers";

/** Google's documentation honours the attribute on these three and no other;
 * Bing's says any element. */
const HONOURED = new Set(["div", "span", "section"]);

type Range = { tag: string; open: string; start: number; end: number };

/** Every element that carries data-nosnippet, with where it opens and closes. */
function marked(html: string): Range[] {
  const ranges: Range[] = [];
  for (const m of html.matchAll(
    /<([a-z][a-z0-9-]*)\b[^>]*\sdata-nosnippet(?:=""|="[^"]*")?[^>]*>/g
  )) {
    const tag = m[1];
    const start = m.index;
    const steps = new RegExp(`<${tag}\\b[^>]*>|</${tag}>`, "g");
    steps.lastIndex = start + m[0].length;
    let depth = 1;
    let end = -1;
    for (let s = steps.exec(html); s; s = steps.exec(html)) {
      depth += s[0].startsWith("</") ? -1 : 1;
      if (depth === 0) {
        end = s.index + s[0].length;
        break;
      }
    }
    ranges.push({ tag, open: m[0], start, end });
  }
  return ranges;
}

const plain = (html: string) =>
  html
    .replace(/<!--.*?-->/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** One address of each family a site's own sitemap lists: "/fleet", a type
 * page, a tail page, a flight page, a route page and so on. */
function families(sitemap: string): Map<string, string> {
  const byFamily = new Map<string, string>();
  for (const m of sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)) {
    const path = new URL(m[1]).pathname;
    const parts = path.split("/").filter(Boolean);
    const family =
      parts.length === 0
        ? "/"
        : `/${parts[0]}${parts
            .slice(1)
            // A tail number is written in capitals, a type's slug is not.
            .map((p) => (/^[A-Z0-9-]+$/.test(p) && parts[0] === "fleet" ? "/{tail}" : "/*"))
            .join("")}`;
    if (!byFamily.has(family)) byFamily.set(family, path);
  }
  return byFamily;
}

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

const sites = Object.values(SITES);

describe("page chrome stays out of search snippets", () => {
  test("the three live sites are among those read", () => {
    const live = sites.filter((s) => s.live).map((s) => s.key);
    for (const key of [SITES.united.key, SITES.alaska.key, SITES.airline.key]) {
      expect(live).toContain(key);
    }
  });

  for (const site of sites) {
    test(`${site.key}: one page of each family marks the menu, the line and the footer, and no answer`, async () => {
      const host = site.canonicalHost;
      const sitemap = await bodyOf(app, "/sitemap.xml", host);
      expect(sitemap.status).toBe(200);
      const pages = families(sitemap.text);
      expect(pages.has("/")).toBe(true);
      // Families a sitemap leaves out, where the site has them, and a page that is not there.
      for (const extra of ["/embed", "/compare", "/chrome", "/mcp", "/no-such-page"]) {
        if (!pages.has(extra)) pages.set(extra, extra);
      }
      let read = 0;
      for (const [family, path] of pages) {
        const { status, text } = await bodyOf(app, path, host);
        if (status !== 200 && !(status === 404 && family === "/no-such-page")) continue;
        if (!text.includes('<main id="main"')) continue;
        read++;
        const where = `${host}${path}`;
        const ranges = marked(text);
        const inside = (at: number, end = at) => ranges.some((r) => r.start < at && end <= r.end);

        // Only on elements both engines honour, each one closed, and each
        // without a box of its own: its children lay out as they did.
        expect(ranges.length, where).toBeGreaterThan(0);
        for (const r of ranges) {
          expect(HONOURED.has(r.tag), `${where}: <${r.tag}>`).toBe(true);
          expect(r.end, where).toBeGreaterThan(r.start);
          expect(r.open, where).toBe('<div data-nosnippet="" class="contents">');
        }

        // The menu, whole.
        const nav = text.match(/<nav[^>]*aria-label="Primary"[^>]*>[\s\S]*?<\/nav>/);
        expect(nav, where).not.toBeNull();
        const navAt = text.indexOf(nav?.[0] as string);
        expect(inside(navAt, navAt + (nav?.[0].length as number)), `${where}: menu`).toBe(true);

        // The independence line.
        const line = text.match(/<p data-independence[^>]*>[\s\S]*?<\/p>/);
        expect(line, where).not.toBeNull();
        expect(plain(line?.[0] as string), where).toBe(independenceLine(site));
        const lineAt = text.indexOf(line?.[0] as string);
        expect(inside(lineAt, lineAt + (line?.[0].length as number)), `${where}: line`).toBe(true);

        // The skip link and the footer's links: chrome on every page too.
        expect(inside(text.indexOf('href="#main"')), `${where}: skip link`).toBe(true);
        const footerAt = text.indexOf("<footer");
        const footerEnd = text.indexOf("</footer>") + "</footer>".length;
        expect(footerAt, where).toBeGreaterThan(-1);
        expect(inside(footerAt, footerEnd), `${where}: footer`).toBe(true);

        // What the page answers with is all in <main>, and none of <main> is
        // marked: no marked element holds it, and it holds none.
        const mainAt = text.indexOf('<main id="main"');
        const mainEnd = text.indexOf("</main>") + "</main>".length;
        expect(mainEnd, where).toBeGreaterThan(mainAt);
        for (const r of ranges) {
          expect(r.end <= mainAt || r.start >= mainEnd, `${where}: marked inside main`).toBe(true);
        }
        const main = text.slice(mainAt, mainEnd);
        expect(main, where).not.toContain("data-nosnippet");
        // The heading, and the first words after it.
        const h1 = main.match(/<h1[\s>][\s\S]*?<\/h1>/);
        expect(h1, where).not.toBeNull();
        expect(plain(h1?.[0] as string).length, where).toBeGreaterThan(0);
        const afterHeading = main.slice(
          main.indexOf(h1?.[0] as string) + (h1?.[0].length as number)
        );
        expect(
          plain(afterHeading.replace(/<script[\s\S]*?<\/script>/g, " ")).length,
          where
        ).toBeGreaterThan(0);

        // The page as a whole stays open to snippets: only its chrome is held back.
        const robots = text.match(/<meta name="robots" content="([^"]*)"/)?.[1] ?? "";
        expect(robots, where).not.toContain("nosnippet");
        expect(text.match(/<head>[\s\S]*?<\/head>/)?.[0] ?? "", where).not.toContain(
          "data-nosnippet"
        );
      }
      // The home page, and for a live site most of its families.
      expect(read, host).toBeGreaterThanOrEqual(site.live ? 8 : 1);
    });
  }

  test("the wrapper's one class is compiled, so it draws no box", () => {
    const css = join(import.meta.dir, "..", "static", "tailwind.css");
    if (!existsSync(css)) throw new Error("missing static/tailwind.css: run `bun run build:css`");
    expect(readFileSync(css, "utf8")).toMatch(/\.contents\s*\{\s*display:\s*contents;?\s*\}/);
  });
});
