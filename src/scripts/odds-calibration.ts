/**
 * Daily replay of the odds a United flight answer printed days before
 * departure, against the plane that then flew, so whether a "60%" flies
 * Starlink about 60% of the time can be read from production without
 * database access.
 *
 * Each departure the ADS-B sweep saw in the last CALIBRATION_TEST_DAYS is
 * priced as the unscoped answer (predictLegOrFlight) would have priced it at
 * midnight UTC 2, 3, 7, 14 and 21 days before its day, from what was known then,
 * with each tail's Starlink status as it stood then and the legs the
 * assignment log held then, or an older day of a number it held none of
 * (oddsReplay). An ask whose week the kept log no longer holds whole is left
 * out, and the coverage lines count it. Flown
 * is the tail's status at departure: equipped today and listed by then, the
 * listing dates the rollout outlook reads. `shown` is the figure served on
 * the fleet as it stood, swap pool included, which misses the installs
 * between the ask and the flight; `projected` adds to that same figure each
 * type's last 30 days of installs carried to the departure
 * (src/outlook/odds-ahead.ts), which is what a dated answer two or more days
 * out serves (oddsOnDate): mainline only, as Express answers don't project.
 *
 * One log line per subfleet, days ahead and odds band, one per subfleet and
 * days ahead, and one per family of the tail that flew and days ahead, e.g.
 *   odds-calibration UA mainline 14d 40-60% n=312 shown=48.2% flown=55.1% gap=+6.9pt projected=54.0%
 *   odds-calibration UA mainline 14d all n=2210 shown=31.0% flown=34.9% gap=+3.9pt brier=0.1712 projected_gap=+0.4pt projected_brier=0.1690
 *   odds-calibration UA B737-MAX9 14d all n=410 shown=44.0% flown=52.4% gap=+8.4pt brier=0.2301 projected_gap=+1.1pt projected_brier=0.2219
 * Each band is then split by the model that priced it (leg, pooled_legs for a
 * through flight's legs together, number or cold prior) and by whether the
 * plane that flew was of a type the price drew, with a line per priced type
 * and one on tail labels, so a band that flies off what it shows can be
 * traced to a path, a type or a swap:
 *   odds-calibration-split UA mainline 3d 80-100% path=leg n=900 shown=85.1% flown=72.0% gap=-13.1pt off_type=9.0% on_type_flown=78.0% tails=310
 *   odds-calibration-depth UA mainline 3d 80-100% draws=10-29 n=400 shown=84.0% flown=75.0% gap=-9.0pt off_type=8.0% on_type_flown=80.0% tails=200
 *   odds-calibration-type UA mainline 3d 737-800 n=4100 shown=80.2% flown=71.9% gap=-8.3pt off_type=7.5%
 *   odds-calibration-labels UA asof=2026-11-25 checked=1500 log_on_unlisted=12 log_off_listed=40
 * United mainline odds lean toward their swap pool (SWAP_POOL_WEIGHT in
 * leg-estimate.ts); the raw lines band the same departures by the odds
 * before it, so one run shows what the pool moved:
 *   odds-calibration-raw UA mainline 3d 80-100% n=3300 shown=85.4% flown=73.1% gap=-12.3pt
 * A dated answer more than a week out leans on the pool more (swapPoolWeight
 * in leg-estimate.ts). The ahead lines band the mainline departures by the
 * projected figure twice, each on its own figure: `fixed` with the pool at
 * SWAP_POOL_WEIGHT whatever the days ahead, `rising` at the weight served,
 * so one run shows what the rising weight moved:
 *   odds-calibration-ahead UA mainline 14d 80-100% arm=rising n=1400 shown=82.0% flown=70.1% gap=-11.9pt
 *   odds-calibration-ahead UA mainline 14d all arm=fixed n=42000 shown=38.0% flown=39.1% gap=+1.1pt brier=0.2100
 * The arms lines score, per path, the served figure, the same before the pool,
 * and on the number path a candidate (the number's own departures priced the
 * way a leg's are, with no United.com check), each banded on its own figure;
 * the leak lines split each path, all and by band, by whether its number had a
 * leg in the log as it stood at the ask, the legs the price read (on the
 * number path: a leg the ask held but could not price from), and, to compare,
 * by whether it had one in the week before the run, which the replay read
 * every path from before; and the coverage lines count the departures each
 * days-ahead scored:
 *   odds-calibration-arms UA mainline 3d 40-60% path=number arm=candidate n=900 shown=48.1% flown=47.0% gap=-1.1pt
 *   odds-calibration-leak UA mainline 3d 20-40% path=number legs_at_ask=no n=1500 shown=29.0% flown=20.0% gap=-9.0pt
 *   odds-calibration-leak UA mainline 3d path=number legs_at_run=no n=2000 shown=30.0% flown=12.0% gap=-18.0pt
 *   odds-calibration-coverage UA 21d departures=60000 replayed=12000 kept_from=2026-11-18
 * Each days-ahead covers different departure days (its week of kept log
 * starts later), so a band that reads further off the further ahead could be
 * a mix of days. The shared lines score 3, 7 and 14 days on the days all three
 * replayed, split by whether the type flown was the one the price drew most,
 * another it drew, or one it never drew, with the dated mainline figure again
 * at heavier swap-pool weights (formatSharedLines):
 *   odds-calibration-shared UA mainline 14d 60-80% type=off n=1150 shown=65.0% dated=64.0% flown=31.7% gap=-33.3pt dated_gap=-32.3pt
 *   odds-calibration-shared-pool UA mainline 14d 60-80% weight=0.6 n=2500 shown=64.0% flown=57.0% gap=-7.0pt
 * The near-pool lines score the number path's dated figure at each of
 * NEAR_POOL_WEIGHTS and as served (numberPoolWeight), at every days ahead
 * (formatNearPoolLines):
 *   odds-calibration-near-pool UA mainline 3d all path=number weight=0.1 n=5000 shown=12.0% flown=9.0% gap=-3.0pt brier=0.0850
 * The own lines score the number path's candidate as a dated answer would
 * serve it (asLegOnDate: projected on its own draws, its pool at
 * numberPoolWeight) beside the dated figure served, split by whether the
 * number had a leg in the log at the ask, and once per departure day, so a
 * gain can be read against its spread from day to day (formatOwnLines):
 *   odds-calibration-own UA mainline 3d all path=number legs_at_ask=no arm=candidate weight=0.15 n=5300 shown=9.8% flown=8.4% gap=-1.4pt brier=0.0790 priced=5270
 *   odds-calibration-own-day UA mainline 3d day=2026-12-10 path=number legs_at_ask=no n=390 priced=388 flown=8.2% served=13.1% candidate=9.6% served_brier=0.0890 candidate_brier=0.0800 gain=-0.0090
 * The widebody lines score the departures a widebody flew by how many of the
 * number's last LAST_WIDEBODIES widebody departures before the ask flew
 * Starlink: few widebodies have it and they keep to their routes, so a number
 * that flew it lately can fly it more often than its price says
 * (formatWidebodyLines):
 *   odds-calibration-widebody UA 3d last7=3+ n=120 numbers=14 shown=15.0% dated=16.2% flown=27.0% gap=+12.0pt dated_gap=+10.8pt
 * Nothing here reaches a page.
 */

import { Database } from "bun:sqlite";
import { inferSubfleet } from "../airlines/flight-number";
import { AIRLINES } from "../airlines/registry";
import { ASSIGNMENT_LOG_RETENTION_DAYS } from "../database/assignment-log";
import { bodyClassOf } from "../database/database";
import { listingTimes } from "../database/outlook";
import { createReaderFactory } from "../database/reader";
import { programmeRoster } from "../database/roster";
import type { KeptFlightLeg } from "../database/route-flights";
import { DAY_SEC, isoDateDaysAgo, unixNow } from "../database/sql/windows";
import {
  GAUGES,
  metrics,
  normalizeAirlineTag,
  normalizeSightingOutcome,
} from "../observability/metrics";
import { type PoolAhead, daysToProject, installChance, projectOdds } from "../outlook/odds-ahead";
import { type JobHandle, type JobStampStore, startJob } from "../utils/job-runner";
import { info, error as logError } from "../utils/logger";
import { sleep } from "../utils/sleep";
import { LEG_WEIGHTING, SWAP_POOL_WEIGHT, numberPoolWeight } from "./leg-estimate";
import {
  type OneDayPair,
  type ReplayedOdds,
  type SwapPools,
  oddsReplaySteps,
  projectedOdds,
  projectsOnDate,
  sightingTallySteps,
} from "./starlink-predictor";

/** Days before the departure's day that the odds are priced. 2 is the
 * nearest a dated answer projects (daysToProject). */
