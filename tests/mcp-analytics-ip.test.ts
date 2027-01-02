/**
 * The MCP Plausible event forwards the caller's address as the server verified
 * it (ctx.peerIp, client-ip.ts unforgeableIp), never a header read on the way
 * out: through Cloudflare that is Cloudflare's own cf-connecting-ip, any other
 * way it is the address that connected.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { aliasedToolName } from "../src/api/mcp-input";
import { trackMcpEvent } from "../src/api/mcp-server";
import { setupTables } from "../src/database/database";
import { createApp } from "../src/server/app";
import { type SocketPeer, clientIp } from "../src/server/client-ip";
import { mcpReq } from "./helpers";

const ANALYTICS = {
  scriptSrc: "https://analytics.example/js/script.js",
  dataDomain: "unitedstarlinktracker.com",
  eventApiUrl: "https://analytics.example/api/event",
};

// Documentation ranges (RFC 5737) for callers, a container network's address
// for our proxy, an edge inside Cloudflare's ranges.
const PROXY = "10.0.1.5";
const CF_EDGE = "172.71.10.10";
const VISITOR = "198.51.100.1";
const CONNECTS_FROM = "198.51.100.77";
const WRITTEN = "192.0.2.20";

const peer = (address: string): SocketPeer => ({ requestIP: () => ({ address }) });

const originalFetch = globalThis.fetch;
const originalEnv = process.env.NODE_ENV;
afterEach(() => {
  globalThis.fetch = originalFetch;
  process.env.NODE_ENV = originalEnv;
});

/** Swaps fetch for a recorder and turns on production, where the event fires. */
function recordEvents(eventApiUrl: string): Headers[] {
  const sent: Headers[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url) === eventApiUrl) sent.push(new Headers(init?.headers));
    return new Response(null, { status: 202 });
  }) as unknown as typeof fetch;
  process.env.NODE_ENV = "production";
  return sent;
}

function forwardedFor(headers: Record<string, string>, callerIp?: string): string | null {
  const sent = recordEvents(ANALYTICS.eventApiUrl);
  trackMcpEvent(
    new Request("https://unitedstarlinktracker.com/mcp", { headers }),
    ANALYTICS,
    { method: "tools/call", tool: "check_flight" },
    callerIp
  );
  expect(sent.length).toBe(1);
  return sent[0].get("x-forwarded-for");
}

describe("clientIp", () => {
  test("reads cf-connecting-ip, then the first x-forwarded-for entry, then x-real-ip", () => {
    const r = (h: Record<string, string>) => new Request("https://x.test/", { headers: h });
    expect(clientIp(r({ "cf-connecting-ip": VISITOR, "x-forwarded-for": WRITTEN }))).toBe(VISITOR);
    expect(clientIp(r({ "x-forwarded-for": `${WRITTEN}, 10.0.0.1` }))).toBe(WRITTEN);
    expect(clientIp(r({ "x-real-ip": "192.0.2.40" }))).toBe("192.0.2.40");
    expect(clientIp(r({}))).toBe("unknown");
  });
});

describe("MCP analytics event address", () => {
  test("forwards the address it is handed, whatever the request's headers name", () => {
    expect(
      forwardedFor({ "cf-connecting-ip": WRITTEN, "x-forwarded-for": WRITTEN }, CONNECTS_FROM)
    ).toBe(CONNECTS_FROM);
  });

  test("handed no address, it sends none rather than reading a header", () => {
    expect(forwardedFor({ "cf-connecting-ip": WRITTEN, "x-forwarded-for": WRITTEN })).toBeNull();
  });

  test("an unknown address sends no forwarded header", () => {
    expect(forwardedFor({}, "unknown")).toBeNull();
  });
});

describe("MCP analytics event through the app", () => {
  const site = SITES.united;
  const eventApiUrl = site.analytics?.eventApiUrl ?? "";

  async function sentFor(headers: Record<string, string>, server: SocketPeer) {
    expect(eventApiUrl).not.toBe("");
    const db = new Database(":memory:");
    setupTables(db);
    const app = createApp(db);
    const sent = recordEvents(eventApiUrl);
    const res = await app.dispatch(
      mcpReq(
        site.canonicalHost,
        "tools/call",
        { name: "get_fleet_stats", arguments: {} },
        { headers }
      ),
      server
    );
    expect(res.status).toBe(200);
    expect(sent.length).toBe(1);
    return sent[0].get("x-forwarded-for");
  }

  test("through Cloudflare it forwards Cloudflare's address for the visitor", async () => {
    const headers = { "cf-connecting-ip": VISITOR, "x-forwarded-for": `${VISITOR}, ${CF_EDGE}` };
    expect(await sentFor(headers, peer(PROXY))).toBe(VISITOR);
  });

  test("past Cloudflare it forwards the connecting address, not a written one", async () => {
    const headers = {
      "cf-connecting-ip": WRITTEN,
      "x-forwarded-for": `${WRITTEN}, ${CONNECTS_FROM}`,
    };
    expect(await sentFor(headers, peer(PROXY))).toBe(CONNECTS_FROM);
  });

  test("with no proxy in front, the socket's own address", async () => {
    const headers = { "cf-connecting-ip": WRITTEN, "x-forwarded-for": WRITTEN };
    expect(await sentFor(headers, peer(CONNECTS_FROM))).toBe(CONNECTS_FROM);
  });
});

describe("MCP analytics event's tool name", () => {
  const site = SITES.united;
  const eventApiUrl = site.analytics?.eventApiUrl ?? "";

  /** The tool the event names after a call that sent `name`. */
  async function toolSent(name: unknown): Promise<unknown> {
    const db = new Database(":memory:");
    setupTables(db);
    const app = createApp(db);
    const bodies: string[] = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (String(url) === eventApiUrl) bodies.push(String(init?.body));
      return new Response(null, { status: 202 });
    }) as unknown as typeof fetch;
    process.env.NODE_ENV = "production";
    await app.dispatch(mcpReq(site.canonicalHost, "tools/call", { name, arguments: {} }));
    expect(bodies.length).toBe(1);
    return JSON.parse(bodies[0]).props.tool;
  }

  test("a listed tool is named, and so is one we took another spelling for", async () => {
    expect(await toolSent("get_fleet_stats")).toBe("get_fleet_stats");
    expect(aliasedToolName("get-fleet-stats", ["get_fleet_stats"])).toBe("get_fleet_stats");
    expect(await toolSent("get-fleet-stats")).toBe("get_fleet_stats");
  });

  test("anything else a caller writes is one fixed value", async () => {
    for (const name of ["my trip on 3 March", "<b>free text</b>", "constructor", "", 7, null]) {
      expect(await toolSent(name), String(name)).toBe("unknown");
    }
  });
});

describe("MCP analytics event for the team's own live check", () => {
  test("sends nothing, so a check run is never a visitor", () => {
    let sent = 0;
    globalThis.fetch = (async () => {
      sent++;
      return new Response(null, { status: 202 });
    }) as unknown as typeof fetch;
    process.env.NODE_ENV = "production";
    const headers = { "User-Agent": "Mozilla/5.0 Chrome/131.0 ua-starlink-live-check/2 (bot)" };
    trackMcpEvent(
      new Request("https://unitedstarlinktracker.com/mcp", { headers }),
      ANALYTICS,
      { method: "tools/call", tool: "check_flight" },
      VISITOR
    );
    expect(sent).toBe(0);
  });
});
