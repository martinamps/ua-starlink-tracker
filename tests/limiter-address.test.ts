/**
 * The per-minute limit, its crawler exemption and the share of live lookups
 * count a caller by the proxy-verified address (client-ip.ts unforgeableIp):
 * Cloudflare's cf-connecting-ip when the request came through Cloudflare,
 * else the address that connected to us. Visitors through Cloudflare are
 * still told apart one by one, an IPv6 visitor by its /64 (capBucket).
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { LookupBudget, lookupShareKey } from "../src/api/lookup-budget";
import { setupTables } from "../src/database/database";
import { metrics } from "../src/observability/metrics";
import { API_RATE_LIMIT, createApp } from "../src/server/app";
import { type SocketPeer, capBucket, capKeyKind } from "../src/server/client-ip";
import { makeSyntheticDb, req } from "./helpers";

const HOST = SITES.united.canonicalHost;
// Documentation and benchmark ranges (RFC 5737, 3849, 2544) for callers, a container
// network's address for our proxy, and edges inside Cloudflare's ranges.
const PROXY = "10.0.1.5";
const CF_EDGE_V4 = "172.71.10.10";
const CF_EDGE_V6 = "2606:4700:10::ac43:1";
const CONNECTS_FROM = "198.51.100.77";
const GOOGLEBOT = "66.249.66.1";
const GOOGLEBOT_UA = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

const peer = (address: string): SocketPeer => ({ requestIP: () => ({ address }) });

type Headers = Record<string, string>;
/** A visitor's request as it arrives through Cloudflare and our proxy. */
const viaCloudflare = (visitor: string, edge = CF_EDGE_V4, own = ""): Headers => ({
  "cf-connecting-ip": visitor,
  "x-forwarded-for": `${own}${visitor}, ${edge}`,
});

function freshApp(opts: Parameters<typeof createApp>[1] = {}) {
  const db = new Database(":memory:");
  setupTables(db);
  return createApp(db, opts);
}

async function statuses(
  app: ReturnType<typeof createApp>,
  n: number,
  headers: (i: number) => Headers,
  server: SocketPeer = peer(PROXY),
  path = "/api/fleet-summary"
): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const res = await app.dispatch(req(path, HOST, { headers: headers(i) }), server);
    out.push(res.status);
  }
  return out;
}

const refused = (s: number[]) => s.filter((x) => x === 429).length;
const OVER = API_RATE_LIMIT + 30;

describe("the limit past Cloudflare goes by the connecting address", () => {
  test("whatever cf-connecting-ip each request names", async () => {
    const s = await statuses(freshApp(), OVER, (i) => ({
      "cf-connecting-ip": `192.0.2.${i}`,
      "x-forwarded-for": CONNECTS_FROM,
    }));
    expect(s.slice(0, API_RATE_LIMIT)).not.toContain(429);
    expect(refused(s)).toBe(30);
  });

  test("whatever first x-forwarded-for entry each request names", async () => {
    const s = await statuses(freshApp(), OVER, (i) => ({
      "x-forwarded-for": `192.0.2.${i}, ${CONNECTS_FROM}`,
    }));
    expect(s.slice(0, API_RATE_LIMIT)).not.toContain(429);
    expect(refused(s)).toBe(30);
  });

  test("with no proxy in front, by the socket's own address", async () => {
    const s = await statuses(
      freshApp(),
      OVER,
      (i) => ({
        "cf-connecting-ip": `192.0.2.${i}`,
        "x-forwarded-for": `192.0.2.${i}, ${CF_EDGE_V4}`,
        "x-real-ip": `192.0.2.${i}`,
      }),
      peer(CONNECTS_FROM)
    );
    expect(refused(s)).toBe(30);
  });

  test("an address named in a header keeps its own count", async () => {
    const app = freshApp();
    const visitor = "203.0.113.5";
    // Past Cloudflare, a full minute's worth of requests name the visitor.
    await statuses(app, OVER, () => ({
      "cf-connecting-ip": visitor,
      "x-forwarded-for": CONNECTS_FROM,
    }));
    const theirs = await statuses(app, API_RATE_LIMIT, () => viaCloudflare(visitor));
    expect(theirs).not.toContain(429);
  });

  test("a proxy on loopback forwards no local exemption", async () => {
    const s = await statuses(
      freshApp(),
      OVER,
      () => ({ "cf-connecting-ip": "127.0.0.1", "x-forwarded-for": CONNECTS_FROM }),
      peer("127.0.0.1")
    );
    expect(refused(s)).toBe(30);
  });

  // The exemption is judged by the address the request names (clientIp) and
  // then confirmed by the socket, never by the verified address alone: that
  // address is the socket's own loopback for any call made on this machine,
  // so judging by it would exempt every header-less local call.
  test("a loopback socket that names no address is metered", async () => {
    for (const own of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      const s = await statuses(freshApp(), OVER, () => ({}), peer(own));
      expect(refused(s), own).toBe(30);
    }
  });

  test("a loopback socket that names a loopback address is not", async () => {
    for (const headers of [{ "x-forwarded-for": "127.0.0.1" }, { "x-real-ip": "::1" }]) {
      const s = await statuses(freshApp(), OVER, () => headers, peer("127.0.0.1"));
      expect(s).not.toContain(429);
    }
  });

  test("two connecting addresses are two callers", async () => {
    const app = freshApp();
    const first = await statuses(app, OVER, () => ({ "x-forwarded-for": CONNECTS_FROM }));
    expect(refused(first)).toBe(30);
    const second = await statuses(app, 5, () => ({ "x-forwarded-for": "198.51.100.78" }));
    expect(second).not.toContain(429);
  });
});

