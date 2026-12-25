/**
 * What a reader of an airline's site does once the site refuses it. The owner
 * chose that our readers name the tracker and keep going, and that a refusal
 * ends the reading: no second name, no other address, no browser.
 *
 * After a refusal the reader is paused and makes one try a day: the site's
 * robots.txt is read again, and, where that allows it, the reader's next
 * ordinary request is made. An answer sets the reader going again. The third
 * refusal in a row stops it for good, until a person clears the hold
 * (`bun run reader-hold clear <reader>`). In a row: with no whole day of
 * reading between them.
 *
 * A site can also refuse without a word, by dropping every connection
 * (www.qatarairways.com does, scripts/citations/allowlist.ts). That looks the
 * same as an outage, so after SILENT_RUNS reads in a row that the site left
 * unanswered or broke off, the reader is paused in the same way, but never
 * stopped for good by it. They must also span SILENT_FOR_MS, with the site
 * asked no more than once in SILENT_WAIT_MS after the sixth, so a short outage
 * pauses nobody.
 *
 * One try a day, because a refusal can be a passing one (a limit reached, a
 * rule put up during an incident) and the reader is of use to people; three,
 * because two days of the same answer to a named reader is no longer passing.
 *
 * The state is a `meta` row, so a restart neither forgets a refusal nor makes
 * a second try, and of two processes in a deploy one makes it.
 */

import type { Database } from "bun:sqlite";
import { AIRLINES } from "../airlines/registry";
import { ALASKA_STATUS_SITE, alaskaStatusPath } from "../api/alaska-status";
import { QATAR_STATUS_PATH, QATAR_STATUS_SITE } from "../api/qatar-status";
import { GAUGES, metrics, normalizeAirlineTag } from "../observability/metrics";
import { info, error as logError, warn } from "../utils/logger";
import {
  type RefusalReason,
  SiteRefusedError,
  readUnlessRefused,
  robotsAllow,
} from "../utils/site-refusal";
import { ALASKA_READER_USER_AGENT, QATAR_READER_USER_AGENT } from "../utils/tracker-agent";
import type { SourceId } from "./source-health";

const HOUR_MS = 3600 * 1000;
export const REFUSALS_BEFORE_STOP = 3;
/** An hour short of a day: a daily job's next run is not a few seconds early. */
export const PAUSE_MS = 23 * HOUR_MS;
const NEARLY_A_DAY_MS = 24 * HOUR_MS - 10 * 60 * 1000;
/** A longer wait asked for by the site is kept to, up to this. */
const PAUSE_MAX_MS = 30 * 24 * HOUR_MS;
/** Reading this long since the last refusal ends the row. Shorter doesn't: a
 * site that answers a few requests and then refuses, day after day, is
 * refusing the reader. */
const READING_AGAIN_MS = NEARLY_A_DAY_MS;
/** Reads in a row, left unanswered or broken off, that pause a reader: hourly
 * reads of Qatar's site, single checks at Alaska's. */
export const SILENT_RUNS = 6;
/** How long those reads must span. */
const SILENT_FOR_MS = 4 * HOUR_MS;
/** The least time between reads once that many were silent, until they span
 * it. Short of the hour that Qatar's reads are apart, by more than such a read
 * lasts. */
const SILENT_WAIT_MS = 40 * 60 * 1000;
const ROBOTS_EVERY_MS = NEARLY_A_DAY_MS;
/** How soon a robots.txt that could not be read is asked for again. */
const ROBOTS_RETRY_MS = HOUR_MS;

/** A reader by the id its source health already goes by. */
export type HeldReader = Extract<SourceId, "qatar_schedule" | "alaska_site" | "alaska_tracker">;

interface ReaderSite {
  airline: "QR" | "AS";
  origin: string;
  /** A path like every one the reader asks for, to hold against robots.txt. */
  path: string;
  userAgent: string;
}

const newsroom = new URL(AIRLINES.AS.officialTracker?.url ?? "https://news.alaskaair.com/");

