/**
 * IndexNow: tells Bing-family engines which pages changed when a tail joins
 * the Starlink list, so they recrawl before the sitemap cycle.
 *
 * Only pages whose answer changed are submitted, never the sitemap and never
 * on a timer: the protocol asks for exactly that, and a host that pings
 * unchanged pages is treated as noise. Every submission is a background side
 * channel: it has a deadline, and a failure is logged and counted, never
 * thrown into the job that noticed the change.
 *
 * A new tail counts as announced for a site only once the engine accepted the
 * send. Until then it waits in the database (so a restart keeps it) and goes
 * out, whole and once, at the first later pass the site has room for. Only
 * when the whole does not fit may it go without summary pages that another
 * tail's accepted announcement named that UTC day (SendOptions.spare).
 * Nothing else may take that room while it waits: an edited page, a status
 * ping and a new page all hold back on a site a tail is waiting for, and a
 * ping or an edit goes only into the places tails have left them (yieldingRoom).
 *
 * A first-read count that is taken back is a correction, not a ping: the
 * engine holds a copy that says the plane is counted. The tail's own page
 * (it reads noindex now, and that is the news) goes into any free place
 * under the cap; the summary pages go into the places pings and edits share.
 * What has no place waits in the database and is tried again each pass until
 * an engine has accepted it. A count that flickers names a plane's pages at
 * most once in 24 hours.
 *
 * Every address is entered on a site's ledger before it is posted and reads
 * as not accepted until the engine's answer says it was (Ledger.missed), so
 * a second call, or a second process at a deploy, that looks while the POST
 * is in flight never takes a page for told that the engine then refuses.
 *
 * A rollout fact (src/airlines/rollout-facts.ts) that was added, edited or
 * replaced is news too, for the hub's /timeline and the pages that show it.
 * Facts live in code, so they change at a deploy: each pass compares them
 * with what was last recorded and queues the pages of what differs. The
 * first pass only records, so a deploy of this feature announces nothing.
 * A page that is new (its airline had no facts before) goes ahead of edits
 * and may use most of the room kept for tails; an edited page shares with
 * status pings the places not kept for tails, and no fact page is sent twice
 * in 24 hours.
 *
 * A fixed page (an entry of the sitemap's fixed list: /mcp, /how-to-check)
 * that a live site's sitemap gains is news once. Each pass compares the list
 * with the paths recorded for that site and queues what is new with the fact
 * pages, as a new page: one queue, so no page is told twice by two rules.
 * The first pass, and any pass that finds the record missing, empty or
 * unreadable, only records. A page that left and came back was recorded, so
 * it is not news again. Of several pages new at once the first few are told
 * and the rest only recorded. A new page stays on a list of its own until an
 * accepted send names it, so one that did not serve when it was checked is
 * checked again later, for as long as a page may wait.
 *
 * A flight page whose next plane on the same leg flipped between Starlink
 * and not (starlinkFlip in check-flight/answer-key.ts) is news for that page
 * alone. The hourly answer watcher hands those over; a first sighting, a new
 * plane with the same answer, a leg rotation, a lead that appears or goes,
 * verified ↔ likely, the usual band and the quiet note never reach here
 * (the last three still move the sitemap date). They go out in one small batch per pass, under a daily cap of
 * their own, at most once a day per page, so tails and facts keep all of
 * theirs.
 *
 * Off unless NODE_ENV=production with jobs enabled; INDEXNOW_DISABLED=1 (or
 * "true") turns it off there too, key file included.
 */

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { normalizeAircraftType } from "../airlines/aircraft-families";
import { aircraftPageForFamily, aircraftPagesFor } from "../airlines/aircraft-pages";
import {
  AIRLINES,
  type AirlineCode,
  type AirlineConfig,
  SITES,
  type SiteConfig,
  airlineSlug,
  enabledAirlines,
  isHubContent,
  siteForAirline,
} from "../airlines/registry";
import {
  AIRLINE_FACTS,
  type AirlineFactsEntry,
  ROLLOUT_TIMELINES,
  type RolloutTimeline,
  factHash,
} from "../airlines/rollout-facts";
import type { FlipSide } from "../components/check-flight/answer-key";
import { getEquippedTails, getMeta, getRecentInstalls, setMeta } from "../database/database";
import {
  COUNTERS,
  metrics,
  normalizeAirlineTag,
  normalizeScopeTag,
} from "../observability/metrics";
import { info, error as logError, warn } from "../utils/logger";

export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
/** Addresses one site may submit in any 24 hours. A day with several new
 * tails needs about a dozen; past this something is looping. */
export const DAILY_URL_CAP = 40;
/** The protocol's FAQ asks for at least ten minutes before the same address
 * is sent again. */
const RESUBMIT_GAP_SEC = 10 * 60;
const DAY_SEC = 24 * 3600;
/** Tail pages per site per event: a bulk import lists dozens at once, and the
 * summary pages already carry that news. */
const TAIL_PAGES_PER_EVENT = 5;
/** A tail this high in its airline's install log is on /newly-equipped and in
 * the feed on its own site and on the hub (whose per-airline share is larger). */
const INSTALL_LOG_DEPTH = 10;
const REQUEST_TIMEOUT_MS = 10_000;
const SELF_CHECK_TIMEOUT_MS = 10_000;
const DEFAULT_PAUSE_SEC = 3600;
/** A send that failed for any reason but a 429 quiets its site for the
 * resubmit gap, doubling with each failure in a row up to this. An outage
 * then costs a handful of tries a day instead of one every pass. */
const MAX_FAILURE_PAUSE_SEC = 6 * 3600;
/** A new tail waits this long at most for an accepted send. Past it the
 * sitemap and the engine's own crawl of the home page have told the news. */
export const WAITING_MAX_AGE_SEC = 7 * DAY_SEC;
/** Tails one airline may have waiting. One accepted send clears them all, so
 * only an outage during a bulk import gets near it; past it the newest are
 * not queued (the summary pages the others send carry them too). */
export const WAITING_MAX_TAILS = 50;
/** A taken-back tail's own page that did not answer 200 when it was checked
 * is checked again after this long, until WAITING_MAX_AGE_SEC from the
 * take-back: about 170 page renders at most for a page that never serves. */
export const TAKEN_BACK_RECHECK_SEC = 3600;

/** Fact pages one site sends in one pass. A deploy that touches many
 * airlines' facts goes out over a few passes instead of one burst. */
export const FACT_PAGES_PER_PASS = 10;
/** Places of the hub's daily cap that only a new tail's announcement may
 * take: five announcements of four addresses. An edited fact page or a
 * status ping never uses them: tails are the news only this job carries,
 * while a fact page also reaches the sitemap's lastmod and a ping names
 * pages a crawl finds. */
export const FACT_TAIL_RESERVE = 20;
/** The same on an airline's own site, where an announcement is six
 * addresses (the tail's own page and its type page with the four summary
 * pages): five of them. Edits and status pings share the other ten. On the
 * replay of 27 Nov to 1 Dec 2026 all nine announcements on United's site
 * then go at their first pass; with twenty one of 1 Dec's five waits 4.2
 * hours (tests/indexnow-replay.ts weighs 4, 10 and 20). */
export const OWN_SITE_TAIL_RESERVE = 30;
/** Room an edited fact page or a status ping leaves whatever tails have
 * used: one more announcement on the hub, which is five addresses at most. */
export const EDIT_TAIL_FLOOR = 5;
/** An edit, a ping or a new page holds back on a site while a new tail waits
 * for it, but only for a tail that has waited less than this: the ledger
 * turns over in a day, so a tail still waiting after one waits for something
 * other than room. */
const YIELD_TO_TAIL_SEC = DAY_SEC;

/** Room under the daily cap a new fact page leaves for new tails. A page no
 * engine has seen is this job's own news too, so it may use the rest of what
 * edits must leave; this much (two hub announcements) stays for tails, which
 * must never wait behind a page. */
export const NEW_PAGE_TAIL_RESERVE = 8;
/** What a fact page's room is worked out from. */
export interface FactRoomAsk {
  /** Addresses on the site's ledger (the last 24 hours), with those already
   * chosen for this send. */
  sent: number;
  /** Those of them that new tails' announcements put there. */
  tailSent: number;
  /** A new page, not an edit. */
  fresh: boolean;
  /** Seconds since the page's change was noticed. */
  waitedSec: number;
  /** The hub, not an airline's own site. */
  hub: boolean;
}

export interface YieldingRoomAsk {
  /** Addresses on the site's ledger (the last 24 hours), with those already
   * chosen for this send. */
  sent: number;
  /** Those of them that new tails' announcements put there. */
  tailSent: number;
  /** The hub, not an airline's own site. */
  hub: boolean;
}

/** Places an edited fact page or a status ping may still take under the
 * daily cap; none when ≤ 0. Together they hold at most what the site's cap
 * leaves after the places kept for tails, however few of those tails have
 * used: a tail that went takes none of their room, and they take none of
 * the room kept for the next one. Whatever tails have used they leave the
 * last EDIT_TAIL_FLOOR.
 *
 * A status ping once took any free place: on 1 Dec 2026 pings and the day's
 * edits held 37 of the 40 on United's site when its second new tail of the
 * day was counted, and three announcements waited there up to 5.7 hours. */
export function yieldingRoom({ sent, tailSent, hub }: YieldingRoomAsk): number {
  const share = DAILY_URL_CAP - (hub ? FACT_TAIL_RESERVE : OWN_SITE_TAIL_RESERVE);
  return Math.min(share - (sent - tailSent), DAILY_URL_CAP - EDIT_TAIL_FLOOR - sent);
}

/** Places a fact page may still take under the daily cap; none when ≤ 0. */
export function factPageRoom({ sent, tailSent, fresh, hub }: FactRoomAsk): number {
  if (fresh) return DAILY_URL_CAP - NEW_PAGE_TAIL_RESERVE - sent;
  return yieldingRoom({ sent, tailSent, hub });
}

/** Fact pages self-checked per pass at most: each is a page render, and one
 * that does not serve or index is dropped and frees its place for the next. */
const FACT_CHECKS_PER_PASS = 2 * FACT_PAGES_PER_PASS;
/** Fact pages one site may have waiting; past it the rest are left to the
 * sitemap. */
export const FACT_WAITING_MAX_PAGES = 60;

/** Fixed pages one site may gain in one look and have them told. A deploy
 * adds one or two; more at once is a record that lost its entries, and a
 * whole sitemap must never be announced: the first this many, in the
 * sitemap's own order, are told, and the rest are recorded and left to the
 * sitemap. On the replay of 30 Nov and 1 Dec 2026 up to four at once made no
 * tail's announcement later, and five made the hub's fourth tail of the day
 * wait an hour (tests/indexnow-replay.ts). */
export const FIXED_PAGES_PER_LOOK = 3;
/** A new fixed page that did not serve, 200 and indexable, when it was
 * checked is checked again after this long, until WAITING_MAX_AGE_SEC from
 * when it was listed: about 170 page renders at most for a page that never
 * serves. */
