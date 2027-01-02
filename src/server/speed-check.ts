/**
 * "Test my Wi-Fi speed" in the onboard banner: a passenger on a Starlink
 * connection taps it, their browser times a few small requests and one
 * download from us, shows them the result, and posts it here. Nothing runs
 * without the tap.
 *
 * Three addresses, all riding the /static family (and so its `route` tag),
 * like the taps beside them: the tag budget has no room for a route of its own.
 *
 * - GET /static/speed/ping: an empty 204, timed for the round trip.
 * - GET /static/speed/down: SPEED_PAYLOAD_BYTES of random bytes made once at
 *   the first ask and held in memory, never cached by anyone, with a one-use
 *   token in a header.
 * - POST /static/speed/sample: the result, with that token.
 *
 * Who is answered. Only the banner's own audience (United's site, from an
 * address in Starlink's published list: isPassengerVerifyAudience), and only
 * requests with our page's browser headers (fromOurPageInABrowser). Everyone
 * else gets what the static directory gives a path it doesn't hold: the
 * not-found page, and no bytes of the payload. Crawlers and other sites'
 * pages are kept out that way; a script on a Starlink connection that writes
 * those headers is not, so the limits below are what bound it.
 *
 * What bounds the cost and the table. Limits count per connection
 * (networkOf: an IPv6 /56, or an IPv4 address). A payload goes to one
 * connection DOWNLOADS_PER_ADDRESS_PER_HOUR times an hour and to everyone
 * together DOWNLOADS_PER_HOUR times; a result is taken only with the token
 * of a payload that same connection fetched in the last SPEED_TOKEN_LIFE_MS,
 * once; a plane keeps SAMPLES_PER_PLANE_PER_DAY results a day and the site
 * SAMPLES_PER_DAY (both counted in the table); a connection keeps
 * SAMPLES_PER_NETWORK_PER_DAY, counted in memory, so that one starts over at
 * every restart and the pages promise nothing of it; values no link can give
 * are turned away. The flight is the caller's word, the plane is not:
 * the server names it from that flight and our stored schedule
 * (onboardAnswer), as the banner's answer does, or, where that schedule holds
 * no leg of the flight then, later from our own flight log (speed-settle.ts).
 * The connection limits live in this process's memory under a key made at
 * start and never stored.
 *
 * What none of this proves is that a check came from on board: a home dish
 * is in the same address list, and the flight is typed. Nor can it tell
 * senders apart: one dish is two connections (its IPv4 address and its IPv6
 * /56), and nothing in one request ties the two together. So no figure is one
 * plane's (MIN_PLANES) or one day's (MIN_DAYS), and a figure's caveats say
 * plainly that a few senders could still sway it or make it up.
 *
 * No figure shows from today's check at all: see SPEED_FIGURES_FROM.
 */

import { createHmac, randomBytes } from "node:crypto";
import { normalizeAircraftType } from "../airlines/aircraft-families";
import { aircraftPageForFamily } from "../airlines/aircraft-pages";
import type { SiteConfig } from "../airlines/registry";
import {
  SPEED_DOWNLOAD_CAP_MS,
  SPEED_PATH,
  SPEED_PAYLOAD_BYTES,
  SPEED_PINGS,
  SPEED_TOKEN_HEADER,
  SPEED_WORDS,
  type SpeedKept,
} from "../client/speed-check";
import type { Database } from "../database/reader";
import {
  type DeviceClass,
  type SpeedOurAnswer,
  type SpeedStats,
  holdUnplacedFlight,
  planeSpeedSamplesSince,
  recordSpeedSample,
  speedSamplesSince,
  speedStats,
} from "../database/speed-samples";
import {
  COUNTERS,
  DISTRIBUTIONS,
  type SpeedCheckAction,
  type SpeedCheckOutcome,
  metrics,
  normalizeScopeTag,
} from "../observability/metrics";
import { dedupePrefix } from "../utils/ip-prefix";
import { error as logError } from "../utils/logger";
import { memo } from "../utils/ttl-cache";
import { capBucket } from "./client-ip";
import { type RequestContext, type ScopedReader, tenantConfig, tenantScope } from "./context";
import { onboardAnswer } from "./onboard-answer";
import { isPassengerVerifyAudience } from "./passenger-detect";
import { CACHE, empty, json, jsonError, methodNotAllowed, text } from "./respond";
import { fromOurPageInABrowser, shortBody } from "./share-tap";

