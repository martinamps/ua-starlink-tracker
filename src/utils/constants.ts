import { normalizeAirlineFlightNumber } from "../airlines/flight-number";
import { AIRLINES, analyticsOrigins } from "../airlines/registry";
import { airportTimezone, icaoToIata, localDateISO } from "./airport-tz";
import { BUILD_HEADERS } from "./running-build";

// Database path
export const DB_PATH =
  process.env.DB_PATH ??
  (process.env.NODE_ENV === "production"
    ? "/srv/ua-starlink-tracker/plane-data.sqlite"
    : "./plane-data.sqlite");

// Previous builds' fingerprinted assets (src/server/asset-archive.ts). On the
// data volume beside the database in production, so it outlives the container;
// off elsewhere unless set.
export const ASSET_ARCHIVE_DIR =
  process.env.ASSET_ARCHIVE_DIR ??
  (process.env.NODE_ENV === "production" ? "/srv/ua-starlink-tracker/asset-archive" : "");

// The daily private copies (src/scripts/copy-database.ts). Beside the database
// in production, so they outlive the container; off elsewhere unless set.
export const DB_COPY_DIR =
  process.env.DB_COPY_DIR ??
  (process.env.NODE_ENV === "production" ? "/srv/ua-starlink-tracker/copies" : "");

// Shared User-Agent for outbound HTTP and Playwright contexts. Bare
// "Mozilla/5.0" trips bot heuristics on several upstreams; one realistic
// Chrome string keeps the call sites from drifting.
export const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

// Flight data source configuration
// Options: "flightradar24" (free) or "flightaware" (requires API key)
export type FlightDataSource = "flightradar24" | "flightaware";
export const FLIGHT_DATA_SOURCE: FlightDataSource =
  (process.env.FLIGHT_DATA_SOURCE as FlightDataSource) || "flightradar24";

/**
 * Date segment for united.com flight-status lookups. united.com keys flight
 * instances by the LOCAL departure date (the boarding-pass date) — a UTC date
 * queries the NEXT day's airframe for evening US departures. Accepts the
 * origin as IATA or ICAO (FR24 reports KEWR-style codes); unknown airports
 * fall back to the UTC calendar day, the pre-fix behavior.
 */
export const unitedLookupDate = (epochSec: number, origin?: string): string => {
  const tz = origin ? airportTimezone(icaoToIata(origin)) : undefined;
  return tz ? localDateISO(epochSec, tz) : new Date(epochSec * 1000).toISOString().slice(0, 10);
};

// united.com redirects flight-status lookups dated past UTC-today+1 to the search
// page. Compare calendar dates, not seconds: 1.9d away by seconds can be day +2.
function isWithinUnitedLookupWindow(
  departureTimeSec: number,
  nowSec: number,
  origin?: string
): boolean {
  return unitedLookupDate(departureTimeSec, origin) <= unitedLookupDate(nowSec + 86400);
}

/** Bare flight digits for united.com URLs. Strip the carrier prefix first: G74460 → 4460, not 74460 (404s). */
export function extractFlightNumber(flightNumber: string): string {
  return normalizeAirlineFlightNumber(AIRLINES.UA, flightNumber).replace(/^UA/, "");
}

type LookupFlight = {
  flight_number: string | null;
  departure_time: number;
  departure_airport?: string;
};

/** A number united.com has a page for: bare digits once the carrier prefix is off. */
function hasUnitedLookupNumber(f: LookupFlight): boolean {
  return typeof f.flight_number === "string" && /^\d+$/.test(extractFlightNumber(f.flight_number));
}

/**
 * First flight whose number normalizes to bare digits and whose lookup date
 * united.com can resolve. A stored row with no number is passed over: read as
 * a number it threw, and one such row halted the verifier's whole pick.
 */
export function pickVerifiableFlight<T extends LookupFlight>(
  flights: T[],
  nowSec = Date.now() / 1000
): T | undefined {
  return flights.find(
    (f) =>
      hasUnitedLookupNumber(f) &&
      isWithinUnitedLookupWindow(f.departure_time, nowSec, f.departure_airport)
  );
}

/**
 * Why pickVerifiableFlight finds nothing in a tail's coming flights, by the
 * same two rules. A numbered flight outranks a callsign: it can be looked up
 * once its day is near, a callsign never.
 */
export type NoVerifiableFlightReason = "no_coming_flight" | "callsign_only" | "after_tomorrow";