export const FIXED_PAGE_RECHECK_SEC = 3600;
/** A fixed page's path: the root or one segment. A flight, tail, type,
 * airport, route, airline or compare page has two or more, so none can be
 * queued as a fixed page whatever the list holds. */
const FIXED_PAGE_PATH = /^\/[a-z0-9-]*$/;

/** Flight pages one site may submit in any 24 hours, on a ledger of their
 * own. Engines take one or two URLs of a submission and leave the rest: of
 * the flight pages sent on fleet-discovery flips since 30 Oct, Bing fetched 1
 * in 16 within the hour, while it fetched the home page after most sends.
 * Each address sent counts against the engine's crawl of the site, so only
 * Starlink flips are sent, and few. Raise it only once a week of sends shows
 * Bing fetching more than 1 in 5 sent flight pages within the hour. Past it
 * the rest are left to the sitemap's lastmod, and a loop in the watcher costs
 * no more. */
export const FLIGHT_DAILY_CAP = 25;
/** Flight pages one site sends in one pass (the watcher runs hourly): the
 * day's cap goes out through the day, each pass's most telling turns first,
 * instead of in one burst at the first pass after the window rolls. */
export const FLIGHT_PAGES_PER_PASS = 5;
/** Flight pages self-checked per pass at most: each is a page render, and
 * one that no longer serves or indexes frees its place for the next. */
const FLIGHT_CHECKS_PER_PASS = 4 * FLIGHT_PAGES_PER_PASS;

/** The protocol's key alphabet and length. */
const KEY_SHAPE = /^[A-Za-z0-9-]{8,128}$/;

// Meta rows live under the hub scope: one key and one ledger per site, none
// of them an airline's.
const META_SCOPE = "ALL";
const KEY_META = "indexnowKey";
const sentMeta = (site: SiteConfig) => `indexnowSent:${site.key}`;
/** Per site: flight pages sent in the last 24 hours. Apart from sentMeta so
 * flight sends never spend the room kept for tails and facts. */
const flightSentMeta = (site: SiteConfig) => `indexnowFlightSent:${site.key}`;
/** Every tail the job has ever noticed on an airline's list: what "new" is
 * measured against. Not the same as announced: see WAITING_META. */
const ANNOUNCED_META = "indexnowAnnounced";
/** Per airline: noticed tails whose send a site has not accepted yet. */
const WAITING_META = "indexnowWaiting";
/** Per airline: first-read counts taken back whose pages wait to be told
 * (TakenBack[]). */
const TAKEN_BACK_META = "indexnowTakenBack";
/** Per airline: [tail, path, unix seconds] of every page an accepted send
 * told for a taken-back count in the last 24 hours. A row of its own: the
 * queue forgets an entry once it is told, and a count that flickers must
 * still find when its pages last went. */
const TAKEN_BACK_TOLD_META = "indexnowTakenBackTold";
/** The rollout facts as last recorded (FactPrints). */
const FACTS_META = "indexnowFacts";
/** Per site scope: fact pages, and new fixed pages, whose send has not been
 * accepted yet. */
const FACTS_WAITING_META = "indexnowFactsWaiting";
/** Per site: every fixed page its sitemap has ever listed, as a JSON array
 * of paths. What "a new page" is measured against. */
const fixedPagesMeta = (site: SiteConfig) => `indexnowFixedPages:${site.key}`;
/** Per site: the new fixed pages no accepted send has named yet (path →
 * FixedUntold). A row of its own, so a process running the build before it
 * can drop such a page from the shared queue and it is queued again. */
const fixedUntoldMeta = (site: SiteConfig) => `indexnowFixedUntold:${site.key}`;

type Env = Record<string, string | undefined>;

// An off switch that stays on for "true" fails in the direction nobody
// wants, so both spellings turn it off.
function switchedOff(env: Env): boolean {
  const value = env.INDEXNOW_DISABLED?.trim().toLowerCase();
  return value === "1" || value === "true";
}

/** Why an INDEXNOW_KEY is not a key, in words that never repeat it. */
function keyFault(value: string): string {
  if (/\s/.test(value)) return "it contains whitespace";
  if (value.length < 8) return "it is shorter than 8 characters";
  if (value.length > 128) return "it is longer than 128 characters";
  return "it has a character other than letters, digits and hyphens";
}

/** Submissions run only on the live server's own jobs. */
export function indexNowOn(env: Env = process.env): boolean {
  return env.NODE_ENV === "production" && env.DISABLE_JOBS !== "1" && !switchedOff(env);
}

/**
 * The key this server proves its hosts with, or null when there is none (or
 * the switch is off). INDEXNOW_KEY wins when set: engines have already
 * verified a deployment's existing key, and replacing it buys nothing.
 * Otherwise the key is the one this server made for itself (ensureIndexNowKey).
 * Read-only, so it is safe on a readonly handle.
 */
export function readIndexNowKey(db: Database, env: Env = process.env): string | null {
  if (switchedOff(env)) return null;
  const fromEnv = env.INDEXNOW_KEY;
  if (fromEnv && KEY_SHAPE.test(fromEnv)) return fromEnv;
  const stored = getMeta(db, KEY_META, META_SCOPE);
  return stored && KEY_SHAPE.test(stored) ? stored : null;
}

/** readIndexNowKey, making and storing a random key the first time. The key
 * never leaves the database and the key file: with it anyone could submit in
 * our hosts' name. */
export function ensureIndexNowKey(db: Database, env: Env = process.env): string | null {
  if (switchedOff(env)) return null;
  const fromEnv = env.INDEXNOW_KEY;
  if (fromEnv && !KEY_SHAPE.test(fromEnv)) {
    // Engines verified the deployment's key, not ours: say so once at boot
    // rather than let a typo quietly swap keys.
    warn(
      `IndexNow: INDEXNOW_KEY is set but is not a usable key (${keyFault(fromEnv)}); falling back to this server's own key, which the engines have not verified for these hosts`
    );
  }
  const existing = readIndexNowKey(db, env);
  if (existing) return existing;
  const key = crypto.randomUUID().replace(/-/g, "");
  setMeta(db, KEY_META, key, META_SCOPE);
  info("IndexNow: generated this server's key");
  return key;
}

/** The key file's body when `pathname` is its address, else null. */
export function indexNowKeyFile(key: string | null, pathname: string): string | null {
  return key && pathname === `/${key}.txt` ? key : null;
}

export type SubmitStatus = "success" | "rate_limited" | "timeout" | "error" | "shed" | "noop";

interface Ledger {
  /** [address, unix seconds] of every address sent in the last 24 hours. */
  sent: Array<[string, number]>;
  /** Unix seconds until which the site stays quiet: what the engine asked
   * after a 429, or our own back-off after a failed send. */
  pausedUntil?: number;
  /** Failed sends in a row (429s aside) since the last accepted one. */
  failures?: number;
  /** Entries of `sent` the engine has not accepted: a send that failed, and
   * one whose answer has not come yet (entered here with `sent`, taken off
   * when the engine accepts). They still spent their place under the cap,
   * but the engine was not told: no rule may take such a page for told. */
  missed?: Array<[string, number]>;
  /** Entries of `sent` that a new tail's announcement put there: the room
   * kept for tails is counted against these, so a tail that used its place
   * does not also take an edited page's. */
  tails?: Array<[string, number]>;
}

interface SendOptions {
  /** All of what is due or none of it: an announcement that only half fits
   * under the cap waits for room instead of being sent in pieces (but see
   * `spare`). */
  whole?: boolean;
  /** Paths left out when the engine was told of them in the last 24 hours. */
  oncePerDay?: readonly string[];
  /** A new tail's announcement: its addresses are entered as tail news. */
  tail?: boolean;
  /** Paths a whole send may go without when it does not fit: those an
   * accepted announcement of a new tail named earlier the same UTC day, the
   * last listed first, and only as many as it takes. Ten edits, a new page
   * and five announcements of six are 41, so the day's fifth new tail once
   * waited for a place to age out (4.1 hours on one replayed day) with its
   * own page untold. The engine was told of a spared page that day, after a
   * new tail, and is not told of it again for this one. */
  spare?: readonly string[];
  /** A status ping: it takes only the places pings and edits may (pingRoom),
   * what fits of it, and none while a new tail waits for the site. */
  yielding?: boolean;
  /** What the send is, for its log line ("new tail(s) N12345"). */
  what?: string;
}

/** The summary pages every status ping names. Several flips in a day would
 * name them each time; one recrawl a day shows the engine all of them. */
const PING_ONCE_PER_DAY = ["/", "/fleet"] as const;

/** The pages every new tail and every first-read count changes on a site,
 * whichever tail it is. */
const SUMMARY_PAGES = ["/", "/fleet", "/newly-equipped", "/feed.xml"] as const;
/** The pages a first-read count changes, as its status ping names them. */
const firstReadPages = (tail: string) => [...SUMMARY_PAGES, `/fleet/${tail}`];

type SendKind = "ping" | "fact" | "flight";

/** A first-read count that was taken back, until its pages are told. */
interface TakenBack {
  tail: string;
  /** Unix seconds when the count was taken back. */
  at: number;
  /** The pages no accepted send has named since, the tail's own first. */
  paths: string[];
  /** Unix seconds of the own page's last self-check that failed, if one did. */
  checked?: number;
}

/** A new fixed page waiting to be told. */
interface FixedUntold {
  /** Unix seconds when the sitemap was first seen listing it. */
  at: number;
  /** Unix seconds of its last self-check that failed, if one did. */
  checked?: number;
}

interface WaitingTail {
  tail: string;
  /** Unix seconds when the job first noticed it. */
  at: number;
  /** Keys of the sites that have not accepted its send yet. */
  sites: string[];
}

/** What one fact (or timeline line) tells about the pages it shows on. */
interface FactMark {
  /** It carries asOf, so the hub's /timeline lists it. */
  dated: boolean;
  /** The airline's type pages it shows on (aircraftPages; "*" = all). Empty
   * once superseded: type pages drop a replaced fact. */
  types: string[];
}

/** Group → fact hash → mark. A group is `facts:<trackedCode>:<slug>` for an
 * AIRLINE_FACTS entry (code empty when untracked) or `timeline:<code>` for an
 * airline's own /timeline. */
export type FactPrints = Record<string, Record<string, FactMark>>;

const hashOf = (value: unknown) =>
  createHash("sha1").update(JSON.stringify(value)).digest("hex").slice(0, 16);

/** The facts as they stand, one hash per fact (`factHash`, which leaves
 * `accessed` out: a re-read of an undated page changes nothing a reader sees). */
