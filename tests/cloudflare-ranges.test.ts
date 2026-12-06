/**
 * The trust list of Cloudflare's edge ranges grows at run time from
 * Cloudflare's published list (scripts/cloudflare-ranges.ts), under the rule
 * in server/cloudflare-ranges.ts. Every read here is a stand-in: no test
 * reaches Cloudflare.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { getMeta, setMeta, setupTables } from "../src/database/database";
import { readSourceState } from "../src/database/source-health";
import { COUNTERS, GAUGES, metrics } from "../src/observability/metrics";
import {
  loadStoredCloudflareRanges,
  readStoredRanges,
  runCloudflareRangesSync,
} from "../src/scripts/cloudflare-ranges";
import { API_RATE_LIMIT, createApp } from "../src/server/app";
import { type SocketPeer, arrivalPath, cameThroughCloudflare } from "../src/server/client-ip";
import {
  BUILT_IN_CLOUDFLARE_RANGES,
  MAX_ADDED_HELD,
  MAX_ADDED_PER_READ,
  addedCloudflareRanges,
  adoptCloudflareRanges,
  isCloudflareAddress,
  rangeRefusal,
} from "../src/server/cloudflare-ranges";
import { req } from "./helpers";

// Stand-ins: public ranges outside the built-in list, playing a range
// Cloudflare adds; a container network's address for our proxy; visitors
// from the documentation ranges.
const NEW_V4 = "185.193.28.0/22";
const NEW_V4_EDGE = "185.193.29.7";
const NEW_V6 = "2a10:50c0::/32";
const NEW_V6_EDGE = "2a10:50c0:1::9";
const PROXY = "10.0.1.5";
const BUILT_IN_EDGE = "172.71.10.10";
const HOST = SITES.united.canonicalHost;
const HOUR = 3600 * 1000;
const T0 = Date.UTC(2026, 11, 6, 6, 0, 0);

const V4 = BUILT_IN_CLOUDFLARE_RANGES.filter((c) => !c.includes(":"));
const V6 = BUILT_IN_CLOUDFLARE_RANGES.filter((c) => c.includes(":"));

function answer(ipv4: string[] = V4, ipv6: string[] = V6, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    result: { ipv4_cidrs: ipv4, ipv6_cidrs: ipv6, etag: "stand-in" },
    success: true,
    errors: [],
    messages: [],
    ...extra,
  });
}
const serving = (body: string) => async () => body;

function freshDb(): Database {
  const db = new Database(":memory:");
  setupTables(db);
  return db;
}

function captureMetrics() {
  const increments: Array<{ name: string; tags: Record<string, string | number> }> = [];
  const gauges: Array<{ name: string; value: number; tags: Record<string, string | number> }> = [];
  const original = { increment: metrics.increment, gauge: metrics.gauge };
  metrics.increment = (name, tags) => {
    increments.push({ name, tags: tags ?? {} });
  };
  metrics.gauge = (name, value, tags) => {
    gauges.push({ name, value, tags: tags ?? {} });
  };
  return {
    increments,
    gauges,
    restore: () => {
      metrics.increment = original.increment;
      metrics.gauge = original.gauge;
    },
  };
}

let captured: ReturnType<typeof captureMetrics>;
beforeEach(() => {
  adoptCloudflareRanges([]);
  captured = captureMetrics();
});
afterEach(() => {
  captured.restore();
  adoptCloudflareRanges([]);
});

describe("the rule for a published range", () => {
  test("every built-in range passes it and is trusted", () => {
    for (const cidr of BUILT_IN_CLOUDFLARE_RANGES) {
      expect(rangeRefusal(cidr), cidr).toBeNull();
      expect(isCloudflareAddress(cidr.split("/")[0]), cidr).toBe(true);
    }
  });

  test("ranges like Cloudflare's own pass", () => {
    for (const cidr of [NEW_V4, NEW_V6, "45.64.64.0/24", "2a09:8280::/29", "2400:cb01::/48"]) {
      expect(rangeRefusal(cidr), cidr).toBeNull();
    }
  });

  const refused: Array<[string, string]> = [
    // wider than any range Cloudflare has published
    ["0.0.0.0/1", "too_wide"],
    ["104.0.0.0/8", "too_wide"],
    ["104.16.0.0/12", "too_wide"],
    ["2000::/3", "too_wide"],
    ["2a06:9800::/28", "too_wide"],
    // narrower than a routed block
    ["185.193.28.1/32", "too_narrow"],
    ["2a10:50c0::/64", "too_narrow"],
    // private, shared, loopback, documentation, benchmarking, multicast, reserved
    ["10.0.0.0/16", "reserved"],
    ["10.0.1.0/24", "reserved"],
    ["172.16.0.0/14", "reserved"],
    ["192.168.0.0/16", "reserved"],
    ["127.0.0.0/16", "reserved"],
    ["100.64.0.0/16", "reserved"],
    ["169.254.0.0/16", "reserved"],
    ["192.0.2.0/24", "reserved"],
    ["198.18.0.0/16", "reserved"],
    ["198.51.100.0/24", "reserved"],
    ["203.0.113.0/24", "reserved"],
    ["224.0.0.0/16", "reserved"],
    ["240.0.0.0/16", "reserved"],
    ["2001:db8::/32", "reserved"],
    ["2002::/16", "too_wide"],
    ["2002:c000::/32", "reserved"],
    ["2001::/32", "reserved"],
    ["3fff::/32", "reserved"],
    ["fc00::/32", "reserved"],
    ["fd00::/32", "reserved"],
    ["fe80::/32", "reserved"],
    ["ff02::/32", "reserved"],
    ["::/32", "reserved"],
    // a range that covers reserved space is as bad as one inside it
    ["172.16.0.0/13", "reserved"],
    // not a range's own start, or not a range at all
    ["104.16.0.1/13", "host_bits"],
    ["2400:cb00::1/32", "host_bits"],
    ["173.245.48.0", "unparsable"],
    ["173.245.48.0/33", "unparsable"],
    ["::ffff:104.16.0.0/109", "unparsable"],
    ["not a range", "unparsable"],
    ["", "unparsable"],
  ];
  for (const [cidr, why] of refused) {
    test(`${cidr || "(empty)"} is refused: ${why}`, () => {
      expect(rangeRefusal(cidr)).toBe(why as ReturnType<typeof rangeRefusal>);
    });
  }

  test("a stored list re-checks every entry, so a hand edit can't widen the trust", () => {
    const kept = adoptCloudflareRanges(["0.0.0.0/1", "10.0.0.0/8", "fc00::/7", NEW_V4]);
    expect(kept).toEqual([NEW_V4]);
    expect(isCloudflareAddress("8.8.8.8")).toBe(false);
    expect(isCloudflareAddress(PROXY)).toBe(false);
    expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(true);
  });

  test("a stored list holds no more than its cap", () => {
    const many = Array.from({ length: MAX_ADDED_HELD + 5 }, (_, i) => `45.${i + 1}.0.0/16`);
    expect(adoptCloudflareRanges(many)).toHaveLength(MAX_ADDED_HELD);
  });
});

describe("a read of Cloudflare's list", () => {
  test("the same list as the built-in one adds nothing and differs in nothing", async () => {
    const db = freshDb();
    const r = await runCloudflareRangesSync(db, { fetchList: serving(answer()), now: T0 });
    expect(r).toMatchObject({ outcome: "success", adding: [], missing: 0, unpublished: 0 });
    expect(addedCloudflareRanges()).toEqual([]);
    expect(readSourceState(db, "cloudflare_ranges", "ALL")?.lastSuccessAt).toBe(T0);
  });

  test("a new range is trusted at once, stored, and trusted again after a restart", async () => {
    const db = freshDb();
    expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(false);
    const r = await runCloudflareRangesSync(db, {
      fetchList: serving(answer([...V4, NEW_V4], [...V6, NEW_V6])),
      now: T0,
    });
    expect(r.outcome).toBe("success");
    expect(r.adding).toEqual([NEW_V4, NEW_V6]);
    expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(true);
    expect(isCloudflareAddress(NEW_V6_EDGE)).toBe(true);
    expect(readStoredRanges(db)).toMatchObject({ added: [NEW_V4, NEW_V6], readAt: T0 });
    expect(
      captured.increments.filter((i) => i.name === COUNTERS.CLOUDFLARE_RANGE_ADDED)
    ).toHaveLength(2);

    adoptCloudflareRanges([]);
    expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(false);
    loadStoredCloudflareRanges(db);
    expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(true);
    expect(isCloudflareAddress(NEW_V6_EDGE)).toBe(true);
  });

  test("an entry the rule refuses is left out and counted; the rest of the read is taken", async () => {
    const db = freshDb();
    const r = await runCloudflareRangesSync(db, {
      fetchList: serving(answer([...V4, NEW_V4, "0.0.0.0/1", "10.0.0.0/16"])),
      now: T0,
    });
    expect(r).toMatchObject({ outcome: "success", adding: [NEW_V4], missing: 2, unpublished: 0 });
    expect(isCloudflareAddress(PROXY)).toBe(false);
    expect(isCloudflareAddress("8.8.8.8")).toBe(false);
    const differ = captured.gauges.filter((g) => g.name === GAUGES.CLOUDFLARE_RANGES_DIFFER);
    expect(differ.map((g) => g.tags.kind).sort()).toEqual(["missing", "unpublished"]);
    expect(differ.every((g) => g.tags.airline === "all")).toBe(true);
    expect(differ.find((g) => g.tags.kind === "missing")?.value).toBe(2);
  });

  test("a private range in the read never lets a caller past our proxy name its own address", async () => {
    const db = freshDb();
    await runCloudflareRangesSync(db, {
      fetchList: serving(answer([...V4, "10.0.0.0/16"])),
      now: T0,
    });
    const forged = new Request("http://x/", {
      headers: { "cf-connecting-ip": "192.0.2.1", "x-forwarded-for": "192.0.2.1" },
    });
    expect(cameThroughCloudflare(forged, { requestIP: () => ({ address: PROXY }) })).toBe(false);
  });

  const refusedReads: Array<[string, string]> = [
    ["an HTML error page", "<html><body>Error 1020</body></html>"],
    ["an empty body", ""],
    ["success false", answer(V4, V6, { success: false })],
    ["no lists", JSON.stringify({ success: true, result: {} })],
    [
      "lists of numbers",
      JSON.stringify({ success: true, result: { ipv4_cidrs: [1], ipv6_cidrs: [] } }),
    ],
    ["an empty list", answer([], [])],
    ["somebody else's list", answer([NEW_V4], [NEW_V6])],
    // Sixty /24s inside a built-in range: nothing new, yet not Cloudflare's list.
    [
      "too many entries",
      answer([...V4, ...Array.from({ length: 60 }, (_, i) => `104.16.${i}.0/24`)]),
    ],
    [
      "too many new ranges at once",
      answer([
        ...V4,
        ...Array.from({ length: MAX_ADDED_PER_READ + 1 }, (_, i) => `45.${i + 1}.0.0/16`),
      ]),
    ],
  ];
  for (const [what, body] of refusedReads) {
    test(`${what} is refused whole, and the list held stays`, async () => {
      const db = freshDb();
      await runCloudflareRangesSync(db, { fetchList: serving(answer([...V4, NEW_V4])), now: T0 });
      const before = getMeta(db, "cloudflare_ranges", "ALL");

      const r = await runCloudflareRangesSync(db, {
        fetchList: serving(body),
        now: T0 + 13 * HOUR,
      });
      expect(r.outcome).toBe("refused");
      expect(r.adding).toEqual([]);
      expect(addedCloudflareRanges()).toEqual([NEW_V4]);
      expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(true);
      expect(getMeta(db, "cloudflare_ranges", "ALL")).toBe(before);
      const state = readSourceState(db, "cloudflare_ranges", "ALL");
      expect(state?.lastFailureKind).toBe("refused");
      expect(state?.lastSuccessAt).toBe(T0);
    });
  }

  test("held ranges past the cap: the read that would pass it is refused", async () => {
    const db = freshDb();
    const held = Array.from({ length: MAX_ADDED_HELD }, (_, i) => `45.${i + 1}.0.0/16`);
    adoptCloudflareRanges(held);
    const r = await runCloudflareRangesSync(db, {
      fetchList: serving(answer([...V4, ...held, NEW_V4])),
      now: T0,
    });
    expect(r.outcome).toBe("refused");
    expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(false);
  });

  for (const [what, err, kind] of [
    ["a timeout", new Error("The operation timed out."), "timeout"],
    ["a refusal", new Error("Cloudflare's list answered HTTP 403"), "blocked"],
    ["a certificate failure", new Error("unable to get local issuer certificate"), "error"],
  ] as const) {
    test(`${what} keeps the last good list and is counted as ${kind}`, async () => {
      const db = freshDb();
      await runCloudflareRangesSync(db, { fetchList: serving(answer([...V4, NEW_V4])), now: T0 });
      const before = getMeta(db, "cloudflare_ranges", "ALL");

      const r = await runCloudflareRangesSync(db, {
        fetchList: async () => {
          throw err;
        },
        now: T0 + 13 * HOUR,
      });
      expect(r.outcome).toBe("error");
      expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(true);
      expect(getMeta(db, "cloudflare_ranges", "ALL")).toBe(before);
      expect(readSourceState(db, "cloudflare_ranges", "ALL")?.lastFailureKind).toBe(kind);
      const failure = captured.increments.find((i) => i.name === COUNTERS.SOURCE_FAILURE);
      expect(failure?.tags).toMatchObject({ source: "cloudflare_ranges", kind, airline: "all" });
    });
  }

  test("a good read is due again after twelve hours; a failed one at the next pass", async () => {
    const db = freshDb();
    let reads = 0;
    const counting = async () => {
      reads++;
      return answer();
    };
    await runCloudflareRangesSync(db, { fetchList: counting, now: T0 });
    const quiet = await runCloudflareRangesSync(db, { fetchList: counting, now: T0 + 11 * HOUR });
    expect(quiet.outcome).toBe("not_due");
    expect(reads).toBe(1);
    await runCloudflareRangesSync(db, {
      fetchList: async () => {
        throw new Error("down");
      },
      now: T0 + 12 * HOUR,
    });
    await runCloudflareRangesSync(db, { fetchList: counting, now: T0 + 13 * HOUR });
    expect(reads).toBe(2);
  });

  test("a range Cloudflare stops listing stays trusted, and is counted", async () => {
    const db = freshDb();
    await runCloudflareRangesSync(db, { fetchList: serving(answer([...V4, NEW_V4])), now: T0 });
    const r = await runCloudflareRangesSync(db, {
      fetchList: serving(answer()),
      now: T0 + 13 * HOUR,
    });
    expect(r).toMatchObject({ outcome: "success", missing: 0, unpublished: 1 });
    expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(true);
    expect(readStoredRanges(db).added).toEqual([NEW_V4]);
  });

  test("a pass that isn't due still gauges the held list", async () => {
    const db = freshDb();
    await runCloudflareRangesSync(db, { fetchList: serving(answer()), now: T0 });
    captured.gauges.length = 0;
    await runCloudflareRangesSync(db, { now: T0 + HOUR });
    const names = new Set(captured.gauges.map((g) => g.name));
    expect(names.has(GAUGES.CLOUDFLARE_RANGES_HELD)).toBe(true);
    expect(names.has(GAUGES.CLOUDFLARE_RANGES_DIFFER)).toBe(true);
  });

  test("a stored record that is not JSON reads as empty and trusts only the built-in list", () => {
    const db = freshDb();
    setMeta(db, "cloudflare_ranges", "{not json", "ALL");
    expect(readStoredRanges(db).added).toEqual([]);
    expect(loadStoredCloudflareRanges(db)).toEqual([]);
  });
});

const peer = (address: string | null): SocketPeer => ({
  requestIP: () => (address === null ? null : { address }),
});
const plain = (headers: Record<string, string>) => new Request("http://x/", { headers });

describe("arrivalPath", () => {
  test("names each way a request with a socket arrives", () => {
    const cases: Array<[Request, SocketPeer, string]> = [
      [plain({ "x-forwarded-for": `192.0.2.1, ${BUILT_IN_EDGE}` }), peer(PROXY), "cloudflare"],
      [plain({}), peer(BUILT_IN_EDGE), "cloudflare"],
      [plain({}), peer(`::ffff:${BUILT_IN_EDGE}`), "cloudflare"],
      [plain({ "x-forwarded-for": BUILT_IN_EDGE }), peer(null), "no_peer"],
      [plain({}), peer("127.0.0.1"), "local"],
      [plain({}), peer("::1"), "local"],
      [plain({}), peer(PROXY), "no_hop"],
      [plain({ "x-forwarded-for": "198.51.100.7, 10.0.1.1" }), peer(PROXY), "local"],
      [plain({ "x-forwarded-for": "10.0.1.1", "cf-ray": "x" }), peer("127.0.0.1"), "local"],
      [plain({ "x-forwarded-for": "192.0.2.1, " }), peer(PROXY), "no_hop"],
      [
        plain({ "x-forwarded-for": `192.0.2.1, ${NEW_V4_EDGE}`, "cf-ray": "x" }),
        peer(PROXY),
        "unlisted_edge",
      ],
      [plain({ "cf-ray": "x" }), peer(NEW_V4_EDGE), "unlisted_edge"],
      [plain({ "x-forwarded-for": "198.51.100.7" }), peer(PROXY), "direct"],
      [plain({ "cf-connecting-ip": "192.0.2.1" }), peer("198.51.100.7"), "direct"],
    ];
    for (const [r, p, path] of cases) expect(arrivalPath(r, p)).toBe(path as never);
  });
});

describe("through the limiter: a range Cloudflare adds", () => {
  const visitors = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      "cf-connecting-ip": `192.0.2.${i % 250}`,
      "x-forwarded-for": `192.0.2.${i % 250}, ${NEW_V4_EDGE}`,
      "cf-ray": "stand-in",
    }));

  async function refusals(app: ReturnType<typeof createApp>, n: number): Promise<number> {
    let refused = 0;
    for (const headers of visitors(n)) {
      const res = await app.dispatch(req("/api/fleet-summary", HOST, { headers }), peer(PROXY));
      if (res.status === 429) refused++;
    }
    return refused;
  }

  test("visitors behind an edge in a range we lack share one count; after a read, each has its own", async () => {
    const n = API_RATE_LIMIT + 30;
    const before = await refusals(createApp(freshDb()), n);
    expect(before).toBe(30);
    const unverified = captured.increments.filter((i) => i.name === COUNTERS.HTTP_UNVERIFIED);
    expect(unverified.length).toBeGreaterThan(0);
    expect(unverified.every((i) => i.tags.reason === "unlisted_edge")).toBe(true);
    expect(unverified.every((i) => typeof i.tags.airline === "string")).toBe(true);

    const db = freshDb();
    await runCloudflareRangesSync(db, { fetchList: serving(answer([...V4, NEW_V4])), now: T0 });
    captured.increments.length = 0;
    expect(await refusals(createApp(db), n)).toBe(0);
    expect(captured.increments.some((i) => i.name === COUNTERS.HTTP_UNVERIFIED)).toBe(false);
  });

  test("in-process renders have no socket and are never counted as unverified", async () => {
    const app = createApp(freshDb());
    await app.dispatch(req("/api/fleet-summary", HOST));
    expect(captured.increments.some((i) => i.name === COUNTERS.HTTP_UNVERIFIED)).toBe(false);
  });
});
