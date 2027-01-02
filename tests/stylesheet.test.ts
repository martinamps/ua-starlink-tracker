/**
 * Compiled-Tailwind invariants.
 *
 * Dropping the browser JIT traded "any class works at runtime" for "the CSS is
 * compiled from what the scanner can see in the sources". These tests pin the
 * two halves of that trade: pages must load exactly one same-origin, content-
 * hashed stylesheet and nothing third-party, and no class may reach the browser
 * that the compiler had no way to find.
 *
 * The page list comes from the live sitemap, so a branch that adds a page gets
 * covered without touching this file.
 */

import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import fs, {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SITES, analyticsOrigins } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot, req } from "./helpers";

const HOST = "unitedstarlinktracker.com";
const ROOT = join(import.meta.dir, "..");
// Analytics is the one sanctioned off-origin script. Read from the registry so
// self-hosting it (or dropping it) can't turn this into a false failure.
const ALLOWED_SCRIPT_ORIGINS = analyticsOrigins().scriptOrigins;

let app: ReturnType<typeof createApp>;

/** Everything Tailwind's `@source` directives scan (src/styles/tailwind.css). */
function scannedSources(): string {
  const parts: string[] = [readFileSync(join(ROOT, "index.html"), "utf8")];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(tsx?|css|html)$/.test(entry)) parts.push(readFileSync(full, "utf8"));
    }
  };
  walk(join(ROOT, "src"));
  return parts.join("\n");
}

const TENANT_HOSTS = Object.values(SITES)
  .filter((s) => s.live)
  .map((s) => s.canonicalHost);

/** Pages the sitemap leaves out but visitors still land on. */
const EXTRA_PATHS = ["/definitely-not-a-page"];

/** Classes that exist only for scripts to select on carry a js- prefix. */
const isJsHook = (token: string) => token.startsWith("js-");

/** One representative URL per top-level path shape the sitemap advertises. */
async function sitemapPageShapes(host = HOST): Promise<string[]> {
  const { status, text } = await bodyOf(app, "/sitemap.xml", host);
  expect(status).toBe(200);
  const paths = [...text.matchAll(/<loc>https?:\/\/[^/]+([^<]*)<\/loc>/g)].map((m) => m[1] || "/");
  expect(paths.length).toBeGreaterThan(0);
  const byShape = new Map<string, string>();
  for (const p of paths) {
    // /fleet/{slug} is its own template, not a /fleet variant.
    const shape = p.startsWith("/fleet/") ? "/fleet/*" : p.split("/").slice(0, 2).join("/") || "/";
    if (!byShape.has(shape)) byShape.set(shape, p);
  }
  return [...byShape.values()];
}

/** Class names any inline <style> in the response defines itself. */
function inlineStyleClasses(html: string): Set<string> {
  const out = new Set<string>();
  for (const block of html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) {
    for (const m of block[1].matchAll(/\.(-?[A-Za-z_][\w-]*)/g)) out.add(m[1]);
  }
  return out;
}

function classTokens(html: string): Set<string> {
  const out = new Set<string>();
  // React writes `[&::x]:hidden` as `[&amp;::x]:hidden`; the scanner and the
  // compiled CSS know only the source spelling.
  for (const m of html.matchAll(/\sclass="([^"]*)"/g)) {
    for (const t of m[1].replaceAll("&amp;", "&").split(/\s+/)) if (t) out.add(t);
  }
  return out;
}

async function stylesheetHref(): Promise<string> {
  const { text: home } = await bodyOf(app, "/", HOST);
  const href = home.match(/href="(\/static\/tailwind\.[a-z0-9]+\.css)"/)?.[1];
  expect(href).toBeTruthy();
  return href as string;
}

/** The stylesheet the pages actually link, fetched over the app the way a
 * browser would — not read off disk, so this pins what is delivered. */
async function servedCss(): Promise<string> {
  const res = await app.dispatch(req(await stylesheetHref(), HOST));
  expect(res.status).toBe(200);
  return await res.text();
}

/**
 * Points the app's reads of static/tailwind.css at a copy until `restore`. The
 * test files running beside this one draw their pages from the shared file, so
 * no test may write to it.
 */
