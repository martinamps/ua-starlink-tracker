/**
 * `starlink.landing`: one count per clicked arrival on a page, tagged with
 * which page. `http.request` already holds every arrival, but by route only,
 * so every hub airline page, every flight page and every tail page add up
 * under one series and no single page's draw can be read. This counter keeps
 * the arrival filter fixed in code and adds `page`, a closed set of words.
 *
 * A clicked arrival, the team's measure: a browser-class GET of a page,
 * answered 200, not a prefetch or prerender, that came from a search engine,
 * an assistant, a social site, our own MCP answer's link or the Chrome
 * extension's badge link. `other` (an
 * unnamed referrer or cross-site click) is counted too, as its own `source`,
 * so it can be added or left out at read time.
 *
 * `page` never carries a flight number, tail, airport code, date or anything
 * else from the address: only the words below, and a hub airline page's slug
 * when the airline facts list holds it.
 */

import { AIRLINE_FACTS } from "../airlines/rollout-facts";
import type { VisitSource } from "./metrics";
import type { HomeArrival } from "./view-words";

/** The route tags that serve an HTML page. Every other route (the API,
 * assets, feeds, robots, sitemaps, the calendar) is never a landing. */
export const LANDING_FAMILIES: ReadonlySet<string> = new Set([
  "/",
  "/check-flight",
  "/route-planner",
  "/fleet",
  "/routes",
  "/methodology",
  "/timeline",
  "/how-to-check",
  "/check-trip",
  "/is-starlink-free",
  "/live-tv",
  "/chrome",
  "/privacy",
  "/airlines",
  "/compare",
  "/newly-equipped",
  "/embed",
  "/install-rate",
  // GET /mcp is the connector's setup page; its POSTs are never a GET.
  "/mcp",
]);

export const LANDING_SOURCES = [
  "search",
  "assistant",
  "social",
  "link",
  "extension",
  "opensearch",
  "other",
] as const;
export type LandingSource = (typeof LANDING_SOURCES)[number];

/** `visit_source` → `source`, or null for a visit that is no outside arrival
 * (own, direct, none, extension, calendar). Every `social-<network>` is
 * `social`; `mcp-link` is `link`; `extension-link`, a click on the Chrome
 * extension's badge, is `extension`. `opensearch` is a search typed in a
 * browser's address bar after the browser added our site as a search engine:
 * it stands in for the search visit that person used to make, so it counts.
 * `sister`, a click from another of our sites, stays `other`, where those
 * clicks counted before they carried our origin, and `landing.referrer` names
 * which of our sites sent it. */
export function landingSource(visit: VisitSource | string): LandingSource | null {
  if (visit === "search" || visit === "assistant" || visit === "other" || visit === "opensearch") {
    return visit;
  }
  if (visit === "sister") return "other";
  if (visit === "mcp-link") return "link";
  if (visit === "extension-link") return "extension";
  if (visit === "social" || visit.startsWith("social-")) return "social";
  return null;
}

// Every landing source is a homepage arrival word too, by type.
const LANDING_IS_HOME_ARRIVAL: Record<LandingSource, HomeArrival> = {
  search: "search",
  assistant: "assistant",
  social: "social",
  link: "link",
  extension: "extension",
  opensearch: "opensearch",
  other: "other",
};

/** `visit_source` → a homepage step's `source`: the landing source where the
 * visit is an outside arrival; else `own` for a click from this site's own
 * pages, `direct` for a visit that named nowhere (typed, a bookmark, an app,
 * or no signal at all), and `other` for the rest (a calendar event's link). */
export function homeArrival(visit: VisitSource | string): HomeArrival {
  const landing = landingSource(visit);
  if (landing) return LANDING_IS_HOME_ARRIVAL[landing];
  if (visit === "own") return "own";
  return visit === "direct" || visit === "none" ? "direct" : "other";
}

const PAGE_WORDS = [
  "index",
  "undated",
  "dated",
  "flown",
  "type",
  "tail",
  "airport",
  "pair",
  "month",
  "year",
  "unknown",
  "page",
] as const;

const AIRLINE_SLUGS: ReadonlySet<string> = new Set(AIRLINE_FACTS.map((e) => e.slug));

/** Every value `page` can take: the words, plus the airline facts slugs. */
export const LANDING_PAGES: ReadonlySet<string> = new Set<string>([
  ...PAGE_WORDS,
  ...AIRLINE_SLUGS,
]);

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
// Type pages' slugs are lowercase (aircraft-pages.ts); a tail page's canonical
// address is the registration, in capitals.
const TYPE_SLUG = /^[a-z0-9-]+$/;

/** The part of `pathname` under `family`, without surrounding slashes. */
function rest(pathname: string, family: string): string {
  return pathname.slice(family.length).replace(/^\/+|\/+$/g, "");
}

/**
 * The `page` word for a landing on `family` at `pathname`. Only the address's
 * shape is read; the value is always one of LANDING_PAGES. A dated flight
 * page is `flown` when its date is before the UTC day of `nowMs`.
 */
export function landingPage(family: string, pathname: string, nowMs: number): string {
  if (!LANDING_FAMILIES.has(family) || family === "/") return "page";
  const tail = rest(pathname, family);
  if (tail === "") {
    return family === "/airlines" ||
      family === "/check-flight" ||
      family === "/fleet" ||
      family === "/routes" ||
      family === "/timeline" ||
      family === "/route-planner"
      ? "index"
      : "page";
  }
  switch (family) {
    case "/airlines":
      return AIRLINE_SLUGS.has(tail) ? tail : "unknown";
    case "/check-flight": {
      const date = tail.split("/")[1];
      if (!date || !ISO_DATE.test(date)) return "undated";
      return date < new Date(nowMs).toISOString().slice(0, 10) ? "flown" : "dated";
    }
    case "/fleet":
      return TYPE_SLUG.test(tail) ? "type" : "tail";
    case "/routes":
      return tail.includes("-") ? "pair" : "airport";
    case "/timeline":
      return /^\d{4}$/.test(tail) ? "year" : "month";
    case "/route-planner":
      return "pair";
    default:
      return "page";
  }
}

/** Holds `page` to LANDING_PAGES whatever a later edit lets through. */
function normalizeLandingPage(raw: string): string {
  return LANDING_PAGES.has(raw) ? raw : "page";
}

interface LandingRequest {
  method: string;
  status: number;
  family: string;
  pathname: string;
  clientClass: string;
  visitSource: string;
  preload: string;
}

/** The tags `starlink.landing` adds to the request's own, or null when the
 * request is not a clicked arrival on a page. */
export function landingTags(
  r: LandingRequest,
  nowMs: number
): { family: string; page: string; source: LandingSource } | null {
  if (r.method !== "GET" || r.status !== 200 || r.clientClass !== "browser") return null;
  if (r.preload !== "none" || !LANDING_FAMILIES.has(r.family)) return null;
  const source = landingSource(r.visitSource);
  if (!source) return null;
  return {
    family: r.family,
    page: normalizeLandingPage(landingPage(r.family, r.pathname, nowMs)),
    source,
  };
}
