/**
 * Airline-scoped data access. Minted per-scope; consumers receive ONLY this
 * reader, never the raw Database. Every method has the airline filter baked
 * in, so a UA-host request cannot see HA/QR rows even if a caller forgets to
 * filter. Lives in database/ so api/, scripts/, and server/ can all depend on
 * it without crossing into the HTTP layer.
 */

import type { Database } from "bun:sqlite";
import {
  AIRLINES,
  type AirlineCode,
  airlineHomeUrl,
  publicAirlines,
  uiAccent,
  verifierReadsWifi,
  withOperatingPartners,
} from "../airlines/registry";
import type {
  Aircraft,
  AircraftTypePageData,
  AirportDepartures,
  FirstFlight,
  FleetDiscoveryStats,
  FleetPageData,
  FleetStats,
  Flight,
  LikelyShopExitRow,
  PerAirlineStat,
  RecentInstall,
  ReportedInstall,
  RouteSchedule,
  UnconfirmedListing,
} from "../types";
import type { ClosedYear } from "../utils/closed-years";
import type { DayCount } from "../utils/day-counts";
import { lruCache, memo } from "../utils/ttl-cache";
import type { YearClose, YearPlane } from "../utils/year-account";
import {
  type AdsbFlightDraw,
  getAdsbFlightDraws,
  getAdsbFlightDrawsFor,
  starlinkDrawOnPair,
} from "./adsb-flight-draws";
import {
  type AirlineTypeCount,
  airlineOperatedChartCount,
  airlineTypeCount,
  leftOutTypeCount,
  namedOfType,
  programmeHeadlineWithChart,
  storedChartReadings,
} from "./airline-count";
import {
  type AirportDayCount,
  type AirportDepartureRow,
  type AirportHistory,
  airportHasData,
  getAirportDayCounts,
  getAirportHistory,
  getAirportStarlinkDepartures,
  getStarlinkDeparturesLeft,
} from "./airports";
import {
  type AssignmentLogRow,
  type DepartureReading,
  type HeldFlightNumbers,
  type HeldLegDay,
  type LoggedAircraft,
  type LoggedDepartureRow,
  type LoggedDepartureTime,
  type LoggedLeaving,
  type ResolvedLeg,
  type ReturnedDeparture,
  type SameDayAlternativeRow,
  type SameDayAlternativesQuery,
  type SightedAircraft,
  getAssignmentHistory,
  getFlaggedLogRows,
  getFlownAssignmentHistory,
  getHeldFlightNumbers,
  getHeldLegDays,
  getListedSightings,
  getListedSightingsBetween,
  getListedSince,
  getLoggedAircraft,
  getLoggedDepartureTimes,
  getLoggedDepartures,
  getOldestAssignmentDate,
  getSameDayStarlinkAlternatives,
  getSightedAircraft,
  hasUnreadAircraft,
  isKnownFlightNumber,
  logResolvedAssignments,
  noteUnreadAircraft,
  tailStarlinkFlag,
  wasDepartureReturned,
  withdrawUnreturnedSightings,
} from "./assignment-log";
import {
  type CancelledDeparture,
  type LookedUpDeparture,
  getCancellationChanges,
  getCancelledBetween,
  getCancelledDepartures,
  noteLookupCancellations,
} from "./cancelled-departures";
import { getCountReadAt, getCountedAt, getListQuietSince } from "./count-date";
import {
  type DepartureSlot,
  type DepartureSlotQuery,
  type DirectRouteEdge,
  type FleetGuideTail,
  type FleetRosterEntry,
  type FlightAssignmentRow,
  type FlightHistorySummary,
  type FlightRoutePair,
  type HubAirlineStat,
  type ListedPlane,
  type PopularFlight,
  type QatarHistoryRow,
  type QatarScheduleRow,
  type RouteDepartureRow,
  type RouteEntryRow,
  type RouteFlightNumbers,
  type RouteFlightRow,
  type RouteGraphEdge,
  type RouteGraphSighting,
  type RouteSummary,
  type SitemapFlight,
  type SitemapRoute,
  type StarlinkEdgeRow,
  type SubfleetPenetration,
  type TypeProgress,
  type TypeRuleCount,
  type UnequippedAssignment,
  type VerificationObservation,
  type VerificationSource,
  type WifiConsensus,
  type WifiMismatch,
  airlineServedAirports,
  airlineServesAirports,
  cacheFlightRoute,
  computeWifiConsensus,
  countStarlinkPlanes,
  flightNumberHasData,
  getAircraftTypeGate,
  getAircraftTypePageData,
  getAirlineByTail,
  getAirportDepartures,
  getCachedFlightRoutes,
  getConfirmedFleetTails,
  getDailyInstalls,
  getDepartureSlots,
  getDirectRouteEdge,
  getFirstFlights,
  getFleetAnchors,
  getFleetDiscoveryStats,
  getFleetEntryByTail,
  getFleetGuideTails,
  getFleetPageData,
  getFleetRoster,
  getFleetStats,
  getFlightAssignments,
  getFlightHistorySummary,
  getFlightRoutePairs,
  getHubStats,
  getInstallDayCounts,
  getLastCensusMonth,
  getLastUpdated,
  getLikelyShopExits,
  getListedNotCounted,
  getListedTierTails,
  getMeta,
  getNewestScheduleWrite,
  getObservationAnchor,
  getOddsRoster,
  getPendingFleetTails,
  getPopularFlights,
  getQatarEquipmentHistory,
  getQatarEquipmentHistoryByWindow,
  getQatarFetchCoverage,
  getQatarHistoryRoutes,
  getQatarScheduleByFlight,
  getQatarScheduleByRoute,
  getQatarScheduleStats,
  getRankedStarlinkRoutePairs,
  getRecentInstalls,
  getReportedInstalls,
  getReportedPanel,
  getRouteDepartures,
  getRouteFlightNumbers,
  getRouteFlights,
  getRouteGraphEdges,
  getRouteGraphSightings,
  getRouteNetworkRows,
  getRouteStarlinkSchedule,
  getRouteSummary,
  getRoutesForFlightVariants,
  getServedRoutePairs,
  getSheetListedTails,
  getSitemapFlights,
  getSitemapRoutes,
  getStarlinkEdgeRows,
  getStarlinkPlaneByTail,
  getStarlinkPlanes,
  getSubfleetPenetration,
  getSubfleetTails,
  getTotalCount,
  getTypeProgress,
  getUnconfirmedListing,
  getUnequippedAssignments,
  getUnreadUntypedTails,
  getUpcomingFlights,
  getVerificationObservations,
  getVerificationSummary,
  getWifiMismatches,
  isRosterLapTail,
  leftOutOfRouteCensus,
  requeueNamedTail,
  routeHasData,
  routeIsRecent,
  typeRuleCounts,
  unfinishedRuleTypes,
  warmFleetPageData,
  warmPopularFlights,
} from "./database";
import { getDayCounts } from "./day-counts";
import { isThinFlightPage, thinFlightPages } from "./flight-answers";
import { lastFlightNumberRecord } from "./flight-number-records";
import type { InstallDayCount } from "./install-days";
import { noteLeftDepartures } from "./left-departures";
import {
  type AirlineOutlook,
  ROUTE_DEPARTURES_PLACED_BY_PAIR,
  type RouteOutlookResult,
  airlineOutlook,
  hasBacktestedOutlook,
  listingTimes,
  routeOutlookFor,
} from "./outlook";
import { type OutsideOperator, getOutsideOperators } from "./outside-operators";
import type { ProgrammeHeadline } from "./roster";
import {
  type KeptFlightLeg,
  type PastLeg,
  type RouteFlightLeg,
  getAllFlightLegs,
  getFlightLegsOn,
  getFlownRouteNumbers,
  getKeptFlightLegs,
  getPastFlightLegs,
  getRouteFlightLegs,
  getStarlinkPairDates,
  getSupersededFutureLegs,
} from "./route-flights";
import { getRouteFlightLastSeen } from "./route-history";
import { getOldScheduleRead, todayHasGap } from "./schedule-age";
import { capToQuietSources, readSourceState } from "./source-health";
import { unixNow } from "./sql/windows";
import type { StoredChart } from "./stored-chart";
import {
  type TailDepartures,
  type TailFlight,
  type TailIndexEntry,
  type TailRecord,
  getAwaitingVerification,
  getLastAttempts,
  getLastCheckTimes,
  getListedCheckFlightStates,
  getTailDepartures,
  getTailIndex,
  getTailRecentFlights,
  getTailRecord,
  getTailUpcomingFlights,
  resolveShip,
  resolveTail,
} from "./tails";
import { untilWrite } from "./until-write";
import {
  type MonthListings,
  closedYears,
  dailyInstalls,
  getYearClose,
  monthListings,
  yearPlanes,
} from "./year-close";

