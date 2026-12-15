/**
 * Flight odds for a date ahead, with the installs expected by then.
 *
 * A flight's odds price the fleet as it stands: each past draw is labelled by
 * its tail's Starlink status now. A flight weeks out flies the fleet as it
 * will stand then, so a type still installing reads low by the installs in
 * between. Each type's pace is its installs listed in the last
 * PROJECTION_WINDOW_DAYS (the outlook's window), spread over its planes still
 * without: each of them gets Starlink at that per-plane rate, so the chance it
 * has it by the flight's day is 1 − e^(−rate·days). That never counts more
 * planes than are left, and it slows as they run out, as a type's last planes
 * have (the A321 from September 2026; reports/date-aware-odds-2026-12-12.md).
 * A type with no listing in that window, or none left to fit, gets none.
 *
 * One projection: the served answer (oddsOnDate in starlink-predictor.ts),
 * the daily replay (src/scripts/odds-calibration.ts) and the backtest on our
 * listing history (src/scripts/odds-ahead-backtest.ts) all read it from here.
 * Pure: callers bring the counts and the clock.
 */

import { DAY_SEC } from "../database/sql/windows";
import { PROJECTION_WINDOW_DAYS } from "./pace";

/** Days out (UTC calendar days, FlightDateWindow.daysOut) still answered on
 * today's fleet: a flight today or tomorrow keeps today's figure exactly. */
export const FIRM_DAYS_OUT = 1;

/** The furthest a figure is projected: a flight further out is priced as at
 * this many days. The daily replay checks the projection out to 21 days; past
 * that it is unchecked, and a type's pace a month on is not its pace now. */
export const PROJECTION_HORIZON_DAYS = 21;

/** Days of installs a figure for a flight `daysOut` days away counts. */
export const daysToProject = (daysOut: number): number =>
  daysOut > FIRM_DAYS_OUT ? Math.min(daysOut, PROJECTION_HORIZON_DAYS) : 0;

export interface TypeTally {
  family: string;
  total: number;
  equipped: number;
  /** Installs listed in the PROJECTION_WINDOW_DAYS before the moment asked. */
  recent: number;
}

/**
 * Chance that a plane of each family without Starlink has it `days` later:
 * the family's recent installs a day, shared by its planes without, as a
 * constant per-plane rate.
 */
export function typeInstallChance(tallies: Iterable<TypeTally>, days: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of tallies) {
    const without = t.total - t.equipped;
    out.set(
      t.family,
      without > 0 && days > 0
        ? 1 - Math.exp(-(t.recent * days) / PROJECTION_WINDOW_DAYS / without)
        : 0
    );
  }
  return out;
}

/**
 * typeInstallChance as of `asOf`, from each roster tail's family and the
 * time it got Starlink (null: not yet).
 */
export function installChance(
  families: ReadonlyArray<{ family: string; equippedAt: number | null }>,
  asOf: number,
  days: number
): Map<string, number> {
  const tally = new Map<string, TypeTally>();
  const paceFrom = asOf - PROJECTION_WINDOW_DAYS * DAY_SEC;
  for (const t of families) {
    const a = tally.get(t.family) ?? { family: t.family, total: 0, equipped: 0, recent: 0 };
    a.total += 1;
    if (t.equippedAt !== null && t.equippedAt <= asOf) {
      a.equipped += 1;
      if (t.equippedAt > paceFrom) a.recent += 1;
    }
    tally.set(t.family, a);
  }
  return typeInstallChance(tally.values(), days);
}

/**
 * The swap pool a United mainline figure leans on (withSwapPool in
 * src/scripts/leg-estimate.ts), as a date ahead sees it: `weight` of the
 * figure is the pool, `share` the pool's Starlink share now for the flight's
 * mix of families, and `gain` what the pool's planes without Starlink are
 * expected to add by the flight's day: (1 − share) times their install
 * chance, each body class's chance the mean over its departures not on
 * Starlink, by family.
 */
export interface PoolAhead {
  weight: number;
  share: number;
  gain: number;
  /** The pool's weight on the flight's day (swapPoolWeight in leg-estimate.ts),
   * where a date that far ahead leans on it more than `weight`. */
  ahead?: number;
}

/**
 * The odds with the installs expected before departure added: each draw on a
 * plane without Starlink may have it by then, at its family's chance. With
 * one family this is exact for the smoothed rate, p + (1 − p)·q; with several
 * q is their mean over the draws without Starlink.
 *
 * A figure leaned on a swap pool, (1 − w)·p + w·P, projects each part on its
 * own planes: (1 − w)·(p + (1 − p)·q) + w·(P + gain). That is the pooled
 * figure projected at the flight's own q, plus w·(gain − (1 − P)·q), so the
 * pool's share is credited its own body class's installs rather than the
 * flight's types' (a 737-800's pace is not the A320's it may be swapped to).
 * Never below the figure, never above 1.
 *
 * Where the pool's weight on the flight's day, a, differs from w, the figure
 * is mixed again at a: (1 − a)·(p + (1 − p)·q) + a·(P + gain), with p read
 * back from the figure as (shown − w·P) / (1 − w). Installs never take it
 * below (1 − a)·p + a·P, the figure on today's fleet at that weight, which
 * is below the shown one wherever the pool is below the flight's own planes.
 */
