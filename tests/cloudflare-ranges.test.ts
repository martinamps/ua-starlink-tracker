/**
 * The trust list of Cloudflare's edge ranges grows at run time from
 * Cloudflare's published list (scripts/cloudflare-ranges.ts), under the rule
 * in server/cloudflare-ranges.ts. Every read here is a stand-in: no test
 * reaches Cloudflare.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SITES } from "../src/airlines/registry";
import { getMeta, setMeta, setupTables } from "../src/database/database";
import { failureKindOf, readSourceState } from "../src/database/source-health";
import { COUNTERS, GAUGES, metrics } from "../src/observability/metrics";
import {
  fetchCloudflareList,
  loadStoredCloudflareRanges,
  readStoredRanges,
  removeAddedCloudflareRange,
  runCloudflareRangesSync,
  startCloudflareRangesJob,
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
import { type ParsedPrefix, PrefixSet, parseCidr } from "../src/utils/ip-prefix";
import type { JobClock } from "../src/utils/job-runner";
import { closeBrowser, req } from "./helpers";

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
const refusing = async (): Promise<string> => {
  throw new Error("stand-in: no read here");
};

function freshDb(): Database {
  const db = new Database(":memory:");
  setupTables(db);
  return db;
}

/** The stored row as another process's read, or a person's edit, left it. */
function storeRow(db: Database, added: string[], readAt: number, published = [...V4, ...V6]) {
  setMeta(
    db,
    "cloudflare_ranges",
    JSON.stringify({ added, published, etag: "stand-in", readAt }),
    "ALL"
  );
}

/** n public ranges outside the built-in list, one per /16. */
const publicRanges = (n: number, from = 1) =>
  Array.from({ length: n }, (_, i) => `45.${i + from}.0.0/16`);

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
    const held = publicRanges(MAX_ADDED_HELD);
    storeRow(db, held, T0 - 13 * HOUR);
    loadStoredCloudflareRanges(db);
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
      [plain({ "x-forwarded-for": `::ffff:${BUILT_IN_EDGE}` }), peer(PROXY), "cloudflare"],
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

