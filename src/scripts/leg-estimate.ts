/**
 * The per-leg Starlink estimate: a recency-weighted rate over one leg's draws,
 * smoothed toward the share of the aircraft types it drew. Pure, so the
 * backtest and the tests price exactly what the board, scoped check-flight,
 * the planner and MCP serve (they all reach it through predictLeg).
 */

const DAY = 86400;

/** One departure on a leg: a logged assignment, or an ADS-B sighting matched
 * to the leg's time of day. `equipped` is the tail's status now. */
export interface LegDraw {
  t: number;
  tail: string;
  equipped: boolean;
  family: string;
  type: string;
  source: "log" | "adsb";
  /** Last seen on the flight too long before it left to say this plane flew it
   * (seenNearDeparture), and not seen flying it. The odds weigh it all the same. */
  assigned?: true;
  /** Still to leave, on the plane down to fly it. Only a route new to its number
   * since the airline's move is priced on such (drawsSinceMove). */
  planned?: true;
}

export interface LegWeighting {
  /** Exponential decay by draw age; null weights every draw in the window equally. */
  halfLifeDays: number | null;
  /** Pseudo-draws of the type-share prior. */
  priorStrength: number;
  /** Draws older than this are dropped. */
  windowDays: number;
}

/**
 * Chosen by `starlink-predictor --leg-backtest` (every matched ADS-B
 * departure in a held-out fortnight, priced from the leg's draws before its
 * day). 7d with α=8 beat 10/14/21d, 30d, an equal-weight 60d window and a
 * last-14d rate on Brier and log-loss in the fortnights ending Sep 21 and
 * Oct 5 2026, and tied 10d in the one ending Sep 7, when the ADS-B record was
 * three weeks old. A route's mix moves in weeks when it changes metal, and
 * 30d read the old mix for a month. α=8 beat α=3 at every half-life.
 */
export const LEG_WEIGHTING: LegWeighting = { halfLifeDays: 7, priorStrength: 8, windowDays: 90 };

/** Below this many departed draws on the leg, its odds are the share of its
 * aircraft types (on a route new to its number, legEstimate's `average`). */
export const LEG_MIN_DRAWS = 3;

/**
 * Flights at the average of its band that a route new to its number starts with.
 * Without them one flight on a type that never has Starlink reads a flat 0%,
 * and one on a type that always has it 100%. Replayed over the fifteen moves
 * of September 2025 to October 2026 against the government's files, Express
 * numbers seen only on such types since the move flew Starlink 4 to 6% of the
 * time; half a flight says 4%. A whole one, or none, scored no better.
 */
export const NEW_ROUTE_AVERAGE_FLIGHTS = 0.5;

/**
 * The most a flight's history can say for a day whose plane isn't named. On a
 * type with no plane left to fit, the draws and the types' share both read 1,
 * yet a swap to another type, or to a new plane that came without Starlink,
 * stays possible: 1 would print "100%" where the day before it was "over 99%".
 */
export const HISTORY_CEILING = 0.999;

export interface LegEstimate {
  /** Null when there are too few draws and no known type to fall back on. */
  probability: number | null;
  /** The leg's own draws carry the number (else it is the type share). */
  enough: boolean;
  /** Kish effective sample size of the weighted draws: what "N flights" means. */
  effective: number;
  /** Draws inside the window. */
  count: number;
}

export function drawWeight(ageSec: number, w: LegWeighting): number {
  if (w.halfLifeDays === null) return 1;
  return 0.5 ** (Math.max(0, ageSec) / DAY / w.halfLifeDays);
}

/**
 * `average`, for a route new to its number since the airline's move: the share
 * of its band's flights with Starlink, or null where that isn't known. The own
 * planes and the types' share then count from the first flight on, with
 * NEW_ROUTE_AVERAGE_FLIGHTS of the average beside them, and flights still to
 * leave count as today's. `enough` asks for LEG_MIN_DRAWS that have left.
 */
export function legEstimate(
  draws: readonly LegDraw[],
  familyShare: (family: string) => number | undefined,
  nowSec: number,
  w: LegWeighting = LEG_WEIGHTING,
  average?: number | null
): LegEstimate {
  const since = nowSec - w.windowDays * DAY;
  let s = 0;
  let n = 0;
  let n2 = 0;
  let mixWeight = 0;
  let mixShare = 0;
  let count = 0;
  let flown = 0;
  let flownWeight = 0;
  for (const d of draws) {
    if (d.t < since || (d.t > nowSec && !d.planned)) continue;
    count++;
    const wt = drawWeight(nowSec - d.t, w);
    if (!d.planned) {
      flown++;
      flownWeight += wt;
      n2 += wt * wt;
    }
    s += d.equipped ? wt : 0;
    n += wt;
    const share = familyShare(d.family);
    if (share !== undefined) {
      mixWeight += wt;
      mixShare += wt * share;
    }
  }
  const prior = mixWeight > 0 ? mixShare / mixWeight : null;
  const enough = flown >= LEG_MIN_DRAWS;
  const effective = n2 > 0 ? (flownWeight * flownWeight) / n2 : 0;
  if (count === 0 || (!enough && average === undefined))
    return { probability: prior, enough, effective, count };
  const a = w.priorStrength;
  const k = average == null ? 0 : NEW_ROUTE_AVERAGE_FLIGHTS;
  const probability = (s + a * (prior ?? s / n) + k * (average ?? 0)) / (n + a + k);
  return { probability, enough, effective, count };
}

