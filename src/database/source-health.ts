/**
 * Per-source health: when each outside source we read on a schedule last
 * succeeded and last failed, kept in `meta` so a restart doesn't reset the
 * clock, plus one Slack notice when a source goes quiet and one when it
 * returns.
 *
 * data.freshness_seconds (data-freshness.ts) already ages when a pipeline
 * stops writing, but it is a gauge with no memory of why and nothing that
 * speaks up: the sheet scrape refused every hourly run from 27 Oct to
 * 17 Nov 2026 and nobody was told.
 *
 * "Success" means the source gave us usable data, not that the request
 * returned. A blocked or empty page that parses to nothing is a failure of
 * kind "empty" or "refused"; each job reports through the outcome it already
 * computes, so this module never fetches anything itself.
 */

import type { Database } from "bun:sqlite";
import { OLD_READ_HOURS } from "../airlines/ahead-shares";
import { AIRLINES, enabledAirlines } from "../airlines/registry";
import { COUNTERS, GAUGES, metrics, normalizeScopeTag } from "../observability/metrics";
import { type JobHandle, startJob } from "../utils/job-runner";
import { info, error as logError, warn } from "../utils/logger";
import { SLACK_MENTION, notifySlack } from "../utils/notify";
import { requestMemo } from "../utils/ttl-cache";
import { creditShopExitSilence } from "./shop-exit";
import { SHOP_EXIT_CONFIRMED_BY } from "./sql/equipped";
import { placeholders } from "./sql/fragments";

export type SourceId =
  | "sheet_scrape"
  | "sheet_tabs"
  | "united_site"
  | "flight_schedule"
  | "fleet_roster"
  | "alaska_site"
  | "alaska_tracker"
  | "alaska_chart"
  | "qatar_schedule"
  | "fleet_progress"
  | "fleet_progress_date"
  | "fleet_progress_tails"
  | "ship_numbers"
  | "faa_registry"
  | "sec_filings"
  | "bts"
  | "starlink_geofeed"
  | "cloudflare_ranges"
  | "adsb";

/** Closed set: it is a metric tag. */
export type SourceFailureKind =
  | "error" // the request or its parse threw
  | "timeout"
  | "blocked" // the vendor refused us (403, captcha, rate limit)
  | "empty" // answered, with nothing usable in it
  | "refused" // answered, but our own sanity floor rejected the result
  | "partial"; // some of the source's parts failed

interface SourceDef {
  label: string;
  /** What "normal" looks like, for the notice. */
  cadence: string;
  /** Quiet for longer than this and the alarm goes out. */
  quietAfterHours: number;
  /** Scopes ("UA", "ALL", …) this source is watched under. */
  scopes: () => string[];
  /** Decides what a page says about a plane or a flight, so a page's "last
   * updated" may not read fresher than this source's last good read. */
  feedsPages?: boolean;
  /** The airlines whose count of Starlink planes a good read brings up to
   * date: it can add a plane or take one out (newestCountRead). */
  counts?: () => string[];
  /** For a job that already stores each good run in a table of its own: read
   * the last one from there (ms) instead of having the job report it. */
  lastSuccessFrom?: (db: Database, now: number) => number | null;
  /** Runs only under a flag or key: watched once it has reported at all, so
   * a deployment that never enabled it never alarms. */
  optional?: boolean;
}

const HOUR_MS = 3600 * 1000;
const HOURLY_QUIET_HOURS = 6;
const DAILY_QUIET_HOURS = 72;

const only = (code: string) => () => (AIRLINES[code]?.enabled ? [code] : []);

/** Thresholds follow each job's schedule: six missed runs for an hourly job,
 * three for a daily one, and a few hours for the loops that tick every
 * minute or so (their own breakers already pause 30 minutes at a time). */