export type { Database };

/**
 * The 48h departure aggregates rebuild the whole slot table (~15ms for UA on
 * production data) and back the homepage, /routes and the planner hub. The
 * schedule refreshes every 22.5s per tail, so a minute of staleness is
 * invisible and keeps the build off the request path.
 */
const DEPARTURE_AGGREGATE_MEMO = { ttlSec: 60, maxEntries: 64 };

/**
 * The airport history joins a week of the assignment log to departure_log for
 * every airport at once. It moves by a few departures an hour, and the airport
 * pages' index rule should not flip between two requests a minute apart.
 */
const AIRPORT_HISTORY_MEMO = { ttlSec: 900, maxEntries: 1 };
// Install dates move with the hourly scrape, a month's share with the 5-minute
// sweep; neither changes a sentence inside a quarter of an hour. The route
// cache is keyed by a caller's URL, so it has a hard ceiling.
const OUTLOOK_MEMO = { ttlSec: 900, maxEntries: 1 };
const ROUTE_OUTLOOK_CACHE = { ttlSec: 900, maxEntries: 512 };

export type Scope = AirlineCode | "ALL";

/** Which of a homepage's reads its site draws (warmHomeReads). */
export interface HomeWarmReads {
  withinSec: number;
  /** The getRankedStarlinkRoutePairs(0, n) home asks for, if it draws them. */
  rankedRoutes?: number;
  /** /fleet's programme rows, for the by-type block and the in-air line. */
  fleet?: boolean;
  popularFlights?: boolean;
  /** The airport index rule home's airport links read. */
  airportHistory?: boolean;
}

export interface ScopedReader {
  readonly scope: Scope;
  /** Airline codes covered by this reader (single-element for per-airline hosts, enabled set for hub). */
  readonly airlines: readonly AirlineCode[];
  getStarlinkPlanes(): Aircraft[];
  /** Counted tails in the tier rule's "listed" tier (no settled Starlink reading of ours). */
  getListedTierTails(): string[];
  /** Those of them whose answer is "Probably": only where our own checks could
   * have read Starlink on the plane (verifierReadsWifi). */
  getUnverifiedTails(): ReadonlySet<string>;
  /** Equipped-tail count without hydrating the roster — for callers that only
   * wanted `.length` (the install/badge gates, on every HTML render). */
  countStarlinkPlanes(): number;
  getAirlineByTail(): Record<string, string>;
  getRecentInstalls(limit?: number, perAirlineCap?: number, settlesFrom?: number): RecentInstall[];
  /** getRecentInstalls' rows counted per airline and found day (install-days.ts). */
  getInstallDayCounts(): InstallDayCount[];
  /** What a month's account (YYYY-MM) is read from: a closed year's own copy, or today's list. */
  getMonthListings(month: string): MonthListings;
  /** The years that are over and read from their copy, oldest first (utils/closed-years.ts). */
  getClosedYears(): ClosedYear[];
  /** Sheet listings our check has not confirmed; disjoint from getRecentInstalls. */
  getReportedInstalls(limit?: number): ReportedInstall[];
  /** Every sheet-listed tail no count includes, with its reason; no log window. */
  getListedNotCounted(): ReportedInstall[];
  /** What the sheets say of `tail` where the plane's own page says "Not
   * confirmed" or "Not verified yet"; a flight assigned it then says "Not
   * confirmed". Else null. */
  getUnconfirmedListing(tail: string, now?: number): UnconfirmedListing | null;
  /** getListedNotCounted for /newly-equipped: the planes on their first day first. */
  getReportedPanel(): ReportedInstall[];
  /** United planes seen leaving a fit line that no list names yet; never counted. */
  getLikelyShopExits(): LikelyShopExitRow[];
  /** First observed post-install revenue departures for the given tails (sparse). */
  getFirstFlights(tails: readonly string[]): FirstFlight[];
  /** Organic installs per calendar day (labelled bulk seeds excluded), ascending;
   * a closed year's days are its copy's. */
  getDailyInstalls(): { day: string; installs: number }[];
  /** This airline's stored count for each UTC day (equipped_by_day), oldest
   * first; empty on the hub, where no one count is stored. */
  getDayCounts(): DayCount[];
  /** The equipped list as a year page reads it (database/year-close.ts). */
  getYearPlanes(): YearPlane[];
  /** The list stored as `year` closed; null while there is none. */
  getYearClose(year: number): YearClose | null;
  getPerAirlineStats(): PerAirlineStat[];
  getUpcomingFlights(tailNumber?: string): Flight[];
  /** Per-airline subfleet split; null on the hub (no cross-airline aggregate exists). */
  getFleetStats(): FleetStats | null;
  /** Typed airframe roster; empty on the hub (no cross-airline roster exists). */
  getFleetRoster(): FleetRosterEntry[];
  /** getFleetRoster plus the tails whose type we don't hold, for the odds. */
  getOddsRoster(): FleetRosterEntry[];
  /** Tails with no type held and no reading of their Wi-Fi: "Not confirmed". */
  getUnreadUntypedTails(): ReadonlySet<string>;
  /** Numbers that only an operator outside the programme flies; empty on the hub. */
  getOutsideOperators(): ReadonlyMap<string, OutsideOperator>;
  getTotalCount(): number;
  getLastUpdated(): string;
  /** Raw lastUpdated stamp — null when never stamped. getLastUpdated's now()
   * fallback is fine for display copy but would let sitemaps stamp request
   * time; freshness surfaces must use this and omit the field when null. */
  getLastUpdatedRaw(): string | null;
  /** The same stamp, not held back by a quiet source: only for a sentence that
   * names the job it dates ("We last read the community spreadsheet on"). */
  getOwnStamp(): string | null;
  /** When the airline's site last gave a check of ours a Wi-Fi reading. Only
   * united.com shows us one, and its health record counts nothing else as a
   * success (applyUnitedObservation): a refusal, an error or a page without a
   * provider leaves the time where it was. Null everywhere else. */
  getSiteAnsweredAt(): string | null;
  /** When the schedule this scope's flight pages list was last written: the
   * newest upcoming_flights write, held back while the schedule's own source is
   * quiet. Null while no flights are held. lastUpdated has one owning pipeline
   * per airline and for most it is not the flight updater, so a page that
   * lists flights dates itself with this, never with that. */
  getScheduleUpdatedRaw(): string | null;
  /** The date that stands beside this scope's count of Starlink planes, and
   * the site's data date wherever a page, a feed or a picture gives one
   * (count-date.ts). lastUpdated is held back while any source is quiet; the
   * count isn't, so the two can differ. Null when never stamped. */
  getCountedAt(): string | null;
  /** The same date not held back by a quiet list, for an answer that quotes no
   * count (getCountReadAt). */
  getCountReadAt(): string | null;
  /** The last day one airline's list or count grew, once it has gone quiet
   * (getListQuietSince); null otherwise, and on the hub. */
  getListQuietSince(): string | null;
  /** The newest upcoming_flights write itself, epoch seconds, not held back
   * by any other source: whether the schedule is still being written. */
  getNewestScheduleWrite(): number | null;
  /** Flight permalinks worth advertising, with real per-flight lastmod; empty on the hub (permalinks are tenant pages). */
  getSitemapFlights(): SitemapFlight[];
  /** Flight pages that drew on nothing of their own for a whole wait
   * (flight-answers.ts): out of the sitemap. Empty on the hub. */
  getThinFlightPages(): Set<string>;
  /** getThinFlightPages for one flight. */
  isThinFlightPage(flightNumber: string): boolean;
  /** Most-observed flight numbers for "popular flights" link blocks; empty on the hub (permalinks are tenant pages). */
  getPopularFlights(limit?: number): PopularFlight[];
  /** Officially-reported fleet/Starlink figures (SEC filings) for this scope. */
  getFleetAnchors(): ReturnType<typeof getFleetAnchors>;
  /** Route permalinks worth advertising, with real per-route lastmod; empty on the hub (route pages are tenant pages). */
  getSitemapRoutes(): SitemapRoute[];
  /** Meta keys are namespaced per-airline; null on the hub (no single namespace). */
  getMeta(key: string): string | null;
  /** Check-flight assignments without the verified_wifi filter (the core classifies tiers).
   * The one read that also spans operatingPartners (AS numbers on HA metal). */
  getFlightAssignments(
    variants: string[],
    startOfDay: number,
    endOfDay: number
  ): FlightAssignmentRow[];
  /** Assigned tails that are on the roster but not equipped (community-source
   * airlines name them instead of discarding them). */
  getUnequippedAssignments(
    variants: readonly string[],
    startOfDay: number,
    endOfDay: number
  ): UnequippedAssignment[];
  /** Equipped/total per programme type; single-airline scope only. */
  getTypeProgress(): TypeProgress[];
  /** Roster plus guide-only tails with their guide marks; single-airline scope only. */
  getFleetGuideTails(): FleetGuideTail[];
  getFleetPageData(): FleetPageData;
  /** /fleet for this tenant: getFleetPageData plus programme-partner tails. */
  getProgrammeFleetPageData(): FleetPageData;
  /** The tenant headline over its programme partners too; null when it has
   * none (the headline then stays on getStarlinkPlanes/getTotalCount). */
  getProgrammeHeadline(): ProgrammeHeadline | null;
  /** Every dated chart of the airline's own tracker this site has kept,
   * oldest first; empty on the hub and for an airline with no tracker. */
  getChartReadings(): StoredChart[];
  /** Physical departures in a window, newest row per slot, with the equipped
   * test the headline counts use. `partners` adds operatingPartners' rows that
   * carry this scope's marketed numbers. */
  getDepartureSlots(q: DepartureSlotQuery): DepartureSlot[];
  getAirportDepartures(): AirportDepartures;
  getRouteStarlinkSchedule(): RouteSchedule;
  /** Every equipped pair in the same window, for the /routes map. */
  getRouteNetworkRows(): RouteSchedule;
  /** Route pairs in getRouteStarlinkSchedule order, past `offset`. */
  getRankedStarlinkRoutePairs(
    offset: number,
    limit: number
  ): Array<{ origin: string; destination: string }>;
  /**
   * Rebuild a homepage's memoised reads that are missing or expire within
   * `withinSec`, so the request that would have found one expired is served
   * from memory. Each entry is rebuilt by its own reader, as a request would
   * have, and never served past its lifetime. Returns the names rebuilt.
   */
  warmHomeReads(opts: HomeWarmReads): string[];
  getFleetDiscoveryStats(): FleetDiscoveryStats;
  getConfirmedFleetTails(): ReturnType<typeof getConfirmedFleetTails>;
  getPendingFleetTails(): ReturnType<typeof getPendingFleetTails>;
  /** United's community sheet, whatever this reader's scope. */
  getSheetListedTails(): ReturnType<typeof getSheetListedTails>;
  getVerificationSummary(): ReturnType<typeof getVerificationSummary>;
  getWifiMismatches(): WifiMismatch[];