export function projectOdds(
  shown: number,
  families: ReadonlyMap<string, number>,
  share: ReadonlyMap<string, number>,
  chance: ReadonlyMap<string, number>,
  pool?: PoolAhead
): number {
  let weight = 0;
  let q = 0;
  for (const [family, w] of families) {
    const off = w * (1 - (share.get(family) ?? 0));
    weight += off;
    q += off * (chance.get(family) ?? 0);
  }
  if (pool?.ahead !== undefined && pool.ahead !== pool.weight && pool.weight < 1) {
    const own = weight > 0 ? q / weight : 0;
    const p = Math.min(1, Math.max(0, (shown - pool.weight * pool.share) / (1 - pool.weight)));
    const a = pool.ahead;
    const today = (1 - a) * p + a * pool.share;
    const projected = (1 - a) * (p + (1 - p) * own) + a * (pool.share + pool.gain);
    return Math.min(1, Math.max(0, today, projected));
  }
  if (weight <= 0) return shown;
  const own = q / weight;
  const projected =
    shown + (1 - shown) * own + (pool ? pool.weight * (pool.gain - (1 - pool.share) * own) : 0);
  return Math.min(1, Math.max(shown, projected));
}

// ============================================================================
// Backtest on the listing history: a flight that draws its type at random
// ============================================================================

export interface DatedListing {
  family: string;
  /** Listing time (unix seconds, 00:00 UTC of its day). */
  at: number;
}

export interface TypeOddsCell {
  family: string;
  horizon: number;
  /** Days asked from (00:00 UTC), one per day of the span. */
  n: number;
  /** Installs listed in the span the asks look ahead over. */
  installs: number;
  /** Means over the asks: the type's share then (today's odds), the share
   * with the projection, and the share on the flight's day (what flew). */
  shown: number;
  projected: number;
  flown: number;
  /** Mean squared distance from what flew: the Brier score less the part
   * neither figure can remove, as the flown share is a share, not a 0 or 1. */
  shownSq: number;
  projectedSq: number;
}

/**
 * For each family and days ahead: asked at 00:00 UTC on every day from `from`
 * while the flight's day is on or before `to`, today's odds are the type's
 * share then and what flew is its share on the flight's day; the projection
 * adds that type's installs, as served. Shares are over today's totals, with
 * planes equipped but undated counted throughout, as the replay counts them.
 */
export function typeOddsBacktest(opts: {
  listings: readonly DatedListing[];
  totals: ReadonlyMap<string, number>;
  /** Equipped now but with no listing date, per family. */
  undated?: ReadonlyMap<string, number>;
  from: number;
  to: number;
  horizons: readonly number[];
}): TypeOddsCell[] {
  const cells: TypeOddsCell[] = [];
  const byFamily = new Map<string, number[]>();
  for (const l of opts.listings) {
    const list = byFamily.get(l.family) ?? [];
    list.push(l.at);
    byFamily.set(l.family, list);
  }
  const fromDay = Math.floor(opts.from / DAY_SEC) * DAY_SEC;
  for (const [family, total] of opts.totals) {
    if (total <= 0) continue;
    const times = (byFamily.get(family) ?? []).sort((a, b) => a - b);
    const undated = opts.undated?.get(family) ?? 0;
    const listedBy = (t: number) => {
      let lo = 0;
      let hi = times.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid] <= t) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    for (const horizon of opts.horizons) {
      const c: TypeOddsCell = {
        family,
        horizon,
        n: 0,
        installs: 0,
        shown: 0,
        projected: 0,
        flown: 0,
        shownSq: 0,
        projectedSq: 0,
      };
      const lastAsk = opts.to - horizon * DAY_SEC;
      for (let asOf = fromDay; asOf <= lastAsk; asOf += DAY_SEC) {
        const equipped = Math.min(total, undated + listedBy(asOf));
        const recent = listedBy(asOf) - listedBy(asOf - PROJECTION_WINDOW_DAYS * DAY_SEC);
        const flownCount = Math.min(total, undated + listedBy(asOf + horizon * DAY_SEC));
        const shown = equipped / total;
        const flown = flownCount / total;
        const q =
          typeInstallChance([{ family, total, equipped, recent }], daysToProject(horizon)).get(
            family
          ) ?? 0;
        const projected = projectOdds(
          shown,
          new Map([[family, 1]]),
          new Map([[family, shown]]),
          new Map([[family, q]])
        );
        c.n += 1;
        c.shown += shown;
        c.projected += projected;
        c.flown += flown;
        c.shownSq += (shown - flown) ** 2;
        c.projectedSq += (projected - flown) ** 2;
      }
      if (c.n === 0) continue;
      c.installs = listedBy(lastAsk + horizon * DAY_SEC) - listedBy(fromDay);
      for (const k of ["shown", "projected", "flown", "shownSq", "projectedSq"] as const) {
        c[k] /= c.n;
      }
      cells.push(c);
    }
  }
  return cells;
}
