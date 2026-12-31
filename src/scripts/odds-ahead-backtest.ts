#!/usr/bin/env bun
/**
 * Backtest of odds for a date ahead (src/outlook/odds-ahead.ts) on our own
 * listing history. For every day of the span, each type is asked about 3, 7,
 * 14 and 21 days ahead: today's odds are the type's share that day, the new
 * odds add its installs by the flight's day at its pace then, and what flew is
 * its share on the flight's day. That is a flight drawing its type at random;
 * the flight-by-flight replay is `bun run odds-calibration`, which needs the
 * production database for its ADS-B draws.
 *
 *   bun run odds-ahead-backtest                                   # DB_PATH
 *   bun run odds-ahead-backtest -- --db=plane-data.sqlite
 *   bun run odds-ahead-backtest -- --csv=tails.csv --summary=fleet-summary.json
 *       # the public /data/starlink-tails.csv and /api/fleet-summary
 *   --from=YYYY-MM-DD (first ask, default 2026-03-01)  --to=YYYY-MM-DD (last flight day, default yesterday)
 *
 * Prints markdown.
 */

import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { normalizeAircraftType } from "../airlines/aircraft-families";
import { listingTimes } from "../database/outlook";
import { programmeRoster } from "../database/roster";
import { DAY_SEC, unixNow } from "../database/sql/windows";
import { type DatedListing, type TypeOddsCell, typeOddsBacktest } from "../outlook/odds-ahead";
import { DB_PATH } from "../utils/constants";
import { CALIBRATION_HORIZONS } from "./odds-calibration";

interface History {
  listings: DatedListing[];
  totals: Map<string, number>;
  undated: Map<string, number>;
}

const bump = (m: Map<string, number>, k: string, by = 1) => m.set(k, (m.get(k) ?? 0) + by);

function fromDb(path: string): History {
  const db = new Database(path, { readonly: true });
  const listed = listingTimes(db, "UA");
  const h: History = { listings: [], totals: new Map(), undated: new Map() };
  for (const t of programmeRoster(db, "UA")) {
    bump(h.totals, t.family);
    if (!t.equipped) continue;
    const at = listed.get(t.tail_number);
    if (at == null) bump(h.undated, t.family);
    else h.listings.push({ family: t.family, at });
  }
  db.close();
  return h;
}

function fromCsv(csvPath: string, summaryPath: string): History {
  const lines = readFileSync(csvPath, "utf8").trim().split(/\r?\n/);
  const head = lines[0].split(",");
  const col = (name: string) => head.indexOf(name);
  const h: History = { listings: [], totals: new Map(), undated: new Map() };
  const dated = new Map<string, number>();
  for (const line of lines.slice(1)) {
    const cells = line.split(",").map((c) => c.trim());
    const family = normalizeAircraftType(cells[col("Aircraft")]);
    const at = Date.parse(`${cells[col("DateFound")]?.slice(0, 10)}T00:00:00Z`) / 1000;
    if (!Number.isFinite(at)) continue;
    h.listings.push({ family, at });
    bump(dated, family);
  }
  const summary = JSON.parse(readFileSync(summaryPath, "utf8")) as {
    airlines: Array<{
      code: string;
      families: Array<{ family: string; installed: number; total: number; excluded?: boolean }>;
    }>;
  };
  const ua = summary.airlines.find((a) => a.code === "UA");
  if (!ua) throw new Error("no UA in the fleet summary");
  for (const f of ua.families) {
    if (f.excluded) continue;
    h.totals.set(f.family, f.total);
    const undated = f.installed - (dated.get(f.family) ?? 0);
    if (undated > 0) h.undated.set(f.family, undated);
  }
  return h;
}

const args = new Map(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? "1"] as const;
  })
);
const dayToUnix = (d: string) => Date.parse(`${d}T00:00:00Z`) / 1000;
const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const csv = args.get("csv");
const summary = args.get("summary");
const history = csv && summary ? fromCsv(csv, summary) : fromDb(args.get("db") ?? DB_PATH);
const to = args.has("to")
  ? dayToUnix(args.get("to") as string)
  : Math.floor(unixNow() / DAY_SEC) * DAY_SEC - DAY_SEC;
const from = dayToUnix(args.get("from") ?? "2026-03-01");
const cells = typeOddsBacktest({
  listings: history.listings.filter((l) => l.at <= to),
  totals: history.totals,
  undated: history.undated,
  from,
  to,
  horizons: CALIBRATION_HORIZONS,
});

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const pts = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(2)}`;
const sq = (x: number) => (x * 1e4).toFixed(3);
/** Nearer when both the gap and the squared distance shrink; worse when either grows. */
const verdict = (c: TypeOddsCell) => {
  const gap = Math.abs(c.flown - c.projected) - Math.abs(c.flown - c.shown);
  const err = c.projectedSq - c.shownSq;
  if (gap === 0 && err === 0) return "same";
  if (gap <= 0 && err <= 0) return "nearer";
  return gap > 0 ? "gap wider" : "squared error higher";
};

console.log("# Odds for a date ahead, backtest on the listing history\n");
console.log(
  `Asked every day from ${day(from)}, flights to ${day(to)}. Listings: ${history.listings.length} dated, ${[...history.undated.values()].reduce((a, b) => a + b, 0)} equipped without a date (counted throughout).\n`
);
console.log(
  "| Type | Days ahead | Asks | Installs in span | Today's odds | New odds | Flew | Gap today (pts) | Gap new (pts) | Sq. error today (pts²) | Sq. error new (pts²) | New vs today |"
);
console.log("|---|---|---|---|---|---|---|---|---|---|---|---|");
const moving = cells.filter((c) => c.installs > 0 || c.projected !== c.shown);
for (const c of moving.sort(
  (a, b) =>
    (history.totals.get(b.family) ?? 0) - (history.totals.get(a.family) ?? 0) ||
    a.family.localeCompare(b.family) ||
    a.horizon - b.horizon
)) {
  console.log(
    `| ${c.family} | ${c.horizon} | ${c.n} | ${c.installs} | ${pct(c.shown)} | ${pct(c.projected)} | ${pct(c.flown)} | ${pts(c.flown - c.shown)} | ${pts(c.flown - c.projected)} | ${sq(c.shownSq)} | ${sq(c.projectedSq)} | ${verdict(c)} |`
  );
}
const still = cells.filter((c) => !moving.includes(c)).map((c) => c.family);
if (still.length > 0) {
  console.log(`\nNo install and no projection in the span: ${[...new Set(still)].join(", ")}.`);
}

console.log("\n## All types, weighted by planes\n");
console.log(
  "| Days ahead | Mean miss today (pts) | Mean miss new (pts) | Sq. error today (pts²) | Sq. error new (pts²) |"
);
console.log("|---|---|---|---|---|");
for (const horizon of CALIBRATION_HORIZONS) {
  let w = 0;
  const acc = { gapToday: 0, gapNew: 0, sqToday: 0, sqNew: 0 };
  for (const c of cells.filter((x) => x.horizon === horizon)) {
    const planes = history.totals.get(c.family) ?? 0;
    w += planes;
    acc.gapToday += planes * Math.abs(c.flown - c.shown);
    acc.gapNew += planes * Math.abs(c.flown - c.projected);
    acc.sqToday += planes * c.shownSq;
    acc.sqNew += planes * c.projectedSq;
  }
  console.log(
    `| ${horizon} | ${pts(acc.gapToday / w)} | ${pts(acc.gapNew / w)} | ${sq(acc.sqToday / w)} | ${sq(acc.sqNew / w)} |`
  );
}