  // Predictor / route-graph
  /** One read of a whole day or table shared by the requests that ask for it
   * before the database next changes (untilWrite). The value is shared too:
   * never change it. */
  untilWrite<T>(key: string, read: () => T): T;
  getVerificationObservations(): VerificationObservation[];
  /** ADS-B departures since `sinceTs`. UA only: the callsign-to-marketing-number
   * mapping and the fleet sweep behind it exist for no other scope. */
  getAdsbFlightDraws(sinceTs: number): AdsbFlightDraw[];
  /** getAdsbFlightDraws for one flight number, by departure. UA only. */
  getAdsbFlightDrawsFor(flightNumber: string, sinceTs: number): AdsbFlightDraw[];
  /** One of the airline's Starlink planes seen flying the pair since `sinceTs`,
   * either way round. UA only. */
  starlinkDrawOnPair(origin: string, destination: string, sinceTs: number): boolean;
  getRouteFlights(origin: string | null, destination: string | null): RouteFlightRow[];
  getRouteGraphEdges(): RouteGraphEdge[];
  getRouteGraphSightings(): RouteGraphSighting[];
  /** Every ORIG-DEST the carrier flies; null when no route census exists for the scope. */
  getServedRoutePairs(): ReadonlySet<string> | null;
  getStarlinkEdgeRows(): StarlinkEdgeRow[];
  airlineServesAirports(prefixes: readonly string[], ...airports: string[]): boolean;
  /** Every airport airlineServesAirports would say yes to. One airline's reader only. */
  airlineServedAirports(prefixes: readonly string[]): string[];
  getSubfleetPenetration(): Map<string, SubfleetPenetration>;
  getDirectRouteEdge(origin: string, destination: string): DirectRouteEdge | null;

  // flight_routes cache (airline-agnostic; PK carries IATA prefix)
  getCachedFlightRoutes(flightNumber: string, freshAfter: number): RouteEntryRow[];
  cacheFlightRoute(
    flightNumber: string,
    origin: string,
    destination: string,
    durationSec: number | null
  ): void;
  getRoutesForFlightVariants(
    variants: string[]
  ): { departure_airport: string; arrival_airport: string; dur_sec: number }[];

  // Flight-permalink SSR: existence gate + observed history + route census.
  flightNumberHasData(variants: string[]): boolean;
  /** Existence gate for /route-planner/{origin}/{destination}; mirrors getSitemapRoutes. */
  routeHasData(origin: string, destination: string): boolean;
  /** A US pair with no nonstop on sale, by the last year of the BTS census. UA only. */
  leftOutOfRouteCensus(origin: string, destination: string, nowSec: number): boolean;
  /** Flown within the board's week; otherwise the route page goes noindex. */
  routeIsRecent(origin: string, destination: string): boolean;
  getRouteSummary(origin: string, destination: string): RouteSummary;
  /** Equipped departures on the pair in the next 48h, under their marketed numbers. */
  getRouteDepartures(origin: string, destination: string): RouteDepartureRow[];
  /** Marketing numbers on a pair without getRouteSummary's windowed departure
   * counts — what the flight permalinks' sibling links actually need. */
  getRouteFlightNumbers(
    origin: string,
    destination: string,
    seenSince?: number
  ): RouteFlightNumbers;
  /** Newest route-cache sighting per marketing number on a pair (unix sec). */
  getRouteFlightLastSeen(origin: string, destination: string): Map<string, number>;
  /** Logged and scheduled departures on a pair under their marketed numbers,
   * with each tail's equipped status. */
  getRouteFlightLegs(origin: string, destination: string, nowSec: number): RouteFlightLeg[];
  /** Every logged leg of the airline on every pair (the per-leg model's input). */
  getAllFlightLegs(): RouteFlightLeg[];
  /** The legs from local date `fromDate` on that have left the log's week. */
  getPastFlightLegs(fromDate: string): PastLeg[];
  getSupersededFutureLegs(nowSec: number): ReturnType<typeof getSupersededFutureLegs>;
  /** Every leg the log still keeps from local date `fromDate` on,
   * flown_assignments' year included, with when the log first held it (the
   * odds replay's log as of a past ask). */
  getKeptFlightLegs(fromDate: string): KeptFlightLeg[];
  /** A number's newest departure on a pair past the log's week, from local date
   * `fromDate` on (flown_assignments). */
  getPastFlightLeg(
    flightNumber: string,
    origin: string,
    destination: string,
    fromDate: string
  ): RouteFlightLeg | null;
  /** A number's logged departures on a pair, its own week and the kept year
   * alike, newest first (the odds replay's past legs as of an ask). */
  getKeptLegsOn(
    flightNumber: string,
    origin: string,
    destination: string,
    fromDate: string
  ): KeptFlightLeg[];
  /** Marketed numbers the log's week and the flown record's year hold on a pair, one way round, under the route cache's history rule. */
  getFlownRouteNumbers(origin: string, destination: string): string[];
  /** The newest month the government's on-time file has the pair flown nonstop,
   * either way round. UA only: the table has no airline column. */
  getLastCensusMonth(origin: string, destination: string, nowSec: number): string | null;
  /** Local dates from `fromDate` on when the airline's own Starlink planes flew
   * a pair or are due to, either way round, whatever number they flew under. */
  getStarlinkPairDates(
    origin: string,
    destination: string,
    fromDate: string,
    nowSec: number
  ): string[];
  /** The operating partner's own reader, for what only its planes can answer. */
  partnerReader(code: AirlineCode): ScopedReader;
  getFlightHistorySummary(variants: string[]): FlightHistorySummary;
  /** The best-evidenced few, unless `max` says how many. */
  getFlightRoutePairs(variants: string[], max?: number): FlightRoutePair[];
  /** Newest observation for the airline (unix sec), the reference point for
   * staleness copy; 0 on the hub or with no data. */
  getObservationAnchor(): number;