export function factPrints(
  entries: readonly AirlineFactsEntry[],
  timelines: Partial<Record<string, RolloutTimeline>>
): FactPrints {
  const prints: FactPrints = {};
  for (const entry of entries) {
    const group: Record<string, FactMark> = {};
    for (const fact of entry.facts) {
      group[factHash(fact)] = {
        dated: Boolean(fact.asOf),
        types: fact.superseded ? [] : [...(fact.aircraftPages ?? [])],
      };
    }
    prints[`facts:${entry.trackedCode ?? ""}:${entry.slug}`] = group;
  }
  for (const [code, timeline] of Object.entries(timelines)) {
    if (!timeline) continue;
    const group: Record<string, FactMark> = {};
    for (const line of [...timeline.milestones, ...timeline.targets]) {
      group[hashOf(line)] = { dated: true, types: [] };
    }
    prints[`timeline:${code}`] = group;
  }
  return prints;
}

interface FactChanges {
  /** The pages that changed, most read first. */
  paths: string[];
  /** Those of them that are new pages: the hub page of an airline that had
   * no facts recorded before. */
  fresh: Set<string>;
}

/** The pages that changed between two sets of prints, by site scope ("ALL"
 * for the hub, else the airline's code). */
function factChanges(before: FactPrints, after: FactPrints): Map<string, FactChanges> {
  const pages = new Map<string, Set<string>>();
  const fresh = new Set<string>();
  const add = (scope: string, path: string) => {
    if (!pages.has(scope)) pages.set(scope, new Set());
    pages.get(scope)?.add(path);
  };
  for (const group of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const was = before[group] ?? {};
    const is = after[group] ?? {};
    const changed = [
      ...Object.entries(was).filter(([h]) => !(h in is)),
      ...Object.entries(is).filter(([h]) => !(h in was)),
    ].map(([, mark]) => mark);
    if (changed.length === 0) continue;
    const [kind, code, slug] = group.split(":");
    if (kind === "timeline" && code) {
      add(code, "/timeline");
      continue;
    }
    if (kind !== "facts" || !slug) continue;
    const cfg = code ? AIRLINES[code] : undefined;
    if (code && !cfg) continue;
    // The hub lists an untracked airline always, a tracked one only when it
    // is hub content.
    if (!cfg || isHubContent(cfg)) {
      if (changed.some((m) => m.dated)) add(META_SCOPE, "/timeline");
      add(META_SCOPE, `/airlines/${slug}`);
      if (!(group in before)) fresh.add(`/airlines/${slug}`);
    }
    if (cfg) {
      for (const type of new Set(changed.flatMap((m) => m.types))) {
        const slugs = type === "*" ? aircraftPagesFor(cfg.code).map((d) => d.slug) : [type];
        for (const s of slugs) add(cfg.code, `/fleet/${s}`);
      }
    }
  }
  // /timeline first on the hub: it is the one page every dated change touches.
  return new Map(
    [...pages].map(([scope, set]) => [
      scope,
      {
        paths: [...set].sort((a, b) => Number(b === "/timeline") - Number(a === "/timeline")),
        fresh: scope === META_SCOPE ? fresh : new Set<string>(),
      },
    ])
  );
}

/** The pages that changed between two sets of prints, by site scope ("ALL"
 * for the hub, else the airline's code), most read first. */
export function factChangePages(before: FactPrints, after: FactPrints): Map<string, string[]> {
  return new Map([...factChanges(before, after)].map(([scope, c]) => [scope, c.paths]));
}

/** One fact page waiting for an accepted send. */
interface FactPage {
  path: string;
  /** Unix seconds when its latest change was noticed. */
  at: number;
  /** A new page, not an edit to one engines already hold. */
  fresh: boolean;
}

/** A scope's waiting fact pages as stored. `at` and `paths` are the whole
 * row as the build before per-page ages wrote it, and are still written, so
 * a row from either build is read by the other: a deploy or a revert keeps
 * the queue. */
interface StoredFactWaiting {
  /** Unix seconds of the oldest page's change. */
  at: number;
  /** In sending order: new pages, then edits, each oldest first. */
  paths: string[];
  /** Unix seconds of each page's own latest change; a page absent here
   * (a row from the earlier build) takes `at`. */
  ats?: Record<string, number>;
  /** The paths that are new pages. */
  fresh?: string[];
}

const newPagesFirst = (pages: FactPage[]) =>
  [...pages].sort((a, b) => Number(b.fresh) - Number(a.fresh));

export interface IndexNowDeps {
  db: Database;
  key: string;
  /** The app's own dispatch: a page is submitted only if we serve it, 200 and
   * indexable, at that moment. */
  dispatch: (req: Request) => Promise<Response>;
  endpoint?: string;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** The rollout facts and timelines, as deployed. Tests pass their own. */
  facts?: () => readonly AirlineFactsEntry[];
  timelines?: () => Partial<Record<string, RolloutTimeline>>;
  /** The fixed pages `site`'s sitemap lists now (App.fixedSitemapPages).
   * Absent: no page is ever news for being new. */
  fixedPages?: (site: SiteConfig) => readonly string[];
  /** The room rule for fact pages. Only a replay passes its own, to weigh
   * another rule on the same sends (tests/indexnow-replay.test.ts). */
  factRoom?: (ask: FactRoomAsk) => number;
  /** The room rule for status pings, and whether edits, pings and new pages
   * hold back on a site a new tail waits for (absent: they do). Only a
   * replay passes these, to set the rule before against this one. */
  pingRoom?: (ask: YieldingRoomAsk) => number;
  yieldToWaitingTails?: boolean;
  /** An announcement that does not fit whole waits, whatever it names (the
   * rule before summary pages could be spared). Only a replay passes it. */
  wholeAnnouncements?: boolean;
  /** What a taken-back count's home page and /fleet are held to. Absent
   * ("since"): they wait only for a send after the take-back, as its other
   * pages do. "daily": also not within 24 hours of any accepted send that
   * named them, the status ping's rule. Only a replay passes it
   * (tests/indexnow-replay.ts weighs both). */
  takeBackHomePages?: "since" | "daily";
  /** A taken-back count's summary pages take any free place under the cap,
   * while a new tail waits too (the rule before they were kept inside the
   * share). Only a replay passes it. */
  takeBackOutsideShare?: boolean;
}

export interface IndexNow {
  /** Submit `paths` of the airline's own live site. Never rejects. */
  submit(airline: AirlineCode, paths: string[]): Promise<SubmitStatus>;
  /** A first-read count of `tail` was taken back: submit its pages on the
   * airline's own live site, the tail's own page into any free place under
   * the cap, the summary pages into the places pings and edits share. What
   * does not go waits and is tried again by every announceNewTails until an
   * engine has accepted it. Never rejects. */
  takeBack(airline: AirlineCode, tail: string): Promise<SubmitStatus>;
  /** Submit the changed pages for every tail that joined a list since the
   * last call, and for every earlier one a site has not accepted yet; then
   * the pages of a taken-back count that still wait. Never rejects. */
  announceNewTails(): Promise<void>;
  /** Submit the pages of every rollout fact added, edited or replaced since
   * the last call, every fixed page a live site's sitemap gained since then,
   * and earlier ones not accepted yet. The first call only records the facts
   * and each site's fixed pages. Never rejects. */
  announceFactChanges(): Promise<void>;
  /** Submit the pages of `flightNumbers` on the airline's own site: flights
   * whose answer turned this pass, most telling first. At most
   * FLIGHT_PAGES_PER_PASS go, each page at most once a day, under
   * FLIGHT_DAILY_CAP; what does not fit is left to the sitemap, never
   * queued. `sides` names the side each flight's next plane is now on, for
   * the log line alone. Never rejects. */
  announceFlightChanges(
    airline: AirlineCode,
    flightNumbers: string[],
    sides?: Readonly<Record<string, FlipSide | null>>
  ): Promise<SubmitStatus>;
}