describe("the caps and bounds, at their exact edges", () => {
  async function readOnce(body: string, held: string[] = []) {
    const db = freshDb();
    adoptCloudflareRanges([]);
    if (held.length > 0) {
      storeRow(db, held, T0 - 13 * HOUR);
      loadStoredCloudflareRanges(db);
    }
    return runCloudflareRangesSync(db, { fetchList: serving(body), now: T0 });
  }

  test("a read adds 4 new ranges, and is refused whole at 5", async () => {
    expect((await readOnce(answer([...V4, ...publicRanges(4)]))).adding).toHaveLength(4);
    const five = await readOnce(answer([...V4, ...publicRanges(5)]));
    expect(five.outcome).toBe("refused");
    expect(addedCloudflareRanges()).toEqual([]);
  });

  test("16 ranges are held beyond the built-in list, and a read that would make 17 is refused", async () => {
    const fifteen = publicRanges(15);
    const ok = await readOnce(answer([...V4, ...fifteen, NEW_V4]), fifteen);
    expect(ok.outcome).toBe("success");
    expect(addedCloudflareRanges()).toHaveLength(16);

    const sixteen = publicRanges(16);
    const over = await readOnce(answer([...V4, ...sixteen, NEW_V4]), sixteen);
    expect(over.outcome).toBe("refused");
    expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(false);
  });

  test("a read of 64 entries is taken, and one of 65 refused", async () => {
    // Repeats of a built-in range: nothing new, so only the count decides.
    const fill = (n: number) => answer([...V4, ...Array(n - 22).fill(V4[0])]);
    expect((await readOnce(fill(64))).outcome).toBe("success");
    const r65 = await readOnce(fill(65));
    expect(r65.outcome).toBe("refused");
  });

  test("a read listing 11 of the 22 built-in ranges is taken, and one listing 10 refused", async () => {
    const half = BUILT_IN_CLOUDFLARE_RANGES.slice(0, 11);
    const v4 = (l: readonly string[]) => l.filter((c) => !c.includes(":"));
    const v6 = (l: readonly string[]) => l.filter((c) => c.includes(":"));
    expect((await readOnce(answer(v4(half), v6(half)))).outcome).toBe("success");
    const ten = half.slice(0, 10);
    expect((await readOnce(answer(v4(ten), v6(ten)))).outcome).toBe("refused");
  });

  test("small blocks at the built-in ranges' starts don't count as listing them", async () => {
    const starts = BUILT_IN_CLOUDFLARE_RANGES.map((c) =>
      c.includes(":") ? `${c.split("/")[0]}/48` : `${c.split("/")[0]}/24`
    );
    const r = await readOnce(
      answer(
        starts.filter((c) => !c.includes(":")),
        starts.filter((c) => c.includes(":"))
      )
    );
    expect(r.outcome).toBe("refused");
    const prefix = (cidr: string) => parseCidr(cidr) as ParsedPrefix;
    const small = new PrefixSet([prefix("104.16.0.0/24")]);
    expect(small.containsPrefix(prefix("104.16.0.0/13"))).toBe(false);
    expect(small.containsPrefix(prefix("104.16.0.0/25"))).toBe(true);
  });

  test("a good read is due five minutes short of twelve hours, and not a moment before", async () => {
    const db = freshDb();
    let reads = 0;
    const counting = async () => {
      reads++;
      return answer();
    };
    const DUE = 12 * HOUR - 5 * 60 * 1000;
    await runCloudflareRangesSync(db, { fetchList: counting, now: T0 });
    const early = await runCloudflareRangesSync(db, { fetchList: counting, now: T0 + DUE - 1 });
    expect(early.outcome).toBe("not_due");
    const onTime = await runCloudflareRangesSync(db, { fetchList: counting, now: T0 + DUE });
    expect(onTime.outcome).toBe("success");
    expect(reads).toBe(2);
  });

  test("the boot read, 90 seconds in, is due again at the hourly pass twelve hours from boot", async () => {
    const db = freshDb();
    await runCloudflareRangesSync(db, { fetchList: serving(answer()), now: T0 + 90 * 1000 });
    const r = await runCloudflareRangesSync(db, {
      fetchList: serving(answer()),
      now: T0 + 12 * HOUR,
    });
    expect(r.outcome).toBe("success");
  });

  test("the 16 cap binds what is trusted, not only the list returned", () => {
    const db = freshDb();
    const twenty = publicRanges(20);
    storeRow(db, twenty, T0);
    expect(loadStoredCloudflareRanges(db)).toEqual(twenty.slice(0, 16));
    expect(isCloudflareAddress("45.16.0.1")).toBe(true);
    for (const n of [17, 18, 19, 20]) expect(isCloudflareAddress(`45.${n}.0.1`)).toBe(false);
  });
});

describe("a second read with an addition held", () => {
  test("adds nothing again, stores the range once, and counts it once", async () => {
    const db = freshDb();
    const list = serving(answer([...V4, NEW_V4]));
    const first = await runCloudflareRangesSync(db, { fetchList: list, now: T0 });
    expect(first.adding).toEqual([NEW_V4]);
    const second = await runCloudflareRangesSync(db, { fetchList: list, now: T0 + 13 * HOUR });
    expect(second).toMatchObject({ outcome: "success", adding: [], missing: 0, unpublished: 0 });
    expect(readStoredRanges(db)).toMatchObject({ added: [NEW_V4], readAt: T0 + 13 * HOUR });
    expect(addedCloudflareRanges()).toEqual([NEW_V4]);
    expect(
      captured.increments.filter((i) => i.name === COUNTERS.CLOUDFLARE_RANGE_ADDED)
    ).toHaveLength(1);
  });
});