export const READER_SITES: Readonly<Record<HeldReader, ReaderSite>> = {
  qatar_schedule: {
    airline: "QR",
    origin: QATAR_STATUS_SITE,
    path: QATAR_STATUS_PATH,
    userAgent: QATAR_READER_USER_AGENT,
  },
  // One hold for Alaska's and Hawaiian's flights: they are read on one site.
  alaska_site: {
    airline: "AS",
    origin: ALASKA_STATUS_SITE,
    path: alaskaStatusPath(100, "2026-12-25"),
    userAgent: ALASKA_READER_USER_AGENT,
  },
  alaska_tracker: {
    airline: "AS",
    origin: newsroom.origin,
    path: newsroom.pathname,
    userAgent: ALASKA_READER_USER_AGENT,
  },
};

interface HoldRow {
  /** In a row, up to the latest one. */
  refusals: number;
  refusedAt: number | null;
  reason: RefusalReason | null;
  /** When an answer last ended a pause. */
  resumedAt: number | null;
  /** Reads in a row that the site left unanswered or broke off. */
  silentRuns: number;
  /** The first and the latest of them. */
  silentSince: number | null;
  silentAt: number | null;
  /** What the silent reads asked for, where one read asks for one thing. */
  silentFor: string[];
  /** While held: no request before this. Null while the reader reads. */
  nextTryAt: number | null;
  /** Stopped for good. */
  stopped: boolean;
  robotsDueAt: number;
  robotsBarred: boolean;
}

const FRESH: HoldRow = {
  refusals: 0,
  refusedAt: null,
  reason: null,
  resumedAt: null,
  silentRuns: 0,
  silentSince: null,
  silentAt: null,
  silentFor: [],
  nextTryAt: null,
  stopped: false,
  robotsDueAt: 0,
  robotsBarred: false,
};

const NO_SILENCE = { silentRuns: 0, silentSince: null, silentAt: null, silentFor: [] };

const metaKey = (reader: HeldReader) => `ALL:reader_hold.${reader}`;

function readHold(db: Database, reader: HeldReader): HoldRow {
  const row = db.query("SELECT value FROM meta WHERE key = ?").get(metaKey(reader)) as {
    value: string;
  } | null;
  if (!row) return FRESH;
  try {
    return { ...FRESH, ...(JSON.parse(row.value) as Partial<HoldRow>) };
  } catch {
    // Unreadable is not "never refused": start with a held reader's one try.
    return { ...FRESH, refusals: 1, nextTryAt: 0 };
  }
}

/** One immediate transaction, so two processes on the file never both change it. */
function changeHold<T>(
  db: Database,
  reader: HeldReader,
  change: (hold: HoldRow) => { hold: HoldRow | null; result: T }
): T {
  return db
    .transaction(() => {
      const { hold, result } = change(readHold(db, reader));
      if (hold) {
        db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
          metaKey(reader),
          JSON.stringify(hold)
        );
      }
      return result;
    })
    .immediate();
}

export type ReaderState = "reading" | "paused" | "stopped";

export interface ReaderStatus {
  state: ReaderState;
  refusals: number;
  silentRuns: number;
  reason: RefusalReason | null;
  refusedAt: number | null;
  nextTryAt: number | null;
}

export function readerStatus(db: Database, reader: HeldReader): ReaderStatus {
  const { refusals, silentRuns, reason, refusedAt, nextTryAt, stopped } = readHold(db, reader);
  const state = stopped ? "stopped" : nextTryAt !== null ? "paused" : "reading";
  return {
    state,
    refusals,
    silentRuns,
    reason,
    refusedAt,
    nextTryAt: stopped ? null : nextTryAt,
  };
}

const stamp = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** Fetches a site's robots.txt under the reader's own name: its text, "" where
 * the site has none, null where that could not be learned. A site that answers
 * it with "slow down" or a challenge has refused us: SiteRefusedError. */
export type RobotsFetcher = (origin: string, userAgent: string) => Promise<string | null>;

export const fetchRobotsTxt: RobotsFetcher = async (origin, userAgent) => {
  try {
    const res = await fetch(`${origin}/robots.txt`, {
      headers: { "User-Agent": userAgent, Accept: "text/plain" },
      signal: AbortSignal.timeout(10_000),
    });
    const text = await readUnlessRefused(res);
    if (res.ok) return text;
    return res.status >= 400 && res.status < 500 ? "" : null;
  } catch (err) {
    if (!(err instanceof SiteRefusedError)) return null;
    // RFC 9309 reads a 401 or 403 here as "no rules": many hosts answer it for
    // any file they don't have. Where it is really the site refusing us, the
    // one request that follows is refused too, and that one counts.
    if (err.status === 401 || err.status === 403) return "";
    throw err;
  }
};

