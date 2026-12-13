/**
 * Daily replay of the odds a United flight answer printed days before
 * departure, against the plane that then flew, so whether a "60%" flies
 * Starlink about 60% of the time can be read from production without
 * database access.
 *
 * Each departure the ADS-B sweep saw in the last CALIBRATION_TEST_DAYS is
 * priced as the unscoped answer (predictLegOrFlight) would have priced it at
 * midnight UTC 3, 7, 14 and 21 days before its day, from what was known then
 * and with each tail's Starlink status as it stood then (oddsReplay). Flown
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
 * Nothing here reaches a page.
 */

import { Database } from "bun:sqlite";
import { inferSubfleet } from "../airlines/flight-number";
import { AIRLINES } from "../airlines/registry";
import { listingTimes } from "../database/outlook";
import { createReaderFactory } from "../database/reader";
import { programmeRoster } from "../database/roster";
import { DAY_SEC, unixNow } from "../database/sql/windows";
import {
  GAUGES,
  metrics,
  normalizeAirlineTag,
  normalizeSightingOutcome,
} from "../observability/metrics";
import { daysToProject, installChance } from "../outlook/odds-ahead";
import { type JobHandle, type JobStampStore, startJob } from "../utils/job-runner";
import { info, error as logError } from "../utils/logger";
import { sleep } from "../utils/sleep";
import {
  type ReplayedOdds,
  oddsReplay,
  projectedOdds,
  projectsOnDate,
  sightingTally,
} from "./starlink-predictor";

/** Days before the departure's day that the odds are priced. */
export const CALIBRATION_HORIZONS = [3, 7, 14, 21] as const;
/** Departure days scored, ending yesterday (UTC). */
export const CALIBRATION_TEST_DAYS = 14;
/** Bands of the shown odds, as the share of flights that flew Starlink is read per band. */
export const CALIBRATION_BANDS = [0, 0.2, 0.4, 0.6, 0.8] as const;
/** Flights priced between pauses: the first cutoff also matches every number's leg. */
const PRICED_PER_PAUSE = 250;
/** A priced type gets its own line from this many departures. */
const TYPE_LINE_MIN = 100;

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

export interface CalibrationRun {
  departures: ScoredDeparture[];
  labels?: LabelCheck[];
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
  const families = [...new Set(departures.map((d) => d.family))].sort();
  return families
    .flatMap((family) =>
      CALIBRATION_HORIZONS.map((horizon) => ({
        family,
        horizon,
        all: summaryOf(departures.filter((d) => d.family === family && d.horizon === horizon)),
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

  const replay = oddsReplay(reader, now);
  // It runs inside the server: every block of work below ends in a pause, so
  // requests get through between them.
  const pause = () => sleep(opts.yieldMs ?? 0);
  await pause();
  const cutoffs = new Map<number, Array<{ day: number; horizon: number }>>();
  for (const day of byDay.keys()) {
    for (const horizon of CALIBRATION_HORIZONS) {
      const at = day - horizon * DAY_SEC;
      const list = cutoffs.get(at);
      if (list) list.push({ day, horizon });
      else cutoffs.set(at, [{ day, horizon }]);
    }
  }

  const departures: Scored[] = [];
  const asOfs = [...cutoffs.keys()].sort((a, b) => a - b);
  const observations = asOfs.length ? reader.getVerificationObservations() : [];
  const labels = [...new Set([asOfs[0], asOfs.at(-1)])]
    .filter((at): at is number => at !== undefined)
    .map((at) => labelCheck(observations, equippedSince.keys(), equippedBy, at));
  for (const [asOf, targets] of [...cutoffs].sort((a, b) => a[0] - b[0])) {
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
    for (const { day, horizon } of targets) {
      const days = daysToProject(horizon);
      const chance = installChance(roster, asOf, days);
      for (const d of byDay.get(day) ?? []) {
        const subfleet = inferSubfleet(cfg, d.flight_number);
        if (subfleet !== "mainline" && subfleet !== "express") continue;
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
        departures.push({
          flightNumber: d.flight_number,
          tail: d.tail_number,
          subfleet,
          family: familyOf.get(d.tail_number) ?? "unknown",
          horizon,
          shown,
          projected: projects
            ? projectedOdds(odds.pred, odds.families, share, chance, odds.pools, days)
            : shown,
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
        });
      }
    }
    await pause();
  }
  return { departures, labels, rows: tabulate(departures), types: tabulateTypes(departures) };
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
  for (const row of run.types) info(formatTypeLine(airline, row));
  for (const row of tabulateSplits(run.departures).rows) {
    for (const line of formatSplitLines(airline, row)) info(line);
  }
  for (const line of formatRawLines(airline, run.departures)) info(line);
  for (const line of formatAheadLines(airline, run.departures)) info(line);
  for (const l of run.labels ?? []) info(formatLabelLine(airline, l));
  try {
    const sightings = sightingTally(createReaderFactory(db)(airline), now);
    info(`odds calibration ${airline}: leg sightings ${JSON.stringify(sightings)}`);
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
  db.close();
}