export const SOURCES: Record<SourceId, SourceDef> = {
  sheet_scrape: {
    label: "Community sheet scrape",
    cadence: "hourly",
    quietAfterHours: HOURLY_QUIET_HOURS,
    counts: only("UA"),
    feedsPages: true,
    scopes: only("UA"),
  },
  // A read can succeed while holding a tab it could not read (deleted
  // upstream, or failing to load), so sheet_scrape stays fresh. This one is
  // good only when every tab was read: a hold that outlasts the threshold
  // alarms, and a person sorts that tab's tails.
  sheet_tabs: {
    label: "Community sheet, every tab read",
    cadence: "hourly",
    quietAfterHours: HOURLY_QUIET_HOURS,
    scopes: only("UA"),
  },
  united_site: {
    label: "united.com Wi-Fi check",
    cadence: "a check every few minutes",
    quietAfterHours: 6,
    counts: only("UA"),
    feedsPages: true,
    scopes: only("UA"),
  },
  flight_schedule: {
    label: "Flight schedule lookups",
    cadence: "a tail every 22 seconds",
    quietAfterHours: 3,
    feedsPages: true,
    scopes: () => ["ALL"],
  },
  fleet_roster: {
    label: "Fleet roster sync",
    cadence: "daily",
    quietAfterHours: DAILY_QUIET_HOURS,
    feedsPages: true,
    scopes: () =>
      enabledAirlines()
        .filter((a) => a.fr24Slug)
        .map((a) => a.code),
    // Where the type decides, a plane counts from the roster that lists it.
    // Elsewhere the roster says nothing of a plane's Wi-Fi.
    counts: () =>
      enabledAirlines()
        .filter((a) => a.typeDeterministicWifi)
        .map((a) => a.code),
  },
  alaska_site: {
    label: "alaskaair.com flight status check",
    // Each tail comes due about weekly, so good reads arrive in bursts: the
    // longest ordinary gap in production is ~53 h (AS) and ~49 h (HA).
    cadence: "bursts through the week, gaps up to two days",
    quietAfterHours: 72,
    feedsPages: true,
    scopes: () =>
      enabledAirlines()
        .filter((a) => a.verifierBackend === "alaska-json")
        .map((a) => a.code),
  },
  alaska_tracker: {
    label: "Alaska install tracker",
    cadence: "daily",
    quietAfterHours: DAILY_QUIET_HOURS,
    feedsPages: true,
    scopes: () => (AIRLINES.AS?.enabled && AIRLINES.AS.officialTracker?.url ? ["AS"] : []),
    counts: only("AS"),
  },
  // The tracker read above succeeds every day whether or not Alaska has
  // touched the chart, so it never ages on a chart left behind: the Oct 26
  // 2026 chart was still up on Nov 29 though the page named Nov 19 for its
  // next refresh. This clock runs from the chart's own date instead. The page
  // says it is "refreshed monthly" (Dec 1 named Jan 4 next, 34 days); a
  // week's grace on a month.
  alaska_chart: {
    label: "Alaska install chart date",
    cadence: "monthly",
    quietAfterHours: 38 * 24,
    scopes: () => (AIRLINES.AS?.enabled && AIRLINES.AS.officialTracker?.url ? ["AS"] : []),
    lastSuccessFrom: (db) => {
      const row = db
        .query(
          "SELECT MAX(sheet_updated) AS d FROM fleet_progress WHERE airline = 'AS' AND type_code = 'Totals'"
        )
        .get() as { d: string | null } | null;
      const ms = row?.d ? Date.parse(row.d) : Number.NaN;
      return Number.isFinite(ms) ? ms : null;
    },
  },
  qatar_schedule: {
    label: "Qatar equipment schedule",
    cadence: "hourly",
    quietAfterHours: HOURLY_QUIET_HOURS,
    feedsPages: true,
    scopes: only("QR"),
  },
  fleet_progress: {
    label: "Install progress sheets",
    cadence: "daily",
    quietAfterHours: DAILY_QUIET_HOURS,
    scopes: only("UA"),
  },
  // Same gap for United's progress sheets: a read succeeds while the sheet's
  // own "Updated ET" stamp stands still. Each tab is stamped daily ("12/6
  // 1am"); the clock follows the oldest tab, since a failed tab keeps its
  // last rows. A day-only stamp reads up to a day old, so four days.
  fleet_progress_date: {
    label: "Install progress sheets' own date",
    cadence: "daily",
    quietAfterHours: 4 * 24,
    scopes: only("UA"),
    lastSuccessFrom: (db, now) => {
      const rows = db
        .query(
          "SELECT sheet_updated AS d FROM fleet_progress WHERE airline = 'UA' AND type_code = 'Totals'"
        )
        .all() as { d: string | null }[];
      const stamps = rows.map((r) => (r.d ? sheetStampMs(r.d, now) : null));
      if (stamps.length === 0 || stamps.some((ms) => ms === null)) return null;
      return Math.min(...(stamps as number[]));
    },
  },
  fleet_progress_tails: {
    label: "Install progress sheets, per tail",
    cadence: "daily",
    quietAfterHours: DAILY_QUIET_HOURS,
    scopes: only("UA"),
    optional: true,
  },
  ship_numbers: {
    label: "Ship number sheet",
    cadence: "daily",
    quietAfterHours: DAILY_QUIET_HOURS,
    scopes: only("UA"),
  },
  faa_registry: {
    label: "FAA registry",
    cadence: "daily",
    quietAfterHours: DAILY_QUIET_HOURS,
    scopes: only("UA"),
  },
  sec_filings: {
    label: "SEC filings",
    cadence: "daily",
    quietAfterHours: DAILY_QUIET_HOURS,
    scopes: only("UA"),
  },
  // BTS posts one file a month; a run that finds no new month reports
  // nothing, so the clock is the last month ingested. Two publication cycles.
  bts: {
    label: "BTS monthly traffic file",
    cadence: "monthly",
    quietAfterHours: 62 * 24,
    scopes: only("UA"),
  },
  starlink_geofeed: {
    label: "Starlink geofeed",
    cadence: "daily",
    quietAfterHours: DAILY_QUIET_HOURS,
    scopes: () => ["ALL"],
    optional: true,
  },
  // Read twice a day and retried hourly after a failure, so a day and a
  // quarter quiet is a dozen failed reads: past the day within which a new
  // Cloudflare range should be trusted.
  cloudflare_ranges: {
    label: "Cloudflare's published address ranges",
    cadence: "twice a day",
    quietAfterHours: 30,
    scopes: () => ["ALL"],
  },
  // Some of a thousand-tail fleet is always in range of a receiver, so a
  // sweep that observed no aircraft was answered with nothing. Its failures
  // already count in vendor.request{vendor:adsb,status:error}.
  adsb: {
    label: "ADS-B sweep",
    cadence: "every 5 minutes",
    quietAfterHours: 3,
    scopes: only("UA"),
    lastSuccessFrom: (db) => {
      const row = db
        .query("SELECT MAX(swept_at) AS ts FROM adsb_sweeps WHERE observed > 0")
        .get() as { ts: number | null } | null;
      return row?.ts ? row.ts * 1000 : null;
    },
  },
};