describe("a pass that isn't due takes in the stored row", () => {
  test("a range another process's read added is trusted at this process's next pass", async () => {
    const db = freshDb();
    // This process booted with nothing stored; another then read and stored NEW_V4.
    loadStoredCloudflareRanges(db);
    storeRow(db, [NEW_V4], T0, [...V4, NEW_V4, ...V6]);
    expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(false);

    let reads = 0;
    const r = await runCloudflareRangesSync(db, {
      fetchList: async () => {
        reads++;
        return answer();
      },
      now: T0 + HOUR,
    });
    expect(r).toMatchObject({ outcome: "not_due", missing: 0, unpublished: 0 });
    expect(reads).toBe(0);
    expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(true);
  });

  test("a range removed by the documented command stops being trusted, with no restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-remove-"));
    const path = join(dir, "db.sqlite");
    const db = new Database(path);
    try {
      setupTables(db);
      await runCloudflareRangesSync(db, {
        fetchList: serving(answer([...V4, NEW_V4], [...V6, NEW_V6])),
        now: T0,
      });
      expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(true);

      const doc = readFileSync(join(import.meta.dir, "..", "docs/OBSERVABILITY.md"), "utf8");
      const command = doc.match(/<!-- remove-added-range -->\s*```sh\n([^\n]*)\n```/)?.[1];
      expect(command).toBe("bun src/scripts/remove-cloudflare-range.ts 203.0.113.0/24");
      const argv = (command as string).replace("203.0.113.0/24", NEW_V4).split(" ").slice(1);
      // Collected straight after, like every spawn in the suite (tests/helpers.ts says why).
      const run = async (args: string[]) => {
        const r = Bun.spawnSync([process.execPath, ...args], {
          cwd: join(import.meta.dir, ".."),
          env: { ...process.env, DB_PATH: path, NODE_ENV: "test" },
        });
        await closeBrowser(undefined);
        return r;
      };

      const done = await run(argv);
      const out = done.stdout.toString();
      expect(done.exitCode).toBe(0);
      expect(out).toContain(`Removed ${NEW_V4}`);
      expect(out).toContain(`Added ranges held now: ${NEW_V6}.`);
      expect(out).toContain("Cloudflare still listed it");

      const r = await runCloudflareRangesSync(db, { now: T0 + HOUR });
      expect(r.outcome).toBe("not_due");
      expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(false);
      expect(isCloudflareAddress(NEW_V6_EDGE)).toBe(true);
      expect(readStoredRanges(db).added).toEqual([NEW_V6]);

      const again = await run(argv);
      expect(again.exitCode).toBe(1);
      expect(again.stdout.toString()).toContain(
        `Nothing changed: ${NEW_V4} is not among the added ranges`
      );
      expect((await run(argv.slice(0, 1))).exitCode).toBe(2);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a stored row widened by hand is checked again, so it can't widen the trust", async () => {
    const db = freshDb();
    storeRow(db, ["0.0.0.0/1", "10.0.0.0/8", NEW_V4, ...publicRanges(20)], T0);
    const r = await runCloudflareRangesSync(db, { fetchList: refusing, now: T0 + HOUR });
    expect(r.outcome).toBe("not_due");
    expect(isCloudflareAddress("8.8.8.8")).toBe(false);
    expect(isCloudflareAddress(PROXY)).toBe(false);
    expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(true);
    expect(addedCloudflareRanges()).toHaveLength(16);
  });

  for (const [what, row] of [
    ["unreadable", "{not json"],
    ["without its list of additions", JSON.stringify({ readAt: T0 })],
    ["holding an entry that is not text", JSON.stringify({ added: [1, NEW_V6], readAt: T0 })],
    ["missing", null],
  ] as const) {
    test(`a row that is ${what} keeps what is held`, async () => {
      const db = freshDb();
      storeRow(db, [NEW_V4], T0);
      loadStoredCloudflareRanges(db);
      if (row === null) db.run("DELETE FROM meta WHERE key = 'ALL:cloudflare_ranges'");
      else setMeta(db, "cloudflare_ranges", row, "ALL");
      const r = await runCloudflareRangesSync(db, { fetchList: refusing, now: T0 + HOUR });
      expect(r.outcome).toBe("error");
      expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(true);
      expect(addedCloudflareRanges()).toEqual([NEW_V4]);
    });
  }
});

describe("a read in flight keeps what changed in the row meanwhile", () => {
  test("a range a person removed during the read stays removed", async () => {
    const db = freshDb();
    storeRow(db, [NEW_V4], T0 - 13 * HOUR);
    loadStoredCloudflareRanges(db);
    const r = await runCloudflareRangesSync(db, {
      fetchList: async () => {
        storeRow(db, [], T0 - 13 * HOUR);
        return answer();
      },
      now: T0,
    });
    expect(r).toMatchObject({ outcome: "success", adding: [], unpublished: 0 });
    expect(readStoredRanges(db).added).toEqual([]);
    expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(false);
  });

  test("a range another process added during the read is kept, and not counted again", async () => {
    const db = freshDb();
    const r = await runCloudflareRangesSync(db, {
      fetchList: async () => {
        storeRow(db, [NEW_V6], T0, [...V4, ...V6, NEW_V6]);
        return answer([...V4, NEW_V4], [...V6, NEW_V6]);
      },
      now: T0,
    });
    expect(r.adding).toEqual([NEW_V4]);
    expect(readStoredRanges(db).added).toEqual([NEW_V6, NEW_V4]);
    expect(isCloudflareAddress(NEW_V6_EDGE)).toBe(true);
  });
});

