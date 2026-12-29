/**
 * The MCP setup page (what a browser gets at /mcp) is setup steps and example
 * prompts written in the code. Two things it must not say:
 *
 * - a keywords tag. Its list was one template with a site word swapped in
 *   ("multi-airline starlink mcp"), on a page the hub now lets be indexed.
 * - a last-changed date that moves with the fleet data. The sitemap and the
 *   page's WebPage block both dated it with the data stamp, which moves about
 *   hourly while the page's text does not.
 *
 * Each test moves only the data stamp between two reads of the same snapshot,
 * and checks the home page beside it, whose date and keywords tag must stay.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { req, snapshotInMemory } from "./helpers";

const HOSTS = Object.values(SITES).map((s) => s.canonicalHost);
const STAMPS = ["2026-05-01T10:00:00.000Z", "2026-05-02T11:30:00.000Z"];
const KEYWORDS_TAG = /<meta name="keywords"/g;

interface Read {
  page: string;
  home: string;
  sitemap: string;
}

/** One host's pages with every airline's data stamp set to `stamp`. */
const reads = new Map<string, Read>();
const key = (host: string, stamp: string) => `${host} ${stamp}`;

beforeAll(async () => {
  for (const stamp of STAMPS) {
    const db = snapshotInMemory();
    for (const code of Object.keys(AIRLINES)) {
      db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
        `${code}:lastUpdated`,
        stamp
      );
    }
    // A count is dated by the day it last grew once none has joined for a while
    // (count-date.ts), so the planes of this old copy join on the stamp's day.
    db.query("UPDATE starlink_planes SET DateFound = ?").run(stamp.slice(0, 10));
    const app = createApp(db);
    const get = async (path: string, host: string) => {
      const res = await app.dispatch(req(path, host, { headers: { Accept: "text/html" } }));
      expect(res.status, `${host}${path}`).toBe(200);
      return res.text();
    };
    for (const host of HOSTS) {
      reads.set(key(host, stamp), {
        page: await get("/mcp", host),
        home: await get("/", host),
        sitemap: await get("/sitemap.xml", host),
      });
    }
    db.close();
  }
});

/** The WebPage block's dateModified; undefined when the block has none. */
function dateModified(html: string): string | undefined {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .map((m) => JSON.parse(m[1]) as { "@type"?: string; dateModified?: string })
    .filter((b) => b["@type"] === "WebPage");
  expect(blocks.length, "one WebPage block").toBe(1);
  return blocks[0].dateModified;
}

/** A sitemap entry's <lastmod>: undefined when the entry has none, null when
 * the sitemap doesn't list the address. */
function lastmod(sitemap: string, url: string): string | undefined | null {
  const entry = sitemap.split("<url>").find((u) => u.includes(`<loc>${url}</loc>`));
  if (entry === undefined) return null;
  return entry.match(/<lastmod>([^<]*)<\/lastmod>/)?.[1];
}

describe("the MCP setup page has no keywords tag", () => {
  test("on every host, while the home page keeps its own", () => {
    for (const host of HOSTS) {
      const { page, home } = reads.get(key(host, STAMPS[0])) as Read;
      expect(page.match(KEYWORDS_TAG), host).toBeNull();
      expect(page, host).not.toContain("{{keywords}}");
      expect(home.match(KEYWORDS_TAG)?.length, `${host} home`).toBe(1);
    }
  });

  test("the rest of the page's head is still there", () => {
    for (const host of HOSTS) {
      const { page } = reads.get(key(host, STAMPS[0])) as Read;
      for (const tag of [
        '<meta name="description"',
        '<meta name="robots"',
        '<link rel="canonical"',
      ])
        expect(page, `${host} ${tag}`).toContain(tag);
    }
  });
});

describe("the MCP setup page's dates do not move with the data stamp", () => {
  test("the stamp really moved: the home page's dates follow it", () => {
    for (const host of HOSTS) {
      const [a, b] = STAMPS.map((s) => reads.get(key(host, s)) as Read);
      expect(dateModified(a.home), host).not.toBe(dateModified(b.home));
      expect(lastmod(a.sitemap, `https://${host}/`), host).not.toBe(
        lastmod(b.sitemap, `https://${host}/`)
      );
    }
  });

  test("the sitemap's date for /mcp is the same before and after, and never the stamp", () => {
    let listed = 0;
    for (const host of HOSTS) {
      const [a, b] = STAMPS.map((s) =>
        lastmod((reads.get(key(host, s)) as Read).sitemap, `https://${host}/mcp`)
      );
      expect(a, host).toBe(b as typeof a);
      if (a !== null) listed++;
      for (const stamp of STAMPS) expect(a, host).not.toBe(stamp);
    }
    expect(listed, "hosts whose sitemap lists /mcp").toBeGreaterThan(0);
  });

  test("the page's dateModified is the same before and after, and never the stamp", () => {
    for (const host of HOSTS) {
      const [a, b] = STAMPS.map((s) => dateModified((reads.get(key(host, s)) as Read).page));
      expect(a, host).toBe(b as typeof a);
      for (const stamp of STAMPS) expect(a, host).not.toBe(stamp);
    }
  });

  test("the sitemap and the page give /mcp the same date, or both give none", () => {
    for (const host of HOSTS) {
      for (const stamp of STAMPS) {
        const { page, sitemap } = reads.get(key(host, stamp)) as Read;
        const inSitemap = lastmod(sitemap, `https://${host}/mcp`);
        if (inSitemap === null) continue;
        expect(dateModified(page), host).toBe(inSitemap as string);
      }
    }
  });
});
