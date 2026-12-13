/**
 * MCP Server Card (/mcp/server-card) and the domain's AI Catalog
 * (/.well-known/ai-catalog.json). Shapes follow the Server Card extension
 * (SEP-2127; schema.ts and docs/discovery.md in
 * modelcontextprotocol/ext-server-card) and AI Catalog v0.9; the card must
 * agree with what /mcp itself answers.
 */

import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SITES } from "../src/airlines/registry";
import {
  AI_CATALOG_PATH,
  SERVER_CARD_PATH,
  SERVER_CARD_SCHEMA,
  servesDiscovery,
} from "../src/api/mcp-discovery";
import { setupTables } from "../src/database/database";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { postMcp, req } from "./helpers";

function emptyApp() {
  const db = new Database(":memory:");
  setupTables(db);
  return createApp(db);
}

const app = emptyApp();
const served = Object.values(SITES).filter((s) => s.live && s.features.mcpPage);
const unserved = Object.values(SITES).filter((s) => s.live && !s.features.mcpPage);
const hosts = served.map((s) => s.canonicalHost);

const registryFor = (host: string) => {
  for (const file of ["server.ua.json", "server.hub.json"]) {
    const s = JSON.parse(readFileSync(join(import.meta.dir, "..", "registry", file), "utf8"));
    if (new URL(s.remotes[0].url).host === host) return s;
  }
  return null;
};

async function fetchDoc(path: string, host: string, headers: Record<string, string> = {}) {
  return app.dispatch(req(path, host, { headers }));
}

describe("which hosts serve discovery", () => {
  test("every live site with the MCP page serves it, and has a registry listing", () => {
    expect(served.length).toBeGreaterThan(0);
    for (const site of served) {
      expect(servesDiscovery(site), site.key).toBe(true);
      expect(registryFor(site.canonicalHost), site.key).not.toBeNull();
    }
  });

  test.each(unserved.map((s) => s.canonicalHost))("%s still answers 404", async (host) => {
    for (const path of [SERVER_CARD_PATH, AI_CATALOG_PATH]) {
      expect((await fetchDoc(path, host)).status, path).toBe(404);
    }
  });
});