describe("a restart after the stored row broke", () => {
  /** What a new process does at boot: forget what was held, then load. */
  const restart = (db: Database) => {
    adoptCloudflareRanges([]);
    return loadStoredCloudflareRanges(db);
  };
  const ROW = "ALL:cloudflare_ranges";
  const COPY = "ALL:cloudflare_ranges_copy";

  for (const [what, breakRow] of [
    ["unreadable", (db: Database) => setMeta(db, "cloudflare_ranges", "{not json", "ALL")],
    ["missing", (db: Database) => db.run(`DELETE FROM meta WHERE key = '${ROW}'`)],
    [
      "holding an entry that is not text",
      (db: Database) =>
        setMeta(db, "cloudflare_ranges", JSON.stringify({ added: [7], readAt: T0 }), "ALL"),
    ],
  ] as const) {
    test(`a row that is ${what} at boot: its copy is trusted`, async () => {
      const db = freshDb();
      await runCloudflareRangesSync(db, {
        fetchList: serving(answer([...V4, NEW_V4], [...V6, NEW_V6])),
        now: T0,
      });
      breakRow(db);
      expect(restart(db)).toEqual([NEW_V4, NEW_V6]);
      expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(true);
      expect(isCloudflareAddress(NEW_V6_EDGE)).toBe(true);
    });
  }

  test("more than 4 added ranges come back, and the next read takes them and repairs the row", async () => {
    const db = freshDb();
    const six = publicRanges(6);
    await runCloudflareRangesSync(db, {
      fetchList: serving(answer([...V4, ...six.slice(0, 3)])),
      now: T0,
    });
    await runCloudflareRangesSync(db, {
      fetchList: serving(answer([...V4, ...six])),
      now: T0 + 12 * HOUR,
    });
    expect(addedCloudflareRanges()).toEqual(six);

    setMeta(db, "cloudflare_ranges", "{not json", "ALL");
    expect(restart(db)).toEqual(six);
    const r = await runCloudflareRangesSync(db, {
      fetchList: serving(answer([...V4, ...six])),
      now: T0 + 24 * HOUR,
    });
    expect(r).toMatchObject({ outcome: "success", adding: [] });
    expect(readStoredRanges(db).added).toEqual(six);
    expect(getMeta(db, "cloudflare_ranges_copy", "ALL")).toBe(
      getMeta(db, "cloudflare_ranges", "ALL")
    );
  });

  test("with both copies broken or missing, only the built-in list is trusted", async () => {
    const db = freshDb();
    await runCloudflareRangesSync(db, { fetchList: serving(answer([...V4, NEW_V4])), now: T0 });
    setMeta(db, "cloudflare_ranges", "{not json", "ALL");
    setMeta(db, "cloudflare_ranges_copy", "[", "ALL");
    expect(restart(db)).toEqual([]);
    db.run(`DELETE FROM meta WHERE key IN ('${ROW}', '${COPY}')`);
    expect(restart(db)).toEqual([]);
    expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(false);
  });

  test("a copy widened by hand is checked again, like the row", () => {
    const db = freshDb();
    setMeta(db, "cloudflare_ranges", "{not json", "ALL");
    setMeta(
      db,
      "cloudflare_ranges_copy",
      JSON.stringify({ added: ["0.0.0.0/1", "10.0.0.0/8", NEW_V4], readAt: T0 }),
      "ALL"
    );
    expect(restart(db)).toEqual([NEW_V4]);
    expect(isCloudflareAddress("8.8.8.8")).toBe(false);
  });
});

