/**
 * Datadog Metrics Module
 *
 * Provides typed helpers for emitting metrics via DogStatsD.
 * All metrics are prefixed with "starlink." for consistency.
 *
 * Naming Convention: starlink.{category}.{action}
 *
 * Tag cardinality budget (keep each tag ≤ ~20 values):
 *   airline:         united | hawaiian | alaska | qatar | all | unmapped | unknown  (~7)
 *                    `all` = hub-scope emits (db.table_rows, mcp.tool_call)
 *   tenant:          UA | HA | AS | QR | ALL  (~5) — used on http.* only; the
 *                    hub host serves all carriers under scope ALL, which isn't
 *                    an airline, so http metrics carry tenant in addition to the
 *                    per-call default `airline:unmapped` injected by withDefaultAirline.
 *   fleet:           registry subfleet keys (SUBFLEET_KEYS) | unknown  (~5)
 *   field:           sheet.cell_dropped only: tail | aircraft | operated_by |
 *                    sheet_type (normalizeSheetCellField)            (4)
 *   aircraft_type:   normalized families (B737-800, E175, etc)      (~30)
 *   wifi_provider:   starlink | viasat | panasonic | thales | none | other | unknown  (7)
 *   starlink_status: confirmed | negative | unknown                  (3)
 *   vendor:          fr24 | flightaware | united | qatar | alaska | adsb | indexnow (7)
 *   op_carrier:      ua | oo | yx | g7 | c5 | yv | zw | other | unknown      (9)
 *   kind:            missing_from_fleet | inactive_in_fleet                 (2)
 *   status:          success | error | rate_limited | timeout | killed |
 *                    exit_error | parse_error | spawn_error | partial |
 *                    aborted | scrape_error | noop | shed            (~13)
 *   reason:          breaker | bucket | queue | budget — fr24 assignments|routes
 *                    status:shed only (normalizeLookupShedReason)      (4);
 *                    vanished | failed — sheet.tab_held only
 *                    (normalizeSheetHoldReason)                          (2);
 *                    checking_browser.dropped only: none | not_linux |
 *                    not_root | no_user | no_setpriv | no_wrapper |
 *                    no_binary | no_user_list | preflight_failed |
 *                    not_taken | other (normalizeBrowserDropReason)     (11)
 *   word:            fr24.flight_status only: scheduled | estimated | delayed |
 *                    canceled | cancelled | cancellation | departed | landed |
 *                    diverted | unknown | missing | other
 *                    (normalizeFlightStatus)                           (12)
 *   asked:           fr24.list_reply only: 20 | 25 | 50 | other
 *                    (normalizeListAsked)                              (4)
 *   rows:            fr24.list_reply only: 0 | 1-19 | 20 | 21-24 | 25 |
 *                    26-49 | 50 | over_50 | refused | failed
 *                    (normalizeListRows)                              (10)
 *   order:           fr24.list_reply only: latest_first | earliest_first |
 *                    mixed | none (normalizeListOrder)                 (4)
 *   reach:           fr24.list_reply only: date | gap | later | earlier |
 *                    unplaced | departed | ahead | none
 *                    (normalizeListReach)                              (8)
 *   caller:          page | api | extension | mcp | other — fr24 assignments|routes
 *                    status:shed and flight_lookup.untracked only
 *                    (classifyLookupCaller; mcp from the route)          (5)
 *   job, class:      united_check.held only: verifier | discovery, and
 *                    settle | reconfirm | sighted (closed unions in
 *                    united-check-budget.ts; sighted is discovery's alone) (2, 3);
 *                    united_check.due_no_flight carries class alone,
 *                    united_check.refused job alone
 *   bucket:          api | mcp | page — http.rate_limited only (the limiter's meter) (3)
 *   key_kind:        v4 | v6_64 | v6_addr | other — http.rate_limited and
 *                    http.rate_limit_exempt only: what one limiter count
 *                    covered (client-ip.ts capKeyKind)                   (4)
 *   address_group:   http.body_unsized only: cloudflare | no_peer | local |
 *                    no_hop | unlisted_edge | direct | other
 *                    (normalizeArrivalPath, the same words as
 *                    http.unverified's reason)                           (7)
 *   http_status:     upstream HTTP status code on vendor.request error/
 *                    rate_limited emits (fr24 only)                  (~10)
 *   result:          three disjoint enums share this key, so a `sum by {result}`
 *                    across starlink.* blends unrelated things:
 *                    verification.check       success | error | aircraft_mismatch |
 *                                             tail_unknown | not_published        (5)
 *                    adsb_shadow.observations match | mismatch | no_assignment |
 *                                             no_callsign | non_revenue |
 *                                             low_speed | airborne_total          (7)
 *                    flight.lookup_result     mirrors `outcome`                   (+4 new)
 *                                                                          union (16)
 *   dataset:         mirrors `job` on data.freshness_seconds             (~7)
 *   prefix:          flight_lookup.untracked: registry IATA codes + 27 named
 *                    carriers | other (~33)
 *   client_class:    classifyRequest: extension | other-extension, else
 *                    classifyUserAgent: claude | googleother | googlebot |
 *                    bingbot | gptbot | perplexity | seo-crawler | meta-ai |
 *                    social | scraper | extension | bot | browser |
 *                    unknown; mcp for /mcp                           (16)
 *                    mcp.tool_call/tool_duration_ms use classifyMcpClient:
 *                    claude | chatgpt | cursor | vscode | bot | other |
 *                    unknown                                         (+3 new)
 *   ext_version:     1.x | 2.0 | 2.x | other | none — only when
 *                    client_class:extension                          (5)
 *   fetch_purpose:   person | index | training | other — only when
 *                    client_class is an assistant company's fetcher
 *                    (claude | gptbot | perplexity | meta-ai), read from
 *                    the same agent names NAMED_CRAWLERS matches
 *                    (classifyFetchPurpose)                          (4)
 *   visit_source:    http.request only (classifyVisitSource): extension |
 *                    search | assistant | mcp-link | social | calendar |
 *                    opensearch | own | direct | other | none        (11)
 *                    plus social-<network> for the ten SOCIAL_NETWORKS:
 *                    reddit | x | facebook | instagram | threads |
 *                    linkedin | youtube | bluesky | hackernews |
 *                    flyertalk                                       (+10)
 *   engine:          landing only, and only where source:search
 *                    (classifySearchEngine): google | bing | duckduckgo |
 *                    yahoo | other                                   (5)
 *   referrer:        landing.referrer only (classifyReferringSite): a
 *                    registrable domain in one of 20 per-process slots |
 *                    none | utm | ip | invalid | unlisted            (≤25)
 *   dest, activated: landing.referrer only: document | iframe | empty |
 *                    other | none (classifyFetchDest); yes | no
 *                    (classifyActivation)                             (5, 2)
 *   in_total:        fleet.left only (normalizeInTotal): yes | no     (2)
 *   market:          http.request only (classifyMarket): home | abroad |
 *                    unknown, against the site's home market      (3)
 *   preload:         http.request only (classifyPreload): none | prefetch |
 *                    prerender, a load the browser made ahead of a click (3)
 *   confidence:      high | medium | low | none                      (4)
 *   outcome:         verified_yes | verified_no | type_yes | type_no |
 *                    predicted | no_data | error                     (7)
 *                    answer_record.flights: right | wrong |
 *                    unplaced_right | unplaced_wrong | unheard |
 *                    unclear | late (normalizeAnswerOutcome)         (7)
 *   tool:            8 MCP tool names (TOOL_NAMES) | unknown         (~9)
 *   probe:           mcp.tool_call only: none | name | sweep, a directory's
 *                    or health checker's probe (normalizeMcpProbe)    (3)
 *   state:           watch.feed_fetch: prediction | yes | no | swap | none |
 *                    flown | flown_unknown | cancelled               (8)
 *                    checking_browser.dropped: dropped | same_user |
 *                    refused                                         (3)
 *   surface:         watch.cta_shown: check_flight                   (1)
 *                    flight_answer.view: undated | recent; none on a
 *                    dated answer (normalizeAnswerLine)              (2)
 *   action:          share.control: shown | sheet | copy (normalizeShareAction) (3)
 *                    recent.checks: shown | opened | cleared (normalizeRecentAction) (3)
 *                    fleet_page.step: chip | check | free | focused |
 *                    sent | missed (normalizeFleetStepWord), with a
 *                    screen tag as fleet_page.view's                     (6)
 *                    flight_answer.extension_line: shown | opened |
 *                    about (normalizeExtensionLineAction)                (3)
 *                    flight_notice: subscribed | unsubscribed | sent | gone |
 *                    failed | expired (normalizeNoticeAction)            (6)
 *                    fleet_page.hangar_replay: started | linked |
 *                    finished | auto | autoend | autostop
 *                    (normalizeHangarReplayAction)                       (6)
 *                    home_page.step: shown | focused | typed | sent |
 *                    scrolled | route_focused | route_sent | route_dated
 *                    (normalizeHomeStepWord)                             (8)
 *                    check_trip.step: shown | read | answered
 *                    (normalizeCheckTripStep)                            (3)
 *                    flight_answer.view: type_asked | type_entered |
 *                    route_asked | route_entered, on a hub answer whose
 *                    airline's statement asks for a type or a route
 *                    (normalizeStatementAskStep), or looked_up, on an
 *                    undated page that looked its next departure up       (5)
 *   answer:          flight_answer.view: yes | no | likely | unknown |
 *                    not_found (normalizeAnswerKind)                     (5)
 *   reason:          flight_answer.view only on a dated no or likely
 *                    answer that drew no route line: off | flown |
 *                    passed | far | failed | no_route | unlisted |
 *                    none_likely | not_better | other_route
 *                    (normalizeRouteLineMiss)                           (10)
 *                    flight_lookup.untracked only when no airline code
 *                    could be read from the input: number_only |
 *                    code_only | too_long | word_number | words | other
 *                    (classifyUnparsedShape)                             (6)
 *   via:             plan.view: link | form (normalizePlanVia)           (2)
 *                    newly_equipped.view: since, a view that came through
 *                    the "since your last visit" line's link; none on any
 *                    other (normalizeInstallLogVia)                      (1)
 *   found:           plan.view: found | none (normalizePlanFound)        (2)
 *   part:            fleet_page.view: fleet | hangar | likely (normalizeFleetPart) (3)
 *                    newly_equipped.view: likely, its likely list; none on
 *                    the log's own view                              (1)
 *   screen:          fleet_page.view, home_page.step: narrow | wide
 *                    (normalizeScreenWidth)                              (2)
 *   source:          source.* metrics only: SourceId in database/source-health.ts (17).
 *                    home_page.step: how the visit arrived, search |
 *                    assistant | social | link | extension | opensearch |
 *                    other | own | direct (normalizeHomeArrival; homeArrival
 *                    in landing.ts)                                    (9)
 *                    (scraper.sync and others carry their own `source` values)
 *   kind:            source.failure: error | timeout | blocked | empty | refused |
 *                    partial                                         (6);
 *                    missing | unpublished — cloudflare_ranges.differ only
 *                    (normalizeRangeDrift)                            (2)
 *   reason:          http.unverified only: no_peer | local | no_hop |
 *                    unlisted_edge | direct (normalizeArrivalPath; arrivalPath
 *                    in server/client-ip.ts)                          (5)
 */

import { canonicalFlightInput, detectAirline } from "../airlines/flight-number";
import {
  AIRLINES,
  SUBFLEET_KEYS,
  type SiteConfig,
  operatorIatas,
  resolveSite,
} from "../airlines/registry";
import { ARRIVAL_PATHS, type ArrivalPath } from "../server/client-ip";
import { DROP_REASON_WORDS } from "../utils/checking-browser";
import { CHROME_EXTENSION_ID } from "../utils/chrome-extension";
import { tracer } from "./tracer";
import {
  ANSWER_KINDS,
  ANSWER_LINE_SURFACES,
  type AnswerKind,
  type AnswerSurface,
  CHECK_TRIP_STEPS,
  type CheckTripStep,
  EXTENSION_LINE_ACTIONS,
  type ExtensionLineAction,
  FLEET_PARTS,
  FLEET_STEP_WORDS,
  FLOWN_SAID,
  type FleetPart,
  type FleetStep,
  type FlownSaid,
  HANGAR_REPLAY_ACTIONS,
  HOME_ARRIVALS,
  HOME_STEP_WORDS,
  type HangarReplayAction,
  type HomeArrival,
  type HomeStep,
  INSTALL_LOG_VIAS,
  type InstallLogVia,
  PLAN_FOUNDS,
  PLAN_VIAS,
  type PlanFound,
  type PlanVia,
  ROUTE_LINE_ACTIONS,
  ROUTE_LINE_ANSWERS,
  ROUTE_LINE_MISSES,
  type RouteLineAction,
  type RouteLineAnswer,
  type RouteLineMiss,
  SCREEN_WIDTHS,
  STATEMENT_ASK_STEPS,
  type ScreenWidth,
  type StatementAskStep,
} from "./view-words";

export type Tags = Record<string, string | number>;

// Default `airline` injected per-call instead of globally in tracer.init(),
// because DogStatsD concatenates global + per-call tags (`airline:hawaiian,united`).
function withDefaultAirline(tags?: Tags): Tags {
  if (tags && "airline" in tags) return tags;
  return { ...tags, airline: "unmapped" };
}

export const metrics = {
  increment: (name: string, tags?: Tags, by = 1) => {
    tracer.dogstatsd.increment(`starlink.${name}`, by, withDefaultAirline(tags));
  },

  gauge: (name: string, value: number, tags?: Tags) => {
    tracer.dogstatsd.gauge(`starlink.${name}`, value, withDefaultAirline(tags));
  },

  /**
   * Distribution — server-side aggregated, globally accurate percentiles.
   * Use for: latencies, sizes, and periodic state snapshots you want to
   * sum/avg across tag dimensions in Datadog.
   */
  distribution: (name: string, value: number, tags?: Tags) => {
    tracer.dogstatsd.distribution(`starlink.${name}`, value, withDefaultAirline(tags));
  },
};

// ============ Tag normalizers ============

// The aircraft_type tag rides the shared free-text normalizer (one matcher
// for metrics, fleet pages, and the registry's type→wifi tables).
export { normalizeAircraftType } from "../airlines/aircraft-families";

/**
 * Normalize wifi provider to a bounded lowercase set.
 * Handles blank strings (common in DB) and case variance.
 */
export function normalizeWifiProvider(raw: string | null | undefined): string {
  if (!raw || raw.trim() === "") return "unknown";
  const lower = raw.trim().toLowerCase();
  // Known providers pass through; anything unexpected buckets to "other"
  if (["starlink", "viasat", "panasonic", "thales", "none"].includes(lower)) {
    return lower;
  }
  return "other";
}

export function normalizeFleet(raw: string | null | undefined): string {
  return raw && SUBFLEET_KEYS.has(raw) ? raw : "unknown";
}

export function normalizeStarlinkStatus(raw: string | null | undefined): string {
  if (raw === "confirmed" || raw === "negative") return raw;
  return "unknown";
}

/** `in_total` on `fleet.left`: whether the plane was in the airline's total. */
export function normalizeInTotal(inTotal: boolean): "yes" | "no" {
  return inTotal ? "yes" : "no";
}