describe("server card", () => {
  test.each(hosts)("%s: shape the v1 schema requires", async (host) => {
    const r = await fetchDoc(SERVER_CARD_PATH, host, {
      Accept: "application/mcp-server-card+json",
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/mcp-server-card+json");
    const card = await r.json();

    expect(card.$schema).toBe(SERVER_CARD_SCHEMA);
    expect(card.$schema).toMatch(
      /^https:\/\/static\.modelcontextprotocol\.io\/schemas\/v1\/server-card\.schema\.json$/
    );
    expect(card.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect(card.name.length).toBeGreaterThanOrEqual(3);
    expect(card.name.length).toBeLessThanOrEqual(200);
    expect(typeof card.version).toBe("string");
    expect(card.version).not.toMatch(/[\^~><=*x]/);
    expect(card.description.length).toBeGreaterThanOrEqual(1);
    expect(card.description.length).toBeLessThanOrEqual(100);
    expect(card.title.length).toBeGreaterThanOrEqual(1);
    expect(card.title.length).toBeLessThanOrEqual(100);
    expect(() => new URL(card.websiteUrl)).not.toThrow();
    expect(card.repository).toEqual({ url: expect.any(String), source: "github" });

    expect(card.remotes).toHaveLength(1);
    const [remote] = card.remotes;
    expect(remote.type).toBe("streamable-http");
    expect(remote.url).toMatch(/^https?:\/\/[^\s]+$/);
    expect(remote.supportedProtocolVersions.length).toBeGreaterThan(0);
    for (const v of remote.supportedProtocolVersions) expect(v).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // Primitives stay with tools/list: the spec leaves them out of the card.
    for (const key of ["tools", "resources", "prompts", "capabilities"]) {
      expect(card, key).not.toHaveProperty(key);
    }
  });

  test.each(hosts)("%s: agrees with what /mcp answers", async (host) => {
    const card = await (await fetchDoc(SERVER_CARD_PATH, host)).json();
    expect(card.remotes[0].url).toBe(`https://${host}/mcp`);

    const init = await postMcp(app, host, "initialize", {
      protocolVersion: card.remotes[0].supportedProtocolVersions[0],
    });
    const info = init.result.serverInfo;
    expect(card.version).toBe(info.version);
    expect(card.title).toBe(info.title);
    expect(card.websiteUrl).toBe(info.websiteUrl);
    // Every version the card lists is one initialize echoes back.
    for (const v of card.remotes[0].supportedProtocolVersions) {
      const echoed = await postMcp(app, host, "initialize", { protocolVersion: v });
      expect(echoed.result.protocolVersion).toBe(v);
    }
    // And the server it describes is the one that lists tools.
    const listed = await postMcp(app, host, "tools/list");
    expect(listed.result.tools.length).toBeGreaterThan(0);
  });

  test.each(hosts)("%s: name and description are the registry listing's", async (host) => {
    const card = await (await fetchDoc(SERVER_CARD_PATH, host)).json();
    const listing = registryFor(host);
    expect(card.name).toBe(listing.name);
    expect(card.description).toBe(listing.description);
    expect(listing.remotes[0].url).toBe(card.remotes[0].url);
  });
});

describe("AI catalog", () => {
  test.each(hosts)("%s: lists this host's card", async (host) => {
    const r = await fetchDoc(AI_CATALOG_PATH, host);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/ai-catalog+json");
    const catalog = await r.json();
    expect(catalog.specVersion).toMatch(/^\d+\.\d+$/);
    expect(typeof catalog.host.displayName).toBe("string");
    expect(catalog.entries).toHaveLength(1);
    const [entry] = catalog.entries;
    expect(entry.identifier).toMatch(/^urn:air:[^:]+:mcp:[^:]+$/);
    expect(entry.type).toBe("application/mcp-server-card+json");
    expect(entry.url).toBe(`https://${host}${SERVER_CARD_PATH}`);
    expect(entry).not.toHaveProperty("data");
  });
});

describe("HTTP behaviour", () => {
  const host = hosts[0];

  test.each([SERVER_CARD_PATH, AI_CATALOG_PATH])("%s: CORS, caching, ETag", async (path) => {
    const r = await fetchDoc(path, host);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.headers.get("access-control-allow-methods")).toBe("GET");
    expect(r.headers.get("access-control-allow-headers")).toBe("Content-Type, If-None-Match");
    expect(r.headers.get("access-control-expose-headers")).toBe("ETag");
    expect(r.headers.get("cache-control")).toBe("public, max-age=3600");
    const etag = r.headers.get("etag");
    expect(etag).toMatch(/^"[^"]+"$/);

    const again = await fetchDoc(path, host, { "If-None-Match": `W/${etag}, "other"` });
    expect(again.status).toBe(304);
    expect(again.headers.get("etag")).toBe(etag);
    expect(await again.text()).toBe("");

    const stale = await fetchDoc(path, host, { "If-None-Match": '"stale"' });
    expect(stale.status).toBe(200);
  });

  test("the ETag covers the bytes sent", async () => {
    const r = await fetchDoc(SERVER_CARD_PATH, host);
    const body = await r.text();
    expect(r.headers.get("etag")).toBe(`"${Bun.hash(body).toString(36)}"`);
  });

  test("preflight, HEAD and refused methods", async () => {
    const pre = await app.dispatch(req(SERVER_CARD_PATH, host, { method: "OPTIONS" }));
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-headers")).toContain("If-None-Match");
    const head = await app.dispatch(req(SERVER_CARD_PATH, host, { method: "HEAD" }));
    expect(head.status).toBe(200);
    const post = await app.dispatch(req(AI_CATALOG_PATH, host, { method: "POST" }));
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
  });

  test("takes no route tag: both ride route:unmatched", () => {
    expect(app.routeTags).not.toContain(SERVER_CARD_PATH);
    expect(app.routeTags).not.toContain(AI_CATALOG_PATH);
    expect(app.routeTags.filter((t) => /server-card|ai-catalog/.test(t))).toEqual([]);
  });

  test("other paths under /mcp/ still 404", async () => {
    expect((await fetchDoc("/mcp/server-cards", host)).status).toBe(404);
    expect((await fetchDoc("/.well-known/mcp.json", host)).status).toBe(404);
  });
});

describe("fetches are counted", () => {
  test("mcp.discovery by kind and client class, beside http.request", async () => {
    const increment = spyOn(metrics, "increment");
    try {
      await app.dispatch(
        req(SERVER_CARD_PATH, hosts[0], { headers: { "User-Agent": "Claude-User/1.0" } })
      );
      await app.dispatch(req(AI_CATALOG_PATH, hosts[0], { headers: { "User-Agent": "curl/8" } }));
      const discovery = increment.mock.calls.filter(([name]) => name === COUNTERS.MCP_DISCOVERY);
      expect(discovery.map(([, tags]) => tags?.kind)).toEqual(["card", "catalog"]);
      for (const [, tags] of discovery) {
        expect(tags).toMatchObject({
          status_code: 200,
          tenant: expect.any(String),
          airline: expect.any(String),
          client_class: expect.any(String),
        });
      }
      const requests = increment.mock.calls.filter(([name]) => name === COUNTERS.HTTP_REQUEST);
      expect(requests.map(([, tags]) => tags?.route)).toEqual(["unmatched", "unmatched"]);
    } finally {
      increment.mockRestore();
    }
  });

  test("a host that serves none counts none", async () => {
    if (unserved.length === 0) return;
    const increment = spyOn(metrics, "increment");
    try {
      await app.dispatch(req(SERVER_CARD_PATH, unserved[0].canonicalHost));
      expect(increment.mock.calls.some(([name]) => name === COUNTERS.MCP_DISCOVERY)).toBe(false);
    } finally {
      increment.mockRestore();
    }
  });
});

describe("llms.txt links it", () => {
  test.each(hosts)("%s", async (host) => {
    const r = await app.dispatch(req("/llms.txt", host));
    const text = await r.text();
    expect(text).toContain(`https://${host}${SERVER_CARD_PATH}`);
    expect(text).toContain(`https://${host}${AI_CATALOG_PATH}`);
  });

  test.each(unserved.map((s) => s.canonicalHost))("%s does not", async (host) => {
    const text = await (await app.dispatch(req("/llms.txt", host))).text();
    expect(text).not.toContain(SERVER_CARD_PATH);
  });
});