describe("removing an added range", () => {
  async function holding(db: Database, v4: string[], v6: string[] = []) {
    await runCloudflareRangesSync(db, {
      fetchList: serving(answer([...V4, ...v4], [...V6, ...v6])),
      now: T0,
    });
  }

  test("takes it out of both copies, so a restart with a broken row doesn't bring it back", async () => {
    const db = freshDb();
    await holding(db, [NEW_V4], [NEW_V6]);
    const r = removeAddedCloudflareRange(db, NEW_V4);
    expect(r).toEqual({ removed: NEW_V4, added: [NEW_V6], stillPublished: true, readAt: T0 });
    setMeta(db, "cloudflare_ranges", "{not json", "ALL");
    adoptCloudflareRanges([]);
    expect(loadStoredCloudflareRanges(db)).toEqual([NEW_V6]);
  });

  test("matches the range however it is spelled", () => {
    const db = freshDb();
    storeRow(db, ["2a10:50c0::/32"], T0, [...V4, ...V6]);
    const r = removeAddedCloudflareRange(db, " 2A10:50C0:0::/32 ");
    expect(r).toMatchObject({ removed: "2a10:50c0::/32", added: [], stillPublished: false });
    expect(readStoredRanges(db).added).toEqual([]);
  });

  test("changes nothing when the range isn't held, and names a built-in one", async () => {
    const db = freshDb();
    await holding(db, [NEW_V4]);
    const before = getMeta(db, "cloudflare_ranges", "ALL");
    expect(removeAddedCloudflareRange(db, "45.9.0.0/16")).toEqual({
      refused: "45.9.0.0/16 is not among the added ranges",
      added: [NEW_V4],
    });
    const builtIn = removeAddedCloudflareRange(db, "104.16.0.0/13");
    expect("refused" in builtIn && builtIn.refused).toContain("is built in");
    expect(getMeta(db, "cloudflare_ranges", "ALL")).toBe(before);
    expect(removeAddedCloudflareRange(freshDb(), NEW_V4)).toEqual({
      refused: "no stored list of added ranges",
      added: [],
    });
  });

  test("works from the copy when the row is broken, and repairs the row", async () => {
    const db = freshDb();
    await holding(db, [NEW_V4], [NEW_V6]);
    setMeta(db, "cloudflare_ranges", "{not json", "ALL");
    expect(removeAddedCloudflareRange(db, NEW_V6)).toMatchObject({
      removed: NEW_V6,
      added: [NEW_V4],
    });
    expect(readStoredRanges(db).added).toEqual([NEW_V4]);
  });
});

