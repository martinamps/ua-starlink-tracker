/**
 * Every HTML answer names its character set twice: in the Content-Type header,
 * and in a meta tag that is the head's first element. A browser that can't
 * read the head as far as the meta tag (a long title, a broken cell) falls
 * back to guessing, and a guess of windows-1252 garbles every "–" and "é".
 *
 * Drawn on each host: one page of each family its sitemap lists, plus the
 * three kinds of HTML 404 (the page shell, the full page, the static miss).
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { openSnapshot, req } from "./helpers";

let app: ReturnType<typeof createApp>;

beforeAll(() => {
  app = createApp(openSnapshot());
});

// The HTML spec's encoding sniffer reads at most this many bytes for a meta tag.
const PRESCAN_BYTES = 1024;

const ALWAYS = [
  "/",
  "/embed",
  "/mcp",
  "/check-flight/!!bad",
  "/no-such-page",
  "/static/no-such-file.txt",
];

/** The first path the sitemap lists under each first segment. */
async function familyPaths(host: string): Promise<string[]> {
  const sitemap = await (await app.dispatch(req("/sitemap.xml", host))).text();
  const byFamily = new Map<string, string>();
  for (const [, loc] of sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)) {
    const path = new URL(loc).pathname;
    const family = path.split("/")[1] ?? "";
    if (!byFamily.has(family)) byFamily.set(family, path);
  }
  return [...byFamily.values()];
}

const firstHeadElement = (body: string) =>
  body.slice(body.indexOf("<head>") + "<head>".length).match(/<[a-zA-Z][^>]*>/)?.[0];

describe("HTML answers name utf-8", () => {
  for (const site of Object.values(SITES)) {
    const host = site.canonicalHost;

    test(`${host}: header and first head element`, async () => {
      const paths = [...new Set([...ALWAYS, ...(await familyPaths(host))])];
      const statuses = new Set<number>();
      let pages = 0;
      for (const path of paths) {
        const res = await app.dispatch(req(path, host, { headers: { Accept: "text/html" } }));
        const type = res.headers.get("content-type") ?? "";
        if (!type.startsWith("text/html")) continue;
        pages++;
        statuses.add(res.status);
        const body = await res.text();
        expect(type, path).toBe("text/html; charset=utf-8");
        expect(firstHeadElement(body), path).toBe('<meta charset="UTF-8" />');
        const at = Buffer.byteLength(body.slice(0, body.indexOf("<meta charset")));
        expect(at, path).toBeLessThan(PRESCAN_BYTES);
      }
      expect(pages).toBeGreaterThan(3);
      expect([...statuses].sort()).toEqual([200, 404]);
    });
  }
});