  // /routes/{airport}
  /** Existence gate for /routes/{airport}; true for every route page's origin. */
  airportHasData(airport: string): boolean;
  /** Equipped departures from the airport in the next 48h, under their marketed numbers. */
  getAirportStarlinkDepartures(airport: string): AirportDepartureRow[];
  /** Starlink departures that already left the airport over the last day. */
  getStarlinkDeparturesLeft(airport: string, nowSec?: number): Array<{ departure_time: number }>;
  /** Starlink departures flown per airport over the last few days; the airport
   * pages' index rule and the sitemap read the same build. */
  getAirportHistory(): AirportHistory;
  /** Starlink departures on each airport's next local day, most first. */
  getAirportDayCounts(): AirportDayCount[];
  /** When this scope's schedule was last read, where that is too long ago to
   * list or count flights as of now; undefined with a fresh one. */
  getOldScheduleRead(nowSec?: number): number | undefined;
  /** Whether a count of today's flights would lack some our schedule never held. */
  todayHasGap(nowSec?: number): boolean;

  // /fleet/{tail}
  /** A typed tail (any case, with or without the N) as the airline stores it; null when it has none. */
  resolveTail(segment: string): string | null;
  /** The tail a ship number names (4041 → N841UA); null when none does. */
  resolveShip(ship: string): string | null;
  getTailRecord(tail: string): TailRecord | null;
  /** Each tail's newest check, as its page's "Latest check" row dates it. */
  getLastCheckTimes(tails: readonly string[]): Map<string, number>;
  /** Each tail's newest attempt by the verifier, clean or not, and what it gave. */
  getLastAttempts(tails: readonly string[]): ReturnType<typeof getLastAttempts>;
  /**
   * Whether the verifier holds a flight to look each listed tail up by, why
   * not, and its newest stored departure time; over every airline in scope.
   * A tail with no listing row, or of an airline not checked on united.com, is absent.
   */
  getListedCheckFlightStates(
    tails: readonly string[]
  ): ReturnType<typeof getListedCheckFlightStates>;
  getTailUpcomingFlights(tail: string): TailFlight[];
  getTailRecentFlights(tail: string): TailFlight[];
  getTailDepartures(tail: string): TailDepartures;
  /** Every tail with a page, classified by the page's own rule; the sitemap's source. */
  getTailIndex(): TailIndexEntry[];

  // Single-tail lookups + best-effort writes. Airline-scoped like everything
  // else: a tenant's FR24 fallback must not resolve another airline's tail.
  getStarlinkPlaneByTail(
    tail: string
  ): ({ Aircraft: string; OperatedBy: string; fleet: string } & Partial<ListedPlane>) | null;
  getFleetEntryByTail(tail: string): ReturnType<typeof getFleetEntryByTail>;
  computeWifiConsensus(
    tail: string,
    opts?: { sources?: readonly VerificationSource[]; asSwept?: boolean }
  ): WifiConsensus;
  bumpDiscoveryPriority(tail: string): void;
  /** The same four lookups for a tail found on one of this scope's flights.
   * Like getFlightAssignments they span operatingPartners (a Hawaiian A330 on
   * an AS number); no other airline's tail resolves through them. */
  assignedTails: Pick<
    ScopedReader,
    | "getStarlinkPlaneByTail"
    | "getFleetEntryByTail"
    | "computeWifiConsensus"
    | "bumpDiscoveryPriority"
  >;