// UA mainline plus its Express operators; anything else buckets to "other".
const UA_OPERATING_CARRIERS = new Set(operatorIatas("UA"));
export function normalizeOpCarrier(raw: string | null | undefined): string {
  if (!raw || raw.trim() === "") return "unknown";
  const code = raw.trim().toUpperCase();
  return UA_OPERATING_CARRIERS.has(code) ? code.toLowerCase() : "other";
}

// passenger.probe outcome is client-supplied — closed enum or it's a cardinality bomb.
const PROBE_OUTCOMES = new Set([
  "onboard_reachable",
  "onboard_unreachable",
  "timeout",
  "manual_report",
  "unknown",
]);
export function normalizeProbeOutcome(raw: string | null | undefined): string {
  if (!raw) return "unknown";
  return PROBE_OUTCOMES.has(raw) ? raw : "other";
}

/** passenger.probe airborne_match: the stored flag as a tag, so the banner's
 * hit rate reads from the counter. `none` = the post named no flight we
 * recognise, so there was nothing to match. */
export function normalizeAirborneMatch(
  claimedFlight: string | null | undefined,
  matched: boolean
): "yes" | "no" | "none" {
  if (!claimedFlight) return "none";
  return matched ? "yes" : "no";
}

// Bounded user-agent classification, most-specific first. Still a fixed enum —
// never the raw UA — but the named crawlers are split out: collapsing every
// crawler into one `bot` bucket meant no metric could see a single engine's
// behaviour change, so a Bingbot surge that was a third of all traffic was
// invisible to every dashboard and monitor.
const BOT_UA = /bot|spider|crawler|curl|wget|python-requests|go-http-client|headless|httpclient/i;

/** Order matters: GoogleOther/Google-Extended must be tested before Googlebot. */
const NAMED_CRAWLERS: ReadonlyArray<readonly [string, RegExp]> = [
  ["claude", /Claude-User|ClaudeBot|anthropic/i],
  ["googleother", /GoogleOther|Google-Extended/i],
  ["googlebot", /Googlebot|Storebot-Google|Google-InspectionTool/i],
  ["bingbot", /bingbot|adidxbot|BingPreview/i],
  ["gptbot", /GPTBot|OAI-SearchBot|ChatGPT-User/i],
  ["perplexity", /PerplexityBot|Perplexity-User/i],
  ["seo-crawler", /AhrefsBot|SemrushBot|DotBot|MJ12bot|PetalBot|DataForSeoBot|BLEXBot/i],
  // Meta's AI crawlers (training, Meta AI search, Meta AI's live fetcher) sat
  // in `social` and were nearly all of it; `social` is now link previews only.
  ["meta-ai", /meta-externalagent|meta-externalfetcher|meta-webindexer/i],
  ["social", /facebookexternalhit|Twitterbot|Slackbot|Discordbot/i],
];

// Agents that dress as a browser but are one known scraper, matched as the
// whole string so a real browser on the same version is never caught by a
// looser pattern. The first: ~20,000 flight and route pages a week from ~1,600
// addresses, all with this exact Chrome 139 agent (Nov 2026). It undercounts by
// design: the scraper leaves `scraper` the day it changes one character, and
// the few people still on that exact Chrome build are counted here with it.
const KNOWN_SCRAPER_AGENTS: ReadonlySet<string> = new Set([
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36",
]);
// Scrapers that give their own name, which no browser carries, so the name is
// enough and a version bump stays in the class. PageIndexer sends "Mozilla/5.0
// (compatible; PageIndexer/1.0)": 2,497 requests to Alaska's site from one
// address on 25 Nov 2026, counted as `browser` for the "Mozilla".
const NAMED_SCRAPER_AGENTS = /\bPageIndexer\b/i;

// The header is a stranger's text. Real agents run under ~300 characters;
// past this cap the rest is never read, so a huge value costs nothing to class.
const MAX_UA_LENGTH = 512;

// The team's own post-deploy check names itself in its agent. It is `bot`, not
// a class of its own (the client_class budget is spent), so it leaves the
// browser and MCP-client counts that reach is judged by. Anyone can copy the
// name: that only moves their requests out of those counts. `bot` is metered,
// budgeted and served exactly like any other non-browser caller.
const OWN_MONITOR_AGENT = /\bua-starlink-live-check\b/i;

export function isOwnMonitorAgent(ua: string | null | undefined): boolean {
  return (
    !!ua && OWN_MONITOR_AGENT.test(ua.length > MAX_UA_LENGTH ? ua.slice(0, MAX_UA_LENGTH) : ua)
  );
}

export function classifyUserAgent(raw: string | null | undefined): string {
  if (!raw) return "unknown";
  const ua = raw.length > MAX_UA_LENGTH ? raw.slice(0, MAX_UA_LENGTH) : raw;
  if (/UA-Starlink-Extension|starlink-tracker-ext/i.test(ua)) return "extension";
  if (OWN_MONITOR_AGENT.test(ua)) return "bot";
  if (KNOWN_SCRAPER_AGENTS.has(ua) || NAMED_SCRAPER_AGENTS.test(ua)) return "scraper";
  for (const [bucket, re] of NAMED_CRAWLERS) {
    if (re.test(ua)) return bucket;
  }
  if (BOT_UA.test(ua)) return "bot";
  if (/Mozilla|AppleWebKit|Gecko|Chrome|Safari|Firefox/i.test(ua)) return "browser";
  return "unknown";
}

// ============ What an assistant's fetcher was fetching for ============

export const FETCH_PURPOSES = ["person", "index", "training", "other"] as const;
export type FetchPurpose = (typeof FETCH_PURPOSES)[number];

/**
 * Each assistant company sends its crawling and its fetches for a person under
 * one `client_class`, because the class is the company. From 27 Nov 2026 that
 * made the one channel we care about unreadable: ChatGPT-User (a page fetched
 * because someone asked a question) and GPTBot (training crawl) both read
 * `gptbot`, so a fall in people's fetches had to be estimated from route
 * shares. This splits the class by the agent name NAMED_CRAWLERS already
 * matched — still a fixed word, never the agent string, and no address.
 *
 * Within a class, most-specific first; the names are the companies' own
 * published fetchers:
 *   person   — fetched now because a person asked (Claude-User, ChatGPT-User,
 *              Perplexity-User, meta-externalfetcher)
 *   index    — building a search index the assistant answers from
 *              (Claude-SearchBot, OAI-SearchBot, PerplexityBot,
 *              meta-webindexer)
 *   training — collecting pages for model training (ClaudeBot, GPTBot,
 *              meta-externalagent, which Meta documents as training and
 *              product indexing together)
 *   other    — the class matched on a looser name (bare "anthropic"), or the
 *              company shipped a fetcher we don't know yet. A run of `other`
 *              is the signal to look at a new agent name.
 */
const ASSISTANT_FETCH_PURPOSES: ReadonlyMap<
  string,
  ReadonlyArray<readonly [FetchPurpose, RegExp]>
> = new Map([
  [
    "claude",
    [
      ["person", /Claude-User/i],
      ["index", /Claude-SearchBot/i],
      ["training", /ClaudeBot/i],
    ],
  ],
  [
    "gptbot",
    [
      ["person", /ChatGPT-User/i],
      ["index", /OAI-SearchBot/i],
      ["training", /GPTBot/i],
    ],
  ],
  [
    "perplexity",
    [
      ["person", /Perplexity-User/i],
      ["index", /PerplexityBot/i],
    ],
  ],
  [
    "meta-ai",
    [
      ["person", /meta-externalfetcher/i],
      ["index", /meta-webindexer/i],
      ["training", /meta-externalagent/i],
    ],
  ],
]);

/**
 * `null` for every other `client_class` — only an assistant company's fetchers
 * carry the word, so no other metric series gains a tag.
 */
export function classifyFetchPurpose(
  clientClass: string,
  raw: string | null | undefined
): FetchPurpose | null {
  const names = ASSISTANT_FETCH_PURPOSES.get(clientClass);
  if (!names) return null;
  if (!raw) return "other";
  const ua = raw.length > MAX_UA_LENGTH ? raw.slice(0, MAX_UA_LENGTH) : raw;
  for (const [purpose, re] of names) {
    if (re.test(ua)) return purpose;
  }
  return "other";
}

// The extension's service worker fetches with the stock Chrome UA, so the UA
// regex above never fires for it: v2.0.1+ says so with `client=ext-<version>`,
// and any extension fetch may carry its Origin. Only our own store ID counts
// as "extension" — a copycat reusing the API is a different audience.
const OWN_EXTENSION_ORIGIN = `chrome-extension://${CHROME_EXTENSION_ID}`;
const EXT_CLIENT_RE = /^ext-(\d{1,2})\.(\d{1,3})\.(\d{1,3})$/;
const FOREIGN_EXTENSION_ORIGIN_RE = /^(chrome|moz|safari-web)-extension:\/\//;

export function classifyRequest(req: Request, url: URL): string {
  if (EXT_CLIENT_RE.test(url.searchParams.get("client") ?? "")) return "extension";
  const origin = req.headers.get("origin");
  if (origin === OWN_EXTENSION_ORIGIN) return "extension";
  if (origin && FOREIGN_EXTENSION_ORIGIN_RE.test(origin)) return "other-extension";
  return classifyUserAgent(req.headers.get("user-agent"));
}

/** `none` is an extension request with no client param: every build before 2.0.1. */
export function normalizeExtVersion(client: string | null | undefined): string {
  if (!client) return "none";
  const m = client.match(EXT_CLIENT_RE);
  if (!m) return "other";
  if (m[1] === "1") return "1.x";
  // 2.1 is the first leg-scoped build; its own bucket keeps the leg-scope
  // rollout readable against 2.0 without re-bucketing any shipped series.
  if (m[1] === "2") return m[2] === "0" ? "2.0" : m[2] === "1" ? "2.1" : "2.x";
  return "other";
}

/**
 * `client_class`, plus `ext_version` on extension traffic only and
 * `fetch_purpose` on an assistant company's fetchers only.
 */
export function requestClientTags(req: Request, url: URL): Tags & { client_class: string } {
  const clientClass = classifyRequest(req, url);
  if (clientClass === "extension") {
    return {
      client_class: clientClass,
      ext_version: normalizeExtVersion(url.searchParams.get("client")),
    };
  }
  const purpose = classifyFetchPurpose(clientClass, req.headers.get("user-agent"));
  return purpose
    ? { client_class: clientClass, fetch_purpose: purpose }
    : { client_class: clientClass };
}

// ============ Visit source ============

/**
 * Where a request came from, as one of twenty-three fixed words. The referrer, origin
 * and utm_source are read here and in classifyReferringSite, and only words
 * leave: no path or query of the referring page reaches a metric, span or log,
 * and no host but the registrable domain classifyReferringSite gives to
 * `landing.referrer` for an "other" or "sister" arrival.
 *
 * A social arrival carries its network's name when the network is one of
 * ten, as `social-<network>`; every other social site stays `social`. All of
 * them start with "social", so `visit_source:social*` sums what the single
 * value `social` held before the networks were named.
 */
export const VISIT_SOURCES = [
  "extension",
  "search",
  "assistant",
  "mcp-link",
  "extension-link",
  "social",
  "social-reddit",
  "social-x",
  "social-facebook",
  "social-instagram",
  "social-threads",
  "social-linkedin",
  "social-youtube",
  "social-bluesky",
  "social-hackernews",
  "social-flyertalk",
  "calendar",
  "opensearch",
  "own",
  "sister",
  "direct",
  "other",
  "none",
] as const;
export type VisitSource = (typeof VISIT_SOURCES)[number];
const VISIT_SOURCE_SET: ReadonlySet<string> = new Set(VISIT_SOURCES);
type SocialSource = Extract<VisitSource, `social${string}`>;
type OutsideSource = "search" | "assistant" | SocialSource;

// Registrable domains; a host matches as the domain itself or any subdomain.
// The social rows hold the hosts that read "social" before the networks were
// named, each under its network; a host added here is a new social arrival,
// not a renamed one.
const SOURCE_DOMAINS: ReadonlyArray<
  readonly [Exclude<OutsideSource, "search">, readonly string[]]
> = [
  [
    "assistant",
    [
      "chatgpt.com",
      "chat.openai.com",
      "claude.ai",
      "perplexity.ai",
      "gemini.google.com",
      "copilot.microsoft.com",
      "grok.com",
      "meta.ai",
      "chat.mistral.ai",
      "chat.deepseek.com",
      "poe.com",
      "you.com",
      "phind.com",
    ],
  ],
  ["social-reddit", ["reddit.com"]],
  // t.co is the page X puts between a post and the link, so that the
  // destination sees a referrer at all.
  ["social-x", ["t.co", "twitter.com", "x.com"]],
  ["social-facebook", ["facebook.com"]],
  ["social-instagram", ["instagram.com"]],
  ["social-threads", ["threads.net", "threads.com"]],
  ["social-linkedin", ["linkedin.com", "lnkd.in"]],
  ["social-youtube", ["youtube.com"]],
  ["social-bluesky", ["bsky.app"]],
  ["social-hackernews", ["news.ycombinator.com"]],
  ["social-flyertalk", ["flyertalk.com"]],
  // Social, but not one of the ten named networks.
  ["social", ["tiktok.com", "pinterest.com"]],
];

/**
 * `engine` on `starlink.landing`, on search landings only: which engine's
 * results page sent the click, so a fall in search arrivals can be split by
 * engine without Search Console. Yahoo and DuckDuckGo are kept apart from
 * Bing although both show Bing's results: a fall in all three points at
 * Bing's index, a fall in one at that engine's own page.
 */
export const SEARCH_ENGINES = ["google", "bing", "duckduckgo", "yahoo", "other"] as const;
export type SearchEngine = (typeof SEARCH_ENGINES)[number];
const SEARCH_ENGINE_SET: ReadonlySet<string> = new Set(SEARCH_ENGINES);

// "search" is watched week by week, so it has to mean a results page as far
// as a host can say: these exact hosts (a leading "www." aside), never their
// subdomains. A portal's mail, finance, news, blog and forum hosts are "other".
const SEARCH_HOSTS: ReadonlyMap<string, SearchEngine> = new Map([
  ["bing.com", "bing"],
  ["cn.bing.com", "bing"],
  ["duckduckgo.com", "duckduckgo"],
  ["html.duckduckgo.com", "duckduckgo"],
  ["lite.duckduckgo.com", "duckduckgo"],
  ["search.yahoo.com", "yahoo"],
  // Yahoo Japan is another company, serving Google's results.
  ["search.yahoo.co.jp", "other"],
  ["yandex.com", "other"],
  ["yandex.ru", "other"],
  ["yandex.com.tr", "other"],
  ["ya.ru", "other"],
  ["baidu.com", "other"],
  ["m.baidu.com", "other"],
  ["ecosia.org", "other"],
  ["search.brave.com", "other"],
  ["kagi.com", "other"],
  ["startpage.com", "other"],
  ["qwant.com", "other"],
  ["search.naver.com", "other"],
  ["m.search.naver.com", "other"],
  ["search.aol.com", "other"],
]);
// Yahoo serves results from per-country hosts (uk.search.yahoo.com).
const YAHOO_SEARCH_SUFFIX = ".search.yahoo.com";
// google.com and Google's country hosts (google.de, google.co.uk,
// google.com.au, google.cat), bare or www. Every other google.* host, and
// every other subdomain (mail., news., docs.), is not search.
const GOOGLE_SEARCH_HOST = /^google\.(?:com|[a-z]{2}|com?\.[a-z]{2}|cat)$/;