export { SPEED_PAYLOAD_BYTES, SPEED_TOKEN_HEADER };

const SPEED_PREFIX = `${SPEED_PATH.join("/")}/`;
export const SPEED_PING_PATH = `${SPEED_PREFIX}${SPEED_WORDS.ping}`;
export const SPEED_DOWN_PATH = `${SPEED_PREFIX}${SPEED_WORDS.down}`;
export const SPEED_SAMPLE_PATH = `${SPEED_PREFIX}${SPEED_WORDS.sample}`;

/** Per connection (networkOf). */
export const DOWNLOADS_PER_ADDRESS_PER_HOUR = 6;
/** Every address together: at most 480 MiB an hour, far above a real hour. */
export const DOWNLOADS_PER_HOUR = 120;
/** A plane's results kept in a day, so no one flight fills its type's figure. */
export const SAMPLES_PER_PLANE_PER_DAY = 5;
/** A connection's (one plane's, or one home dish's) results kept in a day,
 * whatever flights it names. Held in memory under a salt made at start, as
 * the report dedupe's is, so it starts over at a restart: keeping it longer
 * would mean storing a key that, with the salt beside it, gives the address
 * back. */
export const SAMPLES_PER_NETWORK_PER_DAY = 5;
export const SAMPLES_PER_DAY = 300;
/** The report sweep (server.ts) drops rows older than this, and the oldest
 * past MAX_SPEED_SAMPLE_ROWS. The pages read only the last SPEED_WINDOW_DAYS. */
export const SPEED_KEEP_DAYS = 365;
export const MAX_SPEED_SAMPLE_ROWS = 110_000;
/** A token outlives the longest download by a minute. */
export const SPEED_TOKEN_LIFE_MS = SPEED_DOWNLOAD_CAP_MS + 60_000;

/**
 * When a check long enough to read the link's full speed went live, unix
 * seconds; null while there is none. Today's 4 MiB is over in under a second,
 * before a connection with a satellite's delay is up to speed, so its results
 * read far too low whatever their number. They are kept, and no page, feed or
 * answer shows a figure from them. The check that replaces it sets its own
 * start here, and only results from the next full hour on count (a row holds
 * its hour alone). Set it once that check is live, or safely later than its
 * deploy: short results stored after this time would count. The words that
 * say there is no figure go then: SPEED_CHECK_NOTICE.shown, speedAnswer and
 * the onboard box's lines after a check (src/client/speed-check.ts).
 */
export const SPEED_FIGURES_FROM: number | null = null;

/**
 * What the pages show from SPEED_FIGURES_FROM on. About 35 people a day open
 * United's site from a plane (25 Nov-8 Dec): too few for one plane ever to
 * gather a figure of its own, enough for a type or the airline. So a type's
 * medians show once it has TYPE_MIN_SAMPLES checks in the last
 * SPEED_WINDOW_DAYS, the airline's once it has FLEET_MIN_SAMPLES, either only
 * from MIN_PLANES planes or more and on MIN_DAYS days or more, and never a
 * plane's.
 */
export const SPEED_WINDOW_DAYS = 30;
export const TYPE_MIN_SAMPLES = 20;
export const FLEET_MIN_SAMPLES = 100;
export const MIN_PLANES = 5;
export const MIN_DAYS = 3;

/** What a result must be to be kept. */
const SPEED_BOUNDS = {
  /** Under 64 KiB counted, the timing is noise. */
  minBytes: 64 * 1024,
  minMs: 20,
  /** Kbit/s: 600 Mbps, past what a whole Starlink plane shares. */
  maxKbps: 600_000,
  /** No satellite round trip is shorter than this. */
  minRttMs: 10,
  maxRttMs: 10_000,
} as const;

/** "a5f…", 32 hex characters. */
const TOKEN_RE = /^[0-9a-f]{32}$/;
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_ADDRESSES = 50_000;
const MAX_TOKENS = 5_000;
/** {"t":"<32>","f":"UA1234","b":4194304,"d":10000,"r":10000} is ~70 bytes. */
const MAX_BODY = 256;

/** The banner's promise: a held flight number is erased within this long of
 * the check that sent it, whether or not its plane was named. */
