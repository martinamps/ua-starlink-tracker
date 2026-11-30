/**
 * The MCP Plausible event forwards an address no caller can write: Cloudflare's
 * cf-connecting-ip, else the hop our own proxy appended (the last
 * x-forwarded-for entry). Plausible counts a visitor per address, so a
 * caller-chosen one would let a crawler pass as many visitors.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { trackMcpEvent } from "../src/api/mcp-server";
import { createApp } from "../src/server/app";
import { type SocketPeer, clientIp, edgeIp } from "../src/server/client-ip";
import { makeFreshDb, mcpReq } from "./helpers";

const UA = SITES.united.canonicalHost;

const ANALYTICS = {
  scriptSrc: "https://analytics.example/js/script.js",
  dataDomain: "unitedstarlinktracker.com",
  eventApiUrl: "https://analytics.example/api/event",
};

const originalFetch = globalThis.fetch;
const originalEnv = process.env.NODE_ENV;
afterEach(() => {
  globalThis.fetch = originalFetch;
  process.env.NODE_ENV = originalEnv;
});

function forwardedFor(headers: Record<string, string>, ip?: string): string | null {
  const sent: Headers[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push(new Headers(init?.headers));
    return new Response(null, { status: 202 });
  }) as unknown as typeof fetch;
  process.env.NODE_ENV = "production";
  trackMcpEvent(
    new Request("https://unitedstarlinktracker.com/mcp", { headers }),
    ANALYTICS,
    { method: "tools/call", tool: "check_flight" },
    ...(ip === undefined ? [] : [ip])
  );
  expect(sent.length).toBe(1);
  return sent[0].get("x-forwarded-for");
}

describe("clientIp", () => {
  test("reads cf-connecting-ip, then the first x-forwarded-for entry, then x-real-ip", () => {
    const r = (h: Record<string, string>) => new Request("https://x.test/", { headers: h });
    expect(
      clientIp(r({ "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": "192.0.2.20" }))
    ).toBe("198.51.100.1");
    expect(clientIp(r({ "x-forwarded-for": "192.0.2.20, 10.0.0.1" }))).toBe("192.0.2.20");
    expect(clientIp(r({ "x-real-ip": "192.0.2.40" }))).toBe("192.0.2.40");
    expect(clientIp(r({}))).toBe("unknown");
  });
});

describe("MCP analytics event address", () => {
  test("a caller-set x-forwarded-for does not override Cloudflare's address", () => {
    expect(
      forwardedFor({ "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": "192.0.2.20" })
    ).toBe("198.51.100.1");
  });

  test("without Cloudflare it takes the proxy's own hop, never the caller's first entry", () => {
    expect(forwardedFor({ "x-forwarded-for": "192.0.2.20, 203.0.113.7" })).toBe("203.0.113.7");
    expect(forwardedFor({ "x-forwarded-for": "192.0.2.20" })).toBe("192.0.2.20");
  });

  test("x-real-ip alone is the caller's word and is not sent", () => {
    expect(forwardedFor({ "x-real-ip": "192.0.2.40" })).toBeNull();
  });

  test("the address the server resolved wins over every header", () => {
    expect(
      forwardedFor(
        { "cf-connecting-ip": "192.0.2.30", "x-forwarded-for": "192.0.2.31" },
        "203.0.113.9"
      )
    ).toBe("203.0.113.9");
  });

  test("with no address at all it sends no forwarded header", () => {
    expect(forwardedFor({})).toBeNull();
  });
});

const peer = (address: string): SocketPeer => ({ requestIP: () => ({ address }) });
const r = (h: Record<string, string>) => new Request("https://x.test/mcp", { headers: h });

describe("edgeIp with a socket", () => {
  test("through Cloudflare (via our proxy) it is cf-connecting-ip", () => {
    const req = r({
      "cf-connecting-ip": "198.51.100.1",
      "x-forwarded-for": "192.0.2.20, 172.64.1.1",
    });
    expect(edgeIp(req, peer("10.0.1.5"))).toBe("198.51.100.1");
  });

  test("a direct hit can't name its own cf-connecting-ip or forwarded entry", () => {
    const req = r({ "cf-connecting-ip": "192.0.2.30", "x-forwarded-for": "192.0.2.31" });
    expect(edgeIp(req, peer("203.0.113.50"))).toBe("203.0.113.50");
  });

  test("a direct hit through our proxy is the hop the proxy saw", () => {
    const req = r({
      "cf-connecting-ip": "192.0.2.30",
      "x-forwarded-for": "192.0.2.31, 203.0.113.50",
    });
    expect(edgeIp(req, peer("10.0.1.5"))).toBe("203.0.113.50");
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
    trackMcpEvent(new Request("https://unitedstarlinktracker.com/mcp", { headers }), ANALYTICS, {
      method: "tools/call",
      tool: "check_flight",
    });
    expect(sent).toBe(0);
  });
});

describe("MCP analytics address through the app", () => {
  test("a direct hit naming its own addresses is counted at its socket address", async () => {
    const sent: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("x-forwarded-for") ?? "none");
      return new Response(null, { status: 202 });
    }) as unknown as typeof fetch;
    process.env.NODE_ENV = "production";
    const app = createApp(makeFreshDb());
    const forged = mcpReq(
      UA,
      "tools/call",
      { name: "no_such_tool", arguments: {} },
      {
        headers: { "cf-connecting-ip": "192.0.2.30", "x-forwarded-for": "192.0.2.31" },
      }
    );
    await app.dispatch(forged, peer("203.0.113.50"));
    expect(sent).toEqual(["203.0.113.50"]);
  });
});