/** A progress sheet's "12/6 1am" stamp → that day, 00:00 UTC (ms). It carries
 * no year: the latest year that doesn't put it more than a day ahead of now.
 * Null for anything else. */
export function sheetStampMs(raw: string, now: number): number | null {
  const m = raw.trim().match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/);
  if (!m) return null;
  const month = Number(m[1]) - 1;
  const day = Number(m[2]);
  const at = (year: number) => {
    const ms = Date.UTC(year, month, day);
    const d = new Date(ms);
    return d.getUTCMonth() === month && d.getUTCDate() === day ? ms : null;
  };
  if (m[3]) return at(Number(m[3]));
  const year = new Date(now).getUTCFullYear();
  const ms = at(year);
  if (ms === null) return at(year - 1);
  return ms > now + 24 * HOUR_MS ? at(year - 1) : ms;
}

export interface SourceState {
  /** Where the quiet clock starts for a source that has never succeeded. */
  firstSeenAt: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastFailureKind: SourceFailureKind | null;
  failuresSinceSuccess: number;
  /** Set while a quiet episode is open. */
  quietSince: number | null;
  /** The notice for this episode reached Slack, so an all-clear is owed. */
  alarmSent: boolean;
  /** The latest long quiet spells that ended, oldest first: each one's last
   * good read before it, and the first after (ms). */
  quietSpells: { from: number; to: number }[];
}

