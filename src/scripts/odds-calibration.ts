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
 * listing dates the rollout outlook reads. The answer never looks at the date
 * asked for, so any miss that grows with days ahead is the installs between
 * the ask and the flight; the `projected` arm adds each type's last 30 days
 * of installs, carried forward to the departure, to see what that would mend.
 *
 * One log line per subfleet, days ahead and odds band, and one per subfleet
 * and days ahead, e.g.
 *   odds-calibration UA mainline 14d 40-60% n=312 shown=48.2% flown=55.1% gap=+6.9pt projected=54.0%
 *   odds-calibration UA mainline 14d all n=2210 shown=31.0% flown=34.9% gap=+3.9pt brier=0.1712 projected_gap=+0.4pt projected_brier=0.1690
 * Nothing here reaches a page.
 */

import { Database } from "bun:sqlite";
import { inferSubfleet } from "../airlines/flight-number";
import { AIRLINES } from "../airlines/registry";
import { listingTimes } from "../database/outlook";
import { createReaderFactory } from "../database/reader";
import { programmeRoster } from "../database/roster";
import { DAY_SEC, unixNow } from "../database/sql/windows";
import { GAUGES, metrics, normalizeAirlineTag } from "../observability/metrics";
import { type JobHandle, type JobStampStore, startJob } from "../utils/job-runner";
import { info } from "../utils/logger";
import { sleep } from "../utils/sleep";
import { oddsReplay } from "./starlink-predictor";

/** Days before the departure's day that the odds are priced. */
export const CALIBRATION_HORIZONS = [3, 7, 14, 21] as const;
/** Departure days scored, ending yesterday (UTC). */
export const CALIBRATION_TEST_DAYS = 14;
/** Bands of the shown odds, as the share of flights that flew Starlink is read per band. */
export const CALIBRATION_BANDS = [0, 0.2, 0.4, 0.6, 0.8] as const;
/** Flights priced between pauses: the first cutoff also matches every number's leg. */
const PRICED_PER_PAUSE = 250;
/** Installs this many days back set each type's pace, as the outlook's projection. */
const PACE_WINDOW_DAYS = 30;

type Subfleet = "mainline" | "express";

export interface ScoredDeparture {
  flightNumber: string;
  subfleet: Subfleet;
  horizon: number;
  shown: number;
  projected: number;
  flown: 0 | 1;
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
  /** Per subfleet and days ahead: every band, and all departures together. */
  rows: Array<{
    subfleet: Subfleet | "all";
    horizon: number;
    bands: Array<{ band: string; cell: CalibrationCell }>;
    all: CalibrationSummary;
  }>;
}

export const bandLabelOf = (p: number): string => {
  let i = CALIBRATION_BANDS.length - 1;
  while (i > 0 && p < CALIBRATION_BANDS[i]) i--;
  const lo = Math.round(CALIBRATION_BANDS[i] * 100);
  const hi = i + 1 < CALIBRATION_BANDS.length ? Math.round(CALIBRATION_BANDS[i + 1] * 100) : 100;
  return `${lo}-${hi}%`;
};

/**
 * Chance that a tail of each family without Starlink at `asOf` has it
 * `days` later, at the family's pace over the PACE_WINDOW_DAYS before `asOf`,
 * capped at every such tail.
 */
export function installChance(
  families: ReadonlyArray<{ family: string; equippedAt: number | null }>,
  asOf: number,
  days: number
): Map<string, number> {
  const tally = new Map<string, { total: number; on: number; recent: number }>();
  const paceFrom = asOf - PACE_WINDOW_DAYS * DAY_SEC;
  for (const t of families) {
    const a = tally.get(t.family) ?? { total: 0, on: 0, recent: 0 };
    a.total += 1;
    if (t.equippedAt !== null && t.equippedAt <= asOf) {
      a.on += 1;
      if (t.equippedAt > paceFrom) a.recent += 1;
    }
    tally.set(t.family, a);
  }
  const out = new Map<string, number>();
  for (const [family, a] of tally) {
    const without = a.total - a.on;
    out.set(family, without > 0 ? Math.min(1, (a.recent * days) / PACE_WINDOW_DAYS / without) : 0);
  }
  return out;
}

