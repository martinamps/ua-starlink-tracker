/**
 * Keeps the trust list of Cloudflare's edge ranges (server/cloudflare-ranges.ts)
 * up to date without a deploy. Twice a day it reads Cloudflare's published
 * list, adds any range that passes the rule there, and stores the additions
 * in `meta`, so a restart trusts them from boot. A failed or refused read
 * changes nothing: the list held stays, the failure is counted
 * (source.failure, source.hours_since_success) and logged, and the next
 * hourly pass tries again.
 *
 * Every pass, due or not, first takes in the stored row, so a process trusts
 * what another one's read added (a deploy's overlap) and drops what a person
 * removed from the row by hand, within the hour and without a restart. Then
 * it gauges the held list against the last good read, so a range the rule
 * left out (or Cloudflare dropped) stays visible until a person settles it.
 */

import type { Database } from "bun:sqlite";
import { getMeta, setMeta } from "../database/database";
import { failureKindOf, recordSourceFailure, recordSourceSuccess } from "../database/source-health";
import { withSpan } from "../observability";
import { COUNTERS, GAUGES, metrics, normalizeRangeDrift } from "../observability/metrics";
import {
  BUILT_IN_CLOUDFLARE_RANGES,
  addedCloudflareRanges,
  adoptCloudflareRanges,
  cloudflareDrift,
  parseCloudflareAnswer,
  reviewCloudflareRead,
} from "../server/cloudflare-ranges";
import { type JobClock, type JobHandle, startJob } from "../utils/job-runner";
import { info, error as logError, warn } from "../utils/logger";

const CLOUDFLARE_IPS_URL = "https://api.cloudflare.com/client/v4/ips";
const USER_AGENT =
  "ua-starlink-tracker (+https://unitedstarlinktracker.com; https://github.com/martinamps/ua-starlink-tracker)";
const META_KEY = "cloudflare_ranges";
const META_SCOPE = "ALL";
const HOUR_MS = 3600 * 1000;
/** A good read older than this is due again; a failed one is retried at the
 * next hourly pass. */
const READ_EVERY_MS = 12 * HOUR_MS;
const MAX_BODY_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 15_000;

export interface StoredCloudflareRanges {
  /** Ranges held beyond the built-in list. */
  added: string[];
  /** Cloudflare's whole list at the last good read. */
  published: string[];
  etag: string | null;
  /** Epoch ms of the last good read. */
  readAt: number | null;
}

type RowState = "ok" | "absent" | "unreadable";

function readRow(db: Database): { stored: StoredCloudflareRanges; state: RowState } {
  const empty = { added: [], published: [], etag: null, readAt: null };
  const raw = getMeta(db, META_KEY, META_SCOPE);
  if (!raw) return { stored: empty, state: "absent" };
  try {
    const o = JSON.parse(raw) as Partial<StoredCloudflareRanges> | null;
    if (!o || !Array.isArray(o.added)) return { stored: empty, state: "unreadable" };
    const strings = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    return {
      stored: {
        added: strings(o.added),
        published: strings(o.published),
        etag: typeof o.etag === "string" ? o.etag : null,
        readAt: typeof o.readAt === "number" ? o.readAt : null,
      },
      state: "ok",
    };
  } catch {
    return { stored: empty, state: "unreadable" };
  }
}

export function readStoredRanges(db: Database): StoredCloudflareRanges {
  return readRow(db).stored;
}

/** At boot: trust what earlier reads added. Each entry is checked again. */
export function loadStoredCloudflareRanges(db: Database): readonly string[] {
  try {
    return adoptCloudflareRanges(readStoredRanges(db).added);
  } catch (err) {
    logError("cloudflare-ranges: stored list unreadable; built-in list only", err);
    return adoptCloudflareRanges([]);
  }
}

export type FetchCloudflareList = () => Promise<string>;

export interface CloudflareReadOptions {
  /** Stand-ins only: tests point the read at a local server or a fake fetch. */
  url?: string;
  timeoutMs?: number;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}

/** The real read. The answer is believed only as Cloudflare's own over TLS,
 * so a redirect is refused (it could lead to a plain address or another
 * host), and a body is read no further than the size limit. */
