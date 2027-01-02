/**
 * MCP (Model Context Protocol) Streamable HTTP Server
 *
 * Stateless, tools-only implementation — no SDK required.
 * Exposes Starlink tracker data to AI assistants via the standard MCP protocol.
 *
 * Spec: https://modelcontextprotocol.io/specification/2025-06-18/basic/transports
 *
 * Connect from any MCP client with:
 *   { "url": "https://unitedstarlinktracker.com/mcp", "transport": "http" }
 *
 * Tenancy:
 *   - Each `/mcp` host serves that host's airline scope by default (UA host →
 *     UA reader, QR host → QR reader, hub host → ALL).
 *   - Clients can override with `?scope=ALL|UA|HA|AS|QR` to widen or pin scope.
 *   - serverInfo / instructions / tool descriptions reflect the resolved scope.
 *   - Tool implementations resolve the scope's AirlineConfig: flight numbers
 *     normalize per-carrier and prose is templated from the config. The
 *     prediction model is UA-trained, so prediction tools answer non-UA scopes
 *     from registry type rules / subfleet penetration — never UA priors.
 */

import {
  type AheadNote,
  datedCount,
  hasAheadShares,
  noScheduleNote,
} from "../airlines/ahead-shares";
import { aircraftName } from "../airlines/aircraft-families";
import { SOURCE_ASSIGNMENT_DAYS } from "../airlines/aircraft-timing";
import { chartLedTypeSum } from "../airlines/chart-fact";
import {
  buildAirlineFlightNumberVariants,
  buildFlightLookupVariants,
  detectAirline,
  detectMarketingCarrier,
  ensureAirlinePrefix,
  inferSubfleet,
  isOperatorsOwnFlight,
  marketingFlightNumber,
  normalizeAirlineFlightNumber,
  toolFlightInput,
} from "../airlines/flight-number";
import { freeLineLimit, freeTermsFor } from "../airlines/free-terms";
import { partnerOddsNote } from "../airlines/partner-numbers";
import {
  BY_TYPE_METHOD,
  byTypeSumBasis,
  countedNames,
  listed,
  ownCountAsOf,
  programmePartsText,
  rowLead,
  splitByMethod,
  trackingMethod,
} from "../airlines/published-count";
import {
  AIRLINES,
  type AirlineCode,
  type AirlineConfig,
  type AnalyticsConfig,
  SITES,
  heldBackCount,
  hubLookupAirlines,
  mcpScopeAirlines,
  publicAirlines,
  siteForAirline,
  soldUnder,
  verifierReadsWifi,
  wifiPhaseFamilies,
} from "../airlines/registry";
import {
  type AirlineOwnCount,
  type AirlineOwnTypeSum,
  airlineOwnCount,
  airlineOwnTypeSum,
  factsForCode,
  formatFactDate,
} from "../airlines/rollout-facts";
import { aircraftOnlySite, yesBasis } from "../airlines/starlink-basis";
import { conversionOddsNote } from "../airlines/type-conversions";
import { retiredCodeNote, untrackedAirlineInfo } from "../airlines/untracked-airline";
import { likelyDoubt, listOnlyOf } from "./listed-doubt";
import {
  qatarOperatedAnswer,
  qatarOperatedTelemetry,
  qatarOperatedText,
  qatarOperatedVaNumber,
} from "./qatar-operated";

import {
  type DayLeg,
  cancelledClause,
  otherLegsClauses,
  restOfDaySentences,
  uncoveredInOrder,
} from "../client/flight-answer";
import {
  type UnseenRoute,
  oddsIfRight,
  unseenRouteLead,
  unseenRouteRest,
} from "../components/check-flight/unseen";
import { countSplit, homeHeadline } from "../components/home/headline";
import { everyLegReadsYes, legReadsYes, shownJoint } from "../components/itinerary-odds";
import { KINDS_LEAD, aboutEven, kindShares } from "../components/route-compare-copy";
import { speedAnswer } from "../components/speed-answer";
import {
  approxFleetPct,
  approxProb,
  approxShare as approxShareLabel,
  bandLabel,
  noStarlinkPlaneSeen,
  pct as pctLabel,
  probLabel,
  seenOnDays,
  shareLabel,
  weekdayName,
} from "../components/ui/format";
import { doubtClause } from "../components/ui/listed-doubt";
import { departureLocalDate } from "../database/assignment-log";
import type { FlightAssignmentRow } from "../database/database";
import { type Scope, type ScopedReader, aggregatePenetration } from "../database/reader";
import {
  inLookupWindow,
  isoDateDaysAgo,
  lookupWindowPosition,
  unixNow,
} from "../database/sql/windows";
import {
  COUNTERS,
  DISTRIBUTIONS,
  classifyMcpClient,
  isOwnMonitorAgent,
  mcpClientTags,
  metrics,
  normalizeMcpErrorReason,
  normalizeScopeTag,
} from "../observability";
import { askedAirlineName, askedByMcp, logAskedAirline } from "../observability/asked-airline";
import {
  mcpAnswerFromLookup,
  normalizeMcpAnswer,
  normalizeMcpCalledAs,
  normalizeMcpProbe,
} from "../observability/metrics";
import { daysToProject } from "../outlook/odds-ahead";
import { type Unassigned, unassignedNote } from "../outlook/unassigned-odds";
import {
  ENFORCE_ITINERARY_TIME_BUDGET,
  type LegDayOdds,
  type Prediction,
  type RouteBaseline,
  type RouteCompareResult,
  type RouteFlightPrediction,
  askedLegs,
  carrierPrediction,
  carrierPredictionTelemetry,
  carrierRouteAnswer,
  describeCarrierPrediction,
  emptyPlanMessage,
  isPartnerAnswer,
  itineraryHourBudget,
  joinSentences,
  namesScheduledAircraft,
  noModelConfidence,
  oddsConversion,
  oddsFamilies,
  oddsLeg,
  oddsOnDate,
  oddsWithoutPlane,
  onlyKnownBeforeMove,
  outsideType,
  pairsOnDate,
  partnerInPlaceOfOdds,
  planRoute,
  predictLegOrFlight,
  predictRoute,
  storedUnreadAircraft,
  subfleetBreakdown,
  unplacedTripEnds,
  unplacedTripNote,
} from "../scripts/starlink-predictor";
import { aircraftTypeText } from "../server/community-wire";
import { isPassengerVerifyAudience } from "../server/passenger-detect";
import { jsonRpc, mcpMethodNotAllowed } from "../server/respond";
import type { SpeedFigures } from "../server/speed-check";
import type { PerAirlineStat } from "../types";
import { toIata } from "../utils/airport-code";
import { AIRPORT_COORDS } from "../utils/airport-geo";
import {
  THROUGH_SPAN_SEC,
  airportLocalDate,
  airportTimezone,
  matchesLocalDate,
} from "../utils/airport-tz";
import { unusedDateNote } from "../utils/board-date";
import { article } from "../utils/grammar";
import { debug, error as logError } from "../utils/logger";
import { noStarlinkAirspaceSentence } from "../utils/no-starlink-airspace";
import { isAirportCode, toolCell } from "../utils/outside-text";
import { denominatorIsPublishable } from "../utils/share-cards";
import { memoPromise, withRequestMemo } from "../utils/ttl-cache";
import {
  ICAO_CODES_HELD,
  NOT_HELD_TEXT,
  airlineListText,
  airlineStatusText,
  hubCountsFleet,
  resolveAirline,
} from "./airline-status";
import {
  type FlightVerdict,
  type LegResolution,
  type OtherLeg,
  type PartAnswer,
  type ResolveDeps,
  SWAP_DEGRADED_NOTE,
  type UnconfirmedPlane,
  aheadOf,
  answersOtherLeg,
  cancelledLegsNote,
  cancelledLegsOn,
  cancelledText,
  carrierReader,
  countNoteSentence,
  dayLegsBeside,
  decideCarrier,
  everyPlaneHasIt,
  flightDateWindow,
  fr24DegradedNote,
  isPlausibleFlightNumber,
  legOffRoute,
  legSubject,
  listedWording,
  negativeWifi,
  normalizeAirportCode,
  notListedText,
  offRouteNote,
  otherLegNote,
  parseLegQuery,
  plannerStoredNo,
  readBackSeenAt,
  recordLegScope,
  recordFlightLookup as recordLookupResult,
  recordPrediction as recordPredictionPoint,
  recordUntrackedLookup,
  resolveFlightVerdict,
  saysProbably,
  scheduledFlights,
  verdictAssignment,
  verdictConfidence,
  verdictSummary,
  verdictTelemetry,
  wifiLabel,
  withLeg,
  withLegNote,
  yesLegs,
} from "./check-flight-core";
import {
  type FallbackSegment,
  cachedFlightAssignments,
  guardedFlightRoutes,
  lookupAnswerBehind,
  lookupFlightTailVerdict,
} from "./flight-verdict";
import { compareRouteByFlights } from "./hub-route-board";
import { legsForecast, legsSentence } from "./leg-odds";
import {
  type PartNotes,
  noteAnswer,
  noteDateLine,
  recordForCall,
  recordForPart,
  withCallNotes,
  withPartNotes,
} from "./mcp-answer";
import {
  type ToolDate,
  aliasedToolName,
  cityCodeAirports,
  dateErrorText,
  dateReadNote,
  logUnlistedToolName,
  readToolDate,
  relativeDate,
  splitAirportPair,
} from "./mcp-input";
import {
  type LivePage,
  flightLivePage,
  hubRouteLivePage,
  livePageLine,
  plannerLivePage,
  routeLivePage,
} from "./mcp-live-page";
import { type ProbeKind, createSweepWatch, isProbeToolName, sweepCallerKey } from "./mcp-probe";
import { movedNote } from "./moved-note";
import { baselineNonstop, plannedMoveNote } from "./moved-plan";
import { type OddsNote, flightOddsNote, routeOddsNote } from "./odds-note";
import { oddsRest } from "./odds-rest";
import { planStops } from "./plan-stops";
import {
  QATAR_PUBLISHED_DAYS_FORWARD,
  dohDateISO,
  qatarEquipmentClass,
  qatarEquipmentName,
} from "./qatar-status";
import {
  type QatarLeg,
  type QatarVerdict,
  addDaysISO,
  qatarA321RouteWords,
  qatarFittedShares,
  qatarHistoryReason,
  qatarNoDataReason,
  qatarOftenSwapped,
  qatarRollingRouteWords,
  qatarRouteNumberWords,
  qatarShortTypeName,
} from "./qatar-verdict";
import { type GoneFromLeg, goneFromPair } from "./route-flights";

// Protocol versions we support (newest first)
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26"];

// registry/server.*.json carry the same major.minor; their patch number is the
// listing's own revision (tests/mcp-registry.test.ts).
export const MCP_SERVER_VERSION = "1.0.0";

/** The host's own site: a ?scope= override still lives on the host it was asked on. */
function mcpWebsiteUrl(hostScope: Scope): string {
  const site = hostScope === "ALL" ? SITES.airline : siteForAirline(hostScope as AirlineCode);
  return `https://${(site ?? SITES.united).canonicalHost}`;
}

/**
 * initialize's serverInfo. The Server Card (mcp-discovery.ts) states the same
 * title, version and websiteUrl, so the two can't drift apart.
 */
export function mcpServerInfo(scope: Scope, hostScope: Scope) {
  // The airline's metricTag ("united", "qatar", "alaska", "hawaiian"), with
  // "airline" for ALL: stable, recognizable names that don't shift if we ever
  // rename a code.
  const slug =
    scope === "ALL" ? "airline" : (AIRLINES[scope as AirlineCode]?.metricTag ?? "airline");
  return {
    name: `${slug}-starlink-tracker`,
    title: `${scopeTitle(scope)} Starlink Tracker`,
    version: MCP_SERVER_VERSION,
    websiteUrl: mcpWebsiteUrl(hostScope),
  };
}

const DEFAULT_ANALYTICS: AnalyticsConfig = {
  scriptSrc: "https://analytics.martinamps.com/js/script.js",
  dataDomain: "unitedstarlinktracker.com",
  eventApiUrl: "https://analytics.martinamps.com/api/event",
};

/**
 * Fire-and-forget Plausible event. Never awaited — analytics must not
 * block or fail MCP responses.
 *
 * Uses a custom "MCP" goal with props so you can break down by tool in the
 * Plausible dashboard (Behaviors → Goal Conversions → MCP → props).
 */
export function trackMcpEvent(
  req: Request,
  analytics: AnalyticsConfig | null | undefined,
  props: { method: string; tool?: string },
  callerIp?: string
): void {
  if (!analytics?.eventApiUrl) return;
  // Tests dispatch /mcp through createApp() with real per-tenant analytics
  // configs; without this guard every `bun test` run (local + CI) posts live
  // events to Plausible — including for unregistered domains.
  if (process.env.NODE_ENV !== "production") return;
  // The team's own post-deploy check is no visitor.
  if (isOwnMonitorAgent(req.headers.get("user-agent"))) return;
  // Forward the client's UA and address so Plausible can do bot filtering
  // and unique-visitor counting as if this were a page view. The address is
  // the one the server verified (ctx.peerIp), never a header read here: with
  // none handed in, none is sent.
  const ua = req.headers.get("user-agent") || "mcp-client/unknown";
  const ip = callerIp && callerIp !== "unknown" ? callerIp : null;

  fetch(analytics.eventApiUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": ua,
      ...(ip ? { "X-Forwarded-For": ip } : {}),
    },
    body: JSON.stringify({
      name: "MCP",
      url: `https://${analytics.dataDomain}/mcp`,
      domain: analytics.dataDomain,
      props,
    }),
  }).catch((err) => {
    debug(`Plausible event failed (non-fatal): ${err instanceof Error ? err.message : err}`);
  });
}

// ============================================================================
// JSON-RPC types
// ============================================================================

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: string | number | null;
  result: unknown;
}

interface JsonRpcError {
  jsonrpc: "2.0";
  id: string | number | null;
  error: { code: number; message: string; data?: unknown };
}

type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

// MCP tool result content block
type TextContent = { type: "text"; text: string };
type ToolResult = { content: TextContent[]; isError?: boolean };

const textResult = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
/**
 * Why a call ended in an error. Every kind but `config` and `exception` is the
 * right answer to a bad call, so the counter carries it: without it a registry
 * crawler that calls each tool with no arguments reads as a broken tool.
 */
type ToolErrorReason =
  | "missing_argument"
  | "invalid_argument"
  | "unknown_airport"
  | "same_airport"
  | "not_tracked"
  | "config"
  // An answer, not an error: the airline-status tool holds nothing on the
  // airline asked for, so it reads apart from a held airline's answer.
  | "not_held";

// Kept beside the result, not on it: the result object is the wire shape.
const toolErrorReasons = new WeakMap<ToolResult, ToolErrorReason>();

// What an answer for an airline we lack was asked with, noted where the tool
// knows it; the dispatcher, which knows the caller, records it.
type AskedOf = { kind: "flight"; flightNumber: string } | { kind: "status"; name: unknown };
const askedAirlines = new WeakMap<ToolResult, AskedOf>();

function notedAsked(result: ToolResult, asked: AskedOf): ToolResult {
  askedAirlines.set(result, asked);
  return result;
}

function toolError(text: string, reason: ToolErrorReason): ToolResult {
  const result: ToolResult = { content: [{ type: "text", text }], isError: true };
  toolErrorReasons.set(result, reason);
  return result;
}

// The page that keeps answering what a flight tool answered, noted where the
// tool knows its carrier and flight number; the dispatcher prints it last.
const livePages = new WeakMap<ToolResult, LivePage>();

function withLivePageNoted(result: ToolResult, page: LivePage | null): ToolResult {
  if (page && !result.isError) livePages.set(result, page);
  return result;
}

/** The answer's last line: its live page, after every other note. */
function endWithLivePage(result: ToolResult, page: LivePage | null | undefined): ToolResult {
  const last = result.content.at(-1);
  if (!page || result.isError || !last) return result;
  return {
    ...result,
    content: [
      ...result.content.slice(0, -1),
      { ...last, text: `${last.text}\n\n${livePageLine(page)}` },
    ],
  };
}

// ============================================================================
// Tool definitions (JSON Schema 2020-12)
// ============================================================================

// Registry-derived (pinned in tests/vocabulary.test.ts). Only carriers the hub
// already answers for: an enabled-but-unpublished airline (collecting data
// before launch) must not be reachable through ?scope=. An airline answered
// by statement alone has no fleet for a scoped server's tools to read.
export const VALID_SCOPES: readonly Scope[] = ["ALL", ...mcpScopeAirlines().map((a) => a.code)];

function isValidScope(s: string): s is Scope {
  return (VALID_SCOPES as readonly string[]).includes(s);
}

/**
 * Resolve `?scope=` from an MCP request URL. Falls back to the host's scope.
 * Returns the resolved scope plus a boolean for whether the override was applied
 * (used in serverInfo / instructions to surface the active scope to the AI).
 */
function resolveScope(req: Request, hostScope: Scope): { scope: Scope; overridden: boolean } {
  try {
    const raw = new URL(req.url).searchParams.get("scope");
    if (!raw) return { scope: hostScope, overridden: false };
    const upper = raw.toUpperCase();
    if (isValidScope(upper) && upper !== hostScope) return { scope: upper, overridden: true };
    return { scope: hostScope, overridden: false };
  } catch {
    return { scope: hostScope, overridden: false };
  }
}

/** Human label for a scope. Used in tool descriptions and result text. */
function scopeLabel(scope: Scope): string {
  if (scope === "ALL") return "tracked airlines";
  return AIRLINES[scope as AirlineCode]?.name ?? scope;
}

/** Title-case label for the start of a sentence ("Airline" vs. "tracked airlines"). */
function scopeTitle(scope: Scope): string {
  if (scope === "ALL") return "Multi-airline";
  return AIRLINES[scope as AirlineCode]?.name ?? scope;
}

/** Sample flight number for a scope (used in inputSchema descriptions). */
function exampleFlightNumber(scope: Scope): string {
  if (scope === "ALL") return "UA544";
  if (soldUnder(scope)) return "AS810";
  return `${scope}${scope === "UA" ? "544" : "1"}`;
}

/** "a United Airlines", "an Alaska Airlines", "a tracked-airline" — "Uni…" is a consonant sound. */
function withArticle(label: string): string {
  return `${/^(?!uni)[aeiou]/i.test(label) ? "an" : "a"} ${label}`;
}

/** Can this scope's route tools run the itinerary planner (multi-stop, tables)? */
function scopeHasPlanner(scope: Scope): boolean {
  return scope !== "ALL" && Boolean(AIRLINES[scope as AirlineCode]?.flightHistoryModel);
}

/** The blocks soldUnder names, as their hints print them: "AS800-999 and AS1000-1299". */
const bandHints = (sold: NonNullable<ReturnType<typeof soldUnder>>): string =>
  listed(sold.bands.flatMap((b) => b.flightNumberHint ?? []));

function buildTools(scope: Scope) {
  const hub = scope === "ALL";
  const planner = scopeHasPlanner(scope);
  const cfg = scopeCfg(scope);
  const carrier = scopeLabel(scope);
  // The hub's stored planes and schedules are these airlines' alone.
  const counted = hub ? listed(publicAirlines().map((a) => a.shortName)) : carrier;
  // Adjective form: "tracked airlines flight number" reads as a typo.
  const carrierAdj = hub ? "tracked-airline" : carrier;
  const example = exampleFlightNumber(scope);
  // Hawaiian: its flights are sold under Alaska's code (resolveFlightToolCarrier).
  const sold = cfg && soldUnder(cfg.code);
  // Operating-carrier codes only resolve on the UA host: the hub matches
  // marketing codes alone, because SkyWest (OO/SKW) flies for several airlines.
  // Bare digits name an airline only where the server has one.
  const flightNumberText = hub
    ? `Flight number with its airline code, e.g. '${example}'. ICAO codes like UAL544 work too; use the marketing flight number (UA5212, not SKW5212).`
    : sold
      ? `Flight number with its code, as on the booking, e.g. '${example}'. ${cfg.shortName}'s flights now carry ${sold.seller.shortName}'s ${sold.seller.iata} code: this server answers ${bandHints(sold)}, and no other ${sold.seller.iata} number is ${cfg.shortName}'s. Digits alone are read as an old ${cfg.iata} number, which no longer finds a flight.`
      : `Flight number, e.g. '${example}' or just the digits.${scope === "UA" ? " Also accepts operating-carrier codes like SKW5212, OO4680, UAL544." : ""}`;

  const stated = hubLookupAirlines().filter((a) => a.statementRule);
  // Hub only: the airlines answered from a statement about one aircraft type.
  const typeRuled = hub
    ? stated
        .filter((a) => a.statementRule?.by === "type")
        .map((a) => a.name)
        .join(" and ")
    : "";

  const PLANNED = '"Planned, not certain" where such plans often change';
  // Only United's own server looks a flight's plane up live, and so meets one
  // that no check of ours has read ("Not sure yet").
  const UNSETTLED = `"Not confirmed"${hub ? "" : ' or "Not sure yet"'} where our checks don't settle the plane`;
  // A settled programme says which types have it, and no figure for one number.
  // Hawaiian's numbers are Alaska's, and answer as they do there.
  const typesOnly = cfg !== null && !sold && wifiPhaseFamilies(cfg.code) !== null;
  // Alaska's numbers of Hawaiian's 717s answer "~0%", with no NO beside it.
  const ONLY_NO = `Only NO${hub || !(planner || typesOnly) ? " or ~0%" : ""} is a no, and a swap can still change any answer.`;
  const LATER_DATES =
    "For later dates predict_flight_starlink gives the same odds, but can't take one leg of a multi-leg number.";
  // What each answer rests on differs by airline: United's planes are checked
  // one by one, Alaska's and Hawaiian's yes is by type, Qatar's by the type it
  // schedules, and the hub's by whichever airline the number is.
  const checkAnswers = hub
    ? `Returns YES if the assigned plane is verified to have Starlink or is of a type whose every aircraft has it (${PLANNED}), PROBABLY or LIKELY YES if it is listed as Starlink-equipped but not confirmed, NO if the plane or its type has none, ${UNSETTLED}, a probability (for Hawaiian, only the aircraft types that have it) while we hold no assignment (they publish ~2 days out), or, for ${listed(stated.map((a) => a.name))}, what a dated statement says. ${ONLY_NO} For later dates predict_flight_starlink says the same, but takes no airports and doesn't cover those ${stated.length} airlines.`
    : scope === "QR"
      ? `Returns YES or NO by the aircraft type scheduled (published ~6 days out), "Maybe" or a share where that type is only partly fitted or not confirmed or often swapped, and for other dates how often the number has flown a fitted type. ${ONLY_NO}`
      : cfg && !verifierReadsWifi(cfg)
        ? `Returns YES if the assigned plane is of a type whose every aircraft has Starlink, LIKELY YES if it is listed as Starlink-equipped but not confirmed${hasAheadShares(cfg.code) ? ` (${PLANNED})` : ""}, NO if it is a Boeing 717, which has no WiFi, else ${sold ? "what the number tells: YES for AS800-999, the block of the A330s and A321neos, which all have it, unless we have seen another aircraft on that number, ~0% for AS1000-1299, the block of the interisland 717s, or that we can't tell" : "what the aircraft type tells: often a probability, also for an assigned plane we don't list"}. ${ONLY_NO} Planes are assigned ~2 days out. ${LATER_DATES}`
        : `Returns YES if the assigned plane is verified to have Starlink (${PLANNED}), PROBABLY if it is listed as Starlink-equipped but not yet verified, NO if it is verified to have none, ${UNSETTLED}, or a probability while we hold no assignment (they publish ~2 days out). ${ONLY_NO} ${LATER_DATES}`;

  const predictAnswers = planner
    ? "Each figure states the departures it rests on and a confidence: high is no guarantee, and with no departures it is a general estimate, not this flight's. UA1-2999 (mainline) has less Starlink than UA3000-6379 (express); get_fleet_stats has both shares."
    : hub
      ? "Each answer says what it rests on: the number's past departures, the aircraft type, or a general estimate where we hold neither. One without a figure is not a no."
      : "Each answer says what it rests on, such as the aircraft types that fly the number. One without a figure is not a no.";
  const predictDate = planner
    ? "Optional YYYY-MM-DD. ALWAYS PASS if known: the answer is then for that day, by its assigned plane if we hold it, else by the odds for that date."
    : hub
      ? "Optional YYYY-MM-DD. ALWAYS PASS if known: the answer is then for that day, by its assigned plane if we hold it."
      : scope === "QR"
        ? "Not used on this server: check_flight answers for a date."
        : `Optional YYYY-MM-DD. Pass if known: a plane we hold for that day can decide the answer.${typesOnly ? "" : " Otherwise the odds are the same for any day."}`;

  // Off the planner both route tools give one answer: the nonstop, undated.
  const UNUSED = "Not used on this server.";
  const nonstopAnswer =
    scope === "QR"
      ? `This server has no route odds for ${carrier}: it says which aircraft types have Starlink.`
      : `Returns ${carrier} Starlink odds for the NONSTOP route, by the aircraft types that fly it, or says that we have none, which is not a no. No connections and no date.`;
  const forOneFlight = "For a specific flight, use check_flight with the flight number and date.";
  // Qatar's line counts its published schedule by aircraft type; it has no odds.
  const compared = `Compares ${counted}'s nonstop odds, and ${listed(
    mcpScopeAirlines()
      .filter((a) => !a.publicInHub)
      .map((a) => a.shortName)
  )}'s scheduled aircraft types (~${QATAR_PUBLISHED_DAYS_FORWARD} days)`;

  const tools = [
    {
      name: "check_flight",
      description: `Use when the user asks "does my flight have Starlink/WiFi?" with a specific ${carrierAdj} flight number and date. ${checkAnswers}`,
      inputSchema: {
        type: "object",
        properties: {
          flight_number: {
            type: "string",
            description: flightNumberText,
            examples: hub || sold ? [example] : [example, example.replace(/\D/g, "")],
          },
          date: {
            type: "string",
            description:
              "Flight date in YYYY-MM-DD format, matched to the departure airport's local calendar date (UTC fallback for unmapped airports).",
            examples: ["2026-05-15"],
          },
          origin: {
            type: "string",
            description:
              "Optional 3-letter IATA departure airport of the traveller's leg (e.g. 'DEN'); scopes the answer to that leg of a multi-leg flight number.",
          },
          destination: {
            type: "string",
            description:
              "Optional 3-letter IATA arrival airport of the traveller's leg (e.g. 'SAN'); with origin, picks one leg of a multi-leg flight number.",
          },
          ...(typeRuled
            ? {
                aircraft_type: {
                  type: "string",
                  description: `Optional aircraft type exactly as the traveller's booking shows it (e.g. 'Airbus A350-1000'). Read only for ${typeRuled}, answered from the airline's own statement about one aircraft type; pass it only when the traveller's booking or itinerary states it — never guess it.`,
                },
              }
            : {}),
        },
        required: ["flight_number", "date"],
        examples: [{ flight_number: example, date: "2026-05-15" }],
      },
    },
    {
      name: "get_fleet_stats",
      description: `Use when the user asks "how far along is the Starlink rollout?" or wants overall fleet numbers. Returns how many ${counted} aircraft have Starlink, ${
        hub
          ? "airline by airline, with a total of those we count plane by plane. No split by fleet or aircraft type; for any other airline use get_airline_starlink_status."
          : "by mainline and express and by aircraft type (with Starlink/all), and the share where we can give one."
      } Not for per-flight checks — use check_flight for that.`,
      inputSchema: {
        type: "object",
        properties: {},
        examples: [{}],
      },
    },
    {
      name: "list_starlink_aircraft",
      description: `Use when the user asks about the planes themselves — "which tail numbers have Starlink?", "which aircraft types are equipped?". Returns ${counted} aircraft with Starlink: tail number, type, operator and, where we have it, the date we first saw it with Starlink, not its install date (default 50, latest found first; pass limit up to 500). Not for finding flights — use search_starlink_flights for that.`,
      inputSchema: {
        type: "object",
        properties: {
          fleet: {
            type: "string",
            enum: ["express", "mainline"],
            description: "Filter to only express (regional) or mainline aircraft.",
            examples: ["express"],
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 500,
            description: "Maximum number of aircraft to return (default 50).",
            examples: [100],
          },
        },
        examples: [{ fleet: "express", limit: 100 }, {}],
      },
    },
    {
      name: "predict_flight_starlink",
      description: typesOnly
        ? `Use check_flight instead, for any date: this tool has no odds for ${withArticle(carrierAdj)} flight number, and only says which aircraft types have Starlink. If the user gave no date, pass check_flight one about 10 days ahead: past the ~${QATAR_PUBLISHED_DAYS_FORWARD} published days it answers by the types the number usually flies.`
        : `Use when the user asks "will my flight have Starlink?" for a date too far out for an assigned plane, or with no date at all. Returns how likely ${withArticle(carrierAdj)} flight number is to get a Starlink plane. ${predictAnswers}`,
      inputSchema: {
        type: "object",
        properties: {
          flight_number: {
            type: "string",
            description: flightNumberText,
            examples: [example],
          },
          date: {
            type: "string",
            description: predictDate,
            examples: ["2026-06-01"],
          },
        },
        required: ["flight_number"],
        examples: [{ flight_number: example, date: "2026-06-01" }, { flight_number: example }],
      },
    },
    {
      name: "plan_starlink_itinerary",
      description: `Use when the user asks "what's the best way to fly X to Y with Starlink?"${
        hub
          ? `. ${compared}; no other airline, and no date. For multi-stop UA routings, connect to unitedstarlinktracker.com/mcp.`
          : planner
            ? " or wants ranked alternatives. PRIMARY TRAVEL-PLANNING TOOL — nonstops and connections (up to 2 stops default, 3 max) ranked by COVERAGE RATIO (expected Starlink hours / flying hours), less a small penalty per stop and per hour of the trip; much slower trips are left out. The nonstop, if one is on record, comes first. NOT bookable itineraries: connections go by the times we hold, often a flight's usual ones, so verify them on the airline's site."
            : `. ${nonstopAnswer} ${forOneFlight}`
      }`,
      inputSchema: {
        type: "object",
        properties: {
          origin: {
            type: "string",
            description: "Origin airport IATA code (e.g. 'SFO').",
            examples: ["SFO"],
          },
          destination: {
            type: "string",
            description: "Destination airport IATA code (e.g. 'JAX').",
            examples: ["JAX"],
          },
          max_stops: {
            type: "integer",
            minimum: 0,
            maximum: 3,
            description: planner
              ? "Maximum number of connection stops (default 2, max 3). 0=direct only, 1=one connection, etc."
              : UNUSED,
            examples: [1],
          },
          max_results: {
            type: "integer",
            minimum: 1,
            maximum: 20,
            description: planner
              ? "Maximum number of itineraries with Starlink odds on every leg (default 8). Up to 3 with odds on one leg only may be added."
              : UNUSED,
            examples: [8],
          },
          date: {
            type: "string",
            description: planner
              ? "Optional YYYY-MM-DD travel date. Within ~2 days, uses the planes assigned that day. Beyond that, each flight's odds count the installs expected by then."
              : UNUSED,
            examples: ["2026-05-20"],
          },
        },
        required: ["origin", "destination"],
        examples: [
          { origin: "SFO", destination: "EWR" },
          ...(planner
            ? [{ origin: "ORD", destination: "JAX", date: "2026-05-20", max_stops: 1 }]
            : []),
        ],
      },
    },
    {
      name: "predict_route_starlink",
      description: hub
        ? `Use when the user asks "which airline's flights between X and Y have Starlink?". ${compared}; no other airline, and no data is not a no. Both origin and destination are required. plan_starlink_itinerary gives the same answer.`
        : planner
          ? `Use when the user asks "which flights between X and Y have Starlink?" or "what Starlink flights serve airport X?". Single-route lookup: returns ${carrier} flight numbers with their Starlink odds, highest first (a flight seen only once goes last). Pass both origin+destination for a specific route, OR just one to list the flights from/into an airport seen on Starlink planes. For trip planning with connections, use plan_starlink_itinerary instead — this tool adds connections only when the nonstops are unlikely or missing. Empty result = no data, not a no.`
          : `Use when the user asks "which flights between X and Y have Starlink?". ${nonstopAnswer} Pass both origin and destination. ${forOneFlight}`,
      inputSchema: {
        type: "object",
        properties: {
          origin: {
            type: "string",
            description: "Origin airport IATA code (e.g. 'SFO', 'ORD'). Case-insensitive.",
            examples: ["SFO"],
          },
          destination: {
            type: "string",
            description: "Destination airport IATA code (e.g. 'EWR', 'DEN'). Case-insensitive.",
            examples: ["EWR"],
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 50,
            description: planner
              ? "Maximum number of flight numbers to return (default 10)."
              : UNUSED,
            examples: [10],
          },
        },
        examples: [{ origin: "SFO", destination: "EWR" }, ...(planner ? [{ origin: "ORD" }] : [])],
      },
    },
    {
      name: "search_starlink_flights",
      description: `Use when the user asks "what Starlink flights leave from X tomorrow?" or wants scheduled near-term departures. Returns flights in the next ~2 days whose currently assigned aircraft is Starlink-equipped (verified or listed) — a published assignment, not a prediction, though an aircraft swap can still change it. Pass at least one of origin or destination (both narrows to a single route).${hub ? ` Covers ${counted} only.` : ""} An empty list is not a no. Aircraft assignments aren't published further out, so for later dates use ${planner ? "predict_route_starlink or plan_starlink_itinerary" : scope === "QR" ? "check_flight" : "predict_route_starlink"} instead.`,
      inputSchema: {
        type: "object",
        properties: {
          origin: {
            type: "string",
            description: "Origin airport IATA code (e.g. 'SFO', 'ORD'). Case-insensitive.",
            examples: ["ORD"],
          },
          destination: {
            type: "string",
            description: "Destination airport IATA code (e.g. 'LAX', 'DEN'). Case-insensitive.",
            examples: ["LAX"],
          },
          date: {
            type: "string",
            description:
              "Optional YYYY-MM-DD: only departures on that day, by the departure airport's local calendar. Pass it whenever the user names a day; a busy airport has more flights in one day than one answer can list.",
            examples: ["2026-05-15"],
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Maximum number of flights to return (default 20).",
            examples: [20],
          },
        },
        examples: [{ origin: "ORD" }, { origin: "SFO", destination: "EWR" }],
      },
    },
    {
      name: "get_airline_starlink_status",
      description:
        scope === "ALL"
          ? 'Use when the user asks about an airline as a whole, not one flight: "does Finnair have Starlink?", "who is it free for?", "which airlines have Starlink?". ' +
            "With airline: that airline's rollout stage, every statement we hold for it, each with its date (the source's own, or the day an undated page was read), its source and link, who Starlink is free for where a held statement says, and its page. " +
            "Without: every airline we hold statements for, grouped by stage, each with the date of its newest source. " +
            "Each statement restates only what its cited source says (the airline's own page or release, or a named publisher's report); a statement a later one replaced is marked, with what replaced it. " +
            "No count or odds of ours, and no check of a flight — use check_flight for a flight and get_fleet_stats for our own aircraft counts."
          : `Use when the user asks about ${carrier} as a whole, not one flight: "does ${carrier} have Starlink?", "what has it announced?", "who is it free for?". Returns the rollout stage of ${carrier}, every statement we hold for it, each with its date (the source's own, or the day an undated page was read), its source and link, and who Starlink is free for where a held statement says. Each statement restates only what its cited source says (the airline's own page or release, or a named publisher's report); a statement a later one replaced is marked, with what replaced it. This server answers for ${carrier} only. No check of a flight — use check_flight for that, and get_fleet_stats for our own aircraft counts.`,
      inputSchema: {
        type: "object",
        properties: {
          airline: {
            type: "string",
            description:
              scope === "ALL"
                ? `Optional. Airline name ('Finnair'), IATA code ('AY') or its airlinestarlinktracker.com/airlines page slug ('finnair'); of ICAO codes, only ${ICAO_CODES_HELD}. Omit for the list of airlines by stage.`
                : `Optional, and not needed: this server answers for ${carrier}, under its name, IATA code or ICAO code.`,
            examples: scope === "ALL" ? ["Finnair", "AY"] : [scope],
          },
        },
        examples: scope === "ALL" ? [{ airline: "Finnair" }, {}] : [{}],
      },
    },
  ];
  return tools.map(withToolAnnotations);
}