/**
 * The odds with the installs expected before departure added: each draw on a
 * plane without Starlink may have it by then, at its family's chance. With
 * one family this is exact for the smoothed rate, p + (1 − p)·q; with several
 * q is their mean over the draws without Starlink.
 */
export function projectOdds(
  shown: number,
  families: ReadonlyMap<string, number>,
  share: ReadonlyMap<string, number>,
  chance: ReadonlyMap<string, number>
): number {
  let weight = 0;
  let q = 0;
  for (const [family, w] of families) {
    const off = w * (1 - (share.get(family) ?? 0));
    weight += off;
    q += off * (chance.get(family) ?? 0);
  }
  return weight > 0 ? shown + (1 - shown) * (q / weight) : shown;
}

const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);

function cellOf(ds: readonly ScoredDeparture[]): CalibrationCell {
  return {
    n: ds.length,
    shown: mean(ds.map((d) => d.shown)),
    flown: mean(ds.map((d) => d.flown)),
    projected: mean(ds.map((d) => d.projected)),
  };
}

function summaryOf(ds: readonly ScoredDeparture[]): CalibrationSummary {
  return {
    ...cellOf(ds),
    brier: mean(ds.map((d) => (d.shown - d.flown) ** 2)),
    projectedBrier: mean(ds.map((d) => (d.projected - d.flown) ** 2)),
  };
}

export function tabulate(departures: ScoredDeparture[]): CalibrationRun["rows"] {
  const rows: CalibrationRun["rows"] = [];
  for (const subfleet of ["mainline", "express", "all"] as const) {
    for (const horizon of CALIBRATION_HORIZONS) {
      const ds = departures.filter(
        (d) => d.horizon === horizon && (subfleet === "all" || d.subfleet === subfleet)
      );
      const byBand = new Map<string, ScoredDeparture[]>();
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

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const pts = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}pt`;

export function formatCalibrationLines(
  airline: string,
  row: CalibrationRun["rows"][number]
): string[] {
  const head = `odds-calibration ${airline} ${row.subfleet} ${row.horizon}d`;
  const a = row.all;
  return [
    ...row.bands.map(
      ({ band, cell: c }) =>
        `${head} ${band} n=${c.n} shown=${pct(c.shown)} flown=${pct(c.flown)} gap=${pts(c.flown - c.shown)} projected=${pct(c.projected)}`
    ),
    `${head} all n=${a.n} shown=${pct(a.shown)} flown=${pct(a.flown)} gap=${pts(a.flown - a.shown)} brier=${a.brier.toFixed(4)} projected_gap=${pts(a.flown - a.projected)} projected_brier=${a.projectedBrier.toFixed(4)}`,
  ];
}

/** Ferry and repositioning numbers (five digits) are no traveller's flight. */
const isRevenueNumber = (fn: string) => /^UA\d{1,4}$/.test(fn);

export async function replayOdds(
  db: Database,
  airline = "UA",
  now = unixNow(),
  opts: { testDays?: number; yieldMs?: number } = {}
): Promise<CalibrationRun> {
  if (airline !== "UA") return { departures: [], rows: [] };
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

  const departures: ScoredDeparture[] = [];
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
      const chance = installChance(roster, asOf, horizon);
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
        departures.push({
          flightNumber: d.flight_number,
          subfleet,
          horizon,
          shown,
          projected: projectOdds(shown, odds.families, share, chance),
          flown: equippedBy(d.tail_number, d.first_seen) ? 1 : 0,
        });
      }
    }
    await pause();
  }
  return { departures, rows: tabulate(departures) };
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
  db.close();
}