  // Qatar uses a separate schedule cache (per-flight equipment, no per-tail).
  // These are airline-agnostic on the reader because qatar_schedule has no
  // airline column — it's QR-only by definition. Handlers gate on cfg.code.
  getQatarScheduleByFlight(
    variants: string[],
    startOfDay: number,
    endOfDay: number
  ): QatarScheduleRow[];
  getQatarScheduleByRoute(
    origin: string,
    destination: string,
    startOfDay: number,
    endOfDay: number
  ): QatarScheduleRow[];
  /** Every tail the updater has seen on the flight's local date (Starlink Watch). */
  getAssignmentHistory(variants: readonly string[], depDate: string): AssignmentLogRow[];
  /** The newest tail logged per departure, with its fleet-list type; every
   * date the log holds when `depDate` is absent. */
  getLoggedAircraft(variants: readonly string[], depDate?: string): LoggedAircraft[];
  /** The newest aircraft per departure from `fromDate` on, the flown record
   * included, newest first, each marked by whether a lookup saw it. */
  getSightedAircraft(variants: readonly string[], fromDate: string): SightedAircraft[];
  /** Every tail logged on any of the flights on the date, newest first, over
   * getLoggedAircraft's airlines. */
  getLoggedDepartures(depDate: string): LoggedDepartureRow[];
  /** The numbers, any airline's, for which a dated check with no lookup finds
   * rows (assignment-log's getHeldFlightNumbers). */
  getHeldFlightNumbers(depDate: string, start: number, end: number): HeldFlightNumbers;
  /** Listed tails seen on the flight since their schedule was last read, as
   * schedule rows; spans operatingPartners like getFlightAssignments. */
  getListedSightings(
    variants: readonly string[],
    start: number,
    end: number
  ): FlightAssignmentRow[];
  /** The date's logged rows flagged Starlink when logged, on tails still
   * listed, whose departure the archive holds, as schedule rows; spans
   * operatingPartners like getListedSightings. */
  getFlaggedLogRows(
    variants: readonly string[],
    depDate: string
  ): Array<FlightAssignmentRow & { logAirline: string }>;
  /** Those sightings for every flight departing in [start, end), on this
   * scope's own airlines (the rows getStarlinkEdgeRows reads, no partners),
   * or only for those that `wanted` lets through. */
  getListedSightingsBetween(
    start: number,
    end: number,
    wanted?: (r: LoggedLeaving) => boolean
  ): FlightAssignmentRow[];
  /** The airline's own dated count for one aircraft family; null on the hub
   * and wherever the stored chart has no usable line for it. */
  getAirlineTypeCount(family: string): AirlineTypeCount | null;
  /** A family the stored chart has no line for and we name no tail of, at
   * none of its listed aircraft; null on the hub and otherwise. */
  getLeftOutType(family: string): AirlineTypeCount | null;
  /** Aircraft families, a partner's included, that count by their type and are
   * not whole today (unfinishedRuleTypes); none on the hub. */
  getUnfinishedTypes(): string[];
  /** The figures behind it, for every such family; none on the hub. */
  getTypeRuleCounts(): TypeRuleCount[];
  /** Aircraft of the family this site lists as equipped; 0 on the hub. */
  getNamedOfType(family: string): number;
  /** The airline's roster lap polls this tail (rosterPollLap): a plane of
   * its roster that no list of ours names. False on the hub. */
  isRosterLapTail(tail: string): boolean;
  /** A logged tail's Starlink flag today (1/0/null), by the rule that fills
   * the log's own column; `airline` is the logging row's. */
  getTailStarlinkFlag(tail: string, airline: string): number | null;
  /** The same rows for a past date, read from the year-long flown record too. */
  getFlownAssignmentHistory(variants: readonly string[], depDate: string): AssignmentLogRow[];
  /** Earliest local date the assignment tables still hold; null when empty. */
  getOldestAssignmentDate(): string | null;
  /** The day we found a tail on a Starlink list, this scope's or a partner's. */
  getListedSince(tail: string): string | null;
  /** The flight's held legs by local date, in [fromDate, toDate]. */
  getHeldLegDays(variants: readonly string[], fromDate: string, toDate: string): HeldLegDay[];
  /** Scheduled times of the flight's logged departures, in [fromDate, toDate]. */
  getLoggedDepartureTimes(
    variants: readonly string[],
    fromDate: string,
    toDate: string
  ): LoggedDepartureTime[];
  /** A route, a scheduled leg or a logged assignment exists under one of the spellings. */
  isKnownFlightNumber(variants: readonly string[]): boolean;
  /** When any stored record last showed the number (unix sec; 0 with no time),
   * null when none ever did; spans operatingPartners. */
  lastFlightNumberRecord(variants: readonly string[], now?: number): number | null;
  getSameDayStarlinkAlternatives(q: SameDayAlternativesQuery): SameDayAlternativeRow[];
  logResolvedAssignments(
    flightNumber: string,
    legs: readonly ResolvedLeg[],
    now: number,
    flagReadAt?: number
  ): void;
  /** Stamps the tails logged on departures a lookup returned without them;
   * spans operatingPartners like getListedSightings, which skips such rows. */
  withdrawUnreturnedSightings(
    flightNumber: string,
    returned: readonly ReturnedDeparture[],
    now: number
  ): void;
  /** Marks the departures a lookup named an unreadable aircraft on, and clears
   * the mark on those it returned without one; spans operatingPartners. */
  noteUnreadAircraft(
    flightNumber: string,
    returned: readonly DepartureReading[],
    now: number
  ): void;
  /** The flight's departures on that local date that the feed lists as
   * cancelled, first to leave first; spans operatingPartners. */
  getCancelledDepartures(variants: readonly string[], depDate: string): CancelledDeparture[];
  /** How often what we say of the flight's cancellation changed for that local
   * date, and when last; zeros for a flight never marked. */
  getCancellationChanges(
    variants: readonly string[],
    depDate: string
  ): { changes: number; changedAt: number };
  /** Every departure listed as cancelled on that local date; spans operatingPartners. */
  getCancelledOn(depDate: string): CancelledDeparture[];
  /** Records which departures a lookup listed as cancelled, and takes the mark
   * off those it listed as flying; spans operatingPartners. */
  noteLookupCancellations(
    flightNumber: string,
    returned: readonly LookedUpDeparture[],
    now: number
  ): void;
  /** Notes when the departures a lookup returned really left. */
  noteLeftDepartures(flightNumber: string, returned: readonly LookedUpDeparture[]): void;
  /** The last lookup to return a departure of the flight on that local date
   * named an aircraft there we could not read. */
  hasUnreadAircraft(variants: readonly string[], depDate: string, orLater?: boolean): boolean;
  /** Whether any lookup returned one of the flight's departures on that local
   * date, with an aircraft or without; spans operatingPartners. */
  wasDepartureReturned(variants: readonly string[], depDate: string): boolean;

  getQatarScheduleStats(): {
    total: number;
    starlink: number;
    rolling: number;
    none: number;
    lastUpdated: number | null;
  };

  /** /fleet/{slug} page data; null on the hub and for types without a page. */
  getAircraftTypePage(slug: string): AircraftTypePageData | null;
  /** Existence + Starlink count for the served gate, without the full page pass. */
  getAircraftTypeGate(slug: string): { total: number; starlink: number } | null;
  /** Tails the fleet sheet lists in a subfleet, by its code; none on the hub. */
  getSubfleetTails(code: string): string[];

  /** Per-type install pace and outlook; null on the hub and for an airline
   * whose install dates were never backtested. */
  getRolloutOutlook(): AirlineOutlook | null;
  /** Each listed tail's first listing day (unix seconds at 00:00 UTC, null
   * where the listing names no day), as the outlook reads install dates; null
   * where getRolloutOutlook is. */
  getListingTimes(): ReadonlyMap<string, number | null> | null;
  /** A route's Starlink share by month and the types that fly it; null where
   * getRolloutOutlook is. */
  getRouteOutlook(origin: string, destination: string): RouteOutlookResult | null;

  // QR equipment history + fetch coverage; airline-agnostic like qatar_schedule.
  getQatarEquipmentHistory(
    variants: readonly string[],
    sinceDate: string,
    untilDate: string
  ): QatarHistoryRow[];
  getQatarEquipmentHistoryByWindow(
    variants: readonly string[],
    startSec: number,
    endSec: number
  ): QatarHistoryRow[];
  getQatarHistoryRoutes(
    variants: readonly string[],
    sinceDate: string
  ): Array<{ origin: string; destination: string }>;
  getQatarFetchCoverage(
    pairs: ReadonlyArray<{ origin: string; destination: string }>,
    fetchDates: readonly string[]
  ): Map<string, number>;
}

const publicCodes = (): readonly AirlineCode[] => publicAirlines().map((a) => a.code);

/** Cross-airline Starlink penetration. `rate` is null when nothing is tracked
 * — the single zero-total rule; callers map null to their own fallback. */
export function aggregatePenetration(
  per: ReadonlyArray<Pick<PerAirlineStat, "starlink" | "total">>
): {
  starlink: number;
  total: number;
  rate: number | null;
} {
  const starlink = per.reduce((s, a) => s + a.starlink, 0);
  const total = per.reduce((s, a) => s + a.total, 0);
  return { starlink, total, rate: total > 0 ? starlink / total : null };
}

function buildPerAirlineStats(db: Database, codes: readonly AirlineCode[]): PerAirlineStat[] {
  const hub = getHubStats(db, codes);
  const byCode = Object.fromEntries(hub.map((h) => [h.code, h]));
  const out: PerAirlineStat[] = [];
  for (const code of codes) {
    const cfg = AIRLINES[code];
    if (!cfg) continue;
    const h: HubAirlineStat | undefined = byCode[code];
    const starlink = h?.starlink ?? countStarlinkPlanes(db, code);
    out.push({
      code,
      name: cfg.name,
      starlink,
      total: h?.total ?? getTotalCount(db, code),
      fleetTotal: h?.fleetTotal,
      installs30d: h?.installs30d,
      status: cfg.rollout.status,
      statusLabel: cfg.rollout.statusLabel,
      phaseNote: cfg.rollout.phaseNote,
      accentColor: cfg.brand.accentColor,
      accentText: uiAccent(cfg.brand),
      href: airlineHomeUrl(code),
      operatedCount: airlineOperatedChartCount(db, code, starlink),
      countedAt: getCountedAt(db, code),
    });
  }
  return out;
}