const TOOL_TITLES: Record<string, string> = {
  check_flight: "Check flight for Starlink",
  get_fleet_stats: "Starlink fleet rollout stats",
  list_starlink_aircraft: "List Starlink aircraft",
  predict_flight_starlink: "Predict flight Starlink odds",
  plan_starlink_itinerary: "Plan a Starlink itinerary",
  predict_route_starlink: "Starlink odds by route",
  search_starlink_flights: "Search scheduled Starlink flights",
  get_airline_starlink_status: "Airline Starlink status",
};

// Only these two can reach FR24 (lookupFlightRoutes / the tail lookup); the
// rest read our own database. Every tool is read-only toward the user — the
// flight_routes cache write is internal bookkeeping. ChatGPT treats a tool
// without readOnlyHint as a write and asks the user to confirm every call.
const OPEN_WORLD_TOOLS = new Set(["check_flight", "predict_flight_starlink"]);

function withToolAnnotations<T extends { name: string }>(tool: T) {
  const title = TOOL_TITLES[tool.name];
  return {
    ...tool,
    title,
    annotations: {
      title,
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: OPEN_WORLD_TOOLS.has(tool.name),
    },
  };
}

const TOOL_NAMES = buildTools("UA").map((t) => t.name);
// Parameter names are the same on every scope; only the descriptions differ.
// The hub adds one (check_flight's aircraft_type), so its list is the full one.
const TOOL_PARAMS: Record<string, string[]> = Object.fromEntries(
  buildTools("ALL").map((t) => [t.name, Object.keys(t.inputSchema.properties)])
);

// A description this short is printed whole in llms.txt: a cut would drop the
// limit its later sentences state (the hub planner's "nonstop, per-carrier").
const SUMMARY_WHOLE_MAX = 300;

// A full stop after one of these closes an abbreviation, not a sentence.
const ABBREVIATION_BEFORE_STOP = /(?:\b(?:e\.g|i\.e|etc|vs|approx|incl|U\.S|[A-Za-z])|\.)$/;

/**
 * A tool's description as one line of llms.txt: whole when short, otherwise
 * its opening sentence. A sentence ends at a full stop that follows no
 * abbreviation and precedes no lower-case word, so "e.g. " never ends one;
 * with no such stop the description is returned whole rather than cut.
 */
export function toolSummary(description: string): string {
  if (description.length <= SUMMARY_WHOLE_MAX) return description;
  for (const stop of description.matchAll(/\.(?=\s+(\S))/g)) {
    const before = description.slice(0, stop.index);
    if (ABBREVIATION_BEFORE_STOP.test(before) || /^\p{Ll}/u.test(stop[1])) continue;
    return `${before}.`;
  }
  return description;
}

/**
 * What llms.txt prints about a host's connector: each tool's name and its
 * summary. Read from buildTools, so a tool added, renamed or reworded there
 * can't leave the file stating an old list.
 */
export function mcpToolIndex(scope: Scope): { name: string; summary: string }[] {
  return buildTools(scope).map((t) => ({ name: t.name, summary: toolSummary(t.description) }));
}

// Cheap edit-distance for "did you mean" — tool names are short, so O(n*m) is fine.
function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[n];
}

function suggestTool(unknown: string): string | null {
  const lower = unknown.toLowerCase();
  // Exact substring match first — catches "predict_flight" → "predict_flight_starlink".
  const sub = TOOL_NAMES.find((t) => t.includes(lower) || lower.includes(t));
  if (sub) return sub;
  // Past this length the distance is over the bar below for every tool.
  if (lower.length > 96) return null;
  let best: string | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const t of TOOL_NAMES) {
    const d = levenshtein(lower, t);
    if (d < bestDist) {
      bestDist = d;
      best = t;
    }
  }
  // Only suggest when plausibly a typo, not for completely unrelated names.
  return bestDist <= Math.max(4, Math.floor(unknown.length / 2)) ? best : null;
}

// ============================================================================
// Tool implementations
// ============================================================================

// Airline scopes use their own config — never United's config against another
// airline's reader. The hub has NO single config: flight-taking tools resolve
// the carrier from the flight number (resolveFlightToolCarrier), route tools
// answer per-airline via compareRouteByFlights, and search normalizes per row.
function scopeCfg(scope: Scope): AirlineConfig | null {
  return scope === "ALL" ? null : (AIRLINES[scope] ?? null);
}

type GetReader = (scope: Scope) => ScopedReader;

/** MCP renderer over decideCarrier (check-flight-core owns the policy) for
 * the flight-number-taking tools (check_flight, predict_flight_starlink). */
function resolveFlightToolCarrier(
  reader: ScopedReader,
  getReader: GetReader,
  flightNumber: string,
  pool: "public" | "lookup" = "public"
): { cfg: AirlineConfig; reader: ScopedReader } | ToolResult {
  let pinnedCfg: AirlineConfig | null = null;
  if (reader.scope !== "ALL") {
    pinnedCfg = scopeCfg(reader.scope);
    if (!pinnedCfg) return scopeConfigError(reader.scope);
  }
  // Hawaiian's server takes the AS number on the booking, and answers it word
  // for word as Alaska's own config and planes do: a number of the block that
  // Alaska flies itself is answered for that plane. Any other AS number is refused.
  const sold = pinnedCfg && soldUnder(pinnedCfg.code);
  if (
    sold &&
    detectMarketingCarrier(flightNumber)?.code === sold.seller.code &&
    sold.bands.some((b) => b.match(flightNumber))
  ) {
    return { cfg: sold.seller, reader: getReader(sold.seller.code) };
  }
  const decision = decideCarrier(pinnedCfg, flightNumber, { pool });
  if (decision.outcome === "not_tracked") {
    // Single-airline surface: name only the pinned carrier — never list
    // competitor brands on its server. The hub is multi-airline, so its
    // refusal legitimately enumerates the tracked carriers.
    // The hub matches marketing codes only (OO/SKW fly for several airlines),
    // so an operating-carrier code gets pointed at the number on the ticket.
    const operator = decision.pinnedCfg ? null : detectAirline(flightNumber, decision.tracked);
    // The trailing number, read in one pass: a match starts only where its digits do.
    const digits = flightNumber.match(/(?<!\d)\d+$/)?.[0];
    const text = sold
      ? `This server covers ${pinnedCfg?.name} flights, which are sold as ${bandHints(sold)} (e.g. ${exampleFlightNumber(reader.scope)}), so it can't tell about any other. ${sold.seller.shortName}'s own flights are on ${siteForAirline(sold.seller.code)?.canonicalHost}; for another airline, use its tracker or airlinestarlinktracker.com.`
      : decision.pinnedCfg
        ? `This server covers ${decision.pinnedCfg.name} flights (${decision.pinnedCfg.iata} + flight number, e.g. ${decision.pinnedCfg.iata}123). For other carriers, use that airline's tracker or airlinestarlinktracker.com.`
        : operator && digits
          ? `${flightNumber} is an operating-carrier code, not the marketing flight number this server looks up. Use the number on the ticket — e.g. ${operator.iata}${digits} if it's sold as ${operator.name}.`
          : `Airline not tracked. Tracked carriers: ${decision.tracked
              .map((a) => `${a.iata} (${a.name})`)
              .join(", ")}. Prefix the flight number with the carrier code, e.g. UA123.`;
    // The refusal stays word for word; what is known follows it.
    const known = decision.pinnedCfg
      ? retiredCodeNote(flightNumber)
      : untrackedAirlineInfo(flightNumber)?.summary;
    return notedAsked(toolError(known ? `${text}\n\n${known}` : text, "not_tracked"), {
      kind: "flight",
      flightNumber,
    });
  }
  return { cfg: decision.cfg, reader: carrierReader(decision, reader, getReader) };
}

/** The hub and Hawaiian's own server answer an old HA number as Hawaiian's;
 * the note saying which number is sold today follows the answer. Any other
 * single-airline server refuses such a number, and adds the note there itself. */
function withRetiredNumberNote(
  result: ToolResult,
  hostReader: ScopedReader,
  args: { flight_number?: unknown }
): ToolResult {
  if (result.isError || typeof args.flight_number !== "string") return result;
  const input = toolFlightInput(args.flight_number);
  const own = scopeCfg(hostReader.scope);
  // Digits alone are the airline's own number there, so an old HA one.
  const note = retiredCodeNote(own ? ensureAirlinePrefix(own, input) : input);
  const last = result.content.at(-1);
  if (!note || !last) return result;
  return {
    ...result,
    content: [...result.content.slice(0, -1), { ...last, text: `${last.text}\n\n${note}` }],
  };
}

// Verdict first, alternatives second: the firm NO is the answer to the
// question asked, and the table's first row restates it as "your flight".
// Both firm-no renderings share this and must tolerate an empty block (non-UA
// scopes get no planner table).
function withAlt(altBlock: string, message: string): string {
  return altBlock ? `${message}\n\n${altBlock}` : message;
}

/** What the person's own flight shows, and why: "0% (assigned N16709, Thales)",
 * "none so far" where that can still change, or "not confirmed" on a plane the
 * community sheet lists. Takes wifiLabel() words. */
function noLabel(
  ahead: AheadNote | null,
  tails: string[],
  wifiWords: string[],
  unconfirmed: boolean
): string {
  const uniq = (xs: string[]) => [...new Set(xs)].join("/");
  return `${unconfirmed ? "not confirmed" : ahead ? "none so far" : "0%"} (assigned ${uniq(tails)}, ${uniq(wifiWords.map((w) => (w === "no" ? "no WiFi" : w)))})`;
}

interface NamedLeg {
  tail_number: string;
  origin: string | null;
  destination: string | null;
  departure_time: number;
}

/**
 * A no that holds for only some of the number's legs: the lookup put another
 * leg on a tail we hold no status for. `hasStarlink` stays false in the APIs,
 * but an assistant repeats this text to a traveller who may be on that leg,
 * so it opens as the flight page does ("Not sure yet"), names each unchecked
 * leg and tail, and says no only for the legs whose aircraft we did check.
 */
function partNoText(
  subject: string,
  date: string,
  unchecked: NamedLeg[],
  checked: { leg: NamedLeg; plane: string; unconfirmed: boolean }[],
  /** The date's legs, where the lookup's own are not all of them (PartAnswer). */
  day: DayLeg[] | undefined,
  ahead: AheadNote | null,
  notes: string
): string {
  const label = legLabeller([...unchecked, ...checked.map((c) => c.leg)]);
  const named = (open: boolean) =>
    checked.filter((c) => c.unconfirmed === open).map((c) => `${label(c.leg)}: ${c.plane}`);
  const [nos, open] = [named(false), named(true)];
  const said = [
    ...(nos.length ? [`No Starlink on ${nos.join("; ")} — NOT Starlink.`] : []),
    ...(open.length
      ? [`Not confirmed on ${open.join("; ")}, so don't count on Starlink there.`]
      : []),
  ].join(" ");
  const unplaced = restOfDaySentences((day ?? []).filter((l) => !l.tail));
  return `${uncheckedLead(subject, date, tailsForLegs(unchecked, label))}, so this is not a no for the whole flight. ${said}${notes ? ` ${notes}` : ""}${unplaced ? ` ${unplaced}` : ""} ${ahead?.note ?? "Aircraft swaps can happen."}`;
}

/**
 * A no for some of the date's legs, where another leg's plane isn't known
 * yet. The firm no read as the whole flight's, and an assistant passed it to
 * a traveller on the leg we had only odds for. It names the leg it is for,
 * then says what the flight page says of the others (restOfDaySentences).
 */
function legNoText(
  normalized: string,
  date: string,
  { leg, rest }: PartAnswer,
  plane: string,
  degraded: string,
  ahead: AheadNote | null,
  notes: string,
  /** The leg's own plane is the one that isn't confirmed. */
  unconfirmed: boolean
): string {
  // Nothing is left to say of the others where each is cancelled: withLegNote's sentence does.
  const others = rest
    ? "say which leg each part is about. Only a traveller on another leg needs a further call: check_flight with that leg's origin and destination."
    : "say which leg it is about.";
  const lead = unconfirmed
    ? `Not confirmed on ${leg}, so don't count on Starlink: ${normalized} on ${date} flies that leg on ${plane}.`
    : `No Starlink on ${leg}: ${normalized} on ${date} flies that leg on ${plane} — NOT Starlink.`;
  return `⚠️ ${lead}${notes ? ` ${notes}` : ""}${rest ? ` ${rest}` : ""}\n\nThis is not a no for the whole flight: ${others} ${ahead?.note ?? "Aircraft swaps can happen."}${degraded}`;
}

/** "LAX → ORD" for each of `all`; one pair held twice (two departures that day) is told apart by its time. */
function legLabeller(all: NamedLeg[]): (l: NamedLeg) => string {
  const pair = (l: NamedLeg) => `${l.origin ?? "?"} → ${l.destination ?? "?"}`;
  return (l) =>
    all.filter((o) => pair(o) === pair(l)).length > 1
      ? `${pair(l)} departing ${new Date(l.departure_time * 1000).toISOString()}`
      : pair(l);
}

const tailsForLegs = (legs: NamedLeg[], label: (l: NamedLeg) => string) =>
  legs.map((l) => `tail ${l.tail_number} for ${label(l)}`).join("; ");

/**
 * check_flight text for a flight asked with no leg named, every leg of which
 * the live lookup put on a tail no check of ours has read. The estimate's
 * verdict holds none of those legs, so it read "~2% (no flight history)", or
 * the number's past share, and "No assignment published" for aircraft we know
 * by tail and know nothing about. It opens as the same legs do when asked by
 * name ("Not sure yet"), names each tail, and gives no percent and no table.
 * `hasStarlink` stays null in the APIs.
 */
function allUncheckedText(
  verdict: Answered,
  date: string,
  lookedUp: FallbackSegment[] | null
): string | null {
  if (verdict.kind !== "prediction" || verdict.fr24Error) return null;
  if (verdict.leg && verdict.leg.match !== "unscoped") return null;
  if (!lookedUp?.length || lookedUp.some((s) => s.hasStarlink !== null)) return null;
  const legs = [...lookedUp].sort((a, b) => a.departure_time - b.departure_time);
  // One leg reads word for word as it does when asked by name.
  const which = legs.length === 1 ? "that leg has" : "any of those legs has";
  return withLegNote(
    `${uncheckedLead(verdict.normalized, date, tailsForLegs(legs, legLabeller(legs)))}, so we can't say whether ${which} Starlink. Aircraft swaps can happen.`,
    verdict
  );
}

/** Why an estimate is lower than the flight's usual one, after its figure; "" where it isn't. */
const loweredNote = (cfg: AirlineConfig, { unassigned }: { unassigned?: Unassigned }): string =>
  unassigned ? ` ${unassignedNote(unassigned, cfg.shortName)}` : "";

// One wording for an aircraft the lookup named and no check of ours has read.
const UNCHECKED = "which we haven't checked";
const uncheckedLead = (subject: string, date: string, tailsForLegs: string) =>
  `⚠️ Not sure yet — ${subject} on ${date} is on ${tailsForLegs}, ${UNCHECKED}`;

/**
 * flight.lookup_result for a tool's answer. Every MCP lookup is recorded
 * through here, so the call's `answer` word on mcp.tool_call is the outcome
 * the lookup counter records; a tool notes a closer word after it where its
 * text says more than the outcome does.
 */
function recordFlightLookup(
  endpoint: "mcp",
  outcome: Parameters<typeof recordLookupResult>[1],
  confidence: Parameters<typeof recordLookupResult>[2],
  scope: string
): void {
  recordForCall(() => recordLookupResult(endpoint, outcome, confidence, scope));
  noteAnswer(mcpAnswerFromLookup(outcome, confidence));
}

/** prediction.probability for a flight a tool's answer shows. In a call
 * answered in parts, every shown part's points are sent, not one part's. */
function recordPrediction(pred: Parameters<typeof recordPredictionPoint>[0], scope: string): void {
  recordForPart(() => recordPredictionPoint(pred, scope));
}

function invalidDateError(read?: Extract<ToolDate, { kind: "invalid" }>): ToolResult {
  return toolError(
    read ? dateErrorText(read, unixNow()) : "Error: invalid date format. Use YYYY-MM-DD.",
    "invalid_argument"
  );
}

/** An answer opened by the line saying how its date was read. */
function withDateLine(result: ToolResult, line: string | undefined): ToolResult {
  const first = result.content[0];
  if (!line || result.isError || !first) return result;
  return {
    ...result,
    content: [{ ...first, text: `${line}\n\n${first.text}` }, ...result.content.slice(1)],
  };
}

const namedAirport = (raw: unknown): string | null =>
  typeof raw === "string" ? normalizeAirportCode(raw.trim()) : null;

/**
 * The airport whose calendar "today" means for a flight: the leg asked for,
 * else the first departure airport of the legs on record for the number (one
 * no leg of it arrives at), the most flown when that doesn't settle it.
 */
function flightDepartureAirport(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  origin: unknown
): string | null {
  const named = namedAirport(origin);
  if (named) return named;
  const pairs = reader.getFlightRoutePairs(
    buildFlightLookupVariants(cfg, ensureAirlinePrefix(cfg, flightNumber))
  );
  if (pairs.length === 0) return null;
  const arrivals = new Set(pairs.map((p) => p.arrival_airport));
  const firsts = pairs.filter((p) => !arrivals.has(p.departure_airport));
  const pool = firsts.length > 0 ? firsts : pairs;
  return pool.reduce((a, b) => (b.times > a.times ? b : a)).departure_airport;
}

/**
 * A date the tool can answer for, and the line saying how it was read when it
 * isn't the date as sent: today, tomorrow or yesterday is that day at
 * `airport` (called only for those words), in UTC when no airport is known.
 */
function datedAs(
  read: Exclude<ToolDate, { kind: "invalid" }>,
  airport: () => string | null,
  airportRole: string
): { date: string; line: string | null } {
  if (read.kind === "date") {
    return {
      date: read.date,
      line: read.date === read.sent ? null : dateReadNote(read.sent, read.date),
    };
  }
  const at = airport();
  const { date, zone } = relativeDate(read.days, at, unixNow());
  const word = read.sent.toLowerCase();
  const how = at && zone ? `${word} at ${at}, ${airportRole}` : `${word} in UTC`;
  return { date, line: dateReadNote(read.sent, date, how) };
}

/**
 * check_flight's reads on this host with no live lookup made. The hub makes
 * none anyway: the schedule, then what earlier lookups logged. An airline's
 * site reads the same, the last lookup's planes where it would look up live.
 */
const storedDayDeps = (hostReader: ScopedReader): ResolveDeps =>
  hostReader.scope === "ALL" ? { lookupTail: null, storedNo: true } : { loggedLookup: true };