function stylesheetOnACopy(): { css: string; restore: () => void } {
  const shared = join(ROOT, "static", "tailwind.css");
  const dir = mkdtempSync(join(tmpdir(), "stylesheet-"));
  const css = join(dir, "tailwind.css");
  writeFileSync(css, readFileSync(shared));
  const { statSync: stat, readFileSync: read } = fs;
  const at = (file: unknown) => (file === shared ? css : file);
  const spies = [
    spyOn(fs, "statSync").mockImplementation(((file: never, ...rest: never[]) =>
      stat(at(file) as never, ...rest)) as typeof fs.statSync),
    spyOn(fs, "readFileSync").mockImplementation(((file: never, ...rest: never[]) =>
      read(at(file) as never, ...rest)) as typeof fs.readFileSync),
  ];
  return {
    css,
    restore() {
      for (const spy of spies) spy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Tailwind escapes every character outside [A-Za-z0-9_-] in a class selector:
 * `md:grid-cols-3` → `.md\:grid-cols-3`, `w-1/2` → `.w-1\/2`,
 * `bg-[var(--color-accent)]` → `.bg-\[var\(--color-accent\)\]`. */
const escapedSelector = (token: string) => `.${token.replace(/[^A-Za-z0-9_-]/g, (c) => `\\${c}`)}`;

const SCALED = "(p|m|px|py|pt|pb|pl|pr|mx|my|mt|mb|gap|w|h|max-w|min-h|space-x|space-y|rounded)";
const STOCK_UTILITY = [
  new RegExp(`^${SCALED}-(\\d+(\\.5)?|auto|full|px)$`),
  /^(grid-cols|col-span|order|z)-\d+$/,
  /^(flex|grid|block|hidden|inline-flex|inline-block|relative|absolute|border|underline|uppercase|truncate|italic)$/,
  /^text-(xs|sm|base|lg|xl|[2-9]xl)$/,
  /^font-(bold|semibold|medium|normal|mono)$/,
  /^[a-z-]+-\[[^\]]+\]$/,
];

/**
 * Utilities Tailwind is guaranteed to emit when extraction works, recognised by
 * shape rather than from a hardcoded list — new markup widens the sample instead
 * of dating this file.
 *
 * Custom color and font names (text-primary, bg-accent/20, font-display) are
 * outside the set: they depend on the @theme mapping in src/styles/tailwind.css,
 * which "every rendered class emits a rule" covers.
 */
function isStockUtility(token: string): boolean {
  const bare = token.replace(/^(sm|md|lg|xl|2xl|hover|focus):/, "");
  return STOCK_UTILITY.some((re) => re.test(bare));
}

beforeAll(() => {
  app = createApp(openSnapshot());
});

describe("stylesheet delivery", () => {
  test("every page links exactly one same-origin, content-hashed stylesheet", async () => {
    for (const path of await sitemapPageShapes()) {
      const { status, text } = await bodyOf(app, path, HOST);
      expect(status).toBe(200);
      const links = [...text.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/g)].map((m) => m[0]);
      const local = links.filter((l) => l.includes("/static/tailwind."));
      expect({ path, count: local.length }).toEqual({ path, count: 1 });
      expect(local[0]).toMatch(/href="\/static\/tailwind\.[a-z0-9]+\.css"/);
    }
  });

  test("no page loads script or style from a third-party origin", async () => {
    for (const path of await sitemapPageShapes()) {
      const { text } = await bodyOf(app, path, HOST);
      const scriptSrcs = [...text.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
      const foreign = scriptSrcs.filter(
        (s) => /^https?:\/\//.test(s) && !ALLOWED_SCRIPT_ORIGINS.includes(new URL(s).origin)
      );
      expect({ path, foreign }).toEqual({ path, foreign: [] });
      expect(text).not.toContain("unpkg.com");
    }
  });

  test("the hashed URL serves immutable CSS and is content-addressed", async () => {
    const { text: home } = await bodyOf(app, "/", HOST);
    const href = home.match(/href="(\/static\/tailwind\.[a-z0-9]+\.css)"/)?.[1];
    expect(href).toBeTruthy();

    const res = await app.dispatch(req(href as string, HOST));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/css");
    expect(res.headers.get("Cache-Control")).toContain("immutable");
    const css = await res.text();
    expect(css.length).toBeGreaterThan(1000);
    expect(css).toContain("@layer");

    // A different fingerprint must not resolve — the URL names one build, so a
    // deploy can never be served the previous build's CSS from a cache.
    const stale = href?.replace(/tailwind\.[a-z0-9]+\./, "tailwind.deadbeef.");
    expect((await app.dispatch(req(stale as string, HOST))).status).toBe(404);
  });

  // A deploy runs two builds side by side for a moment, so a build is asked
  // for a fingerprint it never had. Stored for the dead-URL hour, that miss
  // would refuse the other build's stylesheet to everyone behind the same edge.
  test("a miss on a fingerprinted asset is never stored", async () => {
    const { text: home } = await bodyOf(app, "/", HOST);
    const css = home.match(/href="(\/static\/tailwind\.[a-z0-9]+\.css)"/)?.[1] as string;
    expect(css).toBeTruthy();
    const otherBuild = [
      css.replace(/tailwind\.[a-z0-9]+\./, "tailwind.1n21jyxlr3ot5."),
      "/static/airport-picker.1xdu1m88z8ihp.js",
      "/static/routes-map.deadbeef.svg",
    ];
    for (const path of otherBuild) {
      const res = await app.dispatch(req(path, HOST));
      expect({ path, status: res.status }).toEqual({ path, status: 404 });
      expect({ path, cache: res.headers.get("Cache-Control") }).toEqual({
        path,
        cache: "no-store",
      });
    }

    // Every other dead address under /static keeps the shared policy that
    // spares the origin a crawler's sweep.
    const swept = await app.dispatch(req("/static/$%7Bv(E.page)%7D", HOST));
    expect(swept.status).toBe(404);
    expect(swept.headers.get("Cache-Control")).toContain("s-maxage=3600");
  });

  test("web fonts are self-hosted, content-hashed and immutable", async () => {
    for (const path of ["/", "/definitely-not-a-page"]) {
      const res = await app.dispatch(req(path, HOST));
      const csp = res.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain("font-src 'self';");
      const html = await res.text();
      expect(html).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);

      const urls = new Set([...html.matchAll(/\/static\/fonts\/[\w.-]+\.woff2/g)].map((m) => m[0]));
      expect({ path, faces: urls.size }).toEqual({ path, faces: 2 });
      for (const url of urls) {
        const font = await app.dispatch(req(url, HOST));
        expect(font.status).toBe(200);
        expect(font.headers.get("Content-Type")).toBe("font/woff2");
        expect(font.headers.get("Cache-Control")).toContain("immutable");
        // The name's hash must match the bytes, or "immutable" would pin a stale file.
        const bytes = new Uint8Array(await font.arrayBuffer());
        const sha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
        expect(url).toContain(`.${sha.slice(0, 8)}.woff2`);
      }
    }
  });

  // `bun run dev` compiles the CSS in a different process from the `bun --watch`
  // server, and nothing sequences them: the server restarts on the source edit
  // while the compile is still debounced, so it routinely boots on the previous
  // build. A fingerprint captured once at boot would then serve the pre-edit CSS
  // until the *next* save — a new utility appearing one save late.
  test("outside production a recompile is served without a restart", async () => {
    const linked = await stylesheetHref();
    const { css, restore } = stylesheetOnACopy();
    try {
      const original = readFileSync(css);
      const before = await stylesheetHref();
      expect(before).toBe(linked);

      writeFileSync(css, `${original}\n.compiled-css-refresh-probe{color:red}\n`);
      const after = await stylesheetHref();
      expect(after).not.toBe(before);

      const fresh = await app.dispatch(req(after, HOST));
      expect(fresh.status).toBe(200);
      expect(await fresh.text()).toContain(".compiled-css-refresh-probe");

      // The superseded fingerprint stops resolving, so nothing can be handed
      // the build its markup no longer matches.
      expect((await app.dispatch(req(before, HOST))).status).toBe(404);

      writeFileSync(css, original);
      expect(await stylesheetHref()).toBe(before);
    } finally {
      restore();
    }
    expect(await stylesheetHref()).toBe(linked);
  });

  test("CSP allows no third-party script origin beyond analytics", async () => {
    const res = await app.dispatch(req("/", HOST));
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    expect(csp).not.toContain("unpkg.com");
    const scriptSrc = csp.match(/script-src ([^;]+)/)?.[1] ?? "";
    const remoteOrigins = scriptSrc.split(/\s+/).filter((s) => s.startsWith("http"));
    expect(remoteOrigins).toEqual(ALLOWED_SCRIPT_ORIGINS);
  });
});

describe("compiler coverage", () => {
  /**
   * The delivery tests above pass on a stylesheet that styles nothing: a build
   * scoped to no sources (`@import "tailwindcss" source(none)`) is 4,165 bytes
   * and contains `@layer`, clearing every length, hashing and CSP assertion
   * while every page renders unstyled. This is the assertion that fails on it —
   * a dropped `@source`, a broken extractor or a theme-only build all land here.
   */
  test("the served CSS carries rules for the utilities the pages render", async () => {
    const css = await servedCss();
    const sampled: string[] = [];
    const misses: string[] = [];
    for (const path of await sitemapPageShapes()) {
      const { text } = await bodyOf(app, path, HOST);
      const inline = inlineStyleClasses(text);
      const stock = [...classTokens(text)].filter((t) => !inline.has(t) && isStockUtility(t));
      // An empty sample would make the miss check vacuous, and a page that
      // renders no stock utility at all is itself the regression.
      expect({ path, sampledUtilities: stock.length > 0 }).toEqual({
        path,
        sampledUtilities: true,
      });
      sampled.push(...stock);
      for (const t of stock) {
        if (!css.includes(escapedSelector(t))) misses.push(`${path}: ${t}`);
      }
    }
    expect(misses).toEqual([]);

    // Three compilation paths that break independently — plain utilities,
    // responsive variants, arbitrary values — must each stay in the sample, or
    // shrinking markup could quietly narrow what the check above proves.
    expect({
      plain: sampled.some((t) => !t.includes(":") && !t.includes("[")),
      variant: sampled.some((t) => /^(sm|md|lg|xl|2xl):/.test(t)),
      arbitrary: sampled.some((t) => t.includes("[")),
    }).toEqual({ plain: true, variant: true, arbitrary: true });
  });

  /**
   * A class can be scanned and still style nothing: `hover:text-accent` sat in
   * forty buttons for months emitting no rule, because the color it names was
   * never a Tailwind token. Every rendered class must resolve to a rule in the
   * compiled CSS, in index.html's own <style>, or in the page's inline <style>
   * — or be one of the named behaviour hooks below that scripts select on.
   */
  test("every rendered class emits a rule", async () => {
    const css = await servedCss();
    const shell = inlineStyleClasses(readFileSync(join(ROOT, "index.html"), "utf8"));
    const hasRule = (token: string) => {
      const sel = escapedSelector(token);
      for (let i = css.indexOf(sel); i >= 0; i = css.indexOf(sel, i + 1)) {
        if (!/[\w\\-]/.test(css[i + sel.length] ?? "")) return true;
      }
      return false;
    };
    const misses = new Set<string>();
    for (const host of TENANT_HOSTS) {
      for (const path of [...(await sitemapPageShapes(host)), ...EXTRA_PATHS]) {
        const { text } = await bodyOf(app, path, host);
        const local = inlineStyleClasses(text);
        // Markup a script builds at runtime is checked by the scanner test, not here.
        const markup = text.replace(/<script[^>]*>[\s\S]*?<\/script>/g, "");
        for (const token of classTokens(markup)) {
          if (isJsHook(token) || shell.has(token) || local.has(token)) continue;
          if (!hasRule(token)) misses.add(`${host}${path}: ${token}`);
        }
      }
    }
    expect([...misses]).toEqual([]);
  });

  test("no rendered class is invisible to the source scanner", async () => {
    const sources = scannedSources();
    const misses: string[] = [];
    // The pages share most of their classes: the 7 MB of source are searched
    // once for each class, not again on every page.
    const scanned = new Map<string, boolean>();
    const isScanned = (token: string) => {
      const known = scanned.get(token) ?? sources.includes(token);
      scanned.set(token, known);
      return known;
    };
    for (const path of await sitemapPageShapes()) {
      const { text } = await bodyOf(app, path, HOST);
      const local = inlineStyleClasses(text);
      for (const token of classTokens(text)) {
        // A class is safe if Tailwind's scanner can find it verbatim in a file
        // it reads, or if the page ships its own rule for it. A class built at
        // runtime (`text-${x}-500`) satisfies neither and would silently lose
        // its styling — that is exactly what this catches.
        if (!isScanned(token) && !local.has(token)) misses.push(`${path}: ${token}`);
      }
    }
    expect(misses).toEqual([]);
  });
});
