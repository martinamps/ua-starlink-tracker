/**
 * Cloudflare's edge ranges: the trust list behind "came through Cloudflare"
 * (client-ip.ts). Only a hop from one of these ranges is believed when it
 * hands us cf-connecting-ip, so an entry that is too wide, or names an
 * address anyone can connect from, lets a caller pick the address the
 * limiter counts them by.
 *
 * The list is the built-in one below, read by hand, plus whatever the read
 * of Cloudflare's published list (scripts/cloudflare-ranges.ts) has added
 * since. A read only adds: a published range is added when it passes the
 * rule here, and one Cloudflare stops listing stays held and is counted. An
 * added range goes only when a person removes it from the stored row, and a
 * built-in one only with a deploy (docs/OBSERVABILITY.md says how). A range
 * that fails the rule is left out and counted, so a person decides.
 */

import { type ParsedPrefix, PrefixSet, ipToBigint, parseCidr } from "../utils/ip-prefix";

// cloudflare.com/ips-v4 and /ips-v6, and api.cloudflare.com/client/v4/ips,
// read 27 Nov 2026 and again 6 Dec 2026: the same 15 and 7.
export const BUILT_IN_CLOUDFLARE_RANGES: readonly string[] = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];

/** Widest and narrowest prefix an added range may have. The widest are the
 * widest Cloudflare has published (104.16.0.0/13, 2a06:98c0::/29); the
 * narrowest are the smallest blocks routed on the internet. Anything wider
 * is a mistake or a forgery until a person adds it by hand. */
const PREFIX_BOUNDS = {
  v4: { widest: 13, narrowest: 24 },
  v6: { widest: 29, narrowest: 48 },
} as const;

/** Cloudflare's list has grown by one range at a time when it grew at all,
 * so one read adds at most this many, or is refused whole. */
export const MAX_ADDED_PER_READ = 4;
/** Ranges held beyond the built-in list, in all. */
export const MAX_ADDED_HELD = 16;
/** A read with more entries than this is not Cloudflare's list (22 today). */
const MAX_PUBLISHED = 64;

// IANA's special-purpose registries (RFC 6890 and successors): unspecified,
// private, shared, loopback, link-local, documentation, benchmarking,
// relay, multicast and reserved space. IPv6 must also be global unicast.
const RESERVED: readonly ParsedPrefix[] = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.31.196.0/24",
  "192.52.193.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "192.175.48.0/24",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
  "2001::/23",
  "2001:db8::/32",
  "2002::/16",
  "2620:4f:8000::/48",
  "3fff::/20",
].flatMap((cidr) => parseCidr(cidr) ?? []);
const GLOBAL_UNICAST_V6 = parseCidr("2000::/3") as ParsedPrefix;

export type RangeRefusal =
  | "unparsable"
  | "host_bits" // an address inside the range, not the range's own start
  | "too_wide"
  | "too_narrow"
  | "reserved"; // overlaps private, documentation, multicast or other reserved space

/** Why an entry may not be trusted as Cloudflare's, or null when it may. */
export function rangeRefusal(cidr: string): RangeRefusal | null {
  const c = cidr.trim();
  const p = parseCidr(c);
  if (!p) return "unparsable";
  const [start, length] = c.split("/");
  if (ipToBigint(start)?.value !== p.lo) return "host_bits";
  const bits = Number(length);
  const bounds = p.v6 ? PREFIX_BOUNDS.v6 : PREFIX_BOUNDS.v4;
  if (bits < bounds.widest) return "too_wide";
  if (bits > bounds.narrowest) return "too_narrow";
  if (p.v6 && (p.lo < GLOBAL_UNICAST_V6.lo || p.hi > GLOBAL_UNICAST_V6.hi)) return "reserved";
  if (RESERVED.some((r) => r.v6 === p.v6 && p.lo <= r.hi && p.hi >= r.lo)) return "reserved";
  return null;
}

function parseTrusted(cidrs: readonly string[]): ParsedPrefix[] {
  return cidrs.flatMap((cidr) =>
    rangeRefusal(cidr) === null ? (parseCidr(cidr.trim()) ?? []) : []
  );
}

const BUILT_IN = parseTrusted(BUILT_IN_CLOUDFLARE_RANGES);
let added: string[] = [];
let held = new PrefixSet(BUILT_IN);

/** Is this address inside a range we hold as Cloudflare's? */
export function isCloudflareAddress(addr: string): boolean {
  return held.contains(addr);
}

/** The ranges held beyond the built-in list. */
export function addedCloudflareRanges(): readonly string[] {
  return added;
}

/**
 * Trust these ranges beside the built-in list, replacing what was added
 * before. Each is checked again here, so a stored list that was edited by
 * hand, or written by an older rule, can't widen the trust: an entry that
 * fails is dropped, and past MAX_ADDED_HELD the rest are.
 */