function searchEngineOfHost(host: string): SearchEngine | null {
  const bare = host.startsWith("www.") ? host.slice(4) : host;
  if (GOOGLE_SEARCH_HOST.test(bare)) return "google";
  if (bare.endsWith(YAHOO_SEARCH_SUFFIX)) return "yahoo";
  return SEARCH_HOSTS.get(bare) ?? null;
}

// Maps, not object literals: a visitor chooses the key, and a plain object
// also answers for the names it inherits ("constructor", "__proto__").
// An Android app's referrer names its package where a site would name a host.
const ANDROID_PACKAGES: ReadonlyMap<string, OutsideSource> = new Map([
  ["com.google.android.googlequicksearchbox", "search"],
  ["com.reddit.frontpage", "social-reddit"],
  ["com.twitter.android", "social-x"],
  ["com.facebook.katana", "social-facebook"],
  ["com.linkedin.android", "social-linkedin"],
]);
const ANDROID_SEARCH_APPS: ReadonlyMap<string, SearchEngine> = new Map([
  ["com.google.android.googlequicksearchbox", "google"],
]);

// utm_source is free text; a bare product name counts like its host.
const UTM_ALIASES: ReadonlyMap<string, OutsideSource> = new Map([
  ["chatgpt", "assistant"],
  ["openai", "assistant"],
  ["perplexity", "assistant"],
  ["claude", "assistant"],
  ["copilot", "assistant"],
  ["gemini", "assistant"],
  ["reddit", "social-reddit"],
  ["twitter", "social-x"],
  ["facebook", "social-facebook"],
  ["linkedin", "social-linkedin"],
]);
// The utm_sources this site writes itself: the link inside a calendar event
// (utils/ics.ts), the live-page line that ends an MCP answer
// (api/mcp-live-page.ts), and the search template of the OpenSearch
// description (/opensearch.xml), which a browser fills with what was typed in
// its address bar.
const OWN_CALENDAR_UTM = "cal";
export const OWN_OPENSEARCH_UTM = "opensearch";
const OWN_MCP_UTM = "mcp";
const OWN_MCP_PARAM = `utm_source=${OWN_MCP_UTM}`;
// The link on the Chrome extension's badge (chrome-extension/lib.js,
// flightPageUrl), which opens the flight's page in a new tab with no referrer.
export const OWN_EXTENSION_LINK_UTM = "chrome-extension";
const OWN_EXTENSION_LINK_PARAM = `utm_source=${OWN_EXTENSION_LINK_UTM}`;

/**
 * Whether the URL carries the live-page link's mark exactly as
 * api/mcp-live-page.ts writes it: `utm_source=mcp` once in the query as
 * sent. "mcp-link" has to mean our own link, so another casing, an encoded
 * spelling, padding or a repeated mark is not the mark.
 *
 * An assistant that shows our link may add its own utm_source beside ours
 * (`utm_source=mcp&utm_source=chatgpt.com`). That is still our link, shown
 * by that assistant, the same as when its Referer says so; without this the
 * click would read "other" and leave the people measure. Any other second
 * value (empty, a social site, free text) names nobody we know, and the
 * address is then not the mark.
 */
function carriesOwnMcpMark(url: URL): boolean {
  const sent = url.search.slice(1).split("&");
  if (sent.filter((param) => param === OWN_MCP_PARAM).length !== 1) return false;
  const values = url.searchParams.getAll("utm_source");
  values.splice(values.indexOf(OWN_MCP_UTM), 1);
  return values.every((value) => sourceOfUtm(value) === "assistant");
}

/**
 * Whether the URL carries the extension badge link's mark exactly as
 * chrome-extension/lib.js writes it: `utm_source=chrome-extension` once in the
 * query as sent, and no other utm_source beside it. "extension-link" has to
 * mean a click on our badge, so any other spelling or company is not the mark.
 */
function carriesOwnExtensionLinkMark(url: URL): boolean {
  const sent = url.search.slice(1).split("&");
  return (
    sent.filter((param) => param === OWN_EXTENSION_LINK_PARAM).length === 1 &&
    url.searchParams.getAll("utm_source").length === 1
  );
}

function outsideSourceOfHost(host: string): OutsideSource | null {
  for (const [source, domains] of SOURCE_DOMAINS) {
    if (domains.some((d) => host === d || host.endsWith(`.${d}`))) return source;
  }
  return searchEngineOfHost(host) ? "search" : null;
}

/** own | search | assistant | social[-network] | other for a Referer or Origin value, null when it names nothing. */
/** `here` is the site serving the request, so a referrer on another of our
 * live sites reads `sister` and one on this site `own`. A site that is built
 * but not live may not be ours on the internet yet, so its name is read like
 * any outside host's until its `live` flag flips. */
function sourceOfReferrer(raw: string | null, here: SiteConfig | null): VisitSource | null {
  if (!raw || raw === "null") return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) return null;
  if (parsed.protocol === "android-app:") return ANDROID_PACKAGES.get(host) ?? "other";
  const own = resolveSite(host);
  if (own && (own.live || own.key === here?.key)) {
    return here && own.key !== here.key ? "sister" : "own";
  }
  return outsideSourceOfHost(host) ?? "other";
}

function sourceOfUtm(raw: string | null): VisitSource | null {
  if (!raw) return null;
  const value = raw.slice(0, 64).trim().toLowerCase();
  if (!value) return null;
  if (value === OWN_CALENDAR_UTM) return "calendar";
  if (value === OWN_OPENSEARCH_UTM) return "opensearch";
  // Reached only by a spelling carriesOwnMcpMark turned down: it is not our
  // link as written, and it names no assistant either.
  if (value === OWN_MCP_UTM) return "other";
  // A utm_source never proves a search visit (ads and newsletters say "google" too).
  const named = UTM_ALIASES.get(value) ?? outsideSourceOfHost(value);
  return named && named !== "search" ? named : "other";
}

/**
 * The first rule that fires wins:
 *  1. our extension, or another one, by `clientClass`                → extension
 *  2. Referer (else Origin) names a search engine, assistant or
 *     social site. A search engine on /api/* is some script on that
 *     engine's page: not a search visit, and not our extension
 *     either, which sends no referrer and is known by rule 1 alone.
 *     An assistant's referrer on a URL with our own MCP mark is
 *     still our link, shown inside that assistant                    → that class | mcp-link | other
 *  3. Referer/Origin is one of our own hosts: this site's, or another
 *     of ours (links between our sites send the origin alone,
 *     src/airlines/sister-links.ts)                                  → own | sister
 *  4. utm_source: our MCP link's exact mark, alone or beside an
 *     assistant's own (carriesOwnMcpMark), our extension badge
 *     link's exact mark, alone (carriesOwnExtensionLinkMark), our
 *     calendar's, our OpenSearch template's, an assistant's or a
 *     social site's                                                  → mcp-link | extension-link | calendar | opensearch | assistant | social[-network]
 *  5. Sec-Fetch-Site same-origin/same-site. Our pages send no
 *     referrer (Referrer-Policy: no-referrer), so this is how
 *     in-site clicks and our own scripts' calls are seen             → own
 *  6. any other referrer, origin or utm_source, or Sec-Fetch-Site
 *     cross-site with nothing named                                  → other
 *  7. Sec-Fetch-Site none: typed, bookmarked or opened from an app   → direct
 *  8. no signal at all: most robots and scripts                      → none
 *
 * A user agent alone never makes a request "assistant": an assistant's
 * fetcher is already `client_class` claude | gptbot | perplexity, and this
 * tag is about where a visit came from, not who is asking.
 *
 * "assistant" and "mcp-link" are both a person sent by an assistant, kept
 * apart by whose link they followed: "assistant" is the assistant's own
 * citation of a page (its referrer, or the utm_source it adds), "mcp-link"
 * the live-page link this site writes into its own MCP answers.
 *
 * "extension" is the extension's own lookups; "extension-link" is a person
 * who clicked its badge on Google Flights and landed on the flight's page.
 */
export function classifyVisitSource(req: Request, url: URL, clientClass: string): VisitSource {
  // The type promises one of twenty-three words; this holds it at run time too,
  // whatever a later edit to the rules or lists lets through.
  const source: unknown = visitSourceByRule(req, url, clientClass);
  return typeof source === "string" && VISIT_SOURCE_SET.has(source)
    ? (source as VisitSource)
    : "other";
}

function visitSourceByRule(req: Request, url: URL, clientClass: string): VisitSource {
  if (clientClass === "extension" || clientClass === "other-extension") return "extension";
  const here = resolveSite(req.headers.get("host") ?? url.hostname);
  const referred =
    sourceOfReferrer(req.headers.get("referer"), here) ??
    sourceOfReferrer(req.headers.get("origin"), here);
  if (referred === "search") return url.pathname.startsWith("/api/") ? "other" : "search";
  const ownMcpLink = carriesOwnMcpMark(url);
  if (referred === "assistant" && ownMcpLink) return "mcp-link";
  if (referred && referred !== "other") return referred;
  if (ownMcpLink) return "mcp-link";
  if (carriesOwnExtensionLinkMark(url)) return "extension-link";
  const utm = sourceOfUtm(url.searchParams.get("utm_source"));
  if (utm && utm !== "other") return utm;
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite === "same-origin" || fetchSite === "same-site") return "own";
  if (referred || utm || fetchSite === "cross-site") return "other";
  return fetchSite === "none" ? "direct" : "none";
}

function searchEngineOfReferrer(raw: string | null): SearchEngine | null {
  if (!raw || raw === "null") return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) return null;
  if (parsed.protocol === "android-app:") return ANDROID_SEARCH_APPS.get(host) ?? null;
  return searchEngineOfHost(host);
}

function normalizeSearchEngine(raw: string | null | undefined): SearchEngine {
  return raw && SEARCH_ENGINE_SET.has(raw) ? (raw as SearchEngine) : "other";
}

/**
 * `engine` for a request classifyVisitSource called "search": the engine
 * named by the Referer, else the Origin, in the same order rule 2 reads them.
 * Only words leave, never the host. Asked of any other request it answers
 * "other", so callers ask it of search visits alone.
 */
export function classifySearchEngine(req: Request): SearchEngine {
  return normalizeSearchEngine(
    searchEngineOfReferrer(req.headers.get("referer")) ??
      searchEngineOfReferrer(req.headers.get("origin"))
  );
}

// ============ Referring site ============

/**
 * `referrer` on `landing.referrer`: which site sent an arrival that
 * classifyVisitSource could only call "other". The one exception to "only the
 * word leaves": the referring host's registrable domain (forum.example.co.uk
 * → example.co.uk), never its subdomain, path, query or anything about the
 * person, and only on those arrivals. A fixed word otherwise:
 *   none     no Referer or Origin: the other site withheld it
 *            (rel="noreferrer", a no-referrer policy, a redirect that set one)
 *   utm      no referrer, only a utm_source naming nobody we know
 *   ip       a bare address in place of a host
 *   invalid  a Referer that is not an http(s) address with a host
 *   unlisted a domain past the slots below, or seen once so far
 *
 * The domains are held to REFERRING_SITE_SLOTS per process: a domain takes a
 * slot on its second arrival, so a one-off or forged Referer never takes one,
 * and once the slots are full every new domain reads `unlisted` until the next
 * start. An Android app's referrer names its package where a site would name a
 * host; it reads `android/<package>`, through the same slots.
 */
export const REFERRING_SITE_SLOTS = 20;
const REFERRING_SITE_WORDS = ["none", "utm", "ip", "invalid", "unlisted"] as const;
const REFERRING_SITE_WORD_SET: ReadonlySet<string> = new Set(REFERRING_SITE_WORDS);
// Candidates seen once; cleared when full so the set stays bounded too.
const REFERRING_SITE_CANDIDATES = 256;

// Public suffixes under which every name is a different owner. The country
// second levels (co.uk, com.au) are the rule below; these are the hosting
// suffixes most likely to carry a link, where the registrable domain is the
// name in front of the suffix (someone.github.io, not github.io).
const SHARED_SUFFIXES: ReadonlySet<string> = new Set([
  "github.io",
  "gitlab.io",
  "vercel.app",
  "netlify.app",
  "pages.dev",
  "workers.dev",
  "web.app",
  "firebaseapp.com",
  "herokuapp.com",
  "blogspot.com",
  "wordpress.com",
  "substack.com",
  "tumblr.com",
  "neocities.org",
  "glitch.me",
  "onrender.com",
  "fly.dev",
  "translate.goog",
]);
// A two-letter country code's generic second level: example.co.uk, example.com.au.
const COUNTRY_SECOND_LEVELS: ReadonlySet<string> = new Set([
  "co",
  "com",
  "net",
  "org",
  "gov",
  "edu",
  "ac",
  "or",
  "ne",
  "go",
  "gob",
  "nic",
]);
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ANDROID_PACKAGE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** The registrable domain of `host`, or a fixed word when it has none. */
export function registrableDomain(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (!h || h.length > 253) return "invalid";
  if (IPV4.test(h) || h.startsWith("[")) return "ip";
  const labels = h.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return "invalid";
  const last2 = labels.slice(-2).join(".");
  let take = 2;
  if (SHARED_SUFFIXES.has(last2)) take = 3;
  else if (labels.at(-1)?.length === 2 && COUNTRY_SECOND_LEVELS.has(labels.at(-2) ?? "")) take = 3;
  if (labels.length < take) return "invalid";
  return labels.slice(-take).join(".");
}

/** A raw Referer or Origin value's site, before the slots; null when it names nothing. */
function siteOfReferrerHeader(raw: string | null): string | null {
  if (!raw || raw === "null") return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return "invalid";
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "android-app:") {
    return ANDROID_PACKAGE.test(host) && host.length <= 100 ? `android/${host}` : "invalid";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "invalid";
  if (!host) return "invalid";
  return registrableDomain(host);
}

/** The process's slots for named referring sites. */
export class ReferringSiteSlots {
  private readonly named = new Set<string>();
  private readonly seenOnce = new Set<string>();

  constructor(private readonly slots: number = REFERRING_SITE_SLOTS) {}

  /** `site` itself once it holds a slot, else `unlisted`. Fixed words pass through. */
  admit(site: string): string {
    if (REFERRING_SITE_WORD_SET.has(site) || this.named.has(site)) return site;
    if (this.named.size >= this.slots) return "unlisted";
    if (this.seenOnce.has(site)) {
      this.seenOnce.delete(site);
      this.named.add(site);
      return site;
    }
    if (this.seenOnce.size >= REFERRING_SITE_CANDIDATES) this.seenOnce.clear();
    this.seenOnce.add(site);
    return "unlisted";
  }

  /** Holds a tag value to the words and the domains that hold a slot. */
  normalize(raw: string | null | undefined): string {
    if (!raw) return "unlisted";
    return REFERRING_SITE_WORD_SET.has(raw) || this.named.has(raw) ? raw : "unlisted";
  }
}

const referringSites = new ReferringSiteSlots();

/**
 * The `referrer` word for an arrival classified "other": the Referer's site,
 * else the Origin's, else none (or utm, when a utm_source was all it carried).
 */
