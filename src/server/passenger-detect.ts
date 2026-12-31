/**
 * Passenger-verify dark launch. Detects whether a request's address is in
 * Starlink's geofeed, and for matching visitors injects a no-UI probe
 * that beacons whether onboard.united.com's flight API resolves from their
 * browser. Everything client-sent is treated as untrusted claim; the only
 * server-observed signal is the IP, of which a row keeps the geofeed verdict
 * and a short-lived keyed hash (see passenger-report-fields.ts), never the
 * address. PASSENGER_VERIFY env: "off" disables
 * everything, "on" would surface UI (not built yet), default = probe only.
 */

import { createHmac, randomBytes } from "node:crypto";
import {
  buildAirlineFlightNumberVariants,
  detectMarketingCarrier,
  ensureAirlinePrefix,
} from "../airlines/flight-number";
import { looksLikeValidTailNumber } from "../airlines/registry";
import { PORTAL_EVENT, PORTAL_GLOBAL } from "../client/passenger-banner";
import {
  expirePassengerDedupeKeys,
  getStarlinkPrefixes,
  isFlightAirborne,
  isWriteRefused,
  passengerReportSeenRecently,
  passengerReportsSince,
  recordPassengerReport,
} from "../database/database";
import type { Database } from "../database/reader";
import { unixNow } from "../database/sql/windows";
import {
  COUNTERS,
  classifyRequest,
  metrics,
  normalizeAirborneMatch,
  normalizeAirlineTag,
  normalizeProbeOutcome,
} from "../observability";
import { PROBE_CONNECT_ORIGINS } from "../utils/constants";
import { PrefixSet, dedupePrefix } from "../utils/ip-prefix";
import { createLogThrottle } from "../utils/log-throttle";
import { info, error as logError, warn } from "../utils/logger";
import { DEDUPE_WINDOW_SEC, MAX_REPORTS_PER_DAY } from "./passenger-report-fields";

export const PASSENGER_VERIFY_MODE = process.env.PASSENGER_VERIFY ?? "probe";
export const passengerVerifyEnabled = PASSENGER_VERIFY_MODE !== "off";

/** Single audience gate for both the auto-probe snippet and the visible banner. */
export function isPassengerVerifyAudience(onStarlinkIp: boolean, siteScope: string): boolean {
  return passengerVerifyEnabled && onStarlinkIp && siteScope === "UA";
}
const RELOAD_TTL_MS = 10 * 60 * 1000;

export class StarlinkIpDetector {
  private prefixes: PrefixSet;
  private loadedAt = Date.now();

  constructor(private readonly db: Database) {
    this.prefixes = new PrefixSet(getStarlinkPrefixes(db));
  }

  /** Self-refreshes from the table at most once per RELOAD_TTL — the daily
   * geofeed job has no back-channel into the app, so this is how new prefixes
   * land in the matcher without exposing a reload hook on App. */
  match(ip: string): boolean {
    if (Date.now() - this.loadedAt > RELOAD_TTL_MS) {
      this.prefixes = new PrefixSet(getStarlinkPrefixes(this.db));
      this.loadedAt = Date.now();
      info(`passenger-detect: reloaded ${this.prefixes.size} Starlink prefixes`);
    }
    return this.prefixes.contains(ip);
  }
}

export const PASSENGER_PROBE_PATH = "/api/passenger-probe";

/**
 * A post our own page's script made from a browser: the page-load probe's
 * beacon and the banner's fetch both go to their own origin. A browser says
 * so in Sec-Fetch-Site; one too old to send that header (Safari before 16.4)
 * still names its origin on every POST, and that must be this host. Both are
 * the caller's own word: what bounds the table is the limits in
 * handlePassengerProbe.
 */
export function postedByOurPage(req: Request, url: URL): boolean {
  if (classifyRequest(req, url) !== "browser") return false;
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite !== null) return fetchSite === "same-origin";
  const origin = req.headers.get("origin");
  return origin !== null && URL.canParse(origin) && new URL(origin).host === url.host;
}

// Browsers report a CORS reject as a bare TypeError, so the only readable
// signal is opaque resolve vs reject — that's all we beacon. Every answer, a
// late one past the timeout too, is also left on the page for the banner
// (passenger-banner.ts), which keeps it in this browser alone. Leaving the page
// while the check is out makes the browser cut it short, which rejects like a
// portal that isn't there; after pagehide a reject is no answer at all. Nor is
// the timeout: a page kept in the back/forward cache resumes its timers on
// return, so one left running would count four seconds that the visitor spent
// elsewhere as a portal that didn't answer.
export const PROBE_SNIPPET = `<script>(function(){try{
var done=0,gone=0,note=function(r){try{window.${PORTAL_GLOBAL}=r;dispatchEvent(new CustomEvent("${PORTAL_EVENT}",{detail:r}))}catch(e){}},send=function(o){note(o.outcome);if(done)return;done=1;try{navigator.sendBeacon&&navigator.sendBeacon("${PASSENGER_PROBE_PATH}",JSON.stringify(o))}catch(e){}};
var t=setTimeout(function(){send({source:"probe",outcome:"timeout"})},4000);
addEventListener("pagehide",function(){gone=1;clearTimeout(t)});
fetch("${PROBE_CONNECT_ORIGINS[0]}/api/auth/token",{mode:"no-cors",credentials:"omit",cache:"no-store"})
 .then(function(){clearTimeout(t);send({source:"probe",outcome:"onboard_reachable"})})
 .catch(function(){if(gone)return;clearTimeout(t);send({source:"probe",outcome:"onboard_unreachable"})});
}catch(e){}})();</script>`;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const FULL_LOG_INTERVAL_MS = 60 * 60 * 1000;
const fullLog = createLogThrottle(FULL_LOG_INTERVAL_MS);