export function createIndexNow(deps: IndexNowDeps): IndexNow {
  const { db, key, dispatch } = deps;
  const endpoint = deps.endpoint ?? INDEXNOW_ENDPOINT;
  const doFetch = deps.fetch ?? fetch;
  const nowSec = () => Math.floor((deps.now?.() ?? Date.now()) / 1000);
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const factRoom = deps.factRoom ?? factPageRoom;
  const pingRoom = deps.pingRoom ?? yieldingRoom;
  const yieldToWaitingTails = deps.yieldToWaitingTails ?? true;

  function readLedger(site: SiteConfig, now: number): Ledger {
    try {
      const raw = JSON.parse(getMeta(db, sentMeta(site), META_SCOPE) ?? "{}") as Partial<Ledger>;
      const entries = (list: unknown) =>
        Array.isArray(list)
          ? list.filter(
              (e): e is [string, number] =>
                Array.isArray(e) &&
                typeof e[0] === "string" &&
                typeof e[1] === "number" &&
                now - e[1] < DAY_SEC
            )
          : [];
      const missed = entries(raw.missed);
      const tails = entries(raw.tails);
      return {
        sent: entries(raw.sent),
        ...(typeof raw.pausedUntil === "number" && raw.pausedUntil > now
          ? { pausedUntil: raw.pausedUntil }
          : {}),
        ...(typeof raw.failures === "number" && raw.failures > 0
          ? { failures: Math.floor(raw.failures) }
          : {}),
        ...(missed.length > 0 ? { missed } : {}),
        ...(tails.length > 0 ? { tails } : {}),
      };
    } catch {
      return { sent: [] };
    }
  }

  /** When the engine last accepted each address, within the ledger's day. */
  function acceptedAt(ledger: Ledger): Map<string, number> {
    const missed = new Set((ledger.missed ?? []).map(([a, at]) => `${at} ${a}`));
    const accepted = new Map<string, number>();
    for (const [a, at] of ledger.sent) {
      if (!missed.has(`${at} ${a}`) && at >= (accepted.get(a) ?? 0)) accepted.set(a, at);
    }
    return accepted;
  }

  const writeLedger = (site: SiteConfig, ledger: Ledger) =>
    setMeta(db, sentMeta(site), JSON.stringify(ledger), META_SCOPE);

  /** Enter `urlList` on `ledger` at `now` and write it, before the POST: a
   * send that fails still spent an attempt, so a retry stays inside the same
   * daily cap. Entered as not accepted: until `post` has the engine's yes,
   * another call that reads the ledger (the five-minute pass beside an
   * event's own call, the other process at a deploy) must not take these
   * pages for told. A take-back's whole queue was once dropped that way
   * while its POST was in flight, and the engine then refused it. */
  function enter(site: SiteConfig, ledger: Ledger, urlList: string[], now: number, tail = false) {
    const entered = urlList.map((a): [string, number] => [a, now]);
    ledger.sent.push(...entered);
    ledger.missed = [...(ledger.missed ?? []), ...entered];
    if (tail) ledger.tails = [...(ledger.tails ?? []), ...entered];
    writeLedger(site, ledger);
  }

  /** The site's own absolute address for `path`, or null when the path would
   * leave the site (a tail or slug is other people's text). */
  function addressOf(site: SiteConfig, path: string): string | null {
    if (!path.startsWith("/") || path.startsWith("//") || /[\s\\]/.test(path)) return null;
    const origin = `https://${site.canonicalHost}`;
    if (!URL.canParse(path, origin)) return null;
    const url = new URL(path, origin);
    return url.origin === origin && !url.search && !url.hash ? url.href : null;
  }

  /** `anyRobots`: a 200 is enough. Only for a page whose noindex is itself
   * the news (a tail whose count was taken back). */
  async function serves(site: SiteConfig, address: string, anyRobots = false): Promise<boolean> {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        dispatch(
          new Request(address, {
            headers: {
              host: site.canonicalHost,
              accept: "text/html,application/xhtml+xml,application/xml",
              "user-agent": "ua-starlink-tracker-indexnow-selfcheck (bot)",
            },
          })
        ),
        new Promise<null>((resolve) => {
          deadline = setTimeout(() => resolve(null), SELF_CHECK_TIMEOUT_MS);
        }),
      ]);
      if (!res || res.status !== 200) return false;
      if (anyRobots) return true;
      if (/noindex/i.test(res.headers.get("x-robots-tag") ?? "")) return false;
      if (!(res.headers.get("content-type") ?? "").includes("html")) return true;
      return !/<meta name="robots" content="[^"]*noindex/i.test(await res.text());
    } catch {
      return false;
    } finally {
      clearTimeout(deadline);
    }
  }

  /** How many addresses of which kind a send names, then the paths: for the
   * log line alone, so a send can be read back (an announcement that went
   * without a summary page shows as one), never for a metric tag. */
  function describe(airline: AirlineCode, urlList: string[]): string {
    let types = new Set<string>();
    try {
      types = new Set(aircraftPagesFor(airline).map((d) => `/fleet/${d.slug}`));
    } catch {
      // No type pages known for this scope.
    }
    const summary: readonly string[] = SUMMARY_PAGES;
    const paths = urlList.map((a) => new URL(a).pathname);
    const kinds = new Map<string, number>();
    for (const path of paths) {
      const kind = summary.includes(path)
        ? "summary"
        : types.has(path)
          ? "type"
          : path.startsWith("/fleet/")
            ? "tail"
            : path.startsWith("/airlines/")
              ? "airline"
              : "other";
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    }
    return `${[...kinds].map(([kind, n]) => `${n} ${kind}`).join(", ")} (${paths.join(", ")})`;
  }

  /** The vendor request counter for one kind of send. */
  function counter(airline: AirlineCode, kind: SendKind) {
    const tags = {
      vendor: "indexnow",
      type: kind,
      airline: airline === META_SCOPE ? normalizeScopeTag(airline) : normalizeAirlineTag(airline),
    };
    return (status: Exclude<SubmitStatus, "noop">) =>
      metrics.increment(COUNTERS.VENDOR_REQUEST, { ...tags, status });
  }

  /** Record a failed send and quiet the site; returns the pause in seconds. */
  function backOff(site: SiteConfig): number {
    const at = nowSec();
    const ledger = readLedger(site, at);
    const failures = (ledger.failures ?? 0) + 1;
    const pause = Math.min(
      RESUBMIT_GAP_SEC * 2 ** Math.min(failures - 1, 10),
      MAX_FAILURE_PAUSE_SEC
    );
    writeLedger(site, {
      ...ledger,
      failures,
      pausedUntil: Math.max(ledger.pausedUntil ?? 0, at + pause),
    });
    return pause;
  }

  /** POST `urlList` for `site` and settle the ledger by the answer: a 429
   * pauses the site for what the engine asked, any other failure backs off. */
  async function post(
    site: SiteConfig,
    urlList: string[],
    count: (status: Exclude<SubmitStatus, "noop" | "shed">) => void,
    named?: string[],
    /** The time these addresses were entered on the main ledger (`enter`),
     * when they were: an accepted send takes its not-accepted marks off. */
    ledgerAt?: number,
    /** The log line says which code the engine accepted with: a 202 (key
     * check pending) can then be told from a 200. */
    logAnswer = false
  ): Promise<SubmitStatus> {
    let res: Response;
    try {
      res = await doFetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ host: site.canonicalHost, key, urlList }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err instanceof Error && /timeout|abort/i.test(`${err.name} ${err.message}`);
      count(timedOut ? "timeout" : "error");
      logError(`IndexNow: no answer for ${site.canonicalHost}, quiet for ${backOff(site)}s`, err);
      return timedOut ? "timeout" : "error";
    }
    // 200 = accepted; 202 = accepted, key check pending.
    if (res.status === 200 || res.status === 202) {
      const { failures, missed, ...settled } = readLedger(site, nowSec());
      const mine = new Set(ledgerAt === undefined ? [] : urlList.map((a) => `${ledgerAt} ${a}`));
      const stillMissed = (missed ?? []).filter(([a, at]) => !mine.has(`${at} ${a}`));
      if (failures || mine.size > 0) {
        writeLedger(site, {
          ...settled,
          ...(stillMissed.length > 0 ? { missed: stillMissed } : {}),
        });
      }
      count("success");
      const sent = `IndexNow: ${urlList.length} page(s) submitted for ${site.canonicalHost}${logAnswer ? ` (engine answered ${res.status})` : ""}`;
      info(named ? `${sent}: ${named.join(", ")}` : sent);
      return "success";
    }
    if (res.status === 429) {
      const asked = Number.parseInt(res.headers.get("retry-after") ?? "", 10);
      const pause = Number.isFinite(asked)
        ? Math.min(Math.max(asked, RESUBMIT_GAP_SEC), DAY_SEC)
        : DEFAULT_PAUSE_SEC;
      const at = nowSec();
      writeLedger(site, { ...readLedger(site, at), pausedUntil: at + pause });
      count("rate_limited");
      logError(`IndexNow: 429 for ${site.canonicalHost}, quiet for ${pause}s`);
      return "rate_limited";
    }
    // 400 bad request, 403 key not found or not matching, 422 an address
    // that is not the host's.
    count("error");
    logError(`IndexNow: ${res.status} for ${site.canonicalHost}, quiet for ${backOff(site)}s`);
    return "error";
  }

  async function submitToSite(
    site: SiteConfig,
    airline: AirlineCode,
    paths: string[],
    opts: SendOptions = {}
  ): Promise<SubmitStatus> {
    const { whole = false, oncePerDay = [], tail = false, yielding = false, spare = [] } = opts;
    const what = opts.what ?? "ping";
    const count = counter(airline, "ping");
    const roomIn = (ledger: Ledger, at: number) => {
      const free = DAILY_URL_CAP - ledger.sent.length;
      if (!yielding) return free;
      if (newsWaitsFor(site, at)) return 0;
      return Math.min(
        free,
        pingRoom({
          sent: ledger.sent.length,
          tailSent: ledger.tails?.length ?? 0,
          hub: site.scope === META_SCOPE,
        })
      );
    };
    try {
      if (!site.live) return "noop";
      const wanted = [...new Set(paths.flatMap((p) => addressOf(site, p) ?? []))];
      if (wanted.length === 0) return "noop";
      const daily = new Set(oncePerDay.flatMap((p) => addressOf(site, p) ?? []));
      const dueOf = (addresses: string[], ledger: Ledger, at: number) => {
        const lastSent = new Map(ledger.sent);
        const accepted = acceptedAt(ledger);
        return addresses.filter(
          (a) =>
            at - (lastSent.get(a) ?? 0) >= RESUBMIT_GAP_SEC &&
            !(daily.has(a) && at - (accepted.get(a) ?? 0) < DAY_SEC)
        );
      };
      /** Nothing is due. "noop" when that is because the engine was told;
       * "shed" when a page is inside the resubmit gap of a send no engine
       * has accepted yet (its POST is in flight in another call or the other
       * process): a caller that takes "noop" for told would stop a new
       * tail's wait for a send that may still be refused. Nothing is counted:
       * the send in flight counts its own answer. */
      const unanswered = (addresses: string[], ledger: Ledger, at: number): SubmitStatus => {
        const lastSent = new Map(ledger.sent);
        const accepted = acceptedAt(ledger);
        const open = addresses.some((a) => {
          const last = lastSent.get(a) ?? 0;
          return at - last < RESUBMIT_GAP_SEC && accepted.get(a) !== last;
        });
        return open ? "shed" : "noop";
      };
      // Before the gap check below: addresses of a send that just failed are
      // inside the resubmit gap, and "nothing due" must not pass for "told".
      const started = nowSec();
      const first = readLedger(site, started);
      if (first.pausedUntil) {
        count("shed");
        return "shed";
      }
      // Room is looked at before any page is rendered: a send with no room at
      // all costs no self-check. A whole announcement with room for part of
      // it is rendered each pass: which pages serve decides whether it fits.
      const maybe = dueOf(wanted, first, started);
      if (maybe.length === 0) return unanswered(wanted, first, started);
      if (roomIn(first, started) <= 0) {
        count("shed");
        return "shed";
      }
      const served: string[] = [];
      for (const address of maybe) {
        if (await serves(site, address)) served.push(address);
      }

      // No await between reading the ledger and writing it back, so two
      // submissions for one site can never both spend the same room.
      const now = nowSec();
      const ledger = readLedger(site, now);
      const due = dueOf(served, ledger, now);
      if (due.length === 0) return unanswered(wanted, ledger, now);
      const room = roomIn(ledger, now);
      if (whole && room > 0 && due.length > room) {
        // By a tail's announcement, not a ping or an edit: the day's first
        // announcement then names every summary page, whatever went before.
        const accepted = acceptedAt({ sent: ledger.tails ?? [], missed: ledger.missed });
        const today = Math.floor(now / DAY_SEC);
        for (const path of [...spare].reverse()) {
          if (due.length <= room) break;
          const address = addressOf(site, path);
          const at = address ? due.indexOf(address) : -1;
          if (at < 0 || Math.floor((accepted.get(address as string) ?? -1) / DAY_SEC) !== today) {
            continue;
          }
          due.splice(at, 1);
        }
      }
      if (ledger.pausedUntil || room <= 0 || (whole && due.length > room)) {
        count("shed");
        return "shed";
      }
      const urlList = due.slice(0, room);
      enter(site, ledger, urlList, now, tail);
      return await post(
        site,
        urlList,
        count,
        [`${what}: ${describe(airline, urlList)}`],
        now,
        true
      );
    } catch (err) {
      count("error");
      logError(`IndexNow: submission failed for ${site.canonicalHost}`, err);
      return "error";
    }
  }

  async function submit(airline: AirlineCode, paths: string[]): Promise<SubmitStatus> {
    const site = siteForAirline(airline, true);
    return site
      ? submitToSite(site, airline, paths, { oncePerDay: PING_ONCE_PER_DAY, yielding: true })
      : "noop";
  }

  /** The live sites a new tail of `cfg` is announced on: its own, and the hub
   * when the hub shows the airline. */
  function announceTargets(cfg: AirlineConfig): Array<{ site: SiteConfig; hub: boolean }> {
    const own = siteForAirline(cfg.code, true);
    const hub = isHubContent(cfg) ? siteForAirline("ALL", true) : null;
    return [
      ...(own ? [{ site: own, hub: false }] : []),
      ...(hub ? [{ site: hub, hub: true }] : []),
    ];
  }

  function readWaiting(code: AirlineCode, siteKeys: string[]): WaitingTail[] {
    try {
      const raw = JSON.parse(getMeta(db, WAITING_META, code) ?? "[]") as unknown;
      if (!Array.isArray(raw)) return [];
      const seen = new Set<string>();
      return raw.flatMap((e: Partial<WaitingTail> | null): WaitingTail[] => {
        if (!e || typeof e.tail !== "string" || typeof e.at !== "number") return [];
        if (!Array.isArray(e.sites) || seen.has(e.tail)) return [];
        const sites = siteKeys.filter((k) => (e.sites as unknown[]).includes(k));
        if (sites.length === 0) return [];
        seen.add(e.tail);
        return [{ tail: e.tail, at: e.at, sites }];
      });
    } catch {
      return [];
    }
  }

  const writeWaiting = (code: AirlineCode, waiting: WaitingTail[]) =>
    setMeta(db, WAITING_META, JSON.stringify(waiting), code);

  /** A new tail's announcement is waiting for `site`: one that is on its
   * airline's list now (off it, its pages would not serve and nothing is
   * tried) and has waited less than a day. While one does, nothing else is
   * sent there, so the places that come free add up to the announcement
   * instead of going one by one to pings and edits. */
  function tailWaitsFor(site: SiteConfig, now: number): boolean {
    if (!yieldToWaitingTails) return false;
    for (const cfg of enabledAirlines()) {
      const siteKeys = announceTargets(cfg).map((t) => t.site.key);
      if (!siteKeys.includes(site.key)) continue;
      const waiting = readWaiting(cfg.code, siteKeys).filter(
        (w) => w.sites.includes(site.key) && now - w.at < YIELD_TO_TAIL_SEC
      );
      if (waiting.length === 0) continue;
      const listed = new Set(getEquippedTails(db, cfg.code).map((t) => t.tail));
      if (waiting.some((w) => listed.has(w.tail))) return true;
    }
    return false;
  }

  function readTakenBack(code: AirlineCode): TakenBack[] {
    try {
      const raw = JSON.parse(getMeta(db, TAKEN_BACK_META, code) ?? "[]") as unknown;
      if (!Array.isArray(raw)) return [];
      const pattern = AIRLINES[code]?.tailPattern;
      const seen = new Set<string>();
      return raw.flatMap((e: Partial<TakenBack> | null): TakenBack[] => {
        if (!e || typeof e.tail !== "string" || typeof e.at !== "number") return [];
        if (!Array.isArray(e.paths) || seen.has(e.tail)) return [];
        // Only one of the airline's own tails, whatever the row holds: its
        // own page is the one address sent although it reads noindex.
        if (!pattern?.test(e.tail)) return [];
        // Only the pages a count changes.
        const allowed = new Set(firstReadPages(e.tail));
        const paths = [...new Set(e.paths)].filter(
          (p): p is string => typeof p === "string" && allowed.has(p)
        );
        if (paths.length === 0) return [];
        seen.add(e.tail);
        return [
          {
            tail: e.tail,
            at: e.at,
            paths,
            ...(typeof e.checked === "number" ? { checked: e.checked } : {}),
          },
        ];
      });
    } catch {
      return [];
    }
  }

  const writeTakenBack = (code: AirlineCode, waiting: TakenBack[]) =>
    setMeta(db, TAKEN_BACK_META, JSON.stringify(waiting), code);

  /** `${tail} ${path}` → when an accepted send last told that page for a
   * take-back of that tail, within the last 24 hours. */
  function readTakenBackTold(code: AirlineCode, now: number): Map<string, number> {
    const told = new Map<string, number>();
    try {
      const raw = JSON.parse(getMeta(db, TAKEN_BACK_TOLD_META, code) ?? "[]") as unknown;
      if (!Array.isArray(raw)) return told;
      for (const e of raw) {
        if (!Array.isArray(e) || typeof e[0] !== "string" || typeof e[1] !== "string") continue;
        if (typeof e[2] !== "number" || now - e[2] >= DAY_SEC) continue;
        const key = `${e[0]} ${e[1]}`;
        told.set(key, Math.max(told.get(key) ?? 0, e[2]));
      }
    } catch {
      // As for no row: nothing is known to have been told.
    }
    return told;
  }

  function writeTakenBackTold(code: AirlineCode, told: Map<string, number>) {
    // Newest last; five pages for each of the tails that may wait is the most
    // a day can hold.
    const rows = [...told]
      .map(([key, at]) => [...key.split(" "), at] as [string, string, number])
      .sort((x, y) => x[2] - y[2])
      .slice(-5 * WAITING_MAX_TAILS);
    setMeta(db, TAKEN_BACK_TOLD_META, JSON.stringify(rows), code);
  }

  /** The queue row is read, changed and written back in one write
   * transaction, so a second process (a deploy runs two for about a minute)
   * cannot queue a take-back between this one's read and its write. */
  const queueWrite = <T>(change: () => T): T => db.transaction(change).immediate();

  /** A waiting page may be tried now, room aside. Not when an accepted send
   * told it for a take-back of the same tail in the last 24 hours: a count
   * that flickers (a sheet row that vanishes and returns hourly) is taken
   * back again each time, and would name the same five pages each time until
   * they filled the site's day. The plane's pages are told once a day; the
   * later take-back waits for the day to pass and is told then. Nor the
   * tail's own page inside an hour of a self-check it failed. */
  function ready(
    site: SiteConfig,
    w: TakenBack,
    path: string,
    told: Map<string, number>,
    accepted: Map<string, number>,
    now: number,
    /** Asked to hold other news back, not to send: an own page that failed
     * a self-check holds nothing back while it waits for the next. */
    holding = false
  ): boolean {
    if (now - (told.get(`${w.tail} ${path}`) ?? 0) < DAY_SEC) return false;
    if (deps.takeBackHomePages === "daily" && PING_ONCE_PER_DAY.some((p) => p === path)) {
      const address = addressOf(site, path);
      if (address && now - (accepted.get(address) ?? 0) < DAY_SEC) return false;
    }
    if (path !== `/fleet/${w.tail}` || w.checked === undefined) return true;
    return !holding && now - w.checked >= TAKEN_BACK_RECHECK_SEC;
  }

  /** A taken-back count's pages are waiting for `site`, for less than a day,
   * and one of them may be tried now. A ping, an edit and a new page hold
   * back for them as for a new tail, so the next place that comes free
   * corrects the engine's copy. A page that waits for its plane's day to
   * pass, or for its next self-check, holds nothing back. */
  function takenBackWaitsFor(site: SiteConfig, now: number): boolean {
    if (!yieldToWaitingTails) return false;
    return enabledAirlines().some((cfg) => {
      if (siteForAirline(cfg.code, true) !== site) return false;
      const waiting = readTakenBack(cfg.code).filter((w) => now - w.at < YIELD_TO_TAIL_SEC);
      if (waiting.length === 0) return false;
      const told = readTakenBackTold(cfg.code, now);
      const accepted = acceptedAt(readLedger(site, now));
      return waiting.some((w) => w.paths.some((p) => ready(site, w, p, told, accepted, now, true)));
    });
  }

  const newsWaitsFor = (site: SiteConfig, now: number) =>
    tailWaitsFor(site, now) || takenBackWaitsFor(site, now);

  /**
   * Send what fits of the airline's taken-back pages. Every tail's own page
   * goes into any free place under the site's cap, outside the share and
   * while a new tail waits too: the engine's copy of it is wrong until it is
   * told. The summary pages go only into the places pings and edits share
   * (pingRoom), and none while a new tail waits: the next tail's
   * announcement names them anyway, and outside the share they took places
   * a later tail then waited for. A page that another accepted send named
   * since the count was taken back is told; one inside the resubmit gap,
   * with no place, or whose send the engine did not accept keeps waiting.
   */
  async function sendTakenBack(site: SiteConfig, code: AirlineCode): Promise<SubmitStatus> {
    const count = counter(code, "ping");
    const hub = site.scope === META_SCOPE;
    try {
      /** The queue less what the ledger shows an engine accepted since each
       * take-back, less the summary pages in `unserved`, and with the own
       * pages in `unserved` marked as checked. */
      const settle = (ledger: Ledger, at: number, unserved: ReadonlySet<string> = new Set()) =>
        queueWrite(() => {
          const before = readTakenBack(code);
          const accepted = acceptedAt(ledger);
          const told = readTakenBackTold(code, at);
          let toldNow = false;
          const old: string[] = [];
          const waiting = before.flatMap((w): TakenBack[] => {
            if (at - w.at >= WAITING_MAX_AGE_SEC) {
              old.push(w.tail);
              return [];
            }
            let checked = w.checked;
            const paths = w.paths.filter((p) => {
              const address = addressOf(site, p);
              if (!address) return false;
              const acceptedAtSec = accepted.get(address) ?? 0;
              if (acceptedAtSec >= w.at) {
                told.set(`${w.tail} ${p}`, acceptedAtSec);
                toldNow = true;
                return false;
              }
              if (!unserved.has(address)) return true;
              // A summary page that does not serve and index is left to the
              // next tail's announcement. The tail's own page is the
              // correction itself: one bad answer (a 500, a timeout) must
              // not lose it, so it waits and is checked again.
              if (p !== `/fleet/${w.tail}`) return false;
              checked = at;
              return true;
            });
            if (paths.length === 0) return [];
            return [
              { tail: w.tail, at: w.at, paths, ...(checked !== undefined ? { checked } : {}) },
            ];
          });
          if (old.length > 0) {
            info(
              `IndexNow: ${old.length} ${code} taken-back count(s) no longer wait to be told (older than ${WAITING_MAX_AGE_SEC / DAY_SEC} days): ${old.join(", ")}`
            );
          }
          if (toldNow) writeTakenBackTold(code, told);
          if (JSON.stringify(waiting) !== JSON.stringify(before)) writeTakenBack(code, waiting);
          return { waiting, told };
        });
      /** What may be sent now, in sending order: address → its tail's own page or not. */
      const dueOf = (
        { waiting, told }: { waiting: TakenBack[]; told: Map<string, number> },
        ledger: Ledger,
        at: number
      ) => {
        const lastSent = new Map(ledger.sent);
        const accepted = acceptedAt(ledger);
        const due = new Map<string, boolean>();
        for (const own of [true, false]) {
          for (const w of waiting) {
            for (const p of w.paths) {
              if ((p === `/fleet/${w.tail}`) !== own) continue;
              if (!ready(site, w, p, told, accepted, at)) continue;
              const address = addressOf(site, p) as string;
              if (at - (lastSent.get(address) ?? 0) >= RESUBMIT_GAP_SEC && !due.has(address)) {
                due.set(address, own);
              }
            }
          }
        }
        return due;
      };
      /** Those of `due` that have a place: the own pages under the cap, then
       * the summary pages in what the share has left with them. */
      const fitting = (due: Map<string, boolean>, ledger: Ledger, at: number) => {
        const free = Math.max(0, DAILY_URL_CAP - ledger.sent.length);
        const owns = [...due].flatMap(([a, own]) => (own ? [a] : [])).slice(0, free);
        const summaries = [...due].flatMap(([a, own]) => (own ? [] : [a]));
        const shared = deps.takeBackOutsideShare
          ? free - owns.length
          : tailWaitsFor(site, at)
            ? 0
            : Math.min(
                free - owns.length,
                pingRoom({
                  sent: ledger.sent.length + owns.length,
                  tailSent: ledger.tails?.length ?? 0,
                  hub,
                })
              );
        return { owns, summaries: summaries.slice(0, Math.max(0, shared)) };
      };

      const started = nowSec();
      const first = readLedger(site, started);
      const maybe = dueOf(settle(first, started), first, started);
      if (maybe.size === 0) return "noop";
      // Room is looked at before any page is rendered.
      const wanted = fitting(maybe, first, started);
      if (first.pausedUntil || wanted.owns.length + wanted.summaries.length === 0) {
        count("shed");
        return "shed";
      }
      const served = new Set<string>();
      const unserved = new Set<string>();
      for (const address of wanted.owns) {
        // The tail's own page reads noindex once its count is taken back.
        if (await serves(site, address, true)) served.add(address);
        else unserved.add(address);
      }
      let summaries = 0;
      for (const [address, own] of maybe) {
        // A summary page that does not serve frees its place for the next.
        if (own || summaries >= wanted.summaries.length) continue;
        if (await serves(site, address)) {
          served.add(address);
          summaries++;
        } else unserved.add(address);
      }

      // No await between reading the ledger and writing it back.
      const now = nowSec();
      const ledger = readLedger(site, now);
      const due = dueOf(settle(ledger, now, unserved), ledger, now);
      for (const address of [...due.keys()]) if (!served.has(address)) due.delete(address);
      if (due.size === 0) return "noop";
      const going = fitting(due, ledger, now);
      const urlList = [...going.owns, ...going.summaries];
      if (ledger.pausedUntil || urlList.length === 0) {
        count("shed");
        return "shed";
      }
      enter(site, ledger, urlList, now);
      const status = await post(
        site,
        urlList,
        count,
        [`count taken back: ${describe(code, urlList)}`],
        now,
        true
      );
      const after = nowSec();
      const left = settle(readLedger(site, after), after).waiting;
      if (left.length > 0) {
        info(
          `IndexNow: ${left.reduce((n, w) => n + w.paths.length, 0)} page(s) of ${left.length} ${code} taken-back count(s) wait to be told for ${site.canonicalHost}`
        );
      }
      return status;
    } catch (err) {
      count("error");
      logError(`IndexNow: taken-back count submission failed for ${site.canonicalHost}`, err);
      return "error";
    }
  }

  async function takeBack(airline: AirlineCode, tail: string): Promise<SubmitStatus> {
    try {
      const site = siteForAirline(airline, true);
      if (!site?.live) return "noop";
      // As a new tail is held to it before it is queued (noteNewTails): the
      // own page goes through the one exception to "indexable", so a tail
      // that is other text must never name another page there.
      if (!AIRLINES[airline]?.tailPattern.test(tail)) {
        warn(`IndexNow: a taken-back count of something that is no ${airline} tail is not queued`);
        return "noop";
      }
      const paths = [`/fleet/${tail}`, ...SUMMARY_PAGES].filter((p) => addressOf(site, p));
      if (paths.length === 0) return "noop";
      queueWrite(() => {
        const waiting = [
          ...readTakenBack(airline).filter((w) => w.tail !== tail),
          { tail, at: nowSec(), paths },
        ];
        // Past the most that may wait, the oldest go: the summary pages the
        // others name carry their correction too.
        writeTakenBack(airline, waiting.slice(-WAITING_MAX_TAILS));
      });
      return await sendTakenBack(site, airline);
    } catch (err) {
      logError(`IndexNow: taken-back count could not be queued for ${airline}`, err);
      return "error";
    }
  }

  /**
   * Notice the tails that joined `cfg`'s list since the last look and queue
   * them; returns everything still waiting, oldest first. The first look only
   * records the list: what was already there is the sitemap's to tell. One
   * transaction, so a tail is never recorded as noticed without being queued.
   */
  function noteNewTails(
    cfg: AirlineConfig,
    siteKeys: string[],
    now: number
  ): { waiting: WaitingTail[]; aircraftOf: Map<string, string | null> } {
    const code = cfg.code;
    const equipped = getEquippedTails(db, code);
    const aircraftOf = new Map(equipped.map((t) => [t.tail, t.aircraft]));
    const stored = getMeta(db, ANNOUNCED_META, code);
    let seen: Set<string> | null = null;
    try {
      const parsed = stored ? (JSON.parse(stored) as unknown) : null;
      if (Array.isArray(parsed)) seen = new Set(parsed.filter((t) => typeof t === "string"));
    } catch {
      seen = null;
    }
    const noticed = seen ? equipped.filter((t) => !seen.has(t.tail)) : [];
    const fresh = noticed.filter((t) => cfg.tailPattern.test(t.tail));
    if (fresh.length > 0) {
      info(`IndexNow: ${fresh.length} new ${code} tail(s): ${fresh.map((t) => t.tail).join(", ")}`);
    }

    const before = readWaiting(code, siteKeys);
    const queued = new Set(before.map((w) => w.tail));
    const all =
      siteKeys.length > 0
        ? [
            ...before,
            ...fresh
              .filter((t) => !queued.has(t.tail))
              .map((t): WaitingTail => ({ tail: t.tail, at: now, sites: [...siteKeys] })),
          ]
        : [];
    const young = all.filter((w) => now - w.at < WAITING_MAX_AGE_SEC);
    const waiting = young.slice(0, WAITING_MAX_TAILS);
    const kept = new Set(waiting.map((w) => w.tail));
    const dropped = all.filter((w) => !kept.has(w.tail)).map((w) => w.tail);
    if (dropped.length > 0) {
      info(
        `IndexNow: ${dropped.length} ${code} tail(s) no longer wait to be announced (older than ${WAITING_MAX_AGE_SEC / DAY_SEC} days, or past ${WAITING_MAX_TAILS} waiting): ${dropped.join(", ")}`
      );
    }

    db.transaction(() => {
      if (!seen || noticed.length > 0) {
        // Noticed once: a tail that leaves the list and returns is not news
        // again.
        const everSeen = new Set([...(seen ?? []), ...equipped.map((t) => t.tail)]);
        setMeta(db, ANNOUNCED_META, JSON.stringify([...everSeen]), code);
      }
      if (JSON.stringify(waiting) !== JSON.stringify(before) || dropped.length > 0) {
        writeWaiting(code, waiting);
      }
    })();
    return { waiting, aircraftOf };
  }

  /** `tails` were accepted for `siteKey`: they stop waiting on it. */
  function settle(code: AirlineCode, siteKeys: string[], siteKey: string, tails: Set<string>) {
    const waiting = readWaiting(code, siteKeys).flatMap((w): WaitingTail[] => {
      if (!tails.has(w.tail)) return [w];
      const sites = w.sites.filter((k) => k !== siteKey);
      return sites.length > 0 ? [{ ...w, sites }] : [];
    });
    writeWaiting(code, waiting);
  }

  async function announceNewTails(): Promise<void> {
    for (const cfg of enabledAirlines()) {
      try {
        const targets = announceTargets(cfg);
        const siteKeys = targets.map((t) => t.site.key);
        const started = nowSec();
        const { waiting, aircraftOf } = noteNewTails(cfg, siteKeys, started);
        if (waiting.length === 0) continue;
        const logged = new Set(
          getRecentInstalls(db, cfg.code, INSTALL_LOG_DEPTH).map((r) => r.TailNumber)
        );

        for (const { site, hub } of targets) {
          // A tail that is off the list this pass keeps waiting: its pages
          // would not serve, and it may be back at the next one.
          const batch = waiting.filter((w) => w.sites.includes(site.key) && aircraftOf.has(w.tail));
          if (batch.length === 0) continue;
          const inLog = batch.some((w) => logged.has(w.tail));
          const logPages = inLog ? ["/newly-equipped", "/feed.xml"] : [];
          let paths: string[];
          if (hub) {
            paths = [
              ...(cfg.publicInHub ? ["/", "/fleet", ...logPages] : []),
              `/airlines/${airlineSlug(cfg)}`,
            ];
          } else {
            const shown = batch.slice(0, TAIL_PAGES_PER_EVENT);
            const typePages = shown.flatMap((w) => {
              const aircraft = aircraftOf.get(w.tail);
              const def = aircraft
                ? aircraftPageForFamily(cfg.code, normalizeAircraftType(aircraft))
                : null;
              return def ? [`/fleet/${def.slug}`] : [];
            });
            paths = [
              "/",
              "/fleet",
              ...logPages,
              ...typePages,
              ...shown.map((w) => `/fleet/${w.tail}`),
            ];
          }
          const status = await submitToSite(site, cfg.code, paths, {
            whole: true,
            tail: true,
            spare: deps.wholeAnnouncements ? [] : SUMMARY_PAGES,
            what: `new tail(s) ${batch.map((w) => w.tail).join(", ")}`,
          });
          // "noop" is nothing left to tell: every page was accepted inside the
          // last ten minutes, or none of them is served and indexable.
          if (status !== "success" && status !== "noop") continue;
          settle(cfg.code, siteKeys, site.key, new Set(batch.map((w) => w.tail)));
          const late = batch.filter((w) => w.at < started).length;
          if (late > 0 && status === "success") {
            info(
              `IndexNow: ${late} ${cfg.code} tail(s) that had waited went out for ${site.canonicalHost}`
            );
          }
        }
      } catch (err) {
        logError(`IndexNow: new-tail check failed for ${cfg.code}`, err);
      }
    }
    // After the new tails: their announcement names the summary pages, which
    // then need no place of their own here.
    for (const cfg of enabledAirlines()) {
      const site = siteForAirline(cfg.code, true);
      if (site?.live && readTakenBack(cfg.code).length > 0) await sendTakenBack(site, cfg.code);
    }
  }

  function readFactPrints(): FactPrints | null {
    try {
      const raw = JSON.parse(getMeta(db, FACTS_META, META_SCOPE) ?? "null") as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const prints: FactPrints = {};
      for (const [group, marks] of Object.entries(raw as Record<string, unknown>)) {
        if (!marks || typeof marks !== "object" || Array.isArray(marks)) return null;
        prints[group] = {};
        for (const [hash, mark] of Object.entries(marks as Record<string, Partial<FactMark>>)) {
          prints[group][hash] = {
            dated: mark?.dated === true,
            types: Array.isArray(mark?.types)
              ? mark.types.filter((t): t is string => typeof t === "string")
              : [],
          };
        }
      }
      return prints;
    } catch {
      return null;
    }
  }

  function readFactWaiting(): Record<string, FactPage[]> {
    try {
      const raw = JSON.parse(getMeta(db, FACTS_WAITING_META, META_SCOPE) ?? "{}") as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
      const waiting: Record<string, FactPage[]> = {};
      for (const [scope, w] of Object.entries(raw as Record<string, Partial<StoredFactWaiting>>)) {
        if (typeof w?.at !== "number" || !Array.isArray(w.paths)) continue;
        const scopeAt = w.at;
        const ats: Record<string, unknown> =
          w.ats && typeof w.ats === "object" && !Array.isArray(w.ats) ? w.ats : {};
        const fresh = new Set(Array.isArray(w.fresh) ? w.fresh : []);
        const paths = [...new Set(w.paths.filter((p): p is string => typeof p === "string"))];
        const pages = paths.map((path): FactPage => {
          const at = Object.hasOwn(ats, path) ? ats[path] : undefined;
          return { path, at: typeof at === "number" ? at : scopeAt, fresh: fresh.has(path) };
        });
        if (pages.length > 0) waiting[scope] = newPagesFirst(pages);
      }
      return waiting;
    } catch {
      return {};
    }
  }

  function writeFactWaiting(waiting: Record<string, FactPage[]>) {
    const stored: Record<string, StoredFactWaiting> = {};
    for (const [scope, pages] of Object.entries(waiting)) {
      if (pages.length === 0) continue;
      stored[scope] = {
        at: Math.min(...pages.map((p) => p.at)),
        paths: pages.map((p) => p.path),
        ats: Object.fromEntries(pages.map((p) => [p.path, p.at])),
        fresh: pages.filter((p) => p.fresh).map((p) => p.path),
      };
    }
    setMeta(db, FACTS_WAITING_META, JSON.stringify(stored), META_SCOPE);
  }

  /**
   * Send what fits of a scope's waiting fact pages, new pages first; returns
   * the paths that stop waiting (accepted, or not served and indexable).
   * A page the engine was told of in the last 24 hours is passed over and
   * keeps waiting, so an edit goes at most once a day; one that another send
   * named after its change stops waiting unsent. Unlike a tail
   * announcement this is not all or nothing: each page is its own news.
   */
  async function sendFactPages(
    site: SiteConfig,
    scope: AirlineCode,
    pages: FactPage[]
  ): Promise<{ done: Set<string>; unserved: Set<string> }> {
    const done = new Set<string>();
    /** Those of `done` that left because they did not serve or index. */
    const unserved = new Set<string>();
    const out = { done, unserved };
    const count = counter(scope, "fact");
    try {
      const addressed = pages.flatMap((page) => {
        const address = site.live ? addressOf(site, page.path) : null;
        if (!address) done.add(page.path);
        return address ? [{ ...page, address }] : [];
      });
      const dueOf = <P extends { address: string }>(list: P[], ledger: Ledger, at: number) => {
        const accepted = acceptedAt(ledger);
        // The gap too: a page whose POST is in flight reads as not accepted,
        // and a second pass in that moment must not send it again.
        const lastSent = new Map(ledger.sent);
        return list.filter(
          (p) =>
            at - (accepted.get(p.address) ?? 0) >= DAY_SEC &&
            at - (lastSent.get(p.address) ?? 0) >= RESUBMIT_GAP_SEC
        );
      };
      const started = nowSec();
      const first = readLedger(site, started);
      // Another send (a tail's announcement, a status ping) that named the
      // page after its change has told the engine already.
      const toldAt = acceptedAt(first);
      const untold = addressed.filter((page) => {
        const told = (toldAt.get(page.address) ?? 0) >= page.at;
        if (told) done.add(page.path);
        return !told;
      });
      /** Places left for one more page like `page`, `taken` already chosen. */
      const roomFor = (ledger: Ledger, page: FactPage, taken: number, at: number) =>
        factRoom({
          sent: ledger.sent.length + taken,
          tailSent: ledger.tails?.length ?? 0,
          fresh: page.fresh,
          waitedSec: at - page.at,
          hub: site.scope === META_SCOPE,
        });

      const due = dueOf(untold, first, started);
      if (due.length === 0) return out;
      // Room is looked at before any page is rendered: a pass that cannot
      // send costs no self-check.
      if (
        first.pausedUntil ||
        newsWaitsFor(site, started) ||
        !due.some((p) => roomFor(first, p, 0, started) > 0)
      ) {
        count("shed");
        return out;
      }
      const served: typeof due = [];
      let checks = 0;
      for (const page of due) {
        if (served.length >= FACT_PAGES_PER_PASS || checks >= FACT_CHECKS_PER_PASS) break;
        if (roomFor(first, page, served.length, started) <= 0) continue;
        checks++;
        if (await serves(site, page.address)) served.push(page);
        else {
          done.add(page.path);
          unserved.add(page.path);
        }
      }
      if (served.length === 0) return out;

      // No await between reading the ledger and writing it back.
      const now = nowSec();
      const ledger = readLedger(site, now);
      const going: typeof due = [];
      for (const page of dueOf(served, ledger, now)) {
        if (roomFor(ledger, page, going.length, now) > 0) going.push(page);
      }
      if (ledger.pausedUntil || going.length === 0 || newsWaitsFor(site, now)) {
        count("shed");
        return out;
      }
      const urlList = going.map((p) => p.address);
      enter(site, ledger, urlList, now);
      // Named in the log line so a send can be read back page by page; never
      // in a metric tag.
      const named = going.map((p) => (p.fresh ? `${p.path} (new)` : p.path));
      if ((await post(site, urlList, count, named, now)) === "success") {
        for (const page of going) done.add(page.path);
      }
      return out;
    } catch (err) {
      count("error");
      logError(`IndexNow: fact page submission failed for ${site.canonicalHost}`, err);
      return out;
    }
  }

  /** The paths recorded for `site`, or null when there is no usable record:
   * no row, not JSON, not a list, an empty list, or an entry that is not a
   * fixed page's path. */
  function readFixedPages(site: SiteConfig): Set<string> | null {
    try {
      const raw = JSON.parse(getMeta(db, fixedPagesMeta(site), META_SCOPE) ?? "null") as unknown;
      if (!Array.isArray(raw) || raw.length === 0) return null;
      if (!raw.every((p) => typeof p === "string" && FIXED_PAGE_PATH.test(p))) return null;
      return new Set(raw as string[]);
    } catch {
      return null;
    }
  }

  /** `site`'s new fixed pages that no accepted send has named yet. A row
   * that cannot be read holds none: those pages are left to the sitemap. */
  function readFixedUntold(site: SiteConfig): Record<string, FixedUntold> {
    const untold: Record<string, FixedUntold> = {};
    try {
      const raw = JSON.parse(getMeta(db, fixedUntoldMeta(site), META_SCOPE) ?? "{}") as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return untold;
      for (const [path, entry] of Object.entries(raw as Record<string, Partial<FixedUntold>>)) {
        if (!FIXED_PAGE_PATH.test(path) || typeof entry?.at !== "number") continue;
        untold[path] = {
          at: entry.at,
          ...(typeof entry.checked === "number" ? { checked: entry.checked } : {}),
        };
        // Never more than a look may add, whatever the row holds.
        if (Object.keys(untold).length >= FIXED_PAGES_PER_LOOK) break;
      }
    } catch {
      // As for no row.
    }
    return untold;
  }

  const writeFixedUntold = (site: SiteConfig, untold: Record<string, FixedUntold>) =>
    setMeta(db, fixedUntoldMeta(site), JSON.stringify(untold), META_SCOPE);

  /** The live sites whose fixed pages are read: the queue is kept by scope,
   * so only a scope's own live site. */
  const fixedPageSites = () =>
    Object.values(SITES).filter((site) => site.live && siteForAirline(site.scope, true) === site);

  /**
   * Compare each live site's fixed sitemap pages with its record. Returns the
   * untold new pages that are due a place in the queue, by site scope, and
   * the rows to write with them (in the caller's transaction, so a page is
   * never recorded without being queued). No usable record: the list is
   * recorded and nothing is news. More new at once than a look allows: the
   * first few in the sitemap's order are news, the rest only recorded.
   */
  function noteFixedPages(now: number): {
    fresh: Map<string, FactPage[]>;
    records: Array<{ site: SiteConfig; paths: string[] }>;
    untold: Array<{ site: SiteConfig; pages: Record<string, FixedUntold> }>;
  } {
    const fresh = new Map<string, FactPage[]>();
    const records: Array<{ site: SiteConfig; paths: string[] }> = [];
    const untold: Array<{ site: SiteConfig; pages: Record<string, FixedUntold> }> = [];
    const listOf = deps.fixedPages;
    if (!listOf) return { fresh, records, untold };
    for (const site of fixedPageSites()) {
      try {
        const listed = [
          ...new Set(
            listOf(site).filter(
              (p) => typeof p === "string" && FIXED_PAGE_PATH.test(p) && addressOf(site, p)
            )
          ),
        ];
        // An empty list is a site that could not be read, not one that lost
        // every page: nothing is recorded from it.
        if (listed.length === 0) continue;
        const seen = readFixedPages(site);
        const before = readFixedUntold(site);
        if (!seen) {
          records.push({ site, paths: listed });
          // With no record nothing is known to be new, a page noted as
          // untold included.
          if (Object.keys(before).length > 0) untold.push({ site, pages: {} });
          info(
            `IndexNow: ${listed.length} fixed page(s) recorded for ${site.canonicalHost}, none announced`
          );
          continue;
        }
        const pages: Record<string, FixedUntold> = {};
        const gone: string[] = [];
        for (const [path, entry] of Object.entries(before)) {
          if (now - entry.at < WAITING_MAX_AGE_SEC) pages[path] = entry;
          else gone.push(path);
        }
        if (gone.length > 0) {
          info(
            `IndexNow: ${gone.length} new page(s) on ${site.canonicalHost} no longer wait to be told (older than ${WAITING_MAX_AGE_SEC / DAY_SEC} days): ${gone.join(", ")}`
          );
        }
        const added = listed.filter((p) => !seen.has(p));
        if (added.length > 0) {
          // Recorded for good: a page that leaves the sitemap and returns is
          // not news again.
          records.push({ site, paths: [...seen, ...added] });
          const told = added.slice(
            0,
            Math.max(0, FIXED_PAGES_PER_LOOK - Object.keys(pages).length)
          );
          for (const path of told) pages[path] = { at: now };
          if (told.length < added.length) {
            warn(
              `IndexNow: ${added.length} fixed page(s) new at once on ${site.canonicalHost}, and at most ${FIXED_PAGES_PER_LOOK} may wait to be told: ${added.length - told.length} recorded and not announced (${added.slice(told.length).join(", ")})`
            );
          }
          if (told.length > 0) {
            info(`IndexNow: new page(s) on ${site.canonicalHost}: ${told.join(", ")}`);
          }
        }
        if (JSON.stringify(pages) !== JSON.stringify(before)) untold.push({ site, pages });
        // A page whose check failed is queued again once the recheck gap has
        // passed; one the sitemap no longer lists waits for it to return.
        const due = Object.entries(pages)
          .filter(
            ([path, entry]) =>
              listed.includes(path) &&
              (entry.checked === undefined || now - entry.checked >= FIXED_PAGE_RECHECK_SEC)
          )
          .map(([path, entry]): FactPage => ({ path, at: entry.at, fresh: true }));
        if (due.length > 0) fresh.set(site.scope, due);
      } catch (err) {
        logError(`IndexNow: fixed page check failed for ${site.canonicalHost}`, err);
      }
    }
    return { fresh, records, untold };
  }

  /** Settle `site`'s untold new pages by what a send did with them: one an
   * accepted send named is told, one that did not serve is checked again
   * later. */
  function settleFixedUntold(
    site: SiteConfig,
    sent: { done: Set<string>; unserved: Set<string> },
    now: number
  ) {
    const before = readFixedUntold(site);
    const pages: Record<string, FixedUntold> = {};
    for (const [path, entry] of Object.entries(before)) {
      if (sent.unserved.has(path)) pages[path] = { at: entry.at, checked: now };
      else if (!sent.done.has(path)) pages[path] = entry;
    }
    if (JSON.stringify(pages) !== JSON.stringify(before)) writeFixedUntold(site, pages);
  }

  async function announceFactChanges(): Promise<void> {
    try {
      const now = nowSec();
      const after = factPrints(
        deps.facts?.() ?? AIRLINE_FACTS,
        deps.timelines?.() ?? ROLLOUT_TIMELINES
      );
      const before = readFactPrints();
      const stored = readFactWaiting();
      const waiting: Record<string, FactPage[]> = {};
      // Each page ages on its own: a queue that never empties must not take
      // a page queued a minute ago down with one that waited a week.
      for (const [scope, pages] of Object.entries(stored)) {
        const young = pages.filter((p) => now - p.at < WAITING_MAX_AGE_SEC);
        if (young.length > 0) waiting[scope] = young;
        if (young.length < pages.length) {
          const old = pages.filter((p) => !young.includes(p)).map((p) => p.path);
          info(
            `IndexNow: ${old.length} fact page(s) for ${scope} no longer wait (older than ${WAITING_MAX_AGE_SEC / DAY_SEC} days): ${old.join(", ")}`
          );
        }
      }
      // No record yet (this feature's first deploy, or a broken row): record
      // and send nothing, since what was already there is the sitemap's.
      const changes = before ? factChanges(before, after) : new Map<string, FactChanges>();
      const fixed = noteFixedPages(now);
      const queue = (scope: string, add: FactPage[]) => {
        const byPath = new Map((waiting[scope] ?? []).map((p) => [p.path, p]));
        for (const page of add) {
          const was = byPath.get(page.path);
          byPath.set(page.path, {
            path: page.path,
            at: Math.max(page.at, was?.at ?? 0),
            fresh: (was?.fresh ?? false) || page.fresh,
          });
        }
        // New pages lead, so past the most that may wait it is the newest
        // edits that are not queued.
        const merged = newPagesFirst([...byPath.values()]);
        const kept = merged.slice(0, FACT_WAITING_MAX_PAGES);
        if (kept.length < merged.length) {
          info(
            `IndexNow: ${merged.length - kept.length} ${scope} fact page(s) not queued (past ${FACT_WAITING_MAX_PAGES} waiting)`
          );
        }
        waiting[scope] = kept;
      };
      for (const [scope, c] of changes) {
        info(`IndexNow: rollout facts changed, ${scope} page(s): ${c.paths.join(", ")}`);
        queue(
          scope,
          c.paths.map((path) => ({ path, at: now, fresh: c.fresh.has(path) }))
        );
      }
      // After the facts' own pages, and into the same queue: a page both
      // rules name waits once, as a new page.
      for (const [scope, pages] of fixed.fresh) queue(scope, pages);
      db.transaction(() => {
        if (JSON.stringify(before) !== JSON.stringify(after)) {
          setMeta(db, FACTS_META, JSON.stringify(after), META_SCOPE);
        }
        if (JSON.stringify(waiting) !== JSON.stringify(stored)) writeFactWaiting(waiting);
        for (const { site, paths } of fixed.records) {
          setMeta(db, fixedPagesMeta(site), JSON.stringify(paths), META_SCOPE);
        }
        for (const { site, pages } of fixed.untold) writeFixedUntold(site, pages);
      })();

      for (const [scope, pages] of Object.entries(waiting)) {
        const site = siteForAirline(scope, true);
        // No live site: nothing to tell, and nothing to keep.
        const sent = site
          ? await sendFactPages(site, scope, pages)
          : { done: new Set(pages.map((p) => p.path)), unserved: new Set<string>() };
        if (sent.done.size === 0) continue;
        db.transaction(() => {
          const current = readFactWaiting();
          const left = (current[scope] ?? []).filter((p) => !sent.done.has(p.path));
          if (left.length > 0) current[scope] = left;
          else delete current[scope];
          writeFactWaiting(current);
          if (site && deps.fixedPages) settleFixedUntold(site, sent, nowSec());
        })();
      }
    } catch (err) {
      logError("IndexNow: rollout fact check failed", err);
    }
  }

  function readFlightSent(site: SiteConfig, now: number): Array<[string, number]> {
    try {
      const raw = JSON.parse(getMeta(db, flightSentMeta(site), META_SCOPE) ?? "[]") as unknown;
      if (!Array.isArray(raw)) return [];
      return raw.filter(
        (e): e is [string, number] =>
          Array.isArray(e) &&
          typeof e[0] === "string" &&
          typeof e[1] === "number" &&
          now - e[1] < DAY_SEC
      );
    } catch {
      return [];
    }
  }

  async function announceFlightChanges(
    airline: AirlineCode,
    flightNumbers: string[],
    sides: Readonly<Record<string, FlipSide | null>> = {}
  ): Promise<SubmitStatus> {
    const count = counter(airline, "flight");
    try {
      const site = siteForAirline(airline, true);
      if (!site?.live) return "noop";
      const flightOf = new Map<string, string>();
      for (const fn of flightNumbers) {
        const address = addressOf(site, `/check-flight/${encodeURIComponent(fn)}`);
        if (address && !flightOf.has(address)) flightOf.set(address, fn);
      }
      const wanted = [...flightOf.keys()];
      if (wanted.length === 0) return "noop";
      const sentBefore = new Set(readFlightSent(site, nowSec()).map(([a]) => a));
      // Once a day per page: an answer that flips back and forth hourly is
      // one recrawl's worth of news, not many.
      const fresh = wanted.filter((a) => !sentBefore.has(a));
      if (fresh.length === 0) return "noop";
      if (readLedger(site, nowSec()).pausedUntil) {
        count("shed");
        return "shed";
      }
      const room = Math.min(FLIGHT_PAGES_PER_PASS, FLIGHT_DAILY_CAP - sentBefore.size);
      if (room <= 0) {
        count("shed");
        info(
          `IndexNow: ${fresh.length} ${airline} flight page(s) past the ${FLIGHT_DAILY_CAP}-a-day cap, left to the sitemap`
        );
        return "shed";
      }
      const served: string[] = [];
      for (const address of fresh.slice(0, FLIGHT_CHECKS_PER_PASS)) {
        if (served.length >= room) break;
        if (await serves(site, address)) served.push(address);
      }
      if (served.length === 0) return "noop";

      // No await between reading the ledger and writing it back.
      const now = nowSec();
      const ledger = readFlightSent(site, now);
      const already = new Set(ledger.map(([a]) => a));
      const urlList = served
        .filter((a) => !already.has(a))
        .slice(0, Math.max(0, Math.min(room, FLIGHT_DAILY_CAP - ledger.length)));
      if (urlList.length === 0) return "noop";
      const left = fresh.length - urlList.length;
      if (left > 0) {
        info(
          `IndexNow: ${left} ${airline} flight page(s) not sent this pass (cap, or not served), left to the sitemap`
        );
      }
      // Counted before the answer, as on the main ledger: a failed send still
      // spent its place, and is not retried.
      setMeta(
        db,
        flightSentMeta(site),
        JSON.stringify([...ledger, ...urlList.map((a): [string, number] => [a, now])]),
        META_SCOPE
      );
      // Named in the log line so each send can be checked against the flip
      // that caused it; never in a metric tag.
      const named = urlList.map((a) => {
        const fn = flightOf.get(a) ?? a;
        const side = Object.hasOwn(sides, fn) ? sides[fn] : null;
        return side ? `${fn} (${side === "starlink" ? "to Starlink" : "off Starlink"})` : fn;
      });
      return await post(site, urlList, count, named);
    } catch (err) {
      count("error");
      logError(`IndexNow: flight page submission failed for ${airline}`, err);
      return "error";
    }
  }

  return { submit, takeBack, announceNewTails, announceFactChanges, announceFlightChanges };
}