/** "held": refused before, and nothing was asked. "refused": its robots.txt
 * said no just now, which the caller counts like any other refusal. */
export type Leave = "ask" | "held" | "refused";

/**
 * Whether the reader may ask its site now: not while it is held, and only
 * after a look at robots.txt once a day. A due try is taken before it is made,
 * so a run cut in the middle of it doesn't make another. `fetchRobots` null:
 * the caller reads a stand-in with no robots.txt of its own.
 */
export async function mayAskSite(
  db: Database,
  reader: HeldReader,
  fetchRobots: RobotsFetcher | null,
  now = Date.now()
): Promise<Leave> {
  const verdict = changeHold(db, reader, (h) => {
    const waiting =
      h.silentRuns >= SILENT_RUNS && h.silentAt !== null && now - h.silentAt < SILENT_WAIT_MS;
    if (h.stopped || (h.nextTryAt !== null ? now < h.nextTryAt : waiting)) {
      return { hold: null, result: { ask: false, robotsDue: false } };
    }
    const trying = h.nextTryAt !== null;
    return {
      hold: trying ? { ...h, nextTryAt: now + PAUSE_MS } : null,
      result: { ask: true, robotsDue: trying || now >= h.robotsDueAt },
    };
  });
  if (!verdict.ask) return "held";
  if (!verdict.robotsDue || !fetchRobots) return "ask";

  const site = READER_SITES[reader];
  const sentAt = Date.now();
  /** The caller's clock at the answer: `now` was when the file was asked for. */
  const refusedNow = (refusal: SiteRefusedError) =>
    recordRefusal(db, reader, refusal, now + (Date.now() - sentAt), now);
  let robots: string | null;
  try {
    robots = await fetchRobots(site.origin, site.userAgent);
  } catch (err) {
    if (!(err instanceof SiteRefusedError)) throw err;
    refusedNow(err);
    return "refused";
  }
  const barred = changeHold(db, reader, (h) => {
    // Not learned this time: the last rules read stand, and it is asked again
    // soon. RFC 9309 would have a crawler wait while the file fails to load;
    // we go on, since a flight-data host may never serve one, and no rule of
    // the site's says no.
    const robotsBarred =
      robots === null ? h.robotsBarred : !robotsAllow(robots, site.userAgent, site.path);
    const robotsDueAt = now + (robots === null ? ROBOTS_RETRY_MS : ROBOTS_EVERY_MS);
    return { hold: { ...h, robotsBarred, robotsDueAt }, result: robotsBarred };
  });
  if (!barred) {
    info(
      `reader-hold: ${reader}: ${site.origin}/robots.txt ${robots === null ? "could not be read; going on" : robots === "" ? "has no rules" : `allows ${site.path}`}`
    );
    return "ask";
  }
  // A held try that couldn't read the file again is no second refusal.
  if (robots === null) return "held";
  refusedNow(new SiteRefusedError("robots", `${site.origin}/robots.txt bars ${site.path}`));
  return "refused";
}

/** The site refused the reader: pause it, or stop it for good. `askedAt`: when
 * the refused request was made. One made before the last refusal was recorded
 * (two processes in a deploy) is the same refusal, and isn't counted twice. */
export function recordRefusal(
  db: Database,
  reader: HeldReader,
  refusal: SiteRefusedError,
  now = Date.now(),
  askedAt = now
): void {
  const pauseMs = Math.min(Math.max(PAUSE_MS, refusal.retryAfterMs ?? 0), PAUSE_MAX_MS);
  const held = changeHold(db, reader, (h) => {
    if (h.refusedAt !== null && askedAt <= h.refusedAt) return { hold: null, result: null };
    const goingOn =
      h.nextTryAt !== null || (h.resumedAt !== null && now - h.resumedAt < READING_AGAIN_MS);
    const refusals = goingOn ? h.refusals + 1 : 1;
    const hold: HoldRow = {
      ...h,
      refusals,
      refusedAt: now,
      reason: refusal.reason,
      ...NO_SILENCE,
      nextTryAt: now + pauseMs,
      stopped: refusals >= REFUSALS_BEFORE_STOP,
    };
    return { hold, result: hold };
  });
  if (!held) return;
  const what = `reader-hold: ${reader}: ${refusal.message}; refusal ${held.refusals} of ${REFUSALS_BEFORE_STOP}`;
  if (held.stopped) {
    logError(
      `${what}: stopped for good, no further requests until a person runs "bun run reader-hold clear ${reader}"`
    );
  } else {
    warn(`${what}: no requests before ${stamp(now + pauseMs)}, then one try`);
  }
  emitHold(db, reader);
}

