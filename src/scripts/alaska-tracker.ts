/**
 * Daily ingest of Alaska's own Starlink installation tracker
 * (news.alaskaair.com, refreshed monthly): connected and pending counts per
 * aircraft type, as an HTML table. Alaska publishes no per-tail wifi anywhere
 * (alaskaair.com flight status, seat maps and fleet pages carry none), so this
 * is the only automatable first-party signal for its mainline.
 *
 * Writes, unless the chart read is one that must not replace the good chart
 * already stored (chartReplacementProblem), which then stays as it is:
 *  - fleet_progress rows under AS (segments express / mainline_nb /
 *    mainline_wb, and partner for Hawaiian's A321neo/A330, which Alaska's
 *    chart counts too), read by /fleet, the type pages' official counts, the
 *    freshness gauge and the fleet_progress.count gauges;
 *  - the same rows under the chart's own date in fleet_progress_history, once
 *    the chart passes chart-bounds.ts, a re-read of that date replacing them
 *    (/timeline's readings);
 *  - for a type Alaska marks "Update complete", a type-rule listing for every
 *    roster tail of that type in its operator's roster
 *    (settleOfficiallyCompleteType's guard applies), and only from a chart
 *    that passes chart-bounds.ts: a refused chart settles no tail.
 */

import type { Database } from "bun:sqlite";
import { normalizeAircraftType } from "../airlines/aircraft-families";
import { AIRLINES } from "../airlines/registry";
import {
  chartReplacementProblem,
  storedChartReadings,
  validateChartAgainstRoster,
} from "../database/airline-count";
import {
  CHART_MAX_CELL,
  CHART_MAX_STORE_AGE_DAYS,
  type ChartRejectReason,
  ChartRejected,
  chartDateProblem,
  isCalendarDay,
  reportChartRejected,
  utcDay,
} from "../database/chart-bounds";
import {
  equippedCountByFamily,
  initializeDatabase,
  metaJobStamps,
  recordChartReading,
  replaceFleetProgress,
  settleOfficiallyCompleteType,
} from "../database/database";
import {
  type RobotsFetcher,
  fetchRobotsTxt,
  mayAskSite,
  recordAnswer,
  recordRefusal,
} from "../database/reader-hold";
import { recordSourceFailure, recordSyncOutcome } from "../database/source-health";
import { COUNTERS, GAUGES, metrics, normalizeAirlineTag, withSpan } from "../observability";
import { type JobHandle, startJob } from "../utils/job-runner";
import { info, error as logError, warn } from "../utils/logger";
import { SiteRefusedError, readUnlessRefused } from "../utils/site-refusal";
import { ALASKA_READER_USER_AGENT } from "../utils/tracker-agent";
import {
  type ProgressSegment,
  type ProgressTypeRow,
  emitFleetProgressCounts,
} from "./fleet-progress";

const TRACKER_URL = AIRLINES.AS.officialTracker?.url ?? "";
/** How often the tracker is read. Alaska's methodology page words it from this. */
export const ALASKA_TRACKER_INTERVAL_MS = 24 * 3600 * 1000;

interface ChartedType {
  code: string;
  segment: ProgressSegment;
  airline: "AS" | "HA";
}

// Family (normalizeAircraftType must know its label) → the fleet_progress type
// code and the roster whose tails it names. A new type also needs its code in
// SHEET_CODE_TO_FAMILY (aircraft-pages.ts), without which the pages skip its
// stored row, and its names in CHART_NAMES (chart-fact.ts).
// tests/alaska-tracker.test.ts holds the three together.
export const FAMILY_CODE: Readonly<Record<string, ChartedType>> = {
  E175: { code: "E175", segment: "express", airline: "AS" },
  // No row on the charts to Dec 1, 2026; our list has 11 of them.
  "B737-700": { code: "73G", segment: "mainline_nb", airline: "AS" },
  "B737-800": { code: "738", segment: "mainline_nb", airline: "AS" },
  "B737-900": { code: "739", segment: "mainline_nb", airline: "AS" },
  "B737-MAX8": { code: "38M", segment: "mainline_nb", airline: "AS" },
  "B737-MAX9": { code: "39M", segment: "mainline_nb", airline: "AS" },
  B787: { code: "789", segment: "mainline_wb", airline: "AS" },
  A321: { code: "321", segment: "partner", airline: "HA" },
  A330: { code: "332", segment: "partner", airline: "HA" },
};