describe("visitors through Cloudflare are limited one by one", () => {
  for (const edge of [CF_EDGE_V4, CF_EDGE_V6]) {
    test(`each has its own count behind one edge (${edge})`, async () => {
      const app = freshApp();
      const one = await statuses(app, OVER, () => viaCloudflare("203.0.113.1", edge));
      expect(one.slice(0, API_RATE_LIMIT)).not.toContain(429);
      expect(refused(one)).toBe(30);
      // The same edge and the same proxy hand over everyone else's requests.
      const others = await statuses(app, 3 * API_RATE_LIMIT, (i) =>
        viaCloudflare(`198.18.${i >> 8}.${i & 255}`, edge)
      );
      expect(others).not.toContain(429);
      const v6 = await statuses(app, API_RATE_LIMIT, (i) =>
        viaCloudflare(`2001:db8:${i.toString(16)}::7`, edge)
      );
      expect(v6).not.toContain(429);
    });
  }

  test("a visitor's own x-forwarded-for entries leave its count where it was", async () => {
    const s = await statuses(freshApp(), OVER, (i) =>
      viaCloudflare("203.0.113.2", CF_EDGE_V4, `10.9.${i >> 8}.${i & 255}, `)
    );
    expect(refused(s)).toBe(30);
  });

  test("in-process dispatch, with no socket, goes by the header as before", async () => {
    const app = freshApp();
    const out: number[] = [];
    for (let i = 0; i < OVER; i++) {
      const res = await app.dispatch(
        req("/api/fleet-summary", HOST, { headers: { "cf-connecting-ip": "203.0.113.3" } })
      );
      out.push(res.status);
    }
    expect(refused(out)).toBe(30);
  });
});