export const SPEED_HOLD_MAX_LIFE_SEC = 2 * 24 * 3600;
const SPEED_HOLD_DAYS_WORD = "two";
/** How long the settle pass (speed-settle.ts) looks for the plane of a check
 * stored with none: a leg flown at the check's time is in our flight log once
 * its plane's next schedule read or a lookup of the flight has run. A hold
 * past it is erased by the next sweep, which runs every
 * DEDUPE_KEY_SWEEP_INTERVAL_SEC and once at boot. One sweep may fail, so this
 * window plus two of that interval must fit inside SPEED_HOLD_MAX_LIFE_SEC; a
 * test holds it there, with two hours to spare for a late or slow sweep. */
export const SPEED_SETTLE_WINDOW_SEC = 34 * 3600;

/** Every column the banner's sentence names, in the words it names it. */
const DISCLOSED: Record<string, string> = {
  speeds: "the speeds measured",
  hour: "the hour",
  airline: "the airline",
  plane:
    "the plane our schedule has on the flight you sent (or, if it has none then, the one our flight records later show flew it), with its type and our record of its Wi-Fi",
  range: "that your connection is in Starlink's published range",
  device: "whether you're on a phone, tablet or computer",
  held: `The flight number is kept only when our schedule can't name your plane as you send: then it and the minute you sent it are held for at most ${SPEED_HOLD_DAYS_WORD} days to name the plane, and erased`,
};

/** Every column of speed_samples, and the phrase of the banner's sentence it
 * falls under (null: the row id). tests/speed-check.test.ts fails on a column
 * missing here and on a phrase the sentence drops. */
export const SPEED_COLUMN_DISCLOSURE: Record<string, string | null> = {
  id: null,
  measured_hour: DISCLOSED.hour,
  down_kbps: DISCLOSED.speeds,
  rtt_ms: DISCLOSED.speeds,
  down_bytes: DISCLOSED.speeds,
  down_ms: DISCLOSED.speeds,
  in_geofeed: DISCLOSED.range,
  device: DISCLOSED.device,
  airline: DISCLOSED.airline,
  tail_number: DISCLOSED.plane,
  aircraft_family: DISCLOSED.plane,
  our_answer: DISCLOSED.plane,
  settled_at: DISCLOSED.plane,
  settled_from: DISCLOSED.plane,
};

/** The same for speed_unplaced_flights, the hold on a check with no plane yet. */
export const SPEED_UNPLACED_DISCLOSURE: Record<string, string | null> = {
  sample_id: null,
  airline: DISCLOSED.airline,
  flight_number: DISCLOSED.held,
  sent_minute: DISCLOSED.held,
};

export const SPEED_CHECK_PRIVACY_NOTE = `A speed check keeps ${DISCLOSED.speeds}, ${DISCLOSED.hour}, ${DISCLOSED.airline}, ${DISCLOSED.plane}, ${DISCLOSED.range}, and ${DISCLOSED.device}. Never your address or anything else about your browser. ${DISCLOSED.held}.`;

/** The privacy note's gist, beside the button; the note itself is a tap away. */
export const SPEED_CHECK_KEEPS = "It never keeps your address.";

/** What the button does, said beside it before anyone taps. */
export const SPEED_CHECK_WHAT = `It runs only when you tap. It downloads about ${SPEED_PAYLOAD_BYTES / (1024 * 1024)} MB from our server and times ${SPEED_PINGS} small requests, in about ten seconds.`;

/** A coarse class from the agent string, which itself is read here and kept
 * nowhere. An iPad that asks for desktop pages says Macintosh, so counts as a
 * computer. */
export function deviceClass(agent: string | null): DeviceClass {
  const ua = agent ?? "";
  if (/iPad|Tablet|PlayBook|Silk|Kindle/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua)))
    return "tablet";
  if (/iPhone|iPod|Android|Windows Phone|Mobile/i.test(ua)) return "phone";
  if (/Macintosh|Windows NT|X11|CrOS|Linux/i.test(ua)) return "computer";
  return "other";
}

let payload: Blob | null = null;
/** Made once: random, so nothing on the way can shrink it. */
function payloadBlob(): Blob {
  payload ??= new Blob([randomBytes(SPEED_PAYLOAD_BYTES)]);
  return payload;
}

function count(
  scope: string,
  action: SpeedCheckAction,
  outcome: SpeedCheckOutcome,
  tied = false
): void {
  metrics.increment(COUNTERS.SPEED_CHECK, {
    airline: normalizeScopeTag(scope),
    action,
    outcome,
    tied: tied ? "yes" : "no",
  });
}

interface SampleBody {
  token: string;
  flight: string | null;
  bytes: number;
  ms: number;
  rttMs: number;
}