export function adoptCloudflareRanges(ranges: readonly string[]): readonly string[] {
  const builtIn = new PrefixSet(BUILT_IN);
  const kept: string[] = [];
  for (const cidr of ranges) {
    if (kept.length >= MAX_ADDED_HELD) break;
    const p = rangeRefusal(cidr) === null ? parseCidr(cidr.trim()) : null;
    if (p && !builtIn.containsPrefix(p) && !kept.includes(p.cidr)) kept.push(p.cidr);
  }
  added = kept;
  held = new PrefixSet([...BUILT_IN, ...parseTrusted(kept)]);
  return kept;
}

export interface CloudflareRead {
  ipv4: string[];
  ipv6: string[];
  etag: string | null;
}

/** api.cloudflare.com/client/v4/ips's answer, or why it isn't one. */
export function parseCloudflareAnswer(body: string): CloudflareRead | { refused: string } {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return { refused: "not JSON" };
  }
  const o = json as {
    success?: unknown;
    result?: { ipv4_cidrs?: unknown; ipv6_cidrs?: unknown; etag?: unknown };
  };
  if (o?.success !== true) return { refused: "success is not true" };
  const strings = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((x) => typeof x === "string");
  if (!strings(o.result?.ipv4_cidrs) || !strings(o.result?.ipv6_cidrs)) {
    return { refused: "no ipv4_cidrs and ipv6_cidrs lists" };
  }
  return {
    ipv4: o.result.ipv4_cidrs,
    ipv6: o.result.ipv6_cidrs,
    etag: typeof o.result.etag === "string" ? o.result.etag.slice(0, 64) : null,
  };
}

export interface ReadReview {
  /** Set when the whole read is refused: nothing is added. */
  refused: string | null;
  /** Ranges to hold beyond the built-in list after this read: the ones held
   * already, then the new ones. */
  added: string[];
  /** Ranges this read adds. */
  adding: string[];
  /** Published entries left out by the rule, and why. */
  leftOut: Array<{ cidr: string; why: RangeRefusal }>;
}

/**
 * What one read of Cloudflare's list changes. Only adds: a range Cloudflare
 * no longer lists stays held, and is counted by cloudflareDrift.
 *
 * The whole read is refused, and the held list kept, when it holds more
 * than MAX_PUBLISHED entries, when it lists fewer than half of the built-in
 * ranges (not Cloudflare's list, whatever it is), when it would add more
 * than MAX_ADDED_PER_READ, or when the held additions would pass
 * MAX_ADDED_HELD.
 */
export function reviewCloudflareRead(
  read: CloudflareRead,
  heldAdded: readonly string[]
): ReadReview {
  const published = [...read.ipv4, ...read.ipv6];
  const none = { added: [...heldAdded], adding: [], leftOut: [] };
  if (published.length > MAX_PUBLISHED) {
    return { ...none, refused: `${published.length} entries, more than ${MAX_PUBLISHED}` };
  }
  const listed = new PrefixSet(published.flatMap((cidr) => parseCidr(cidr.trim()) ?? []));
  const builtInListed = BUILT_IN.filter((p) => listed.containsPrefix(p)).length;
  if (builtInListed * 2 < BUILT_IN.length) {
    return {
      ...none,
      refused: `lists ${builtInListed} of the ${BUILT_IN.length} built-in ranges`,
    };
  }

  const holding = new PrefixSet([...BUILT_IN, ...parseTrusted(heldAdded)]);
  const leftOut: ReadReview["leftOut"] = [];
  const adding: string[] = [];
  for (const raw of published) {
    const cidr = raw.trim();
    const why = rangeRefusal(cidr);
    if (why) {
      leftOut.push({ cidr: cidr.slice(0, 64), why });
      continue;
    }
    const p = parseCidr(cidr) as ParsedPrefix;
    if (!holding.containsPrefix(p) && !adding.includes(p.cidr)) adding.push(p.cidr);
  }
  if (adding.length > MAX_ADDED_PER_READ) {
    return {
      ...none,
      refused: `would add ${adding.length} ranges at once, more than ${MAX_ADDED_PER_READ}`,
    };
  }
  if (heldAdded.length + adding.length > MAX_ADDED_HELD) {
    return { ...none, refused: `would hold more than ${MAX_ADDED_HELD} added ranges` };
  }
  return { refused: null, added: [...heldAdded, ...adding], adding, leftOut };
}

/** How the held list and the last published one differ: published ranges we
 * don't trust (the rule left them out), and trusted ones no longer listed. */
export function cloudflareDrift(published: readonly string[]): {
  missing: number;
  unpublished: number;
} {
  const listed = new PrefixSet(published.flatMap((cidr) => parseCidr(cidr.trim()) ?? []));
  const trusted = [...BUILT_IN, ...parseTrusted(added)];
  return {
    missing: published.filter((cidr) => {
      const p = parseCidr(cidr.trim());
      return !p || !held.containsPrefix(p);
    }).length,
    unpublished: trusted.filter((p) => !listed.containsPrefix(p)).length,
  };
}
