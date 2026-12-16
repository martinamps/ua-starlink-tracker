import hubListing from "../../registry/server.hub.json" with { type: "json" };
import uaListing from "../../registry/server.ua.json" with { type: "json" };
/**
 * MCP Server Card and the domain's AI Catalog: what an MCP client or a crawler
 * reads to find our server before it connects.
 *
 * Form: SEP-2127 (MCP Server Cards, Final, Extensions Track; the extension is
 * Beta). The wire format is the extension's own spec,
 * github.com/modelcontextprotocol/ext-server-card (schema.ts, docs/discovery.md):
 *   - the card at `<streamable-http-url>/server-card`, the one location MCP
 *     reserves for it, as application/mcp-server-card+json;
 *   - domain-level discovery through an AI Catalog at
 *     /.well-known/ai-catalog.json (application/ai-catalog+json) whose entry
 *     points at the card.
 * The card names no tools on purpose: the spec leaves primitives to tools/list.
 *
 * Every value comes from what /mcp itself announces (serverInfo, protocol
 * versions, endpoint) or from the registry listing (registry/server.*.json),
 * so a card can't say something the server or its listing doesn't.
 */
import type { SiteConfig } from "../airlines/registry";
import { CACHE, CORS_ANY_ORIGIN, empty, json, methodNotAllowed } from "../server/respond";
import { MCP_SERVER_VERSION, SUPPORTED_PROTOCOL_VERSIONS, mcpServerInfo } from "./mcp-server";

export const SERVER_CARD_PATH = "/mcp/server-card";
export const AI_CATALOG_PATH = "/.well-known/ai-catalog.json";

export const SERVER_CARD_SCHEMA =
  "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";
export const SERVER_CARD_TYPE = "application/mcp-server-card+json";
export const AI_CATALOG_TYPE = "application/ai-catalog+json";
// AI Catalog v0.9 is a release candidate, and it asks producers of v0.9 to
// say "0.9": a consumer rejects a major version above its own, so a catalog
// claiming the unpublished 1.0 would be refused by every v0.9 reader.
const AI_CATALOG_SPEC_VERSION = "0.9";

const SOURCE_REPOSITORY = "https://github.com/martinamps/ua-starlink-tracker";

/** The registry listing for each host, keyed by its remote's host. */
const LISTINGS: ReadonlyMap<string, { name: string; description: string }> = new Map(
  [uaListing, hubListing].map((l) => [new URL(l.remotes[0].url).host, l])
);

export type DiscoveryKind = "card" | "catalog";

/** Which document `pathname` asks for, or null. */
export function discoveryKind(pathname: string): DiscoveryKind | null {
  if (pathname === SERVER_CARD_PATH) return "card";
  if (pathname === AI_CATALOG_PATH) return "catalog";
  return null;
}

/** Served only where the host advertises its MCP server and has a listing. */
export function servesDiscovery(site: SiteConfig): boolean {
  return site.features.mcpPage && LISTINGS.has(site.canonicalHost);
}

export function buildServerCard(site: SiteConfig) {
  const listing = LISTINGS.get(site.canonicalHost);
  if (!listing) throw new Error(`No MCP registry listing for ${site.canonicalHost}`);
  const info = mcpServerInfo(site.scope, site.scope);
  return {
    $schema: SERVER_CARD_SCHEMA,
    name: listing.name,
    version: MCP_SERVER_VERSION,
    description: listing.description,
    title: info.title,
    websiteUrl: info.websiteUrl,
    repository: { url: SOURCE_REPOSITORY, source: "github" },
    remotes: [
      {
        type: "streamable-http",
        url: `https://${site.canonicalHost}/mcp`,
        supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
      },
    ],
  };
}

export function buildAiCatalog(site: SiteConfig) {
  const card = buildServerCard(site);
  const [, server] = card.name.split("/");
  return {
    specVersion: AI_CATALOG_SPEC_VERSION,
    host: { displayName: card.title, identifier: site.canonicalHost },
    entries: [
      {
        // AI Catalog v0.9's urn:air:{publisher}:{name}[:{kind}] (ADR-0030), as
        // its MCP mapping writes it. discovery.md's older example puts "mcp"
        // where v0.9 reads the name, and a published identifier is kept as is.
        identifier: `urn:air:${site.canonicalHost}:${server}:mcp`,
        type: SERVER_CARD_TYPE,
        url: `https://${site.canonicalHost}${SERVER_CARD_PATH}`,
      },
    ],
  };
}

// discovery.md's CORS and caching requirements for a hosted card; the
// catalog takes the same, being the same kind of public, read-only document.
const DISCOVERY_CORS = {
  ...CORS_ANY_ORIGIN,
  "Access-Control-Allow-Methods": "GET",
  "Access-Control-Allow-Headers": "Content-Type, If-None-Match",
  "Access-Control-Expose-Headers": "ETag",
};
const DISCOVERY_METHODS = ["GET", "HEAD", "OPTIONS"] as const;

interface Built {
  doc: object;
  etag: string;
  type: string;
}
const built = new Map<string, Built>();

function document(site: SiteConfig, kind: DiscoveryKind): Built {
  const key = `${site.key}:${kind}`;
  let out = built.get(key);
  if (!out) {
    const doc = kind === "card" ? buildServerCard(site) : buildAiCatalog(site);
    out = {
      doc,
      // Over the bytes json(…, { pretty: true }) sends.
      etag: `"${Bun.hash(JSON.stringify(doc, null, 2)).toString(36)}"`,
      type: kind === "card" ? SERVER_CARD_TYPE : AI_CATALOG_TYPE,
    };
    built.set(key, out);
  }
  return out;
}

/** RFC 9110 If-None-Match: "*" or a list of tags, compared weakly. */
function matchesEtag(header: string | null, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  return header.split(",").some((t) => t.trim().replace(/^W\//, "") === etag);
}

export function discoveryResponse(req: Request, site: SiteConfig, kind: DiscoveryKind): Response {
  if (req.method === "OPTIONS") {
    return empty(204, { ...DISCOVERY_CORS, "Access-Control-Max-Age": "86400" });
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    return methodNotAllowed(DISCOVERY_METHODS, true, DISCOVERY_CORS);
  }
  const { doc, etag, type } = document(site, kind);
  const headers = { ...DISCOVERY_CORS, ETag: etag };
  if (matchesEtag(req.headers.get("if-none-match"), etag)) {
    return new Response(null, {
      status: 304,
      headers: { ...headers, "Cache-Control": CACHE.hour },
    });
  }
  return json(doc, {
    pretty: true,
    cache: CACHE.hour,
    headers: { ...headers, "Content-Type": type },
  });
}