export function noVerifiableFlightReason(
  coming: readonly LookupFlight[],
  nowSec = Date.now() / 1000
): NoVerifiableFlightReason | null {
  if (pickVerifiableFlight([...coming], nowSec)) return null;
  if (coming.some(hasUnitedLookupNumber)) return "after_tomorrow";
  return coming.length > 0 ? "callsign_only" : "no_coming_flight";
}

// Hosts the passenger-verify probe fetch reaches; also imported by the snippet
// builder so the CSP allowlist and the script URL can never drift apart. Only
// added to connect-src when the feature isn't disabled.
export const PROBE_CONNECT_ORIGINS = ["https://onboard.united.com"] as const;
const probeOrigins = process.env.PASSENGER_VERIFY === "off" ? [] : PROBE_CONNECT_ORIGINS;

// Security headers
const { scriptOrigins: ANALYTICS_SCRIPT_ORIGINS, connectOrigins: ANALYTICS_CONNECT_ORIGINS } =
  analyticsOrigins();
const CONNECT_SRC = ["'self'", ...probeOrigins, ...ANALYTICS_CONNECT_ORIGINS].join(" ");
// No third-party script origin: Tailwind is compiled at build time and served
// from this origin, so nothing but analytics loads code from off-site.
const SCRIPT_SRC = ["'self'", "'unsafe-inline'", ...ANALYTICS_SCRIPT_ORIGINS]
  .filter(Boolean)
  .join(" ");

// Baseline filled in by dispatch's finalize wrapper on every response where
// the handler set nothing; the SECURITY_HEADERS variants below build on it so
// the two can never drift. The CSP here is the non-HTML default — variants
// override it with their page CSP.
export const BASE_RESPONSE_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'",
  ...BUILD_HEADERS,
};

/** The one wildcard origin every CORS-open surface grants. */
export const CORS_ANY_ORIGIN = { "Access-Control-Allow-Origin": "*" } as const;

// The /api/* CORS contract (Chrome extension + Google Flights embedding).
// Spread into SECURITY_HEADERS.api and mirrored verbatim by OPTIONS preflight.
export const API_CORS_HEADERS: Record<string, string> = {
  ...CORS_ANY_ORIGIN,
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

// The /mcp CORS contract: browser-based MCP clients POST JSON-RPC cross-origin.
export const MCP_CORS_HEADERS: Record<string, string> = {
  ...CORS_ANY_ORIGIN,
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

// Named in the header, not only in the page: a browser that meets a head it
// can't parse before the meta tag falls back to guessing (often windows-1252).
const HTML_CONTENT_TYPE = "text/html; charset=utf-8";

export const SECURITY_HEADERS = {
  api: {
    ...BASE_RESPONSE_HEADERS,
    ...API_CORS_HEADERS,
    "Content-Type": "application/json",
    "Content-Security-Policy": `default-src 'self'; connect-src ${CONNECT_SRC}; script-src ${SCRIPT_SRC}; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: https://*;`,
    "Cache-Control": "no-store, max-age=0",
  },
  html: {
    ...BASE_RESPONSE_HEADERS,
    "Content-Type": HTML_CONTENT_TYPE,
    // Rendered HTML varies by client IP (passenger banner/probe) — never let
    // an edge cache serve one visitor's render to another.
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": `default-src 'self'; connect-src ${CONNECT_SRC}; script-src ${SCRIPT_SRC}; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:;`,
  },
  // A full React page served as a 404 (invalid /check-flight segment, which
  // runs the lookup script). Brand-static, so shared caches may hold it:
  // retiring a large URL space sends crawlers back over thousands of dead URLs,
  // and s-maxage keeps each repeat off origin while browsers still revalidate.
  notFoundHtml: {
    ...BASE_RESPONSE_HEADERS,
    "Content-Type": HTML_CONTENT_TYPE,
    "Cache-Control": "public, s-maxage=3600, max-age=0, must-revalidate",
    "Content-Security-Policy": `default-src 'self'; connect-src ${CONNECT_SRC}; script-src ${SCRIPT_SRC}; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:;`,
  },
  // The plain not-found shell: same caching, but it runs no script at all, so
  // its CSP allows none and connects nowhere.
  notFound: {
    ...BASE_RESPONSE_HEADERS,
    "Content-Type": HTML_CONTENT_TYPE,
    "Cache-Control": "public, s-maxage=3600, max-age=0, must-revalidate",
    "Content-Security-Policy":
      "default-src 'self'; script-src 'none'; connect-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:;",
  },
};

// File content types
export const CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  webp: "image/webp",
  ico: "image/x-icon",
  webmanifest: "application/manifest+json",
  svg: "image/svg+xml",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  woff2: "font/woff2",
};