async function toolCheckFlight(
  hostReader: ScopedReader,
  getReader: GetReader,
  args: {
    flight_number?: unknown;
    date?: unknown;
    origin?: unknown;
    destination?: unknown;
    aircraft_type?: unknown;
  },
  /** stored: no live lookup on any host (storedDayDeps). */
  opts: { undated?: boolean; stored?: boolean } = {}
): Promise<ToolResult> {
  const flightNumber =
    typeof args.flight_number === "string" ? toolFlightInput(args.flight_number) : "";
  const sentDate = typeof args.date === "string" ? args.date.trim() : "";

  if (!flightNumber || !sentDate) {
    return toolError("Error: flight_number and date are required.", "missing_argument");
  }
  const read = readToolDate(sentDate);
  if (read.kind === "invalid") return invalidDateError(read);

  // VA1-VA29: Qatar Airways flies them for Virgin Australia (qatar-operated.ts).
  const qatarOperated = hostReader.scope === "ALL" ? qatarOperatedVaNumber(flightNumber) : null;
  if (qatarOperated) {
    const { date, line } = datedAs(read, () => namedAirport(args.origin), "the leg's origin");
    const answer = qatarOperatedAnswer(
      qatarOperated,
      date,
      getReader("QR").getFleetRoster(),
      parseLegQuery(
        typeof args.origin === "string" ? args.origin : null,
        typeof args.destination === "string" ? args.destination : null
      )
    );
    const t = qatarOperatedTelemetry(answer);
    recordFlightLookup("mcp", t.outcome, t.confidence, "QR");
    noteDateLine(line);
    return textResult(qatarOperatedText(answer));
  }

  // "lookup": the hub's MCP flight tools answer hubFlightLookup carriers
  // (QR), matching /api/check-any-flight.
  const carrier = resolveFlightToolCarrier(hostReader, getReader, flightNumber, "lookup");
  if ("content" in carrier) return carrier;
  const { cfg, reader } = carrier;
  const { date, line: dateLine } = datedAs(
    read,
    () => flightDepartureAirport(cfg, reader, flightNumber, args.origin),
    "the flight's departure airport"
  );
  noteDateLine(dateLine);
  // The hub never does FR24 reverse lookups — same gate as hub REST
  // /api/check-flight and /api/check-any-flight (lookupTail: null, reading
  // back a logged no: storedNo), so the same flight+date can't get
  // contradictory verdicts by protocol.
  // The lookup's own legs, kept as the core fetches them: an estimate's
  // verdict carries none, and the text must not price a flight whose aircraft
  // it can name. Only a flight-history airline answers with an estimate.
  const lookedUp: { legs: FallbackSegment[] | null } = { legs: null };
  const baseDeps: ResolveDeps | undefined =
    hostReader.scope === "ALL"
      ? {
          ...storedDayDeps(hostReader),
          // Read only for an airline answered by its statement on one type.
          ...(cfg.statementRule?.by === "type"
            ? { aircraftType: aircraftTypeText(args.aircraft_type) }
            : {}),
        }
      : opts.stored
        ? storedDayDeps(hostReader)
        : cfg.flightHistoryModel
          ? {
              lookupTail: async (...asked) => {
                lookedUp.legs = await lookupFlightTailVerdict(...asked);
                return lookedUp.legs;
              },
            }
          : undefined;
  const verdict = await resolveFlightVerdict(
    cfg,
    reader,
    flightNumber,
    date,
    withLeg(
      baseDeps,
      parseLegQuery(
        typeof args.origin === "string" ? args.origin : null,
        typeof args.destination === "string" ? args.destination : null
      )
    )
  );

  if (verdict.kind === "invalid_date") return invalidDateError();
  if (verdict.kind === "invalid_flight_number") {
    return toolError(
      `${verdict.normalized} is not a valid flight number (expected ${cfg.iata} + 1-4 digits).`,
      "invalid_argument"
    );
  }

  const t = verdictTelemetry(verdict);
  recordFlightLookup("mcp", t.outcome, t.confidence, reader.scope);
  // An estimate prints the number's own history, or with none the fleet's
  // share, which its lookup records as no data.
  if (verdict.kind === "prediction" && t.outcome !== "error") {
    noteAnswer(t.outcome === "predicted" ? "estimate" : "fleet_guess");
  }
  recordLegScope("mcp", verdict, cfg.code, mcpClientTags());
  const resolveUnscoped = () => resolveFlightVerdict(cfg, reader, flightNumber, date, baseDeps);
  const uncheckedText =
    (await uncheckedLegText(cfg, reader, verdict, date, resolveUnscoped)) ??
    allUncheckedText(verdict, date, lookedUp.legs);
  if (uncheckedText) noteAnswer("unknown");
  const legText =
    uncheckedText ??
    (await unmatchedLegText(
      cfg,
      reader,
      verdict,
      date,
      resolveUnscoped,
      hostReader.scope !== "ALL",
      lookedUp.legs
    ));
  // An unmatched leg of a number with no history prints no figure.
  if (legText && verdict.kind === "prediction" && verdict.pred.n_observations === 0) {
    noteAnswer("unknown");
  }
  // The prediction branch it stands in for records its figure; these record it
  // only where the text prints one (an unmatched leg with flight history).
  if (
    legText &&
    !uncheckedText &&
    verdict.kind === "prediction" &&
    verdict.pred.n_observations > 0
  ) {
    recordPrediction(verdict.pred, reader.scope);
  }
  const result = legText
    ? textResult(legText)
    : await renderCheckFlightVerdict(cfg, reader, verdict, date, {
        undated: opts.undated,
        liveLookup: hostReader.scope !== "ALL",
        lookedUp: lookedUp.legs,
      });
  const readBack = "insteadOfLookup" in verdict ? verdict.insteadOfLookup : undefined;
  return withLivePageNoted(
    readBack
      ? withDateLine(
          result,
          `Our live check ${readBack.shed ? "is busy" : "didn't answer"} just now, so this is from our last one, which saw the aircraft at ${utcMinute(readBack.seenAt)}.`
        )
      : result,
    opts.undated ? null : flightLivePage(cfg, reader, verdict.normalized, date)
  );
}

const utcMinute = (sec: number) =>
  `${new Date(sec * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

type Answered = Exclude<
  FlightVerdict,
  { kind: "invalid_date" } | { kind: "invalid_flight_number" }
>;

interface HeldLeg {
  origin: string;
  destination: string;
  departure: number;
  aircraft: string;
}

const code = (raw: string | null | undefined) => normalizeAirportCode(raw) ?? raw ?? "?";
/** A stored type name inside a sentence: the sheet's cell, or the lookup's. */
const typeCell = (name: string | null | undefined) => toolCell(name || "") || "aircraft";
/** "an E175": the type by its short name, as "every Alaska E175" names it. */
const typeWithArticle = (name: string | null | undefined) => {
  const short = aircraftName(name);
  return `${article(short)} ${short}`;
};
const notStarlink = (wifi: string) =>
  `a ${wifi === "no" ? "no-WiFi" : `${wifi} WiFi`} aircraft, not Starlink`;

const uncheckedAircraft = (tail: string) => `tail ${tail}, ${UNCHECKED}`;
const pairKey = (l: { origin: string; destination: string | null }) =>
  `${l.origin}>${l.destination}`;

/** `held` plus the legs the lookup put on an unchecked tail, one line a pair, by departure. */
function withUncheckedLegs(held: HeldLeg[], live: OtherLeg[] | undefined): HeldLeg[] {
  const have = new Set(held.map(pairKey));
  const open = (live ?? []).flatMap((l) =>
    l.hasStarlink === null && l.tail_number && l.departure_time !== null && !have.has(pairKey(l))
      ? [
          {
            origin: l.origin,
            destination: l.destination ?? "?",
            departure: l.departure_time,
            aircraft: uncheckedAircraft(l.tail_number),
          },
        ]
      : []
  );
  return [...held, ...open].sort((x, y) => x.departure - y.departure);
}

/** The legs an assignment answer holds, each with what its aircraft carries; [] for an estimate. */
function heldLegs(cfg: AirlineConfig, reader: ScopedReader, v: Answered): HeldLeg[] {
  const unfinished = reader.getUnfinishedTypes();
  const listedPlane = (type: string | null | undefined, usual: string) => {
    const basis = yesBasis(cfg, [type], unfinished);
    return !basis
      ? usual
      : basis.by === "type"
        ? `${typeWithArticle(type)}, and ${basis.every[0]} has Starlink`
        : "an aircraft on our list of Starlink aircraft, not confirmed";
  };
  const open = new Set("unconfirmed" in v ? v.unconfirmed?.map((p) => p.tail) : []);
  const without = (tail: string, wifi: string) =>
    open.has(tail)
      ? "an aircraft listed with Starlink that our checks don't confirm"
      : notStarlink(wifi);
  const row = (r: FlightAssignmentRow, aircraft: string): HeldLeg => ({
    origin: code(r.departure_airport),
    destination: code(r.arrival_airport),
    departure: r.departure_time,
    aircraft,
  });
  const seg = (s: FallbackSegment): HeldLeg => ({
    origin: code(s.origin),
    destination: code(s.destination),
    departure: s.departure_time,
    aircraft:
      s.hasStarlink === null
        ? uncheckedAircraft(s.tail_number)
        : s.confidence === "verified"
          ? listedPlane(s.aircraft_model, "a verified Starlink aircraft")
          : s.confidence === "spreadsheet"
            ? listedPlane(s.aircraft_model, "a Starlink-listed aircraft, not yet verified")
            : s.confidence === "negative"
              ? without(s.tail_number, wifiLabel(s.verified_wifi))
              : "an aircraft we don't track as Starlink",
  });
  const legs =
    v.kind === "scheduled"
      ? [
          ...v.verified.map((r) =>
            row(r, listedPlane(r.aircraft_type, "a verified Starlink aircraft"))
          ),
          ...v.unverified.map((r) =>
            row(r, listedPlane(r.aircraft_type, "a Starlink-listed aircraft, not yet verified"))
          ),
        ]
      : v.kind === "scheduled_no"
        ? v.flights.map((r) => row(r, without(r.tail_number, negativeWifi(r))))
        : v.kind === "fr24"
          ? v.starlink.map(seg)
          : v.kind === "fr24_no"
            ? v.segments.map(seg)
            : [];
  return legs.sort((x, y) => x.departure - y.departure);
}

const heldList = (held: HeldLeg[], date: string) =>
  held
    .map(
      (h) =>
        `- ${h.origin} → ${h.destination}, departs ${airportLocalDate(h.origin, h.departure) ?? date} local time, on ${h.aircraft}`
    )
    .join("\n");

/**
 * check_flight text for a leg the live lookup put on a tail no check of ours
 * has read. The scoped fallback is the per-number estimate, which read "~2%
 * (no flight history)" for an aircraft we know by tail and know nothing
 * about: neither a low chance nor a yes. So it opens as the unscoped answer
 * does for such a leg ("Not sure yet"), names the tail, and gives no percent.
 * `hasStarlink` stays null in the APIs.
 */
async function uncheckedLegText(
  cfg: AirlineConfig,
  reader: ScopedReader,
  verdict: Answered,
  date: string,
  resolveUnscoped: () => Promise<FlightVerdict>
): Promise<string | null> {
  if (verdict.kind !== "prediction") return null;
  const leg = verdict.leg;
  const on = leg?.liveAnswered;
  if (!leg || !on || on.hasStarlink !== null || !on.tail_number) return null;
  const fn = verdict.normalized;
  const pair = `${on.origin} → ${on.destination ?? "?"}`;
  const lead = `${uncheckedLead(fn, date, `tail ${on.tail_number} for ${pair}`)}, so we can't say whether that leg has Starlink. Aircraft swaps can happen.`;
  const other = otherLegNote(fn, leg);

  const unscoped = await resolveUnscoped();
  const fromRows =
    unscoped.kind === "invalid_date" || unscoped.kind === "invalid_flight_number"
      ? []
      : heldLegs(cfg, reader, unscoped);
  const others = withUncheckedLegs(fromRows, leg.liveLegs).filter(
    (h) => pairKey(h) !== pairKey(on)
  );
  return [
    other ? `${lead} ${other}` : lead,
    ...(others.length > 0
      ? [
          `The other legs we hold for ${fn} on ${date}, which are not an answer for ${pair}:\n${heldList(others, date)}`,
        ]
      : []),
  ].join("\n\n");
}

/** The flight page's answer for a route its number hasn't been seen on for a
 * while, with the tool that answers for the route. */
const unseenRouteText = (fn: string, r: UnseenRoute, ifRight: number | null): string =>
  joinSentences(
    `${unseenRouteLead(fn, r, unixNow())}. ${unseenRouteRest(r, ifRight)}`,
    `For the flights we do see on ${r.origin} → ${r.destination}, use predict_route_starlink.`
  );

/**
 * check_flight text for a leg we hold no row for, on a number whose other legs
 * that date we do hold, from our schedule or from the live lookup alone (a
 * `no_data` match with legs seen). The scoped fallback is the per-number estimate, which
 * read "~2% (no flight history)" while the date's run sat on a verified
 * Starlink tail. That run's aircraft may not fly the traveller's leg either (a
 * leg past local midnight belongs to the run before), so it is shown as what
 * we hold, never as a yes for the leg; the estimate is given only from history.
 * Null when nothing is held for the date: the estimate and its note stand.
 */
async function unmatchedLegText(
  cfg: AirlineConfig,
  reader: ScopedReader,
  verdict: Answered,
  date: string,
  resolveUnscoped: () => Promise<FlightVerdict>,
  /** Also answer a leg asked by its destination alone. Off on the hub, whose answers stay as they were. */
  byDestination: boolean,
  /** The live lookup's legs for this ask; null when it was not read. */
  lookedUp: FallbackSegment[] | null
): Promise<string | null> {
  if (verdict.kind !== "prediction") return null;
  const leg = verdict.leg;
  if (!leg || (leg.match !== "unmatched" && leg.match !== "no_data")) return null;
  if (leg.answered !== null || !(leg.origin || (byDestination && leg.destination))) return null;
  // No row and no leg from the lookup: nothing to list. Resolving again could
  // read the lookup a second time, since an empty answer is kept only briefly.
  // The lookup's own legs, not leg.liveLegs: that list drops a leg whose airport
  // it can't place, which the unscoped answer still holds.
  if (leg.match === "no_data" && !lookedUp?.length) return null;
  const unscoped = await resolveUnscoped();
  if (unscoped.kind === "invalid_date" || unscoped.kind === "invalid_flight_number") return null;
  const held = withUncheckedLegs(heldLegs(cfg, reader, unscoped), leg.liveLegs);
  if (held.length === 0) return null;

  const fn = verdict.normalized;
  const asked = !leg.origin
    ? `leg to ${leg.destination}`
    : leg.destination
      ? `${leg.origin} → ${leg.destination} leg`
      : `leg from ${leg.origin}`;
  const localDate = (h: HeldLeg) => airportLocalDate(h.origin, h.departure) ?? date;
  const list = heldList(held, date);
  const later = held.find(
    (h) =>
      (!leg.origin || h.origin === leg.origin) &&
      (!leg.destination || h.destination === leg.destination) &&
      localDate(h) !== date
  );
  const pred = verdict.pred;
  // A figure one leg's own departures priced is that leg's, not the number's.
  const priced = leg.pricedLeg;
  const source = priced
    ? `the ${priced.origin} → ${priced.destination} leg's history`
    : `${fn}'s history`;
  const estimate = leg.unseenRoute
    ? unseenRouteText(fn, leg.unseenRoute, oddsIfRight(verdict.window.daysOut, pred.probability))
    : pred.n_observations > 0
      ? `For your ${asked} departing on ${date} we hold nothing to answer from; ${source} puts it at ${flightPct(pred.probability, pred.n_observations)} Starlink probability (${obsCount(pred)}).${loweredNote(cfg, verdict)}${verdict.partnerNote ? ` ${verdict.partnerNote}` : ""}${leg.offRoute ? ` ${offRouteNote(fn, leg)}` : ""}`
      : `For your ${asked} departing on ${date} we hold nothing to answer from and no flight history, so we can't say whether it has Starlink.`;
  return [
    `**${fn} on ${date}**: leg unmatched. We hold no ${asked} for ${fn} departing on ${date}.`,
    `What we do hold for ${fn} on ${date}, which may not be the aircraft on your leg:\n${list}`,
    ...(later
      ? [
          `That run's ${later.origin} → ${later.destination} departs ${localDate(later)} local time: check ${fn} with date ${localDate(later)} for that leg.`,
        ]
      : []),
    verdict.fr24Error ? `${estimate} ${fr24DegradedNote(verdict)}` : estimate,
  ].join("\n\n");
}

/**
 * check_flight text for a yes that covers some of the date's legs only. The
 * flight page heads it by naming the legs it covers and what we hold of each
 * other leg (partialHeadline), and never opens it with a yes: a traveller on
 * another leg would read it as theirs. The same legs (dayLegsBeside) and the
 * same clauses (otherLegsClauses) lead here. Null when the yes covers every
 * leg we hold, or the ask named a leg we placed.
 */
/**
 * Who the Wi-Fi is free for, in the held terms' own words (free-terms.ts): the
 * line the airline's page and get_airline_starlink_status carry. A plain
 * "free" dropped the membership United, Alaska and Hawaiian ask for. "" where
 * no held source says, rather than a price nobody stated.
 */
function freeTermsSentence(code: string): string {
  const slug = factsForCode(code)?.slug;
  const terms = slug ? freeTermsFor(slug) : null;
  if (!slug || !terms) return "";
  const where = freeLineLimit(slug);
  return `Starlink WiFi is free for ${terms.freeFor}.${where ? ` ${where}.` : ""}`;
}

/** What the sheet and our checks say of each plane that isn't confirmed (withUnconfirmed). */
const unconfirmedNotes = (verdict: { unconfirmed?: readonly UnconfirmedPlane[] }): string =>
  (verdict.unconfirmed ?? []).map((p) => p.note).join(" ");

function partialYesText(
  cfg: AirlineConfig,
  reader: ScopedReader,
  verdict: Extract<Answered, { kind: "scheduled" } | { kind: "fr24" }>,
  date: string,
  renderAssignment: (f: FlightAssignmentRow) => string,
  renderSeg: (s: FallbackSegment) => string
): string | null {
  if (verdict.leg && verdict.leg.match !== "unscoped") return null;
  const covered = yesLegs(verdict);
  const others = uncoveredInOrder(
    covered,
    dayLegsBeside(cfg, reader, verdict.normalized, date, covered, true)
  );
  if (others.length === 0) return null;
  const basis = verdict.restsOn;
  const verified = verdictConfidence(verdict) !== "likely";
  const { status: listed, siteLimit } = listedWording(cfg);
  const status =
    basis?.by === "type" ? `${basis.every.join(" and ")} has it` : verified ? "verified" : listed;
  const label = (f: (typeof covered)[number]) =>
    `${toIata(f.departure_airport)} → ${toIata(f.arrival_airport)}`;
  const tails = new Set(covered.map((f) => f.tail_number));
  const yes =
    tails.size === 1
      ? `${[...new Set(covered.map(label))].join(" and ")} (${[...tails][0]}, ${status})`
      : `${covered.map((f) => `${label(f)} on ${f.tail_number}`).join(", ")} (${status})`;
  const rows =
    verdict.kind === "scheduled"
      ? scheduledFlights(verdict).map(renderAssignment)
      : verdict.starlink.map(renderSeg);
  const firstRead = countNoteSentence(verdict, cfg);
  const unconfirmed = verified
    ? ""
    : siteLimit
      ? ` The Starlink listing is not confirmed: ${siteLimit}.`
      : ` Check ${cfg.verifySite} or the flight status 24h out to confirm.`;
  const notes = [...new Set(others.flatMap((l) => l.unconfirmed ?? []))].join(" ");
  const free = freeTermsSentence(cfg.code);
  const ahead = aheadOf(cfg, verdict, unixNow());
  const probably = saysProbably(cfg, verdictConfidence(verdict));
  const has = ahead?.unsure
    ? "has a Starlink plane planned"
    : `${probably ? "probably " : basis?.by === "list" ? "likely " : ""}has Starlink`;
  // The other leg's plane is on no list of ours, and no check of ours reads its Wi-Fi.
  const unread = basis ? "which isn't on our list of Starlink aircraft" : undefined;
  return `⚠️ Starlink on some legs only — ${legSubject(verdict)} on ${date} ${has} on ${yes}${otherLegsClauses(others, unixNow(), unread)}.\n\n${rows.join("\n")}\n\nThis is not a yes for the whole flight: say which leg has Starlink. To answer the leg the traveller flies, call check_flight again with its origin and destination.${firstRead ? ` ${firstRead}` : ""}${unconfirmed}${notes ? ` ${notes}` : ""}${ahead ? ` ${ahead.note}` : ""}${free ? ` ${free}` : ""}`;
}

const CHECK_BOOKING_LEG = "If the number or an airport may be wrong, check the booking.";

/** What a number with no history lacks. Said of the leg asked for: the number
 * may fly another. "Recent … to go by", since we may hold it for a day still
 * to come, or have dropped its old departures. */
function noDepartures(flightNumber: string, leg?: { origin: string; destination: string }): string {
  return `We have no recent departures of ${flightNumber}${leg ? ` ${leg.origin}→${leg.destination}` : ""} to go by`;
}

/** What the figure beside a number with no history is, and what to do. */
function neverSeenNote(
  cfg: AirlineConfig,
  flightNumber: string,
  leg?: { origin: string; destination: string }
): string {
  const fleet = inferSubfleet(cfg, flightNumber);
  const estimate =
    fleet === "unknown"
      ? "general estimate"
      : `general ${fleet === "express" ? "express (regional)" : "mainline"} estimate`;
  const next = leg
    ? CHECK_BOOKING_LEG
    : "If the number may be wrong, check the booking. If you know the airports, predict_route_starlink gives the odds of the flights we do see between them.";
  return `${noDepartures(flightNumber, leg)}, so this is our ${estimate}, not a figure for this flight. ${next}`;
}

/**
 * For a number with no history, asked with both airports: the regular nonstops
 * we do see there, as the route tool lists them, in place of the general
 * estimate. That one read 37% for "UA328" Denver-Honolulu, where every flight
 * we see is at 6-7%. Same kind of number only (mainline or express). Null when
 * we see none.
 */
function seenOnRoute(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  leg: { origin: string; destination: string }
): string | null {
  if (!cfg.flightHistoryModel) return null;
  const fleet = inferSubfleet(cfg, flightNumber);
  if (fleet === "unknown") return null;
  const seen = predictRoute(reader, leg.origin, leg.destination).flights.filter(
    (f) =>
      f.n_observations > 0 &&
      f.established !== false &&
      inferSubfleet(cfg, f.flight_number) === fleet
  );
  if (seen.length === 0) return null;
  const lines = seen.slice(0, ROUTE_ROWS).map((f) => routeFlightLine(cfg, reader, f));
  const more = seen.length - lines.length;
  if (more > 0) lines.push(`  …and ${more} more, none with higher odds`);
  return `${noDepartures(flightNumber, leg)}, so we have no figure for it. The ${fleet} nonstop${seen.length === 1 ? "" : "s"} we do see there, with ${seen.length === 1 ? "its" : "their"} Starlink probability:\n\n${lines.join("\n")}\n\n${CHECK_BOOKING_LEG}`;
}

/** check_flight text for a resolved verdict — exported so AF answers can be
 * rendered before AF is public on the hub. */
