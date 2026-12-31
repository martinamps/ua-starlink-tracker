/**
 * The hub's "every flight between two airports": each airline's own nonstop
 * board (route-flights.ts) for the pair, merged into one list. A row carries
 * exactly the answer its airline's route page gives, so the hub says no more
 * about a flight than that airline's own tracker does.
 *
 * Only airlines answered flight by flight take part; a community-sourced
 * airline has no per-flight answer, and an airline the hub only states a
 * dated fact for has no board at all.
 */

import { normalizeAircraftType } from "../airlines/aircraft-families";
import { AIRLINES, type AirlineConfig, publicAirlines, siteForAirline } from "../airlines/registry";
import { expectedShare } from "../components/route-compare-copy";
import { rankGroup } from "../components/route-flights-copy";
import type { ScopedReader } from "../database/reader";
import { unixNow } from "../database/sql/windows";
import { type RouteCompareResult, compareRoute, rankCompared } from "../scripts/starlink-predictor";
import { isHandPlacedAirportPair } from "../utils/airport-tz";
import { requestMemo } from "../utils/ttl-cache";
import {
  type RouteFlightBoard,
  type RouteFlightRow,
  buildRouteFlightBoard,
  planeDoubt,
  rankOdds,
} from "./route-flights";

export interface HubRouteAirline {
  code: string;
  name: string;
  shortName: string;
  board: RouteFlightBoard;
  /** The page may say no nonstop of its was seen this week (notSeen). */
  notSeen: boolean;
  /** The airline's own planner searching the pair (connectionSearch). */
  connections: string | null;
}

export interface HubRouteRow {
  airline: string;
  airlineName: string;
  row: RouteFlightRow;
  /** The flight's answer page on its airline's own live site, else null. */
  page: string | null;
}

export interface HubRouteBoard {
  origin: string;
  destination: string;
  date: string | null;
  weekday: string | null;
  /** Every airline asked, with or without a nonstop on the pair. */
  airlines: HubRouteAirline[];
  rows: HubRouteRow[];
  utc_times?: true;
}

/** Airlines whose flights the hub answers one by one. */
export function hubRouteAirlines(): AirlineConfig[] {
  return publicAirlines().filter((a) => !a.communitySource);
}

/** Does any of those airlines hold this pair? The page exists only then. */
export function hubRouteHasData(
  getReader: (code: string) => ScopedReader,
  origin: string,
  destination: string
): boolean {
  return hubRouteAirlines().some((cfg) => getReader(cfg.code).routeHasData(origin, destination));
}

/**
 * The pair page's rule for search, on the airline route pages' rule: rows on
 * the board, and both ends placed by hand. The page reads it, and so does
 * every answer that names the page (answer-page.ts), so no answer sends a
 * person or an assistant to a page search was told to skip.
 */
export function hubRouteBoardIndexable(board: HubRouteBoard): boolean {
  return board.rows.length > 0 && isHandPlacedAirportPair(board.origin, board.destination);
}

/** "8:15 AM" → minutes after midnight, for ordering rows of different airlines. */
export function clockMinutes(clock: string | null): number {
  const m = clock?.match(/^(\d{1,2}):(\d{2})\s*([AP])M$/i);
  if (!m) return 24 * 60;
  const h = Number(m[1]) % 12;
  return (m[3].toUpperCase() === "P" ? h + 12 : h) * 60 + Number(m[2]);
}

function liveSite(cfg: AirlineConfig, feature: "checkFlightPage" | "routePlannerPage") {
  const site = siteForAirline(cfg.code, true);
  return site?.features[feature] ? site : null;
}

/**
 * The search of an airline's own planner that looks for connections on the
 * pair, on the board's day. Null where it has no live planner, or one that
 * plans none: Alaska's only lists a pair's nonstops. Never the pair's route
 * page, which lists nonstops for every airline.
 */
function connectionSearch(
  cfg: AirlineConfig,
  origin: string,
  destination: string,
  date: string | null
): string | null {
  const planner = cfg.flightHistoryModel ? liveSite(cfg, "routePlannerPage") : null;
  if (!planner) return null;
  const query = new URLSearchParams({ origin, destination, ...(date ? { date } : {}) });
  return `https://${planner.canonicalHost}/route-planner?${query}`;
}

/**
 * A pair no airline here has flown nonstop: each airline's connectionSearch,
 * where that airline departs from both ends. Empty where none does.
 */
export function hubPlannerSearches(
  getReader: (code: string) => ScopedReader,
  origin: string,
  destination: string,
  date: string | null = null
): Array<{ shortName: string; href: string }> {
  return hubRouteAirlines().flatMap((cfg) => {
    const href = connectionSearch(cfg, origin, destination, date);
    const reader = getReader(cfg.code);
    return href && reader.airportHasData(origin) && reader.airportHasData(destination)
      ? [{ shortName: cfg.shortName, href }]
      : [];
  });
}

/**
 * An empty board isn't yet "no nonstop seen". Hawaiian's Airbuses fly under
 * Alaska's numbers, so their flights are Alaska's rows and Hawaiian's board is
 * empty on every route: its planes' own rows on the pair decide. Between two
 * islands it flies 717s, which its route rule answers no for and we don't
 * poll, so not seeing one says nothing.
 */