export function classifyReferringSite(
  req: Request,
  url: URL,
  slots: ReferringSiteSlots = referringSites
): string {
  const site =
    siteOfReferrerHeader(req.headers.get("referer")) ??
    siteOfReferrerHeader(req.headers.get("origin")) ??
    (url.searchParams.get("utm_source")?.trim() ? "utm" : "none");
  return slots.normalize(slots.admit(site));
}

/**
 * `dest` on `landing.referrer`: what the browser loaded the page into, from
 * Sec-Fetch-Dest. A click or a typed address is a `document`; a page that
 * shows ours in a frame is an `iframe` (our pages refuse frames, so the
 * visitor saw nothing); a script's fetch() is `empty`. `none` when the header
 * is absent (Safari before 16.4, most scripts).
 */
export const FETCH_DESTS = ["document", "iframe", "empty", "other", "none"] as const;
export type FetchDest = (typeof FETCH_DESTS)[number];

export function classifyFetchDest(req: Request): FetchDest {
  const raw = req.headers.get("sec-fetch-dest")?.trim().toLowerCase();
  if (!raw) return "none";
  if (raw === "document" || raw === "empty") return raw;
  if (raw === "iframe" || raw === "frame") return "iframe";
  return "other";
}

/** `activated` on `landing.referrer`: yes when Sec-Fetch-User says a person's
 * click or keypress started the navigation, no otherwise (a script, a frame,
 * a redirect a page made by itself, or a browser that doesn't send it). */
export function classifyActivation(req: Request): "yes" | "no" {
  return req.headers.get("sec-fetch-user")?.trim() === "?1" ? "yes" : "no";
}

// ============ Market ============

export type Market = "home" | "abroad" | "unknown";

/**
 * Whether a request came from the site's home market, as one of three words.
 * The country is Cloudflare's cf-ipcountry, which only counts on a request
 * that came through Cloudflare (`viaCloudflare`): straight to the origin,
 * anyone can write the header. A value that is not two capital letters, and
 * Cloudflare's own XX (unknown) and T1 (Tor), are `unknown`. Only the word
 * leaves here: the country goes to no metric, span or log.
 */
export function classifyMarket(
  country: string | null | undefined,
  home: ReadonlySet<string>,
  viaCloudflare: boolean
): Market {
  if (!viaCloudflare || typeof country !== "string") return "unknown";
  if (!/^[A-Z]{2}$/.test(country) || country === "XX" || country === "T1") return "unknown";
  return home.has(country) ? "home" : "abroad";
}

// ============ Preload ============

export const PRELOADS = ["none", "prefetch", "prerender"] as const;
export type Preload = (typeof PRELOADS)[number];

// Every header a browser has used to say "nobody asked for this page yet":
// Sec-Purpose is the standard one (Chrome's speculation rules and its search
// prefetch proxy, Firefox's link prefetch), Purpose is what Chrome sent before
// it, X-Moz is Firefox's old one and X-Purpose Safari's.
const PRELOAD_HEADERS = ["sec-purpose", "purpose", "x-purpose", "x-moz"] as const;
// Real values are a few words ("prefetch;anonymous-client-ip"); the rest of a
// longer one is never read.
const MAX_PURPOSE_LENGTH = 128;

/**
 * Whether the browser loaded this ahead of any click, as one of three words.
 * Chrome marks a prerender as `prefetch;prerender`, so prerender is looked
 * for first. Safari's `preview` is a prefetch here. Only whole tokens count,
 * and only the word leaves: the header's text goes to no metric, span or log.
 *
 * A click that follows a prefetch or prerender is served from the browser's
 * copy and sends no second request, so these loads are possible arrivals,
 * not failed ones: `visit_source` is deliberately left as it would be for a
 * click.
 */
export function classifyPreload(req: Request): Preload {
  let prefetch = false;
  for (const name of PRELOAD_HEADERS) {
    const raw = req.headers.get(name);
    if (!raw) continue;
    // "prerender=?0" is a structured field's way of saying no.
    const tokens = raw
      .slice(0, MAX_PURPOSE_LENGTH)
      .toLowerCase()
      .split(/[;,\s]+/)
      .filter((t) => !t.endsWith("=?0"))
      .map((t) => t.split("=")[0]);
    if (tokens.includes("prerender")) return "prerender";
    if (tokens.includes("prefetch") || tokens.includes("preview")) prefetch = true;
  }
  return prefetch ? "prefetch" : "none";
}

const LOOKUP_CALLERS = ["page", "api", "extension", "mcp", "other"] as const;
export type LookupCaller = (typeof LOOKUP_CALLERS)[number];
const LOOKUP_CALLER_SET: ReadonlySet<string> = new Set(LOOKUP_CALLERS);

export function normalizeLookupCaller(raw: string | null | undefined): LookupCaller {
  return raw && LOOKUP_CALLER_SET.has(raw) ? (raw as LookupCaller) : "other";
}

const LOOKUP_SHED_REASONS = ["breaker", "bucket", "queue", "budget"] as const;
export type LookupShedReason = (typeof LOOKUP_SHED_REASONS)[number];
const LOOKUP_SHED_REASON_SET: ReadonlySet<string> = new Set(LOOKUP_SHED_REASONS);

/** An unknown reason reads as `queue`, the reason every shed had before the others existed. */
export function normalizeLookupShedReason(raw: string | null | undefined): LookupShedReason {
  return raw && LOOKUP_SHED_REASON_SET.has(raw) ? (raw as LookupShedReason) : "queue";
}

const FLIGHT_STATUS_WORDS = [
  "scheduled",
  "estimated",
  "delayed",
  "canceled",
  "cancelled",
  "cancellation",
  "departed",
  "landed",
  "diverted",
  "unknown",
  "missing",
  "other",
] as const;
export type FlightStatusWord = (typeof FLIGHT_STATUS_WORDS)[number];
const FLIGHT_STATUS_WORD_SET: ReadonlySet<string> = new Set(FLIGHT_STATUS_WORDS);

/** The FR24 feed's status word for one flight; `missing` where it sent none. */
export function normalizeFlightStatus(raw: string | null | undefined): FlightStatusWord {
  const word = raw?.trim().toLowerCase();
  if (!word) return "missing";
  return FLIGHT_STATUS_WORD_SET.has(word) ? (word as FlightStatusWord) : "other";
}

const LIST_ASKED = new Set([20, 25, 50]);
/** Rows asked of an FR24 list. */
export const normalizeListAsked = (asked: number): string =>
  LIST_ASKED.has(asked) ? String(asked) : "other";

/** Rows an FR24 list came back with: the lengths a list is likely cut to stand
 * alone, so a cut shows as a pile on one of them. */
export function normalizeListRows(rows: number | "refused" | "failed"): string {
  if (typeof rows === "string") return rows;
  if (rows <= 0) return "0";
  if (rows < 20) return "1-19";
  if (rows > 50) return "over_50";
  if (rows === 20 || rows === 25 || rows === 50) return String(rows);
  return rows < 25 ? "21-24" : "26-49";
}

const LIST_ORDERS: ReadonlySet<string> = new Set(["latest_first", "earliest_first", "mixed"]);
export const normalizeListOrder = (raw: string): string => (LIST_ORDERS.has(raw) ? raw : "none");

const LIST_REACHES = [
  "date",
  "gap",
  "later",
  "earlier",
  "unplaced",
  "departed",
  "ahead",
  "none",
] as const;
/** How far an FR24 list reaches (src/api/fr24-listing.ts). */
export type ListReach = (typeof LIST_REACHES)[number];
const LIST_REACH_SET: ReadonlySet<string> = new Set(LIST_REACHES);
export const normalizeListReach = (raw: string): ListReach =>
  LIST_REACH_SET.has(raw) ? (raw as ListReach) : "none";

/**
 * Who a shed live lookup was for, on /api/*. `extension` is our own store
 * build only (classifyRequest); `page` is a browser on one of our own pages,
 * by the same rule that makes a visit `own`; `api` is any other request with a
 * browser's agent: the API opened directly, called from someone else's page,
 * or a script dressed as a browser. The rest, a copycat extension, a named
 * tool or crawler, a bare script, is `other`. `mcp` is never returned here:
 * the /mcp route sets it. A script can forge any of these headers, so read
 * `page` as "says it is our page".
 */
export function classifyLookupCaller(req: Request, url: URL): LookupCaller {
  const clientClass = classifyRequest(req, url);
  if (clientClass === "extension") return "extension";
  if (clientClass !== "browser") return "other";
  const visit = classifyVisitSource(req, url, clientClass);
  return visit === "own" || visit === "sister" ? "page" : "api";
}

/** `client_class` for /mcp tool calls, which carry no request of their own to classify. */
export function mcpClientTags(): Tags {
  return { client_class: "mcp" };
}

// MCP is stateless here, so a tools/call never carries the initialize
// handshake's clientInfo — the user agent is the only per-call signal.
// Patterns from production /mcp spans: Claude-User (claude.ai connectors),
// claude-code/x, the Claude desktop app's "Claude/x" Electron UA,
// openai-mcp/x (ChatGPT), codex-mcp-client/x (OpenAI's Codex), Cursor/x.
const MCP_CLIENTS: ReadonlyArray<readonly [string, RegExp]> = [
  ["claude", /Claude-User|claude-code|\bClaude\/|anthropic/i],
  ["chatgpt", /openai-mcp|ChatGPT|codex-mcp-client/i],
  ["cursor", /^Cursor\//i],
  ["vscode", /vscode|Visual Studio Code|Copilot/i],
];

/** claude | chatgpt | cursor | vscode | bot | other | unknown */
export function classifyMcpClient(ua: string | null | undefined): string {
  if (!ua) return "unknown";
  if (isOwnMonitorAgent(ua)) return "bot";
  for (const [bucket, re] of MCP_CLIENTS) {
    if (re.test(ua)) return bucket;
  }
  return BOT_UA.test(ua) ? "bot" : "other";
}

/**
 * Canonical lowercase-name airline tag for metrics. Preserves Datadog history
 * (the global default has always been `airline:united`, not `airline:UA`).
 * Reads from AirlineConfig.metricTag so the registry stays the single source.
 */
export function normalizeAirlineTag(code: string | null | undefined): string {
  if (!code) return "unknown";
  return AIRLINES[code.toUpperCase()]?.metricTag ?? "unmapped";
}

/** airline tag for a flight number by its carrier prefix (SKW5212 → united). */
export function flightAirlineTag(flightNumber: string): string {
  return detectAirline(flightNumber)?.metricTag ?? "unmapped";
}

/** The methods the site answers or a browser sends; Bun hands a handler some
 * thirty more (PROPFIND, MKCOL, PURGE…) that only scanners use. */
const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "OPTIONS", "PUT", "PATCH", "DELETE"]);

/** `method` tag: one of seven, as sent (Datadog lowercases it), else OTHER. */
export function normalizeHttpMethod(method: string | null | undefined): string {
  return method && HTTP_METHODS.has(method) ? method : "OTHER";
}

/**
 * What the body guard did with a body of no stated length: `passed` it on to
 * the app, or refused it. `bodiless`: a method that carries no body here
 * (411); `over`: past the size limit (413); `shredded`: cut into more pieces
 * than its size allows (411); `broken`: the stream failed (400);
 * `unbuildable`: a method the request copy can't carry (400).
 */
export const BODY_OUTCOMES = [
  "passed",
  "bodiless",
  "over",
  "shredded",
  "broken",
  "unbuildable",
] as const;
export type BodyOutcome = (typeof BODY_OUTCOMES)[number];
const BODY_OUTCOME_SET: ReadonlySet<string> = new Set(BODY_OUTCOMES);

export function normalizeBodyOutcome(raw: string | null | undefined): BodyOutcome | "other" {
  return raw && BODY_OUTCOME_SET.has(raw) ? (raw as BodyOutcome) : "other";
}

/** airline tag for a reader/tenant scope: the hub scope is `all`, not an airline. */
export function normalizeScopeTag(scope: string): string {
  return scope === "ALL" ? "all" : normalizeAirlineTag(scope);
}

const MCP_ERROR_REASONS = new Set([
  "missing_argument",
  "invalid_argument",
  "unknown_airport",
  "same_airport",
  "not_tracked",
  "config",
  "exception",
  "not_held",
]);

/** `kind` on mcp.discovery: which document was fetched. */
export function normalizeDiscoveryKind(
  raw: string | null | undefined
): "card" | "catalog" | "other" {
  return raw === "card" || raw === "catalog" ? raw : "other";
}

/** `reason` on mcp.tool_call: why a call ended in an error, `none` otherwise;
 * `not_held` marks a success that held nothing on the airline asked for. */
export function normalizeMcpErrorReason(raw: string | null | undefined): string {
  if (!raw) return "none";
  return MCP_ERROR_REASONS.has(raw) ? raw : "other";
}

const MCP_ANSWERS = new Set([
  "firm",
  "estimate",
  "fleet_guess",
  "unknown",
  "empty",
  "refused",
  "none",
]);

/** `answer` on mcp.tool_call: how much the answer said, one of seven words
 * (docs/OBSERVABILITY.md); `none` for a tool whose answer is no verdict. */
export function normalizeMcpAnswer(raw: string | null | undefined): string {
  return raw && MCP_ANSWERS.has(raw) ? raw : "none";
}

/**
 * A flight or route answer's `answer` word, from the outcome and confidence
 * the same answer recorded on flight.lookup_result, so the two never disagree:
 * a checked aircraft or a published type is firm, a guess from the fleet's or
 * type's share is a fleet guess, any other estimate came from the flight's or
 * route's own history, and no data is unknown.
 */
export function mcpAnswerFromLookup(outcome: string, confidence: string): string {
  switch (outcome) {
    case "verified_yes":
    case "verified_no":
    case "type_yes":
    case "type_no":
      return "firm";
    case "predicted":
      return confidence === "low" ? "fleet_guess" : "estimate";
    default:
      return "unknown";
  }
}

const MCP_CALLED_AS = new Set(["listed", "alias", "unknown"]);

/** `called_as` on mcp.tool_call: the name sent was listed, an alias answered
 * as a listed tool, or unknown and refused. */
export function normalizeMcpCalledAs(raw: string | null | undefined): string {
  return raw && MCP_CALLED_AS.has(raw) ? raw : "listed";
}

const MCP_PROBES = new Set(["none", "name", "sweep"]);

/** `probe` on mcp.tool_call: `name` or `sweep` for a directory's or health
 * checker's probe (src/api/mcp-probe.ts), `none` for every other call. */
export function normalizeMcpProbe(raw: string | null | undefined): string {
  return raw && MCP_PROBES.has(raw) ? raw : "none";
}

const LEG_MATCHES = new Set(["exact", "origin", "unmatched", "no_data", "unscoped"]);
const LEG_REASONS = new Set([
  "none",
  "invalid_airport",
  "same_airport",
  "no_timezone",
  "ambiguous_leg",
]);
const LEG_OUTCOMES = ["yes", "no", "none"] as const;
const LEG_EFFECTS = new Set([
  "same",
  ...LEG_OUTCOMES.flatMap((from) =>
    LEG_OUTCOMES.filter((to) => to !== from).map((to) => `${from}_to_${to}`)
  ),
]);

export function normalizeLegMatch(raw: string | null | undefined): string {
  return raw && LEG_MATCHES.has(raw) ? raw : "other";
}

export function normalizeLegReason(raw: string | null | undefined): string {
  if (!raw) return "none";
  return LEG_REASONS.has(raw) ? raw : "other";
}