export async function renderCheckFlightVerdict(
  cfg: AirlineConfig,
  reader: ScopedReader,
  verdict: Exclude<FlightVerdict, { kind: "invalid_date" } | { kind: "invalid_flight_number" }>,
  date: string,
  /**
   * liveLookup: false when the FR24 tail lookup was skipped (the hub).
   * lookedUp: the legs that lookup gave this ask, so the table of other
   * flights reads its route from them and not from a second lookup.
   */
  opts: { undated?: boolean; liveLookup?: boolean; lookedUp?: FallbackSegment[] | null } = {}
): Promise<ToolResult> {
  if (
    verdict.kind === "qatar" ||
    verdict.kind === "qatar_no_data" ||
    verdict.kind === "qatar_history"
  ) {
    return renderQatarCheckFlight(verdict, date, opts.undated === true);
  }

  const { mid, start: startOfDay, end: endOfDay } = verdict.window;
  const now = unixNow();
  const normalized = verdict.normalized;

  const unfinished = reader.getUnfinishedTypes();

  const renderAssignment = (f: FlightAssignmentRow): string => {
    const dep = new Date(f.departure_time * 1000).toISOString();
    const arr = new Date(f.arrival_time * 1000).toISOString();
    const ac = typeCell(f.aircraft_type);
    return `- ${toolCell(normalizeAirlineFlightNumber(cfg, f.flight_number))} (${toolCell(f.departure_airport)}→${toolCell(f.arrival_airport)}) on ${ac} tail ${toolCell(f.tail_number)}, operated by ${toolCell(f.OperatedBy)}. Departs ${dep}, arrives ${arr}.`;
  };

  const renderSeg = (s: FallbackSegment): string => {
    const dep = new Date(s.departure_time * 1000).toISOString();
    const ac = typeCell(s.aircraft_model);
    const basis = s.hasStarlink ? yesBasis(cfg, [s.aircraft_model], unfinished) : null;
    const conf = basis
      ? basis.by === "type"
        ? `${basis.every[0]} has Starlink`
        : "on our list of Starlink aircraft (not confirmed)"
      : s.confidence === "verified"
        ? "verified Starlink"
        : s.confidence === "spreadsheet"
          ? "tracked as Starlink (unverified)"
          : s.confidence === "negative"
            ? `verified ${wifiLabel(s.verified_wifi)} WiFi`
            : s.confidence;
    return `- ${normalized} (${s.origin}→${s.destination}) on ${ac} tail ${s.tail_number} — ${conf}. Departs ${dep}.`;
  };

  // A plan, not a yes, where too many like it are swapped away (ahead-shares.ts).
  const yesLead = (ahead: AheadNote | null) =>
    ahead?.unsure ? "✈️ Planned, not certain: flight" : "✈️ Yes! Flight";
  const noLead = (ahead: AheadNote | null) =>
    ahead?.unsure ? "❌ No Starlink so far:" : "❌ No Starlink:";
  const UNCONFIRMED_LEAD = "⚠️ Not confirmed, so don't count on Starlink:";
  const FIRM_NO =
    "insteadOfLookup" in verdict && verdict.insteadOfLookup
      ? "Aircraft swaps can happen."
      : "Aircraft swaps can happen, but the assignment is currently firm.";
  const free = freeTermsSentence(cfg.code);
  // United's listed plane stays "Probably" at any distance, with its note.
  const likelyLead = (ahead: AheadNote | null) =>
    saysProbably(cfg, "likely") ? "Probably —" : ahead?.unsure ? yesLead(ahead) : "Likely yes —";
  switch (verdict.kind) {
    case "scheduled": {
      // Firm YES: united.com-verified tail. "Probably": the spreadsheet lists
      // the plane with Starlink and no check of ours has confirmed it.
      const partial = partialYesText(cfg, reader, verdict, date, renderAssignment, renderSeg);
      if (partial) return textResult(withLegNote(partial, verdict));
      const ahead = aheadOf(cfg, verdict, unixNow());
      if (verdict.restsOn?.by === "type") {
        const flights = scheduledFlights(verdict);
        return textResult(
          withLegNote(
            `✈️ Yes — ${legSubject(verdict)} on ${date} is assigned to ${typeWithArticle(flights[0].aircraft_type)}, and ${verdict.restsOn.every.join(" and ")} has Starlink:\n\n${[flights.map(renderAssignment).join("\n"), free].filter(Boolean).join("\n\n")}`,
            verdict
          )
        );
      }
      if (verdict.verified.length > 0 && !verdict.restsOn) {
        return textResult(
          withLegNote(
            `${yesLead(ahead)} ${legSubject(verdict)} on ${date} is scheduled on a verified Starlink aircraft:\n\n${[verdict.verified.map(renderAssignment).join("\n"), ahead?.note, free].filter(Boolean).join("\n\n")}`,
            verdict
          )
        );
      }
      const { siteLimit } = listedWording(cfg);
      const firstRead = countNoteSentence(verdict, cfg);
      const unverifiedAgainst = `not yet verified against ${cfg.verifySite}`;
      const confirmOnSite = `Check ${cfg.verifySite} or the flight status 24h out to confirm.`;
      const source = cfg.communitySource
        ? {
            where: `listed with Starlink in the ${cfg.communitySource.label} (community data, ${unverifiedAgainst})`,
            caveat: `Community data can lag an install or a swap. ${confirmOnSite}`,
          }
        : siteLimit
          ? // No spreadsheet and no check to wait for: the tail is on our list
            // from a report, and the airline's site can't settle it.
            {
              where: `on our list of Starlink aircraft (listed from a report, not confirmed: ${siteLimit})`,
              caveat: ahead?.unsure
                ? "The list can lag an install."
                : "The list can lag an install, and the aircraft can still be swapped before departure.",
            }
          : {
              where: `tracked as Starlink in the fleet spreadsheet (${unverifiedAgainst})`,
              caveat: confirmOnSite,
            };
      return textResult(
        withLegNote(
          `${likelyLead(ahead)} ${legSubject(verdict)} on ${date} is assigned to a tail ${source.where}:\n\n${(verdict.restsOn ? scheduledFlights(verdict) : verdict.unverified).map(renderAssignment).join("\n")}\n\n${firstRead ? `${firstRead} ` : ""}${source.caveat}${ahead ? `\n\n${ahead.note}` : ""}${verdict.restsOn && free ? `\n\n${free}` : ""}`,
          verdict
        )
      );
    }

    case "scheduled_no": {
      // Firm NO: we have an assignment but it's a non-Starlink plane. We also
      // already know the route from the assignment — no lookup needed.
      const a = verdictAssignment(verdict);
      const { partNo, unconfirmed } = verdictSummary(verdict);
      const wifi = wifiLabel(a.wifi);
      const ahead = unconfirmed ? null : aheadOf(cfg, verdict, unixNow());
      const notes = unconfirmedNotes(verdict);
      const altBlock = answersOtherLeg(verdict.leg)
        ? ""
        : buildAlternativesBlock(
            cfg,
            reader,
            [{ origin: a.origin, destination: a.destination }],
            mid,
            {
              flightNumber: normalized,
              probability: 0,
              label: noLabel(ahead, [a.tail], [wifi], unconfirmed !== null),
            }
          );
      return textResult(
        withAlt(
          altBlock,
          withLegNote(
            verdict.unchecked?.length
              ? partNoText(
                  legSubject(verdict),
                  date,
                  verdict.unchecked,
                  [
                    {
                      leg: {
                        tail_number: a.tail,
                        origin: a.origin,
                        destination: a.destination,
                        departure_time: a.departure,
                      },
                      plane: `tail ${a.tail} (${typeCell(a.aircraft)})${unconfirmed ? "" : `, verified as ${wifi} WiFi`}`,
                      unconfirmed: unconfirmed !== null,
                    },
                  ],
                  verdict.day,
                  ahead,
                  notes
                )
              : partNo
                ? legNoText(
                    normalized,
                    date,
                    partNo,
                    `tail ${a.tail} (${typeCell(a.aircraft)})${unconfirmed ? "" : `, verified as ${wifi} WiFi`}`,
                    verdict.fr24Error ? ` ${SWAP_DEGRADED_NOTE}` : "",
                    ahead,
                    notes,
                    unconfirmed !== null
                  )
                : `${
                    unconfirmed
                      ? `${UNCONFIRMED_LEAD} ${legSubject(verdict)} on ${date} is assigned to tail ${a.tail} (${typeCell(a.aircraft)}). ${notes}`
                      : `${noLead(ahead)} ${legSubject(verdict)} on ${date} is assigned to tail ${a.tail} (${typeCell(a.aircraft)}), verified as ${wifi} WiFi — NOT Starlink.`
                  } ${ahead?.note ?? FIRM_NO}${verdict.fr24Error ? ` ${SWAP_DEGRADED_NOTE}` : ""}`,
            verdict
          )
        )
      );
    }

    // No upcoming_flights row — the core already ran the same FR24 tail-lookup
    // fallback that /api/check-flight uses (disabled on the hub for both, see
    // toolCheckFlight), so MCP and the extension API converge per host.
    case "fr24": {
      const partial = partialYesText(cfg, reader, verdict, date, renderAssignment, renderSeg);
      if (partial) return textResult(withLegNote(partial, verdict));
      const { siteLimit } = listedWording(cfg);
      const firstRead = countNoteSentence(verdict, cfg);
      const ahead = aheadOf(cfg, verdict, unixNow());
      const via = verdict.storedAsOf ? "" : " (via live tail lookup)";
      const lead =
        verdict.restsOn?.by === "type"
          ? `✈️ Yes — ${legSubject(verdict)} on ${date} is assigned to ${typeWithArticle(verdict.starlink[0].aircraft_model)}, and ${verdict.restsOn.every.join(" and ")} has Starlink${via}:`
          : verdictConfidence(verdict) === "verified"
            ? `${yesLead(ahead)} ${legSubject(verdict)} on ${date} is assigned to a verified Starlink aircraft${via}:`
            : siteLimit
              ? `${likelyLead(ahead)} ${legSubject(verdict)} on ${date} is assigned to a Starlink-listed aircraft, not confirmed: ${siteLimit}${via}:`
              : `${likelyLead(ahead)} ${legSubject(verdict)} on ${date} is assigned to a Starlink-listed aircraft not yet verified against ${cfg.verifySite}${via}:`;
      return textResult(
        withLegNote(
          [
            `${lead}\n\n${verdict.starlink.map(renderSeg).join("\n")}`,
            ahead?.note,
            [firstRead, free].filter(Boolean).join(" "),
          ]
            .filter(Boolean)
            .join("\n\n"),
          verdict
        )
      );
    }

    case "fr24_no": {
      const no = verdict.segments.filter((s) => s.hasStarlink === false);
      const unchecked = verdict.segments.filter((s) => s.hasStarlink === null);
      const { partNo, unconfirmed } = verdictSummary(verdict);
      const isOpen = (s: FallbackSegment) =>
        verdict.unconfirmed?.some((p) => p.tail === s.tail_number) ?? false;
      const open = no.every(isOpen);
      const ahead = open ? null : aheadOf(cfg, verdict, unixNow());
      const notes = unconfirmedNotes(verdict);
      const altBlock = answersOtherLeg(verdict.leg)
        ? ""
        : buildAlternativesBlock(
            cfg,
            reader,
            no.map((s) => ({ origin: s.origin, destination: s.destination })),
            mid,
            {
              flightNumber: normalized,
              probability: 0,
              label: noLabel(
                ahead,
                no.map((s) => s.tail_number),
                no.map((s) => wifiLabel(s.verified_wifi)),
                open
              ),
            }
          );
      return textResult(
        withAlt(
          altBlock,
          withLegNote(
            unchecked.length > 0
              ? partNoText(
                  legSubject(verdict),
                  date,
                  unchecked,
                  no.map((s) => ({
                    leg: s,
                    plane: `tail ${s.tail_number} (${typeCell(s.aircraft_model)}${isOpen(s) ? "" : `, ${wifiLabel(s.verified_wifi)} WiFi`})`,
                    unconfirmed: isOpen(s),
                  })),
                  verdict.day,
                  ahead,
                  notes
                )
              : partNo
                ? legNoText(
                    normalized,
                    date,
                    partNo,
                    `tail ${no[0].tail_number} (${typeCell(no[0].aircraft_model)}${unconfirmed ? "" : `, ${wifiLabel(no[0].verified_wifi)} WiFi`})`,
                    "",
                    unconfirmed ? null : ahead,
                    notes,
                    unconfirmed !== null
                  )
                : `${
                    open
                      ? `${UNCONFIRMED_LEAD} ${legSubject(verdict)} on ${date} is assigned to ${no.map((s) => `tail ${s.tail_number} (${typeCell(s.aircraft_model)})`).join("; ")}. ${notes}`
                      : `${noLead(ahead)} ${legSubject(verdict)} on ${date} is assigned to ${no.map((s) => `tail ${s.tail_number} (${typeCell(s.aircraft_model)}, ${wifiLabel(s.verified_wifi)} WiFi)`).join("; ")} — NOT Starlink.${notes ? ` ${notes}` : ""}`
                  } ${ahead?.note ?? FIRM_NO}`,
            verdict
          )
        )
      );
    }

    case "no_model": {
      // "no assignment data" would be a lie during an FR24 outage — the same
      // couldn't-confirm caveat the prediction branch uses — and for a
      // community carrier's named tail, which is itself the assignment.
      const said = describeCarrierPrediction(cfg, verdict.answer, { date });
      // A yes for any plane the number can fly on comes first: that none is
      // assigned yet changes nothing of it.
      const summary = verdictSummary(verdict);
      if (everyPlaneHasIt(summary) || summary.unseen) {
        return textResult(
          withLegNote(
            joinSentences(
              `${normalized} on ${date}: ${said}`,
              verdict.fr24Error ? fr24DegradedNote(verdict) : "No aircraft is assigned yet"
            ),
            verdict
          )
        );
      }
      const lead = verdict.fr24Error
        ? `${fr24DegradedNote(verdict)} `
        : noModelConfidence(verdict.answer) !== "type" || namesScheduledAircraft(verdict.answer)
          ? ""
          : "no assignment data. ";
      return textResult(withLegNote(`${normalized} on ${date}: ${lead}${said}`, verdict));
    }

    case "prediction": {
      // No assignment data at all — probability fallback. If low, look up the
      // route from FR24 (cached) so we can give the agent a concrete next step.
      const pred = verdict.pred;

      const position = lookupWindowPosition(startOfDay, endOfDay, now);
      const isPast = position === "past";
      const rest = oddsRest(cfg, reader, pred, now);
      const neverSeen = pred.n_observations === 0 && !rest && !isPast && !legOffRoute(verdict);
      const gone = verdict.leg?.unseenRoute;
      if (gone) {
        return textResult(
          joinSentences(
            `**${normalized} on ${date}**: ${unseenRouteText(normalized, gone, oddsIfRight(verdict.window.daysOut, pred.probability))}`,
            verdict.fr24Error ? fr24DegradedNote(verdict) : "",
            cancelledLegsNote(verdict)
          )
        );
      }
      const { origin: from, destination: to } = verdict.leg ?? {};
      const askedLeg = from && to ? { origin: from, destination: to } : undefined;
      const onRoute = neverSeen && askedLeg ? seenOnRoute(cfg, reader, normalized, askedLeg) : null;
      if (!onRoute) recordPrediction(pred, reader.scope);
      // During an FR24 outage we genuinely don't know whether an assignment
      // exists — don't claim it isn't published yet.
      // A past date's assignment isn't "not yet published" — it's gone.
      // Near-term, only a surface that ran the live tail lookup may call a
      // missing assignment unusual; the hub skips that lookup by design.
      // Other legs of the number being assigned contradicts "not yet
      // published"; the leg note names them instead.
      const liveSite = siteForAirline(cfg.code, true)?.canonicalHost;
      const assignmentNote = verdict.fr24Error
        ? fr24DegradedNote(verdict)
        : legOffRoute(verdict)
          ? ""
          : isPast
            ? "This date is in the past; we don't retain historical assignments."
            : position === "future" || verdict.window.daysOut >= SOURCE_ASSIGNMENT_DAYS
              ? "Aircraft assignment not yet published — that happens ~2 days out. Check again 1-2 days before departure for a firm answer."
              : opts.liveLookup === false
                ? `No assignment on file — this multi-airline server only sees Starlink-tracked aircraft and doesn't run a live tail lookup.${liveSite ? ` For a live check, use ${liveSite}/mcp.` : ""}`
                : neverSeen
                  ? "No assignment published."
                  : "No assignment published — this is unusual for a near-term flight. The tail may not be in our Starlink-tracked set yet.";
      if (onRoute) {
        return textResult(
          `**${normalized} on ${date}**: ${onRoute}${assignmentNote ? ` ${assignmentNote}` : ""}`
        );
      }

      let altBlock = "";
      // A lookup that finds the number's route has seen it, and the table shows it.
      let routeFound = false;
      if (pred.probability < 0.2 && !isPast) {
        // Low only for want of a Starlink plane, after a lookup of its own: its
        // legs are known, and a route lookup would be a second outside read.
        const legsKnown = !!opts.lookedUp && (verdict.unassigned?.usual ?? 0) >= 0.2;
        const routes: RouteEntry[] = legsKnown
          ? routesThatDay(
              reader,
              normalized,
              askedLegs(reader, normalized, from, to, now, date),
              date,
              now
            )
          : await lookupFlightRoutes(cfg, reader, normalized, mid, {
              liveAssignments: opts.liveLookup !== false,
              lookedUp: lookupAnswerBehind(opts.lookedUp),
            });
        // A figure one leg priced is that leg's: on a through flight's other
        // legs the person's row would print it for a leg it doesn't describe.
        const priced = verdict.leg?.pricedLeg;
        const legRoutes = priced
          ? [
              routes.find(
                (r) => r.origin === priced.origin && r.destination === priced.destination
              ) ?? withMoveMinded(reader, normalized, priced, date, now),
            ]
          : routes;
        routeFound = legRoutes.length > 0;
        const alt = buildAlternativesBlock(cfg, reader, legRoutes, mid, {
          flightNumber: normalized,
          probability: pred.probability,
          tracked: pred.n_observations,
        });
        if (alt) altBlock = `\n\n${alt}`;
      }

      // Probability context FIRST, alternatives table LAST. Recency bias: the
      // agent's final impression is "here's the table to present", not "no data".
      const unseenNote = rest
        ? ` ${rest}`
        : neverSeen && !routeFound
          ? ` ${neverSeenNote(cfg, normalized, askedLeg)}`
          : "";
      const probLine = withLegNote(
        `**${normalized} on ${date}**: ${flightPct(pred.probability, pred.n_observations)} Starlink probability ${pred.n_observations > 0 ? `(${obsCount(pred)})` : "(no flight history)"}.${loweredNote(cfg, verdict)}${verdict.partnerNote ? ` ${verdict.partnerNote}` : ""}${unseenNote}${assignmentNote ? ` ${assignmentNote}` : ""}`,
        verdict
      );

      const planes =
        isPast || legOffRoute(verdict)
          ? ""
          : noteBlock(
              flightOddsNote(
                cfg,
                reader,
                normalized,
                verdict.leg?.pricedLeg ?? askedLeg,
                date,
                "tool"
              )
            );
      const told = isPast || legOffRoute(verdict);
      const moved = told ? null : movedNote(cfg, reader, verdict, date);
      const legs =
        told || (verdict.leg && verdict.leg.match !== "unscoped")
          ? ""
          : await legsParagraph(cfg, reader, verdict, date, now);
      return textResult(`${probLine}${legs}${moved ? `\n\n${moved}` : ""}${planes}${altBlock}`);
    }

    case "cancelled":
      return textResult(
        withLegNote(
          `⚠️ ${cancelledText(verdict, date)} ${verdict.legs.every((l) => l.confirmed) ? "No aircraft and no Starlink odds apply unless it is put back on." : "We hold no aircraft for it now."}`,
          verdict
        )
      );

    case "not_listed":
      return textResult(
        withLegNote(
          `⚠️ ${notListedText(verdict, date)} No Starlink odds are given for a flight that may not run.`,
          verdict
        )
      );

    default: {
      const exhaustive: never = verdict;
      return exhaustive;
    }
  }
}

// Hub-scope only: QR answers from equipment, not tails, so the ≤2-day rule
// above doesn't apply to it.
const HUB_LOOKUP_INSTRUCTION = [
  hubLookupAirlines().some((a) => a.code === "QR")
    ? "• Qatar Airways (QR…): use check_flight at any date — it answers from the published aircraft type (~6 days) or observed-type history beyond.\n"
    : "",
  // No schedule is held for these, so only the route places a flight.
  ...hubLookupAirlines()
    .filter((a) => a.statementRule)
    .map((a) =>
      a.statementRule?.by === "type"
        ? `• ${a.name} (${a.iata}…): use check_flight with aircraft_type, the type the traveller's booking shows — it answers for that type from ${a.name}'s own dated statement, and says so; without a stated type it can only ask for one. Never guess the type.\n`
        : a.statementRule?.by === "fleet"
          ? `• ${a.name} (${a.iata}…): use check_flight with the flight number and date — it repeats dated statements about ${a.name}'s fleet, names who said them, and says so; it reads no schedule, so it can't say which aircraft flies${a.statementRule.except ? `, and the answer turns on that: ${a.name} expected no in-flight internet on its ${a.statementRule.except.registration} at first` : ""}.\n`
          : `• ${a.name} (${a.iata}…): use check_flight with origin and destination — it answers by route from ${a.name}'s own dated statement, and says so; without both airports it can only ask for them.\n`
    ),
].join("");

/**
 * Qatar's own values (its aircraft code, which prints as given when we don't
 * know it, its airports and flight number) sit inside reasons the JSON answers
 * share, so they are cleaned here, where the tool prints them: each one that
 * toolCell would change is swapped for its cell. Ordinary values are their own
 * cell, and leave the text as it was.
 */
function qatarToolText(text: string, verdict: QatarVerdict): string {
  const legs = [
    ...(verdict.kind === "qatar" ? verdict.rows : []),
    ...(verdict.kind === "qatar_history" && verdict.scheduledRow ? [verdict.scheduledRow] : []),
  ];
  const values = new Set<string>();
  for (const l of legs) {
    for (const v of [l.equipment_code, l.departure_airport, l.arrival_airport, l.flight_number]) {
      if (v) values.add(v);
    }
  }
  if (verdict.kind === "qatar_history") {
    // The mix sentence prints a type without its maker, so an unknown code
    // that opens with one is printed shorter than it is stored.
    for (const m of verdict.mix) {
      if (m.equipment_code) values.add(m.equipment_code);
      const short = qatarShortTypeName(m.aircraft_type);
      if (short) values.add(short);
    }
  }
  let out = text;
  for (const v of [...values].sort((a, b) => b.length - a.length)) {
    const cell = toolCell(v);
    if (cell !== v) out = out.split(v).join(cell);
  }
  return out;
}

function renderQatarCheckFlight(
  verdict: QatarVerdict & { leg?: LegResolution },
  date: string,
  undated = false
): ToolResult {
  const text = textResult;
  const legLine = (r: QatarLeg) =>
    `- ${toolCell(r.flight_number)} (${toolCell(r.departure_airport ?? "?")}→${toolCell(r.arrival_airport ?? "?")}) on ${toolCell(qatarEquipmentName(r.equipment_code))}. Departs ${new Date(r.departure_time * 1000).toISOString()}.`;

  if (verdict.kind === "qatar_no_data") {
    return text(
      withLegNote(`${legSubject(verdict)} on ${date}: ${qatarNoDataReason(verdict)}`, verdict)
    );
  }

  const subjectBase = legSubject(verdict);
  if (verdict.kind === "qatar_history") {
    const subject = undated
      ? `${subjectBase} (recent pattern; no date given)`
      : `${subjectBase} on ${date}`;
    const reason = qatarToolText(qatarHistoryReason(verdict), verdict);
    if (verdict.mostlyRolling)
      return text(withLegNote(`**${subject}**: maybe — ${reason}`, verdict));
    if (verdict.probability === null) return text(withLegNote(`${subject}: ${reason}`, verdict));
    const pct = Math.floor(verdict.probability * 100);
    const basis = verdict.swapRisk
      ? `${verdict.grade} confidence, ${verdict.swapObserved} flown days first published on a fitted type`
      : `${verdict.grade} confidence, ${verdict.nDays} recent and scheduled operating days`;
    // Same bar as the extension badge: a low grade is never "likely".
    const likely = verdict.probability >= 0.8 && verdict.grade !== "low";
    const head =
      verdict.yesDays === 0
        ? `**${subject}**: unlikely (${basis}).`
        : `**${subject}**: ${likely ? "likely" : "uncertain"} — at least ${pct}% Starlink (${basis}).`;
    const sched = verdict.scheduledRow ? `\n\n${legLine(verdict.scheduledRow)}` : "";
    return text(withLegNote(`${head} ${reason}${sched}`, verdict));
  }

  const lines = verdict.rows.map(legLine);
  const headline =
    verdict.hasStarlink === true
      ? `✈️ Yes, by scheduled aircraft type — ${subjectBase} on ${date}.`
      : verdict.hasStarlink === false
        ? `❌ No Starlink: ${subjectBase} on ${date}.`
        : verdict.qclass === "cancelled"
          ? `${subjectBase} on ${date}: cancelled.`
          : verdict.qclass === "partly" && verdict.probability !== undefined
            ? `${verdict.probability >= 0.8 ? "Likely" : "Uncertain"} — about ${Math.floor(verdict.probability * 100)}% of the scheduled aircraft type is fitted — ${subjectBase} on ${date}.`
            : `Maybe — ${subjectBase} on ${date}.`;
  return text(
    withLegNote(
      `${headline} ${qatarToolText(verdict.reason, verdict)}${lines.length ? `\n\n${lines.join("\n")}` : ""}`,
      verdict
    )
  );
}

/**
 * Format confidence as a parenthetical qualifier — keeps it visually subordinate
 * to the probability number so they don't get mentally merged.
 * e.g. "92% (4 observed departures · medium confidence)" not "92% Likely — 4 obs, medium"
 */
function confidenceTag(nObs: number, confidence: string, planned = 0): string {
  const flown = nObs - planned;
  return `(${flown} observed departure${flown === 1 ? "" : "s"}${planned ? `, ${planned} assigned` : ""} · ${confidence} confidence)`;
}

/** "14 historical obs", or "1 historical obs, 2 assigned" for a route new to
 * its number, some of whose flights are still to leave. */
const obsCount = ({ n_observations: n, n_planned: planned = 0 }: Prediction): string =>
  `${n - planned} historical obs${planned ? `, ${planned} assigned` : ""}`;

type RouteEntry = {
  origin: string;
  destination: string;
  duration_hours?: number;
  /** From route history older than the L1 freshness window, or than a move of
   * the airline's numbers — may have changed. */
  stale?: boolean;
  /** FR24 lists a departure on it for the very date asked: so it stands. */
  listed?: boolean;
};

// Concurrent requests for the same key await the in-flight fetch instead of
// hammering FR24 (e.g. 15 agents at once). Keyspace is flightNumber × day, so
// it is swept once large.
const ROUTE_CACHE_TTL = 3600;
const routeCache = memoPromise<RouteEntry[]>({ ttlSec: ROUTE_CACHE_TTL, maxEntries: 500 });
// Empty results are kept briefly: each miss re-ran a ~1.7s FR24 call, while a
// full hour would hide a route that appears minutes later.
const ROUTE_NEGATIVE_CACHE_TTL = 600;
// FR24 schedules reach ~a week ahead; asking about later dates is a guaranteed miss.
const FR24_ROUTE_HORIZON_SEC = 8 * 86400;

// Records which fallback layer answered — surfaces a stale cache or a vendor
// outage that would otherwise just look like silently-degraded results.
function recordRouteLookup(
  scope: Scope,
  source: "memory" | "assignment" | "sqlite" | "fr24" | "upcoming" | "stale" | "miss"
): void {
  metrics.increment(COUNTERS.ROUTE_LOOKUP, { source, airline: normalizeScopeTag(scope) });
}

type LookupAnswer = Awaited<ReturnType<typeof cachedFlightAssignments>>;

/**
 * The queried date's legs, inside the same window lookupFlightTailVerdict
 * asks FR24 about. Best-effort: an outage or shed falls through to history.
 */
async function datedAssignmentRoutes(
  flightNumber: string,
  targetDateUnix: number,
  now: number,
  /** The lookup's answer for this number and date, when the ask already holds it. */
  lookedUp?: LookupAnswer
): Promise<RouteEntry[]> {
  const date = new Date(targetDateUnix * 1000).toISOString().slice(0, 10);
  const window = flightDateWindow(date);
  if (!window || !inLookupWindow(window.start, window.end, now)) return [];
  let legs: LookupAnswer;
  try {
    // An empty answer is kept only briefly, so asking here again could be a
    // second outside read within one ask.
    legs = lookedUp ?? (await cachedFlightAssignments(flightNumber, window.mid, now));
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const out: RouteEntry[] = [];
  for (const a of legs) {
    if (a.cancelled) continue;
    if (!matchesLocalDate(date, a.origin, a.departure_time, window.start, window.end)) continue;
    const key = `${a.origin}-${a.destination}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const dur = a.arrival_time - a.departure_time;
    out.push({
      origin: a.origin,
      destination: a.destination,
      duration_hours: dur > 0 ? dur / 3600 : undefined,
    });
  }
  return out;
}

/** The route, `stale` where we know the number on it only from before the
 * airline's move of many numbers. */
function withMoveMinded(
  reader: ScopedReader,
  flightNumber: string,
  route: RouteEntry,
  date: string | null,
  now: number
): RouteEntry {
  const pair = `${route.origin}-${route.destination}`;
  return onlyKnownBeforeMove(reader, flightNumber, pair, date, now)
    ? { ...route, stale: true }
    : route;
}

/** The routes found for a number, as far as it flies them on `date` (null:
 * today; pairsOnDate). Those listed for that date stand as they are. */
function routesThatDay(
  reader: ScopedReader,
  flightNumber: string,
  found: readonly RouteEntry[],
  date: string | null,
  now: number
): RouteEntry[] {
  const byPair = new Map(found.map((r) => [`${r.origin}-${r.destination}`, r]));
  const flown = pairsOnDate(reader, flightNumber, [...byPair.keys()], date, now);
  const pairs = found.some((r) => r.listed)
    ? [...byPair].filter(([pair, r]) => r.listed || flown.includes(pair)).map(([pair]) => pair)
    : flown;
  return pairs.map((pair) => {
    const [origin, destination] = pair.split("-");
    const route = byPair.get(pair) ?? { origin, destination };
    return route.listed ? route : withMoveMinded(reader, flightNumber, route, date, now);
  });
}

async function lookupFlightRoutes(
  cfg: AirlineConfig,
  reader: ScopedReader,
  uaFlightNumber: string,
  targetDateUnix?: number,
  /**
   * liveAssignments: false on the hub, which never runs the FR24 tail lookup.
   * lookedUp: that lookup's answer for this number and date, when the ask holds it.
   */
  opts: { liveAssignments: boolean; lookedUp?: LookupAnswer } = { liveAssignments: true }
): Promise<RouteEntry[]> {
  const cacheKey = `${uaFlightNumber}:${targetDateUnix ? Math.floor(targetDateUnix / 86400) : "any"}:${opts.liveAssignments ? "live" : "db"}`;
  const now = unixNow();
  const date =
    targetDateUnix === undefined
      ? null
      : new Date(targetDateUnix * 1000).toISOString().slice(0, 10);
  // Read against the airline's moves on each ask: what we know of one changes
  // within the hour an answer is kept.
  const onDate = (routes: RouteEntry[]) =>
    routes.length === 0 ? routes : routesThatDay(reader, uaFlightNumber, routes, date, now);
  const cached = routeCache.get(cacheKey, now);
  if (cached) {
    recordRouteLookup(reader.scope, "memory");
    return onDate(await cached);
  }
  const variants = buildAirlineFlightNumberVariants(cfg, uaFlightNumber);
  // Set when a guard kept L2 from asking FR24: whatever answers instead is
  // kept only briefly, so the next ask may get the live route.
  let shed = false;

  const lookup = (async (): Promise<RouteEntry[]> => {
    // L0: the date's own legs from the tail-lookup cache check_flight's
    // verdict already filled (so usually no extra FR24 call). L1 is keyed by
    // flight number alone, and an express number flies a different route
    // most days — UA5212 read IDA→ORD from history while flying SFO→PSP.
    if (opts.liveAssignments && targetDateUnix !== undefined) {
      const dated = await datedAssignmentRoutes(uaFlightNumber, targetDateUnix, now, opts.lookedUp);
      if (dated.length > 0) {
        recordRouteLookup(reader.scope, "assignment");
        return dated.map((r) => ({ ...r, listed: true }));
      }
    }

    // L1: persistent SQLite cache (builds up over time, survives restarts).
    const sqliteCached = reader.getCachedFlightRoutes(uaFlightNumber, now - 7 * 86400);
    if (sqliteCached.length > 0) {
      recordRouteLookup(reader.scope, "sqlite");
      return sqliteCached.map((r) => ({
        origin: r.origin,
        destination: r.destination,
        duration_hours: r.duration_sec && r.duration_sec > 0 ? r.duration_sec / 3600 : undefined,
      }));
    }

    // L2: live FR24 lookup (best data, ~1wk forward), behind the tail lookup's
    // guards. Persist result. A guard's no answers from stored routes below.
    const withinFr24Horizon =
      targetDateUnix === undefined || targetDateUnix <= now + FR24_ROUTE_HORIZON_SEC;
    if (withinFr24Horizon) {
      try {
        // A fresh clock: L0 may have spent up to a lookup's deadline waiting.
        const found = await guardedFlightRoutes(uaFlightNumber, targetDateUnix, unixNow());
        if (found === null) shed = true;
        else if (found.length > 0) {
          for (const r of found) {
            reader.cacheFlightRoute(
              uaFlightNumber,
              r.origin,
              r.destination,
              r.duration_sec || null
            );
          }
          recordRouteLookup(reader.scope, "fr24");
          // It answers with the days around the date too.
          return found.map((r) => ({
            origin: r.origin,
            destination: r.destination,
            duration_hours: r.duration_sec > 0 ? r.duration_sec / 3600 : undefined,
            listed:
              departureLocalDate(r.origin, r.departure_time) ===
              (date ?? departureLocalDate(r.origin, now)),
          }));
        }
      } catch {
        // fall through to L3
      }
    }

    // L3: our own upcoming_flights (sparse, ~2-day Starlink-plane snapshot)
    const rows = reader.getRoutesForFlightVariants(variants);
    if (rows.length > 0) {
      recordRouteLookup(reader.scope, "upcoming");
      return rows.map((r) => ({
        origin: r.departure_airport,
        destination: r.arrival_airport,
        duration_hours: r.dur_sec > 0 ? r.dur_sec / 3600 : undefined,
      }));
    }

    // L4: the flight's most recent known route, however old. L1's 7-day
    // freshness filter dropped history we had (UA1 SFO→SIN a month back), so a
    // date past FR24's horizon answered "route lookup failed". Not written
    // back: it is history, not a fresh observation.
    const last = reader.getFlightRoutePairs(variants)[0];
    recordRouteLookup(reader.scope, last ? "stale" : "miss");
    return last
      ? [
          {
            origin: last.departure_airport,
            destination: last.arrival_airport,
            duration_hours: last.dur_sec && last.dur_sec > 0 ? last.dur_sec / 3600 : undefined,
            stale: true,
          },
        ]
      : [];
  })();
  // Every layer holds the aircraft or route lookup's airports, some stored
  // before that text was checked where it enters; the table prints them.
  const promise = lookup.then((routes) =>
    routes.filter((r) => isAirportCode(r.origin) && isAirportCode(r.destination))
  );

  // An empty or shed result stays for the short negative TTL; an error is
  // evicted so the next request retries.
  routeCache.set(cacheKey, promise, now, (s) =>
    !s.ok ? 0 : s.value.length === 0 || shed ? ROUTE_NEGATIVE_CACHE_TTL : ROUTE_CACHE_TTL
  );
  return onDate(await promise);
}

/**
 * Compact inline alternatives renderer. When check_flight/predict_flight_starlink
 * returns low probability, EMBED the actual alternative flights directly instead
 * of telling the agent to call another tool (which they don't reliably follow).
 * Calls planRoute() for each route segment and returns top-2 per segment.
 * One tool call → complete answer.
 */
function buildAlternativesBlock(
  cfg: AirlineConfig,
  reader: ScopedReader,
  routes: RouteEntry[],
  targetDateUnix?: number,
  /**
   * The person's own flight: its row states the flight's own odds (a route
   * baseline would contradict the headline — UA123 ~0% vs "nonstop ~20%"),
   * and it is never offered back as an alternative. `label` marks a NO (noLabel).
   */
  ownFlight?: { flightNumber: string; probability: number; label?: string; tracked?: number }
): string {
  // The itinerary planner runs on the flight-history model; embedding its
  // table on a model-less carrier's scope would be foreign priors in
  // disguise. Callers tolerate "".
  if (!cfg.flightHistoryModel) return "";
  if (routes.length === 0) {
    return "**Starlink alternatives**: route lookup failed. Ask the person for origin/destination, then call plan_starlink_itinerary.";
  }

  const fmtH = (h: number) => (h >= 1 ? `${h.toFixed(1)}h` : `${Math.round(h * 60)}m`);

  type Row = {
    segment: string;
    flights: string;
    via: string;
    stops: number;
    starlinkPct: string;
    starlinkH: string;
    totalH: string;
  };
  const rows: Row[] = [];

  const notes: string[] = [];

  for (const r of routes.slice(0, 3)) {
    const segment = `${r.origin}→${r.destination}`;
    if (r.stale) {
      notes.push(`${segment} is based on last seen route — confirm the flight still flies it.`);
    }
    // One spare so dropping the person's own firm-NO flight still leaves two.
    const plan = planRoute(reader, r.origin, r.destination, {
      maxStops: 2,
      maxItineraries: 3,
      targetDateUnix,
      storedNo: plannerStoredNo(cfg, reader),
    });
    const its = plan.itineraries
      .filter(
        (it) => !ownFlight || !it.legs.some((l) => l.flight_number === ownFlight.flightNumber)
      )
      .slice(0, 2);

    // Mainline-heavy nonstops sit below the graph threshold, so the person's
    // ORIGINAL flight is usually absent from the planner. Show it anyway: the
    // tradeoff ("nonstop ~16% of 5.7h → connection 87% of 6.6h") is the answer.
    // Its duration comes from the shared baseline so it never reads "~0 / —".
    const base = plan.baseline;
    // A great-circle baseline is a distance estimate on a pair United has never
    // been seen flying nonstop: no row may stand for it (BZN-LHR read
    // "nonstop · direct — baseline · ~36%", the mainline fleet share).
    const noNonstop = base?.duration_source === "great_circle";
    const observed = r.duration_hours ?? null;
    const durH = base && !noNonstop ? base.duration_hours : observed;
    const hours = durH ?? base?.duration_hours ?? null;
    const approx = durH === null ? "~" : "";
    const totalH = hours !== null ? `${approx}${fmtH(hours)}` : "?";
    if (ownFlight?.label) {
      rows.push({
        segment,
        flights: ownFlight.flightNumber,
        via: "direct — your flight",
        stops: 0,
        starlinkPct: ownFlight.label,
        starlinkH: "0",
        totalH,
      });
    } else if (ownFlight) {
      const p = ownFlight.probability;
      rows.push({
        segment,
        flights: ownFlight.flightNumber,
        via: "direct — your flight",
        stops: 0,
        // The headline's rule, so the person's row repeats the headline.
        starlinkPct: flightPct(p, ownFlight.tracked ?? 1),
        starlinkH: hours !== null ? approxShare(p, hours, fmtH) : "?",
        totalH,
      });
    } else if (base?.starlink_unseen) {
      notes.push(`${segment}: ${noStarlinkPlaneSeen(cfg.shortName)}`);
    } else if (noNonstop) {
      notes.push(
        `${segment}: no ${cfg.shortName} nonstop has been observed, so every option connects.`
      );
    } else if (base?.departed) {
      notes.push(`${segment}: today's nonstops on record were due to leave already.`);
    } else if (!its.some((it) => it.via.length === 0)) {
      const directProb = base?.probability ?? 0;
      rows.push({
        segment,
        flights: base?.flight_number ? ensureAirlinePrefix(cfg, base.flight_number) : "nonstop",
        via: "direct — baseline",
        stops: 0,
        starlinkPct: flightPct(directProb, base?.n_observations ?? 0),
        starlinkH: hours !== null ? approxShare(directProb, hours, fmtH) : "?",
        totalH,
      });
    }
    // The planner dropped its connections because this nonstop beats them on
    // time and Starlink share: beside the person's own flight it is the
    // alternative, and without it the table offered nothing better.
    const better = plan.empty?.kind === "nonstop_better" ? plan.empty : null;
    const betterFlight = better ? ensureAirlinePrefix(cfg, better.flight_number) : null;
    if (
      better &&
      base &&
      betterFlight &&
      ownFlight &&
      betterFlight !== ensureAirlinePrefix(cfg, ownFlight.flightNumber)
    ) {
      rows.push({
        segment,
        flights: betterFlight,
        via: "direct — better nonstop",
        stops: 0,
        starlinkPct: flightPct(base.probability, base.n_observations),
        starlinkH: approxShare(base.probability, better.nonstop_hours, fmtH),
        totalH: fmtH(better.nonstop_hours),
      });
    }

    // An unplaced end means the planner looked at nonstops alone, so an empty
    // result is no finding about connections and must not read as one.
    const unplaced = unplacedTripEnds(r.origin, r.destination);
    if (unplaced.length > 0) notes.push(`${segment}: ${unplacedTripNote(unplaced)}.`);

    if (its.length === 0) {
      if (better && betterFlight) {
        notes.push(`${segment}: ${emptyPlanMessage(better, r.destination)}`);
      } else if (unplaced.length === 0) {
        notes.push(
          hours !== null && !noNonstop && ENFORCE_ITINERARY_TIME_BUDGET
            ? `${segment}: no Starlink routing within +${fmtH(itineraryHourBudget(hours) - hours)} of the nonstop.`
            : `${segment}: no Starlink routing found.`
        );
      }
      continue;
    }

    for (const it of its) {
      const legs = it.legs
        .map((l) => (l.flight_number === "(any)" ? "(no known flight)" : l.flight_number))
        .join(" + ");
      const via = it.via.length === 0 ? "direct" : it.via.join("→");
      for (const l of it.legs) {
        if (l.odds_note) notes.push(`${l.flight_number} (${l.route}) on ${l.date}: ${l.odds_note}`);
        else if (l.seen_on_date === false)
          notes.push(
            `${l.flight_number} (${l.route}): no Starlink aircraft is assigned to it on ${l.date} so far. It may fly on another aircraft or not at all.`
          );
      }

      if (it.expected_starlink_hours !== null && it.total_flight_hours !== null) {
        rows.push({
          segment,
          flights: legs,
          via,
          stops: it.via.length,
          starlinkPct: unseenNonstop(it) ?? probLabel(it.coverage_ratio ?? 0),
          starlinkH: fmtH(it.expected_starlink_hours),
          totalH: fmtH(it.total_flight_hours),
        });
      } else if (it.coverage === "partial") {
        const known = it.legs.reduce(
          (s, l) => (l.duration_hours !== null ? s + l.probability * l.duration_hours : s),
          0
        );
        rows.push({
          segment,
          flights: legs || "(positioning)",
          via,
          stops: it.via.length,
          starlinkPct: "partial",
          starlinkH: `~${fmtH(known)}`,
          totalH: "?",
        });
      }
    }
  }

  const tableRows = rows
    .map(
      (r) =>
        `| ${r.segment} | ${r.flights} | ${r.via} | ${r.stops} | ${r.starlinkPct} | ${r.starlinkH} | ${r.totalH} |`
    )
    .join("\n");

  const segmentNote =
    routes.length > 1
      ? " Both route segments are in the table — don't ask which one; the person knows."
      : "";

  // Structure: XML-style presentation block so the directive is unmissable,
  // then the table, then a minimal footer. No prose around the table that the
  // agent could grab-and-summarize instead of the table itself.
  // Blank line first: GFM would otherwise absorb a trailing text line as a row.
  const notesBlock = notes.length > 0 ? `\n\n${notes.join("\n")}` : "";

  return `<present_verbatim>
| Segment | Flights | Via | Stops | Starlink % | Starlink hrs | Total hrs |
|---|---|---|---|---|---|---|
${tableRows}${notesBlock}
</present_verbatim>

Render the table above in your response EXACTLY — do not summarize it into prose, do not drop columns.${segmentNote} This is the complete answer: no more tool calls, no "download offline" / "use legacy WiFi" / "mobile hotspot" tips (non-responsive — they asked for better FLIGHTS). Connections are built from route history, not same-day schedules — verify they connect on ${cfg.verifySite} before rebooking. Starlink % = coverage ratio (Starlink hrs / total hrs); Total hrs is flying time, excluding layovers.`;
}