/** Enough to cover the week the airport pages look back over. */
const QUIET_SPELLS_KEPT = 5;

const metaKey = (id: SourceId, scope: string) => `${scope}:source_health.${id}`;

export function readSourceState(db: Database, id: SourceId, scope: string): SourceState | null {
  const row = db.query("SELECT value FROM meta WHERE key = ?").get(metaKey(id, scope)) as {
    value: string;
  } | null;
  return row ? parseSourceState(row.value) : null;
}

function parseSourceState(value: string): SourceState | null {
  try {
    const parsed = JSON.parse(value) as Partial<SourceState>;
    if (typeof parsed.firstSeenAt !== "number") return null;
    return {
      firstSeenAt: parsed.firstSeenAt,
      lastSuccessAt: parsed.lastSuccessAt ?? null,
      lastFailureAt: parsed.lastFailureAt ?? null,
      lastFailureKind: parsed.lastFailureKind ?? null,
      failuresSinceSuccess: parsed.failuresSinceSuccess ?? 0,
      quietSince: parsed.quietSince ?? null,
      alarmSent: parsed.alarmSent ?? false,
      quietSpells: parsed.quietSpells ?? [],
    };
  } catch {
    return null;
  }
}

/** Synchronous read-modify-write, so a job's report landing while a notice is
 * in flight is never overwritten by the checker's older copy. */
function updateSourceState(
  db: Database,
  id: SourceId,
  scope: string,
  now: number,
  change: (state: SourceState) => void
): SourceState {
  const state = readSourceState(db, id, scope) ?? {
    firstSeenAt: now,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastFailureKind: null,
    failuresSinceSuccess: 0,
    quietSince: null,
    alarmSent: false,
    quietSpells: [],
  };
  change(state);
  db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
    metaKey(id, scope),
    JSON.stringify(state)
  );
  return state;
}

/**
 * How many checks in a row have to end without a reading before united.com
 * counts as refusing us. It is there for a server that was itself away: after
 * a night off, the hours since the last reading say nothing of the site, and
 * one failed check on the way back is not a refusal.
 */
export const STEADY_REFUSAL_FAILURES = 20;

/**
 * united.com is refusing us steadily: no check has read a page for the hours
 * after which the source counts as quiet, and at least
 * STEADY_REFUSAL_FAILURES have tried. The check budget then allows one a day.
 *
 * From 30 Sep to 25 Dec 2026 the site never let three hours pass without a
 * reading, and at most 7 checks failed in a day. An ordinary fault stays far
 * short of both. One reading ends it: the count of failures starts again at 0.
 * Both figures are kept in `meta`, so a restart changes nothing.
 */
export function unitedRefusesUs(db: Database, now = Date.now()): boolean {
  const state = readSourceState(db, "united_site", "UA");
  if (!state || state.failuresSinceSuccess < STEADY_REFUSAL_FAILURES) return false;
  const quietMs = SOURCES.united_site.quietAfterHours * 3600 * 1000;
  return now - (state.lastSuccessAt ?? state.firstSeenAt) > quietMs;
}

// A job's own work must never fail because its health report did.
function guarded(what: string, fn: () => void): void {
  try {
    fn();
  } catch (err) {
    logError(`source-health: ${what} failed`, err);
  }
}

export function recordSourceSuccess(
  db: Database,
  id: SourceId,
  scope: string,
  now = Date.now()
): void {
  guarded(`success report for ${id}`, () => {
    // One transaction: a silence credited twice, or not at all, would move the
    // day a shop-exit count ends.
    db.transaction(() => {
      if (scope === "UA" && SHOP_EXIT_CONFIRMED_BY.some((s) => s === id)) {
        creditShopExitSilence(db, Math.floor(now / 1000));
      }
      updateSourceState(db, id, scope, now, (s) => {
        const from = s.lastSuccessAt;
        const longMs = Math.max(OLD_READ_HOURS, SOURCES[id].quietAfterHours) * HOUR_MS;
        if (from !== null && now - from >= longMs) {
          const last = s.quietSpells.at(-1);
          // A few stray answers inside a quiet spell don't split it.
          if (last && from - last.to < longMs) last.to = now;
          else s.quietSpells = [...s.quietSpells, { from, to: now }].slice(-QUIET_SPELLS_KEPT);
        }
        s.lastSuccessAt = now;
        s.failuresSinceSuccess = 0;
      });
    })();
  });
}