/** The last two weeks against the last eight (the span the board charts),
 * compared only past these sizes. */
export const TREND_RECENT_DAYS = 14;
export const TREND_WINDOW_DAYS = 56;
export const TREND_MIN_POINTS = 0.15;
const TREND_MIN_RECENT = 6;
const TREND_MIN_OLDER = 6;

export type LegTrend = "up" | "down" | null;

/**
 * "up"/"down" when the last two weeks' Starlink rate is 15+ points off the
 * last eight weeks', both counted plainly, with enough draws on each side for
 * the gap not to be noise.
 */
export function legTrend(draws: readonly LegDraw[], nowSec: number): LegTrend {
  const since = nowSec - TREND_WINDOW_DAYS * DAY;
  const recentSince = nowSec - TREND_RECENT_DAYS * DAY;
  const all = draws.filter((d) => d.t > since && d.t <= nowSec);
  const recent = all.filter((d) => d.t > recentSince);
  if (recent.length < TREND_MIN_RECENT || all.length - recent.length < TREND_MIN_OLDER) return null;
  const rate = (xs: readonly LegDraw[]) => xs.filter((d) => d.equipped).length / xs.length;
  const gap = rate(recent) - rate(all);
  if (Math.abs(gap) < TREND_MIN_POINTS) return null;
  return gap > 0 ? "up" : "down";
}

/**
 * How far a United mainline flight's odds are pulled from its own history
 * toward the share of recent departures of its kind (narrowbody or widebody)
 * flown by a Starlink plane.
 *
 * The daily odds replay of 13 Dec 2026 (odds-calibration split lines, every
 * mainline departure 29 Nov-12 Dec priced 3-21 days before) found the history
 * too sure at both ends, on every model, draw depth and narrowbody type:
 * flights priced 80-100% three days out flew Starlink 73% of the time and
 * those priced 0-20% flew it 15%. One in six of the 80-100% departures flew a
 * type the price had never drawn (three in ten by 14-21 days), and those
 * planes flew Starlink about as often as the narrowbody fleet's departures did;
 * widebody-priced flights, which rarely change type, sat within 2 points. So a
 * flight's own planes say less about its next plane than the smoothing
 * assumes, and the rest is the pool it shares. 0.4 kept every mainline band
 * within about 4 points of what flew at 3 and 7 days in a re-banding of those
 * lines (0.35 within 5, 0.45 not); the asked date is not read here, so the
 * installs before a far-off flight still show at 14 and 21 days. A dated
 * answer more than a week out leans further (swapPoolWeight).
 */
export const SWAP_POOL_WEIGHT = 0.4;
/** Days of departures, back from the pricing moment, behind each pool's share. */
export const SWAP_POOL_DAYS = 14;
/**
 * Fewest departures a pool is read from. Production sees thousands of each
 * mainline body class in SWAP_POOL_DAYS; a pool short of this comes from a
 * sweep that was down, and would move every mainline flight on a handful.
 */
export const SWAP_POOL_MIN_DEPARTURES = 200;

/**
 * The pool's weight for a flight asked about further out. A flight's own
 * planes say less of its plane the further off it is: in the 13 Dec replay the
 * share of top-band departures that flew a type the price never drew rose from
 * one in six at 3 days to three in ten at 14-21, and flights priced on types
 * that never get Starlink (A320, 757, 737-700) flew it from about 15% to 26-31%
 * of the time. With the installs before the flight's day added to the flight's
 * own figure and to its pool apart, the weight that kept every mainline band
 * nearest what flew rose from about 0.4 at a week to 0.5 by two weeks, and held
 * there at three. The replay's ahead lines check it (odds-calibration.ts).
 */
export const SWAP_POOL_FAR_WEIGHT = 0.5;
/** Days ahead through which SWAP_POOL_WEIGHT stands, and by which SWAP_POOL_FAR_WEIGHT is reached. */
export const SWAP_POOL_NEAR_DAYS = 7;
export const SWAP_POOL_FAR_DAYS = 14;