/** Format carrierPrediction for MCP — model-less carriers' predict answer. */
function formatCarrierPrediction(
  cfg: AirlineConfig,
  reader: ScopedReader,
  normalized: string,
  date: string | null
): ToolResult {
  // No lookup is asked here: the mark the last one left speaks for an
  // aircraft it could not read, on the given date or on any still ahead.
  const answer = carrierPrediction(cfg, reader, normalized, {
    unreadAircraft: storedUnreadAircraft(cfg, reader, normalized, date),
  });
  const t = carrierPredictionTelemetry(answer);
  recordFlightLookup("mcp", t.outcome, t.confidence, reader.scope);
  const text =
    answer.kind === "penetration"
      ? `**${normalized}**: ${joinSentences(describeCarrierPrediction(cfg, answer), answer.pen.pct >= 1 && !answer.aircraft ? "Use check_flight with a date to see the scheduled aircraft" : "For a firm answer, use check_flight with a date to see the scheduled aircraft")}`
      : answer.kind === "statement" && answer.answer.partner
        ? `**${normalized}**: ${answer.answer.sentence}`
        : answer.kind === "statement"
          ? // This tool takes no airports, and only a route places the flight.
            cfg.statementRule?.by === "type"
            ? `${cfg.name} is answered by aircraft type, from its own dated statement: call check_flight with this flight number, its date, and aircraft_type, the type the traveller's booking shows.`
            : cfg.statementRule?.by === "fleet"
              ? `${cfg.name} is answered from dated statements about its fleet: call check_flight with this flight number and its date.`
              : `${cfg.name} is answered by route, from its own dated statement: call check_flight with this flight number, its date, and the origin and destination airports.`
          : isPartnerAnswer(answer)
            ? `**${normalized}**: ${answer.reason}`
            : joinSentences(
                describeCarrierPrediction(cfg, answer),
                "Use check_flight with a date to see the scheduled aircraft"
              );
  return textResult(text);
}

/**
 * The odds a route answer leads with: the range over the kinds seen, or the
 * one kind's share where one alone was (`reason` then says what is known of
 * the other). Never `probability` on a mixed pair, a midpoint no flight has.
 */
export function routeOdds({ oneKindSeen, lo, hi, probability }: RouteCompareResult): string {
  if (lo === undefined || hi === undefined) return approxFleetPct(probability);
  return oneKindSeen || lo === hi ? approxFleetPct(hi) : `${shareLabel(lo)}–${shareLabel(hi)}`;
}

/** Format carrierRouteAnswer for MCP — model-less carriers' route answer. */
function formatCarrierRoute(
  cfg: AirlineConfig,
  reader: ScopedReader,
  origin: string | null,
  destination: string | null
): ToolResult {
  const r = origin && destination ? carrierRouteAnswer(cfg, reader, origin, destination) : null;
  const t = carrierPredictionTelemetry(r);
  recordFlightLookup("mcp", t.outcome, t.confidence, reader.scope);
  if (!r) {
    return textResult(
      joinSentences(
        `Route-level prediction isn't available for ${cfg.name} — Starlink status is determined by aircraft type, not route history`,
        cfg.rollout.phaseNote,
        "Use check_flight with a flight number and date to see the scheduled aircraft"
      )
    );
  }

  const route = `${origin}→${destination}`;
  const footer = "For a specific flight, use check_flight with the flight number and date.";
  let text: string;
  if (r.kind === "observed_mixed" && !r.oneKindSeen) {
    const breakdown = r.breakdown
      .map((b) => `- ${b.label}${b.hint ? ` (${b.hint})` : ""}: ${approxFleetPct(b.pct)}`)
      .join("\n");
    text = `**${route} (${cfg.name})**: ${routeOdds(r)} Starlink — ${r.reason.toLowerCase()}:\n${breakdown}\n${footer}`;
  } else {
    text = `**${route} (${cfg.name})**: ${joinSentences(`${routeOdds(r)} Starlink — ${r.reason}`, footer)}`;
  }
  return textResult(text);
}

// Hub lookup-only carriers (QR): answered per flight, absent from the comparison's
// public panel, so the route tools would otherwise report "no route data".
const HUB_LOOKUP_ONLY = hubLookupAirlines().filter((a) => !a.publicInHub);

/** QR's nonstop from its published schedule — equipment type decides Starlink. */
function hubLookupRouteLines(getReader: GetReader, origin: string, destination: string): string[] {
  if (!HUB_LOOKUP_ONLY.some((a) => a.code === "QR")) return [];
  const now = unixNow();
  const reader = getReader("QR");
  const rows = reader
    .getQatarScheduleByRoute(
      origin,
      destination,
      now,
      now + (QATAR_PUBLISHED_DAYS_FORWARD + 1) * 86400
    )
    .filter((r) => (r.flight_status ?? "").toUpperCase() !== "CANCELLED");
  if (rows.length === 0) return [];
  const classes = rows.map((r) => qatarEquipmentClass(r.equipment_code));
  const yes = classes.filter((c) => c === "yes").length;
  const rolling = classes.filter((c) => c === "rolling").length;
  const rollingWords = qatarRollingRouteWords(rolling);
  const a321Words = qatarA321RouteWords(rows.map((r) => r.equipment_code));
  const numberWords = qatarRouteNumberWords(
    rows,
    qatarFittedShares(reader.getFleetRoster()),
    qatarOftenSwapped(reader, rows, now)
  );
  const airspace = classes.some((c) => c !== "no")
    ? noStarlinkAirspaceSentence([origin, destination])
    : "";
  return [
    `- **Qatar Airways**: ${yes} of ${rows.length} scheduled departures in the next ~${QATAR_PUBLISHED_DAYS_FORWARD} days on Starlink-fitted aircraft types${rollingWords.count}${a321Words.count}.${numberWords}${rollingWords.sentence}${a321Words.sentence}${airspace ? ` ${airspace}` : ""} Starlink follows the aircraft type, so use check_flight with the QR flight number and date for a per-flight answer.`,
  ];
}

/** One airline's line in the route comparison: what to expect of its own
 * flights first, then the kinds of plane behind it. */
function comparedLine(r: RouteCompareResult): string {
  const lead = `- **${r.name}**: `;
  if (r.starlinkUnseen) return `${lead}${r.reason}`;
  if (r.kind === "no_data") return `${lead}no route data yet`;
  if (!r.flightsSummary) {
    return `${lead}${routeOdds(r)} Starlink${r.reason ? ` — ${r.reason}` : ""}`;
  }
  if (r.oneKindSeen) return lead + joinSentences(r.flightsSummary, r.reason);
  return lead + joinSentences(r.flightsSummary, `${KINDS_LEAD}: ${kindShares(r.breakdown)}`);
}

/**
 * Hub route answer: each airline's nonstops on the pair, best first
 * (same engine as the hub's /api/compare-route). The itinerary planner and
 * predictRoute run the UA-trained model — on the ALL-scope reader they would
 * score other airlines' flights with United's priors.
 */
function formatHubRouteComparison(
  getReader: GetReader,
  origin: string | null,
  destination: string | null
): ToolResult {
  if (!origin || !destination) {
    return toolError(
      "On the multi-airline server, route predictions compare carriers on a specific O-D pair — both origin and destination are required. For one-sided searches, use an airline-specific scope (e.g. ?scope=UA on the connector URL).",
      "missing_argument"
    );
  }
  const results = compareRouteByFlights((code) => getReader(code as Scope), origin, destination);
  const lookupLines = hubLookupRouteLines(getReader, origin, destination);
  const answered = results.some((r) => r.kind !== "no_data") || lookupLines.length > 0;
  recordFlightLookup("mcp", answered ? "predicted" : "no_data", answered ? "low" : "none", "ALL");
  if (results.length === 0) {
    const lookupNames = HUB_LOOKUP_ONLY.map((a) => `${a.name} (${a.iata}…)`).join(", ");
    return textResult(
      lookupLines.length > 0
        ? `**${origin}→${destination} — Starlink odds by airline (nonstop)**\n\n${lookupLines.join("\n")}`
        : `No route data for ${origin}→${destination} on any tracked airline yet. For a specific flight, use check_flight with the flight number and date${lookupNames ? ` — ${lookupNames} ${HUB_LOOKUP_ONLY.length === 1 ? "answers" : "answer"} per flight there` : ""}.`
    );
  }
  const lines = [...results.map(comparedLine), ...lookupLines];
  const body = [lines.join("\n"), ...aboutEven(results)].join("\n\n");
  return textResult(
    `**${origin}→${destination} — Starlink odds by airline (nonstop)**\n\n${body}\n\nFor itinerary planning or flight-level detail, use an airline-specific scope (e.g. \`?scope=UA\`) or check_flight with a flight number and date.`
  );
}

/**
 * check_flight's answer on this host when it names the flight's aircraft on
 * `date` (Yes, Likely yes or No), or says it is cancelled, from what we store, with no live lookup made
 * (storedDayDeps); null otherwise. The rows first: a number with no schedule
 * or log row that day names none (getHeldFlightNumbers' rows, read for this
 * number alone), and skips the verdict.
 */
async function namedWithoutLookup(
  hostReader: ScopedReader,
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  date: string
): Promise<Extract<
  FlightVerdict,
  { kind: "scheduled" | "scheduled_no" | "fr24_no" | "cancelled" }
> | null> {
  const window = flightDateWindow(date);
  if (!window) return null;
  const variants = buildAirlineFlightNumberVariants(cfg, flightNumber);
  const end = window.queryEnd + THROUGH_SPAN_SEC;
  if (
    reader.getFlightAssignments(variants, window.queryStart, end).length === 0 &&
    reader.getAssignmentHistory(variants, date).length === 0 &&
    reader.getCancelledDepartures(variants, date).length === 0 &&
    reader.getListedSightings(variants, window.queryStart, end).length === 0
  ) {
    return null;
  }
  const verdict = await resolveFlightVerdict(
    cfg,
    reader,
    flightNumber,
    date,
    storedDayDeps(hostReader)
  );
  return verdict.kind === "scheduled" ||
    verdict.kind === "scheduled_no" ||
    verdict.kind === "fr24_no" ||
    verdict.kind === "cancelled"
    ? verdict
    : null;
}

async function toolPredictFlightStarlink(
  hostReader: ScopedReader,
  getReader: GetReader,
  args: { flight_number?: unknown; date?: unknown }
): Promise<ToolResult> {
  const input = typeof args.flight_number === "string" ? toolFlightInput(args.flight_number) : "";
  if (!input) {
    return toolError("Error: flight_number is required.", "missing_argument");
  }

  const sentDate = typeof args.date === "string" ? args.date.trim() : "";
  const read = sentDate ? readToolDate(sentDate) : null;
  if (read?.kind === "invalid") return invalidDateError(read);

  const carrier = resolveFlightToolCarrier(hostReader, getReader, input, "lookup");
  if ("content" in carrier) return carrier;
  const { cfg, reader } = carrier;
  const dated = read
    ? datedAs(
        read,
        () => flightDepartureAirport(cfg, reader, input, null),
        "the flight's departure airport"
      )
    : null;
  const givenDate = dated?.date ?? "";
  noteDateLine(dated?.line ?? null);
  // On the hub, QR's answer is date-shaped (published type in the window,
  // observed-type history beyond), so predict routes through the same verdict
  // as check_flight. Without a date, a date just past the window asks for the
  // flight's general history. The QR tenant keeps its registry answer, which
  // its REST /api/predict-flight mirrors.
  if (hostReader.scope === "ALL" && cfg.hubFlightLookup && !cfg.statementRule) {
    const nowSec = unixNow();
    const date = givenDate || addDaysISO(dohDateISO(nowSec), QATAR_PUBLISHED_DAYS_FORWARD + 1);
    return toolCheckFlight(
      hostReader,
      getReader,
      { flight_number: input, date },
      { undated: !givenDate }
    );
  }
  const forPredict = ensureAirlinePrefix(cfg, input);
  // Same shape check the check-flight core and /api/predict-flight enforce —
  // prevents agents driving FR24 route lookups with junk ("XX", "UA12345").
  if (!isPlausibleFlightNumber(cfg, forPredict)) {
    return toolError(
      `${forPredict} is not a valid flight number (expected ${cfg.iata} + 1-4 digits).`,
      "invalid_argument"
    );
  }

  // No flight-history model → registry-driven answer, same seam as the core.
  const livePage = flightLivePage(cfg, reader, forPredict, givenDate || null);
  const ownDay = () => namedWithoutLookup(hostReader, cfg, reader, forPredict, givenDate);
  // Its odds are for a day that the flight runs.
  const offThatDay =
    !cfg.flightHistoryModel &&
    !!givenDate &&
    cancelledLegsOn(cfg, reader, forPredict, givenDate).length > 0 &&
    (await ownDay())?.kind === "cancelled";
  // An airline whose yes says what it rests on answers a day by its plane too:
  // odds for a listed plane would differ from check_flight's "Likely yes".
  const byItsPlane = !!aircraftOnlySite(cfg) && !!givenDate && (await ownDay()) !== null;
  if (!cfg.flightHistoryModel && !offThatDay && !byItsPlane) {
    return withLivePageNoted(
      formatCarrierPrediction(cfg, reader, forPredict, givenDate || null),
      livePage
    );
  }

  // We already hold the asked day's aircraft: that plane is the answer, not
  // the number's past planes (a CRJ450 route's "no odds until assigned" note
  // once answered a flight whose CRJ450 was assigned), and odds beside
  // check_flight's firm answer contradict it. A schedule row is answered as
  // check_flight answers it, its swap lookup included. A day only the log
  // names is read back on an airline's site, where check_flight would look up
  // live: an odds ask makes no lookup of its own, and says when ours was made.
  const named = givenDate ? await ownDay() : null;
  if (named) {
    // When the lookup that logged the planes read back was made.
    const readBackAt = hostReader.scope === "ALL" ? null : readBackSeenAt(named);
    const day = await toolCheckFlight(
      hostReader,
      getReader,
      { flight_number: forPredict, date: givenDate },
      { stored: readBackAt !== null || named.kind === "cancelled" }
    );
    const lead =
      named.kind === "cancelled"
        ? `it ${cancelledClause(named.legs)}, so there are no odds to give for that day.`
        : readBackAt !== null
          ? `our last live check of this flight, at ${utcMinute(readBackAt)}, named its aircraft, so this is that day's answer from that check.`
          : "the aircraft is already assigned, so this is that day's answer, as check_flight gives it.";
    const first = day.content[0];
    if (!day.isError && first) {
      day.content[0] = {
        ...first,
        text: `**${forPredict}** on ${givenDate}: ${lead}\n\n${first.text}`,
      };
    }
    return day;
  }

  // A date two or more days out counts the installs expected by then, as
  // check_flight's answer for that date does.
  const daysOut = givenDate ? flightDateWindow(givenDate)?.daysOut : undefined;
  // A partner's number, or a route the airline named for a type it is
  // rebuilding with Starlink: no figure, and why, as check_flight answers it.
  const partner = partnerInPlaceOfOdds(reader, forPredict);
  const rebuilt = partner
    ? null
    : oddsConversion(reader, forPredict, null, null, givenDate || null);
  const noOdds = partner?.reason ?? (rebuilt && conversionOddsNote(rebuilt, cfg.shortName));
  if (noOdds) {
    recordFlightLookup("mcp", "no_data", "none", reader.scope);
    noteAnswer("unknown");
    return withLivePageNoted(textResult(`**${forPredict}**: ${noOdds}`), livePage);
  }
  const undated = predictLegOrFlight(reader, forPredict, null, null, undefined, givenDate);
  const expected =
    daysOut === undefined || daysToProject(daysOut) === 0
      ? undated
      : oddsOnDate(
          reader,
          undated,
          oddsFamilies(reader, forPredict, null, null, undefined, undefined, givenDate),
          daysOut
        );
  // No Starlink aircraft down to fly it that day: lower odds, and why.
  const legs = givenDate ? askedLegs(reader, forPredict, null, null, undefined, givenDate) : [];
  const { pred, unassigned }: LegDayOdds<Prediction> = givenDate
    ? oddsWithoutPlane(reader, expected, forPredict, legs, givenDate)
    : { pred: expected };
  recordFlightLookup(
    "mcp",
    pred.n_observations > 0 ? "predicted" : "no_data",
    pred.confidence,
    reader.scope
  );
  noteAnswer(pred.method === "flight_history_smoothed" ? "estimate" : "fleet_guess");
  recordPrediction(pred, reader.scope);

  const rest = oddsRest(cfg, reader, pred);
  let details: string;
  if (rest) {
    details = rest;
  } else if (pred.method !== "flight_history_smoothed") {
    details = neverSeenNote(cfg, forPredict);
  } else {
    details = sampleLine(pred, oddsLeg(reader, forPredict, null, null, undefined, givenDate));
  }

  const lowered = unassigned
    ? ` ${unassignedNote(unassigned, cfg.shortName)}${hostReader.scope === "ALL" ? "" : " check_flight looks its aircraft up live."}`
    : "";

  const partnerNote = partnerOddsNote(forPredict);
  const partners = partnerNote ? ` ${partnerNote}` : "";

  // A fleet prior is a share of aircraft, and rounds down as the fleet page does.
  const tracked = pred.method === "flight_history_smoothed" ? Math.max(1, pred.n_observations) : 0;
  const probLine = `**${forPredict}**: ${flightPct(pred.probability, tracked)} Starlink probability ${pred.method === "flight_history_smoothed" ? confidenceTag(pred.n_observations, pred.confidence, pred.n_planned) : rest ? "(no flight history)" : "(fleet prior)"}. ${details}${partners}${lowered}`;

  // Alternatives LAST so it's the agent's final impression (recency bias).
  let altBlock = "";
  if (pred.probability < 0.2) {
    const window = givenDate ? flightDateWindow(givenDate) : null;
    const dateUnix = window ? window.mid : undefined;
    // Lowered odds are for legs we know: nothing to look up.
    const routes = unassigned
      ? routesThatDay(reader, forPredict, legs, givenDate, unixNow())
      : await lookupFlightRoutes(cfg, reader, forPredict, dateUnix, {
          liveAssignments: hostReader.scope !== "ALL",
        });
    const own = { flightNumber: forPredict, probability: pred.probability, tracked };
    altBlock = `\n\n${buildAlternativesBlock(cfg, reader, routes, dateUnix, own)}`;
  }

  const planes = noteBlock(
    flightOddsNote(cfg, reader, forPredict, null, givenDate || null, "tool")
  );
  const nowSec = unixNow();
  const priced = { normalized: forPredict, pred, unassigned };
  const moved = movedNote(cfg, reader, priced, givenDate || isoDateDaysAgo(0, nowSec));
  const byLeg = givenDate ? await legsParagraph(cfg, reader, priced, givenDate, nowSec) : "";
  return withLivePageNoted(
    textResult(`${probLine}${byLeg}${moved ? `\n\n${moved}` : ""}${planes}${altBlock}`),
    livePage
  );
}

/** Five flights grade high; until twice that, one more can still move the
 * figure by up to a tenth, so the line vouches for the sample only from ten. */
const SOLID_SAMPLE = 10;

/**
 * predict_flight's sentence on the sample under its figure, worded from what
 * set the grade. A number priced from its own history is graded on its raw
 * count and the age of that history; a leg priced from its route, on the
 * recency-weighted (Kish effective) size of its flights. So a medium grade on
 * plenty of departures names why (UA876: 6 flights, 5 of them that week, weigh
 * under five), and a high grade calls the sample solid only from ten (UA853:
 * 6 flights, high, was once told so).
 */
function sampleLine(
  pred: ReturnType<typeof predictLegOrFlight>,
  leg: ReturnType<typeof oddsLeg>
): string {
  if (pred.confidence === "high") {
    if (leg)
      return leg.n_effective >= SOLID_SAMPLE
        ? "Sample size is solid."
        : `It is priced from its recent flights, newest weighted most, and together they weigh as 5 to ${SOLID_SAMPLE}: enough for high confidence, but the estimate may still move with the next few.`;
    return pred.n_observations >= SOLID_SAMPLE
      ? "Sample size is solid."
      : `Its history is recent enough for high confidence, but ${pred.n_observations} flights are few, so the estimate may still move with the next few.`;
  }
  if (pred.n_observations < 5) return "Limited data — estimate may drift.";
  return leg
    ? "It is priced from its recent flights, newest weighted most, and together they weigh as fewer than 5, so the estimate may move with the next few."
    : "Most of its history is old, so the estimate may lag recent installs.";
}

const AIRPORT_KEYS = ["origin", "destination"] as const;
type AirportKey = (typeof AIRPORT_KEYS)[number];