export function recordSourceFailure(
  db: Database,
  id: SourceId,
  scope: string,
  kind: SourceFailureKind,
  now = Date.now()
): void {
  guarded(`failure report for ${id}`, () => {
    updateSourceState(db, id, scope, now, (s) => {
      s.lastFailureAt = now;
      s.lastFailureKind = kind;
      s.failuresSinceSuccess++;
    });
    metrics.increment(COUNTERS.SOURCE_FAILURE, {
      source: id,
      kind,
      airline: normalizeScopeTag(scope),
    });
  });
}

/** For jobs that already sum a run up as success / partial / error. Any other
 * outcome (noop, skipped, abandoned) says nothing about the source. */
export function recordSyncOutcome(
  db: Database,
  id: SourceId,
  scope: string,
  outcome: string,
  now = Date.now()
): void {
  if (outcome === "success") recordSourceSuccess(db, id, scope, now);
  else if (outcome === "partial" || outcome === "error" || outcome === "empty") {
    recordSourceFailure(db, id, scope, outcome, now);
  }
}

/** Buckets a thrown vendor error for the failure-kind tag. */
export function failureKindOf(err: unknown): SourceFailureKind {
  const msg = (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).toLowerCase();
  if (/cloudflare|403|blocked|captcha|rate.?limit|429/.test(msg)) return "blocked";
  if (/timeout|timed.?out|aborted|econnreset|etimedout|socket/.test(msg)) return "timeout";
  return "error";
}

function utcStamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function hoursLabel(ms: number): string {
  const hours = ms / HOUR_MS;
  return hours >= 48 ? `${(hours / 24).toFixed(1)} days` : `${hours.toFixed(1)} hours`;
}

function sourceName(id: SourceId, scope: string): string {
  const airline = AIRLINES[scope]?.name;
  return airline ? `${SOURCES[id].label} (${airline})` : SOURCES[id].label;
}

export function formatQuietNotice(
  id: SourceId,
  scope: string,
  state: SourceState,
  now: number,
  mention = SLACK_MENTION
): string {
  const def = SOURCES[id];
  const since = state.lastSuccessAt ?? state.firstSeenAt;
  const lastGood =
    state.lastSuccessAt !== null
      ? `Last good read ${utcStamp(state.lastSuccessAt)}`
      : `No good read since watching began ${utcStamp(state.firstSeenAt)}`;
  const lastBad =
    state.lastFailureAt !== null
      ? `${state.failuresSinceSuccess} failed since, the latest \`${state.lastFailureKind}\` at ${utcStamp(state.lastFailureAt)}`
      : "no run has reported since";
  return [
    `🔇 *Data source quiet:* ${sourceName(id, scope)} · no good read for ${hoursLabel(now - since)}`,
    `(normally ${def.cadence}; alarm after ${hoursLabel(def.quietAfterHours * HOUR_MS)}).`,
    `${lastGood}; ${lastBad}.`,
    `\`${id}\``,
    mention,
  ]
    .filter(Boolean)
    .join(" ");
}

export function formatRecoveredNotice(
  id: SourceId,
  scope: string,
  state: SourceState,
  quietFrom: number
): string {
  const backAt = state.lastSuccessAt ?? quietFrom;
  return [
    `✅ *Data source back:* ${sourceName(id, scope)} · good read at ${utcStamp(backAt)}`,
    `after ${hoursLabel(backAt - quietFrom)} quiet.`,
    `\`${id}\``,
  ].join(" ");
}