describe("the limit counts an IPv6 caller by its /64", () => {
  // RFC 3849's documentation range: one /64, a new address every call, as a
  // host handed the whole /64 can.
  const walk = (i: number) =>
    `2001:db8:7:1:${(i + 1).toString(16)}::${(((i + 1) * 4099) & 0xffff).toString(16)}`;

  test("a new address in one /64 each call meets the limit", async () => {
    const s = await statuses(freshApp(), OVER, (i) => viaCloudflare(walk(i), CF_EDGE_V6));
    expect(s.slice(0, API_RATE_LIMIT)).not.toContain(429);
    expect(refused(s)).toBe(30);
  });

  test("so does one connecting from that /64 past Cloudflare", async () => {
    const s = await statuses(freshApp(), OVER, () => ({}), {
      requestIP: (() => {
        let i = 0;
        return () => ({ address: walk(i++) });
      })(),
    });
    expect(refused(s)).toBe(30);
  });

  test("the next /64 and an IPv4 caller keep their own counts", async () => {
    const app = freshApp();
    await statuses(app, OVER, (i) => viaCloudflare(walk(i), CF_EDGE_V6));
    for (const other of ["2001:db8:7:2::5", "203.0.113.20"]) {
      const s = await statuses(app, API_RATE_LIMIT, () => viaCloudflare(other, CF_EDGE_V6));
      expect(s, other).not.toContain(429);
    }
  });

  test("the refusal says what its count covered, never the address", async () => {
    const tags: Record<string, unknown>[] = [];
    const spy = spyOn(metrics, "increment").mockImplementation((name, t) => {
      if (name === "http.rate_limited") tags.push({ ...t });
    });
    try {
      await statuses(freshApp(), API_RATE_LIMIT + 1, (i) => viaCloudflare(walk(i), CF_EDGE_V6));
      await statuses(freshApp(), API_RATE_LIMIT + 1, () => viaCloudflare("203.0.113.21"));
    } finally {
      spy.mockRestore();
    }
    expect(tags.map((t) => t.key_kind)).toEqual(["v6_64", "v4"]);
    for (const t of tags) {
      for (const v of Object.values(t)) expect(String(v)).not.toMatch(/2001:db8|203\.0\.113/);
    }
  });

  test("each kind of key is named by a closed word", () => {
    expect(capKeyKind("203.0.113.7")).toBe("v4");
    expect(capKeyKind("::ffff:203.0.113.7")).toBe("v4");
    expect(capKeyKind("2001:db8:7:1::1")).toBe("v6_64");
    expect(capKeyKind("64:ff9b::cb00:7107")).toBe("v6_addr");
    expect(capKeyKind("unknown")).toBe("other");
  });

  test("callers in ranges whose /64 many share keep one count each", async () => {
    // NAT64 puts each IPv4 caller in the low bits of one shared /64.
    const s = await statuses(freshApp(), 3 * API_RATE_LIMIT, (i) =>
      viaCloudflare(`64:ff9b::c612:${i.toString(16)}`, CF_EDGE_V6)
    );
    expect(s).not.toContain(429);
  });
});

describe("the crawler exemption reads the same address as the limit", () => {
  const dns = {
    reverse: async (ip: string) =>
      ip === GOOGLEBOT ? ["crawl-66-249-66-1.googlebot.com"] : ["host.example.net"],
    lookup: async (host: string) =>
      host === "crawl-66-249-66-1.googlebot.com" ? [GOOGLEBOT] : ["192.0.2.1"],
  };

  test("a verified Googlebot through Cloudflare still crawls pages past the limit", async () => {
    const s = await statuses(
      freshApp({ crawlerDns: dns }),
      OVER,
      () => ({ ...viaCloudflare(GOOGLEBOT), "user-agent": GOOGLEBOT_UA }),
      peer(PROXY),
      "/badge.svg"
    );
    expect(s).not.toContain(429);
  });

  test("past Cloudflare, a crawler's address in a header exempts nothing", async () => {
    const s = await statuses(
      freshApp({ crawlerDns: dns }),
      OVER,
      () => ({
        "cf-connecting-ip": GOOGLEBOT,
        "x-forwarded-for": CONNECTS_FROM,
        "user-agent": GOOGLEBOT_UA,
      }),
      peer(PROXY),
      "/badge.svg"
    );
    expect(refused(s)).toBe(30);
  });
});