describe("a read whose write fails", () => {
  for (const key of ["cloudflare_ranges", "cloudflare_ranges_copy"]) {
    test(`a refused write of ${key} stores nothing, trusts nothing new, and is counted`, async () => {
      const db = freshDb();
      await runCloudflareRangesSync(db, { fetchList: serving(answer([...V4, NEW_V4])), now: T0 });
      const before = [
        getMeta(db, "cloudflare_ranges", "ALL"),
        getMeta(db, "cloudflare_ranges_copy", "ALL"),
      ];
      db.run(
        `CREATE TRIGGER refuse BEFORE INSERT ON meta WHEN NEW.key = 'ALL:${key}' BEGIN SELECT RAISE(ABORT, 'stand-in: disk full'); END`
      );
      captured.increments.length = 0;
      const r = await runCloudflareRangesSync(db, {
        fetchList: serving(answer([...V4, NEW_V4], [...V6, NEW_V6])),
        now: T0 + 12 * HOUR,
      });
      expect(r.outcome).toBe("error");
      expect(isCloudflareAddress(NEW_V6_EDGE)).toBe(false);
      expect(addedCloudflareRanges()).toEqual([NEW_V4]);
      expect([
        getMeta(db, "cloudflare_ranges", "ALL"),
        getMeta(db, "cloudflare_ranges_copy", "ALL"),
      ]).toEqual(before);
      expect(readSourceState(db, "cloudflare_ranges", "ALL")?.lastFailureKind).toBe("error");
      expect(captured.increments.some((i) => i.name === COUNTERS.SOURCE_FAILURE)).toBe(true);
    });
  }

  test("the write holds the lock from its start: another connection can't write between its read and its write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-lock-"));
    const path = join(dir, "db.sqlite");
    const a = new Database(path);
    a.exec("PRAGMA journal_mode = WAL");
    setupTables(a);
    const b = new Database(path);
    b.exec("PRAGMA busy_timeout = 0");
    const original = { log: console.log, error: console.error };
    let otherWrite: "refused" | "written" | null = null;
    // The take-in inside the write logs what it took in; another process
    // writes at that moment.
    const hook = (line: unknown) => {
      if (otherWrite || !String(line).includes("took in the stored list")) return;
      try {
        b.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('ALL:other', 'x')");
        otherWrite = "written";
      } catch {
        otherWrite = "refused";
      }
    };
    console.log = hook;
    console.error = hook;
    try {
      const r = await runCloudflareRangesSync(a, {
        fetchList: async () => {
          storeRow(a, [NEW_V6], T0, [...V4, ...V6, NEW_V6]);
          return answer([...V4, NEW_V4], [...V6, NEW_V6]);
        },
        now: T0,
      });
      expect(otherWrite).toBe("refused");
      expect(r.outcome).toBe("success");
      expect(readStoredRanges(a).added).toEqual([NEW_V6, NEW_V4]);
    } finally {
      console.log = original.log;
      console.error = original.error;
      b.close();
      a.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the real read", () => {
  type Seen = { url: string; init: RequestInit };
  function fakeFetch(reply: () => Response) {
    const seen: Seen[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return reply();
    };
    return { seen, fetchImpl };
  }
  const bytes = (n: number) => "x".repeat(n);
  /** A body with no declared length, in odd-sized chunks, so only the
   * streamed count can refuse it and a character may straddle two chunks. */
  const streamed = (text: string) => {
    const all = new TextEncoder().encode(text);
    let at = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          if (at >= all.length) return c.close();
          c.enqueue(all.slice(at, at + 4099));
          at += 4099;
        },
      })
    );
  };
  const LIMIT = 64 * 1024;

  test("asks Cloudflare's own secure address, refuses redirects, and runs under a timeout", async () => {
    const f = fakeFetch(() => new Response(answer()));
    expect(await fetchCloudflareList({ fetchImpl: f.fetchImpl })).toBe(answer());
    expect(f.seen).toHaveLength(1);
    const [{ url, init }] = f.seen;
    expect(url).toBe("https://api.cloudflare.com/client/v4/ips");
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect((init.signal as AbortSignal).aborted).toBe(false);
    expect(new Headers(init.headers).get("user-agent")).toContain("ua-starlink-tracker");
  });

  test("asks for the answer unencoded, and takes it as it comes over the wire", async () => {
    const f = fakeFetch(() => new Response(answer()));
    await fetchCloudflareList({ fetchImpl: f.fetchImpl });
    const [{ init }] = f.seen;
    expect(new Headers(init.headers).get("accept-encoding")).toBe("identity");
    expect((init as { decompress?: boolean }).decompress).toBe(false);
  });

  test("an encoded answer is refused before its body is read", async () => {
    for (const encoding of ["gzip", "br", "deflate, gzip"]) {
      let pulled = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          if (pulled === 1024) return c.close();
          pulled++;
          c.enqueue(new Uint8Array(1024));
        },
      });
      const f = fakeFetch(() => new Response(body, { headers: { "content-encoding": encoding } }));
      await expect(fetchCloudflareList({ fetchImpl: f.fetchImpl })).rejects.toThrow("encoded");
      expect(pulled).toBeLessThanOrEqual(1);
    }
    const plain = fakeFetch(
      () => new Response(answer(), { headers: { "content-encoding": "identity" } })
    );
    expect(await fetchCloudflareList({ fetchImpl: plain.fetchImpl })).toBe(answer());
  });

  test("an error status is thrown, and counted as the failure it is", async () => {
    for (const [status, kind] of [
      [503, "error"],
      [403, "blocked"],
      [429, "blocked"],
    ] as const) {
      const f = fakeFetch(() => new Response(answer(), { status }));
      const err = await fetchCloudflareList({ fetchImpl: f.fetchImpl }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(failureKindOf(err)).toBe(kind);
    }
  });

  test("takes a body of exactly 64 KB, and refuses one byte more", async () => {
    const at = fakeFetch(() => streamed(bytes(LIMIT)));
    expect(await fetchCloudflareList({ fetchImpl: at.fetchImpl })).toHaveLength(LIMIT);
    const over = fakeFetch(() => streamed(bytes(LIMIT + 1)));
    await expect(fetchCloudflareList({ fetchImpl: over.fetchImpl })).rejects.toThrow("ran past");
  });

  test("counts bytes, not characters", async () => {
    // 32,769 two-byte characters: under 64 K characters, over 64 KB.
    const f = fakeFetch(() => streamed("é".repeat(LIMIT / 2 + 1)));
    await expect(fetchCloudflareList({ fetchImpl: f.fetchImpl })).rejects.toThrow("ran past");
    const ok = fakeFetch(() => streamed("é".repeat(LIMIT / 2)));
    expect(await fetchCloudflareList({ fetchImpl: ok.fetchImpl })).toBe("é".repeat(LIMIT / 2));
  });

  test("a declared length past the limit is refused before the body is read", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulled === 1024) return c.close();
        pulled++;
        c.enqueue(new Uint8Array(1024));
      },
    });
    const f = fakeFetch(
      () => new Response(body, { headers: { "content-length": String(LIMIT + 1) } })
    );
    await expect(fetchCloudflareList({ fetchImpl: f.fetchImpl })).rejects.toThrow("declared");
    expect(pulled).toBeLessThanOrEqual(1);
  });

  describe("over a real socket, on this machine only", () => {
    let server: ReturnType<typeof Bun.serve>;
    let base: string;
    const hits: string[] = [];
    let sent = 0;
    let cancelled = false;
    const TOTAL = 32 * 1024 * 1024;
    const CHUNK = 16 * 1024;
    /** 256 MB of zeros, gzipped to about 250 KB. */
    let bomb: Uint8Array;
    let gzippedAnswer: Uint8Array;
    const gzip = async (chunks: Iterable<Uint8Array>) => {
      const cs = new CompressionStream("gzip");
      const out = new Response(cs.readable).arrayBuffer();
      const w = cs.writable.getWriter();
      for (const c of chunks) await w.write(c);
      await w.close();
      return new Uint8Array(await out);
    };
    beforeAll(async () => {
      const mb = new Uint8Array(1024 * 1024);
      bomb = await gzip(Array.from({ length: 256 }, () => mb));
      gzippedAnswer = await gzip([new TextEncoder().encode(answer())]);
    });

    beforeEach(() => {
      hits.length = 0;
      sent = 0;
      cancelled = false;
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (r) => {
          const path = new URL(r.url).pathname;
          hits.push(path);
          if (path === "/list") return new Response(answer());
          // Like Cloudflare: gzip to a caller that accepts it, plain otherwise.
          if (path === "/negotiated") {
            return /gzip/.test(r.headers.get("accept-encoding") ?? "")
              ? new Response(gzippedAnswer, { headers: { "content-encoding": "gzip" } })
              : new Response(answer());
          }
          if (path === "/bomb") {
            return new Response(bomb, {
              headers: { "content-encoding": "gzip", "content-type": "application/json" },
            });
          }
          if (path === "/redirect") {
            return new Response(null, { status: 302, headers: { location: `${base}/list` } });
          }
          if (path === "/down") return new Response("down", { status: 503 });
          if (path === "/huge") {
            return new Response(
              new ReadableStream<Uint8Array>({
                async pull(c) {
                  if (cancelled || sent >= TOTAL) return c.close();
                  // Paced, so what was sent when the read gave up is what it asked for.
                  await new Promise((res) => setTimeout(res, 1));
                  sent += CHUNK;
                  c.enqueue(new Uint8Array(CHUNK).fill(120));
                },
                cancel() {
                  cancelled = true;
                },
              })
            );
          }
          if (path === "/drip") {
            return new Response(
              new ReadableStream<Uint8Array>({
                async pull(c) {
                  c.enqueue(new TextEncoder().encode(" "));
                  await new Promise((res) => setTimeout(res, 50));
                },
              })
            );
          }
          if (path === "/silent") {
            return new Promise<Response>((res) =>
              r.signal.addEventListener("abort", () => res(new Response(null)))
            );
          }
          return new Response("no", { status: 404 });
        },
      });
      base = `http://127.0.0.1:${server.port}`;
    });
    afterEach(() => server.stop(true));

    test("reads a plain answer", async () => {
      expect(await fetchCloudflareList({ url: `${base}/list` })).toBe(answer());
    });

    test("a server that compresses for those who accept it answers plainly", async () => {
      expect(await fetchCloudflareList({ url: `${base}/negotiated` })).toBe(answer());
    });

    test("a compressed answer that unpacks to 256 MB is refused without unpacking it", async () => {
      Bun.gc(true);
      const before = process.memoryUsage().rss;
      let peak = before;
      const sample = setInterval(() => {
        peak = Math.max(peak, process.memoryUsage().rss);
      }, 2);
      const err = await fetchCloudflareList({ url: `${base}/bomb`, timeoutMs: 5000 }).catch(
        (e) => e
      );
      await new Promise((res) => setTimeout(res, 300));
      clearInterval(sample);
      peak = Math.max(peak, process.memoryUsage().rss);
      expect(String(err)).toContain("encoded (gzip)");
      // Unpacked ahead of the reader, it took 85 to 430 MB.
      expect(peak - before).toBeLessThan(32 * 1024 * 1024);
    });

    test("a redirect is refused, and its target never asked", async () => {
      const err = await fetchCloudflareList({ url: `${base}/redirect` }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(hits).toEqual(["/redirect"]);
    });

    test("an error status is thrown", async () => {
      await expect(fetchCloudflareList({ url: `${base}/down` })).rejects.toThrow("HTTP 503");
    });

    test("a huge body is cut at the limit, not read whole", async () => {
      const err = await fetchCloudflareList({ url: `${base}/huge`, timeoutMs: 3000 }).catch(
        (e) => e
      );
      const sentWhenRefused = sent;
      expect(String(err)).toContain("ran past");
      expect(sentWhenRefused).toBeLessThan(TOTAL / 4);
    });

    for (const [what, path] of [
      ["a body that never ends", "/drip"],
      ["headers that never come", "/silent"],
    ] as const) {
      test(`${what} is cut at the timeout`, async () => {
        const started = performance.now();
        const err = await fetchCloudflareList({ url: `${base}${path}`, timeoutMs: 300 }).catch(
          (e) => e
        );
        expect(err).toBeInstanceOf(Error);
        expect(failureKindOf(err)).toBe("timeout");
        expect(performance.now() - started).toBeLessThan(2000);
      });
    }
  });
});