export interface SourceHealthDeps {
  now?: number;
  notify?: (text: string) => Promise<boolean>;
}

export interface SourceHealthRow {
  id: SourceId;
  scope: string;
  hoursSinceSuccess: number;
  quiet: boolean;
}

/** Every watched (source, scope) pair, in a stable order. */
export function watchedSources(db: Database): Array<{ id: SourceId; scope: string }> {
  const out: Array<{ id: SourceId; scope: string }> = [];
  for (const id of Object.keys(SOURCES) as SourceId[]) {
    for (const scope of SOURCES[id].scopes()) {
      if (SOURCES[id].optional && !readSourceState(db, id, scope)) continue;
      out.push({ id, scope });
    }
  }
  return out;
}

/** What is stored of a silence, a source's or a list's (scripts/list-notice.ts). */
export type QuietEpisode = Pick<SourceState, "quietSince" | "alarmSent">;

interface QuietWatch {
  /** For the log. */
  name: string;
  /** As stored before this pass. */
  episode: QuietEpisode;
  /** Since when it is quiet now (ms); null while it is not. */
  quietFrom: number | null;
  save: (episode: QuietEpisode) => void;
  /** `mention` is left out for Slack, which gets the usual one. */
  quietNotice: (quietFrom: number, mention?: string) => string;
  backNotice: (quietSince: number) => string;
  notify: (text: string) => Promise<boolean>;
}

/**
 * Open a quiet episode when a silence begins and close it when it ends, with
 * one notice each way however many passes see it. Without SLACK_WEBHOOK_URL
 * nothing is sent; the episode is still tracked and logged once, and a notice
 * goes out if the webhook is set while the silence lasts.
 */
export async function announceQuiet(watch: QuietWatch): Promise<void> {
  const { name, episode, quietFrom, save, quietNotice, backNotice, notify } = watch;
  const webhookSet = Boolean(process.env.SLACK_WEBHOOK_URL);
  if (quietFrom !== null) {
    let { quietSince, alarmSent } = episode;
    if (quietSince === null) {
      quietSince = quietFrom;
      alarmSent = false;
      save({ quietSince, alarmSent });
      logError(`source-health: ${quietNotice(quietFrom, "")}`);
    }
    if (!alarmSent && webhookSet && (await notify(quietNotice(quietFrom)))) {
      save({ quietSince, alarmSent: true });
    }
  } else if (episode.quietSince !== null) {
    const text = backNotice(episode.quietSince);
    // An all-clear is owed only for an alarm that went out. If it can't be
    // delivered, keep the episode open and try again next pass.
    if (episode.alarmSent && webhookSet && !(await notify(text))) {
      warn(`source-health: all-clear for ${name} not delivered; will retry`);
      return;
    }
    save({ quietSince: null, alarmSent: false });
    info(`source-health: ${text}`);
  }
}

/** One pass over every watched source: emit its gauges, then open or close its
 * quiet episode by its own threshold. */
export async function checkSourceHealth(
  db: Database,
  deps: SourceHealthDeps = {}
): Promise<SourceHealthRow[]> {
  const now = deps.now ?? Date.now();
  const notify = deps.notify ?? notifySlack;
  const rows: SourceHealthRow[] = [];

  for (const { id, scope } of watchedSources(db)) {
    try {
      const def = SOURCES[id];
      // Persists firstSeenAt on first sight, so the clock survives a restart
      // even for a source that has never reported.
      let state = updateSourceState(db, id, scope, now, () => {});
      const stored = def.lastSuccessFrom?.(db, now) ?? null;
      if (stored !== null && stored > (state.lastSuccessAt ?? 0)) {
        state = updateSourceState(db, id, scope, now, (s) => {
          s.lastSuccessAt = stored;
          s.failuresSinceSuccess = 0;
        });
      }
      const since = state.lastSuccessAt ?? state.firstSeenAt;
      const quietMs = Math.max(0, now - since);
      const quiet = quietMs > def.quietAfterHours * HOUR_MS;
      const tags = { source: id, airline: normalizeScopeTag(scope) };
      metrics.gauge(GAUGES.SOURCE_HOURS_SINCE_SUCCESS, quietMs / HOUR_MS, tags);
      metrics.gauge(GAUGES.SOURCE_QUIET, quiet ? 1 : 0, tags);
      rows.push({ id, scope, hoursSinceSuccess: quietMs / HOUR_MS, quiet });

      const seen = state;
      await announceQuiet({
        name: id,
        episode: state,
        quietFrom: quiet ? since : null,
        save: (episode) =>
          updateSourceState(db, id, scope, now, (s) => {
            Object.assign(s, episode);
          }),
        quietNotice: (_from, mention) => formatQuietNotice(id, scope, seen, now, mention),
        backNotice: (quietSince) => formatRecoveredNotice(id, scope, seen, quietSince),
        notify,
      });
    } catch (err) {
      logError(`source-health: check failed for ${id}/${scope}`, err);
    }
  }
  return rows;
}