/** The posted result, or null for anything else. */
function parseSample(raw: string | null): SampleBody | null {
  if (!raw) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  const bytes = num(o.b);
  const ms = num(o.d);
  const rttMs = num(o.r);
  if (typeof o.t !== "string" || !TOKEN_RE.test(o.t)) return null;
  if (bytes === null || ms === null || rttMs === null) return null;
  const flight = typeof o.f === "string" && o.f.length <= 10 ? o.f : null;
  return { token: o.t, flight, bytes, ms, rttMs };
}

/** Whether a result is one a link could give, `heldMs` after its payload went out. */
function plausibleSample(s: SampleBody, heldMs: number): boolean {
  const b = SPEED_BOUNDS;
  if (s.bytes < b.minBytes || s.bytes > SPEED_PAYLOAD_BYTES) return false;
  // The download can't have taken longer than the token has been out.
  if (s.ms < b.minMs || s.ms > Math.min(SPEED_DOWNLOAD_CAP_MS + 2000, heldMs + 1000)) return false;
  if ((s.bytes * 8) / s.ms > b.maxKbps) return false;
  return s.rttMs >= b.minRttMs && s.rttMs <= b.maxRttMs;
}

const OUR_ANSWER = (has: boolean | null): SpeedOurAnswer =>
  has === true ? "yes" : has === false ? "no" : "unsaid";

/** The type pages' key for a plane, from our record of it. */
export function planeFamily(reader: ScopedReader, tail: string): string | null {
  const record = reader.getTailRecord(tail);
  const rawType = record?.fleet?.aircraft_type ?? record?.listing?.aircraft ?? null;
  return rawType ? normalizeAircraftType(rawType) : null;
}

/** One Starlink connection: an IPv6 /56, which one dish's clients share (a
 * plane's, or a home's), or an IPv4 address. A /64 known to be shared by
 * strangers stays one address, as capBucket keeps it. */
function networkOf(ip: string): string {
  const bucket = capBucket(ip);
  if (!bucket.startsWith("v6:") || bucket.endsWith("/128")) return bucket;
  return dedupePrefix(ip) ?? bucket;
}

/**
 * The /static/speed/ handler: a Response for the banner's audience, null for
 * anyone else (and for a path it doesn't know), so the static directory
 * answers as it always did.
 */