/** `same`, or `<unscoped>_to_<scoped>` over yes/no/none. */
export function normalizeLegEffect(raw: string | null | undefined): string {
  return raw && LEG_EFFECTS.has(raw) ? raw : "other";
}

// share.control: `shown` is the server's own word; the other two are all a
// browser may send, and any other text is refused, never counted.
export const SHARE_TAP_METHODS = ["sheet", "copy"] as const;
export type ShareTapMethod = (typeof SHARE_TAP_METHODS)[number];
export type ShareAction = "shown" | ShareTapMethod;

/** The tap's method when `raw` is exactly one of the two words, else null. */
export function normalizeShareAction(raw: string | null | undefined): ShareTapMethod | null {
  return SHARE_TAP_METHODS.find((m) => m === raw) ?? null;
}

// recent.checks: all three are words a browser sends; any other text is
// refused, never counted.
export const RECENT_ACTIONS = ["shown", "opened", "cleared"] as const;
export type RecentAction = (typeof RECENT_ACTIONS)[number];

/** The action when `raw` is exactly one of the three words, else null. */
export function normalizeRecentAction(raw: string | null | undefined): RecentAction | null {
  return RECENT_ACTIONS.find((a) => a === raw) ?? null;
}

// flight_answer.view and plan.view (server/view-count.ts): every word is one a
// browser sends; any other text is refused, never counted.
export function normalizeAnswerKind(raw: string | null | undefined): AnswerKind | null {
  return ANSWER_KINDS.find((k) => k === raw) ?? null;
}

/** A flight answer beacon's first word as its `surface` tag (null: a dated
 * answer, which carries none), or no match for any other text. */
export function normalizeAnswerLine(
  raw: string | null | undefined
): { surface: AnswerSurface | null } | null {
  return raw && Object.hasOwn(ANSWER_LINE_SURFACES, raw)
    ? { surface: ANSWER_LINE_SURFACES[raw as keyof typeof ANSWER_LINE_SURFACES] }
    : null;
}

export function normalizePlanVia(raw: string | null | undefined): PlanVia | null {
  return PLAN_VIAS.find((v) => v === raw) ?? null;
}

// newly_equipped.view's `via`: the log's view beacon's third word, sent only
// when the view came through the since-your-last-visit line; any other text
// is refused.
export function normalizeInstallLogVia(raw: string | null | undefined): InstallLogVia | null {
  return INSTALL_LOG_VIAS.find((v) => v === raw) ?? null;
}

export function normalizePlanFound(raw: string | null | undefined): PlanFound | null {
  return PLAN_FOUNDS.find((f) => f === raw) ?? null;
}

// flight_answer.route_line (server/view-count.ts): both words are ones a
// browser sends; any other text is refused, never counted.
export function normalizeRouteLineAction(raw: string | null | undefined): RouteLineAction | null {
  return ROUTE_LINE_ACTIONS.find((a) => a === raw) ?? null;
}

export function normalizeRouteLineAnswer(raw: string | null | undefined): RouteLineAnswer | null {
  return ROUTE_LINE_ANSWERS.find((a) => a === raw) ?? null;
}

// flight_answer.view's `reason` (server/view-count.ts): why a dated no or odds
// answer drew no route line, a word a browser sends; any other is refused.
export function normalizeRouteLineMiss(raw: string | null | undefined): RouteLineMiss | null {
  return ROUTE_LINE_MISSES.find((m) => m === raw) ?? null;
}

/** A hub answer's step at the box its airline's statement opens, or null. */
export function normalizeStatementAskStep(raw: string | null | undefined): StatementAskStep | null {
  return STATEMENT_ASK_STEPS.find((s) => s === raw) ?? null;
}

// flight_answer.extension_line (server/view-count.ts): a word a browser sends.
export function normalizeExtensionLineAction(
  raw: string | null | undefined
): ExtensionLineAction | null {
  return EXTENSION_LINE_ACTIONS.find((a) => a === raw) ?? null;
}

// fleet_page.view (server/view-count.ts): both words are ones a browser
// sends; any other text is refused, never counted.
export function normalizeFleetPart(raw: string | null | undefined): FleetPart | null {
  return FLEET_PARTS.find((p) => p === raw) ?? null;
}

// fleet_page.step (server/view-count.ts): a fleet list beacon's first word as
// its `action` tag; any other text is refused, never counted.
export function normalizeFleetStepWord(raw: string | null | undefined): FleetStep | null {
  return raw && Object.hasOwn(FLEET_STEP_WORDS, raw)
    ? FLEET_STEP_WORDS[raw as keyof typeof FLEET_STEP_WORDS]
    : null;
}

export function normalizeScreenWidth(raw: string | null | undefined): ScreenWidth | null {
  return SCREEN_WIDTHS.find((w) => w === raw) ?? null;
}

// home_page.step (server/view-count.ts): a homepage beacon's first word as its
// `action` tag; any other text is refused, never counted.
export function normalizeHomeStepWord(raw: string | null | undefined): HomeStep | null {
  return raw && Object.hasOwn(HOME_STEP_WORDS, raw)
    ? HOME_STEP_WORDS[raw as keyof typeof HOME_STEP_WORDS]
    : null;
}

// check_trip.step (server/view-count.ts): the paste-a-booking page's step,
// the beacon's second word, as its `action` tag; any other text is refused.
export function normalizeCheckTripStep(raw: string | null | undefined): CheckTripStep | null {
  return CHECK_TRIP_STEPS.find((s) => s === raw) ?? null;
}

// home_page.step's `source`: the arrival word the homepage carried and its
// beacon sent back; any other text is refused.
export function normalizeHomeArrival(raw: string | null | undefined): HomeArrival | null {
  return HOME_ARRIVALS.find((a) => a === raw) ?? null;
}

// fleet_page.hangar_replay (server/view-count.ts): a word a browser sends.
export function normalizeHangarReplayAction(
  raw: string | null | undefined
): HangarReplayAction | null {
  return HANGAR_REPLAY_ACTIONS.find((a) => a === raw) ?? null;
}

// flown.report (server/flown-report.ts): `action` is the one word a browser
// sends; `outcome` and `answer` are the server's own.
export function normalizeFlownSaid(raw: string | null | undefined): FlownSaid | null {
  return FLOWN_SAID.find((s) => s === raw) ?? null;
}

export const FLOWN_REPORT_OUTCOMES = [
  "stored",
  "duplicate",
  "limited",
  "full",
  "closed",
  "invalid",
  "refused",
] as const;
export type FlownReportOutcome = (typeof FLOWN_REPORT_OUTCOMES)[number];

/** What our page said of the leg: a yes, a no, or neither (an estimate, or a
 * plane whose Wi-Fi we didn't hold for that day). */
export const FLOWN_OUR_ANSWERS = ["yes", "no", "unsaid"] as const;
export type FlownOurAnswer = (typeof FLOWN_OUR_ANSWERS)[number];

export function normalizeFlownOutcome(raw: string | null | undefined): FlownReportOutcome {
  return FLOWN_REPORT_OUTCOMES.find((o) => o === raw) ?? "invalid";
}

export function normalizeFlownOurAnswer(raw: string | null | undefined): FlownOurAnswer | "none" {
  return FLOWN_OUR_ANSWERS.find((a) => a === raw) ?? "none";
}

// speed.check (server/speed-check.ts): every word is the server's own; a
// browser sends none of them.
const SPEED_CHECK_ACTIONS = ["download", "sample"] as const;
export type SpeedCheckAction = (typeof SPEED_CHECK_ACTIONS)[number];
const SPEED_CHECK_OUTCOMES = [
  "served",
  "stored",
  "limited",
  "full",
  "expired",
  "invalid",
  "error",
] as const;
export type SpeedCheckOutcome = (typeof SPEED_CHECK_OUTCOMES)[number];

// speed.settle (server/speed-settle.ts): every word is the server's own.
const SPEED_SETTLE_OUTCOMES = ["placed", "placed_counts", "full", "lapsed", "failed"] as const;
export type SpeedSettleOutcome = (typeof SPEED_SETTLE_OUTCOMES)[number];

// flight_notice: every word is the server's own; a browser sends none of them.
export const NOTICE_ACTIONS = [
  "subscribed",
  "unsubscribed",
  "sent",
  "gone",
  "failed",
  "expired",
] as const;
export type NoticeAction = (typeof NOTICE_ACTIONS)[number];

export function normalizeNoticeAction(raw: string | null | undefined): NoticeAction | null {
  return NOTICE_ACTIONS.find((a) => a === raw) ?? null;
}

/** IATA equipment codes are three alphanumerics; anything else is upstream
 * junk and must not mint a tag value. */
export function normalizeEquipmentCodeTag(code: string | null | undefined): string {
  const c = (code ?? "").trim().toUpperCase();
  return /^[A-Z0-9]{3}$/.test(c) ? c : "invalid";
}

// Carriers people ask about most, beyond the registry's own codes. Anything
// else is "other": the prefix is caller-supplied text.
const UNTRACKED_PREFIXES = new Set([
  "DL",
  "AA",
  "WN",
  "B6",
  "AC",
  "WS",
  "BA",
  "LH",
  "KL",
  "EK",
  "EY",
  "TK",
  "SQ",
  "CX",
  "QF",
  "NH",
  "JL",
  "VS",
  "SK",
  "LX",
  "ZG",
  "XE",
  "EI",
  "IB",
  "BT",
  "KE",
  "CM",
]);

/** IATA designator of a caller-typed flight number, bounded to the registry
 * codes plus UNTRACKED_PREFIXES; "other" otherwise. */
export function normalizeCarrierPrefix(flightNumber: string | null | undefined): string {
  const m = (flightNumber ?? "")
    .trim()
    .toUpperCase()
    .replace(/[\s\-.]/g, "")
    .match(/^([A-Z][A-Z0-9]|\d[A-Z])\d/);
  if (!m) return "other";
  return UNTRACKED_PREFIXES.has(m[1]) || AIRLINES[m[1]] ? m[1] : "other";
}

/**
 * What an untracked look-up no airline code could be read from looked like
 * (askedCarrierCode's "unparsed"), as one of six words; nothing typed is kept.
 * number_only: digits alone (1736). code_only: an airline code with no number
 * (DL, SWA). too_long: a code with five digits or more (DL12345). word_number:
 * four letters or more then digits, as an airline's name typed for its code
 * (EMIRATES215); spaces go, so "call me 5551234" reads so too. words: letters
 * alone (DELTA, "flight to paris"). other: anything else.
 */
export const UNPARSED_SHAPES = [
  "number_only",
  "code_only",
  "too_long",
  "word_number",
  "words",
  "other",
] as const;
export type UnparsedShape = (typeof UNPARSED_SHAPES)[number];

const AIRLINE_CODE = String.raw`(?:[A-Z][A-Z0-9]|\d[A-Z]|[A-Z]{3})`;
const SHAPE_RULES: ReadonlyArray<readonly [RegExp, UnparsedShape]> = [
  [/^\d+$/, "number_only"],
  [new RegExp(`^${AIRLINE_CODE}$`), "code_only"],
  [new RegExp(`^${AIRLINE_CODE}\\d{5,}[A-Z]?$`), "too_long"],
  [/^\p{L}{4,}\d+$/u, "word_number"],
  [/^\p{L}+$/u, "words"],
];

/** The UnparsedShape of a flight-number input (separators out, as the lookup reads it). */
export function classifyUnparsedShape(flightNumber: string | null | undefined): UnparsedShape {
  const fn = canonicalFlightInput(flightNumber ?? "");
  return SHAPE_RULES.find(([rule]) => rule.test(fn))?.[1] ?? "other";
}

/** Bounded-cardinality bucket for how many calendar days ahead a flight lookup's date is. */
export function bucketDaysOut(days: number): string {
  if (!Number.isFinite(days)) return "unknown";
  const d = Math.floor(days);
  if (d < 0) return "past";
  if (d <= 3) return String(d);
  if (d <= 7) return "4_7";
  if (d <= 14) return "8_14";
  if (d <= 30) return "15_30";
  return "31_plus";
}

export const SETTLE_RULES = [
  "insufficient",
  "retrofit_streak",
  "majority_starlink",
  "majority_other",
  "ambiguous",
  "disputed_hold",
  "sustained_other",
  "regional_flap",
  "legacy_only",
  "first_read",
  "first_read_taken_back",
] as const;
export type SettleRule = (typeof SETTLE_RULES)[number];
const SETTLE_RULE_SET: ReadonlySet<string> = new Set(SETTLE_RULES);

export function normalizeSettleRule(raw: string | null | undefined): string {
  return raw && SETTLE_RULE_SET.has(raw) ? raw : "other";
}

const CHART_REJECT_REASONS: ReadonlySet<string> = new Set([
  "date_invalid",
  "date_future",
  "date_old",
  "date_backwards",
  "count_invalid",
  "type_unknown",
  "type_twice",
  "type_size",
  "types_left_out",
  "connected_jump",
]);

export function normalizeChartRejectReason(raw: string | null | undefined): string {
  return raw && CHART_REJECT_REASONS.has(raw) ? raw : "other";
}

const SHEET_CELL_FIELDS = ["tail", "aircraft", "operated_by", "sheet_type"] as const;
export type SheetCellField = (typeof SHEET_CELL_FIELDS)[number];
const SHEET_CELL_FIELD_SET: ReadonlySet<string> = new Set(SHEET_CELL_FIELDS);

export function normalizeSheetCellField(raw: string | null | undefined): string {
  return raw && SHEET_CELL_FIELD_SET.has(raw) ? raw : "other";
}

export function normalizeSheetHoldReason(raw: string | null | undefined): string {
  return raw === "vanished" || raw === "failed" ? raw : "other";
}

const BROWSER_DROP_REASONS: ReadonlySet<string> = new Set(["none", ...DROP_REASON_WORDS]);

export function normalizeBrowserDropReason(raw: string | null | undefined): string {
  return raw && BROWSER_DROP_REASONS.has(raw) ? raw : "other";
}

const ARRIVAL_PATH_SET: ReadonlySet<string> = new Set(ARRIVAL_PATHS);

/**
 * How a request with a socket arrived: http.unverified's `reason` and
 * http.body_unsized's `address_group`, one list for both.
 */
export function normalizeArrivalPath(raw: string | null | undefined): ArrivalPath | "other" {
  return raw && ARRIVAL_PATH_SET.has(raw) ? (raw as ArrivalPath) : "other";
}

/** cloudflare_ranges.differ's `kind`: published but not trusted (`missing`),
 * or trusted but no longer published (`unpublished`). */
export function normalizeRangeDrift(raw: string | null | undefined): string {
  return raw === "missing" || raw === "unpublished" ? raw : "other";
}

const SIGHTING_OUTCOMES = new Set([
  "credited",
  "old_route",
  "wrong_class",
  "wrong_length",
  "wrong_airport",
  "tie",
  "one_day_unconfirmed",
]);

/** What the per-leg match made of a sighting (adsb_draws.leg_match). */
export function normalizeSightingOutcome(raw: string | null | undefined): string {
  return raw && SIGHTING_OUTCOMES.has(raw) ? raw : "other";
}

const ANSWER_OUTCOME_WORDS = new Set([
  "right",
  "wrong",
  "unplaced_right",
  "unplaced_wrong",
  "unheard",
  "unclear",
  "late",
]);