const PAGE_SOURCES = (Object.keys(SOURCES) as SourceId[]).filter((id) => SOURCES[id].feedsPages);

/**
 * A page's "last updated" stamp, held back to the last good read of any
 * source behind that airline's pages that is quiet right now. The stamp
 * itself follows one owning pipeline per airline (stampLastUpdated), so
 * without this a dead united.com check sat behind a date that still moved
 * with every sheet scrape. Untouched while nothing is quiet. `sources` narrows
 * it, for a date that rests on fewer of them. The date beside a count is not
 * this one: the other sources go on adding planes (count-date.ts).
 */
export function capToQuietSources(
  db: Database,
  airline: string,
  stampIso: string | null,
  sources: readonly SourceId[] = PAGE_SOURCES
): string | null {
  const stampMs = stampIso ? Date.parse(stampIso) : Number.NaN;
  if (!stampIso || !Number.isFinite(stampMs)) return stampIso;
  let quiet: number | null;
  try {
    quiet = requestMemo(db, `quietSince:${airline}:${sources.join()}`, () =>
      oldestQuietSince(db, airline, sources)
    );
  } catch (err) {
    logError("source-health: last-updated cap failed", err);
    return stampIso;
  }
  return quiet !== null && quiet < stampMs ? new Date(quiet).toISOString() : stampIso;
}

/** The earliest open quiet episode among `sources` for an airline. */
function oldestQuietSince(
  db: Database,
  airline: string,
  sources: readonly SourceId[]
): number | null {
  const keys = sources.flatMap((id) =>
    SOURCES[id]
      .scopes()
      .filter((scope) => scope === airline || scope === "ALL")
      .map((scope) => metaKey(id, scope))
  );
  const since = storedStates(db, keys).flatMap((s) => s.quietSince ?? []);
  return since.length > 0 ? Math.min(...since) : null;
}

/** When a source that decides which of an airline's planes count last gave a
 * good read (ms); null where none has reported. */
export function newestCountRead(db: Database, airline: string): number | null {
  return requestMemo(db, `newestCountRead:${airline}`, () => {
    const keys = (Object.keys(SOURCES) as SourceId[])
      .filter((id) => SOURCES[id].counts?.().includes(airline))
      .map((id) => metaKey(id, airline));
    const reads = storedStates(db, keys).flatMap((s) => s.lastSuccessAt ?? []);
    return reads.length > 0 ? Math.max(...reads) : null;
  });
}

function storedStates(db: Database, keys: readonly string[]): SourceState[] {
  if (keys.length === 0) return [];
  const rows = db
    .query(`SELECT value FROM meta WHERE key IN (${placeholders(keys)})`)
    .all(...keys) as { value: string }[];
  return rows.flatMap((r) => parseSourceState(r.value) ?? []);
}

export function startSourceHealthJob(db: Database): JobHandle {
  return startJob({
    name: "source_health",
    intervalMs: 5 * 60 * 1000,
    // After the boot-time runs have reported, so a restart doesn't sample
    // every clock at its oldest.
    initialDelayMs: 2 * 60 * 1000,
    run: async () => {
      await checkSourceHealth(db);
    },
  });
}