export const CALIBRATION_HORIZONS = [2, 3, 7, 14, 21] as const;
/** Departure days scored, ending yesterday (UTC). */
export const CALIBRATION_TEST_DAYS = 14;
/** Bands of the shown odds, as the share of flights that flew Starlink is read per band. */
export const CALIBRATION_BANDS = [0, 0.2, 0.4, 0.6, 0.8] as const;
/** Flights priced between pauses: the first cutoff also matches every number's leg. */
const PRICED_PER_PAUSE = 250;
/** A priced type gets its own line from this many departures. */
const TYPE_LINE_MIN = 100;
/**
 * The days ahead the shared lines score on the same departure days: only the
 * days every one of them replayed, so a band that reads further off the
 * further ahead it is asked reads so on the same departures' days, not on a
 * different mix of days (each horizon's own week of kept log starts later).
 */
export const SHARED_HORIZONS = [3, 7, 14] as const;
/**
 * Swap-pool weights a dated mainline figure is scored at beside the served
 * one in the shared lines (projectOdds re-mixed at that weight, the way
 * swapPoolWeight re-mixes it past a week): a candidate mend for top bands
 * that fly a type the price never drew more often the further ahead. Scored,
 * never served.
 */
export const SHARED_POOL_WEIGHTS = [0.5, 0.6, 0.7] as const;
/**
 * Swap-pool weights the number path's dated figure is scored at beside the
 * served one, at every days ahead (pooledAt): a number with no leg in the log
 * flew Starlink well under its pooled odds a few days out, and the near-pool
 * lines show which weight each days ahead scores best. Scored, never served.
 */
export const NEAR_POOL_WEIGHTS = [0, 0.1, 0.2, 0.3, 0.4] as const;
/** What a departure off the number path keeps in nearPoolArms: nothing. */
const NO_NEAR_ARMS: readonly number[] = [];
/** The widebody departures of a number the widebody lines look back over. */
const LAST_WIDEBODIES = 7;

type Subfleet = "mainline" | "express";

export interface ScoredDeparture {
  flightNumber: string;
  subfleet: Subfleet;
  /** Aircraft family of the tail that flew it. */
  family: string;
  horizon: number;
  shown: number;
  projected: number;
  flown: 0 | 1;
  path: ReplayedOdds["path"];
  /** The type with the most weight among the draws the price read; "none" without draws. */
  pricedType: string;
  /** The plane that flew was of a type the price drew. */
  onType: boolean;
  /** Draws behind the price (its n_observations). */
  draws: number;
  /** The odds before the swap pool moved them (ReplayedOdds.raw). */
  raw: number;
  /** `projected` with the pool at SWAP_POOL_WEIGHT whatever the days ahead. */
  fixed: number;
  /** On the number path, the number's own departures priced the way a leg's
   * are (ReplayedOdds.asLeg); null on the other paths and where too few
   * departures carry it. Scored in the arms lines, never served. */
  asLeg: number | null;
  /** `asLeg` before the swap pool. */
  asLegRaw: number | null;
  /** `asLeg` as a dated answer would serve it (asLegOnDate); null where
   * `asLeg` is. Scored in the own lines, never served. */
  asLegDated: number | null;
  /** The number departed on a pair in the log as it stood at the ask, in the
   * leg window before it: the legs the price read (OddsReplay.loggedPairs at
   * the ask). On the leg paths, not so where the price took a day from before
   * the log's week; on the number path, a leg the ask held but could not price
   * from. */
  legsAtAsk: boolean;
  /** The number departed on a logged leg in the week before the run: the test
   * the replay read every path from before it read the log as of the ask. It
   * knows what flew after the ask, so it is kept only beside legsAtAsk, to
   * show what the old split read. */
  legsAtRun: boolean;
  /** 00:00 UTC of the departure's day. */
  day: number;
  /** The plane that flew was of pricedType, the type the price drew most. */
  topType: boolean;
  /** `projected` with the swap pool at each of SHARED_POOL_WEIGHTS (pooledAt);
   * `projected` itself where the figure leans on no pool. */
  poolArms: number[];
  /** On the number path, `projected` with the swap pool at each of
   * NEAR_POOL_WEIGHTS (pooledAt); empty on the other paths. */
  nearPoolArms: readonly number[];
  /** On the leg paths, a pair the price read rests only on log rows the log
   * saw again after the ask (revisableAt): a revision then, a departure moved
   * before the ask or an arrival airport filled in, may have made the pair, so
   * the ask may not have held it. False on the other paths. */
  revisable: boolean;
  /** Where a widebody flew it: of the number's last LAST_WIDEBODIES widebody
   * departures before the ask, how many flew Starlink; null with fewer. */
  lastWidebodies?: number | null;
}

/** What the band table reads of a departure. */
type Priced = Pick<ScoredDeparture, "subfleet" | "horizon" | "shown" | "projected" | "flown">;

export interface SplitCell extends CalibrationCell {
  /** Departures flown by a type the price never drew. */
  offType: number;
  /** Flown share among the rest. */
  onTypeFlown: number;
  tails: number;
}

export interface CalibrationSplits {
  rows: Array<{
    subfleet: Subfleet;
    horizon: number;
    paths: Array<{ band: string; path: ReplayedOdds["path"]; cell: SplitCell }>;
    depths: Array<{ band: string; depth: string; cell: SplitCell }>;
    types: Array<{ type: string; cell: SplitCell }>;
  }>;
}

/** How the number model's tail labels (newest check) stood against the listing at a cutoff. */
export interface LabelCheck {
  asOf: number;
  checked: number;
  logOnUnlisted: number;
  logOffListed: number;
}

export interface CalibrationCell {
  n: number;
  shown: number;
  flown: number;
  projected: number;
}

export interface CalibrationSummary extends CalibrationCell {
  brier: number;
  projectedBrier: number;
}

/** Departures per days ahead, and those whose ask the kept log could rebuild (the rest are left out). */
export interface Coverage {
  horizon: number;
  departures: number;
  replayed: number;
}

export interface CalibrationRun {
  departures: ScoredDeparture[];
  labels?: LabelCheck[];
  coverage?: Coverage[];
  /** The first local date the kept log holds whole (OddsReplay.keptFrom). */
  keptFrom?: string | null;
  /** Departure days (00:00 UTC) that every SHARED_HORIZONS horizon replayed. */
  sharedDays?: number[];
  /** Per subfleet and days ahead: every band, and all departures together. */
  rows: Array<{
    subfleet: Subfleet | "all";
    horizon: number;
    bands: Array<{ band: string; cell: CalibrationCell }>;
    all: CalibrationSummary;
  }>;
  /** Per family of the tail that flew, and days ahead. */
  types: TypeRow[];
}

export interface TypeRow {
  family: string;
  horizon: number;
  all: CalibrationSummary;
}

export const bandLabelOf = (p: number): string => {
  let i = CALIBRATION_BANDS.length - 1;
  while (i > 0 && p < CALIBRATION_BANDS[i]) i--;
  const lo = Math.round(CALIBRATION_BANDS[i] * 100);
  const hi = i + 1 < CALIBRATION_BANDS.length ? Math.round(CALIBRATION_BANDS[i + 1] * 100) : 100;
  return `${lo}-${hi}%`;
};

const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);

function cellOf(ds: readonly Priced[]): CalibrationCell {
  return {
    n: ds.length,
    shown: mean(ds.map((d) => d.shown)),
    flown: mean(ds.map((d) => d.flown)),
    projected: mean(ds.map((d) => d.projected)),
  };
}

function summaryOf(ds: readonly Priced[]): CalibrationSummary {
  return {
    ...cellOf(ds),
    brier: mean(ds.map((d) => (d.shown - d.flown) ** 2)),
    projectedBrier: mean(ds.map((d) => (d.projected - d.flown) ** 2)),
  };
}

export function tabulate(departures: readonly Priced[]): CalibrationRun["rows"] {
  const rows: CalibrationRun["rows"] = [];
  for (const subfleet of ["mainline", "express", "all"] as const) {
    for (const horizon of CALIBRATION_HORIZONS) {
      const ds = departures.filter(
        (d) => d.horizon === horizon && (subfleet === "all" || d.subfleet === subfleet)
      );
      const byBand = new Map<string, Priced[]>();
      for (const d of ds) {
        const band = bandLabelOf(d.shown);
        const list = byBand.get(band);
        if (list) list.push(d);
        else byBand.set(band, [d]);
      }
      rows.push({
        subfleet,
        horizon,
        bands: CALIBRATION_BANDS.map((lo) => bandLabelOf(lo))
          .filter((band) => byBand.has(band))
          .map((band) => ({ band, cell: cellOf(byBand.get(band) ?? []) })),
        all: summaryOf(ds),
      });
    }
  }
  return rows;
}

export function tabulateTypes(departures: ScoredDeparture[]): TypeRow[] {
  const byFamily = new Map<string, ScoredDeparture[]>();
  for (const d of departures) {
    const list = byFamily.get(d.family);
    if (list) list.push(d);
    else byFamily.set(d.family, [d]);
  }
  return [...byFamily.keys()]
    .sort()
    .flatMap((family) =>
      CALIBRATION_HORIZONS.map((horizon) => ({
        family,
        horizon,
        all: summaryOf((byFamily.get(family) ?? []).filter((d) => d.horizon === horizon)),
      }))
    )
    .filter((r) => r.all.n > 0);
}