/** What became of a day-ahead yes (answer_record.flights). */
export function normalizeAnswerOutcome(raw: string | null | undefined): string {
  return raw && ANSWER_OUTCOME_WORDS.has(raw) ? raw : "other";
}

// ============ Metric Names ============

/**
 * Counter metrics — increment on events
 */
export const COUNTERS = {
  // Scraper events
  SCRAPER_SYNC: "scraper.sync", // tags: source, airline, status (success|partial|aborted|error|noop|timeout)
  PLANES_DISCOVERED: "planes.discovered", // tags: source, airline
  // A fleet write refused at the membership gate (fleet-admission.ts) —
  // tags: source (FleetSource), reason (invalid_registration|non_airliner), airline
  FLEET_ROW_REJECTED: "fleet.row_rejected",
  // Planes that left an airline's roster, one per plane, in the hourly sheet
  // read or the fleet sync (database/fleet-standing.ts). The log names them,
  // at error level when over MANY_LEAVE_LIMIT go at once.
  // tags: in_total (normalizeInTotal; no: a type outside the programme), airline
  FLEET_LEFT: "fleet.left",
  // An airline's own chart failed its bounds (database/chart-bounds.ts), so
  // it was not stored (parse; store, where the good one stays instead), cannot
  // stand in a headline (sync, read), or had a complete type's tails left
  // unsettled (settle) —
  // tags: stage (parse|store|sync|settle|read), reason (normalizeChartRejectReason), airline
  CHART_REJECTED: "fleet_progress.chart_rejected",
  // Sheet tab list drifted from the gids we know (utils.ts reconcileSheetTabs) —
  // tags: state (vanished_empty|vanished_listed|new), airline
  SHEET_TAB_DRIFT: "sheet.tab_drift",
  // One per held tab per read: its stored listings stood while the other tabs
  // were read (database.ts updateDatabase, utils.ts MAX_HELD_SHEET_TABS) —
  // tags: reason (vanished|failed), airline
  SHEET_TAB_HELD: "sheet.tab_held",
  // A fleet sheet cell on a Starlink row the hourly read did not store, since
  // it is not a plain registration, model or operator name: the row is kept
  // by its registration and the store keeps the type or operator it had
  // (utils.ts fetchAllSheets, database.ts updateDatabase; also a stored value
  // of the wrong shape, set aside as a fallback); a tail cell that is no
  // registration skips its row. Each value is logged once a process.
  // tags: field (normalizeSheetCellField), airline
  SHEET_CELL_DROPPED: "sheet.cell_dropped",
  // A United Express listing whose scheduled legs all name another regional
  // carrier than the sheet's, so the legs' carrier is shown
  // (database/operator-evidence.ts) — tags: fleet, airline
  OPERATOR_FROM_FLIGHTS: "fleet.operator_from_flights",
  // A scheduled read of an outside source failed, counting "answered with
  // nothing usable" as a failure (utils/source-health.ts) — tags: source
  // (SourceId), kind (error|timeout|blocked|empty|refused|partial), airline
  SOURCE_FAILURE: "source.failure",

  // Trusted positive Starlink verification. Fires on EVERY positive re-check,
  // not only new installs (~50x the install count) — for installs use
  // fleet.status_change{to:confirmed}. Kept as-is: a dashboard plots it
  // against verification.check as a positive-check rate.
  // tags: fleet, aircraft_type, airline
  PLANES_STARLINK_DETECTED: "planes.starlink_detected",

  // Per-tail verification check outcome
  // tags: result (success|error|refused|aircraft_mismatch|tail_unknown|not_published), fleet,
  //   aircraft_type, wifi_provider, source (united|alaska), airline
  VERIFICATION_CHECK: "verification.check",

  // External API calls
  // tags: vendor (fr24|flightaware|united|qatar|alaska|adsb|indexnow), type, status
  // united status values: success | timeout | killed | exit_error | parse_error | spawn_error
  // fr24/flightaware/adsb status values: success | error | rate_limited
  // indexnow (type:ping, airline) status values: success | rate_limited | timeout |
  //   error | shed (our own daily cap, or a 429 pause still running)
  // fr24 assignments adds status:shed (request-path guard refused), tagged
  //   reason (breaker|bucket|queue), caller (page|extension|other) and airline
  // qatar status values: success | http_error | parse_error | error | partial |
  //   rate_limited | refused (the site refused us: database/reader-hold.ts)
  // alaska status values: success | error | parse_error | rate_limited | refused
  VENDOR_REQUEST: "vendor.request",
  // Flights in FR24's answers by the status word it gave them, counted per
  // flight and read: how we know which word means cancelled (CANCELLED_WORDS)
  // — tags: word (normalizeFlightStatus), type (flights|assignments), airline
  FR24_FLIGHT_STATUS: "fr24.flight_status",
  // One per FR24 list reply: whether the longer list is answered, and whether
  // it holds the day asked — tags: type (flights|assignments|routes), asked,
  // rows, order, reach (normalizeList*), airline
  FR24_LIST_REPLY: "fr24.list_reply",

  // HTTP requests
  // tags: method, route (allowlisted), status_code, tenant, client_class,
  //   visit_source (classifyVisitSource), market (classifyMarket),
  //   preload (classifyPreload), ext_version (extension traffic),
  //   fetch_purpose (an assistant company's fetchers: person|index|
  //   training|other, classifyFetchPurpose)
  HTTP_REQUEST: "http.request",

  // One per clicked arrival on a page (observability/landing.ts): a
  // browser-class GET of an HTML page answered 200, preload none, from
  // search, an assistant, a social site, our MCP link or another site.
  // Emitted beside HTTP_REQUEST in countRequest, never instead of it —
  // tags: tenant, airline, family (http.request's route), page (closed set:
  // index | undated | dated | flown | type | tail | airport | pair | month |
  // unknown | page, plus hub airline slugs), source (search | assistant |
  // social | link | extension | opensearch | other), market; engine
  // (classifySearchEngine: google | bing | duckduckgo | yahoo | other) on
  // source:search alone, so it multiplies only the search series
  LANDING: "landing",

  // One per LANDING whose source is other: which site sent it, the one thing
  // `other` can't say — tags: LANDING's own (tenant, airline, family, page,
  // market), referrer (classifyReferringSite: a registrable domain holding
  // one of REFERRING_SITE_SLOTS, or none | utm | ip | invalid | unlisted),
  // dest (classifyFetchDest: document | iframe | empty | other | none) and
  // activated (classifyActivation: yes | no)
  LANDING_REFERRER: "landing.referrer",

  // A Host header that is not a host at all, answered 400 before any tenant
  // or route exists to tag — tags: method, airline (always "unknown").
  // A well-formed Host we don't serve is a 421 and is not counted here.
  HTTP_BAD_HOST: "http.bad_host",

  // A request that states no body length (Transfer-Encoding), as the body
  // guard (server/request-body.ts) settled it before the app ran — tags:
  //   outcome (passed | a refusal's reason, normalizeBodyOutcome), route,
  //   method, tenant, airline, client_class, ext_version (extension
  //   traffic), fetch_purpose (an assistant company's fetchers),
  //   address_group (arrivalPath's words, normalizeArrivalPath). `passed` ones
  //   also reach http.request; refused ones reach nothing else.
  HTTP_BODY_UNSIZED: "http.body_unsized",

  // A new SEC filing surfaced for anchor review — tags: company, form, airline
  SEC_FILING_SEEN: "sec.filing_seen",

  // Per-caller rate limit (an IPv4 address or an IPv6 /64) triggered on a
  //   metered surface — tags: route, tenant, airline, bucket (api|mcp|page),
  //   key_kind, client_class, ext_version (extension
  //   traffic), fetch_purpose (an assistant company's fetchers)
  HTTP_RATE_LIMITED: "http.rate_limited",
  // Over the page limit but served: a reverse-DNS-verified search crawler —
  //   the http.rate_limited tags plus crawler (googlebot|bingbot)
  HTTP_RATE_LIMIT_EXEMPT: "http.rate_limit_exempt",
  // A request that reached the socket with no hop in Cloudflare's ranges, so
  //   the limiter counts it by the address it connected from
  //   (client-ip.ts arrivalPath). In-process renders have no socket and are
  //   never counted. tags: reason (no_peer|local|no_hop|unlisted_edge|direct,
  //   normalizeArrivalPath), tenant, airline, client_class, ext_version,
  //   fetch_purpose (an assistant company's fetchers)
  HTTP_UNVERIFIED: "http.unverified",
  // A range from Cloudflare's published list added to the trust list at run
  //   time (scripts/cloudflare-ranges.ts); the range itself is in the log
  //   line. tags: airline:all
  CLOUDFLARE_RANGE_ADDED: "cloudflare_ranges.added",

  // united_fleet.starlink_status changed (consensus verdict flipped)
  // tags: fleet, from (confirmed|negative|unknown), to, airline
  FLEET_STATUS_CHANGE: "fleet.status_change",

  // A listing's settled wifi crossed the equipped line (verified_wifi between
  // Starlink/unverified and another provider). tags: direction (to_starlink|
  //   from_starlink|first_settle: a never-settled listing's first settle off
  //   Starlink, not a move), reason (normalizeSettleRule), path (reconcile|verifier),
  //   airline. Normal is ~0–1 from_starlink a day; a burst means upstream noise.
  CONSENSUS_SETTLE_TRANSITION: "consensus.settle_transition",

  // A sheet-listed tail counted on our first Starlink read (first-read.ts),
  // and how each such count ended. tags: outcome (counted|confirmed|
  //   taken_back), reason (first_read for counted; second_read for confirmed;
  //   other_provider|sheet_delisted|no_wifi for taken_back), path (verifier|reconcile),
  //   airline. taken_back over counted is the rule's error rate: none in the
  //   30 days it was backtested on.
  FIRST_READ_COUNT: "consensus.first_read_count",

  // Consensus verdict disagrees with the Google Sheet's wifi claim
  // tags: fleet, sheet_says (starlink|not_starlink), crawler_says, airline
  // When this goes quiet for a full 30-day cycle, the crawler is at least as
  // accurate as the sheet.
  FLEET_SHEET_DISAGREEMENT: "fleet.sheet_disagreement",

  // A discovery check was skipped: no_flights (couldn't run the United.com
  // scrape), verifier_fresh (a settled-Starlink tail the verifier confirmed
  // inside its own re-check window, so discovery put its turn off unspent) or
  // just_read (a tail still being settled that either job read within the
  // last half day; a second reading that soon is not an independent one;
  // also counted by the verifier when its reading is the first since a sheet
  // listing and it sets discovery's moved-up turn to discovery's own pace) or
  // same_departure (an unlisted tail's second reading, which the two-read
  // rule waits on, would have looked at the first reading's departure again;
  // put off to the next flight, with no slot claimed) or site_refuses (its
  // flights were looked up while united.com refuses us, and no check made)
  // tags: fleet, reason (no_flights|verifier_fresh|just_read|same_departure|
  // site_refuses), airline
  FLEET_CHECK_SKIPPED: "fleet.check_skipped",

  // A job tick that had an aircraft due and sat out because the united.com
  // check budget (scripts/united-check-budget.ts) was closed to it. `reconfirm`
  // held with `settle` at zero is the ceiling doing its job; `settle` held
  // means even new and unsettled tails are waiting.
  // tags: job (verifier|discovery), class (settle|reconfirm), airline
  UNITED_CHECK_HELD: "united_check.held",
  // A check united.com turned away while it is known to refuse us. Counted
  // here and not in verification.check, not even as another result: the
  // failed-checks alarm divides by every result, so a refusal there would
  // either set it off or hide a failure of the few Alaska and Hawaiian checks.
  // tags: job (verifier|discovery), airline
  UNITED_CHECK_REFUSED: "united_check.refused",

  // User-facing flight lookup outcome — how often we actually answer the question.
  // tags: endpoint (api_check|api_predict|mcp), outcome (verified_yes|verified_no|type_yes|type_no|
  //   predicted|no_data|error), result (mirrors outcome — DD monitors group by
  //   result), confidence (high|medium|low|none), airline,
  //   days_out (past|0..3|4_7|8_14|15_30|31_plus — only the /api/check-flight handler, non-QR)
  FLIGHT_LOOKUP_RESULT: "flight.lookup_result",

  // A flight lookup that named its leg (origin/destination). Fires only then.
  // tags: endpoint (api_check|api_check_any|mcp), airline, match (exact|origin|
  //   unmatched|no_data|unscoped), reason (none|invalid_airport|same_airport|
  //   no_timezone|ambiguous_leg), effect (same|<unscoped>_to_<scoped> over
  //   yes/no/none), days_out, client_class, ext_version (extension traffic),
  //   fetch_purpose (an assistant company's fetchers)
  FLIGHT_LEG_SCOPE: "flight.leg_scope",

  // MCP tool dispatch — tags: tool, airline, outcome (success|error|unknown_tool),
  //   client_class (classifyMcpClient), reason, answer, called_as,
  //   probe (none|name|sweep: normalizeMcpProbe; the counter only)
  MCP_TOOL_CALL: "mcp.tool_call",

  // A fetch of the MCP Server Card (/mcp/server-card) or the domain's AI
  //   Catalog (/.well-known/ai-catalog.json), on a host that serves them
  //   (api/mcp-discovery.ts). http.request counts the same fetch as
  //   route:unmatched — tags: kind (normalizeDiscoveryKind), status_code
  //   (200|204|304|405), tenant, airline, client_class, ext_version (extension
  //   traffic), fetch_purpose (an assistant company's fetchers)
  MCP_DISCOVERY: "mcp.discovery",

  // Route lookup fallback chain hit source — tags: source (memory|assignment|sqlite|fr24|upcoming|stale|miss), airline
  ROUTE_LOOKUP: "route.lookup",

  // Passenger-verify dark launch: HTML request whose cf-connecting-ip is in the
  // Starlink geofeed — tags: tenant, client_class
  PASSENGER_DETECT: "passenger.detect",
  // Probe beacon outcome — tags: outcome (onboard_api|cors_blocked|csp_blocked|
  //   fetch_error|timeout|onboard_http_*|onboard_noflight|unknown), in_geofeed (0|1), airline,
  //   airborne_match (yes|no|none: a listed tail is flying the claimed flight now)
  PASSENGER_PROBE: "passenger.probe",
  // What the onboard box answered a typed flight, never the flight itself —
  // tags: airline, answer (OnboardStatus), leg (OnboardLeg, or none where no
  // stored leg could be told). answer:none by leg is why no plane was named:
  // next and landed are a flight that isn't in the air by our times, none is
  // one our stored schedule can't name a plane for.
  PASSENGER_ANSWER: "passenger.answer",

  // A flight-number lookup for a carrier we don't answer (web, REST, MCP) —
  // demand for the next airline. tags: airline (always unmapped),
  // prefix (normalizeCarrierPrefix), route (check_flight|check_any_flight|
  // predict_flight|mcp), caller (classifyLookupCaller | mcp), and reason
  // (UnparsedShape) only when no airline code could be read from the input.
  // The open-ended code asked is in the asked-airline log line, not a tag.
  FLIGHT_LOOKUP_UNTRACKED: "flight_lookup.untracked",
  // A request-path live FR24 assignment lookup that reached FR24 (queue sheds
  // are refunded and not counted) — each airline's share. tags: airline
  FR24_LOOKUP: "flight_verdict.fr24_lookup",

  // Starlink Watch calendar-feed fetch (calendar apps re-poll ~hourly, so this
  // counts polls, not subscribers) — tags: airline, state (prediction|yes|no|swap|none|
  //   flown|flown_unknown|cancelled)
  WATCH_FEED_FETCH: "watch.feed_fetch",
  // Watch row rendered on a check-flight result — tags: airline, surface (check_flight)
  WATCH_CTA_SHOWN: "watch.cta_shown",

  // /fleet/{slug} aircraft-type page request — tags: airline, family (normalizeAircraftType),
  //   outcome (ok|redirect|not_found), verdict (all|all_checked|most|some|verifying|installing|none|
  //   official_none|unknown|n/a), indexable (true|false)
  AIRCRAFT_PAGE_VIEW: "aircraft_page.view",
  // /fleet/{tail} page request — tags: airline, outcome (ok|redirect),
  //   answer (verified|listed|reported|observed|other|unchecked|n/a), indexable (true|false).
  //   Never the tail: a registration is not a tag value.
  TAIL_PAGE_VIEW: "tail_page.view",
  // /static/share/* picture request — tags: airline, kind (flight|tail|airport|airline|replay|pace|invalid),
  //   outcome (drawn|cached|moved|site_card|shed|error). moved: a dated flight address
  //   answered by the undated picture; site_card: no picture, the site's card;
  //   shed: over the drawing budget; error: the drawing threw. Never the
  //   flight, tail or airport.
  SHARE_PICTURE: "share_picture.request",
  // "Every flight on this route" board served — tags: airline, surface (api|page|hub),
  //   outcome (nonstop|no_nonstop), dated (true|false). One hub /routes/{O}-{D}
  //   view counts once per airline it asks, no_nonstop for those with no flights,
  //   so per-airline totals include hub views: filter on surface to split them.
  ROUTE_FLIGHTS_VIEW: "route_flights.view",
  // A QR answer hit an equipment code missing from QATAR_EQUIPMENT (answered
  // as unknown, never no) — tags: airline, code (3-char IATA code | invalid)
  QATAR_UNKNOWN_EQUIPMENT: "qatar.unknown_equipment",
  // The share control on a flight answer (server/share-tap.ts) — tags: airline,
  //   action (shown: a dated answer page served with the control to a browser;
  //   sheet | copy: a tap, by how it was served). Taps over shown is the use
  //   rate on the airline sites; the hub draws its control in the browser, so
  //   it has taps (airline:all) and no shown. Never the flight, date or page.
  SHARE_CONTROL: "share.control",
  // "Your flights" on a homepage: the dated flights a browser checked, kept in
  // that browser (client/recent-checks.ts, server/recent-checks.ts) — tags:
  //   airline, action (shown: the list drawn with at least one flight; opened:
  //   a row's link followed; cleared: the list emptied by its one button).
  //   Opened over shown is the use rate. Never a flight, a date or the list.
  RECENT_CHECKS: "recent.checks",
  // A dated flight answer looked at in a browser (client/view-count.ts,
  // server/view-count.ts) — tags: airline (the site: the hub is `all`),
  //   answer (yes | no | likely | unknown | not_found), and surface on an
  //   answer that is not a dated one: undated (the undated flight page's
  //   verdict) or recent (a "Your flights" row on a homepage, one per row).
  //   A dated answer carries no surface, so its series reads as before those
  //   two were counted. A dated no or likely answer on an airline site that
  //   drew no route line also carries reason (RouteLineMiss: why not); one
  //   that drew it carries none, and its route_line{action:shown} says so.
  //   A hub answer whose airline's statement asks for an aircraft type or a
  //   route carries action (StatementAskStep: the box opened, or answered).
  //   Sent by our own script once per view, wherever the
  //   answer was drawn: the dated page, with or without its live re-check,
  //   and the hub's form. Never for a preload, a reload or a step back.
  //   Never the flight, the date or the page.
  FLIGHT_ANSWER_VIEW: "flight_answer.view",
  // The line under a no or odds flight answer that links its route's likely
  //   Starlink flights (client/flight-answer.ts routeNextLine) — tags:
  //   airline, action (shown: sent with the answer's own view count, on the
  //   same rules, when the line was on the screen; opened: its link
  //   followed), answer (no | odds: what the answer under it said).
  //   Opened over shown is the use rate. Never the flight, route or date.
  FLIGHT_ANSWER_ROUTE_LINE: "flight_answer.route_line",
  // The offer beside a United flight answer, on a desktop browser, of the
  //   free Chrome extension that marks Starlink flights in Google Flights
  //   results (components/check-flight/extension-line.tsx ExtensionLine) —
  //   tags: airline, action (shown: sent with the answer's own view count,
  //   on the same rules, when the offer was on the screen; opened: its store
  //   link followed, once per view; about: its link to /chrome followed,
  //   once per view). Opened over shown is the use rate. Phones and tablets
  //   are never shown it. Never the flight or the date.
  FLIGHT_ANSWER_EXTENSION_LINE: "flight_answer.extension_line",
  // A plan looked at in a browser — tags: airline, via (link: the planner
  //   opened at an address naming two airports, as a link or the homepage's
  //   route search does; form: a search sent from the planner's form), found
  //   (found | none: whether it listed any flight). Once per view, wherever
  //   the plan was drawn. Never the airports or the date.
  PLAN_VIEW: "plan.view",
  // A fleet list (/fleet) looked at in a browser, and its hangar ("Every
  //   aircraft", one square per plane) on a screen (client/view-count.ts
  //   watchFleetViews) — tags: airline, part (fleet: the page on a screen;
  //   hangar: at least 100 px of its squares on a screen, once per view),
  //   screen (narrow: under 768 px, where the page folds its long lists;
  //   wide). Hangar over fleet, per screen, is how many visits reach the
  //   picture. part:likely is the pipeline's list of planes seen leaving a
  //   fit line that no list names yet (components/fleet/pipeline.tsx), the
  //   first time at least 100 px of it, or all of a shorter one, is on a
  //   screen. Fresh arrivals only, like flight_answer.view. Never the page,
  //   a tail or the visitor.
  FLEET_PAGE_VIEW: "fleet_page.view",
  // What a fleet list's visit did next (client/fleet-steps.ts
  //   watchFleetSteps) — tags: airline, action (chip: a type chip under the
  //   count tapped; check: its "Check your flight" link tapped; free: its
  //   "Starlink is free for …" link tapped; focused: the find box taken up;
  //   sent: the box sent with something typed; missed: the page arrived as the
  //   box's answer and it matched nothing), screen (narrow | wide, as
  //   fleet_page.view). Each at most once a page view, on a fresh arrival
  //   only. Each over fleet_page.view part:fleet on the same screen is how
  //   many visits took that way on; missed over sent is how often the box
  //   found nothing. Never what was typed, the type, the page or the visitor.
  FLEET_PAGE_STEP: "fleet_page.step",
  // A visit to an airline site's homepage before any answer
  //   (client/view-count.ts watchHomeSteps) — tags: airline, action (shown:
  //   the page on a screen; focused: its flight-number field taken up;
  //   typed: a first character in it; sent: the form sent with a number;
  //   scrolled: the page scrolled half a screen; route_focused: an airport
  //   box of the route search under the form taken up; route_sent: that
  //   search sent with both boxes filled; route_dated: such a send with a
  //   day picked under the boxes, so route_sent less route_dated is the
  //   undated sends), screen (narrow: under 768 px;
  //   wide), source (how the visit arrived: the page request's visit_source
  //   cut to nine words by homeArrival in landing.ts; absent on a line from
  //   a page served before the word was). Each at most once a page view, on a fresh arrival only,
  //   like fleet_page.view; the hub's homepage, which answers in place, sends
  //   none. Focused over shown is the share that starts a flight check, typed
  //   over focused the share with a number to give, sent over typed the share
  //   that finishes, scrolled over shown the share that reads past the first
  //   screen. Never the number, the page or the visitor.
  HOME_PAGE_STEP: "home_page.step",
  // A check on the paste-a-booking page (/check-trip, client/check-trip.ts)
  //   — tags: airline (the site: the hub is `all`), action (shown: the page
  //   drew its result for a check sent with something in the box; read: that
  //   result named at least one flight, another airline's left-out one too;
  //   answered: at least one of its rows got an answer, not a failure). Each
  //   at most once a page view, however often the visitor checks again; an
  //   empty box sends nothing, and a page with nothing checked sends nothing
  //   (its loads are http.request's route:/check-trip). Read over shown is
  //   how often a paste is read, answered over read how often a read check
  //   reaches an answer. Never the pasted text, a flight, a date, the page or
  //   the visitor.
  CHECK_TRIP_STEP: "check_trip.step",
  // The hangar's replay of the rollout on United's /fleet
  //   (client/hangar-replay.ts) — tags: airline, action (started: Play
  //   pressed from the first day; linked: the first Play on a page opened at
  //   the replay's own address /fleet/replay, from its year's first frame or
  //   the first day, counted instead of started; finished: a pressed play
  //   that reached today, not a scrub to it; auto: a replay that began on its
  //   own when the hangar came into view, never counted as started; autoend:
  //   one that reached today untouched; autostop: one the visitor stopped
  //   first, by Pause, Done or the slider). Each at most once a page load,
  //   so started + linked over the fleet_page.view part:hangar count is the
  //   share of visits that pressed Play, auto the share that saw it move
  //   unasked, autostop over auto how many turned that away, linked the
  //   plays shared links brought, and finished over started + linked how
  //   many watched a pressed play to the end. Never the page, a tail, a
  //   date or the visitor.
  HANGAR_REPLAY: "fleet_page.hangar_replay",
  // The newly-equipped log (/newly-equipped) looked at in a browser
  //   (client/entries/newly-equipped.ts) — tags: airline (the site: the hub
  //   is `all`), screen (narrow: under 768 px; wide). Once per view, on a
  //   fresh arrival only, like fleet_page.view. A view of the log, not of a
  //   row: an anchor link to one tail counts the same. part:likely (absent
  //   on the log's own view, so its series reads as before) is the log's
  //   likely list coming on a screen, once per view: a second count of the
  //   same visit, so the log's views are {!part:likely}. via:since (absent
  //   on any other view) is a view that came through the homepage's or
  //   /fleet's "since your last visit" line: its link's fragment, read in the
  //   browser, which sends that one word and nothing the browser kept. Never
  //   the page, a tail or the visitor.
  NEWLY_EQUIPPED_VIEW: "newly_equipped.view",
  // "Tell me if this changes" (database/flight-notice.ts) — tags: airline,
  //   action (subscribed | unsubscribed: a browser's tap; sent: a notice the
  //   push service took; gone: the browser had dropped the subscription, so
  //   all of its rows went; failed: any other answer, retried up to 5 times;
  //   expired: subscriptions removed after their flight left, counted per
  //   sender tick under airline:all). Never the flight, date or endpoint.
  FLIGHT_NOTICE: "flight_notice",
  // "Did it have Starlink?" on a flown flight's dated page
  //   (server/flown-report.ts) — tags: airline, action (had | didnt: the
  //   traveller's tap; other: a refused POST, its body unread), outcome
  //   (stored | duplicate: this address already answered this leg | limited:
  //   this address's day of answers is used | full: the leg's or the site's
  //   day cap is reached | closed: no leg of that flight is open for answers |
  //   invalid: not one of the lines | refused: not our page in a browser),
  //   answer (yes | no | unsaid: what our page said of the leg; none when no
  //   leg was found). Stored with action over answer is the first accuracy
  //   figure from outside our data. Never the flight, date or plane.
  FLOWN_REPORT: "flown.report",
  // The onboard banner's speed check (server/speed-check.ts) — tags: airline
  //   (the site's), action (download: the test payload asked for | sample: a
  //   result posted), outcome (served: the payload went out | stored: the
  //   result was kept | limited: this connection's hour, or the site's hour
  //   of payloads, is used | full: the plane's, the connection's or the
  //   site's day of results is kept | expired: a result with no payload of
  //   this connection's behind it, or one too old | invalid: values outside
  //   what a link can do | error: the server failed to read or store it),
  //   tied (yes: the result names a plane our record counts as Starlink |
  //   no). Only Starlink addresses on United's site, with our page's browser
  //   headers, are answered at all. Never the flight, plane, address or agent.
  SPEED_CHECK: "speed.check",
  // A speed check stored with no plane, named later from our flight log
  //   (server/speed-settle.ts) — tags: airline, outcome (placed: a plane was
  //   named | placed_counts: named, and our record counted it as Starlink, so
  //   the check now counts toward a figure | full: the plane's day of checks
  //   was already kept, so none was named | lapsed: the flight's hold ran out
  //   with no single plane found | failed: a read for the hold threw, so it
  //   was left to wait or lapse). Never the flight or plane.
  SPEED_SETTLE: "speed.settle",
} as const;