describe("the share of live lookups is kept by the same address", () => {
  let restore: (() => void) | null = null;
  afterEach(() => {
    restore?.();
    restore = null;
  });

  async function shareKeys(headers: (i: number) => Headers): Promise<string[]> {
    const db = makeSyntheticDb();
    const app = createApp(db);
    setAssignmentFetcher(async () => []);
    const keys: string[] = [];
    const standing = spyOn(LookupBudget.prototype, "standing").mockImplementation((key: string) => {
      keys.push(key);
      return { inHand: 0, taken: 0 };
    });
    restore = () => {
      standing.mockRestore();
      setAssignmentFetcher(null);
      db.close();
    };
    const date = new Date(Date.now() + 3600_000).toISOString().slice(0, 10);
    for (let i = 0; i < 3; i++) {
      const res = await app.dispatch(
        req(`/api/check-flight?flight_number=UA${7100 + i}&date=${date}`, HOST, {
          headers: { "user-agent": "Mozilla/5.0 Chrome/141.0 Safari/537.36", ...headers(i) },
        }),
        peer(PROXY)
      );
      expect(res.status).toBe(200);
    }
    return keys;
  }

  test("past Cloudflare, one connecting address holds one share", async () => {
    const keys = await shareKeys((i) => ({
      "cf-connecting-ip": `192.0.2.${i}`,
      "x-forwarded-for": CONNECTS_FROM,
    }));
    expect(keys.length).toBeGreaterThan(0);
    expect(new Set(keys)).toEqual(new Set([`api:${CONNECTS_FROM}`]));
  });

  test("through Cloudflare, each visitor holds its own", async () => {
    const keys = await shareKeys((i) => viaCloudflare(`203.0.113.${10 + i}`));
    expect(new Set(keys)).toEqual(
      new Set(["api:203.0.113.10", "api:203.0.113.11", "api:203.0.113.12"])
    );
  });
  test("through Cloudflare, an IPv6 caller taking a new address each lookup holds one share", async () => {
    // One /64 (RFC 3849's documentation range), a new address every time,
    // as a host handed the whole /64 can.
    const keys = await shareKeys((i) =>
      viaCloudflare(
        `2001:db8:7:1:${(i + 1).toString(16)}::${((i + 1) * 4099).toString(16)}`,
        CF_EDGE_V6
      )
    );
    expect(keys.length).toBeGreaterThan(0);
    expect(new Set(keys)).toEqual(new Set(["api:v6:20010db800070001"]));
  });

  test("through Cloudflare, two /64s and an IPv4 address are three callers", async () => {
    const visitors = ["2001:db8:7:1::5", "2001:db8:7:2::5", "203.0.113.10"];
    const keys = await shareKeys((i) => viaCloudflare(visitors[i], CF_EDGE_V6));
    expect(new Set(keys)).toEqual(
      new Set(["api:v6:20010db800070001", "api:v6:20010db800070002", "api:203.0.113.10"])
    );
  });
});

describe("a lookup share's caller is an IPv4 address or an IPv6 /64", () => {
  test("addresses in one /64 are one caller; another /64 is another", () => {
    const one = lookupShareKey("api", "2001:db8:7:1::1");
    expect(lookupShareKey("api", "2001:0db8:0007:0001:ffff:ffff:ffff:ffff")).toBe(one);
    expect(lookupShareKey("api", "2001:DB8:7:1:a::b")).toBe(one);
    expect(lookupShareKey("api", "2001:db8:7:2::1")).not.toBe(one);
    expect(lookupShareKey("api", "2001:db8:8:1::1")).not.toBe(one);
  });

  test("an IPv4 address is never mistaken for a /64, however it is written", () => {
    expect(lookupShareKey("api", "203.0.113.7")).toBe("api:203.0.113.7");
    expect(lookupShareKey("api", "::ffff:203.0.113.7")).toBe("api:203.0.113.7");
    // The /64 whose top 64 bits read like 203.0.113.7 stays a /64.
    expect(lookupShareKey("api", "cb00:7107::1")).not.toBe("api:203.0.113.7");
    expect(capBucket("cb00:7107::1").startsWith("v6:")).toBe(true);
  });

  test("ranges whose /64 is shared by many callers keep each address apart", () => {
    // IPv4 in hex inside ::/64, NAT64 and Teredo carry the caller in the low
    // bits: keyed by /64 they would all be one caller.
    for (const [a, b] of [
      ["::ffff:cb00:7107", "::ffff:cb00:7108"],
      ["64:ff9b::cb00:7107", "64:ff9b::cb00:7108"],
      ["64:ff9b:1::cb00:7107", "64:ff9b:1::cb00:7108"],
      ["2001:0:4136:e378:8000:63bf:3fff:fdd2", "2001:0:4136:e378:8000:63bf:3fff:fdd3"],
    ]) {
      expect(capBucket(a)).not.toBe(capBucket(b));
      expect(capBucket(a)).toBe(capBucket(a.toUpperCase()));
    }
  });

  test("the meter keeps its own share, and an address it cannot read stays as given", () => {
    expect(lookupShareKey("ext", "2001:db8:7:1::1")).not.toBe(
      lookupShareKey("api", "2001:db8:7:1::1")
    );
    expect(lookupShareKey("api", "unknown")).toBe("api:unknown");
  });
});