function buildReader(db: Database, scope: Scope): ScopedReader {
  // Hub ('ALL') is the union of *enabled* airlines, not every row in the DB —
  // disabled-airline canaries/test data stay invisible until that airline ships.
  const airlines = scope === "ALL" ? publicCodes() : ([scope] as const);
  // A tail found on one of the scope's flights may be an operating partner's.
  const flown = withOperatingPartners(airlines);
  // Route-compare methods are only meaningful per-airline; assert it.
  const soleAirline = () => {
    if (airlines.length !== 1)
      throw new Error(`ScopedReader method requires a single-airline scope, got ${scope}`);
    return airlines[0];
  };
  const airportsMemo = memo<AirportDepartures>(DEPARTURE_AGGREGATE_MEMO);
  const scheduleMemo = memo<RouteSchedule>(DEPARTURE_AGGREGATE_MEMO);
  const networkMemo = memo<RouteSchedule>(DEPARTURE_AGGREGATE_MEMO);
  const rankedMemo = memo<Array<{ origin: string; destination: string }>>(DEPARTURE_AGGREGATE_MEMO);
  const airportHistoryMemo = memo<AirportHistory>(AIRPORT_HISTORY_MEMO);
  const airportDayMemo = memo<AirportDayCount[]>(DEPARTURE_AGGREGATE_MEMO);
  const tailIndexMemo = memo<TailIndexEntry[]>(DEPARTURE_AGGREGATE_MEMO);
  const outlookMemo = memo<AirlineOutlook>(OUTLOOK_MEMO);
  const listingMemo = memo<ReadonlyMap<string, number | null>>(OUTLOOK_MEMO);
  const routeOutlookCache = lruCache<RouteOutlookResult | null>(ROUTE_OUTLOOK_CACHE);
  const programmePartners = scope !== "ALL" && Boolean(AIRLINES[scope]?.programmePartners);
  const kept = <T>(key: string, read: () => T): T =>
    untilWrite(db, `${scope}|${key}`, read, !airlines.includes("QR"));
  const rolloutOutlook = (): AirlineOutlook | null =>
    scope === "ALL" || !hasBacktestedOutlook(scope)
      ? null
      : outlookMemo(scope, () => airlineOutlook(db, scope, unixNow()));
  const r: ScopedReader = {
    scope,
    airlines,
    getStarlinkPlanes: () => getStarlinkPlanes(db, airlines),
    getListedTierTails: () => getListedTierTails(db, airlines),
    getUnverifiedTails: () =>
      kept("unverifiedTails", () => {
        const read = airlines.filter((code) => {
          const cfg = AIRLINES[code];
          return !!cfg && verifierReadsWifi(cfg);
        });
        return new Set(read.length > 0 ? getListedTierTails(db, read) : []);
      }),
    countStarlinkPlanes: () => kept("starlinkCount", () => countStarlinkPlanes(db, airlines)),
    getAirlineByTail: () => getAirlineByTail(db, airlines),
    getRecentInstalls: (limit, perAirlineCap, settlesFrom) =>
      getRecentInstalls(db, airlines, limit, perAirlineCap, settlesFrom),
    getInstallDayCounts: () => getInstallDayCounts(db, airlines),
    getMonthListings: (month) => monthListings(db, scope, month),
    getClosedYears: () => (scope === "ALL" ? [] : closedYears(db, scope)),
    getReportedInstalls: (limit) => getReportedInstalls(db, airlines, limit),
    getListedNotCounted: () => getListedNotCounted(db, airlines),
    getUnconfirmedListing: (tail, now) =>
      getUnconfirmedListing(db, flown, tail, now) ?? getAwaitingVerification(db, flown, tail, now),
    getReportedPanel: () => getReportedPanel(db, airlines),
    getLikelyShopExits: () => (airlines.length === 1 ? getLikelyShopExits(db, airlines[0]) : []),
    getFirstFlights: (tails) => getFirstFlights(db, tails, airlines),
    getDailyInstalls: () =>
      scope === "ALL" ? getDailyInstalls(db, airlines) : dailyInstalls(db, scope),
    getDayCounts: () => (scope === "ALL" ? [] : getDayCounts(db, scope)),
    getYearPlanes: () => (scope === "ALL" ? [] : yearPlanes(db, scope)),
    getYearClose: (year) => (scope === "ALL" ? null : getYearClose(db, scope, year)),
    getPerAirlineStats: () => buildPerAirlineStats(db, airlines),
    getUpcomingFlights: (t) => getUpcomingFlights(db, t, airlines),
    // FleetStats shape is subfleet-specific (express/mainline); there is no
    // hub aggregate — null forces callers to handle the hub case explicitly
    // instead of receiving one airline's stats as the hub's.
    getFleetStats: () =>
      scope === "ALL" ? null : kept("fleetStats", () => getFleetStats(db, scope)),
    getFleetRoster: () => (scope === "ALL" ? [] : getFleetRoster(db, scope)),
    getOddsRoster: () => (scope === "ALL" ? [] : getOddsRoster(db, scope)),
    getOutsideOperators: () => (scope === "ALL" ? new Map() : getOutsideOperators(db, scope)),
    getUnreadUntypedTails: () =>
      kept("unreadUntypedTails", () => getUnreadUntypedTails(db, airlines)),
    getTotalCount: () =>
      scope === "ALL"
        ? airlines.reduce((s, c) => s + getTotalCount(db, c), 0)
        : getTotalCount(db, scope),
    getLastUpdated: () =>
      scope === "ALL"
        ? (airlines
            .map((c) => capToQuietSources(db, c, getLastUpdated(db, c)))
            .filter(Boolean)
            .sort()
            .at(-1) ?? "")
        : (capToQuietSources(db, scope, getLastUpdated(db, scope)) ?? ""),
    getLastUpdatedRaw: () =>
      airlines
        .map((c) => capToQuietSources(db, c, getMeta(db, "lastUpdated", c)))
        .filter((v): v is string => v !== null)
        .sort()
        .at(-1) ?? null,
    getOwnStamp: () => (scope === "ALL" ? null : getMeta(db, "lastUpdated", scope)),
    getSiteAnsweredAt: () => {
      if (scope === "ALL" || !verifierReadsWifi(AIRLINES[scope])) return null;
      const at = readSourceState(db, "united_site", scope)?.lastSuccessAt;
      return at ? new Date(at).toISOString() : null;
    },
    getScheduleUpdatedRaw: () =>
      airlines
        .map((c) => {
          const ts = getNewestScheduleWrite(db, c);
          return ts === null
            ? null
            : capToQuietSources(db, c, new Date(ts * 1000).toISOString(), ["flight_schedule"]);
        })
        .filter((v): v is string => v !== null)
        .sort()
        .at(-1) ?? null,
    getCountedAt: () =>
      airlines
        .map((c) => getCountedAt(db, c))
        .filter((v): v is string => v !== null)
        .sort()
        .at(-1) ?? null,
    getCountReadAt: () =>
      airlines
        .map((c) => getCountReadAt(db, c))
        .filter((v): v is string => v !== null)
        .sort()
        .at(-1) ?? null,
    getListQuietSince: () => getListQuietSince(db, scope),
    getNewestScheduleWrite: () =>
      Math.max(0, ...airlines.map((c) => getNewestScheduleWrite(db, c) ?? 0)) || null,
    getSitemapFlights: () => (scope === "ALL" ? [] : getSitemapFlights(db, scope)),
    getThinFlightPages: () =>
      scope === "ALL" ? new Set<string>() : thinFlightPages(db, scope, unixNow()),
    isThinFlightPage: (fn) => scope !== "ALL" && isThinFlightPage(db, scope, fn, unixNow()),
    getSitemapRoutes: () => (scope === "ALL" ? [] : getSitemapRoutes(db, scope)),
    getPopularFlights: (limit) => (scope === "ALL" ? [] : getPopularFlights(db, scope, limit)),
    getFleetAnchors: () => getFleetAnchors(db, airlines),
    getMeta: (key) => (scope === "ALL" ? null : getMeta(db, key, scope)),
    getFlightAssignments: (v, s, e) =>
      getFlightAssignments(db, v, s, e, withOperatingPartners(airlines)),
    getUnequippedAssignments: (v, s, e) => getUnequippedAssignments(db, v, s, e, airlines),
    getTypeProgress: () => getTypeProgress(db, soleAirline()),
    getFleetGuideTails: () => getFleetGuideTails(db, soleAirline()),
    getFleetPageData: () => getFleetPageData(db, airlines),
    getProgrammeFleetPageData: () =>
      getFleetPageData(db, airlines, { withPartners: programmePartners }),
    getProgrammeHeadline: () => (scope === "ALL" ? null : programmeHeadlineWithChart(db, scope)),
    getChartReadings: () => (scope === "ALL" ? [] : storedChartReadings(db, scope)),
    getDepartureSlots: (q) => getDepartureSlots(db, airlines, q),
    getAirportDepartures: () => airportsMemo("", () => getAirportDepartures(db, airlines)),
    getRouteStarlinkSchedule: () => scheduleMemo("", () => getRouteStarlinkSchedule(db, airlines)),
    getRouteNetworkRows: () => networkMemo("", () => getRouteNetworkRows(db, airlines)),
    getRankedStarlinkRoutePairs: (offset, limit) =>
      rankedMemo(`${offset}:${limit}`, () =>
        getRankedStarlinkRoutePairs(db, airlines, offset, limit)
      ),
    warmHomeReads: (o) => {
      const rebuilt: string[] = [];
      const step = (name: string, did: boolean) => {
        if (did) rebuilt.push(name);
      };
      const ms = o.withinSec * 1000;
      step(
        "departures",
        airportsMemo.warm("", () => getAirportDepartures(db, airlines), o.withinSec)
      );
      if (o.rankedRoutes !== undefined) {
        const limit = o.rankedRoutes;
        step(
          "routes",
          rankedMemo.warm(
            `0:${limit}`,
            () => getRankedStarlinkRoutePairs(db, airlines, 0, limit),
            o.withinSec
          )
        );
      }
      if (o.fleet) {
        step("fleet", warmFleetPageData(db, airlines, { withPartners: programmePartners }, ms));
        // The by-type links' page gates read the airline's own rows, which for
        // a site with programme partners (Alaska) are a second /fleet pass.
        if (programmePartners) step("fleetOwn", warmFleetPageData(db, airlines, {}, ms));
      }
      if (o.popularFlights && scope !== "ALL") {
        step("popular", warmPopularFlights(db, scope, ms));
      }
      if (o.airportHistory && airlines.length === 1) {
        step(
          "airports",
          airportHistoryMemo.warm("", () => getAirportHistory(db, soleAirline()), o.withinSec)
        );
      }
      return rebuilt;
    },
    getFleetDiscoveryStats: () => getFleetDiscoveryStats(db, airlines),
    getConfirmedFleetTails: () => getConfirmedFleetTails(db, airlines),
    getPendingFleetTails: () => getPendingFleetTails(db, airlines),
    getSheetListedTails: () => getSheetListedTails(db),
    getVerificationSummary: () => getVerificationSummary(db, airlines),
    getWifiMismatches: () => getWifiMismatches(db, airlines),

    untilWrite: kept,
    getVerificationObservations: () => getVerificationObservations(db, airlines),
    getAdsbFlightDraws: (since) => (scope === "UA" ? getAdsbFlightDraws(db, since) : []),
    getAdsbFlightDrawsFor: (fn, since) =>
      scope === "UA" ? getAdsbFlightDrawsFor(db, fn, since) : [],
    starlinkDrawOnPair: (o, d, since) => scope === "UA" && starlinkDrawOnPair(db, o, d, since),
    getRouteFlights: (o, d) => getRouteFlights(db, o, d, airlines),
    getRouteGraphEdges: () => getRouteGraphEdges(db, airlines),
    getRouteGraphSightings: () => getRouteGraphSightings(db, airlines),
    getServedRoutePairs: () => getServedRoutePairs(db, airlines),
    getStarlinkEdgeRows: () => getStarlinkEdgeRows(db, airlines),
    airlineServesAirports: (px, ...aps) => airlineServesAirports(db, soleAirline(), px, ...aps),
    airlineServedAirports: (px) => airlineServedAirports(db, soleAirline(), px),
    getSubfleetPenetration: () => getSubfleetPenetration(db, soleAirline()),
    getDirectRouteEdge: (o, d) => getDirectRouteEdge(db, o, d, airlines),

    getCachedFlightRoutes: (fn, after) => getCachedFlightRoutes(db, fn, after),
    cacheFlightRoute: (fn, o, d, dur) => cacheFlightRoute(db, fn, o, d, dur),
    getRoutesForFlightVariants: (v) => getRoutesForFlightVariants(db, v, airlines),

    flightNumberHasData: (v) => flightNumberHasData(db, v, airlines),
    routeHasData: (o, d) => routeHasData(db, o, d, soleAirline()),
    leftOutOfRouteCensus: (o, d, now) => scope === "UA" && leftOutOfRouteCensus(db, o, d, now),
    routeIsRecent: (o, d) => routeIsRecent(db, o, d, soleAirline()),
    getRouteSummary: (o, d) => getRouteSummary(db, o, d, soleAirline()),
    getRouteDepartures: (o, d) => getRouteDepartures(db, soleAirline(), o, d),
    getRouteFlightNumbers: (o, d, since) => getRouteFlightNumbers(db, o, d, soleAirline(), since),
    getRouteFlightLastSeen: (o, d) => getRouteFlightLastSeen(db, o, d, soleAirline()),
    getRouteFlightLegs: (o, d, now) => getRouteFlightLegs(db, soleAirline(), o, d, now),
    getAllFlightLegs: () => getAllFlightLegs(db, soleAirline()),
    getPastFlightLegs: (from) => getPastFlightLegs(db, soleAirline(), from),
    getSupersededFutureLegs: (nowSec) => getSupersededFutureLegs(db, soleAirline(), nowSec),
    getKeptFlightLegs: (from) => getKeptFlightLegs(db, soleAirline(), from),
    getPastFlightLeg: (fn, o, d, from) =>
      getFlightLegsOn(db, soleAirline(), fn, o, d, from, "past")[0] ?? null,
    getKeptLegsOn: (fn, o, d, from) =>
      getFlightLegsOn(db, soleAirline(), fn, o, d, from, "kept") as KeptFlightLeg[],
    getFlownRouteNumbers: (o, d) => getFlownRouteNumbers(db, soleAirline(), o, d),
    getLastCensusMonth: (o, d, now) => (scope === "UA" ? getLastCensusMonth(db, o, d, now) : null),
    getStarlinkPairDates: (o, d, from, now) =>
      getStarlinkPairDates(db, soleAirline(), o, d, from, now),
    partnerReader: (code) => buildReader(db, code),
    getFlightHistorySummary: (v) => getFlightHistorySummary(db, v, airlines),
    getFlightRoutePairs: (v, max) => getFlightRoutePairs(db, v, airlines, undefined, max),
    getObservationAnchor: () => (scope === "ALL" ? 0 : getObservationAnchor(db, scope)),

    airportHasData: (a) => airportHasData(db, a, soleAirline()),
    getAirportStarlinkDepartures: (a) => getAirportStarlinkDepartures(db, soleAirline(), a),
    getStarlinkDeparturesLeft: (a, now = unixNow()) =>
      getStarlinkDeparturesLeft(db, soleAirline(), now, a),
    getAirportHistory: () => airportHistoryMemo("", () => getAirportHistory(db, soleAirline())),
    getOldScheduleRead: (now = unixNow()) => getOldScheduleRead(db, airlines, now),
    todayHasGap: (now = unixNow()) => todayHasGap(db, now),
    getAirportDayCounts: () => airportDayMemo("", () => getAirportDayCounts(db, soleAirline())),

    resolveTail: (segment) => resolveTail(db, soleAirline(), segment),
    resolveShip: (ship) => resolveShip(db, soleAirline(), ship),
    getTailRecord: (tail) => getTailRecord(db, soleAirline(), tail),
    getLastCheckTimes: (tails) => getLastCheckTimes(db, soleAirline(), tails),
    getLastAttempts: (tails) => getLastAttempts(db, soleAirline(), tails),
    getListedCheckFlightStates: (tails) =>
      new Map(airlines.flatMap((a) => [...getListedCheckFlightStates(db, a, tails)])),
    getTailUpcomingFlights: (tail) => getTailUpcomingFlights(db, soleAirline(), tail),
    getTailRecentFlights: (tail) => getTailRecentFlights(db, soleAirline(), tail),
    getTailDepartures: (tail) => getTailDepartures(db, soleAirline(), tail),
    getTailIndex: () => tailIndexMemo("", () => getTailIndex(db, soleAirline())),

    getStarlinkPlaneByTail: (tail) => getStarlinkPlaneByTail(db, tail, airlines),
    getFleetEntryByTail: (tail) => getFleetEntryByTail(db, tail, airlines),
    computeWifiConsensus: (tail, opts) =>
      computeWifiConsensus(db, tail, { ...opts, airline: airlines }),
    bumpDiscoveryPriority: (tail) => requeueNamedTail(db, tail, airlines),
    assignedTails: {
      getStarlinkPlaneByTail: (tail) => getStarlinkPlaneByTail(db, tail, flown),
      getFleetEntryByTail: (tail) => getFleetEntryByTail(db, tail, flown),
      computeWifiConsensus: (tail, opts) =>
        computeWifiConsensus(db, tail, { ...opts, airline: flown }),
      bumpDiscoveryPriority: (tail) => requeueNamedTail(db, tail, flown),
    },

    getQatarScheduleByFlight: (v, s, e) => getQatarScheduleByFlight(db, v, s, e),
    getQatarScheduleByRoute: (o, d, s, e) => getQatarScheduleByRoute(db, o, d, s, e),
    getQatarScheduleStats: () => getQatarScheduleStats(db),
    getQatarEquipmentHistory: (v, s, u) => getQatarEquipmentHistory(db, v, s, u),
    getQatarEquipmentHistoryByWindow: (v, s, e) => getQatarEquipmentHistoryByWindow(db, v, s, e),
    getQatarHistoryRoutes: (v, s) => getQatarHistoryRoutes(db, v, s),
    getQatarFetchCoverage: (p, d) => getQatarFetchCoverage(db, p, d),

    getAssignmentHistory: (v, d) => getAssignmentHistory(db, airlines, v, d),
    getLoggedAircraft: (v, d) => getLoggedAircraft(db, withOperatingPartners(airlines), v, d),
    getSightedAircraft: (v, f) => getSightedAircraft(db, withOperatingPartners(airlines), v, f),
    getLoggedDepartures: (d) => getLoggedDepartures(db, withOperatingPartners(airlines), d),
    getHeldFlightNumbers: (d, s, e) => getHeldFlightNumbers(db, d, s, e),
    getListedSightings: (v, s, e) =>
      getListedSightings(db, withOperatingPartners(airlines), v, s, e),
    getFlaggedLogRows: (v, d) => getFlaggedLogRows(db, withOperatingPartners(airlines), v, d),
    getListedSightingsBetween: (s, e, w) => getListedSightingsBetween(db, airlines, s, e, w),
    getUnfinishedTypes: () => (scope === "ALL" ? [] : unfinishedRuleTypes(db, flown)),
    getTypeRuleCounts: () => (scope === "ALL" ? [] : flown.flatMap((a) => typeRuleCounts(db, a))),
    getAirlineTypeCount: (family) => (scope === "ALL" ? null : airlineTypeCount(db, scope, family)),
    getLeftOutType: (family) => (scope === "ALL" ? null : leftOutTypeCount(db, scope, family)),
    getNamedOfType: (family) => (scope === "ALL" ? 0 : namedOfType(db, scope, family)),
    isRosterLapTail: (tail) => scope !== "ALL" && isRosterLapTail(db, scope, tail),
    getTailStarlinkFlag: (tail, airline) => tailStarlinkFlag(db, tail, airline),
    getFlownAssignmentHistory: (v, d) =>
      getFlownAssignmentHistory(db, withOperatingPartners(airlines), v, d),
    getOldestAssignmentDate: () =>
      kept("oldestAssignment", () => getOldestAssignmentDate(db, airlines)),
    getListedSince: (tail) => getListedSince(db, withOperatingPartners(airlines), tail),
    getHeldLegDays: (v, from, to) =>
      getHeldLegDays(db, withOperatingPartners(airlines), v, from, to),
    getLoggedDepartureTimes: (v, from, to) =>
      getLoggedDepartureTimes(db, withOperatingPartners(airlines), v, from, to),
    isKnownFlightNumber: (v) => isKnownFlightNumber(db, airlines, v),
    lastFlightNumberRecord: (v, now = unixNow()) => lastFlightNumberRecord(db, airlines, v, now),
    getSameDayStarlinkAlternatives: (q) => getSameDayStarlinkAlternatives(db, airlines, q),
    logResolvedAssignments: (fn, legs, now, flagReadAt) =>
      logResolvedAssignments(db, airlines, fn, legs, now, flagReadAt),
    withdrawUnreturnedSightings: (fn, returned, now) =>
      withdrawUnreturnedSightings(db, withOperatingPartners(airlines), fn, returned, now),
    noteUnreadAircraft: (fn, returned, now) =>
      noteUnreadAircraft(db, withOperatingPartners(airlines), fn, returned, now),
    getCancelledDepartures: (v, d) =>
      getCancelledDepartures(db, withOperatingPartners(airlines), v, d),
    getCancellationChanges: (v, d) =>
      getCancellationChanges(db, withOperatingPartners(airlines), v, d),
    getCancelledOn: (d) => getCancelledBetween(db, withOperatingPartners(airlines), d, d),
    noteLookupCancellations: (fn, returned, now) =>
      noteLookupCancellations(db, withOperatingPartners(airlines), fn, returned, now),
    noteLeftDepartures: (fn, returned) =>
      noteLeftDepartures(
        db,
        airlines,
        returned.map((r) => ({
          flight_number: fn,
          departure_airport: r.origin,
          arrival_airport: r.destination,
          departure_time: r.departure_time,
          arrival_time: r.arrival_time,
          departed_at: r.departed_at,
        }))
      ),
    wasDepartureReturned: (v, d) => wasDepartureReturned(db, withOperatingPartners(airlines), v, d),
    hasUnreadAircraft: (v, d, orLater) =>
      hasUnreadAircraft(db, withOperatingPartners(airlines), v, d, orLater),

    getAircraftTypePage: (slug) =>
      scope === "ALL" ? null : getAircraftTypePageData(db, scope, slug),
    getAircraftTypeGate: (slug) => (scope === "ALL" ? null : getAircraftTypeGate(db, scope, slug)),
    getSubfleetTails: (code) => (scope === "ALL" ? [] : getSubfleetTails(db, scope, code)),
    getRolloutOutlook: rolloutOutlook,
    getListingTimes: () =>
      scope === "ALL" || !hasBacktestedOutlook(scope)
        ? null
        : listingMemo(scope, () => listingTimes(db, scope)),
    getRouteOutlook: (origin, destination) => {
      if (!ROUTE_DEPARTURES_PLACED_BY_PAIR) return null;
      const outlook = rolloutOutlook();
      if (scope === "ALL" || !outlook) return null;
      const key = `${origin}-${destination}`;
      const hit = routeOutlookCache.get(key);
      if (hit !== undefined) return hit;
      const value = routeOutlookFor(db, scope, origin, destination, unixNow(), outlook);
      routeOutlookCache.set(key, value);
      return value;
    },
  };
  return Object.freeze(r);
}

export function createReaderFactory(db: Database): (scope: Scope) => ScopedReader {
  const cache = new Map<Scope, ScopedReader>();
  return (scope) => {
    let r = cache.get(scope);
    if (!r) {
      r = buildReader(db, scope);
      cache.set(scope, r);
    }
    return r;
  };
}
