import { PrefixSet, ipToBigint, parseCidr } from "../utils/ip-prefix";
import { isCloudflareAddress } from "./cloudflare-ranges";

/**
 * The caller's address. Cloudflare sets cf-connecting-ip and refuses a request
 * that brings its own, so it goes first; x-forwarded-for is caller-settable and
 * only counts when Cloudflare is not in front (local runs, direct hits).
 */
export function clientIp(req: Request): string {
  return (
    req.headers.get("cf-connecting-ip") ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "unknown"
  );
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"]);

/** What Bun.serve hands fetch() beside the request: who is on the other end of the socket. */
export interface SocketPeer {
  requestIP(req: Request): { address: string } | null;
}

/**
 * A local caller goes unmetered. The header alone can't say so: a request
 * that reaches the server without Cloudflare writes its own cf-connecting-ip.
 * So when there is a socket, its peer must be loopback too, and so must the
 * hop a proxy wrote, if one did: a proxy on this machine connects from
 * loopback for everyone it forwards. In-process dispatch (tests, IndexNow)
 * has no socket and goes by the header.
 */
export function isLocalCaller(ip: string, req: Request, server?: SocketPeer): boolean {
  if (!LOOPBACK.has(ip)) return false;
  if (!server) return true;
  const peer = server.requestIP(req)?.address;
  if (peer === undefined || !LOOPBACK.has(peer)) return false;
  const hop = req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  return !hop || LOOPBACK.has(hop);
}

// Where our own reverse proxy (Coolify's) connects from: loopback and the
// private ranges a container network uses.
const PRIVATE_RANGES = new PrefixSet(
  ["127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "::1/128", "fc00::/7"].flatMap(
    (cidr) => parseCidr(cidr) ?? []
  )
);

function bareAddress(addr: string): string {
  return addr.startsWith("::ffff:") && addr.includes(".") ? addr.slice(7) : addr;
}

function lastHop(req: Request): string | undefined {
  return req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || undefined;
}

/**
 * How a request with a socket reached us, judged by the one hop nobody
 * upstream can choose: the address that handed the request to our proxy.
 * The proxy writes it as the last x-forwarded-for entry (a proxy appends the
 * peer it saw, or replaces the header with it); with no proxy in front, the
 * socket peer is that hop itself.
 *
 *   cloudflare     the hop is in Cloudflare's ranges (cloudflare-ranges.ts)
 *   no_peer        the socket had closed before we asked who it was
 *   local          the call started on this machine or its container
 *                  network: a loopback socket that names no hop, or a hop
 *                  our proxy wrote that is itself a private address
 *   no_hop         our proxy forwarded it without writing the hop
 *   unlisted_edge  the hop is outside the ranges, yet the request carries
 *                  Cloudflare's cf-ray: an edge in a range we don't hold, or
 *                  a caller who writes Cloudflare's headers
 *   direct         the hop is outside the ranges and claims nothing
 */
export const ARRIVAL_PATHS = [
  "cloudflare",
  "no_peer",
  "local",
  "no_hop",
  "unlisted_edge",
  "direct",
] as const;
export type ArrivalPath = (typeof ARRIVAL_PATHS)[number];

export function arrivalPath(req: Request, server: SocketPeer): ArrivalPath {
  const peer = server.requestIP(req)?.address;
  if (peer === undefined) return "no_peer";
  const p = bareAddress(peer);
  let hop = p;
  if (!isCloudflareAddress(p) && PRIVATE_RANGES.contains(p)) {
    const written = lastHop(req);
    if (!written) return LOOPBACK.has(p) ? "local" : "no_hop";
    hop = bareAddress(written);
    if (PRIVATE_RANGES.contains(hop)) return "local";
  }
  if (isCloudflareAddress(hop)) return "cloudflare";
  return req.headers.has("cf-ray") ? "unlisted_edge" : "direct";
}

/**
 * Did this request reach us through Cloudflare? Any header can be written by
 * a caller who skips Cloudflare and hits the origin, so this goes by
 * arrivalPath. In-process dispatch (tests) has no socket and goes by the
 * header.
 */
export function cameThroughCloudflare(req: Request, server?: SocketPeer): boolean {
  if (server) return arrivalPath(req, server) === "cloudflare";
  const hop = lastHop(req);
  return hop ? isCloudflareAddress(bareAddress(hop)) : false;
}

/**
 * The caller's address as nobody upstream of us can write it, for a cap that
 * a forged header must not dodge. Through Cloudflare, cf-connecting-ip is
 * Cloudflare's own word. Otherwise it is the hop that reached our proxy (the
 * last x-forwarded-for entry, which the proxy writes) or, with no proxy, the
 * socket peer: a direct caller can name any cf-connecting-ip it likes, but
 * not the address it connects from. In-process dispatch (tests, IndexNow)
 * has no socket and goes by the header.
 */
export function unforgeableIp(req: Request, server?: SocketPeer): string {
  if (!server) return clientIp(req);
  if (cameThroughCloudflare(req, server)) return clientIp(req);
  const peer = server.requestIP(req)?.address;
  if (peer === undefined) return "unknown";
  const p = bareAddress(peer);
  if (PRIVATE_RANGES.contains(p)) {
    const hop = lastHop(req);
    if (hop) return bareAddress(hop);
  }
  return p;
}

// IPv6 ranges whose /64 is no one site's: IPv4 written as IPv6 (mapped in
// hex, compatible, loopback) and the translators that put an IPv4 address in
// the low bits (NAT64's well-known and local prefixes, Teredo). Every caller
// behind one of these shares its /64, so each keeps its full address.
const SHARED_V6_64S = new PrefixSet(
  ["::/64", "64:ff9b::/64", "64:ff9b:1::/48", "2001::/32"].flatMap((cidr) => parseCidr(cidr) ?? [])
);

/** One cap bucket per caller: an IPv4 address, or an IPv6 /64, since one
 * home or host is handed a whole /64 and can walk it. The "v6:" mark keeps a
 * /64 apart from any IPv4 address. */
export function capBucket(ip: string): string {
  const bare = bareAddress(ip);
  const parsed = ipToBigint(bare);
  if (!parsed) return ip;
  if (!parsed.v6) return bare;
  if (SHARED_V6_64S.contains(bare)) return `v6:${parsed.value.toString(16)}/128`;
  return `v6:${(parsed.value >> 64n).toString(16)}`;
}

/** One key per network, for what callers of one network share: an IPv4 address,
 * or an IPv6 /48, the largest block one subscriber is usually handed. A phone
 * carrier's /48 holds many people, so this never stands for a person. */
export function capNetwork(ip: string): string {
  const bucket = capBucket(ip);
  if (!bucket.startsWith("v6:") || bucket.endsWith("/128")) return bucket;
  const parsed = ipToBigint(bareAddress(ip));
  return parsed ? `v6-48:${(parsed.value >> 80n).toString(16)}` : bucket;
}

/**
 * Which kind of key capBucket gave a caller, for the limiter's metrics: an
 * IPv4 address, an IPv6 /64, an IPv6 address kept whole (a shared /64), or
 * something that isn't an address. Never the address itself.
 */
const CAP_KEY_KINDS = ["v4", "v6_64", "v6_addr", "other"] as const;
type CapKeyKind = (typeof CAP_KEY_KINDS)[number];

export function capKeyKind(ip: string): CapKeyKind {
  const parsed = ipToBigint(bareAddress(ip));
  if (!parsed) return "other";
  if (!parsed.v6) return "v4";
  return capBucket(ip).endsWith("/128") ? "v6_addr" : "v6_64";
}