/**
 * Gauge metrics — periodic state snapshots, last-write-wins per flush window
 */
export const GAUGES = {
  // Seconds since the last successful data write per pipeline, derived from the
  // DB itself (MAX(timestamp)) — not from a "last ran at" heartbeat. Heartbeats
  // prove the loop is alive; this proves it's still producing data.
  // tags: job (see FRESHNESS_QUERIES in data-freshness.ts for the full set),
  //   dataset (mirrors job — DD monitors group by dataset), airline
  DATA_FRESHNESS_SECONDS: "data.freshness_seconds",
  // Hours since an outside source last gave us usable data, from the stored
  // per-source record (utils/source-health.ts), sampled every 5 minutes.
  // tags: source (SourceId), airline
  SOURCE_HOURS_SINCE_SUCCESS: "source.hours_since_success",
  // Planes in the community sheet's change that wait for a person, because it
  // added or dropped more than SHEET_DAILY_LIMIT in a day (listing-rule.ts),
  // set by each hourly read; 0 when none wait. tags: change (added|dropped), airline
  SHEET_CHANGES_HELD: "sheet.changes_held",
  // Hours since a sheet read could last take a plane out of the total
  // (database/fleet-standing.ts), set by each hourly read: about 0 after one
  // that could. From 24 on, each read also logs an error. tags: airline
  FLEET_LEAVERS_BLOCKED_HOURS: "fleet.leavers_blocked_hours",
  // 1 while that source is past its own quiet threshold, else 0: one monitor
  // covers every source without repeating the thresholds. tags: source, airline
  SOURCE_QUIET: "source.quiet",
  // Whether a reader of an airline's site has been refused by it
  // (database/reader-hold.ts): 0 reading, 1 paused with one try a day, 2
  // stopped until a person clears it. Sampled every 5 minutes.
  // tags: source (HeldReader), airline,
  //   reason (forbidden | rate_limited | challenge | robots | silence; none while it reads)
  SOURCE_HOLD: "source.hold",
  // Field names in Alaska's flight-status data (api/alaska-fields.ts), from the
  // answers the verifier already reads, sampled once a day — tags: airline.
  //   unknown: names our code does not read; new: of those, first seen in the
  //   last day; wifi_like: of those, names that read like Wi-Fi. The names are
  //   in the job's log lines, never in a tag; no value is read.
  ALASKA_STATUS_UNKNOWN_FIELDS: "alaska_status.unknown_fields",
  ALASKA_STATUS_NEW_FIELDS: "alaska_status.new_fields",
  ALASKA_STATUS_WIFI_LIKE_FIELDS: "alaska_status.wifi_like_fields",

  // Backtest precision of firm "yes/no Starlink" calls — tags: airline, window, call
  PRECISION_FIRM_CALL: "precision.firm_call",
  PRECISION_FIRM_CALL_N: "precision.firm_call.n",
  // Misses by cause — tags: airline, window, call, cause (swap|stale|unattributed)
  PRECISION_FIRM_CALL_MISS: "precision.firm_call.miss",
  PRECISION_LEGACY_PRIOR_PCT: "precision.legacy_prior_pct",
  // The same calls scored per check of a flight, against the aircraft
  // united.com showed on it (scripts/precision-backtest.ts) — tags as
  // firm_call's. The share is not sent while its n is 0.
  PRECISION_FLIGHT_CALL: "precision.flight_call",
  PRECISION_FLIGHT_CALL_N: "precision.flight_call.n",
  PRECISION_FLIGHT_CALL_MISS: "precision.flight_call.miss",
  // Checks the flight score could not score — tags: airline, window,
  //   cause (no_belief|no_reading|error|swap_no_reading)
  PRECISION_FLIGHT_CALL_UNSCORED: "precision.flight_call.unscored",
  // Checks that found another aircraft on the flight (swap.n) among those
  // whose page named one (swap.checks) — tags: airline, window
  PRECISION_SWAP_SHARE: "precision.swap_share",
  PRECISION_SWAP_N: "precision.swap.n",
  PRECISION_SWAP_CHECKS: "precision.swap.checks",

  // The day United or Alaska moves many of its flight numbers to other routes,
  // read from the assignment log at each build of the leg index, about every 15 minutes
  // (outlook/renumbering.ts); the log line "renumbering" names it when it
  // changes. tags: airline
  //   kept_share: the smallest share of a judged day's legs on routes their
  //     numbers had in the days before, about 0.99 normally; under 0.83 is a move
  //   judged_days: days the log held enough to judge, 0 where it is too thin
  //   days_since: whole days from that day to now, -2 or -1 while it is still
  //     to come; sent only while the log shows one
  RENUMBERING_KEPT_SHARE: "renumbering.kept_share",
  RENUMBERING_JUDGED_DAYS: "renumbering.judged_days",
  RENUMBERING_DAYS_SINCE: "renumbering.days_since",

  // Headline equipped count (equippedSql over the listings) — tags: airline
  FLEET_EQUIPPED: "fleet.equipped",
  // The day's count as stored in equipped_by_day (database/day-counts.ts),
  // sampled after each five-minute write. A passed target's day is stated
  // from the row written in its last half hour UTC; these show a missed
  // evening before a page does. tags: airline (every enabled airline)
  //   age_seconds: since the newest row's last write, from the epoch where no
  //     row is stored (so a monitor fires); over ~10 minutes, writes stopped
  //   days_behind: UTC days from the newest row's day to today's (0 normally)
  //   yesterday_closed: 1 where yesterday's row was written in its last half
  //     hour, so the pages can state it; 0 where they will say "not stored"
  //   equipped: the newest row's count, to set beside fleet.equipped
  DAY_COUNT_AGE_SECONDS: "day_count.age_seconds",
  DAY_COUNT_DAYS_BEHIND: "day_count.days_behind",
  DAY_COUNT_YESTERDAY_CLOSED: "day_count.yesterday_closed",
  DAY_COUNT_EQUIPPED: "day_count.equipped",

  // united.com checks started in the last 24 hours, against the ceiling (364,
  // or 1 while the site refuses us: scripts/united-check-budget.ts), sampled
  // on every verifier and discovery tick. `used` at `limit` with
  // united_check.held rising is the ceiling holding. tags: airline
  UNITED_CHECK_BUDGET_USED: "united_check.budget_used",
  UNITED_CHECK_BUDGET_LIMIT: "united_check.budget_limit",
  // Aircraft due a united.com check that the verifier cannot try, because we
  // hold no coming flight united.com can be asked about. Sampled on every
  // verifier tick, zero included; a tick whose count cannot be read sends
  // none. No check is made or held for them, so united_check.held and
  // vendor.request stay flat: an aircraft parked for days read as a re-check
  // that was missed. Two counts sit near this one and neither is it: the
  // flight updater's source.failure{source:flight_schedule, kind:empty} is
  // each empty schedule answer, any airline's tail, due or not; discovery's
  // fleet.check_skipped{reason:no_flights} is its own turns. A gauge, not a
  // counter: the verifier meets the same aircraft on every tick until we hold
  // a flight for it again.
  // tags: class (settle|reconfirm), airline
  UNITED_CHECK_DUE_NO_FLIGHT: "united_check.due_no_flight",
  // Tails with both a Starlink and a named other-provider clean read in the
  // last 7 days — upstream feed disagreement. tags: airline
  CONSENSUS_CONFLICTING_TAILS: "consensus.conflicting_tails",
  // Listed tails the consensus sweep kept on Starlink against a non-Starlink
  // window (established history, not yet sustained-negative). tags: airline
  CONSENSUS_DISPUTED_TAILS: "consensus.disputed_tails",

  // Surface contradiction sweep — tags: airline, vector
  SURFACE_CONTRADICTION_TOTAL: "surface_contradiction.total",
  SURFACE_CONTRADICTION_COUNT: "surface_contradiction.count",

  // Row counts for key tables, sampled with the 5-min freshness sweep.
  // tags: table, airline (or "all" if the table has no airline column)
  DB_TABLE_ROWS: "db.table_rows",

  // Install-pipeline rollup from the fleet-progress sheets.
  // tags: segment (mainline_nb|mainline_wb|express), state (total|complete|in_mod|verification_needed), airline
  FLEET_PROGRESS_COUNT: "fleet_progress.count",

  // Per-tail pipeline states decoded from the progress sheets' cell colors —
  // only states that survived the count-validation gate.
  // tags: segment, state (in_mod|verification_needed|scheduled), airline
  FLEET_PROGRESS_TAILS: "fleet_progress.tails",

  // Airline-published connected count per type minus the tails of that type we
  // list as equipped: aircraft the airline counts but we can't name yet. A
  // persistent positive value is the manual-attribution backlog.
  // tags: aircraft_type (family), airline
  FLEET_PROGRESS_UNATTRIBUTED: "fleet_progress.unattributed",

  // The other side of that gap, for a type the airline calls fully connected:
  // roster tails of the type beyond the airline's own dated connected count.
  // Above 0, the type rule names none it hasn't named already
  // (database.ts typeRuleCounts). tags: aircraft_type (family), airline
  TYPE_RULE_OVER_CHART: "fleet_progress.type_rule_over_chart",

  // FAA registry sync results. tags: state (resolved|not_in_master|starlink_flagged), airline
  FAA_REGISTRY_TAILS: "faa_registry.tails",

  // ADS-B shadow sweep vs upcoming_flights assignments.
  // tags: result (match|mismatch|no_assignment|no_callsign|airborne_total), airline
  ADSB_SHADOW_OBSERVATIONS: "adsb_shadow.observations",

  // BTS monthly shadow ingest. tags: op_carrier, airline / kind (missing_from_fleet|inactive_in_fleet), airline
  BTS_ACTIVE_TAILS: "bts.active_tails",
  BTS_FLEET_DELTA: "bts.fleet_delta",

  // Starlink RFC 8805 geofeed prefix count — tags: airline:all
  GEOFEED_PREFIXES: "geofeed.prefixes",

  // Cloudflare's edge ranges we trust: built-in plus added at run time —
  //   tags: airline:all. And how that list differs from the last good read
  //   of Cloudflare's published one, hourly — tags: kind (missing: published,
  //   not trusted | unpublished: trusted, no longer published,
  //   normalizeRangeDrift), airline:all
  CLOUDFLARE_RANGES_HELD: "cloudflare_ranges.held",
  CLOUDFLARE_RANGES_DIFFER: "cloudflare_ranges.differ",

  // ADS-B shadow KPIs per sweep. accuracy = match/(match+mismatch); blind_share
  // = no_assignment share of airborne tails that have any upcoming_flights row
  // (untracked non-Starlink tails can never match, so they'd swamp it). tags: airline
  ADSB_SHADOW_ACCURACY: "adsb_shadow.accuracy",
  ADSB_SHADOW_BLIND_SHARE: "adsb_shadow.blind_share",

  // Flight draws that began 6-30 hours ago, by which ends an aircraft-on-the-
  // ground report put on an airport. tags: ends (both|origin_only|
  // destination_only|neither), airline
  ADSB_DRAWS_PLACED: "adsb_draws.placed",

  // Route-cache pairs (flight_routes) one sweep moved last_seen_at forward on
  // from draws seen on the ground at both ends (stampCachedRoutesFromDraws).
  // Sent every sweep, 0 included. tags: airline
  ADSB_DRAWS_ROUTES_STAMPED: "adsb_draws.routes_stamped",

  // ADS-B sightings at a logged leg's hour, daily, by what the per-leg match
  // made of them (sightingTally in src/scripts/starlink-predictor.ts).
  // tags: outcome (credited|old_route: before the route cache held the pair,
  //   while it held a route the number has since left|wrong_class: a mainline
  //   plane on an Express number or the reverse|wrong_length|wrong_airport|
  //   tie|one_day_unconfirmed:
  //   on a leg logged once, none seen on the ground at either end on another
  //   day, or more landing elsewhere, normalizeSightingOutcome), airline
  ADSB_DRAWS_LEG_MATCH: "adsb_draws.leg_match",

  // Share of tails at the upcoming_flights row cap whose first row is more than
  // an hour after their refresh — the signature of a cap keeping the furthest
  // flights instead of the nearest. tags: airline
  UPCOMING_CAPPED_FUTURE_SHARE: "upcoming.capped_future_share",

  // Distinct airport codes in upcoming_flights that no hand table holds
  // (isHandPlacedAirport): the feed's charter fields and newly issued codes.
  // It counts a code the register names and times as well as one nothing
  // holds, since neither was checked by a person: their pages print the
  // register's name, or the bare code in UTC, and stay out of search until
  // someone checks the code and adds it. The codes are logged, the two kinds
  // on separate lines, when either set changes. 0 is emitted too, so a
  // monitor can tell "none" from "not running".
  // tags: airline
  UPCOMING_UNPLACED_AIRPORTS: "upcoming.unplaced_airports",

  // Community fleet guide (AF) with no live import: seconds since the guide's
  // own date. Deliberately not a data.freshness_seconds job — it ages by
  // design, and the freshness monitors would page on it forever.
  // tags: airline, stale (true|false — past GUIDE_MARK_TTL_DAYS)
  COMMUNITY_GUIDE_AGE_SECONDS: "community_guide.age_seconds",
  // Roster tails (freighters dropped) by what an answer may still say about
  // them under the aging policy. tags: airline, state (starlink_listed|
  // not_starlink_current|not_starlink_expired|not_in_guide)
  COMMUNITY_GUIDE_TAILS: "community_guide.tails",

  // Rollout outlook, route months replayed daily on a fixed sample of routes
  // (src/scripts/route-backtest.ts): mean |projected − actual| Starlink share
  // in points, pooled over every checked month, and how many months were
  // checked. tags: airline, source (numbers|placed: how departures were found)
  OUTLOOK_ROUTE_BACKTEST_ERROR_POINTS: "outlook.route_backtest.error_points",
  OUTLOOK_ROUTE_BACKTEST_CHECKS: "outlook.route_backtest.checks",

  // United flight odds replayed daily as priced days before departure
  // (src/scripts/odds-calibration.ts): the share of ADS-B departures that flew
  // Starlink minus the mean odds shown for them, in points (positive = the
  // odds ran low), and how many departures that pools.
  // tags: airline, subfleet (mainline|express|all), horizon (2d|3d|7d|14d|21d),
  //   arm (shown: as served | projected: with each type's install pace
  //   carried to the departure; gap only)
  ODDS_CALIBRATION_GAP_POINTS: "odds_calibration.gap_points",
  ODDS_CALIBRATION_DEPARTURES: "odds_calibration.departures",

  // The yes that stood a day before each United departure of one local date,
  // by what then flew (src/scripts/answer-record.ts), once a day about two
  // days after the date. The outcomes add up to the answers kept.
  // tags: airline, outcome (right | wrong, the same by number and hour alone:
  //   unplaced_right | unplaced_wrong, and not checked: unheard | unclear |
  //   late, normalizeAnswerOutcome)
  ANSWER_RECORD_FLIGHTS: "answer_record.flights",

  // Exited children of the server not yet reaped (state Z, parent = server).
  // 0 under the image's tini init; a climb means the server is PID 1 again and
  // every United check's orphaned Chromium helpers pile up. tags: airline:all
  PROCESS_ZOMBIES: "process.zombies",

  // Whether the browser that reads other sites' pages is started as the
  // image's own unprivileged user (utils/checking-browser.ts): 1 while it is,
  // 0 otherwise. Sampled with the 5-min sweep.
  // tags: state (dropped | same_user: no such user here, it runs as the
  //   server's | refused: the user is there and the switch failed, so no
  //   browser starts at all), reason (normalizeBrowserDropReason: why not, or
  //   `not_taken` once a started process was found under another user;
  //   `none` while dropped), airline:all
  CHECKING_BROWSER_DROPPED: "checking_browser.dropped",
} as const;