function notSeen(
  cfg: AirlineConfig,
  reader: ScopedReader,
  origin: string,
  destination: string
): boolean {
  if (cfg.routeTypeRule?.(origin, destination)?.probability === 0) return false;
  return !reader.routeIsRecent(origin, destination);
}

export function buildHubRouteBoard(
  getReader: (code: string) => ScopedReader,
  origin: string,
  destination: string,
  opts: { date?: string | null; nowSec?: number } = {}
): HubRouteBoard {
  const airlines: HubRouteAirline[] = [];
  const rows: HubRouteRow[] = [];
  for (const cfg of hubRouteAirlines()) {
    const reader = getReader(cfg.code);
    const board = buildRouteFlightBoard(cfg, reader, origin, destination, opts);
    const flights = liveSite(cfg, "checkFlightPage");
    airlines.push({
      code: cfg.code,
      name: cfg.name,
      shortName: cfg.shortName,
      board,
      notSeen: board.flights.length === 0 && notSeen(cfg, reader, origin, destination),
      connections: connectionSearch(cfg, origin, destination, board.date),
    });
    for (const row of board.flights) {
      rows.push({
        airline: cfg.code,
        airlineName: cfg.shortName,
        row,
        page: flights ? `https://${flights.canonicalHost}${row.page}` : null,
      });
    }
  }
  const nowSec = opts.nowSec ?? unixNow();
  const first = airlines[0]?.board;
  const doubt = (r: HubRouteRow) => (first?.date ? planeDoubt(r.airline, r.row, nowSec) : 0);
  // The airlines' own order, across airlines: regulars first, the assigned
  // plane's answer or the best odds next, then the earlier departure.
  rows.sort(
    (a, b) =>
      rankGroup(a.row) - rankGroup(b.row) ||
      rankOdds(b.row) - rankOdds(a.row) ||
      doubt(a) - doubt(b) ||
      clockMinutes(a.row.typical_departure) - clockMinutes(b.row.typical_departure) ||
      a.row.flight_number.localeCompare(b.row.flight_number)
  );
  return {
    origin,
    destination,
    date: first?.date ?? null,
    weekday: first?.weekday ?? null,
    airlines,
    rows,
    ...(first?.utc_times ? { utc_times: true as const } : {}),
  };
}

/**
 * The pair's board on no chosen day, built once per request: a route
 * comparison averages its odds, and the same answer's page link asks whether
 * it has rows. Owned by a reader, which both callers get from one factory.
 */
export function undatedHubRouteBoard(
  getReader: (code: string) => ScopedReader,
  origin: string,
  destination: string
): HubRouteBoard {
  const owner = getReader(hubRouteAirlines()[0].code);
  return requestMemo(owner, `hubRouteBoard:${origin}-${destination}`, () =>
    buildHubRouteBoard(getReader, origin, destination)
  );
}

/**
 * The average odds of an airline's regular flights on the board, a daily
 * flight counting seven times a weekly one. Weighted by weekdays, not by
 * departures seen: we see more of the planes that have Starlink. A partner's
 * planes have the partner's own line (Hawaiian's Airbuses, and the 717s of its
 * routeScoped band, under Alaska's numbers): `partners` says some were left out.
 */
function flightsAverage(
  cfg: AirlineConfig,
  board: RouteFlightBoard
): { average: number; partners: boolean } | null {
  const partnerFamilies = new Set(
    cfg.subfleets.flatMap((sf) => (sf.flownBy || sf.routeScoped ? (sf.families ?? []) : []))
  );
  let sum = 0;
  let days = 0;
  let partners = false;
  for (const row of board.flights) {
    if (row.probability === null || rankGroup(row) !== 0) continue;
    if (partnerFamilies.has(normalizeAircraftType(row.aircraft_types[0]))) {
      partners = true;
      continue;
    }
    sum += row.probability * row.weekdays.length;
    days += row.weekdays.length;
  }
  return days > 0 ? { average: sum / days, partners } : null;
}

/**
 * compareRoute with each airline's own flights on the pair: their average
 * odds, the figure that ranks the airlines and that a reader sees first. An
 * airline a type rule answers keeps the rule's figure, and one we know no
 * regular flight of keeps the shares of the kinds seen.
 */
export function compareRouteByFlights(
  getReader: (code: string) => ScopedReader,
  origin: string,
  destination: string
): RouteCompareResult[] {
  const results = compareRoute(getReader, origin, destination);
  if (!results.some((r) => r.kind.startsWith("observed"))) return results;
  const board = undatedHubRouteBoard(getReader, origin, destination);
  return rankCompared(
    results.map((r) => {
      const cfg = AIRLINES[r.airline];
      const own = board.airlines.find((a) => a.code === r.airline)?.board;
      const flights = cfg && own && r.kind.startsWith("observed") ? flightsAverage(cfg, own) : null;
      if (!flights) return r;
      return {
        ...r,
        flightsAverage: flights.average,
        flightsSummary: expectedShare(r.shortName, flights.average, flights.partners),
      };
    })
  );
}
