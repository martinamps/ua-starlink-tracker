/**
 * Observability Module - Barrel Export
 *
 * Usage:
 *   import { withSpan, metrics, COUNTERS } from "../observability";
 */

export { tracer, withSpan, withUnlinkedLogs, getActiveSpan, injectTraceContext } from "./tracer";
export type { Span } from "./tracer";
export {
  metrics,
  COUNTERS,
  GAUGES,
  DISTRIBUTIONS,
  normalizeAircraftType,
  normalizeWifiProvider,
  normalizeFleet,
  normalizeAirlineTag,
  normalizeChartRejectReason,
  normalizeSheetHoldReason,
  normalizeScopeTag,
  normalizeDiscoveryKind,
  normalizeHttpMethod,
  normalizeBodyOutcome,
  normalizeArrivalPath,
  flightAirlineTag,
  normalizeCarrierPrefix,
  classifyUnparsedShape,
  normalizeOpCarrier,
  normalizeProbeOutcome,
  normalizeAirborneMatch,
  normalizeStarlinkStatus,
  classifyUserAgent,
  classifyRequest,
  classifyVisitSource,
  OWN_OPENSEARCH_UTM,
  classifyReferringSite,
  classifySearchEngine,
  classifyFetchDest,
  classifyActivation,
  classifyMarket,
  classifyPreload,
  classifyLookupCaller,
  normalizeLookupCaller,
  normalizeFlightStatus,
  type ListReach,
  normalizeListAsked,
  normalizeListOrder,
  normalizeListReach,
  normalizeListRows,
  normalizeLookupShedReason,
  normalizeExtVersion,
  classifyFetchPurpose,
  requestClientTags,
  mcpClientTags,
  classifyMcpClient,
  isOwnMonitorAgent,
  bucketDaysOut,
  normalizeLegMatch,
  normalizeLegReason,
  normalizeMcpErrorReason,
  normalizeLegEffect,
  normalizeEquipmentCodeTag,
} from "./metrics";
export type { BodyOutcome, LookupCaller, LookupShedReason, Tags } from "./metrics";
export { homeArrival, landingTags } from "./landing";