/**
 * Distribution metrics — server-side aggregated, graph p50/p95/p99/sum/avg
 */
export const DISTRIBUTIONS = {
  // Fleet size snapshot, emitted per heartbeat.
  // tags: fleet, starlink_status (confirmed|negative|unknown), airline
  // Graph as sum-by-fleet-and-status to see rollout progress over time.
  FLEET_PLANES: "fleet.planes",

  // Vendor request latency in milliseconds
  // tags: vendor, type, status
  VENDOR_DURATION_MS: "vendor.duration_ms",

  // Hours between our last non-Starlink reading of a tail and the moment it
  // became known as Starlink. One point per newly found tail that had such a
  // reading; new deliveries have none and emit nothing.
  // tags: first_source (own = a discovery check got there first | sheet = the
  //   community sheet listed it first), trigger (scheduled | ground_gap for an
  //   own find, sheet otherwise), fleet, airline
  // The count by first_source is who was first; p50/p90 is how late we were;
  // trigger says whether the ground-gap allowance is finding anything.
  DISCOVERY_LAG_HOURS: "discovery.lag_hours",

  // MCP tool latency in milliseconds — tags: tool, airline, outcome, client_class
  MCP_TOOL_DURATION_MS: "mcp.tool_duration_ms",

  // Distribution of probabilities served to users — surfaces cold-start floods.
  // tags: confidence (high|medium|low), method (flight_history|fleet_prior), airline
  PREDICTION_PROBABILITY: "prediction.probability",

  // Past-dated upcoming_flights rows pruned per sweep (graph as sum) — tags: airline
  UPCOMING_PRUNED: "upcoming.pruned",

  // Legs one schedule read held back because they overlap another leg of the
  // same plane (withoutOverlappingLegs); one point per read that held any.
  // Graph as sum — tags: airline
  UPCOMING_OVERLAP_HELD: "upcoming.overlap_held",

  // A stored onboard speed check's medians' inputs, one point per stored
  // result: download in Mbps and round trip in ms, to our server.
  // tags: airline, tied (yes|no, as on speed.check)
  SPEED_CHECK_DOWN_MBPS: "speed_check.down_mbps",
  SPEED_CHECK_RTT_MS: "speed_check.rtt_ms",
} as const;