// Caller text echoed into an error: bounded and plain, so a call can't make
// the server repeat an essay or markup back to the model.
const echoArg = (raw: string): string => raw.replace(/[^\w .,'-]/g, "?").slice(0, 24);

function describeArgType(raw: unknown): string {
  if (Array.isArray(raw)) return "an array";
  return typeof raw === "object" ? "an object" : `a ${typeof raw}`;
}

/**
 * The route tools' origin/destination, upper-cased IATA (K/P-prefixed ICAO
 * resolves to IATA, as check_flight's leg params do), or the tool error that
 * tells the caller how to fix the call. A call without them is the common
 * failure (registry crawlers call every tool bare), so that error names the
 * parameters, shows a working call and says what was received instead.
 */
function airportArgs(
  tool: string,
  args: Record<string, unknown>,
  need: "both" | "either"
): Partial<Record<AirportKey, string>> | ToolResult {
  const out: Partial<Record<AirportKey, string>> = {};
  for (const key of AIRPORT_KEYS) {
    const raw = args[key];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== "string") {
      return toolError(
        `Error: ${key} must be a string holding one 3-letter IATA airport code (e.g. "SFO"), not ${describeArgType(raw)}.`,
        "invalid_argument"
      );
    }
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const code = normalizeAirportCode(trimmed);
    const pair = code ? null : airportPairArg(key, trimmed, args);
    if (pair) {
      Object.assign(out, pair);
      continue;
    }
    if (!code) {
      return toolError(
        `Unknown airport code ${echoArg(trimmed.toUpperCase())}. ${key} takes a 3-letter IATA airport code (e.g. SFO), not a city or airport name.`,
        "unknown_airport"
      );
    }
    out[key] = code;
  }

  const given = AIRPORT_KEYS.filter((k) => out[k]);
  if (given.length === 2 || (need === "either" && given.length === 1)) return out;

  const known = TOOL_PARAMS[tool] ?? [];
  const stray = Object.keys(args).filter((k) => !known.includes(k));
  const received =
    stray.length > 0
      ? ` Not parameters of this tool: ${stray.slice(0, 5).map(echoArg).join(", ")}.`
      : given.length === 1
        ? ` Only ${given[0]} was given.`
        : " The call carried neither.";
  const wants =
    need === "both"
      ? 'needs both origin and destination, each a 3-letter IATA airport code. Example arguments: {"origin":"SFO","destination":"EWR"}.'
      : 'needs origin, destination or both, each a 3-letter IATA airport code. Example arguments: {"origin":"SFO"}.';
  return toolError(`Error: ${tool} ${wants}${received}`, "missing_argument");
}

/**
 * Both airports sent in one field ("SFO-EWR", "SFO to EWR"), when each half is
 * an airport and the other field is empty or names that same airport.
 */
function airportPairArg(
  key: AirportKey,
  raw: string,
  args: Record<string, unknown>
): Record<AirportKey, string> | null {
  const halves = splitAirportPair(raw);
  if (!halves) return null;
  const origin = normalizeAirportCode(halves[0]);
  const destination = normalizeAirportCode(halves[1]);
  // Any three letters pass as a code, so "THE-END" or "fly to SFO" would read
  // as a route: each half must be an airport we know.
  if (!origin || !destination || !airportTimezone(origin) || !airportTimezone(destination)) {
    return null;
  }
  const pair = { origin, destination };
  const otherKey: AirportKey = key === "origin" ? "destination" : "origin";
  const other = args[otherKey];
  if (other !== undefined && other !== null && typeof other !== "string") return null;
  const otherText = typeof other === "string" ? other.trim() : "";
  if (otherText && normalizeAirportCode(otherText) !== pair[otherKey]) return null;
  return pair;
}

function sameAirportError(code: string): ToolResult {
  return toolError(
    `Origin and destination are the same (${code.toUpperCase()}). Please specify a different destination.`,
    "same_airport"
  );
}

function toolPlanStarlinkItinerary(
  reader: ScopedReader,
  getReader: GetReader,
  args: {
    origin?: unknown;
    destination?: unknown;
    max_results?: unknown;
    max_stops?: unknown;
    date?: unknown;
  }
): ToolResult {
  const maxResults =
    typeof args.max_results === "number" && args.max_results > 0
      ? Math.min(args.max_results, 20)
      : 8;
  const maxStops = planStops(typeof args.max_stops === "number" ? args.max_stops : Number.NaN);

  // Optional date. Within the ~2-day snapshot window a leg or nonstop whose
  // plane that day we hold reads it; two or more days out each leg counts the
  // installs expected by then, as its dated flight page does. Undated, the
  // planner uses historical prediction only.
  const sentDate = typeof args.date === "string" ? args.date.trim() : "";
  const read = sentDate ? readToolDate(sentDate) : null;
  if (read?.kind === "invalid") return invalidDateError(read);

  const airports = airportArgs("plan_starlink_itinerary", args, "both");
  if ("content" in airports) return airports;
  const { origin, destination } = airports as Record<AirportKey, string>;
  if (origin === destination) return sameAirportError(origin);

  const dated = read ? datedAs(read, () => origin, "the origin") : null;
  // A date we hold nothing for is left out of the plan, as /api/plan-route does.
  const unused = unusedDateNote(dated?.date ?? "");

  // Hub scope: per-airline comparison — the planner is the UA model and must
  // not score the multi-airline reader's edges.
  if (reader.scope === "ALL") {
    noteDateLine(unused);
    // As predict_route_starlink's: an MCP call is a POST, which gets no memo from the app.
    return withRequestMemo(() =>
      formatHubRouteComparison(getReader, origin.toUpperCase(), destination.toUpperCase())
    );
  }
  noteDateLine([dated?.line, unused].filter(Boolean).join(" ") || null);
  const dateStr = (!unused && dated?.date) || "";
  const dateWindow = dateStr ? flightDateWindow(dateStr) : null;
  const targetDateUnix = dateWindow ? dateWindow.mid : undefined;
  const cfg = scopeCfg(reader.scope);
  if (!cfg) return scopeConfigError(reader.scope);
  const unseen = noFlightsOnRecord(cfg, reader, origin, destination);
  if (unseen) return unseen;
  // The itinerary planner runs on the flight-history model. Model-less
  // carriers answer the nonstop from the registry (route rule / penetration).
  if (!cfg.flightHistoryModel) {
    return formatCarrierRoute(cfg, reader, origin.toUpperCase(), destination.toUpperCase());
  }

  const { itineraries, empty, baseline } = planRoute(reader, origin, destination, {
    maxItineraries: maxResults,
    maxStops,
    targetDateUnix,
    storedNo: plannerStoredNo(cfg, reader),
  });

  // Itinerary planning is graph-search prediction; map coverage to confidence
  // so the cross-channel lookup metric still distinguishes "found a path" from
  // "no Starlink routing exists on this O-D pair".
  recordFlightLookup(
    "mcp",
    itineraries.length > 0 ? "predicted" : "no_data",
    itineraries.length === 0
      ? "none"
      : itineraries.some((it) => it.coverage === "full")
        ? "medium"
        : "low",
    reader.scope
  );
  // Each itinerary is scored from its legs' own history, never the fleet's share.
  if (itineraries.length > 0) noteAnswer("estimate");

  const fmtBaseH = (h: number) => (h >= 1 ? `${h.toFixed(1)}h` : `${Math.round(h * 60)}m`);
  const hasNonstop =
    baseline !== null && baseline.duration_source !== "great_circle" && !baseline.departed;
  const orig = origin.toUpperCase();
  const dest = destination.toUpperCase();
  const sparseNonstop = baseline?.duration_source === "sparse_history" && !baseline.departed;
  const sparseFlight = sparseNonstop
    ? (baseline.flight_number ??
      reader.getRouteFlightNumbers(orig, dest).flightNumbers[0]?.flight_number ??
      null)
    : null;
  const nonstopHours =
    !baseline || baseline.on_date?.basis === "no_starlink"
      ? ""
      : `${approxShare(baseline.probability, baseline.duration_hours, fmtBaseH, baseline.expected_starlink_hours)} Starlink / `;
  const nonstopStats = baseline
    ? `${flightPct(baseline.probability, baseline.n_observations)} Starlink · ${nonstopHours}~${fmtBaseH(baseline.duration_hours)} flying`
    : "";
  const dayNote = baseline ? nonstopDayNote(baseline) : "";
  // Beside the nonstop's odds, the baseline's or a listed one's, unless the
  // day's assigned plane answers in their place.
  const planned = baseline?.on_date?.basis;
  const byOdds = [
    ...(baseline?.flight_number &&
    !baseline.departed &&
    planned !== "starlink" &&
    planned !== "no_starlink"
      ? [baseline.flight_number]
      : []),
    ...itineraries.flatMap((it) =>
      it.via.length === 0 && !it.legs[0].confirmed ? [it.legs[0].flight_number] : []
    ),
  ];
  const nonstopNote = routeOddsNote(cfg, reader, byOdds, orig, dest, dateStr || null)?.text;
  const unseenLine = baseline?.starlink_unseen
    ? `**Nonstop** (~${fmtBaseH(baseline.duration_hours)} flying): ${noStarlinkPlaneSeen("United")}`
    : "";
  const baselineOdds = !baseline
    ? ""
    : baseline.departed
      ? `**No nonstop left today**: those on record from ${orig} to ${dest} were due to leave already.`
      : sparseNonstop
        ? `**Occasional nonstop** (${sparseFlight ?? "United nonstop"}, seen only occasionally — it may not operate on the requested date${dayNote}): ${nonstopStats}`
        : hasNonstop
          ? `**Nonstop baseline** (${baseline.flight_number ?? "typical nonstop"}${baseline.established === false ? ", seen once this week — may not be a regular nonstop" : ""}${dayNote}): ${nonstopStats}`
          : `**No United nonstop** ${orig}→${dest} has been observed, so every option connects (straight-line flying time ~${fmtBaseH(baseline.duration_hours)} for reference).`;
  const lowOdds = baseline?.departed ? null : baseline?.on_date?.note;
  const baselineLine = [unseenLine || baselineOdds, lowOdds, nonstopNote]
    .filter(Boolean)
    .join("\n\n");

  // Said before the flights it is about. With a direct trip listed, the
  // baseline's own flight isn't named, so it is no reason for the line.
  const hasDirect = itineraries.some((it) => it.via.length === 0);
  const moved = plannedMoveNote(cfg, reader, dateStr || null, itineraries, () =>
    hasDirect ? [] : baselineNonstop(baseline)
  );
  const nonstopLines = [moved, baselineLine].filter(Boolean).join("\n\n");

  // The planner searched nonstops alone for such a trip: say connections went
  // unchecked, never that no routing exists or that the nonstop is the answer.
  const unplaced = unplacedTripEnds(orig, dest);
  const unplacedNote =
    unplaced.length > 0 ? `From ${orig} to ${dest}, ${unplacedTripNote(unplaced)}.` : "";

  if (itineraries.length === 0 && unplaced.length > 0) {
    const noNonstop = emptyPlanMessage({ kind: "no_route", max_stops: 0 }, dest);
    return textResult(
      `${unplacedNote}${nonstopLines ? `\n\n${nonstopLines}` : ""}\n\n${noNonstop}\n\n**Fallbacks**: (1) \`search_starlink_flights\` with just \`destination="${dest}"\` or \`origin="${orig}"\` — near-term assignments to Starlink aircraft may exist even when historical probability is low; (2) if the user has a specific flight, \`predict_flight_starlink\` for a per-flight estimate; (3) for a connection the user is weighing, \`predict_route_starlink\` on each leg — do not tell them that no connection has Starlink, since none was checked.`
    );
  }

  // Not a missing route: the nonstop beat the connections that were found.
  if (itineraries.length === 0 && empty?.kind === "nonstop_better") {
    const dayArg = dateStr ? `, date="${dateStr}"` : "";
    const readsDay = `\`predict_flight_starlink\` with \`flight_number="${empty.flight_number}"${dayArg}\` reads that day's assignment`;
    // A dated plan weighs the nonstop by its odds that day, as its flight page does.
    const basis = baseline?.on_date?.basis;
    const odds =
      basis === "starlink"
        ? `On ${dateStr} it is assigned to a verified Starlink aircraft; planes can be swapped.`
        : basis === "projected"
          ? `Its odds come from the days it has been logged, with the Starlink installs expected by ${dateStr}. ${readsDay} once one is published.`
          : `Its odds come from the days it has been logged. For one date, ${readsDay}.`;
    return textResult(
      `**Book the ${empty.flight_number} nonstop** from ${orig} to ${dest}: no Starlink connection is worth taking over it.${nonstopLines ? `\n\n${nonstopLines}` : ""}\n\n${emptyPlanMessage(empty, dest)}\n\n${odds}`
    );
  }

  if (itineraries.length === 0) {
    const headline =
      hasNonstop && !sparseNonstop && ENFORCE_ITINERARY_TIME_BUDGET
        ? `No Starlink routing within +${fmtBaseH(itineraryHourBudget(baseline.duration_hours) - baseline.duration_hours)} of the nonstop from ${orig} to ${dest} (up to ${maxStops} stops).`
        : `No Starlink routings found from ${orig} to ${dest} within ${maxStops} stops.`;
    const lastResort = sparseNonstop
      ? `otherwise advise checking whether the occasional nonstop${sparseFlight ? ` (${sparseFlight})` : ""} operates on the date, else the fastest United connection`
      : hasNonstop
        ? "otherwise advise booking the nonstop — no Starlink routing meaningfully improves odds on mainline-only routes"
        : `otherwise advise the fastest United connection — ${baseline?.departed ? "today's nonstops on record were due to leave already" : "there is no nonstop to fall back on"}`;
    const why = empty ? `\n\n${emptyPlanMessage(empty, dest)}` : "";
    return textResult(
      `${headline}${nonstopLines ? `\n\n${nonstopLines}` : ""}${why}\n\nNo reasonable path through the Starlink route graph connects these airports.${unseenLine ? "" : " This may be a mainline-only route, where fleet-wide coverage is much lower than on express."}\n\n**Fallbacks**: (1) \`search_starlink_flights\` with just \`destination="${dest}"\` or \`origin="${orig}"\` — near-term assignments to Starlink aircraft may exist even when historical probability is low; (2) if the user has a specific flight, \`predict_flight_starlink\` for a per-flight estimate; (3) ${unseenLine ? "otherwise advise checking with United whether its nonstop runs on the date, else the fastest United connection" : lastResort}.`
    );
  }

  const fullItins = itineraries.filter((it) => it.coverage === "full");
  const partialItins = itineraries.filter((it) => it.coverage === "partial");

  const fmtHours = (h: number): string => {
    if (h >= 1) return `${h.toFixed(1)}h`;
    return `${Math.round(h * 60)}m`;
  };

  const renderLeg = (leg: (typeof itineraries)[number]["legs"][number]): string => {
    if (leg.flight_number === "(any)") {
      const [from, to] = leg.route.split("-");
      const dur =
        leg.duration_hours !== null ? `~${fmtHours(leg.duration_hours)} est.` : "duration unknown";
      const basis =
        leg.method === "route_nonstops"
          ? `its nonstops average ${approxShareLabel(leg.probability)} Starlink by their logged flights`
          : `mainline, ${approxShareLabel(leg.probability)} Starlink`;
      return `position ${from}→${to} (no connecting flight on record: find one before relying on this trip; ${basis}, ${dur})`;
    }
    const fleetTag = inferSubfleet(cfg, leg.flight_number) === "mainline" ? " [Mainline]" : "";
    const dur = leg.duration_hours !== null ? ` ~${fmtHours(leg.duration_hours)}` : "";
    // An assigned verified plane is the flight page's "Yes", not a percent,
    // unless too many like it are swapped away for a yes.
    const odds = leg.confirmed
      ? legReadsYes(leg)
        ? "Yes, assigned to a verified Starlink aircraft (planes can be swapped)"
        : `${listedPct(leg.probability, leg.n_observations)}, assigned to a verified Starlink aircraft (planes can be swapped)`
      : `${listedPct(leg.probability, leg.n_observations)} ${confidenceTag(leg.n_observations, leg.confidence, leg.n_planned)}`;
    const day = leg.date && dateStr && leg.date !== dateStr ? ` on ${leg.date}` : "";
    const times = `${leg.typical_departure}${leg.typical_arrival ? `–${leg.typical_arrival}` : ""}${day}`;
    const offDay =
      leg.runs_on_date === false && leg.date
        ? `; not seen flying on a ${weekdayName(leg.date)}, check it runs`
        : "";
    const unassigned =
      leg.seen_on_date === false && leg.date && !leg.odds_note
        ? `; no Starlink aircraft is assigned to it on ${leg.date} so far: it may fly on another aircraft or not at all`
        : "";
    const lowered = leg.odds_note ? `. ${leg.odds_note}` : "";
    const when = !leg.typical_departure
      ? ""
      : leg.seen_on_date === true
        ? `, ${times}`
        : leg.time_basis === undefined || leg.time_basis === "usual"
          ? `, usually ${times}${offDay}${unassigned}`
          : `, ${times} (${seenOnDays(leg.days_seen)}, not yet a usual time${offDay}${unassigned})`;
    return `${leg.flight_number}${fleetTag} (${leg.route}${dur}${when}) — ${odds}${lowered}`;
  };

  const renderItin = (it: (typeof itineraries)[number]): string => {
    const i = itineraries.indexOf(it);
    // One decimal so displayed ranking matches sort order, except past 99%,
    // where probLabel's ">99%" keeps a joint short of certain from reading
    // "100.0%". A nonstop with no history is that flight's fleet share, and
    // repeats its own answer.
    const unseen = unseenNonstop(it);
    // From the legs as shown: a leg on an assigned verified plane reads Yes.
    const joint = shownJoint(it.legs);
    const jointPct =
      unseen ??
      (everyLegReadsYes(it.legs)
        ? "Yes"
        : joint > 0.99
          ? probLabel(joint)
          : `${(joint * 100).toFixed(1)}%`);
    const stops = it.via.length;
    const viaLabel =
      stops === 0 ? "DIRECT" : `via ${it.via.join("→")} (${stops} stop${stops > 1 ? "s" : ""})`;

    // Time-aware summary — this is what users actually care about for tradeoffs
    let timeSummary: string;
    if (it.total_flight_hours !== null && it.expected_starlink_hours !== null) {
      const ratio =
        it.coverage_ratio !== null ? ` (${unseen ?? probLabel(it.coverage_ratio)})` : "";
      const wholeTrip =
        it.via.length > 0 && typeof it.elapsed_hours === "number"
          ? ` · ~${fmtHours(it.elapsed_hours)} total trip`
          : "";
      timeSummary = ` · **~${fmtHours(it.expected_starlink_hours)} Starlink** / ~${fmtHours(it.total_flight_hours)} flying${ratio}${wholeTrip}`;
    } else if (it.coverage === "partial") {
      const knownStarlink = it.legs.reduce(
        (s, l) => (l.duration_hours !== null ? s + l.probability * l.duration_hours : s),
        0
      );
      timeSummary = ` · ~${fmtHours(knownStarlink)} Starlink (positioning leg duration unknown)`;
    } else {
      timeSummary = "";
    }

    let header: string;
    if (it.coverage === "partial") {
      header = `${i + 1}. **${viaLabel}**${timeSummary}`;
    } else if (stops === 0) {
      header = `${i + 1}. **${viaLabel}** — ${jointPct} Starlink${timeSummary}`;
    } else {
      header = `${i + 1}. **${viaLabel}** — ${jointPct === "Yes" ? "Yes on every leg" : `${jointPct} joint`}${timeSummary}`;
    }

    const legLines = it.legs
      .map((l, idx) => {
        const wait = idx > 0 ? it.connection_minutes?.[idx - 1] : undefined;
        const layover =
          typeof wait === "number"
            ? ` (${fmtHours(wait / 60)} to connect in ${it.via[idx - 1]})`
            : "";
        return `   · Leg ${idx + 1}${layover}: ${renderLeg(l)}`;
      })
      .join("\n");
    return `${header}\n${legLines}`;
  };

  const sections: string[] = [];
  // The plan puts connections with an unassigned flight last, so one with
  // Starlink odds on one leg only can lead it, and then leads the text.
  const partialLeads = itineraries[0].coverage === "partial";
  if (fullItins.length > 0) {
    sections.push(`**Starlink flight on every leg** (predicted odds per leg, not a guarantee):

${fullItins.map(renderItin).join("\n\n")}`);
  }
  if (partialItins.length > 0) {
    const header =
      fullItins.length === 0
        ? `**No all-Starlink path found within ${maxStops} stops.** Partial coverage options (one low-probability positioning leg, one Starlink leg):\n`
        : partialLeads
          ? "**Starlink odds on one leg only**:\n"
          : "**Baseline: 1-stop positioning + Starlink connection** (for comparison — what a 'normal' routing gets you):\n";
    const section = `${header}\n${partialItins.map(renderItin).join("\n\n")}`;
    if (partialLeads) sections.unshift(section);
    else sections.push(section);
  }

  // Connections are picked from each flight's usual times; one with a leg
  // whose time isn't on record, or an any-flight positioning leg, is unchecked.
  const multiLeg = itineraries.filter((it) => it.legs.length > 1);
  const unchecked = multiLeg.filter((it) => it.schedule !== "same_day").length;
  const thinTimes = multiLeg.some((it) =>
    it.legs.some((l) => !l.seen_on_date && l.time_basis !== undefined && l.time_basis !== "usual")
  );
  const dayTimes = multiLeg.every((it) => it.legs.every((l) => l.seen_on_date));
  const timingNote =
    multiLeg.length === 0
      ? ""
      : unchecked === 0
        ? `\n\nEach connection leaves at least an hour after the previous leg lands, by ${dayTimes ? "that day's times as we last read them" : thinTimes ? "the times on record (some seen on only one or two days)" : "usual departure times"} — confirm the day's schedule on ${cfg.verifySite} before booking.`
        : `\n\n⚠️ ${unchecked === multiLeg.length ? "Connection" : `${unchecked} of ${multiLeg.length} connections'`} timing NOT validated (a leg's time isn't on record, or no connecting flight is on record) — verify those legs connect same-day on ${cfg.verifySite}. The others leave at least an hour after the previous leg lands${thinTimes ? ", by the times on record (some seen on only one or two days)" : ""}.`;

  const unassignedLast = itineraries.some((it) => it.legs.some((l) => l.seen_on_date === false))
    ? "; connections with a flight no Starlink aircraft is assigned to that day come last"
    : "";

  const aboveList = [moved, hasDirect ? nonstopNote : baselineLine].filter(Boolean).join("\n\n");
  const baselineSection = aboveList ? `${aboveList}\n\n` : "";

  const text = `**Starlink routings: ${origin.toUpperCase()} → ${destination.toUpperCase()}**

${baselineSection}${sections.join("\n\n---\n\n")}${timingNote}${unplacedNote ? `\n\n${unplacedNote}` : ""}

**Ranking**: by coverage ratio (expected Starlink hours / total hours), with a small penalty per stop and per hour of the trip${unassignedLast}. Connections are limited to ${ENFORCE_ITINERARY_TIME_BUDGET ? "a modest time premium over the nonstop (1h per layover on top of flying time, and where times are known, real waits no more than 2h a stop past that)" : "the geographic detour bound"}. "~1.8h Starlink / ~7h flying (26%)" = 26% of flight time expected on Starlink.`;

  return textResult(text);
}

/** The odds of each of the number's legs, as its page lists them, where the one
 * figure above is true of none; "" elsewhere. */
async function legsParagraph(
  cfg: AirlineConfig,
  reader: ScopedReader,
  priced: Parameters<typeof legsForecast>[2],
  date: string,
  nowSec: number
): Promise<string> {
  const cancelled = cancelledLegsOn(cfg, reader, priced.normalized, date);
  const legs = await legsForecast(cfg, reader, priced, date, cancelled, nowSec, null);
  return legs
    ? `\n\n${legsSentence(priced.normalized, legs)} Give the traveller the odds of the one they fly, not the figure above.`
    : "";
}

/** The note beside odds that rest mostly on other planes, as its own paragraph; "" for none. */
const noteBlock = (note: OddsNote | null): string => (note ? `\n\n${note.text}` : "");

/** Nonstops predict_route_starlink lists when no limit is sent. */
const ROUTE_ROWS = 10;

/** One nonstop as the route tool lists it: its odds, and the departures and
 * confidence behind them. */
function routeFlightLine(
  cfg: AirlineConfig,
  reader: ScopedReader,
  f: RouteFlightPrediction,
  gone?: GoneFromLeg
): string {
  const pct = listedPct(f.probability, f.n_observations);
  const fleet = inferSubfleet(cfg, f.flight_number);
  const fleetTag = fleet === "mainline" ? "[Mainline]" : "          "; // align columns
  // Distinguish "observed and confirmed 0%" from "unobserved (fleet prior)"
  const operator = f.n_observations === 0 && outsideType(reader, f.flight_number)?.operator;
  const obsNote = operator
    ? `(${operator.name} — none of its planes has Starlink)`
    : f.n_observations === 0
      ? "(unobserved — fleet prior)"
      : confidenceTag(f.n_observations, f.confidence, f.n_planned);
  // The route board's "seen once": a diversion or one-off, listed after the regulars.
  const once = gone
    ? `  [${gone.label}${gone.movedOn ? "" : " — may no longer fly this route"}]`
    : f.established === false
      ? "  [seen once this week — may not be a regular nonstop]"
      : "";
  return `  ${f.flight_number.padEnd(8)} ${fleetTag} (${f.route})  ${pct.padStart(4)}  ${obsNote}${once}`;
}

/**
 * The list with the numbers that have gone from their route after the rest, as
 * the route's page has them: the log keeps a leg for a week, so after a move of
 * many numbers the best odds on a route are often those of a flight that has
 * left it. Read down to the first `limit` that still fly: a list from one
 * airport can hold hundreds.
 */
function goneLast(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flights: readonly RouteFlightPrediction[],
  limit: number
): { flights: RouteFlightPrediction[]; gone: Map<RouteFlightPrediction, GoneFromLeg> } {
  const gone = new Map<RouteFlightPrediction, GoneFromLeg>();
  const flying: RouteFlightPrediction[] = [];
  const routes = new Map<string, ReturnType<typeof goneFromPair>>();
  for (const f of flights) {
    if (flying.length >= limit) break;
    const [from, to] = f.route.split("-");
    const goneOn = routes.get(f.route) ?? goneFromPair(cfg, reader, from, to);
    routes.set(f.route, goneOn);
    const why = goneOn(f.flight_number);
    if (why) gone.set(f, why);
    else flying.push(f);
  }
  return { flights: [...flying, ...gone.keys()], gone };
}

function toolPredictRouteStarlink(
  reader: ScopedReader,
  getReader: GetReader,
  args: { origin?: unknown; destination?: unknown; limit?: unknown }
): ToolResult {
  const limit =
    typeof args.limit === "number" && args.limit >= 1 ? Math.min(args.limit, 50) : ROUTE_ROWS;
  const airports = airportArgs("predict_route_starlink", args, "either");
  if ("content" in airports) return airports;
  const { origin, destination } = airports;
  if (origin && origin === destination) return sameAirportError(origin);

  // Hub scope: per-airline comparison — predictRoute is the UA model and must
  // not rank other airlines' flights with United's priors.
  if (reader.scope === "ALL") {
    return formatHubRouteComparison(
      getReader,
      origin ? origin.toUpperCase() : null,
      destination ? destination.toUpperCase() : null
    );
  }
  const cfg = scopeCfg(reader.scope);
  if (!cfg) return scopeConfigError(reader.scope);
  const unseen = noFlightsOnRecord(cfg, reader, origin, destination);
  if (unseen) return unseen;
  // predictRoute ranks flights with the flight-history model — model-less
  // carriers get the registry answer (route rule / penetration) instead.
  if (!cfg.flightHistoryModel) {
    return formatCarrierRoute(
      cfg,
      reader,
      origin ? origin.toUpperCase() : null,
      destination ? destination.toUpperCase() : null
    );
  }

  const result = predictRoute(reader, origin || null, destination || null);

  if (result.flights.length === 0) {
    recordFlightLookup("mcp", "no_data", "none", reader.scope);
    // No DIRECT Starlink flights on this route. If both endpoints given,
    // inline the connection-based alternatives so the agent never sees a
    // dead-end that contradicts check_flight's embedded alternatives.
    if (origin && destination) {
      const alt = buildAlternativesBlock(cfg, reader, [
        { origin: origin.toUpperCase(), destination: destination.toUpperCase() },
      ]);
      return textResult(
        `No DIRECT Starlink flight on ${origin.toUpperCase()}→${destination.toUpperCase()} — this tool only finds single-route flights. Connection-based alternatives below:\n\n${alt}`
      );
    }
    return textResult(
      `${result.coverage_note}\n\nIf you have a specific flight number, try predict_flight_starlink for a fleet-prior estimate.`
    );
  }

  const { flights, gone } = goneLast(cfg, reader, result.flights, limit);
  const shown = flights.slice(0, limit);
  // Top-ranked flight is the headline answer; per-flight points feed the
  // probability distribution so MCP-served route predictions are visible.
  recordFlightLookup("mcp", "predicted", shown[0].confidence, reader.scope);
  for (const f of shown) recordPrediction(f, reader.scope);
  const lines = shown.map((f) => routeFlightLine(cfg, reader, f, gone.get(f)));

  const routeDesc =
    result.origin && result.destination
      ? `${result.origin}→${result.destination}`
      : result.origin
        ? `from ${result.origin}`
        : `to ${result.destination}`;

  // Every nonstop gone or unlikely (the threshold the flight answers embed theirs at):
  // the connections are the answer, as they were when no nonstop was listed.
  const alternatives =
    origin && destination && (shown[0].probability < 0.2 || gone.has(shown[0]))
      ? `\n\n${buildAlternativesBlock(cfg, reader, [
          { origin: origin.toUpperCase(), destination: destination.toUpperCase() },
        ])}`
      : "";

  const notes = [...new Set(shown.map((f) => f.route))].map((route) => {
    const [from, to] = route.split("-");
    const numbers = shown.filter((f) => f.route === route).map((f) => f.flight_number);
    return noteBlock(routeOddsNote(cfg, reader, numbers, from, to, null));
  });

  // The list has no date. A move the records show for the next days is said now:
  // the trip asked about is likely one after it.
  const nowSec = unixNow();
  const moved = plannedMoveNote(
    cfg,
    reader,
    isoDateDaysAgo(-SOURCE_ASSIGNMENT_DAYS, nowSec),
    [],
    () => shown.filter((f) => !gone.has(f)),
    nowSec
  );

  const text = `**Starlink probability ${routeDesc}** (ranked highest-first${shown.some((f) => gone.has(f)) ? ", those that have left the route last" : ""}):

${lines.join("\n")}${notes.join("")}${moved ? `\n\n${moved}` : ""}

${result.coverage_note}

Probability and confidence are independent: 92% with 4 obs (medium) is a *less certain* estimate than 79% with 10 obs (high), but still indicates higher Starlink likelihood.${alternatives}`;

  return textResult(text);
}

/**
 * A well-formed code the tracker has never met is not an "unknown airport":
 * AIRPORT_COORDS holds ~590 airports and the airline's stored flights a few
 * hundred more, so Glasgow, Christchurch and Kigali sat outside both and were
 * refused as codes that do not exist. No complete, current IATA list is to be
 * had in-repo, so the claim is only what the data shows: no flights on record.
 * Still short-circuits, as a plain answer: fed on, an unseen code made the
 * planner invent positioning legs and the search advise the planner.
 */
export function unseenAirports(
  cfg: AirlineConfig,
  reader: ScopedReader,
  ...codes: (string | undefined)[]
): string[] {
  const prefixes = [cfg.iata, cfg.icao, ...cfg.carrierPrefixes];
  return codes.filter(
    (code): code is string =>
      !!code && AIRPORT_COORDS[code] === undefined && !reader.airlineServesAirports(prefixes, code)
  );
}

function noFlightsOnRecordNote(cfg: AirlineConfig, unseen: readonly string[]): string {
  const codes = unseen.join(" or ");
  return `The tracker has no ${cfg.name} flights on record to or from ${codes}: none in its flight assignments or route history. That is not a verdict on Starlink, nor a claim that ${cfg.name} never flies there. If ${codes} is not the airport you meant, use its 3-letter IATA airport code (e.g. SFO); a city code such as NYC is not one. For a specific flight, use check_flight with the flight number and date.`;
}

function noFlightsOnRecord(
  cfg: AirlineConfig,
  reader: ScopedReader,
  origin: string | undefined,
  destination: string | undefined
): ToolResult | null {
  const unseen = unseenAirports(cfg, reader, origin, destination);
  if (unseen.length === 0) return null;
  recordFlightLookup("mcp", "no_data", "none", reader.scope);
  const route = origin && destination ? `${origin}→${destination}` : origin || destination;
  return textResult(`No Starlink prediction for ${route}. ${noFlightsOnRecordNote(cfg, unseen)}`);
}

// A scope can be registered (VALID_SCOPES) before its airline config exists —
// fail closed with a clean tool error, not a TypeError 500.
function scopeConfigError(scope: Scope): ToolResult {
  return toolError(`Error: no airline registered for scope "${scope}".`, "config");
}

/** "N of M aircraft (P%)" where the roster is the programme's own denominator,
 * else just the count: the same gate the pages, badge and share cards use. */
/** A fleet group's share on the airline's own chart, where the chart counts
 * the group (subfleetBreakdown, the share the flight answers use): Alaska's
 * mainline 737/787s, 24 of whose 737-9 MAXs no source names by tail. */
function chartGroup(
  cfg: AirlineConfig,
  reader: ScopedReader,
  key: string
): { equipped: number; total: number; asOf: string; label: string } | null {
  const row = subfleetBreakdown(cfg, reader).find((b) => b.key === key);
  return row && !row.synthetic && row.chart
    ? { equipped: row.equipped, total: row.total, asOf: row.chart.asOf, label: row.label }
    : null;
}

function aircraftShare(starlink: number, total: number, rosterIsProgramScope: boolean): string {
  return denominatorIsPublishable(starlink, total, rosterIsProgramScope)
    ? `${starlink} of ${total} aircraft (${pctLabel(starlink, total)})`
    : `${starlink} aircraft`;
}

/** The line under an airline's own while its chart leads its row on the
 * comparison site (rowLead): that figure, whose it is, and why it differs from
 * ours above. It names the host, since other hosts' servers answer for every
 * airline too, and says "24 more of type 737 MAX 9", since "24 737 MAX 9s"
 * reads as 24,737 where nothing but text is heard. Fleet sizes stand in a
 * sentence of their own that says so: beside the Starlink counts, "5 of type
 * 787" read as five with Starlink. Null where our count leads. */
function chartLedLine(stat: PerAirlineStat): string | null {
  const { own } = rowLead(stat);
  const cfg = AIRLINES[stat.code];
  if (!own || !cfg) return null;
  const share = aircraftShare(own.connected, own.total, cfg.rollout.rosterIsProgramScope);
  const partners = cfg.programmePartners?.partners.map((p) => p.label) ?? [];
  const more = own.unnamed.map((u) => `${u.count} more of type ${aircraftName(u.family)}`);
  const sizes = own.rosterDiff.map((d) => {
    const type = `of type ${aircraftName(d.family)}`;
    return d.chart === null
      ? `leaves out our ${d.ours} ${type}`
      : `lists ${d.chart} ${type} where we list ${d.ours}`;
  });
  return [
    `**${cfg.name}, by ${cfg.shortName}'s own chart**: ${share} ${ownCountAsOf(own)}, the figure our comparison site, ${SITES.airline.canonicalHost}, leads with.`,
    `Both numbers are our sums of the chart's counts${partners.length > 0 ? `, leaving out ${listed(partners)}` : ""}.`,
    `This and the ${stat.starlink} of ${stat.total} above are two counts of one airline's aircraft, so never add them: the ${stat.starlink}, used in the total at the top, are the aircraft we can identify by tail number.`,
    more.length > 0 ? `The chart shows Starlink on ${listed(more)} than we can identify.` : null,
    sizes.length > 0
      ? `The fleet sizes, ${own.total} and ${stat.total}, count every aircraft, with Starlink or not: the chart ${listed(sizes)}.`
      : null,
  ]
    .filter(Boolean)
    .join(" ");
}

/** An airline known by aircraft type has no count of its own here: the sum of
 * its finished types is labelled as that, never as "N aircraft have Starlink",
 * and the airline's own figure rides beside it with its date. "Whole fleet"
 * is said only while no aircraft of those types is held back. */
function byTypeCount(starlink: number, heldBack: number): string {
  const what =
    heldBack > 0
      ? `are of a type the airline reports finished, after leaving out ${heldBack} aircraft of those types that aren't confirmed`
      : "are of a type whose whole fleet has Starlink";
  return `counted by aircraft type, not plane by plane: ${starlink} aircraft on the fleet list ${what} (a fleet-list sum, not a count of installs)`;
}

function ownFigure(own: AirlineOwnCount): string {
  return `${own.count} aircraft as of ${own.asOf} (${own.reportedBy ? `as reported by ${own.reportedBy}` : own.sourceLabel}: ${own.url})`;
}

/** The sum is made here; the source states only the per-type counts. */
function typeSumLine(sum: AirlineOwnTypeSum): string {
  const parts = sum.parts.map((p) => `${p.count} ${p.name}`).join(" + ");
  return `${sum.by} counts ${parts} as of ${sum.asOf}, every aircraft of each type (${sum.sourceLabel}: ${sum.url}); added up here, that is ${sum.count} aircraft, a total the source does not state`;
}

/** What an airline known by type has beyond the fleet-list sum: its own dated
 * figure, else its source's whole-type counts added up, else nothing. */
function byTypeSourced(code: string): string | null {
  const own = airlineOwnCount(code);
  if (own) return `the airline's own figure is ${ownFigure(own)}`;
  const sum = airlineOwnTypeSum(code);
  return sum ? typeSumLine(chartLedTypeSum(sum)) : null;
}

/** How fast the airline's Starlink Wi-Fi is, as llms.txt answers it (speedAnswer).
 * Asked on another host (the hub with ?scope=), the check is named by the
 * airline's own site, the only one that shows its box. */
function fleetSpeedLine(
  cfg: AirlineConfig,
  speed: SpeedFigures | undefined,
  hostScope: Scope
): string | null {
  const site = siteForAirline(cfg.code, true);
  const offHost = hostScope !== cfg.code;
  const answer = speedAnswer({
    code: cfg.code,
    shortName: cfg.shortName,
    ours: speed?.forAirline(cfg.code) ?? null,
    checkOffered: isPassengerVerifyAudience(true, cfg.code) && (!offHost || Boolean(site)),
    freePageHost: site?.features.freePage ? site.canonicalHost : null,
    checkHost: offHost ? (site?.canonicalHost ?? null) : null,
  });
  return answer ? `**In-flight Wi-Fi speed**: ${answer}` : null;
}

function toolGetFleetStats(
  reader: ScopedReader,
  hostScope: Scope,
  speed?: SpeedFigures
): ToolResult {
  const countedAt = reader.getCountedAt() ?? reader.getLastUpdated();

  // Null fleetStats = hub scope: per-airline breakdown — there is no
  // single-airline subfleet split, and the hub must never present one
  // airline's as its own.
  const fleetStats = reader.getFleetStats();
  if (!fleetStats) {
    const per = reader.getPerAirlineStats();
    const agg = aggregatePenetration(per);
    // A community guide lags installs, so its count is a floor.
    const floor = (a: { code: string }) => Boolean(AIRLINES[a.code]?.communitySource);
    const inScope = (a: { code: string }) =>
      AIRLINES[a.code]?.rollout.rosterIsProgramScope ?? false;
    const byType = (a: { code: string }) => {
      const cfg = AIRLINES[a.code];
      return cfg ? trackingMethod(cfg) === "type" : false;
    };
    const lines = per.map((a) => {
      const sourced = byType(a) ? byTypeSourced(a.code) : null;
      const count = byType(a)
        ? `${byTypeCount(a.starlink, heldBackCount(a.code))}${sourced ? `; ${sourced}` : ""}`
        : `${floor(a) ? "at least " : ""}${aircraftShare(a.starlink, a.total, inScope(a))}`;
      const line = `**${a.name}**: ${count}${a.phaseNote ? ` — ${a.phaseNote}` : ""}`;
      const chartLed = chartLedLine(a);
      return chartLed ? `${line}\n${chartLed}` : line;
    });
    // The total adds up only airlines counted on this site: one known by
    // aircraft type has a fleet-list sum, which is no count of installs.
    const split = splitByMethod(per);
    const leftOut = split.byType.map((b) => b.cfg.name);
    const total =
      leftOut.length > 0
        ? `**${listed(per.filter((a) => !byType(a)).map((a) => a.name))}, counted on this site**: ${per.some(floor) ? "at least " : ""}${aircraftShare(split.counted.starlink, split.counted.total, split.counted.rosterIsProgramScope)} have Starlink WiFi. Not in this total: ${listed(leftOut)}, ${BY_TYPE_METHOD} (below).`
        : `**All tracked airlines**: ${per.some(floor) ? "at least " : ""}${aircraftShare(agg.starlink, agg.total, per.every(inScope))} have Starlink WiFi`;
    const text = `Starlink Installation Progress (as of ${countedAt}):

${total}

${lines.join("\n")}`;
    return textResult(text);
  }

  // Single-airline scope: branding and rollout prose come from the registry
  // config — no airline literals (this text serves every /mcp host).
  const cfg = AIRLINES[reader.scope];
  if (!cfg) return scopeConfigError(reader.scope);
  const inScope = cfg.rollout.rosterIsProgramScope;
  const totalCount = reader.getTotalCount();
  const starlinkPlanes = reader.getStarlinkPlanes();
  const programme = reader.getProgrammeHeadline();
  const chartMainline = chartGroup(cfg, reader, "mainline");
  const subfleetLines = [
    fleetStats.express.total > 0
      ? `**Express (Regional) Fleet**: ${aircraftShare(fleetStats.express.starlink, fleetStats.express.total, inScope)}`
      : null,
    fleetStats.mainline.total > 0
      ? `**Mainline Fleet**: ${aircraftShare(fleetStats.mainline.starlink, fleetStats.mainline.total, inScope)}${chartMainline ? ` named by tail; ${cfg.shortName}'s own chart counts ${aircraftShare(chartMainline.equipped, chartMainline.total, true)} of its ${bandLabel(chartMainline.label)} group ${ownCountAsOf(chartMainline)}` : ""}`
      : null,
  ].filter((l) => l !== null);
  // A type the chart counts more of than we name: both, each said as whose.
  const gaps = programme?.chartGaps;
  const chartTypes = new Map((gaps?.types ?? []).map((t) => [t.family, t]));
  const typePhases = wifiPhaseFamilies(cfg.code);
  const familyLines = reader
    .getFleetPageData()
    .families.filter((f) => f.family !== "unknown")
    .map((f) => {
      if (f.outsideProgramme) return `- ${f.family}: ${f.outsideProgramme.label} (${f.total})`;
      // "0 of 7 (0%)" would read as a no.
      if (typePhases?.[f.family] === "unconfirmed")
        return `- ${f.family}: not confirmed either way`;
      const line = `- ${f.family}: ${f.starlink} of ${f.total} (${pctLabel(f.starlink, f.total)})`;
      const c = chartTypes.get(f.family);
      return c && gaps
        ? `${line} named by tail; ${cfg.shortName} counts ${c.connected} of its ${c.total} (${pctLabel(c.connected, c.total)}) ${ownCountAsOf(gaps)}`
        : line;
    });
  // A partnered programme (Alaska with Hawaiian's Airbus jets) headlines its
  // site with the wider count; both figures appear, each named, so an agent
  // quoting this never contradicts the site it points to. "The site's
  // headline" goes on whichever figure the home head leads with, read from
  // the same homeHeadline: where the airline's own chart leads, our count is
  // said as ours, never as the headline.
  const homeHead = programme
    ? homeHeadline(cfg, programme.equipped, programme.total, programme.airlineCount)
    : null;
  const chart = homeHead?.owner ? (programme?.airlineCount ?? null) : null;
  const chartLine = chart
    ? `**${cfg.shortName}'s own count (the site's headline)**: ${aircraftShare(chart.connected, chart.total, true)} have Starlink WiFi, per ${chart.sourceLabel} ${ownCountAsOf(chart)}, aircraft no source names by tail included`
    : null;
  // Over a by-type partner's aircraft the headline is two kinds of count, so
  // it is said as its parts, with no share of the whole.
  const headlineParts = programme && programmePartsText(cfg, programme);
  const ownLine = `${aircraftShare(starlinkPlanes.length, totalCount, inScope)} have Starlink WiFi`;
  const own = trackingMethod(cfg) === "type" ? airlineOwnCount(cfg.code) : null;
  const typed = trackingMethod(cfg) === "type" && !own ? airlineOwnTypeSum(cfg.code) : null;
  const sum = typed && chartLedTypeSum(typed);
  const split = countSplit(cfg, fleetStats);
  const text = [
    `${cfg.name} Starlink Installation Progress (as of ${countedAt}):`,
    chartLine,
    trackingMethod(cfg) === "type"
      ? `**Combined Fleet**: ${byTypeCount(starlinkPlanes.length, heldBackCount(cfg.code))}.${own ? `\n**The airline's own figure**: ${ownFigure(own)}` : sum ? `\n**Per-type counts on file**: ${typeSumLine(sum)}` : ""}`
      : programme
        ? `**${programme.noun} ${homeHead && !homeHead.owner ? "(the site's headline)" : `(by our count, by tail${headlineParts ? " and by type" : ""})`}**: ${
            headlineParts
              ? `${programme.equipped} of ${programme.total} on the fleet list, in two parts: ${headlineParts}`
              : `${aircraftShare(programme.equipped, programme.total, inScope)} have Starlink WiFi`
          }\n**${cfg.shortName}-operated only**: ${ownLine}`
        : `**Combined Fleet**: ${ownLine}`,
    split && `**How sure**: ${split} (listed with Starlink, not verified by our checks)`,
    subfleetLines.join("\n"),
    familyLines.length > 0 ? `**By Aircraft Type**:\n${familyLines.join("\n")}` : null,
    `**Rollout**: ${cfg.rollout.statusLabel} — ${cfg.rollout.phaseNote}`,
    freeTermsSentence(cfg.code),
    fleetSpeedLine(cfg, speed, hostScope),
  ]
    .filter(Boolean)
    .join("\n\n");

  return textResult(text);
}

function toolListStarlinkAircraft(
  reader: ScopedReader,
  args: { fleet?: unknown; limit?: unknown }
): ToolResult {
  const fleet = args.fleet === "express" || args.fleet === "mainline" ? args.fleet : undefined;
  const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(args.limit, 500) : 50;

  let planes = reader.getStarlinkPlanes();
  // Regional rows carry the operator's own label (AS stores "horizon"), so
  // "express" is everything that isn't mainline — the split get_fleet_stats uses.
  if (fleet) {
    planes = planes.filter((p) => (p.fleet === "mainline") === (fleet === "mainline"));
  }

  const total = planes.length;
  const shown = planes.slice(0, limit);
  // Every airline at once: aircraft of an airline known by aircraft type are
  // on the list, but never inside the count of Starlink-equipped aircraft.
  const airlineOfTail = reader.scope === "ALL" ? reader.getAirlineByTail() : {};
  const perAirline = new Map<string, number>();
  for (const p of planes) {
    const code = airlineOfTail[p.TailNumber];
    if (code) perAirline.set(code, (perAirline.get(code) ?? 0) + 1);
  }
  const split = splitByMethod(
    [...perAirline].map(([code, starlink]) => ({ code, starlink, total: 0 }))
  );
  const leftOut =
    split.byType.length > 0
      ? `plus ${listed(split.byType.map((b) => `${b.sum} ${b.cfg.shortName}`))} aircraft on the fleet list, ${BY_TYPE_METHOD}`
      : null;

  // Type-settled rows carry DateFound NULL by design — omit the clause rather
  // than render "first seen null".
  // The sheet's cells as stored: each kept to its own place on its own line.
  const unverified = reader.getUnverifiedTails();
  const likely = listOnlyOf(reader);
  const airlineOf = (tail: string) =>
    reader.scope === "ALL" ? airlineOfTail[tail] : (reader.scope as string);
  const doubt = (p: (typeof shown)[number]) =>
    unverified.has(p.TailNumber)
      ? "Probably (listed, not yet verified): "
      : likely(airlineOf(p.TailNumber), p.Aircraft)
        ? "Likely (listed, not confirmed): "
        : "";
  const lines = shown.map(
    (p) =>
      `${doubt(p)}${toolCell(p.TailNumber)} — ${toolCell(p.Aircraft || "") || "Unknown type"} (${toolCell(p.fleet)}, ${toolCell(p.OperatedBy)}${p.DateFound ? `, first seen ${toolCell(p.DateFound)}` : ""})`
  );

  const carrier =
    reader.scope === "ALL" ? "tracked airlines" : AIRLINES[reader.scope]?.name || reader.scope;
  const scopeCfg = reader.scope === "ALL" ? undefined : AIRLINES[reader.scope];
  // A by-type list is every aircraft of the finished types that isn't held
  // back, not checked tails.
  const noun =
    scopeCfg && trackingMethod(scopeCfg) === "type"
      ? `aircraft of ${byTypeSumBasis(scopeCfg.code)} (counted by aircraft type, not checked plane by plane)`
      : "Starlink-equipped aircraft";
  const header = leftOut
    ? `${split.counted.starlink} ${noun} ${fleet ? `in the ${countedNames(split)} ${fleet} fleet` : `(${countedNames(split)})`}, ${leftOut}`
    : fleet
      ? `${total} ${noun} in the ${carrier} ${fleet} fleet`
      : `${total} ${noun} (${carrier})`;

  const cut =
    shown.length < planes.length
      ? `\n\n${planes.length - shown.length} more are not shown: a tail missing from this list may still have Starlink.${planes.length > 500 ? " Ask for each fleet (express, mainline) with limit 500 to see them." : " Ask with a higher limit to see them."}`
      : "";
  return textResult(`${header} (showing ${shown.length}):\n\n${lines.join("\n")}${cut}`);
}

/**
 * The number a traveller books, never a raw callsign: rows are stored as FR24
 * reports them (SKW3490, ASA827 on a Hawaiian tail), which check_flight can't
 * take. Another carrier's own code resolves to that carrier (ASA827 → AS827);
 * a regional operator's code (OO/SKW) carries the row airline's marketing
 * number, the same equivalence UA's carrierPrefixes encode.
 */

// Past the ~48h schedule cache; only a bound, never a window the data fills.
const SEARCH_HORIZON_SEC = 14 * 86400;

/** "~16%", but a plain "0%": a hedge on zero reads as a maybe on a no. */
export function approxPct(p: number): string {
  const n = Number((p * 100).toFixed(0));
  return n === 0 ? "0%" : `~${n}%`;
}

/** A flight's number: odds once it has history, its fleet's share until then.
 * Odds take listedPct's edges, so the page's ">99%" is never a "~100%" here. */
const flightPct = (p: number, tracked: number) => (tracked > 0 ? approxProb(p) : approxFleetPct(p));

/** flightPct with no "~", for a planner leg or a listed flight: the percent
 * the flight's own answer prints, so one flight never carries two numbers.
 * Odds go through probLabel, as on the pages: ">99%" and "<1%", never a
 * rounded "100%" or "0%" that claims a certainty the history doesn't. */
export const listedPct = (p: number, tracked: number) =>
  tracked > 0 ? probLabel(p) : shareLabel(p);

/**
 * What a dated plan's nonstop figure rests on for its day, said beside it: an
 * assigned plane is what that date's flight page leads with. "" undated, and
 * where the day changes nothing.
 */
function nonstopDayNote(base: RouteBaseline): string {
  const day = base.on_date;
  if (!day) return "";
  switch (day.basis) {
    case "starlink":
      return `; on ${day.date} it is assigned to a verified Starlink aircraft — planes can be swapped`;
    case "no_starlink":
      return `; on ${day.date} our latest read has it on ${day.tail ?? "an aircraft"}, ${day.unconfirmed ? "listed with Starlink but not confirmed by our checks (don't count on it)" : "which has no Starlink"} — planes can be swapped`;
    case "unassigned":
      return `; no Starlink aircraft is assigned to it on ${day.date} so far`;
    case "projected":
      return `; odds for ${day.date}, with the Starlink installs expected by then`;
  }
}

/** The percent of a nonstop whose one flight has no history, else null: every
 * figure of such an option is that flight's fleet share. */
function unseenNonstop(it: {
  legs: ReadonlyArray<{ probability: number; n_observations: number }>;
}): string | null {
  const [leg] = it.legs;
  return it.legs.length === 1 && leg.n_observations === 0 ? shareLabel(leg.probability) : null;
}

/** Expected Starlink time for a share of `hours`, "0" when the share rounds to 0%. */
function approxShare(
  p: number,
  hours: number,
  fmt: (h: number) => string,
  expected = p * hours
): string {
  return approxPct(p) === "0%" ? "0" : `~${fmt(expected)}`;
}

function toolSearchStarlinkFlights(
  reader: ScopedReader,
  args: { origin?: unknown; destination?: unknown; limit?: unknown; date?: unknown }
): ToolResult {
  const limit = typeof args.limit === "number" && args.limit >= 1 ? Math.min(args.limit, 100) : 20;
  const sentDate = typeof args.date === "string" ? args.date.trim() : "";
  const read = sentDate ? readToolDate(sentDate) : null;
  if (read?.kind === "invalid") return invalidDateError(read);
  const airports = airportArgs("search_starlink_flights", args, "either");
  if ("content" in airports) return airports;
  const { origin, destination } = airports;
  if (origin && origin === destination) return sameAirportError(origin);
  // scopeCfg is null on the hub by design, not a config error.
  const pinnedCfg = scopeCfg(reader.scope);
  if (reader.scope !== "ALL" && !pinnedCfg) return scopeConfigError(reader.scope);

  const now = unixNow();
  // One entry per physical departure: a tail swap leaves the old row behind,
  // so the slot is claimed first and only then tested for Starlink.
  // The airport pairs of a city code, and calls until the next write, share
  // one read; a flight that has left since then is dropped after it.
  const allFuture = reader
    .untilWrite("searchSlots", () =>
      reader
        .getDepartureSlots({ from: now + 1, to: now + SEARCH_HORIZON_SEC, partners: true })
        .filter((f) => {
          const cfg = AIRLINES[f.airline];
          return f.equipped === 1 && !(cfg && isOperatorsOwnFlight(cfg, f.flight_number));
        })
    )
    .filter((f) => f.departure_time > now);

  // Data horizon from every equipped departure, before the route filter: an
  // empty route result stamped with now() would imply no forward data at all.
  const latestDeparture =
    allFuture.length > 0 ? allFuture[allFuture.length - 1].departure_time : now;
  const dataHorizon = new Date(latestDeparture * 1000).toISOString().slice(0, 10);

  let flights = allFuture;
  if (origin) flights = flights.filter((f) => f.departure_airport.toUpperCase() === origin);
  if (destination) flights = flights.filter((f) => f.arrival_airport.toUpperCase() === destination);

  // The day is each departure airport's own: an evening flight's UTC day is
  // already the next one.
  const dated = read ? datedAs(read, () => origin ?? null, "the departure airport") : null;
  noteDateLine(dated?.line ?? null);
  const localDay = (f: (typeof flights)[number]) =>
    airportLocalDate(f.departure_airport, f.departure_time) ??
    `${new Date(f.departure_time * 1000).toISOString().slice(0, 10)} UTC`;
  if (dated) flights = flights.filter((f) => localDay(f).startsWith(dated.date));
  // With no origin, "today" is the last place on Earth still on it, so a day is
  // past only once it is past everywhere.
  const today =
    airportLocalDate(origin ?? "", now) ??
    new Date((now - 12 * 3600) * 1000).toISOString().slice(0, 10);
  // One early assignment anywhere stretches dataHorizon over a day that is
  // hardly filled, so these days are told how planes are assigned instead.
  const unfilled = dated !== null && dated.date >= addDaysISO(today, 2);

  flights.sort((a, b) => a.departure_time - b.departure_time);
  const total = flights.length;
  const shown = flights.slice(0, limit);

  noteAnswer(total === 0 ? "empty" : "firm");
  // Qatar's route tools name aircraft types and no flight or odds; check_flight
  // answers by the type scheduled, or by the number's past types.
  const byNumber =
    reader.scope === "QR"
      ? `use check_flight with the QR flight number and the date: it answers by the aircraft type Qatar schedules, published ~${QATAR_PUBLISHED_DAYS_FORWARD} days ahead, and further out by the types the number has flown. If you have no flight number, ask for it: this server has no list of a route's flights and no odds by route`
      : null;
  const laterDays = byNumber
    ? `${byNumber}. An empty list here does NOT mean no Starlink.`
    : "use predict_route_starlink or plan_starlink_itinerary for probability-based planning instead — absence from this tool does NOT mean no Starlink.";
  // From an old schedule a count is a floor and an empty list says nothing:
  // the airport and route pages say when it was read, and so does this.
  const oldRead = reader.getOldScheduleRead(now);
  if (total === 0) {
    const when = dated ? `on ${dated.date}` : "in the next ~2 days";
    const routeDesc = origin && destination ? `${origin}→${destination}` : origin || destination;
    if (dated && dated.date < today) {
      return textResult(
        `${dated.date} is past, and this tool lists only flights still to leave, so it can't say which flights for ${routeDesc} had Starlink that day.`
      );
    }
    // Sending an airport the tracker has never met on to the route tools would
    // dead-end there, so it gets the reason in place of that advice.
    const unseen = pinnedCfg ? unseenAirports(pinnedCfg, reader, origin, destination) : [];
    if (pinnedCfg && unseen.length > 0) {
      return textResult(
        `No scheduled Starlink flights found for ${routeDesc} ${when}.\n\n${noFlightsOnRecordNote(pinnedCfg, unseen)}`
      );
    }
    if (unfilled) {
      return textResult(
        `No scheduled Starlink flights found yet for ${routeDesc} ${when}.\n\nNote: planes are assigned to flights only about two days ahead, so the list for ${dated.date} is incomplete or not published yet. For that day, ${laterDays}`
      );
    }
    if (oldRead) {
      return textResult(
        `${noScheduleNote(`${routeDesc} flights`, oldRead)} So this tool can't say whether any Starlink flights are scheduled ${when}. ${byNumber ? `For one flight, ${byNumber}` : "Use predict_route_starlink or plan_starlink_itinerary for the odds instead"}.`
      );
    }
    return textResult(
      `No scheduled Starlink flights found for ${routeDesc} ${when}.\n\nNote: this tool only sees published aircraft assignments through ~${dataHorizon}. If you need dates beyond that, ${laterDays}`
    );
  }

  // Hub rows span airlines — normalize each flight number under its OWN
  // carrier's config (never United's against another airline's rows).
  const listedOnly = reader.getUnverifiedTails();
  const likely = listOnlyOf(reader);
  const lines = shown.map((f) => {
    const rowCfg = pinnedCfg ?? AIRLINES[f.airline] ?? null;
    const probably = listedOnly.has(f.tail_number)
      ? ", probably: listed, not yet verified"
      : likely(f.airline, f.aircraft_type)
        ? doubtClause(likelyDoubt(f.airline, f, now))
        : "";
    const fn = rowCfg ? marketingFlightNumber(rowCfg, f.flight_number) : f.flight_number;
    const dep = new Date(f.departure_time * 1000).toISOString().slice(0, 16).replace("T", " ");
    return `${toolCell(fn)} ${toolCell(f.departure_airport)}→${toolCell(f.arrival_airport)} dep ${dep}Z (tail ${toolCell(f.tail_number)}${probably}), departure date ${localDay(f)}`;
  });

  const routeDesc = `${origin && destination ? `${origin}→${destination}` : origin || destination}${dated ? ` on ${dated.date}` : ""}`;
  const last = shown[shown.length - 1];
  const narrower = [
    dated ? null : "date (YYYY-MM-DD)",
    destination ? null : "a destination",
    origin ? null : "an origin",
    limit < 100 ? "a higher limit (100 at most)" : null,
  ].filter((w) => w !== null);
  const cut =
    total > shown.length
      ? `\n\nThis list stops at a departure on ${localDay(last)}; ${total - shown.length} later departures are not shown.${narrower.length > 0 ? ` To see them, pass any of: ${narrower.join(", ")}.` : ""}`
      : "";
  const reach = unfilled
    ? `Planes are assigned to flights only about two days ahead, so the list for ${dated.date} is still incomplete. For ${byNumber ? `that day, ${byNumber}` : "that day's odds, use predict_route_starlink or plan_starlink_itinerary"}.`
    : `Schedule data extends through ~${dataHorizon}. For dates beyond that, ${byNumber ?? "use predict_route_starlink or plan_starlink_itinerary"}.`;
  return textResult(
    `Found ${total} scheduled Starlink flight${total === 1 ? "" : "s"} for ${routeDesc}${unfilled ? " so far" : ""} (showing ${shown.length}):\n\n${lines.join("\n")}${cut}\n\nScheduled = the currently assigned aircraft is Starlink-equipped (verified or listed); an aircraft swap can still change it. ${oldRead ? `${datedCount("This list may be incomplete", oldRead)} ` : ""}${reach}`
  );
}

// ============================================================================
// JSON-RPC dispatch
// ============================================================================

/**
 * The airline as a whole, from the dated statements held (rollout-facts) and
 * nothing else. The hub answers for every airline it holds and lists them; a
 * single-airline server answers for its own, and names no other airline.
 * An ask that names nothing held is answered, never refused: registry
 * crawlers and odd input must not read as a broken tool, and nothing of the
 * ask's own text comes back.
 */
function toolGetAirlineStarlinkStatus(
  reader: ScopedReader,
  getReader: GetReader,
  args: Record<string, unknown>
): ToolResult {
  const raw = args.airline;
  const asked = typeof raw === "string" ? raw.trim() : raw;
  const none = asked === undefined || asked === null || asked === "";
  const match = typeof asked === "string" && asked ? resolveAirline(asked) : null;

  if (reader.scope === "ALL") {
    const stat = (code: string) => getReader(code as Scope).getPerAirlineStats()[0];
    if (none) return textResult(airlineListText(stat));
    if (!match) return notHeld(textResult(NOT_HELD_TEXT), raw);
    return textResult(airlineStatusText(match, { stat, fleetStatsCountsIt: hubCountsFleet }));
  }

  const cfg = scopeCfg(reader.scope);
  if (!cfg) return scopeConfigError(reader.scope);
  const own = factsForCode(cfg.code);
  const elsewhere = `Other airlines' Starlink status, each with dated sources, is at https://${SITES.airline.canonicalHost}/airlines, and this tool answers for them on https://${SITES.airline.canonicalHost}/mcp.`;
  if (!none && match?.entry !== own) {
    const text = `This server covers ${cfg.name} only. ${elsewhere}`;
    // Another airline we hold is demand for the hub's answer, counted like a
    // flight number this server doesn't cover. Anything else is just answered.
    return match ? toolError(text, "not_tracked") : notHeld(textResult(text), raw);
  }
  if (!own) {
    return textResult(`We hold no dated statement from ${cfg.name}. That is not a "no".`);
  }
  return textResult(
    airlineStatusText(
      { entry: own },
      { stat: () => reader.getPerAirlineStats()[0], fleetStatsCountsIt: () => true }
    )
  );
}

/** A status answer for an airline no entry holds: counted as `not_held` and
 * its name logged. The answer itself is unchanged. */
function notHeld(result: ToolResult, asked: unknown): ToolResult {
  toolErrorReasons.set(result, "not_held");
  noteAnswer("empty");
  return notedAsked(result, { kind: "status", name: asked });
}

function rpcError(id: string | number | null, code: number, message: string): JsonRpcError {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function rpcResult(id: string | number | null, result: unknown): JsonRpcSuccess {
  return { jsonrpc: "2.0", id, result };
}

function handleInitialize(
  reader: ScopedReader,
  scope: Scope,
  hostScope: Scope,
  id: string | number | null,
  params: Record<string, unknown> | undefined
): JsonRpcResponse {
  const clientVersion =
    typeof params?.protocolVersion === "string" ? params.protocolVersion : undefined;

  // Echo the client's version if we support it, else our preferred
  const protocolVersion =
    clientVersion && SUPPORTED_PROTOCOL_VERSIONS.includes(clientVersion)
      ? clientVersion
      : SUPPORTED_PROTOCOL_VERSIONS[0];

  const carrier = scopeLabel(scope);

  // Include LIVE fleet stats in instructions so the agent has accurate priors
  // and doesn't hallucinate about coverage levels. UA-specific fleet realities
  // only make sense for UA scope; for other single-airline scopes the
  // express/mainline split may be empty, and on the hub there is no split at
  // all (getFleetStats is null) — so omit it.
  let fleetParagraph = "";
  const fleetStats = reader.getFleetStats();
  if (fleetStats) {
    const { express, mainline } = fleetStats;
    const expressPct = pctLabel(express.starlink, express.total);
    const mainlinePct = pctLabel(mainline.starlink, mainline.total);
    // A share only where get_fleet_stats and the pages print one: a roster
    // that holds aircraft outside the programme (Hawaiian's 717s, Qatar's
    // narrowbodies) is no denominator, and a subfleet with no aircraft has
    // no share. This once told an agent "~60.1%" of a fleet the site counts
    // by type and gives no percent for.
    const inScope = AIRLINES[scope as AirlineCode]?.rollout.rosterIsProgramScope ?? false;
    const said = (s: { starlink: number; total: number }) =>
      denominatorIsPublishable(s.starlink, s.total, inScope);
    // Where the airline's own chart counts the mainline group, its share
    // leads, beside the tails we name: the share the flight answers use.
    const scopeCfg = AIRLINES[scope as AirlineCode];
    const chartMain = scopeCfg ? chartGroup(scopeCfg, reader, "mainline") : null;
    const lines = [
      said(mainline)
        ? chartMain && scopeCfg
          ? `• Mainline: ${pctLabel(chartMain.equipped, chartMain.total)} Starlink by ${scopeCfg.shortName}'s own chart (${formatFactDate(chartMain.asOf)}); ${mainlinePct} of the aircraft we name by tail`
          : `• Mainline: ${mainlinePct} Starlink`
        : null,
      said(express) ? `• Express/regional: ${expressPct} Starlink` : null,
    ].filter((l) => l !== null);
    fleetParagraph =
      scope === "UA"
        ? `Fleet reality (share of aircraft, not a flight's odds):\n• Express/regional (UA3000-6379): ${expressPct} Starlink\n• Mainline (UA1-2999, 737/787/etc): ${mainlinePct} Starlink\n\n`
        : lines.length > 0
          ? `Fleet reality (${carrier}):\n${lines.join("\n")}\n\n`
          : "";
  }

  const scopeNotice =
    scope === hostScope
      ? `Scope: ${carrier}.`
      : `Scope: ${carrier} (override of host default via ?scope=${scope}).`;

  const planner = scopeHasPlanner(scope);
  const hub = scope === "ALL";
  // The hub embeds the table too: its UA flight answers run on UA's planner.
  const embedsAlternatives = planner || hub;

  // The words the answers of this server open with.
  const certainty = hub
    ? '"Probably", "Likely", "Planned, not certain", "Maybe" and "Uncertain" are not a firm yes; "Not confirmed" and no data are not a no.'
    : planner
      ? '"Probably" and "Planned, not certain" are not a firm yes; "Not confirmed", "Not sure yet" and no data are not a no.'
      : `${scope === "QR" ? '"Maybe", "Likely" and "Uncertain" are not a firm yes, and "Unlikely" is not a firm no' : scope === "AS" ? '"Likely yes" and "Planned, not certain" are not a firm yes' : '"Likely yes" is not a firm yes'}; no data is not a no.`;

  const overrideOptions = VALID_SCOPES.filter((s) => s !== scope).join("|");
  const overrideHint = `To change scope, append \`?scope=${overrideOptions}\` to the connector URL.`;

  return rpcResult(id, {
    protocolVersion,
    capabilities: {
      tools: {},
    },
    serverInfo: mcpServerInfo(scope, hostScope),
    instructions: `${scopeTitle(scope)} Starlink tracker. ${scopeNotice} ${overrideHint}

${fleetParagraph}${
  embedsAlternatives
    ? `People who install this connector care about Starlink hours, but not at any cost. When presenting connections${hub ? " (only United answers have them)" : ""}, show each option's total time and stops next to the nonstop, and recommend a connection only when the extra time is modest for the Starlink gained. Compare coverage ratio (expected Starlink hours / flying hours), not leg percentages. Connections go by each flight's usual departure times, or that day's where we hold them — say they should be confirmed on the airline's site before booking.

`
    : ""
}Pass on an answer's own certainty: ${certainty}

Tool selection:
${planner ? "• Routing/tradeoff → plan_starlink_itinerary (multi-stop, coverage ratio)\n" : ""}• Specific flight number → ${scope === "QR" ? "check_flight at any date: the published aircraft type (~6 days), then the number's past types" : "check_flight (≤2 days out) or predict_flight_starlink (further out, pass date)"}
${hub ? HUB_LOOKUP_INSTRUCTION : ""}• Route without flight number → predict_route_starlink${planner ? "" : ` (${hub ? "compares airlines' nonstops" : scope === "QR" ? "no odds, only which types have Starlink" : "nonstop only, by aircraft type"}; plan_starlink_itinerary gives the same answer)`}
• search_starlink_flights = next ~2 days, published assignments only
• An airline as a whole (does it have Starlink, what it announced, who it is free for) → get_airline_starlink_status${
      embedsAlternatives
        ? `

⚠️ Low/no Starlink flight: when a ${hub ? "United " : ""}flight answer includes a markdown table of alternatives, RENDER THE TABLE — don't summarize it into prose, don't ask which segment, don't call another tool for more options, don't add "download offline" / "use legacy WiFi" / "mobile hotspot" tips (non-responsive — they asked for better FLIGHTS).

When a tool wraps content in <present_verbatim>...</present_verbatim>, copy that content into your response unchanged. This is a hard constraint, not a suggestion.`
        : ""
    }`,
  });
}

/** Who made a tool call, as the counter tags it: the agent's class, and the
 * key its minute is watched under for a sweep (null: not watched). */
interface McpCaller {
  clientClass: string;
  sweepKey: string | null;
}

const sweepWatch = createSweepWatch();

function recordMcpToolCall(
  tool: string,
  scope: Scope,
  outcome: "success" | "error" | "unknown_tool",
  startMs: number,
  caller: McpCaller,
  reason?: ToolErrorReason | "exception",
  more: { answer?: string; calledAs?: "listed" | "alias" | "unknown" } = {}
): void {
  // Bound the `tool` tag — /mcp is public and `params.name` is caller-controlled.
  const tags = {
    tool: TOOL_NAMES.includes(tool) ? tool : "unknown",
    airline: normalizeScopeTag(scope),
    outcome,
    reason: normalizeMcpErrorReason(reason),
    client_class: caller.clientClass,
  };
  // The counter alone carries the answer, the name's form and the probe word:
  // the duration distribution keeps its tags, so its series stay as many as
  // before. A watched caller's count may wait for its minute (mcp-probe.ts).
  const counterTags = {
    ...tags,
    answer: normalizeMcpAnswer(outcome === "success" ? more.answer : "refused"),
    called_as: normalizeMcpCalledAs(more.calledAs),
  };
  const countAs = (probe: ProbeKind) =>
    metrics.increment(COUNTERS.MCP_TOOL_CALL, { ...counterTags, probe: normalizeMcpProbe(probe) });
  if (outcome === "unknown_tool") countAs(isProbeToolName(tool) ? "name" : "none");
  else sweepWatch.count(caller.sweepKey, tags.tool, countAs);
  // unknown_tool durations are just switch overhead — meaningless distribution noise.
  if (outcome !== "unknown_tool") {
    metrics.distribution(DISTRIBUTIONS.MCP_TOOL_DURATION_MS, performance.now() - startMs, tags);
  }
}

/**
 * A route tool's live page, read from the same arguments the tool answered:
 * the planner's search for an itinerary, the route page for a pair's
 * flights. On the hub, a pair's flights are the hub's own pair page, across
 * airlines; it has no planner. A one-sided search has no pair page.
 */
function routeToolLivePage(
  tool: "predict_route_starlink" | "plan_starlink_itinerary" | "search_starlink_flights",
  reader: ScopedReader,
  getReader: GetReader,
  args: Record<string, unknown>,
  result: ToolResult
): LivePage | null {
  if (result.isError) return null;
  const airports = airportArgs(tool, args, "either");
  if ("content" in airports || !airports.origin || !airports.destination) return null;
  if (reader.scope === "ALL") {
    return tool === "plan_starlink_itinerary"
      ? null
      : hubRouteLivePage(
          (code) => getReader(code as Scope),
          airports.origin.toUpperCase(),
          airports.destination.toUpperCase()
        );
  }
  const cfg = scopeCfg(reader.scope);
  if (!cfg) return null;
  if (tool === "plan_starlink_itinerary") {
    const read = typeof args.date === "string" ? readToolDate(args.date) : null;
    const date =
      read && read.kind !== "invalid"
        ? datedAs(read, () => airports.origin ?? null, "the origin").date
        : null;
    return plannerLivePage(cfg, reader, airports.origin, airports.destination, date);
  }
  return routeLivePage(cfg, reader, airports.origin, airports.destination);
}

function recordAskedAirline(result: ToolResult, scope: Scope, clientClass: string): void {
  const asked = askedAirlines.get(result);
  if (!asked) return;
  const by = askedByMcp(clientClass);
  if (asked.kind === "flight") {
    recordUntrackedLookup(asked.flightNumber, "mcp", scope, by);
  } else {
    logAskedAirline({
      kind: "status",
      name: askedAirlineName(asked.name),
      route: "mcp",
      site: scope,
      by,
    });
  }
}

const ROUTE_TOOLS = new Set([
  "predict_route_starlink",
  "plan_starlink_itinerary",
  "search_starlink_flights",
]);

// Every airport pair of two three-airport cities is nine full answers; past
// this many the rest are named, not answered.
const CITY_PAIRS_MAX = 6;

// Most telling first: the call's answer word is the best any pair gave.
const ANSWER_RANK = ["firm", "estimate", "fleet_guess", "unknown", "empty", "refused", "none"];

/**
 * A route tool sent a city code ("NYC") where an airport goes, answered for
 * each of the city's airports that the airline has flights on record at, one
 * section per airport pair, each the tool's own answer for that pair. Null
 * when no end is such a code, or none of its airports has the airline's
 * flights: that call is answered as before. A code the airline itself has
 * flights on record at is an airport, never a city.
 */
async function cityCodeAnswer(
  reader: ScopedReader,
  getReader: GetReader,
  args: Record<string, unknown>,
  run: (args: Record<string, unknown>) => Promise<ToolResult>
): Promise<ToolResult | null> {
  const cfg = scopeCfg(reader.scope);
  // The hub has no airline of its own: an airport counts when any airline
  // its tools answer for has flights on record there.
  const carriers = cfg
    ? [{ cfg, reader }]
    : mcpScopeAirlines().map((c) => ({ cfg: c, reader: getReader(c.code) }));
  const served = (airport: string) =>
    carriers.some((c) =>
      c.reader.airlineServesAirports([c.cfg.iata, c.cfg.icao, ...c.cfg.carrierPrefixes], airport)
    );
  const cities: Partial<Record<AirportKey, { code: string; airports: string[] }>> = {};
  for (const key of AIRPORT_KEYS) {
    const airports = cityCodeAirports(args[key])?.filter(served) ?? [];
    if (airports.length === 0) continue;
    // cityCodeAirports read it, so it is three letters.
    const code = String(args[key]).trim().toUpperCase();
    if (!served(code)) cities[key] = { code, airports };
  }
  if (!cities.origin && !cities.destination) return null;
  // NYC to NYC is the same place, refused as such.
  if (cities.origin?.code === cities.destination?.code) return null;

  // The end that isn't a city goes on as sent, so a bad value gets the
  // tool's own error; a city airport it names ("NYC" to "jfk") is skipped.
  const ends = (key: AirportKey): unknown[] => cities[key]?.airports ?? [args[key]];
  const asCode = (end: unknown) => (typeof end === "string" ? normalizeAirportCode(end) : null);
  const pairs = ends("origin").flatMap((origin) =>
    ends("destination")
      .filter((destination) => !asCode(origin) || asCode(origin) !== asCode(destination))
      .map((destination) => ({ origin, destination }))
  );
  if (pairs.length === 0) return null;

  // Each pair runs with notes of its own: the call then records as one call.
  const parts: (PartNotes<ToolResult> & { title: string })[] = [];
  for (const pair of pairs.slice(0, CITY_PAIRS_MAX)) {
    const part = await withPartNotes(() => run({ ...args, ...pair }));
    // A bad date or limit is wrong for every pair alike: one error says it.
    if (part.value.isError) {
      sendAsCall(part, [part]);
      return part.value;
    }
    const [o, d] = [asCode(pair.origin), asCode(pair.destination)];
    parts.push({ ...part, title: o && d ? `${o} → ${d}` : o ? `From ${o}` : `To ${d}` });
  }
  // The call's lookup counts once, as its most telling pair's, with the best
  // answer word any pair gave; each pair shows its own flights, so every
  // pair's prediction points are sent.
  const rank = (p: { answer?: string }) =>
    p.answer ? ANSWER_RANK.indexOf(p.answer) >>> 0 : Number.POSITIVE_INFINITY;
  sendAsCall(
    parts.reduce((best, p) => (rank(p) < rank(best) ? p : best)),
    parts
  );
  // A date line that holds for every pair opens the answer; pairs that read
  // the date at different airports each open their own section with theirs.
  const oneDateLine = parts.every((p) => p.dateLine === parts[0].dateLine);
  noteDateLine(oneDateLine ? (parts[0].dateLine ?? null) : null);
  const sections = parts.map((p) => {
    const text = p.value.content.map((c) => c.text).join("\n\n");
    const dated = !oneDateLine && p.dateLine ? `${p.dateLine}\n\n${text}` : text;
    return `### ${p.title}\n\n${dated}`;
  });

  const where = cfg ? ` with ${cfg.name} flights on record` : "";
  const read = Object.values(cities)
    .map(
      (c) =>
        `${c.code} is a city code, not an airport; its airports${where}: ${c.airports.join(", ")}.`
    )
    .join(" ");
  const left = pairs
    .slice(CITY_PAIRS_MAX)
    .map((p) => [asCode(p.origin), asCode(p.destination)].filter(Boolean).join(" → "));
  // Said before the sections, so the answer still ends on a live page line.
  const skipped =
    left.length > 0
      ? ` Not answered here, to keep this short: ${left.join(", ")}; ask for one by its airport codes.`
      : "";
  return textResult(
    `${read} Each airport pair is answered below.${skipped}\n\n${sections.join("\n\n---\n\n")}`
  );
}

/** One part's held lookup and answer word, sent on as the whole call's, then
 * the per-flight points of every part the answer shows. */
function sendAsCall(lead: PartNotes<unknown>, shown: PartNotes<unknown>[]): void {
  for (const record of lead.held) record();
  if (lead.answer) noteAnswer(lead.answer);
  for (const part of shown) for (const record of part.shown) record();
}

async function runTool(
  tool: string,
  reader: ScopedReader,
  getReader: GetReader,
  args: Record<string, unknown>,
  hostScope: Scope,
  speed?: SpeedFigures
): Promise<ToolResult> {
  if (ROUTE_TOOLS.has(tool)) {
    const city = await cityCodeAnswer(reader, getReader, args, (pair) =>
      runTool(tool, reader, getReader, pair, hostScope, speed)
    );
    if (city) return city;
  }
  switch (tool) {
    case "check_flight": {
      const answer = await toolCheckFlight(reader, getReader, args);
      return endWithLivePage(withRetiredNumberNote(answer, reader, args), livePages.get(answer));
    }
    case "predict_flight_starlink": {
      const answer = await toolPredictFlightStarlink(reader, getReader, args);
      return endWithLivePage(withRetiredNumberNote(answer, reader, args), livePages.get(answer));
    }
    case "predict_route_starlink":
      // A memo of its own: the app gives one to a GET only, and an MCP call is a POST.
      return withRequestMemo(() => {
        const answer = toolPredictRouteStarlink(reader, getReader, args);
        return endWithLivePage(answer, routeToolLivePage(tool, reader, getReader, args, answer));
      });
    case "plan_starlink_itinerary": {
      const answer = toolPlanStarlinkItinerary(reader, getReader, args);
      return endWithLivePage(answer, routeToolLivePage(tool, reader, getReader, args, answer));
    }
    case "get_fleet_stats":
      return toolGetFleetStats(reader, hostScope, speed);
    case "list_starlink_aircraft":
      return toolListStarlinkAircraft(reader, args);
    case "search_starlink_flights": {
      const answer = toolSearchStarlinkFlights(reader, args);
      return endWithLivePage(answer, routeToolLivePage(tool, reader, getReader, args, answer));
    }
    case "get_airline_starlink_status":
      return toolGetAirlineStarlinkStatus(reader, getReader, args);
    default:
      throw new Error(`runTool: ${tool} is listed but has no case`);
  }
}

async function handleToolsCall(
  reader: ScopedReader,
  getReader: GetReader,
  scope: Scope,
  hostScope: Scope,
  id: string | number | null,
  params: Record<string, unknown> | undefined,
  caller: McpCaller,
  speed?: SpeedFigures
): Promise<JsonRpcResponse> {
  const clientClass = caller.clientClass;
  const toolName = typeof params?.name === "string" ? params.name : undefined;
  const args = (params?.arguments as Record<string, unknown>) || {};

  if (!toolName) {
    return rpcError(id, -32602, "Missing required param: name");
  }

  const startMs = performance.now();
  const listed = TOOL_NAMES.includes(toolName);
  const tool = listed ? toolName : aliasedToolName(toolName, TOOL_NAMES);
  if (!tool) {
    recordMcpToolCall(toolName, scope, "unknown_tool", startMs, caller, undefined, {
      calledAs: "unknown",
    });
    const suggestion = suggestTool(toolName);
    logUnlistedToolName({
      name: toolName,
      as: null,
      suggested: suggestion,
      site: scope,
      client_class: clientClass,
    });
    const hint = suggestion ? ` Did you mean "${suggestion}"?` : "";
    return rpcError(
      id,
      -32602,
      `Unknown tool "${toolName}".${hint} Available tools: ${TOOL_NAMES.join(", ")}.`
    );
  }
  // A name the client prefixed or spelled its own way is answered as the tool
  // it plainly names, and logged so the names in use can be read.
  if (!listed) {
    logUnlistedToolName({
      name: toolName,
      as: tool,
      suggested: null,
      site: scope,
      client_class: clientClass,
    });
  }
  const calledAs = listed ? "listed" : "alias";

  let result: ToolResult;
  let answer: string | undefined;
  try {
    const call = await withCallNotes(() =>
      runTool(tool, reader, getReader, args, hostScope, speed)
    );
    result = withDateLine(call.value, call.dateLine);
    answer = call.answer;
  } catch (err) {
    recordMcpToolCall(tool, scope, "error", startMs, caller, "exception", { calledAs });
    throw err;
  }

  recordMcpToolCall(
    tool,
    scope,
    result.isError ? "error" : "success",
    startMs,
    caller,
    toolErrorReasons.get(result),
    { answer, calledAs }
  );
  recordAskedAirline(result, scope, clientClass);
  return rpcResult(id, result);
}

async function dispatch(
  reader: ScopedReader,
  getReader: GetReader,
  scope: Scope,
  hostScope: Scope,
  msg: JsonRpcRequest,
  caller: McpCaller,
  speed?: SpeedFigures
): Promise<JsonRpcResponse | null> {
  const id = msg.id ?? null;
  const isNotification = msg.id === undefined;

  switch (msg.method) {
    case "initialize":
      return handleInitialize(reader, scope, hostScope, id, msg.params);
    case "notifications/initialized":
      return null;
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: buildTools(scope) });
    case "tools/call":
      return handleToolsCall(reader, getReader, scope, hostScope, id, msg.params, caller, speed);
    default:
      if (isNotification) return null;
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

// ============================================================================
// HTTP handler
// ============================================================================

/**
 * Handle an incoming MCP HTTP request.
 * Mount this at a single path (e.g. /mcp) in your Bun.serve router.
 *
 * @param hostScope The scope derived from the host header (UA, HA, AS, QR, ALL).
 * @param getReader Factory minting a reader for any scope; used to honor
 *                  `?scope=` overrides without bypassing the dispatcher's
 *                  scoping guarantees.
 */
export async function handleMcpRequest(
  req: Request,
  hostScope: Scope,
  getReader: (scope: Scope) => ScopedReader,
  analytics: AnalyticsConfig | null = DEFAULT_ANALYTICS,
  callerIp?: string,
  /** Our passengers' speed figures; absent, the speed passage uses published ones. */
  speed?: SpeedFigures
): Promise<Response> {
  // Stateless and tools-only: no SSE stream to open on GET, no session to end
  // on DELETE. POST is the whole protocol.
  if (req.method !== "POST") return mcpMethodNotAllowed();

  const contentType = req.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    return jsonRpc(rpcError(null, -32700, "Content-Type must be application/json"), 415);
  }

  let msg: JsonRpcRequest;
  try {
    msg = await req.json();
  } catch {
    return jsonRpc(rpcError(null, -32700, "Parse error: invalid JSON"), 400);
  }

  if (msg === null) {
    return jsonRpc(rpcError(null, -32600, "Invalid Request: not JSON-RPC 2.0"), 400);
  }
  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return jsonRpc(rpcError(msg.id ?? null, -32600, "Invalid Request: not JSON-RPC 2.0"), 400);
  }

  const { scope } = resolveScope(req, hostScope);
  const reader = getReader(scope);

  const clientClass = classifyMcpClient(req.headers.get("user-agent"));
  const caller = { clientClass, sweepKey: sweepCallerKey(callerIp, scope, clientClass) };

  let response: JsonRpcResponse | null;
  try {
    response = await dispatch(reader, getReader, scope, hostScope, msg, caller, speed);
  } catch (err) {
    // The detail stays in the log: an exception message can carry SQL or paths.
    logError(`MCP handler error in ${msg.method}`, err);
    response = rpcError(msg.id ?? null, -32603, "Internal error");
  }

  // Only tool calls are real use: hosted connectors re-run the handshake
  // every few minutes without ever calling a tool, which swamped the goal.
  if (msg.method === "tools/call") {
    const toolName = typeof msg.params?.name === "string" ? msg.params.name : "unknown";
    trackMcpEvent(req, analytics, { method: "tools/call", tool: toolName }, callerIp);
  }

  return response === null ? jsonRpc(null, 202) : jsonRpc(response);
}