export function createSpeedCheckHandler(
  db: Database,
  clock: () => number = Date.now
): (ctx: RequestContext) => Promise<Response> | Response | null {
  const salt = randomBytes(32);
  const downloads = new Map<string, number[]>();
  const stored = new Map<string, number[]>();
  let everyone: number[] = [];
  const tokens = new Map<string, { at: number; key: string }>();
  let lastSweep = 0;

  const keyOf = (ctx: RequestContext) =>
    createHmac("sha256", salt)
      .update(networkOf(ctx.peerIp ?? ctx.ip))
      .digest("hex")
      .slice(0, 32);

  /** `key`'s times within `windowMs`, the oldest key making way for a new one. */
  function recent(map: Map<string, number[]>, key: string, now: number, windowMs: number) {
    const kept = (map.get(key) ?? []).filter((t) => now - t < windowMs);
    if (!map.has(key) && map.size >= MAX_ADDRESSES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    return kept;
  }

  function sweep(now: number): void {
    if (now - lastSweep < 10 * 60 * 1000) return;
    lastSweep = now;
    for (const [map, windowMs] of [
      [downloads, HOUR_MS],
      [stored, DAY_MS],
    ] as const) {
      for (const [k, ts] of map) {
        const kept = ts.filter((t) => now - t < windowMs);
        if (kept.length === 0) map.delete(k);
        else map.set(k, kept);
      }
    }
    for (const [t, held] of tokens) if (now - held.at > SPEED_TOKEN_LIFE_MS) tokens.delete(t);
  }

  function download(ctx: RequestContext, scope: string): Response {
    const now = clock();
    sweep(now);
    const key = keyOf(ctx);
    const mine = recent(downloads, key, now, HOUR_MS);
    everyone = everyone.filter((t) => now - t < HOUR_MS);
    if (mine.length >= DOWNLOADS_PER_ADDRESS_PER_HOUR || everyone.length >= DOWNLOADS_PER_HOUR) {
      count(scope, "download", "limited");
      return jsonError(429, "speed check limit reached", {
        cache: CACHE.noStore,
        headers: { "Retry-After": "3600" },
      });
    }
    mine.push(now);
    downloads.set(key, mine);
    everyone.push(now);
    if (tokens.size >= MAX_TOKENS) {
      const oldest = tokens.keys().next().value;
      if (oldest !== undefined) tokens.delete(oldest);
    }
    const token = randomBytes(16).toString("hex");
    tokens.set(token, { at: now, key });
    count(scope, "download", "served");
    return text(payloadBlob(), "application/octet-stream", {
      cache: CACHE.noStoreNoTransform,
      headers: { [SPEED_TOKEN_HEADER]: token },
    });
  }

  async function sample(ctx: RequestContext, scope: string): Promise<Response> {
    const now = clock();
    const kept = (k: SpeedKept = { recorded: false, counts: false, type: false }) =>
      json(k, { cache: CACHE.noStore });
    const body = parseSample(await shortBody(ctx.req, MAX_BODY));
    if (!body) {
      count(scope, "sample", "invalid");
      return kept();
    }
    const key = keyOf(ctx);
    const held = tokens.get(body.token);
    // One result per payload, from the connection that fetched it.
    if (!held || held.key !== key || now - held.at > SPEED_TOKEN_LIFE_MS) {
      count(scope, "sample", "expired");
      return kept();
    }
    tokens.delete(body.token);
    if (!plausibleSample(body, now - held.at)) {
      count(scope, "sample", "invalid");
      return kept();
    }
    const cfg = tenantConfig(ctx.tenant);
    if (!cfg) {
      count(scope, "sample", "error");
      return kept();
    }
    const nowSec = Math.floor(now / 1000);
    try {
      const answer = body.flight
        ? onboardAnswer(cfg, ctx.site, ctx.reader, body.flight, nowSec)
        : null;
      const tail = answer?.status === "plane" ? answer.tail : null;
      const family = tail ? planeFamily(ctx.reader, tail) : null;
      const ourAnswer: SpeedOurAnswer = tail ? OUR_ANSWER(answer?.has_starlink ?? null) : "none";
      // A number we read but hold no leg of now (or only a stale one) may be
      // in our flight log once the plane's next read or a lookup has run.
      const heldFlight =
        !tail && answer?.flight && (answer.status === "none" || answer.status === "stale")
          ? answer.flight
          : null;
      const counts = tail !== null && ourAnswer === "yes";
      const mine = recent(stored, key, now, DAY_MS);
      const daySince = nowSec - 86400;
      if (
        mine.length >= SAMPLES_PER_NETWORK_PER_DAY ||
        speedSamplesSince(db, cfg.code, daySince) >= SAMPLES_PER_DAY ||
        (tail && planeSpeedSamplesSince(db, cfg.code, tail, daySince) >= SAMPLES_PER_PLANE_PER_DAY)
      ) {
        count(scope, "sample", "full", counts);
        return kept();
      }
      const downKbps = (body.bytes * 8) / body.ms;
      const device = deviceClass(ctx.req.headers.get("user-agent"));
      const store = db.transaction(() => {
        const id = recordSpeedSample(
          db,
          {
            airline: cfg.code,
            tail,
            family,
            ourAnswer,
            inGeofeed: true,
            device,
            downKbps,
            rttMs: body.rttMs,
            downBytes: body.bytes,
            downMs: body.ms,
          },
          nowSec
        );
        if (heldFlight) holdUnplacedFlight(db, id, cfg.code, heldFlight, nowSec);
      });
      store();
      mine.push(now);
      stored.set(key, mine);
      count(scope, "sample", "stored", counts);
      const tags = { airline: normalizeScopeTag(scope), tied: counts ? "yes" : "no" };
      metrics.distribution(DISTRIBUTIONS.SPEED_CHECK_DOWN_MBPS, downKbps / 1000, tags);
      metrics.distribution(DISTRIBUTIONS.SPEED_CHECK_RTT_MS, body.rttMs, tags);
      return kept({
        recorded: true,
        counts,
        type: counts && family !== null && aircraftPageForFamily(cfg.code, family) !== null,
        ...(heldFlight ? { later: true as const } : {}),
      });
    } catch (err) {
      logError("speed check not stored", err);
      count(scope, "sample", "error");
      return kept();
    }
  }

  return (ctx) => {
    const path = ctx.url.pathname;
    if (!path.startsWith(SPEED_PREFIX)) return null;
    if (path !== SPEED_PING_PATH && path !== SPEED_DOWN_PATH && path !== SPEED_SAMPLE_PATH) {
      return null;
    }
    if (
      !tenantConfig(ctx.tenant) ||
      !isPassengerVerifyAudience(ctx.onStarlinkIp, ctx.site.scope) ||
      !fromOurPageInABrowser(ctx.req, ctx.url)
    ) {
      return null;
    }
    const scope = tenantScope(ctx.tenant);
    const method = ctx.req.method;
    if (path === SPEED_SAMPLE_PATH) {
      return method === "POST" ? sample(ctx, scope) : methodNotAllowed(["POST"]);
    }
    if (method !== "GET") return methodNotAllowed(["GET"]);
    if (path === SPEED_PING_PATH) return empty(204, { "Cache-Control": CACHE.noStore });
    return download(ctx, scope);
  };
}

/** A shown figure: medians with the count and dates behind them. */
export interface SpeedFigure {
  samples: number;
  planes: number;
  downMbps: number;
  rttMs: number;
  /** First and last check's day, unix seconds. */
  from: number;
  to: number;
}

/** The stats as a figure, or null below `min` checks, MIN_PLANES planes or MIN_DAYS days. */
export function speedFigure(stats: SpeedStats | null, min: number): SpeedFigure | null {
  if (!stats || stats.samples < min || stats.planes < MIN_PLANES || stats.days < MIN_DAYS) {
    return null;
  }
  return {
    samples: stats.samples,
    planes: stats.planes,
    downMbps: stats.downKbps / 1000,
    rttMs: stats.rttMs,
    from: stats.firstHour,
    to: stats.lastHour,
  };
}

/** How far the airline's checks are toward its gates, figure or not. */
export interface SpeedProgress {
  samples: number;
  planes: number;
  days: number;
}

export interface SpeedFigures {
  /** One aircraft type's figure (a normalizeAircraftType family), or null. */
  forType(airline: string, family: string): SpeedFigure | null;
  /** The whole airline's, or null. */
  forAirline(airline: string): SpeedFigure | null;
  /** The airline's counted checks in the window, below the gates too: what
   * the onboard box shows a passenger before the figure exists. Null where
   * the table can't be read. */
  progress(airline: string): SpeedProgress | null;
}

/** Read through a ten-minute memo; a database without the table (a snapshot
 * from before it) shows nothing. `from` is SPEED_FIGURES_FROM but in tests. */
export function createSpeedFigures(
  db: Database,
  now: () => number = Date.now,
  from: number | null = SPEED_FIGURES_FROM
): SpeedFigures {
  const cache = memo<SpeedFigure | null>({ ttlSec: 600, maxEntries: 200 });
  const sinceSec = () =>
    Math.max(
      Math.floor(now() / 1000) - SPEED_WINDOW_DAYS * 86400,
      Math.ceil((from ?? 0) / 3600) * 3600
    );
  const read = (key: string, airline: string, min: number, family?: string) =>
    cache(key, () => {
      if (from === null) return null;
      try {
        return speedFigure(speedStats(db, airline, sinceSec(), family), min);
      } catch {
        return null;
      }
    });
  const counts = memo<SpeedProgress | null>({ ttlSec: 600, maxEntries: 20 });
  return {
    forType: (airline, family) => read(`${airline}:${family}`, airline, TYPE_MIN_SAMPLES, family),
    forAirline: (airline) => read(airline, airline, FLEET_MIN_SAMPLES),
    progress: (airline) =>
      counts(airline, () => {
        try {
          const s = speedStats(db, airline, sinceSec());
          return { samples: s?.samples ?? 0, planes: s?.planes ?? 0, days: s?.days ?? 0 };
        } catch {
          return null;
        }
      }),
  };
}

/** The method page's account of the check, beside the onboard check's. */
export const SPEED_CHECK_NOTICE = {
  what: `The same box offers a speed check. ${SPEED_CHECK_WHAT} It measures the path from your device to our server, so a speed test run against a nearer server can read higher.`,
  kept: `${SPEED_CHECK_PRIVACY_NOTE} We keep at most ${SAMPLES_PER_PLANE_PER_DAY} results a day tied to one plane, and none for longer than a year.`,
  shown:
    "We publish no speed figure from these checks. The download is over too soon to reach the full speed of a satellite link, so a result can read much lower than the plane's Wi-Fi.",
} as const;

/** Where a figure links for the account above: the method page's section,
 * which it draws only where the check runs. */
export function speedMethodHref(site: SiteConfig): string | null {
  return site.features.methodologyPage && isPassengerVerifyAudience(true, site.scope)
    ? "/methodology#onboard-check"
    : null;
}
