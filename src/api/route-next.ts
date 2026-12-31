/**
 * The next step under a no or odds flight answer: the other flights on the
 * answer's route that its route page ranks as likely to have Starlink. Read
 * off the same nonstop board the page draws (buildRouteFlightBoard), so the
 * line under the answer counts exactly what the link opens on.
 */
import { buildAirlineFlightNumberVariants } from "../airlines/flight-number";
import type { AirlineConfig } from "../airlines/registry";
import type { RouteDropped, RouteNext } from "../client/flight-answer";
import { rankGroup } from "../components/route-flights-copy";
import { probTier } from "../components/ui/format";
import type { ScopedReader } from "../database/reader";
import { unixNow } from "../database/sql/windows";
import { routeBoardDateOk } from "../utils/board-date";
import { lruCache } from "../utils/ttl-cache";
import { buildRouteFlightBoard, rankOdds } from "./route-flights";

type Pair = { origin: string; destination: string };
type Likely = Array<{ fn: string; p: number }>;

/** A route's likely flights move with the schedule and the model, not by
 * the minute. Keyed by route and date, so a crawler walking a number's
 * dates builds one board per date; the ceiling bounds what that holds. */
const BOARD_TTL_SEC = 600;
const BOARD_MAX_ENTRIES = 2_000;

const caches = new WeakMap<ScopedReader, ReturnType<typeof lruCache<Likely>>>();

function boardCache(reader: ScopedReader) {
  let c = caches.get(reader);
  if (!c) {
    c = lruCache<Likely>({ ttlSec: BOARD_TTL_SEC, maxEntries: BOARD_MAX_ENTRIES });
    caches.set(reader, c);
  }
  return c;
}

/**
 * The flights on one pair that the route page lists among its regulars,
 * flying that weekday where a date is given, at a likely chance: the
 * assigned plane's answer where one is assigned, else the odds. Not one its
 * own page only calls planned.
 */
function likelyOnRoute(
  cfg: AirlineConfig,
  reader: ScopedReader,
  pair: Pair,
  date: string | null,
  nowSec: number
): Likely {
  const key = `${cfg.code}|${pair.origin}|${pair.destination}|${date ?? ""}`;
  const cache = boardCache(reader);
  const hit = cache.get(key, nowSec);
  if (hit) return hit;
  const board = buildRouteFlightBoard(cfg, reader, pair.origin, pair.destination, {
    date,
    nowSec,
  });
  const likely = board.flights
    .filter(
      (r) =>
        rankGroup(r) === 0 &&
        !r.assignment?.planned &&
        rankOdds(r) >= 0 &&
        probTier(rankOdds(r)) === "likely"
    )
    .map((r) => ({ fn: r.flight_number, p: rankOdds(r) }));
  cache.set(key, likely, nowSec);
  return likely;
}

/**
 * The routes a dated answer may name, each with its likely flights other
 * than the one asked. `answered` is the route the answer's own plane flies,
 * when it names one; `lead` the page's own route. A route with none is left
 * out, and so the card draws no line for it; `dropped` keeps it, with why,
 * for the answer's view count alone.
 */
export function routeNextFor(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  date: string,
  routes: { answered?: Pair | null; lead?: Pair | null },
  nowSec = unixNow()
): { next: RouteNext[]; dropped: RouteDropped[] } {
  const own = new Set(buildAirlineFlightNumberVariants(cfg, flightNumber));
  const day = routeBoardDateOk(date, nowSec) ? date : null;
  const out: RouteNext[] = [];
  const dropped: RouteDropped[] = [];
  const pairs: Array<Pair & { lead: boolean }> = [];
  const add = (p: Pair | null | undefined, lead: boolean) => {
    if (!p || p.origin === p.destination) return;
    const same = pairs.find((q) => q.origin === p.origin && q.destination === p.destination);
    if (same) same.lead ||= lead;
    else pairs.push({ origin: p.origin, destination: p.destination, lead });
  };
  add(routes.answered, false);
  add(routes.lead, true);
  const drop = (pair: Pair & { lead: boolean }, why: RouteDropped["why"]) =>
    dropped.push({
      origin: pair.origin,
      destination: pair.destination,
      ...(pair.lead ? { lead: true as const } : {}),
      why,
    });
  for (const pair of pairs) {
    if (!reader.routeHasData(pair.origin, pair.destination)) {
      drop(pair, "unlisted");
      continue;
    }
    const flights = likelyOnRoute(cfg, reader, pair, day, nowSec).filter((f) => !own.has(f.fn));
    if (flights.length === 0) {
      drop(pair, "none_likely");
      continue;
    }
    out.push({
      origin: pair.origin,
      destination: pair.destination,
      ...(day ? { date: day } : {}),
      ...(pair.lead ? { lead: true as const } : {}),
      flights,
    });
  }
  return { next: out, dropped };
}
