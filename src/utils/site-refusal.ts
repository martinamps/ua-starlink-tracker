/**
 * How a site tells our readers no: by a status, by a page that asks a browser
 * to prove itself, or by its robots.txt. A refusal is not an outage. An outage
 * is retried; after a refusal the reader leaves the site alone
 * (src/database/reader-hold.ts).
 */

import { TRACKER_AGENT_FAMILY } from "./tracker-agent";

/** Closed set: it is stored, logged and a metric tag. */
export type RefusalReason = "forbidden" | "rate_limited" | "challenge" | "robots";

export class SiteRefusedError extends Error {
  constructor(
    readonly reason: RefusalReason,
    detail: string,
    /** What the site's own Retry-After asked for, in ms. */
    readonly retryAfterMs: number | null = null,
    readonly status: number | null = null
  ) {
    super(`site refused us: ${reason} (${detail})`);
    this.name = "SiteRefusedError";
  }
}

const REFUSAL_STATUS: Readonly<Record<number, RefusalReason>> = {
  401: "forbidden",
  403: "forbidden",
  429: "rate_limited",
  451: "forbidden",
};

// Sentences and names that stand only on a block or challenge page itself. A
// bot-protection vendor's script also sits on ordinary pages, an error page
// included, so a script's address is not one of these.
const REFUSAL_PAGE: readonly RegExp[] = [
  /the requested url was rejected/i, // F5
  /access denied[\s\S]{0,2000}reference\s*(#|&#35;)/i, // Akamai
  /sec-if-cpt-container/i, // Akamai's challenge
  /_cf_chl_opt|<title>\s*just a moment/i, // Cloudflare
  /incapsula incident id/i,
  /pardon our interruption/i,
  /px-captcha/i,
  /captcha-delivery\.com/i, // DataDome
  /enable javascript and cookies to continue/i,
  /verify (that )?you are (a )?human|are you a robot|unusual traffic from your/i,
];
const SCANNED_CHARS = 64 * 1024;

function retryAfterMs(res: Response): number | null {
  const raw = res.headers.get("retry-after")?.trim();
  if (!raw) return null;
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * The body of an answer that is no refusal; throws SiteRefusedError on one
 * that is. A body that parses as JSON is the data we asked for, whatever words
 * are in it, so only another body is looked at for a block page.
 */
export async function readUnlessRefused(res: Response): Promise<string> {
  const byStatus = REFUSAL_STATUS[res.status];
  if (byStatus) {
    await res.body?.cancel().catch(() => {});
    throw new SiteRefusedError(byStatus, `HTTP ${res.status}`, retryAfterMs(res), res.status);
  }
  const body = await res.text();
  const challenged =
    res.headers.get("cf-mitigated") === "challenge" ||
    (!/^\s*[[{]/.test(body) && REFUSAL_PAGE.some((p) => p.test(body.slice(0, SCANNED_CHARS))));
  if (challenged) {
    throw new SiteRefusedError("challenge", `HTTP ${res.status}`, retryAfterMs(res));
  }
  return body;
}

interface RobotsRule {
  allow: boolean;
  path: string;
}

/**
 * Whether a robots.txt lets a reader of ours read `path` (RFC 9309): the group
 * that names this reader, else the tracker, else "*"; within it the longest
 * matching rule, a tie going to Allow.
 */
export function robotsAllow(robotsTxt: string, userAgent: string, path: string): boolean {
  const groups = new Map<string, RobotsRule[]>();
  let open: string[] = [];
  let inRules = false;
  for (const line of robotsTxt.split(/\r\n|\r|\n/)) {
    const m = /^\s*([a-z-]+)\s*:\s*(.*)$/i.exec(line.replace(/#.*$/, ""));
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === "user-agent") {
      if (inRules) open = [];
      inRules = false;
      const agent = value.toLowerCase();
      open.push(agent);
      if (!groups.has(agent)) groups.set(agent, []);
    } else if (field === "allow" || field === "disallow") {
      inRules = true;
      // An empty Disallow bars nothing.
      if (value)
        for (const a of open) groups.get(a)?.push({ allow: field === "allow", path: value });
    }
  }
  const rules =
    groups.get(userAgent.split(/[\s(/]/)[0].toLowerCase()) ??
    groups.get(TRACKER_AGENT_FAMILY) ??
    groups.get("*") ??
    [];
  let best: RobotsRule | null = null;
  for (const r of rules) {
    if (!robotsPathMatches(r.path, path)) continue;
    if (!best || r.path.length > best.path.length) best = r;
    else if (r.path.length === best.path.length && r.allow) best = r;
  }
  return best?.allow ?? true;
}

/** `*` stands for any run of characters and a closing `$` for the path's end.
 * Matched piece by piece: the pattern is a stranger's, so it never becomes a
 * regular expression. */
function robotsPathMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const [first, ...rest] = (anchored ? pattern.slice(0, -1) : pattern).split("*");
  if (!path.startsWith(first)) return false;
  let at = first.length;
  const last = anchored ? rest.pop() : undefined;
  for (const piece of rest) {
    const found = path.indexOf(piece, at);
    if (found < 0) return false;
    at = found + piece.length;
  }
  if (!anchored) return true;
  return last === undefined
    ? at === path.length
    : path.length - last.length >= at && path.endsWith(last);
}