type Scored = ScoredDeparture & { tail?: string };

function splitCellOf(ds: readonly Scored[]): SplitCell {
  const on = ds.filter((d) => d.onType);
  return {
    ...cellOf(ds),
    offType: ds.length ? (ds.length - on.length) / ds.length : 0,
    onTypeFlown: mean(on.map((d) => d.flown)),
    tails: new Set(ds.map((d) => d.tail ?? d.flightNumber)).size,
  };
}

const PATHS = ["leg", "pooled_legs", "number", "cold"] as const;
/** Draws behind a price, bucketed: a band that misses only on thin prices is noise read as signal. */
export const DEPTHS = [0, 10, 30] as const;
export const depthOf = (draws: number): string => {
  let i = DEPTHS.length - 1;
  while (i > 0 && draws < DEPTHS[i]) i--;
  return i + 1 < DEPTHS.length ? `${DEPTHS[i]}-${DEPTHS[i + 1] - 1}` : `${DEPTHS[i]}+`;
};

export function tabulateSplits(departures: readonly Scored[]): CalibrationSplits {
  const rows: CalibrationSplits["rows"] = [];
  for (const subfleet of ["mainline", "express"] as const) {
    for (const horizon of CALIBRATION_HORIZONS) {
      const ds = departures.filter((d) => d.horizon === horizon && d.subfleet === subfleet);
      if (ds.length === 0) continue;
      const paths: CalibrationSplits["rows"][number]["paths"] = [];
      const depths: CalibrationSplits["rows"][number]["depths"] = [];
      for (const band of CALIBRATION_BANDS.map((lo) => bandLabelOf(lo))) {
        const inBand = ds.filter((d) => bandLabelOf(d.shown) === band);
        for (const path of PATHS) {
          const cell = inBand.filter((d) => d.path === path);
          if (cell.length) paths.push({ band, path, cell: splitCellOf(cell) });
        }
        for (const depth of DEPTHS.map(depthOf)) {
          const cell = inBand.filter((d) => depthOf(d.draws) === depth);
          if (cell.length) depths.push({ band, depth, cell: splitCellOf(cell) });
        }
      }
      const byType = new Map<string, Scored[]>();
      for (const d of ds) {
        const list = byType.get(d.pricedType);
        if (list) list.push(d);
        else byType.set(d.pricedType, [d]);
      }
      const types = [...byType]
        .filter(([, list]) => list.length >= TYPE_LINE_MIN)
        .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
        .map(([type, list]) => ({ type, cell: splitCellOf(list) }));
      rows.push({ subfleet, horizon, paths, depths, types });
    }
  }
  return { rows };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const pts = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}pt`;

export function formatCalibrationLines(
  airline: string,
  row: CalibrationRun["rows"][number]
): string[] {
  const head = `odds-calibration ${airline} ${row.subfleet} ${row.horizon}d`;
  return [
    ...row.bands.map(
      ({ band, cell: c }) =>
        `${head} ${band} n=${c.n} shown=${pct(c.shown)} flown=${pct(c.flown)} gap=${pts(c.flown - c.shown)} projected=${pct(c.projected)}`
    ),
    allLine(head, row.all),
  ];
}

function allLine(head: string, a: CalibrationSummary): string {
  return `${head} all n=${a.n} shown=${pct(a.shown)} flown=${pct(a.flown)} gap=${pts(a.flown - a.shown)} brier=${a.brier.toFixed(4)} projected_gap=${pts(a.flown - a.projected)} projected_brier=${a.projectedBrier.toFixed(4)}`;
}

/** One line per family of the tail that flew, in the subfleet's place:
 *   odds-calibration UA B737-MAX9 14d all n=410 shown=44.0% flown=52.4% gap=+8.4pt ... */
export function formatTypeLine(airline: string, row: TypeRow): string {
  return allLine(`odds-calibration ${airline} ${row.family} ${row.horizon}d`, row.all);
}

export function formatSplitLines(
  airline: string,
  row: CalibrationSplits["rows"][number]
): string[] {
  const head = (kind: string) =>
    `odds-calibration-${kind} ${airline} ${row.subfleet} ${row.horizon}d`;
  const body = (c: SplitCell) =>
    `n=${c.n} shown=${pct(c.shown)} flown=${pct(c.flown)} gap=${pts(c.flown - c.shown)} off_type=${pct(c.offType)}`;
  return [
    ...row.paths.map(
      ({ band, path, cell: c }) =>
        `${head("split")} ${band} path=${path} ${body(c)} on_type_flown=${pct(c.onTypeFlown)} tails=${c.tails}`
    ),
    ...row.depths.map(
      ({ band, depth, cell: c }) =>
        `${head("depth")} ${band} draws=${depth} ${body(c)} on_type_flown=${pct(c.onTypeFlown)} tails=${c.tails}`
    ),
    ...row.types.map(
      ({ type, cell: c }) => `${head("type")} ${type.replace(/\s+/g, "_")} ${body(c)}`
    ),
  ];
}

/**
 * The mainline bands again, banded and scored on the odds before the swap
 * pool, so one run shows what the pool moved against what flew.
 */
export function formatRawLines(airline: string, departures: readonly ScoredDeparture[]): string[] {
  const mainline = departures
    .filter((d) => d.subfleet === "mainline")
    .map((d) => ({ ...d, shown: d.raw, projected: d.raw }));
  const lines: string[] = [];
  for (const row of tabulate(mainline)) {
    if (row.subfleet !== "mainline" || row.all.n === 0) continue;
    const head = `odds-calibration-raw ${airline} mainline ${row.horizon}d`;
    const body = (c: CalibrationCell) =>
      `n=${c.n} shown=${pct(c.shown)} flown=${pct(c.flown)} gap=${pts(c.flown - c.shown)}`;
    for (const { band, cell } of row.bands) lines.push(`${head} ${band} ${body(cell)}`);
    lines.push(`${head} all ${body(row.all)} brier=${row.all.brier.toFixed(4)}`);
  }
  return lines;
}

/** The pool weights a dated mainline figure is scored at in the ahead lines. */
export const AHEAD_ARMS = ["fixed", "rising"] as const;

/**
 * The mainline departures banded and scored by the projected figure twice,
 * each arm on its own figure: `fixed` (the pool at SWAP_POOL_WEIGHT) and
 * `rising` (at the weight served for its days ahead, `projected`).
 */
export function formatAheadLines(
  airline: string,
  departures: readonly ScoredDeparture[]
): string[] {
  const lines: string[] = [];
  const mainline = departures.filter((d) => d.subfleet === "mainline");
  for (const arm of AHEAD_ARMS) {
    const scored = mainline.map((d) => {
      const figure = arm === "fixed" ? d.fixed : d.projected;
      return { ...d, shown: figure, projected: figure };
    });
    for (const row of tabulate(scored)) {
      if (row.subfleet !== "mainline" || row.all.n === 0) continue;
      const head = `odds-calibration-ahead ${airline} mainline ${row.horizon}d`;
      const body = (c: CalibrationCell) =>
        `arm=${arm} n=${c.n} shown=${pct(c.shown)} flown=${pct(c.flown)} gap=${pts(c.flown - c.shown)}`;
      for (const { band, cell } of row.bands) lines.push(`${head} ${band} ${body(cell)}`);
      lines.push(`${head} all ${body(row.all)} brier=${row.all.brier.toFixed(4)}`);
    }
  }
  return lines;
}

/**
 * The figures the arms lines score, each banded on its own: the served odds,
 * the same before the swap pool, and on the number path the candidate
 * (ReplayedOdds.asLeg) with and without the pool. A number-path departure
 * without a candidate keeps its served figure in the candidate arms.
 */
const ARMS = ["served", "pre_pool", "candidate", "candidate_pre_pool"] as const;
type Arm = (typeof ARMS)[number];

function armFigure(d: ScoredDeparture, arm: Arm): number {
  if (arm === "served") return d.shown;
  if (arm === "pre_pool") return d.raw;
  if (arm === "candidate") return d.asLeg ?? d.shown;
  return d.asLegRaw ?? d.raw;
}

/** Arms per path: only the number path has a candidate, and `all` (every path,
 * the candidate on the number path) shows what serving it would do to the bands. */
const ARMS_BY_PATH: ReadonlyArray<readonly [ReplayedOdds["path"] | "all", readonly Arm[]]> = [
  ["leg", ["served", "pre_pool"]],
  ["pooled_legs", ["served", "pre_pool"]],
  ["number", ARMS],
  ["all", ["candidate", "candidate_pre_pool"]],
];

/**
 * United mainline departures by the path the ask took, each arm banded and
 * scored on its own figure, so one run says whether a path misses on its own,
 * whether the swap pool or the number's pricing moves it, and what the
 * candidate would do to the bands:
 *   odds-calibration-arms UA mainline 3d 40-60% path=number arm=candidate n=900 shown=48.1% flown=47.0% gap=-1.1pt
 *   odds-calibration-arms UA mainline 3d all path=number arm=candidate n=4000 shown=30.2% flown=29.0% gap=-1.2pt brier=0.1500 priced=3700
 */
export function formatArmLines(airline: string, departures: readonly ScoredDeparture[]): string[] {
  const lines: string[] = [];
  const mainline = departures.filter((d) => d.subfleet === "mainline");
  for (const horizon of CALIBRATION_HORIZONS) {
    const head = `odds-calibration-arms ${airline} mainline ${horizon}d`;
    for (const [path, arms] of ARMS_BY_PATH) {
      const ds = mainline.filter(
        (d) => d.horizon === horizon && (path === "all" || d.path === path)
      );
      if (ds.length === 0) continue;
      const priced = ds.filter((d) => d.asLeg !== null).length;
      for (const arm of arms) {
        const scored = ds.map((d) => {
          const figure = armFigure(d, arm);
          return { ...d, shown: figure, projected: figure };
        });
        const body = (c: CalibrationCell) =>
          `path=${path} arm=${arm} n=${c.n} shown=${pct(c.shown)} flown=${pct(c.flown)} gap=${pts(c.flown - c.shown)}`;
        for (const band of CALIBRATION_BANDS.map((lo) => bandLabelOf(lo))) {
          const inBand = scored.filter((d) => bandLabelOf(d.shown) === band);
          if (inBand.length) lines.push(`${head} ${band} ${body(cellOf(inBand))}`);
        }
        const all = summaryOf(scored);
        const count = arm.startsWith("candidate") ? ` priced=${priced}` : "";
        lines.push(`${head} all ${body(all)} brier=${all.brier.toFixed(4)}${count}`);
      }
    }
  }
  return lines;
}

/**
 * United mainline departures by the path the ask took and whether the number
 * had a leg in the log as it stood at the ask (legsAtAsk), all together and by
 * band of the shown odds; then, to compare, by whether it had a logged leg in
 * the week before the run (legsAtRun), the test the replay read every path
 * from before. The log holds the legs Starlink-listed planes flew, so on
 * departures in that week the old test knew what flew: a number with no leg
 * that week flew no Starlink plane in it. Only the split at the ask says what
 * a price could have known:
 *   odds-calibration-leak UA mainline 3d all path=number legs_at_ask=no n=2000 shown=30.0% flown=22.0% gap=-8.0pt
 *   odds-calibration-leak UA mainline 3d 20-40% path=number legs_at_ask=no n=1500 shown=29.0% flown=20.0% gap=-9.0pt
 *   odds-calibration-leak UA mainline 3d path=number legs_at_run=no n=2000 shown=30.0% flown=12.0% gap=-18.0pt
 */
export function formatLeakLines(airline: string, departures: readonly ScoredDeparture[]): string[] {
  const lines: string[] = [];
  const mainline = departures.filter((d) => d.subfleet === "mainline");
  const body = (c: CalibrationCell) =>
    `n=${c.n} shown=${pct(c.shown)} flown=${pct(c.flown)} gap=${pts(c.flown - c.shown)}`;
  const yesNo = (b: boolean) => (b ? "yes" : "no");
  for (const horizon of CALIBRATION_HORIZONS) {
    const head = `odds-calibration-leak ${airline} mainline ${horizon}d`;
    for (const path of PATHS) {
      const onPath = mainline.filter((d) => d.horizon === horizon && d.path === path);
      for (const atAsk of [true, false]) {
        const ds = onPath.filter((d) => d.legsAtAsk === atAsk);
        if (ds.length === 0) continue;
        const tag = `path=${path} legs_at_ask=${yesNo(atAsk)}`;
        lines.push(`${head} all ${tag} ${body(cellOf(ds))}`);
        for (const band of CALIBRATION_BANDS.map((lo) => bandLabelOf(lo))) {
          const inBand = ds.filter((d) => bandLabelOf(d.shown) === band);
          if (inBand.length) lines.push(`${head} ${band} ${tag} ${body(cellOf(inBand))}`);
        }
      }
      for (const atRun of [true, false]) {
        const ds = onPath.filter((d) => d.legsAtRun === atRun);
        if (ds.length === 0) continue;
        lines.push(`${head} path=${path} legs_at_run=${yesNo(atRun)} ${body(cellOf(ds))}`);
      }
    }
  }
  return lines;
}

/** Per days ahead, the departures in the test window and those whose ask the kept log rebuilt:
 *   odds-calibration-coverage UA 21d departures=60000 replayed=12000 kept_from=2026-11-18 */
export function formatCoverageLines(airline: string, run: CalibrationRun): string[] {
  return (run.coverage ?? []).map(
    (c) =>
      `odds-calibration-coverage ${airline} ${c.horizon}d departures=${c.departures} replayed=${c.replayed} kept_from=${run.keptFrom ?? "none"}`
  );
}

/** Whom a departure flew with, against the draws its price read: the type it
 * drew most, another type it drew, or a type it never drew. */
const TYPE_CLASSES = ["top", "drawn", "off"] as const;
type TypeClass = (typeof TYPE_CLASSES)[number];
const typeClassOf = (d: Pick<ScoredDeparture, "topType" | "onType">): TypeClass =>
  d.topType ? "top" : d.onType ? "drawn" : "off";

/** The band of the odds the shared lines split by path and by day. */
const SHARED_FOCUS_BAND = "60-80%";

const isoDay = (day: number) => new Date(day * 1000).toISOString().slice(0, 10);

/**
 * Each subfleet's departures on the days every SHARED_HORIZONS horizon
 * replayed (CalibrationRun.sharedDays), scored at each of those horizons, so
 * a band's gap at 3, 7 and 14 days reads the same departure days. Per band of
 * the shown odds: the dated figure beside it, the shares flown by the type the
 * price drew most, by another type it drew and by one it never drew, and the
 * share whose leg a later revision of the log may have made (revisable); a
 * line per type class; in the 60-80% band a line per path and per departure
 * day; one for all. On mainline, every band again with the dated figure at
 * the served pool weight and at each of SHARED_POOL_WEIGHTS, each banded on
 * its own figure, so one run sizes the pool mend on the same departures:
 *   odds-calibration-shared UA mainline 14d 60-80% n=3000 shown=65.4% dated=64.6% flown=56.3% gap=-9.1pt dated_gap=-8.3pt top=50.0% drawn=11.6% off=38.4% revisable=1.0%
 *   odds-calibration-shared UA mainline 14d 60-80% type=off n=1150 shown=65.0% dated=64.0% flown=31.7% gap=-33.3pt dated_gap=-32.3pt
 *   odds-calibration-shared UA mainline 14d 60-80% path=leg n=2089 shown=65.7% dated=65.0% flown=54.5% gap=-11.2pt dated_gap=-10.5pt top=48.0% drawn=13.6% off=38.4% revisable=1.0%
 *   odds-calibration-shared UA mainline 14d 60-80% day=2026-12-10 n=600 shown=65.5% dated=64.8% flown=55.0% gap=-10.5pt dated_gap=-9.8pt top=50.0% drawn=12.0% off=38.0% revisable=1.0%
 *   odds-calibration-shared UA mainline 14d all days=5 n=14852 shown=39.4% dated=41.9% flown=40.1% gap=+0.7pt dated_gap=-1.8pt brier=0.2173 dated_brier=0.2152
 *   odds-calibration-shared-pool UA mainline 14d 60-80% weight=0.6 n=2500 shown=64.0% flown=57.0% gap=-7.0pt
 *   odds-calibration-shared-pool UA mainline 14d all weight=0.6 n=14852 shown=41.5% flown=40.1% gap=-1.4pt brier=0.2140
 */
export function formatSharedLines(
  airline: string,
  departures: readonly ScoredDeparture[],
  sharedDays: readonly number[]
): string[] {
  const lines: string[] = [];
  const shared = new Set(sharedDays);
  const share = (ds: readonly ScoredDeparture[], keep: (d: ScoredDeparture) => boolean) =>
    ds.length ? ds.filter(keep).length / ds.length : 0;
  const figures = (ds: readonly ScoredDeparture[]) => {
    const c = cellOf(ds);
    return `n=${c.n} shown=${pct(c.shown)} dated=${pct(c.projected)} flown=${pct(c.flown)} gap=${pts(c.flown - c.shown)} dated_gap=${pts(c.flown - c.projected)}`;
  };
  const mix = (ds: readonly ScoredDeparture[]) =>
    [
      ...TYPE_CLASSES.map((k) => `${k}=${pct(share(ds, (d) => typeClassOf(d) === k))}`),
      `revisable=${pct(share(ds, (d) => d.revisable))}`,
    ].join(" ");
  const bands = CALIBRATION_BANDS.map((lo) => bandLabelOf(lo));
  for (const subfleet of ["mainline", "express"] as const) {
    const onDays = departures.filter((d) => d.subfleet === subfleet && shared.has(d.day));
    const days = [...new Set(onDays.map((d) => d.day))].sort((a, b) => a - b);
    for (const horizon of SHARED_HORIZONS) {
      const ds = onDays.filter((d) => d.horizon === horizon);
      if (ds.length === 0) continue;
      const head = `odds-calibration-shared ${airline} ${subfleet} ${horizon}d`;
      for (const band of bands) {
        const inBand = ds.filter((d) => bandLabelOf(d.shown) === band);
        if (inBand.length === 0) continue;
        lines.push(`${head} ${band} ${figures(inBand)} ${mix(inBand)}`);
        for (const k of TYPE_CLASSES) {
          const cell = inBand.filter((d) => typeClassOf(d) === k);
          if (cell.length) lines.push(`${head} ${band} type=${k} ${figures(cell)}`);
        }
        if (band !== SHARED_FOCUS_BAND) continue;
        for (const path of PATHS) {
          const cell = inBand.filter((d) => d.path === path);
          if (cell.length) lines.push(`${head} ${band} path=${path} ${figures(cell)} ${mix(cell)}`);
        }
        for (const day of days) {
          const cell = inBand.filter((d) => d.day === day);
          if (cell.length)
            lines.push(`${head} ${band} day=${isoDay(day)} ${figures(cell)} ${mix(cell)}`);
        }
      }
      const all = summaryOf(ds);
      lines.push(
        `${head} all days=${days.length} ${figures(ds)} brier=${all.brier.toFixed(4)} dated_brier=${all.projectedBrier.toFixed(4)}`
      );
      if (subfleet !== "mainline") continue;
      const arms: Array<[string, (d: ScoredDeparture) => number]> = [
        ["served", (d) => d.projected],
        ...SHARED_POOL_WEIGHTS.map((w, i): [string, (d: ScoredDeparture) => number] => [
          w.toFixed(1),
          (d) => d.poolArms[i] ?? d.projected,
        ]),
      ];
      const poolHead = `odds-calibration-shared-pool ${airline} ${subfleet} ${horizon}d`;
      for (const [weight, figure] of arms) {
        const scored = ds.map((d) => ({ ...d, shown: figure(d), projected: figure(d) }));
        const body = (c: CalibrationCell) =>
          `weight=${weight} n=${c.n} shown=${pct(c.shown)} flown=${pct(c.flown)} gap=${pts(c.flown - c.shown)}`;
        for (const band of bands) {
          const inBand = scored.filter((d) => bandLabelOf(d.shown) === band);
          if (inBand.length) lines.push(`${poolHead} ${band} ${body(cellOf(inBand))}`);
        }
        const a = summaryOf(scored);
        lines.push(`${poolHead} all ${body(a)} brier=${a.brier.toFixed(4)}`);
      }
    }
  }
  return lines;
}

/**
 * United mainline departures the number's own history priced, per days ahead,
 * with the dated figure as served and at each of NEAR_POOL_WEIGHTS, each
 * banded and scored on its own figure, so one run shows which pool weight
 * each days ahead scores best on the numbers no leg priced:
 *   odds-calibration-near-pool UA mainline 3d 0-20% path=number weight=0.0 n=4000 shown=5.0% flown=6.0% gap=+1.0pt
 *   odds-calibration-near-pool UA mainline 3d all path=number weight=served n=5000 shown=12.0% flown=9.0% gap=-3.0pt brier=0.0850
 */
export function formatNearPoolLines(
  airline: string,
  departures: readonly ScoredDeparture[]
): string[] {
  const lines: string[] = [];
  const onPath = departures.filter((d) => d.subfleet === "mainline" && d.path === "number");
  const arms: Array<[string, (d: ScoredDeparture) => number]> = [
    ["served", (d) => d.projected],
    ...NEAR_POOL_WEIGHTS.map((w, i): [string, (d: ScoredDeparture) => number] => [
      w.toFixed(1),
      (d) => d.nearPoolArms[i] ?? d.projected,
    ]),
  ];
  for (const horizon of CALIBRATION_HORIZONS) {
    const ds = onPath.filter((d) => d.horizon === horizon);
    if (ds.length === 0) continue;
    const head = `odds-calibration-near-pool ${airline} mainline ${horizon}d`;
    for (const [weight, figure] of arms) {
      const scored = ds.map((d) => ({ ...d, shown: figure(d), projected: figure(d) }));
      const body = (c: CalibrationCell) =>
        `path=number weight=${weight} n=${c.n} shown=${pct(c.shown)} flown=${pct(c.flown)} gap=${pts(c.flown - c.shown)}`;
      for (const band of CALIBRATION_BANDS.map((lo) => bandLabelOf(lo))) {
        const inBand = scored.filter((d) => bandLabelOf(d.shown) === band);
        if (inBand.length) lines.push(`${head} ${band} ${body(cellOf(inBand))}`);
      }
      const all = summaryOf(scored);
      lines.push(`${head} all ${body(all)} brier=${all.brier.toFixed(4)}`);
    }
  }
  return lines;
}

const LAST_SEVEN: ReadonlyArray<readonly [string, (k: number | null) => boolean]> = [
  ["any", () => true],
  ["none", (k) => k === 0],
  ["1-2", (k) => k !== null && k > 0 && k < 3],
  ["3+", (k) => k !== null && k >= 3],
  ["short", (k) => k === null],
];

/**
 * Widebody departures per days ahead, by how many of the number's last seven
 * widebody departures flew Starlink as of the ask: `shown` the odds as priced,
 * `dated` the figure a dated answer serves. `short`: the number had flown
 * fewer than seven. `numbers` is how many flight numbers a line rests on,
 * since one number flies every day.
 */
export function formatWidebodyLines(
  airline: string,
  departures: readonly ScoredDeparture[]
): string[] {
  const lines: string[] = [];
  for (const horizon of CALIBRATION_HORIZONS) {
    for (const [group, holds] of LAST_SEVEN) {
      const ds = departures.filter(
        (d) => d.horizon === horizon && d.lastWidebodies !== undefined && holds(d.lastWidebodies)
      );
      if (ds.length === 0) continue;
      const { n, shown, projected, flown } = cellOf(ds);
      const numbers = new Set(ds.map((d) => d.flightNumber)).size;
      lines.push(
        `odds-calibration-widebody ${airline} ${horizon}d last7=${group} n=${n} numbers=${numbers} shown=${pct(shown)} dated=${pct(projected)} flown=${pct(flown)} gap=${pts(flown - shown)} dated_gap=${pts(flown - projected)}`
      );
    }
  }
  return lines;
}

/** Number-path departures by whether the number had a leg in the log at the
 * ask (legsAtAsk): all of them, then each side. */
const LEGS_AT_ASK: ReadonlyArray<readonly [string, (d: ScoredDeparture) => boolean]> = [
  ["all", () => true],
  ["yes", (d) => d.legsAtAsk],
  ["no", (d) => !d.legsAtAsk],
];
/** The groups that get a line per departure day: "yes" holds about 2% of the
 * path, a handful a day, and its own line over all days says what it can. */
const OWN_DAY_GROUPS = new Set(["all", "no"]);

/**
 * United mainline departures the number's own history priced, per days
 * ahead: the dated figure served (`projected`, its pool at numberPoolWeight)
 * against the candidate as a dated answer would serve it (asLegDated), each
 * banded and scored on its own figure, all together and split by whether the
 * number had a leg in the log at the ask. A departure with no candidate keeps
 * the served figure in the candidate arm (`priced` counts those that have
 * one). Then one line per departure day with both scores and their
 * difference (`gain`, candidate minus served: below zero, the candidate
 * scored better), so a run's gain reads against its spread across days:
 *   odds-calibration-own UA mainline 3d 0-20% path=number legs_at_ask=all arm=candidate n=4000 shown=7.0% flown=6.0% gap=-1.0pt
 *   odds-calibration-own UA mainline 3d all path=number legs_at_ask=all arm=served weight=0.15 n=5000 shown=12.0% flown=9.0% gap=-3.0pt brier=0.0850
 *   odds-calibration-own-day UA mainline 3d day=2026-12-10 path=number legs_at_ask=all n=400 priced=398 flown=8.0% served=13.0% candidate=9.5% served_brier=0.0912 candidate_brier=0.0821 gain=-0.0091
 */
export function formatOwnLines(airline: string, departures: readonly ScoredDeparture[]): string[] {
  const lines: string[] = [];
  const onPath = departures.filter((d) => d.subfleet === "mainline" && d.path === "number");
  const candidate = (d: ScoredDeparture) => d.asLegDated ?? d.projected;
  const arms: Array<[string, (d: ScoredDeparture) => number]> = [
    ["served", (d) => d.projected],
    ["candidate", candidate],
  ];
  const brier = (ds: readonly ScoredDeparture[], figure: (d: ScoredDeparture) => number) =>
    mean(ds.map((d) => (figure(d) - d.flown) ** 2));
  for (const horizon of CALIBRATION_HORIZONS) {
    const atHorizon = onPath.filter((d) => d.horizon === horizon);
    if (atHorizon.length === 0) continue;
    const weight = numberPoolWeight(daysToProject(horizon)).toFixed(2);
    const head = `odds-calibration-own ${airline} mainline ${horizon}d`;
    for (const [group, keep] of LEGS_AT_ASK) {
      const ds = atHorizon.filter(keep);
      if (ds.length === 0) continue;
      const priced = ds.filter((d) => d.asLegDated !== null).length;
      for (const [arm, figure] of arms) {
        const scored = ds.map((d) => ({ ...d, shown: figure(d), projected: figure(d) }));
        const body = (c: CalibrationCell) =>
          `n=${c.n} shown=${pct(c.shown)} flown=${pct(c.flown)} gap=${pts(c.flown - c.shown)}`;
        const tag = `path=number legs_at_ask=${group} arm=${arm}`;
        for (const band of CALIBRATION_BANDS.map((lo) => bandLabelOf(lo))) {
          const inBand = scored.filter((d) => bandLabelOf(d.shown) === band);
          if (inBand.length) lines.push(`${head} ${band} ${tag} ${body(cellOf(inBand))}`);
        }
        const all = summaryOf(scored);
        const count = arm === "candidate" ? ` priced=${priced}` : "";
        lines.push(
          `${head} all ${tag} weight=${weight} ${body(all)} brier=${all.brier.toFixed(4)}${count}`
        );
      }
    }
    const dayHead = `odds-calibration-own-day ${airline} mainline ${horizon}d`;
    const days = [...new Set(atHorizon.map((d) => d.day))].sort((a, b) => a - b);
    for (const [group, keep] of LEGS_AT_ASK) {
      if (!OWN_DAY_GROUPS.has(group)) continue;
      for (const day of days) {
        const ds = atHorizon.filter((d) => d.day === day && keep(d));
        if (ds.length === 0) continue;
        const served = brier(ds, (d) => d.projected);
        const cand = brier(ds, candidate);
        const gain = cand - served;
        lines.push(
          `${dayHead} day=${isoDay(day)} path=number legs_at_ask=${group} n=${ds.length} priced=${ds.filter((d) => d.asLegDated !== null).length} flown=${pct(mean(ds.map((d) => d.flown)))} served=${pct(mean(ds.map((d) => d.projected)))} candidate=${pct(mean(ds.map(candidate)))} served_brier=${served.toFixed(4)} candidate_brier=${cand.toFixed(4)} gain=${gain >= 0 ? "+" : ""}${gain.toFixed(4)}`
        );
      }
    }
  }
  return lines;
}

/**
 * The pool a dated figure leans on, as poolAhead in starlink-predictor.ts
 * builds it for projectedOdds, but with its weight on the flight's day set to
 * `ahead` rather than swapPoolWeight's: at swapPoolWeight(daysToProject(h))
 * the figure is projectedOdds' own (a test holds the two together).
 */
function poolAheadAt(
  pools: SwapPools,
  families: ReadonlyMap<string, number>,
  chance: ReadonlyMap<string, number>,
  ahead: number
): PoolAhead | undefined {
  let mix = 0;
  let share = 0;
  let gain = 0;
  for (const [family, w] of families) {
    const pool = pools.poolOf(family);
    if (pool === undefined || w <= 0) continue;
    let offN = 0;
    let offQ = 0;
    for (const [f, n] of pools.offBy(family) ?? []) {
      offN += n;
      offQ += n * (chance.get(f) ?? 0);
    }
    mix += w;
    share += w * pool;
    gain += w * (1 - pool) * (offN > 0 ? offQ / offN : 0);
  }
  return mix > 0
    ? { weight: SWAP_POOL_WEIGHT, share: share / mix, gain: gain / mix, ahead }
    : undefined;
}

/** The dated figure (projectedOdds) with the swap pool weighted `ahead` on the flight's day. */
export function pooledAt(
  odds: {
    pred: Pick<ReplayedOdds["pred"], "probability" | "method">;
    families: ReadonlyMap<string, number>;
    pools: SwapPools | null;
  },
  share: ReadonlyMap<string, number>,
  chance: ReadonlyMap<string, number>,
  ahead: number
): number {
  const pooled = odds.pools && odds.pred.method === "flight_history_smoothed";
  return projectOdds(
    odds.pred.probability,
    odds.families,
    share,
    chance,
    pooled && odds.pools ? poolAheadAt(odds.pools, odds.families, chance, ahead) : undefined
  );
}

/**
 * The candidate (ReplayedOdds.asLeg) as a dated answer `days` ahead would
 * serve it: the installs by then on its own draws' families, and its swap
 * pool at numberPoolWeight, the weight served on the number's own figure.
 * The weight is passed here, not left to projectedOdds, which picks
 * numberPoolWeight only for a figure the number model built: the candidate
 * is priced as a leg's, so it would lean on swapPoolWeight's 0.4 instead.
 * Null where there is no candidate.
 */
export function asLegOnDate(
  odds: Pick<ReplayedOdds, "asLeg" | "pools">,
  share: ReadonlyMap<string, number>,
  chance: ReadonlyMap<string, number>,
  days: number
): number | null {
  if (!odds.asLeg) return null;
  return pooledAt(
    {
      // pricedLeg prices a leg by its history, and pools it as withSwapPool does.
      pred: { probability: odds.asLeg.probability, method: "flight_history_smoothed" },
      families: odds.asLeg.families,
      pools: odds.pools,
    },
    share,
    chance,
    numberPoolWeight(days)
  );
}

const pairOf = (l: Pick<KeptFlightLeg, "departure_airport" | "arrival_airport">) =>
  `${l.departure_airport}-${l.arrival_airport}`;

/**
 * Whether a pair the number departed on in the log as it stood at `asOf` (the
 * rows oddsReplay reads then: first seen by the ask, of the dates its
 * retention kept, departed in the leg window before it) rests only on rows the
 * log saw again after the ask. Every content change to a row moves its
 * last_seen past the change (logFlightAssignments), so a pair with a row last
 * seen by the ask held then as it reads now; one without may have been made by
 * a later revision. An upper bound: most rows seen again changed nothing.
 */
export function revisableAt(rows: readonly KeptFlightLeg[], asOf: number): boolean {
  const from = isoDateDaysAgo(ASSIGNMENT_LOG_RETENTION_DAYS, asOf);
  const since = asOf - LEG_WEIGHTING.windowDays * DAY_SEC;
  const firm = new Map<string, boolean>();
  for (const l of rows) {
    if (l.first_seen > asOf || l.dep_date < from) continue;
    if (l.departure_time > asOf || l.departure_time < since) continue;
    const pair = pairOf(l);
    firm.set(pair, (firm.get(pair) ?? false) || l.last_seen <= asOf);
  }
  return [...firm.values()].some((held) => !held);
}

/** Rows of each kind the one-day lines name, most sightings first. */
const ONE_DAY_LINE_ROWS = 40;

/**
 * What the gate made of every pair logged on one day, and the pairs behind it:
 * those confirmed by the route cache, and those left "seen once" with the most
 * sightings. Routes the gate cuts wrongly show here without the production
 * database (14 Dec: four daily routes still read "seen once"). The guard
 * test's fixtures print:
 *   odds-calibration-one-day UA pairs=30 placement=4 cache=5 unconfirmed=21 sightings_unconfirmed=314
 *   odds-calibration-one-day UA cache: UA1106 IAH-PVR n=27 placed=0 len=0; …; UA4065 IAH-DFW n=5 placed=0 len=12
 *   odds-calibration-one-day UA unconfirmed: UA2301 RNO-SFO n=41 here=0/0 elsewhere=0/0 placed=0 recent=0 len=0 class=0 airport=0; …
 * and, last, those of them that lost sightings to a route the number has since
 * left (oldRouteTest), most first; legs logged on more days count only in the
 * tally's old_route:
 *   odds-calibration-one-day UA old_route: UA3591 EWR-JAX old=25 n=1 by=placement; …
 */
export function formatOneDayLines(airline: string, pairs: readonly OneDayPair[]): string[] {
  const sum = (rows: readonly OneDayPair[]) => rows.reduce((n, p) => n + p.sightings, 0);
  const by = (k: OneDayPair["by"]) => pairs.filter((p) => p.by === k);
  const top = (rows: readonly OneDayPair[]) =>
    rows
      .filter((p) => p.sightings > 0)
      .sort(
        (a, b) =>
          b.sightings - a.sightings ||
          a.flight_number.localeCompare(b.flight_number) ||
          a.pair.localeCompare(b.pair)
      )
      .slice(0, ONE_DAY_LINE_ROWS);
  const unconfirmed = by(null);
  const head = `odds-calibration-one-day ${airline}`;
  return [
    `${head} pairs=${pairs.length} placement=${by("placement").length} cache=${by("cache").length} unconfirmed=${unconfirmed.length} sightings_unconfirmed=${sum(unconfirmed)}`,
    `${head} cache: ${
      top(by("cache"))
        .map(
          (p) =>
            `${p.flight_number} ${p.pair} n=${p.sightings} placed=${p.placed} len=${p.wrong_length}`
        )
        .join("; ") || "none"
    }`,
    `${head} unconfirmed: ${
      top(unconfirmed)
        .map(
          (p) =>
            `${p.flight_number} ${p.pair} n=${p.sightings} here=${p.seen_here}/${p.landed_here} elsewhere=${p.seen_elsewhere}/${p.landed_elsewhere} placed=${p.placed} recent=${p.recent} len=${p.wrong_length} class=${p.wrong_class} airport=${p.wrong_airport}`
        )
        .join("; ") || "none"
    }`,
    `${head} old_route: ${
      pairs
        .filter((p) => p.old_route > 0)
        .sort(
          (a, b) =>
            b.old_route - a.old_route ||
            a.flight_number.localeCompare(b.flight_number) ||
            a.pair.localeCompare(b.pair)
        )
        .slice(0, ONE_DAY_LINE_ROWS)
        .map((p) => `${p.flight_number} ${p.pair} old=${p.old_route} n=${p.sightings} by=${p.by}`)
        .join("; ") || "none"
    }`,
  ];
}

export function formatLabelLine(airline: string, l: LabelCheck): string {
  const day = new Date(l.asOf * 1000).toISOString().slice(0, 10);
  return `odds-calibration-labels ${airline} asof=${day} checked=${l.checked} log_on_unlisted=${l.logOnUnlisted} log_off_listed=${l.logOffListed}`;
}

/**
 * The number model labels a tail by its newest check before the cutoff and the
 * listing only where it has none; the replay's flown label is the listing.
 * Counts the roster tails where the two disagree at `asOf`.
 */
export function labelCheck(
  observations: ReadonlyArray<{ tail_number: string; has_starlink: number; checked_at: number }>,
  tails: Iterable<string>,
  equippedBy: (tail: string, at: number) => boolean,
  asOf: number
): LabelCheck {
  const newest = new Map<string, { at: number; on: number }>();
  for (const o of observations) {
    if (!o.tail_number || o.checked_at >= asOf) continue;
    const cur = newest.get(o.tail_number);
    if (!cur || o.checked_at >= cur.at)
      newest.set(o.tail_number, { at: o.checked_at, on: o.has_starlink });
  }
  let checked = 0;
  let logOnUnlisted = 0;
  let logOffListed = 0;
  for (const tail of tails) {
    const seen = newest.get(tail);
    if (!seen) continue;
    checked++;
    const listed = equippedBy(tail, asOf);
    if (seen.on && !listed) logOnUnlisted++;
    if (!seen.on && listed) logOffListed++;
  }
  return { asOf, checked, logOnUnlisted, logOffListed };
}

/** Ferry and repositioning numbers (five digits) are no traveller's flight. */
const isRevenueNumber = (fn: string) => /^UA\d{1,4}$/.test(fn);

/** Runs `steps` to its end, with a pause after each, and returns what it returns. */
async function inSteps<T>(steps: Generator<void, T>, pause: () => Promise<void>): Promise<T> {
  let step = steps.next();
  while (!step.done) {
    await pause();
    step = steps.next();
  }
  return step.value;
}

export async function replayOdds(
  db: Database,
  airline = "UA",
  now = unixNow(),
  opts: { testDays?: number; yieldMs?: number } = {}
): Promise<CalibrationRun> {
  if (airline !== "UA") return { departures: [], rows: [], types: [] };
  const testDays = opts.testDays ?? CALIBRATION_TEST_DAYS;
  const reader = createReaderFactory(db)(airline);
  const cfg = AIRLINES[airline];

  const listed = listingTimes(db, airline);
  const roster = programmeRoster(db, airline).map((t) => ({
    tail: t.tail_number,
    family: t.family,
    // Equipped with no listing date: nothing to place it by, so equipped throughout.
    equippedAt: t.equipped ? (listed.get(t.tail_number) ?? 0) : null,
  }));
  const equippedSince = new Map(roster.map((t) => [t.tail, t.equippedAt]));
  const familyOf = new Map(roster.map((t) => [t.tail, t.family]));
  const equippedBy = (tail: string, at: number) => {
    const since = equippedSince.get(tail);
    return since !== undefined && since !== null && since <= at;
  };

  const isWidebody = (tail: string) => bodyClassOf(familyOf.get(tail) ?? "") === "widebody";
  const today = Math.floor(now / DAY_SEC) * DAY_SEC;
  const testFrom = today - testDays * DAY_SEC;
  const tests = reader
    .getAdsbFlightDraws(testFrom)
    .filter(
      (d) =>
        d.first_seen < today && isRevenueNumber(d.flight_number) && equippedSince.has(d.tail_number)
    );
  const byDay = new Map<number, typeof tests>();
  for (const d of tests) {
    const day = Math.floor(d.first_seen / DAY_SEC) * DAY_SEC;
    const list = byDay.get(day);
    if (list) list.push(d);
    else byDay.set(day, [d]);
  }

  const cutoffs = new Map<number, Array<{ day: number; horizon: number }>>();
  for (const day of byDay.keys()) {
    for (const horizon of CALIBRATION_HORIZONS) {
      const at = day - horizon * DAY_SEC;
      const list = cutoffs.get(at);
      if (list) list.push({ day, horizon });
      else cutoffs.set(at, [{ day, horizon }]);
    }
  }
  const asOfs = [...cutoffs.keys()].sort((a, b) => a - b);

  // It runs inside the server: every block of work below ends in a pause, so
  // requests get through between them.
  const pause = () => sleep(opts.yieldMs ?? 0);
  await pause();
  const replay = await inSteps(oddsReplaySteps(reader, now, asOfs[0] ?? now), pause);
  await pause();
  // The rows oddsReplay rebuilds each ask's log from, by number, to tell a
  // pair the ask held from one a later revision may have made.
  const keptBy = new Map<string, KeptFlightLeg[]>();
  if (asOfs.length) {
    for (const l of replay.kept) {
      const list = keptBy.get(l.flight_number);
      if (list) list.push(l);
      else keptBy.set(l.flight_number, [l]);
    }
    await pause();
  }

  const departures: Scored[] = [];
  const labels = [...new Set([asOfs[0], asOfs.at(-1)])]
    .filter((at): at is number => at !== undefined)
    .map((at) => labelCheck(replay.checks, equippedSince.keys(), equippedBy, at));
  const scored = (d: (typeof tests)[number]) => {
    const subfleet = inferSubfleet(cfg, d.flight_number);
    return subfleet === "mainline" || subfleet === "express" ? subfleet : null;
  };
  const coverage = new Map<number, Coverage>(
    CALIBRATION_HORIZONS.map((horizon) => [horizon, { horizon, departures: 0, replayed: 0 }])
  );
  const widebodyDraws = new Map<string, Array<{ at: number; starlink: boolean }>>();
  const lastWidebodies = (fn: string, asOf: number): number | null => {
    let flownBy = widebodyDraws.get(fn);
    if (!flownBy) {
      flownBy = reader
        .getAdsbFlightDrawsFor(fn, 0)
        .filter((d) => isWidebody(d.tail_number))
        .map((d) => ({ at: d.first_seen, starlink: equippedBy(d.tail_number, d.first_seen) }));
      widebodyDraws.set(fn, flownBy);
    }
    const last = flownBy.filter((d) => d.at < asOf).slice(-LAST_WIDEBODIES);
    return last.length < LAST_WIDEBODIES ? null : last.filter((d) => d.starlink).length;
  };
  const legsAtRun = new Map<string, boolean>();
  const rebuiltOn = new Map<number, Set<number>>(SHARED_HORIZONS.map((h) => [h, new Set()]));
  for (const [asOf, targets] of [...cutoffs].sort((a, b) => a[0] - b[0])) {
    const rebuilt = replay.rebuilds(asOf);
    for (const { day, horizon } of targets) {
      const n = (byDay.get(day) ?? []).filter((d) => scored(d) !== null).length;
      const c = coverage.get(horizon);
      if (!c) continue;
      c.departures += n;
      if (rebuilt) c.replayed += n;
      if (rebuilt) rebuiltOn.get(horizon)?.add(day);
    }
    // An ask whose week the kept log no longer holds whole can't be priced as
    // it was: left out, and counted in the coverage lines.
    if (!rebuilt) continue;
    const price = replay.at(asOf, (tail) => equippedBy(tail, asOf));
    await pause();
    const share = new Map<string, number>();
    const counts = new Map<string, { on: number; n: number }>();
    for (const t of roster) {
      const c = counts.get(t.family) ?? { on: 0, n: 0 };
      c.n += 1;
      if (t.equippedAt !== null && t.equippedAt <= asOf) c.on += 1;
      counts.set(t.family, c);
    }
    for (const [family, c] of counts) share.set(family, c.on / c.n);
    const priced = new Map<string, ReturnType<typeof price>>();
    const legsAtAsk = new Map<string, boolean>();
    const revisedBy = new Map<string, boolean>();
    for (const { day, horizon } of targets) {
      const days = daysToProject(horizon);
      const chance = installChance(roster, asOf, days);
      for (const d of byDay.get(day) ?? []) {
        const subfleet = scored(d);
        if (subfleet === null) continue;
        let odds = priced.get(d.flight_number);
        if (!odds) {
          odds = price(d.flight_number);
          priced.set(d.flight_number, odds);
          if (priced.size % PRICED_PER_PAUSE === 0) await pause();
        }
        const shown = odds.pred.probability;
        let pricedType = "none";
        let top = 0;
        for (const [family, w] of odds.families) {
          if (w > top) {
            top = w;
            pricedType = family;
          }
        }
        const flownFamily = familyOf.get(d.tail_number);
        const projects = projectsOnDate(reader.scope, d.flight_number);
        // The log as of this ask, the same the price read: no row first seen
        // after it, so nothing that flew after the ask sorts the departure.
        let atAsk = legsAtAsk.get(d.flight_number);
        if (atAsk === undefined) {
          atAsk = replay.loggedPairs(d.flight_number, asOf) > 0;
          legsAtAsk.set(d.flight_number, atAsk);
        }
        let atRun = legsAtRun.get(d.flight_number);
        if (atRun === undefined) {
          atRun = replay.loggedPairs(d.flight_number, now) > 0;
          legsAtRun.set(d.flight_number, atRun);
        }
        let revised = false;
        if (odds.path === "leg" || odds.path === "pooled_legs") {
          const known = revisedBy.get(d.flight_number);
          revised = known ?? revisableAt(keptBy.get(d.flight_number) ?? [], asOf);
          if (known === undefined) revisedBy.set(d.flight_number, revised);
        }
        const projected = projects
          ? projectedOdds(odds.pred, odds.families, share, chance, odds.pools, days)
          : shown;
        departures.push({
          flightNumber: d.flight_number,
          tail: d.tail_number,
          subfleet,
          family: familyOf.get(d.tail_number) ?? "unknown",
          horizon,
          shown,
          projected,
          flown: equippedBy(d.tail_number, d.first_seen) ? 1 : 0,
          path: odds.path,
          pricedType,
          onType: flownFamily !== undefined && (odds.families.get(flownFamily) ?? 0) > 0,
          draws: odds.pred.n_observations,
          raw: odds.raw,
          // The pool's weight for a flight today: SWAP_POOL_WEIGHT.
          fixed: projects
            ? projectedOdds(odds.pred, odds.families, share, chance, odds.pools, 0)
            : shown,
          asLeg: odds.asLeg?.probability ?? null,
          asLegRaw: odds.asLeg?.raw ?? null,
          asLegDated: projects
            ? asLegOnDate(odds, share, chance, days)
            : (odds.asLeg?.probability ?? null),
          legsAtAsk: atAsk,
          legsAtRun: atRun,
          day,
          topType: flownFamily !== undefined && flownFamily === pricedType,
          poolArms: SHARED_POOL_WEIGHTS.map((w) =>
            projects ? pooledAt(odds, share, chance, w) : projected
          ),
          nearPoolArms:
            odds.path === "number"
              ? NEAR_POOL_WEIGHTS.map((w) =>
                  projects ? pooledAt(odds, share, chance, w) : projected
                )
              : NO_NEAR_ARMS,
          revisable: revised,
          ...(isWidebody(d.tail_number) && {
            lastWidebodies: lastWidebodies(d.flight_number, asOf),
          }),
        });
      }
    }
    await pause();
  }
  const sharedDays = [...byDay.keys()]
    .filter((day) => SHARED_HORIZONS.every((h) => rebuiltOn.get(h)?.has(day)))
    .sort((a, b) => a - b);
  const rows = tabulate(departures);
  await pause();
  const types = tabulateTypes(departures);
  await pause();
  return {
    departures,
    labels,
    coverage: [...coverage.values()],
    keptFrom: replay.keptFrom,
    sharedDays,
    rows,
    types,
  };
}

export async function runOddsCalibration(
  db: Database,
  airline = "UA",
  now = unixNow()
): Promise<CalibrationRun> {
  const run = await replayOdds(db, airline, now);
  const tag = normalizeAirlineTag(airline);
  for (const row of run.rows) {
    if (row.all.n === 0) continue;
    for (const line of formatCalibrationLines(airline, row)) info(line);
    const tags = { airline: tag, subfleet: row.subfleet, horizon: `${row.horizon}d` };
    metrics.gauge(GAUGES.ODDS_CALIBRATION_DEPARTURES, row.all.n, tags);
    metrics.gauge(GAUGES.ODDS_CALIBRATION_GAP_POINTS, (row.all.flown - row.all.shown) * 100, {
      ...tags,
      arm: "shown",
    });
    metrics.gauge(GAUGES.ODDS_CALIBRATION_GAP_POINTS, (row.all.flown - row.all.projected) * 100, {
      ...tags,
      arm: "projected",
    });
  }
  const { departures } = run;
  // Each of these reads every departure scored: a pause before each, as in
  // replayOdds.
  const blocks: Array<() => string[]> = [
    () => run.types.map((row) => formatTypeLine(airline, row)),
    () => tabulateSplits(departures).rows.flatMap((row) => formatSplitLines(airline, row)),
    () => formatRawLines(airline, departures),
    () => formatAheadLines(airline, departures),
    () => formatArmLines(airline, departures),
    () => formatLeakLines(airline, departures),
    () => formatCoverageLines(airline, run),
    () => formatSharedLines(airline, departures, run.sharedDays ?? []),
    () => formatNearPoolLines(airline, departures),
    () => formatOwnLines(airline, departures),
    () => formatWidebodyLines(airline, departures),
  ];
  for (const lines of blocks) {
    await sleep(0);
    for (const line of lines()) info(line);
  }
  for (const l of run.labels ?? []) info(formatLabelLine(airline, l));
  try {
    const oneDay: OneDayPair[] = [];
    const steps = sightingTallySteps(createReaderFactory(db)(airline), now, oneDay);
    const sightings = await inSteps(steps, () => sleep(0));
    info(`odds calibration ${airline}: leg sightings ${JSON.stringify(sightings)}`);
    for (const line of formatOneDayLines(airline, oneDay)) info(line);
    for (const [outcome, value] of Object.entries(sightings)) {
      metrics.gauge(GAUGES.ADSB_DRAWS_LEG_MATCH, value, {
        airline: tag,
        outcome: normalizeSightingOutcome(outcome),
      });
    }
  } catch (err) {
    logError("odds calibration: leg sightings tally failed", err);
  }
  return run;
}

export function startOddsCalibrationJob(db: Database, stamps: JobStampStore): JobHandle {
  return startJob({
    name: "odds_calibration",
    stamps,
    intervalMs: 24 * 3600 * 1000,
    initialDelayMs: 30 * 60 * 1000,
    run: () => runOddsCalibration(db),
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const dbPath = args.find((a) => a.startsWith("--db="))?.slice(5) ?? "./plane-data.sqlite";
  const nowArg = args.find((a) => a.startsWith("--now="))?.slice(6);
  const daysArg = args.find((a) => a.startsWith("--test-days="))?.slice(12);
  const db = new Database(dbPath, { readonly: true });
  const now = nowArg ? Date.parse(`${nowArg}T00:00:00Z`) / 1000 : unixNow();
  const run = await replayOdds(db, "UA", now, {
    testDays: daysArg ? Number.parseInt(daysArg, 10) : undefined,
  });
  console.log("| Subfleet | Days ahead | Band | Departures | Shown | Flown | Gap | Projected |");
  console.log("|---|---|---|---|---|---|---|---|");
  for (const row of run.rows) {
    for (const { band, cell: c } of [...row.bands, { band: "all", cell: row.all }]) {
      console.log(
        `| ${row.subfleet} | ${row.horizon} | ${band} | ${c.n} | ${pct(c.shown)} | ${pct(c.flown)} | ${pts(c.flown - c.shown)} | ${pct(c.projected)} |`
      );
    }
  }
  console.log(
    "\n| Type flown | Days ahead | Departures | Shown | Projected | Flown | Gap shown | Gap projected | Brier shown | Brier projected |"
  );
  console.log("|---|---|---|---|---|---|---|---|---|---|");
  for (const { family, horizon, all: a } of run.types) {
    console.log(
      `| ${family} | ${horizon} | ${a.n} | ${pct(a.shown)} | ${pct(a.projected)} | ${pct(a.flown)} | ${pts(a.flown - a.shown)} | ${pts(a.flown - a.projected)} | ${a.brier.toFixed(4)} | ${a.projectedBrier.toFixed(4)} |`
    );
  }
  console.log("");
  for (const line of formatAheadLines("UA", run.departures)) console.log(line);
  for (const line of formatArmLines("UA", run.departures)) console.log(line);
  for (const line of formatLeakLines("UA", run.departures)) console.log(line);
  for (const line of formatCoverageLines("UA", run)) console.log(line);
  for (const line of formatSharedLines("UA", run.departures, run.sharedDays ?? []))
    console.log(line);
  for (const line of formatNearPoolLines("UA", run.departures)) console.log(line);
  for (const line of formatOwnLines("UA", run.departures)) console.log(line);
  db.close();
}
