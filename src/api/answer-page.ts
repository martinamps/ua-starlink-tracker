/**
 * The page of ours that answers the same question an API or MCP answer just
 * did, so an outside app or an assistant can send a person to it. Each one
 * passes the same gate its page handler applies (src/server/app.ts): no gate
 * passed, no page, never an address that 404s or hops.
 *
 * The API's `page` key and the MCP answer's closing line (mcp-live-page.ts)
 * both read these.
 */
import {
  CANONICAL_FLIGHT_PERMALINK,
  buildFlightLookupVariants,
  canonicalFlightInput,
  icaoCallsignToIata,
  isFlightZero,
  permalinkCarrier,
  stripFlightNumberZeros,
} from "../airlines/flight-number";
import { type AirlineConfig, SITES, type SiteConfig, siteForAirline } from "../airlines/registry";
import type { ScopedReader } from "../database/reader";
import { ROUTE_AIRPORT_RE } from "../database/sql/fragments";
import { currentAirportCode, routePlannerPath } from "../utils/airport-renames";
import { airportTimezone, flightDateWindow, isRealIsoDate } from "../utils/airport-tz";
import { hubRouteBoardIndexable, hubRouteHasData, undatedHubRouteBoard } from "./hub-route-board";
import { routePageIndexable } from "./route-flights";

export interface AnswerPage {
  site: SiteConfig;
  path: string;
  query?: Record<string, string>;
}

/**
 * /check-flight/{fn}[/{date}] on the airline's live site, when the router
 * would serve that flight's indexable page (checkFlightPage's existence gate).
 * A date well past drops to the undated page, which still answers; the dated
 * one only says the day has gone.
 */
export function flightAnswerPage(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  date: string | null
): AnswerPage | null {
  const site = siteForAirline(cfg.code, true);
  if (!site?.features.checkFlightPage) return null;
  const fn = stripFlightNumberZeros(icaoCallsignToIata(canonicalFlightInput(flightNumber)));
  if (!CANONICAL_FLIGHT_PERMALINK.test(fn) || isFlightZero(fn)) return null;
  if (permalinkCarrier(cfg, fn) !== cfg) return null;
  if (!reader.flightNumberHasData(buildFlightLookupVariants(cfg, fn))) return null;
  const window = date && isRealIsoDate(date) ? flightDateWindow(date) : null;
  const dated = window && window.daysOut >= -1 ? `/${date}` : "";
  return { site, path: `/check-flight/${fn}${dated}` };
}

/**
 * /route-planner/{origin}/{destination}, only where that page renders and
 * indexes (the page's own routePageIndexable). A date the caller asked for rides along: the page draws that
 * day's board.
 */
export function routeAnswerPage(
  cfg: AirlineConfig,
  reader: ScopedReader,
  origin: string,
  destination: string,
  date: string | null = null
): AnswerPage | null {
  const site = siteForAirline(cfg.code, true);
  if (!site?.features.routePlannerPage) return null;
  if (!ROUTE_AIRPORT_RE.test(origin) || !ROUTE_AIRPORT_RE.test(destination)) return null;
  if (origin === destination) return null;
  if (!reader.routeHasData(origin, destination)) return null;
  if (!routePageIndexable(reader, origin, destination)) return null;
  return {
    site,
    path: routePlannerPath(origin, destination),
    ...(date && isRealIsoDate(date) ? { query: { date } } : {}),
  };
}

/**
 * The planner's own search for the pair, which runs the same itinerary
 * search /api/plan-route and plan_starlink_itinerary do. Gated like the
 * router's hop to it: both ends somewhere this airline departs from.
 */
export function plannerAnswerPage(
  cfg: AirlineConfig,
  reader: ScopedReader,
  origin: string,
  destination: string,
  date: string | null
): AnswerPage | null {
  const site = siteForAirline(cfg.code, true);
  if (!site?.features.routePlannerPage) return null;
  if (!ROUTE_AIRPORT_RE.test(origin) || !ROUTE_AIRPORT_RE.test(destination)) return null;
  if (origin === destination) return null;
  const served = (code: string) => Boolean(airportTimezone(code)) && reader.airportHasData(code);
  if (!served(origin) || !served(destination)) return null;
  const query: Record<string, string> = { origin, destination };
  if (date && (flightDateWindow(date)?.daysOut ?? -1) >= 0) query.date = date;
  return { site, path: "/route-planner", query };
}

/**
 * The hub's /routes/{origin}-{destination}: every airline's nonstops on the
 * pair, where that page indexes. A pair with history but nothing this week
 * serves an empty board, noindex, and is no answer's page.
 */
export function hubRouteAnswerPage(
  getReader: (code: string) => ScopedReader,
  rawOrigin: string,
  rawDestination: string
): AnswerPage | null {
  const site = SITES.airline;
  const origin = currentAirportCode(rawOrigin);
  const destination = currentAirportCode(rawDestination);
  if (!ROUTE_AIRPORT_RE.test(origin) || !ROUTE_AIRPORT_RE.test(destination)) return null;
  if (origin === destination) return null;
  if (!site?.live || !airportTimezone(origin) || !airportTimezone(destination)) return null;
  if (!hubRouteHasData(getReader, origin, destination)) return null;
  if (!hubRouteBoardIndexable(undatedHubRouteBoard(getReader, origin, destination))) return null;
  return { site, path: `/routes/${origin}-${destination}` };
}

/** The page's full address, with any extra query (MCP's visit-source tag). */
export function answerPageUrl(page: AnswerPage, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({ ...page.query, ...extra });
  const query = params.size > 0 ? `?${params}` : "";
  return `https://${page.site.canonicalHost}${page.path}${query}`;
}

/**
 * An API answer's `page`: a path where the page is on the site that answered
 * (as the planner legs' and route boards' `page` already are), else the full
 * address on the airline's own site. Null where no page answers it.
 */
export function apiPageField(here: SiteConfig, page: AnswerPage | null): string | null {
  if (!page) return null;
  if (page.site.canonicalHost !== here.canonicalHost) return answerPageUrl(page);
  const params = new URLSearchParams(page.query);
  return `${page.path}${params.size > 0 ? `?${params}` : ""}`;
}