/** SWAP_POOL_WEIGHT through SWAP_POOL_NEAR_DAYS ahead, rising evenly to SWAP_POOL_FAR_WEIGHT by SWAP_POOL_FAR_DAYS. */
export function swapPoolWeight(daysAhead: number): number {
  if (!(daysAhead > SWAP_POOL_NEAR_DAYS)) return SWAP_POOL_WEIGHT;
  const t = Math.min(
    1,
    (daysAhead - SWAP_POOL_NEAR_DAYS) / (SWAP_POOL_FAR_DAYS - SWAP_POOL_NEAR_DAYS)
  );
  return SWAP_POOL_WEIGHT + t * (SWAP_POOL_FAR_WEIGHT - SWAP_POOL_WEIGHT);
}

/**
 * The pool's weight on a dated figure the number's own history priced (no leg
 * in the log), for a flight a few days out. The log is written by polling
 * Starlink-listed planes, so a number with no leg in it is one no Starlink
 * plane flew that week, and days later it seldom does: in the replays of 15
 * and 16 Dec 2026 those numbers, asked 3 days out, flew Starlink 9.5% and 8.4%
 * of the time against 17.2% and 17.5% shown, and the figure before the pool
 * scored better (Brier 0.0937 and 0.0884 against 0.0947 and 0.0912). At 7
 * days the pool helped (0.1215 and 0.1179 without it, 0.1147 and 0.1122 with),
 * so the weight rises back to SWAP_POOL_WEIGHT by SWAP_POOL_NEAR_DAYS. The
 * score is a convex quadratic in the weight: with the mean the pool moved the
 * figure, those runs put the best 3-day weight between about 0.08 and 0.2.
 * The replay's near-pool lines score the weights on the dated figure.
 */
export const NUMBER_POOL_NEAR_WEIGHT = 0.15;
/** Days ahead through which NUMBER_POOL_NEAR_WEIGHT stands. */
export const NUMBER_POOL_NEAR_DAYS = 3;

/**
 * The pool's weight on a number-priced dated figure: NUMBER_POOL_NEAR_WEIGHT
 * through NUMBER_POOL_NEAR_DAYS, rising evenly to SWAP_POOL_WEIGHT by
 * SWAP_POOL_NEAR_DAYS, then swapPoolWeight. A flight today or tomorrow is not
 * projected (0 days), and keeps today's figure at SWAP_POOL_WEIGHT.
 */
export function numberPoolWeight(daysAhead: number): number {
  if (!(daysAhead > 0) || daysAhead >= SWAP_POOL_NEAR_DAYS) return swapPoolWeight(daysAhead);
  if (daysAhead <= NUMBER_POOL_NEAR_DAYS) return NUMBER_POOL_NEAR_WEIGHT;
  const t = (daysAhead - NUMBER_POOL_NEAR_DAYS) / (SWAP_POOL_NEAR_DAYS - NUMBER_POOL_NEAR_DAYS);
  return NUMBER_POOL_NEAR_WEIGHT + t * (SWAP_POOL_WEIGHT - NUMBER_POOL_NEAR_WEIGHT);
}

/** One departure for the pool: when, the aircraft's body class, and whether it had Starlink. */
export interface PoolDeparture {
  t: number;
  body: string;
  equipped: boolean;
}

/**
 * Share of the departures in the SWAP_POOL_DAYS up to `nowSec` flown by a
 * Starlink plane, per body class with at least `minDepartures` of them.
 * Counted per departure, not per plane: a parked plane flies nothing, and a
 * swap hands a flight a plane that flies.
 */
export function departurePools(
  departures: Iterable<PoolDeparture>,
  nowSec: number,
  days = SWAP_POOL_DAYS,
  minDepartures = SWAP_POOL_MIN_DEPARTURES
): Map<string, number> {
  const since = nowSec - days * DAY;
  const tally = new Map<string, { on: number; n: number }>();
  for (const d of departures) {
    if (d.t < since || d.t > nowSec) continue;
    const a = tally.get(d.body) ?? { on: 0, n: 0 };
    a.n += 1;
    if (d.equipped) a.on += 1;
    tally.set(d.body, a);
  }
  return new Map(
    [...tally].filter(([, a]) => a.n >= minDepartures).map(([body, a]) => [body, a.on / a.n])
  );
}

/**
 * `p` blended with the pools of the families its draws were of, each family
 * by its weight among the draws: (1 − w)·p + w·pool. Families with no pool
 * (none flew in the window, or a class the caller leaves out) drop from the
 * mix; with none left, `p` stands.
 */
export function withSwapPool(
  p: number,
  families: ReadonlyMap<string, number>,
  poolOf: (family: string) => number | undefined,
  weight = SWAP_POOL_WEIGHT
): number {
  let mix = 0;
  let pool = 0;
  for (const [family, w] of families) {
    const share = poolOf(family);
    if (share === undefined || w <= 0) continue;
    mix += w;
    pool += w * share;
  }
  return mix > 0 ? (1 - weight) * p + weight * (pool / mix) : p;
}