let active: IndexNow | null = null;

/** Wire the process's one submitter (server.ts, production with jobs on).
 * Until then every pingIndexNow is a no-op, which is what keeps tests, dev
 * and DISABLE_JOBS=1 silent. */
export function activateIndexNow(deps: IndexNowDeps): IndexNow {
  active = createIndexNow(deps);
  return active;
}

/** The flight pages whose answer turned, to the process's submitter; a
 * no-op until one is activated. Never rejects. */
export async function announceFlightPages(
  airline: AirlineCode,
  flightNumbers: string[],
  sides?: Readonly<Record<string, FlipSide | null>>
): Promise<SubmitStatus> {
  return active ? active.announceFlightChanges(airline, flightNumbers, sides) : "noop";
}

/** A first-read count was made or taken back: fire-and-forget. A count names
 * its pages as a status ping, and a recrawl request claims nothing. A
 * take-back corrects what that ping led an engine to store, so it is queued
 * until it is told (IndexNow.takeBack). */
export function pingFirstRead(
  airline: AirlineCode,
  tail: string,
  outcome: "counted" | "confirmed" | "taken_back",
  sender: Pick<IndexNow, "submit" | "takeBack"> | null = active
): void {
  if (outcome === "counted") void sender?.submit(airline, firstReadPages(tail));
  else if (outcome === "taken_back") void sender?.takeBack(airline, tail);
}

/** Fire-and-forget submission of an airline site's changed pages. */
export function pingIndexNow(airline: AirlineCode, paths: string[]): void {
  void active?.submit(airline, paths);
}