interface ProbeBody {
  source?: unknown;
  outcome?: unknown;
  claimed_flight?: unknown;
  claimed_tail?: unknown;
  claimed_date?: unknown;
}

// Lives only in this process's memory, so a stored key cannot be turned back
// into a network by anyone holding the database, and a restart orphans every
// key written before it. The cost is that a repeat report can slip through
// once per deploy, which the 6-hour window already tolerates.
const DEDUPE_SALT = randomBytes(32);
export const DEDUPE_KEY_PREFIX = "h:";

/** Keyed hash of the aggregation prefix (a plane's clients share one), never
 * of the address: all the dedupe needs is "same network as a recent report". */
export function reportDedupeKey(ip: string): string {
  const digest = createHmac("sha256", DEDUPE_SALT)
    .update(dedupePrefix(ip) ?? ip)
    .digest("hex");
  return `${DEDUPE_KEY_PREFIX}${digest.slice(0, 32)}`;
}

function clampString(v: unknown, max: number, re?: RegExp): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().slice(0, max);
  if (s === "") return null;
  return re && !re.test(s) ? null : s;
}

/**
 * Counts one report and, unless `store` is false, keeps it. What bounds the
 * table: one row per network and source in the dedupe window, whatever the
 * report claims; MAX_REPORTS_PER_DAY from every network together; and the
 * sweep's row limit (server.ts). "counted" is a report that was only counted,
 * "full" one the day had no room for, "failed" one the database had no room or
 * no lock for, which must not cost the passenger the answer that follows.
 */
export function handlePassengerProbe(
  db: Database,
  ip: string,
  inGeofeed: boolean,
  body: ProbeBody,
  { store = true }: { store?: boolean } = {}
): "duplicate" | "stored" | "full" | "counted" | "failed" {
  const dedupeKey = reportDedupeKey(ip);

  const source = clampString(body.source, 16, /^(probe|manual)$/) ?? "probe";
  const outcome = normalizeProbeOutcome(clampString(body.outcome, 32));
  const claimedFlightRaw = clampString(body.claimed_flight, 8)?.toUpperCase() ?? null;
  const carrier = claimedFlightRaw ? detectMarketingCarrier(claimedFlightRaw) : null;
  const claimedFlight = carrier ? ensureAirlinePrefix(carrier, claimedFlightRaw!) : null;
  const claimedTailRaw = clampString(body.claimed_tail, 10);
  const claimedTail =
    claimedTailRaw && looksLikeValidTailNumber(claimedTailRaw.toUpperCase())
      ? claimedTailRaw.toUpperCase()
      : null;
  const claimedDate = clampString(body.claimed_date, 10, DATE_RE);

  const variants =
    carrier && claimedFlight ? buildAirlineFlightNumberVariants(carrier, claimedFlight) : [];
  const airborneMatch = inGeofeed && isFlightAirborne(db, variants);

  // Metric first so deduped beacons stay visible in DD; the dedupe key
  // includes source so the auto-probe row can never swallow a manual submit.
  metrics.increment(COUNTERS.PASSENGER_PROBE, {
    outcome,
    source,
    in_geofeed: inGeofeed ? "1" : "0",
    airline: normalizeAirlineTag(carrier?.code ?? null),
    airborne_match: normalizeAirborneMatch(claimedFlight, airborneMatch),
  });

  if (!store) return "counted";
  try {
    expirePassengerDedupeKeys(db, DEDUPE_WINDOW_SEC);
    if (passengerReportSeenRecently(db, dedupeKey, source, DEDUPE_WINDOW_SEC)) {
      return "duplicate";
    }
    if (passengerReportsSince(db, unixNow() - 86400) >= MAX_REPORTS_PER_DAY) {
      // One line an hour: the day's limit is far above a real day's reports.
      const suppressed = fullLog("full", Date.now());
      if (suppressed !== null) {
        warn("passenger report not stored: the day's limit is reached", { suppressed });
      }
      return "full";
    }

    recordPassengerReport(db, {
      dedupe_key: dedupeKey,
      in_geofeed: inGeofeed,
      source,
      outcome,
      claimed_flight: claimedFlight,
      claimed_tail: claimedTail,
      claimed_date: claimedDate,
      airborne_match: airborneMatch,
    });
    return "stored";
  } catch (err) {
    if (!isWriteRefused(err)) throw err;
    logError("passenger report not stored", err);
    return "failed";
  }
}