/** The site answered a request made at `askedAt`: a held reader reads again,
 * unless it was refused since that request was made. `whole` false: the read
 * has more to ask, and one that is then broken off again pauses a reader that
 * silence had paused at once. */
export function recordAnswer(
  db: Database,
  reader: HeldReader,
  askedAt: number,
  now = Date.now(),
  whole = true
): void {
  const back = changeHold(db, reader, (h) => {
    if (h.stopped || h.robotsBarred || (h.refusedAt !== null && askedAt <= h.refusedAt)) {
      return { hold: null, result: false };
    }
    if (h.nextTryAt === null) {
      const clears = whole && h.silentRuns > 0;
      return { hold: clears ? { ...h, ...NO_SILENCE } : null, result: false };
    }
    const silence = whole
      ? NO_SILENCE
      : { silentRuns: Math.min(h.silentRuns, SILENT_RUNS - 1), silentFor: [] };
    return { hold: { ...h, ...silence, nextTryAt: null, resumedAt: now }, result: true };
  });
  if (!back) return;
  info(`reader-hold: ${reader}: the site answered; reading again`);
  emitHold(db, reader);
}

/** The site left a whole read unanswered, or broke it off. Enough of them in a
 * row pause the reader; a held one is already down to its try a day.
 * `askedFor`: the one thing the read asked for. The same one failing again and
 * again may be that thing's own fault, so it counts once. */
export function recordSilentRun(
  db: Database,
  reader: HeldReader,
  now = Date.now(),
  askedFor?: string
): void {
  const paused = changeHold(db, reader, (h) => {
    if (h.stopped || h.nextTryAt !== null) return { hold: null, result: false };
    const again = askedFor !== undefined && h.silentFor.includes(askedFor);
    const silentRuns = h.silentRuns + (again ? 0 : 1);
    const silentSince = h.silentSince ?? now;
    const pause = silentRuns >= SILENT_RUNS && now - silentSince >= SILENT_FOR_MS;
    // Refusals before a whole day of reading are another row's.
    const over = h.resumedAt === null || now - h.resumedAt >= READING_AGAIN_MS;
    const hold: HoldRow = {
      ...h,
      silentRuns,
      silentSince,
      silentAt: now,
      silentFor: askedFor === undefined || again ? h.silentFor : [...h.silentFor, askedFor],
      refusals: over ? 0 : h.refusals,
      nextTryAt: pause ? now + PAUSE_MS : null,
    };
    return { hold, result: pause };
  });
  if (!paused) return;
  warn(
    `reader-hold: ${reader}: the site left its reads unanswered or broke them off, ${SILENT_RUNS} or more in a row over ${SILENT_FOR_MS / HOUR_MS} hours, which may be a refusal: no requests before ${stamp(now + PAUSE_MS)}, then one try a day`
  );
  emitHold(db, reader);
}

/** A person's word that the reader may ask again. */
export function clearHold(db: Database, reader: HeldReader): void {
  changeHold(db, reader, () => ({ hold: FRESH, result: null }));
}

const HOLD_VALUE: Readonly<Record<ReaderState, number>> = { reading: 0, paused: 1, stopped: 2 };

function emitHold(db: Database, reader: HeldReader): void {
  const { state, silentRuns, reason } = readerStatus(db, reader);
  const why = silentRuns >= SILENT_RUNS ? "silence" : reason;
  metrics.gauge(GAUGES.SOURCE_HOLD, HOLD_VALUE[state], {
    source: reader,
    reason: state === "reading" ? "none" : (why ?? "none"),
    airline: normalizeAirlineTag(READER_SITES[reader].airline),
  });
}

/** Every reader's state, sampled by the source-health sweep. */
export function emitReaderHolds(db: Database): void {
  for (const reader of Object.keys(READER_SITES) as HeldReader[]) {
    emitHold(db, reader);
  }
}
