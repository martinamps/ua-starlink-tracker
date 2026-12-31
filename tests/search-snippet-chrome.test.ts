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
import { independenceLine, independenceSentence } from "../src/components/layout";
import { replaceStarlinkPrefixes } from "../src/database/database";
import { parseGeofeed } from "../src/scripts/starlink-geofeed";
import { createApp } from "../src/server/app";
import { bodyOf, makeSyntheticDb, openSnapshot } from "./helpers";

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

  test("the passenger banner, drawn for a visitor on a Starlink address, is outside every marked element", async () => {
    // The banner sits between the skip link's wrapper and the menu's, and is
    // drawn only for a visitor on a Starlink address: no sitemap page shows
    // it, so the test above passed with the banner marked.
    const host = SITES.united.canonicalHost;
    const db = makeSyntheticDb();
    replaceStarlinkPrefixes(db, parseGeofeed("74.244.242.0/24,US,US-IL,Chicago,\n"));
    const seen = createApp(db);
    const home = async (ip: string) =>
      (
        await seen.dispatch(
          new Request(`https://${host}/`, { headers: { host, "cf-connecting-ip": ip } })
        )
      ).text();
    expect(await home("203.0.113.9")).not.toContain('id="psgr-banner"');

    const text = await home("74.244.242.158");
    const open = text.match(/<section[^>]*\sid="psgr-banner"[^>]*>/);
    expect(open).not.toBeNull();
    const at = text.indexOf(open?.[0] as string);
    const steps = /<section\b[^>]*>|<\/section>/g;
    steps.lastIndex = at + (open?.[0].length as number);
    let depth = 1;
    let end = -1;
    for (let s = steps.exec(text); s && end < 0; s = steps.exec(text)) {
      depth += s[0].startsWith("</") ? -1 : 1;
      if (depth === 0) end = s.index + s[0].length;
    }
    expect(end).toBeGreaterThan(at);
    const banner = text.slice(at, end);
    expect(plain(banner)).toContain("How fast is the Wi-Fi on your flight?");

    // No marked element holds any of it, and it holds none.
    const ranges = marked(text);
    expect(ranges.length).toBeGreaterThanOrEqual(3);
    for (const r of ranges) {
      expect(r.end <= at || r.start >= end, `marked ${r.start}-${r.end} meets the banner`).toBe(
        true
      );
    }
    expect(open?.[0]).not.toContain("data-nosnippet");
    expect(banner).not.toContain("data-nosnippet");
    // It comes after the skip link's wrapper and before the menu's.
    expect(ranges[0].end).toBeLessThanOrEqual(at);
    expect(text.indexOf('aria-label="Primary"')).toBeGreaterThan(end);
    db.close();
  });

  test("/methodology says in its own text, unmarked, that the site is not the airline's", async () => {
    let read = 0;
    for (const site of sites) {
      const { status, text } = await bodyOf(app, "/methodology", site.canonicalHost);
      if (status !== 200) continue;
      read++;
      const where = `${site.canonicalHost}/methodology`;
      const sentence = independenceSentence(site);
      const mainAt = text.indexOf('<main id="main"');
      const mainEnd = text.indexOf("</main>");
      const main = plain(text.slice(mainAt, mainEnd));
      expect(main, where).toContain(sentence);
      const at = text.indexOf(sentence.replace(/&/g, "&amp;"));
      expect(at, where).toBeGreaterThan(mainAt);
      for (const r of marked(text)) {
        expect(r.end <= at || r.start >= at + sentence.length, where).toBe(true);
      }
      // No claim the marked line does not make: the same words, as a sentence.
      const line = independenceLine(site);
      const claims = line.match(/Not affiliated with (.*) or SpaceX\./)?.[1];
      expect(claims, where).toBeDefined();
      expect(sentence, where).toBe(
        `This site is independent, community-oriented and open source, and is not affiliated with ${claims} or SpaceX.`
      );
      expect(line, where).toStartWith("Independent, community-oriented and open source.");
    }
    // United's, at least, serves the page.
    expect(read).toBeGreaterThan(0);
    const united = await bodyOf(app, "/methodology", SITES.united.canonicalHost);
    expect(plain(united.text)).toContain("is not affiliated with United Airlines or SpaceX.");
  });

  test("the wrapper's one class is compiled, so it draws no box", () => {
    const css = join(import.meta.dir, "..", "static", "tailwind.css");
    if (!existsSync(css)) throw new Error("missing static/tailwind.css: run `bun run build:css`");
    expect(readFileSync(css, "utf8")).toMatch(/\.contents\s*\{\s*display:\s*contents;?\s*\}/);
  });
});