export async function fetchCloudflareList(opts: CloudflareReadOptions = {}): Promise<string> {
  const res = await (opts.fetchImpl ?? fetch)(opts.url ?? CLOUDFLARE_IPS_URL, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(opts.timeoutMs ?? FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`the list answered HTTP ${res.status}`);
  }
  return readCapped(res, MAX_BODY_BYTES);
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`the list declared ${declared} bytes, more than ${maxBytes}`);
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`the list ran past ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export type CloudflareSyncOutcome = "success" | "refused" | "error" | "not_due";

export interface CloudflareSyncResult {
  outcome: CloudflareSyncOutcome;
  /** Ranges this run added. */
  adding: string[];
  missing: number;
  unpublished: number;
}

function emitGauges(published: readonly string[]): { missing: number; unpublished: number } {
  const held = BUILT_IN_CLOUDFLARE_RANGES.length + addedCloudflareRanges().length;
  metrics.gauge(GAUGES.CLOUDFLARE_RANGES_HELD, held, { airline: "all" });
  // Before any good read there is nothing to compare against.
  if (published.length === 0) return { missing: 0, unpublished: 0 };
  const drift = cloudflareDrift(published);
  for (const kind of ["missing", "unpublished"] as const) {
    metrics.gauge(GAUGES.CLOUDFLARE_RANGES_DIFFER, drift[kind], {
      kind: normalizeRangeDrift(kind),
      airline: "all",
    });
  }
  return drift;
}

/**
 * Trust exactly what the stored row holds, checked by the rule again: the
 * row is what every process shares, and the only place a range is removed.
 * A row that is missing or unreadable changes nothing here: dropping every
 * added range on a bad edit would put their visitors behind one count, and
 * past 4 held no read could add them back. The next good read rewrites it.
 */
function takeInStored(db: Database): StoredCloudflareRanges {
  const { stored, state } = readRow(db);
  if (state === "unreadable") {
    logError("cloudflare-ranges: stored list unreadable; the list held stays");
  }
  if (state !== "ok") return stored;
  const before = addedCloudflareRanges();
  const kept = adoptCloudflareRanges(stored.added);
  const gained = kept.filter((cidr) => !before.includes(cidr));
  const lost = before.filter((cidr) => !kept.includes(cidr));
  if (gained.length > 0 || lost.length > 0) {
    info(
      `cloudflare-ranges: took in the stored list; trusting ${gained.join(", ") || "nothing new"}, no longer trusting ${lost.join(", ") || "nothing"}`
    );
  }
  return stored;
}

/**
 * One pass: take in the stored row, read Cloudflare's list if a good read is
 * due, add what passes the rule, and gauge the held list against the last
 * good read.
 */
export async function runCloudflareRangesSync(
  db: Database,
  opts: { fetchList?: FetchCloudflareList; now?: number; force?: boolean } = {}
): Promise<CloudflareSyncResult> {
  const now = opts.now ?? Date.now();
  const stored = takeInStored(db);
  const due = opts.force || stored.readAt === null || now - stored.readAt >= READ_EVERY_MS;
  if (!due) return { outcome: "not_due", adding: [], ...emitGauges(stored.published) };

  return withSpan("scraper.cloudflare_ranges", async (span) => {
    span.setTag("job.type", "background");
    let body: string;
    try {
      body = await (opts.fetchList ?? fetchCloudflareList)();
    } catch (err) {
      logError("cloudflare-ranges: read failed; the list held stays", err);
      recordSourceFailure(db, "cloudflare_ranges", META_SCOPE, failureKindOf(err), now);
      span.setTag("error", true);
      return { outcome: "error", adding: [], ...emitGauges(stored.published) };
    }

    const refuse = (why: string): CloudflareSyncResult => {
      logError(`cloudflare-ranges: read refused (${why}); the list held stays`);
      recordSourceFailure(db, "cloudflare_ranges", META_SCOPE, "refused", now);
      return { outcome: "refused", adding: [], ...emitGauges(stored.published) };
    };
    const read = parseCloudflareAnswer(body);
    if ("refused" in read) return refuse(read.refused);
    const published = [...read.ipv4, ...read.ipv6].map((cidr) => cidr.trim());
    // The row again, in the same write: a person's removal, or another
    // process's read, during the fetch is kept, not written over.
    const review = db
      .transaction(() => {
        takeInStored(db);
        const r = reviewCloudflareRead(read, addedCloudflareRanges());
        if (r.refused) return r;
        adoptCloudflareRanges(r.added);
        setMeta(
          db,
          META_KEY,
          JSON.stringify({ added: r.added, published, etag: read.etag, readAt: now }),
          META_SCOPE
        );
        return r;
      })
      .immediate();
    if (review.refused) return refuse(review.refused);

    recordSourceSuccess(db, "cloudflare_ranges", META_SCOPE, now);
    for (const cidr of review.adding) {
      metrics.increment(COUNTERS.CLOUDFLARE_RANGE_ADDED, { airline: "all" });
      warn(`cloudflare-ranges: added ${cidr} from Cloudflare's published list`);
    }
    for (const { cidr, why } of review.leftOut) {
      logError(
        `cloudflare-ranges: Cloudflare lists ${cidr}, left out (${why}); add it by hand if it is right`
      );
    }
    const drift = emitGauges(published);
    info(
      `cloudflare-ranges: read ${published.length} ranges (etag ${read.etag ?? "none"}); ${review.adding.length} added, ${review.added.length} held beyond the built-in list`
    );
    return { outcome: "success", adding: review.adding, ...drift };
  });
}

export function startCloudflareRangesJob(
  db: Database,
  opts: { clock?: JobClock; fetchList?: FetchCloudflareList } = {}
): JobHandle {
  return startJob({
    name: "cloudflare_ranges",
    intervalMs: HOUR_MS,
    initialDelayMs: 90 * 1000,
    clock: opts.clock,
    run: async () => {
      await runCloudflareRangesSync(db, { fetchList: opts.fetchList, now: opts.clock?.now() });
    },
  });
}