export interface TrackerRow {
  label: string;
  /** A key of FAMILY_CODE: the parse refuses a chart with any other. */
  family: string;
  connected: number;
  pending: number;
}

export interface ParsedTracker {
  /** The chart's own "last updated" date, YYYY-MM-DD. */
  asOf: string | null;
  rows: TrackerRow[];
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "Sept. 25, 2026" / "September 25, 2026" → "2026-09-25"; null for a date
 * the calendar doesn't have ("Feb. 31"). */
export function parseNewsroomDate(raw: string): string | null {
  const m = raw.match(/([A-Za-z]{3,9})\.?\s+(\d{1,2}),\s*(\d{4})/);
  if (!m) return null;
  const month = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
  if (month < 0) return null;
  const iso = `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  return isCalendarDay(iso) ? iso : null;
}

function cellText(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d{1,6}|x[\da-f]{1,5});/gi, (_, n) => String.fromCodePoint(Number(`0${n}`)))
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&(?:[nm]?dash|hyphen|minus);|[\p{Dash_Punctuation}\u2212]/gu, "-")
    .replace(/\s+/g, " ")
    .trim();
}

/** A count cell: "-" and blank are 0, "Update complete" in the pending column
 * is 0; anything else non-numeric, or longer than a fleet of one type can be,
 * is unparseable (null). */
function countCell(raw: string): number | null {
  if (/^-*$|complete/i.test(raw)) return 0;
  const n = Number(raw.replace(/,/g, ""));
  return Number.isInteger(n) && n >= 0 && n <= CHART_MAX_CELL ? n : null;
}

/** Blank, dashes or 0: the row holds no aircraft in this column. "Update
 * complete" is not among them, since it speaks of some. */
const holdsNone = (raw: string) => /^(?:-*|0)$/.test(raw);

/** Throws when the table is missing, any row fails to parse or counts a type we
 * can't place, two rows count one type, or the chart's date is in the future or
 * over a year old: a half-read or impossible chart must never replace the last
 * good one. Such a row skipped instead would leave every total short, and the
 * pages saying that Alaska's chart leaves out a type it lists. A row without a
 * count (a heading, a note) leaves nothing short: it is passed over, or stays
 * at 0 of 0 where it names a type that no other row counts. A date line that
 * can't be read at all leaves the chart undated, and an undated chart never
 * reaches a headline. */
export function parseAlaskaTracker(html: string, today = utcDay()): ParsedTracker {
  const tables = html.match(/<table[\s\S]*?<\/table>/gi) ?? [];
  const table =
    tables.find((t) => /aria-label="[^"]*starlink tracker/i.test(t)) ??
    tables.find((t) => /connected/i.test(t) && /pending/i.test(t));
  if (!table) throw new Error("tracker table not found");

  const headers = [...table.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map((m) =>
    cellText(m[1]).toLowerCase()
  );
  const typeCol = headers.findIndex((h) => h.includes("type"));
  const connectedCol = headers.findIndex((h) => h.includes("connected"));
  const pendingCol = headers.findIndex((h) => h.includes("pending"));
  if (typeCol < 0 || connectedCol < 0 || pendingCol < 0) {
    throw new Error(`tracker headers changed: ${headers.join(" | ")}`);
  }

  const body = table.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i)?.[1] ?? "";
  const rows: TrackerRow[] = [];
  const uncounted: TrackerRow[] = [];
  const unplaced: TrackerRow[] = [];
  for (const tr of body.match(/<tr[\s\S]*?<\/tr>/gi) ?? []) {
    const cells = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => cellText(m[1]));
    if (cells.length === 0) continue;
    const label = cells[typeCol] ?? "";
    // A sum of rows: "Total (all types)", "Fleet total", and not "737-10 (5 total)".
    if (/^(?:sub)?total|^\D*total\D*$/i.test(label)) continue;
    const [connectedCell, pendingCell] = [cells[connectedCol] ?? "", cells[pendingCol] ?? ""];
    const connected = countCell(connectedCell);
    const pending = countCell(pendingCell);
    const counted = !(holdsNone(connectedCell) && holdsNone(pendingCell));
    if (
      connected === null ||
      pending === null ||
      (counted && (!label || connected + pending === 0)) // "- | Update complete": of how many?
    ) {
      throw new Error(`unparseable tracker row: ${cells.join(" | ")}`);
    }
    const family = normalizeAircraftType(label);
    const row = { label, family, connected, pending };
    if (family in FAMILY_CODE) (counted ? rows : uncounted).push(row);
    else if (counted) unplaced.push(row);
  }
  const named = (some: TrackerRow[]) =>
    some.map((r) => `${r.label} ${r.connected}/${r.connected + r.pending}`).join(", ");
  if (unplaced.length > 0) {
    throw new ChartRejected({
      reason: "type_unknown",
      detail: `no place in FAMILY_CODE for ${named(unplaced)}`,
    });
  }
  // Two parts of a type (its operators) add up, but a row given twice or a part
  // beside its whole doesn't, and the chart can't say which it is.
  const twice = rows.filter((r) => rows.some((o) => o !== r && o.family === r.family));
  if (twice.length > 0) {
    throw new ChartRejected({
      reason: "type_twice",
      detail: `more than one row for a type: ${named(twice)}`,
    });
  }
  if (rows.length === 0) throw new Error("tracker table has no rows");
  for (const u of uncounted) {
    if (!rows.some((r) => r.family === u.family)) rows.push(u);
  }

  const dateLine = html.match(/last updated on\s*([^<]{0,40})/i)?.[1];
  const asOf = dateLine ? parseNewsroomDate(dateLine) : null;
  const dated = asOf ? chartDateProblem(asOf, today, CHART_MAX_STORE_AGE_DAYS) : null;
  if (dated) throw new ChartRejected(dated);
  return { asOf, rows };
}

/** Tracker rows → fleet_progress rows, plus one "Totals" rollup per segment. */
export function trackerProgressRows(parsed: ParsedTracker): ProgressTypeRow[] {
  const out: ProgressTypeRow[] = [];
  const totals = new Map<ProgressSegment, ProgressTypeRow>();
  for (const r of parsed.rows) {
    const { segment, code } = FAMILY_CODE[r.family];
    const row: ProgressTypeRow = {
      segment,
      type_code: code,
      total: r.connected + r.pending,
      starlink_complete: r.connected,
      in_mod: null,
      verification_needed: null,
      sheet_updated: parsed.asOf,
    };
    out.push(row);
    const t = totals.get(segment) ?? {
      ...row,
      type_code: "Totals",
      total: 0,
      starlink_complete: 0,
    };
    t.total = (t.total ?? 0) + (row.total ?? 0);
    t.starlink_complete = (t.starlink_complete ?? 0) + (row.starlink_complete ?? 0);
    totals.set(segment, t);
  }
  return [...out, ...totals.values()];
}

export interface AlaskaTrackerResult {
  /** "refused": the newsroom refused this read. "paused": it refused an
   * earlier one, and nothing was asked (database/reader-hold.ts). */
  outcome: "success" | "error" | "refused" | "paused";
  rows: number;
  settled: number;
  /** Types the chart called complete that were not settled, because the chart
   * failed its bounds or was not stored. */
  withheld: number;
  /** Why the chart read is kept out of every headline, where it is. */
  rejected?: ChartRejectReason | null;
}

/** Only a test passes another URL: a stand-in on this machine. */
export async function fetchTrackerHtml(url = TRACKER_URL): Promise<string> {
  const res = await fetch(url, {
    headers: { "User-Agent": ALASKA_READER_USER_AGENT, Accept: "text/html" },
    signal: AbortSignal.timeout(20_000),
  });
  const html = await readUnlessRefused(res);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return html;
}

/** "E175 93/93, 38M 12/20": the chart in one log line. */
const chartLine = (parsed: ParsedTracker) =>
  parsed.rows
    .map((r) => `${FAMILY_CODE[r.family].code} ${r.connected}/${r.connected + r.pending}`)
    .join(", ");

export async function runAlaskaTrackerSync(
  db: Database,
  fetchHtml: () => Promise<string> = fetchTrackerHtml,
  today = utcDay(),
  fetchRobots: RobotsFetcher | null = fetchHtml === fetchTrackerHtml ? fetchRobotsTxt : null
): Promise<AlaskaTrackerResult> {
  return withSpan(
    "scraper.alaska_tracker",
    async (span): Promise<AlaskaTrackerResult> => {
      span.setTag("job.type", "background");
      const airlineTag = normalizeAirlineTag("AS");
      const refusedNow = (): AlaskaTrackerResult => {
        recordSourceFailure(db, "alaska_tracker", "AS", "blocked");
        metrics.increment(COUNTERS.SCRAPER_SYNC, {
          source: "alaska_tracker",
          airline: airlineTag,
          status: "refused",
        });
        span.setTag("result", "refused");
        return { outcome: "refused", rows: 0, settled: 0, withheld: 0 };
      };
      const leave = await mayAskSite(db, "alaska_tracker", fetchRobots);
      if (leave === "refused") return refusedNow();
      if (leave === "held") {
        info("alaska-tracker: the newsroom refused us; not asking it now, keeping the last chart");
        span.setTag("result", "paused");
        return { outcome: "paused", rows: 0, settled: 0, withheld: 0 };
      }
      const askedAt = Date.now();
      let parsed: ParsedTracker;
      try {
        const html = await fetchHtml();
        recordAnswer(db, "alaska_tracker", askedAt);
        parsed = parseAlaskaTracker(html, today);
      } catch (err) {
        if (err instanceof SiteRefusedError) {
          recordRefusal(db, "alaska_tracker", err, Date.now(), askedAt);
          return refusedNow();
        }
        if (err instanceof ChartRejected) reportChartRejected("AS", "parse", err.problem);
        warn("alaska-tracker: fetch/parse failed; keeping the last stored chart", err);
        metrics.increment(COUNTERS.SCRAPER_SYNC, {
          source: "alaska_tracker",
          airline: airlineTag,
          status: "error",
        });
        span.setTag("result", "error");
        return {
          outcome: "error",
          rows: 0,
          settled: 0,
          withheld: 0,
          rejected: err instanceof ChartRejected ? err.problem.reason : null,
        };
      }

      // A type named without a count is one the chart leaves out ("737-700s
      // aren't included"), unless a chart has counted it before: then its count
      // was lost, and its 0 of 0 is held against our fleet list below.
      const charted = new Set(
        storedChartReadings(db, "AS", today).flatMap((c) => c.types.map((t) => t.family))
      );
      parsed.rows = parsed.rows.filter((r) => r.connected + r.pending > 0 || charted.has(r.family));
      const rows = trackerProgressRows(parsed);
      const complete = parsed.rows.filter((r) => r.pending === 0 && r.connected > 0);
      const rejected = chartReplacementProblem(db, "AS", rows, today);
      if (rejected) {
        const { problem, kept } = rejected;
        const connected = kept.types.reduce((n, t) => n + t.connected, 0);
        const total = kept.types.reduce((n, t) => n + t.total, 0);
        reportChartRejected("AS", "store", {
          reason: problem.reason,
          detail: `${problem.detail}; keeping the chart of ${kept.asOf}, ${connected} of ${total} connected. New chart as read, dated ${parsed.asOf ?? "nothing readable"}: ${chartLine(parsed)}`,
        });
        // An error, not a success: nothing was written, so the freshness
        // monitor and the quiet-source notice are left to say so in Slack.
        metrics.increment(COUNTERS.SCRAPER_SYNC, {
          source: "alaska_tracker",
          airline: airlineTag,
          status: "error",
        });
        span.setTag("result", "error");
        return {
          outcome: "error",
          rows: 0,
          settled: 0,
          withheld: complete.length,
          rejected: problem.reason,
        };
      }
      replaceFleetProgress(db, "AS", rows, { wholeAirline: true });
      emitFleetProgressCounts(
        "AS",
        rows.filter((r) => r.type_code === "Totals")
      );
      // With no good chart to keep, one far from our fleet list is stored too,
      // since /fleet shows it as Alaska's with its date. The read keeps it out
      // of the headline, and it is reported here once a day, where the job's
      // log is read.
      const offList = validateChartAgainstRoster(db, "AS", today);
      if (offList) reportChartRejected("AS", "sync", offList);
      // The dated record /timeline reads: only a dated chart that passes its
      // bounds, the same test that lets it reach a headline.
      else if (parsed.asOf) recordChartReading(db, "AS", parsed.asOf, rows);

      // A settle names every tail of a type as equipped, and nothing takes
      // that back when a later chart reads otherwise. The bounds judge the
      // chart as one reading: a garbled row elsewhere means the parse or the
      // page slipped, and "Update complete" came through the same slip. So a
      // refused chart settles nothing, the sound-looking rows included.
      let settled = 0;
      let withheld = 0;
      if (offList) {
        withheld = complete.length;
        if (withheld > 0) {
          reportChartRejected("AS", "settle", {
            reason: offList.reason,
            detail: `${offList.detail}; not settling ${complete.map((r) => r.label).join(", ")}`,
          });
        }
      } else {
        for (const r of complete) {
          const { airline } = FAMILY_CODE[r.family];
          const res = settleOfficiallyCompleteType(db, airline, r.family, r.connected);
          settled += res.settled;
          if (res.skipped === "roster_exceeds_official") {
            warn(
              `alaska-tracker: ${r.label} marked complete at ${r.connected}, but the roster has ${res.roster}; not settling`
            );
          }
        }
      }

      const equipped = {
        AS: equippedCountByFamily(db, "AS"),
        HA: equippedCountByFamily(db, "HA"),
      };
      for (const r of parsed.rows) {
        const { airline } = FAMILY_CODE[r.family];
        metrics.gauge(
          GAUGES.FLEET_PROGRESS_UNATTRIBUTED,
          Math.max(0, r.connected - (equipped[airline].get(r.family) ?? 0)),
          { aircraft_type: r.family, airline: normalizeAirlineTag(airline) }
        );
      }

      metrics.increment(COUNTERS.SCRAPER_SYNC, {
        source: "alaska_tracker",
        airline: airlineTag,
        status: "success",
      });
      span.setTag("result", "success");
      info(
        `alaska-tracker sync: chart ${parsed.asOf ?? "undated"}; ${chartLine(parsed)}; ${settled} tails settled${withheld > 0 ? `; ${withheld} complete types withheld, chart refused` : ""}`
      );
      return {
        outcome: "success",
        rows: rows.length,
        settled,
        withheld,
        rejected: offList?.reason ?? null,
      };
    },
    { "job.type": "background" }
  );
}

export function startAlaskaTrackerJob(db: Database): JobHandle | undefined {
  if (!AIRLINES.AS.enabled || !TRACKER_URL) return undefined;
  return startJob({
    name: "alaska_tracker",
    stamps: metaJobStamps(db),
    intervalMs: ALASKA_TRACKER_INTERVAL_MS,
    initialDelayMs: 4 * 60 * 1000,
    run: async () => {
      // "error" covers the page that loads with no types on it, too.
      const { outcome } = await runAlaskaTrackerSync(db);
      recordSyncOutcome(db, "alaska_tracker", "AS", outcome);
    },
  });
}

if (import.meta.main) {
  const db = initializeDatabase();
  runAlaskaTrackerSync(db)
    .then((r) => {
      console.log(JSON.stringify(r));
      db.close();
    })
    .catch((e) => {
      logError("alaska-tracker CLI failed", e);
      db.close();
      process.exit(1);
    });
}
