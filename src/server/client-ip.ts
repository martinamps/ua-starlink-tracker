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
 *   local          a loopback socket that names no hop: a call on this machine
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

/** One cap bucket per caller: an IPv4 address, or an IPv6 /64, since one
 * home or host is handed a whole /64 and can walk it. */
export function capBucket(ip: string): string {
  const parsed = ipToBigint(bareAddress(ip));
  if (!parsed) return ip;
  return parsed.v6 ? `v6:${(parsed.value >> 64n).toString(16)}` : bareAddress(ip);
}

export const ADDRESS_GROUPS = ["cloudflare", "local", "direct", "unknown"] as const;
export type AddressGroup = (typeof ADDRESS_GROUPS)[number];

/**
 * Which way a request reached us, as one of four words, so a metric or log
 * can tell real callers from our own without carrying an address:
 * `cloudflare` came through Cloudflare's edge (every public visitor);
 * `local` came from this machine or its container network with no outside
 * hop in front (the proxy's health check, our own jobs); `direct` is a public
 * address that reached the origin around Cloudflare; `unknown` has no socket
 * address at all. The hop is read as `cameThroughCloudflare` reads it.
 */
export function addressGroup(req: Request, server: SocketPeer): AddressGroup {
  const peer = server.requestIP(req)?.address;
  if (peer === undefined) return "unknown";
  if (cameThroughCloudflare(req, server)) return "cloudflare";
  if (!PRIVATE_RANGES.contains(bareAddress(peer))) return "direct";
  const hop = req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  return !hop || PRIVATE_RANGES.contains(bareAddress(hop)) ? "local" : "direct";
}