async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(ok()).toBe(true);
}

describe("the wiring at boot", () => {
  const boot = readFileSync(join(import.meta.dir, "..", "server.ts"), "utf8");
  const at = (text: string) => boot.indexOf(text);

  test("the stored ranges are trusted before the app serves, with or without jobs", () => {
    const load = at("\nloadStoredCloudflareRanges(db);\n");
    expect(load).toBeGreaterThan(at("migrate(db);"));
    expect(load).toBeLessThan(at("createApp(db)"));
    expect(load).toBeLessThan(at("Bun.serve("));
    expect(load).toBeLessThan(at("if (JOBS_ENABLED)"));
  });

  test("the refresh job is started with the other jobs", () => {
    const start = at("  track(startCloudflareRangesJob(db));\n");
    expect(start).toBeGreaterThan(at("if (JOBS_ENABLED)"));
    expect(start).toBeLessThan(at('info("Background jobs disabled (DISABLE_JOBS=1)")'));
  });

  test("the job reads 90 seconds after boot, then passes hourly", async () => {
    let now = T0;
    const timeouts: Array<{ fn: () => void; ms: number }> = [];
    const intervals: Array<{ fn: () => void; ms: number }> = [];
    const clock: JobClock = {
      now: () => now,
      setTimeout: (fn, ms) => {
        timeouts.push({ fn, ms });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
      setInterval: (fn, ms) => {
        intervals.push({ fn, ms });
        return 0 as unknown as ReturnType<typeof setInterval>;
      },
      clearTimeout: () => {},
      clearInterval: () => {},
    };
    const db = freshDb();
    let reads = 0;
    const handle = startCloudflareRangesJob(db, {
      clock,
      fetchList: async () => {
        reads++;
        return answer([...V4, NEW_V4]);
      },
    });
    try {
      expect(timeouts.map((t) => t.ms)).toEqual([90 * 1000]);
      expect(intervals.map((i) => i.ms)).toEqual([HOUR]);
      timeouts[0].fn();
      await until(() => readStoredRanges(db).readAt === T0);
      expect(reads).toBe(1);
      expect(isCloudflareAddress(NEW_V4_EDGE)).toBe(true);

      // An hour on: not due, yet the pass takes in what another process stored.
      storeRow(db, [NEW_V4, NEW_V6], T0, [...V4, NEW_V4, ...V6, NEW_V6]);
      now += HOUR;
      intervals[0].fn();
      await until(() => isCloudflareAddress(NEW_V6_EDGE));
      expect(reads).toBe(1);
    } finally {
      handle.stop();
    }
  });
});
