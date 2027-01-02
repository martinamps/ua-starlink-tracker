// Shared types for the application

import type { SUBFLEET_KEY_LIST } from "./airlines/registry";
import type { FirstReadTakeBackReason } from "./database/first-read";
import type { AirlineChartCount } from "./database/roster";
import type { ShopExitColumns, ShopExitFacts, ShopExitTimelineColumns } from "./database/shop-exit";
import type { EquippedTier } from "./database/sql/equipped";
import type { UncountedReason } from "./database/sql/listed-not-counted";

// Derived from the registry's literal key list (which tests/vocabulary.test.ts
// pins against the runtime-derived SUBFLEET_KEYS) — no third copy to drift.
export type SubfleetKey = (typeof SUBFLEET_KEY_LIST)[number] | "unknown";

export interface Aircraft {
  Aircraft: string;
  WiFi: string;
  sheet_gid: string;
  sheet_type: string;
  /** NULL for type-settled rows — renderers must not interpolate it raw. */
  DateFound: string | null;
  TailNumber: string;
  OperatedBy: string;
  fleet: SubfleetKey;
  /** Sheet read only, never stored: the type a mainline row's tab names
   * (mainlineTabAircraft), the last fallback for a tail with no other type. */
  tab_aircraft?: string;
  /** A mainline row's subfleet code ("21C"), stored as sheet_subfleet; "" on
   * other rows (mainlineSubfleetCode). */
  sheet_subfleet?: string;
}

export interface Flight {
  id: number;
  tail_number: string;
  flight_number: string;
  departure_airport: string;
  arrival_airport: string;
  departure_time: number;
  arrival_time: number;
  last_updated: number;
  airline: string;
}

export interface FleetStats {
  express: FleetMetrics;
  mainline: FleetMetrics;
}

export type RolloutStatus = "complete" | "phase_done" | "in_progress";

export interface PerAirlineStat {
  code: string;
  name: string;
  starlink: number;
  /** Published fleet size — the denominator every surface must divide by. */
  total: number;
  /** Tails we actually hold rows for. Smaller than `total`; the gap is a
   * coverage signal, NOT a denominator. Dividing by it makes the hub quote a
   * higher percentage than the airline's own tracker for the same airline. */
  fleetTotal?: number;
  installs30d?: number;
  status?: RolloutStatus;
  statusLabel?: string;
  phaseNote?: string;
  accentColor?: string;
  /** uiAccent(brand): the tint to use for text and marks on the dark page. */
  accentText?: string;
  href?: string;
  /** The airline's own chart over its whole programme, partners' aircraft
   * included (programmeHeadlineWithChart), where it counts more than the
   * tails named. Only the hub home sets it, to print beside the row's count. */
  airlineCount?: AirlineChartCount | null;
  /** The airline's own chart over the aircraft it operates itself, the ones
   * `starlink` and `total` count, where it counts more of them. While it is
   * set it is the row's figure (rowLead) and `starlink` stands beneath it. */
  operatedCount?: AirlineChartCount | null;
  /** The date of `starlink` (getCountedAt): beside a figure of another day
   * the two each say their own. */
  countedAt?: string | null;
}

/** The shop-exit columns ride along (sql/equipped.ts shopExitColumnsSql) where
 * the install log reads them, for the note a count standing on an exit needs. */
export interface RecentInstall extends Partial<ShopExitColumns>, ShopExitTimelineColumns {
  airline: string;
  TailNumber: string;
  Aircraft: string;
  OperatedBy: string;
  DateFound: string;
  /** Unix seconds of the one Starlink read the tail is counted on, while that
   * count waits for the next read (database/first-read.ts); null otherwise. */
  first_read_at?: number | null;
  /** Unix seconds when our checks settled the listing on Starlink; null when
   * they haven't, or did before the stamp was kept. */
  starlink_settled_at?: number | null;
  /** The tier the one rule gives the counted tail (sql/equipped.ts equippedTier). */
  tier?: EquippedTier;
  /** Unix seconds since when the community sheet lists an unverified plane:
   * listedSinceSql (sql/listed-not-counted.ts). */
  listed_since?: number | null;
  /** How many of our checks read Starlink on a plane they haven't settled on,
   * as its own page counts them; null on a settled one. */
  starlink_reads?: number | null;
}

/** A sheet listing our own check has not confirmed: shown apart, never counted. */
export interface ReportedInstall extends RecentInstall {
  /** Why it isn't counted (database/sql/listed-not-counted.ts). */
  reason: UncountedReason;
  /** The reading our check holds against the listing; null while it awaits a check. */
  observed_wifi: string | null;
  /** Unix seconds of that reading's last write; null without one, and on rows that predate the column. */
  observed_at: number | null;
  /** Unix seconds of our newest clean read of the tail; null without one. */
  last_read_at: number | null;
  /** Clean reads of ours since the day the listing was first seen. */
  checks_since_listed: number;
  /** What that newest read showed. */
  last_read_wifi: string | null;
  /** Our checks' settled word that the plane has another system, whether or not
   * that is why the listing isn't counted; null without one. */
  settled_wifi: string | null;
  /** How many of our checks read Starlink on it, as its own page counts them. */
  starlink_reads: number;
  /** Its own page says "Not confirmed", and so do its flights
   * (getUnconfirmedListing); false where they say "No". */
  unconfirmed: boolean;
  /** Unix seconds when a first-read count of this tail was taken back; null if none was. */
  first_read_taken_back_at?: number | null;
  /** Why it was: our later read named another provider, the sheet dropped the
   * row, or our checks settled the tail on no Wi-Fi. */
  first_read_taken_back_reason?: FirstReadTakeBackReason | null;
  /** The ferry out of a fit line a count of this tail stood on until its five
   * days ran out with no Starlink read (sql/equipped.ts, evidence 7); null if none did. */
  shop_exit_taken_back?: ShopExitFacts | null;
  /** DateFound is a bulk import's day, not a find, so the listing may be older
   * (TailListing.foundApprox's rule). Set only where asked for: the page panel. */
  found_approx?: boolean;
  /** Unix seconds when the sheet's listing that stands was first read; null on
   * one from before that was kept. Set only for the page panel, as are the next two. */
  listed_at?: number | null;
  /** On its first day on the sheet, never listed before (listingsOnFirstDay). */
  first_day?: boolean;
  /** Unix seconds of our copy of the progress workbook that has the plane in
   * the shop or awaiting verification; null when our newest copy doesn't. */
  workbook_read_at?: number | null;
}

/**
 * What a flight says of its plane where the plane's own page gives neither a
 * yes nor a no: the fleet sheet lists it and our check doesn't agree, or the
 * progress sheet has it as fitted and awaiting verification (`awaiting`).
 */
export type UnconfirmedListing = Pick<
  ReportedInstall,
  "TailNumber" | "observed_wifi" | "settled_wifi" | "last_read_at" | "last_read_wifi"
> & { awaiting?: true };

/** A newly equipped tail's first observed revenue departure (first_flights). */
export interface FirstFlight {
  tail_number: string;
  airline: string;
  flight_number: string;
  origin: string;
  destination: string;
  departed_at: number;
  recorded_at: number;
}

interface FleetMetrics {
  total: number;
  starlink: number;
  unverified: number;
  percentage: number;
}

export interface ApiResponse {
  totalCount: number;
  starlinkPlanes: Aircraft[];
  /** The site's stamp, held back while any source behind its pages is quiet. */
  lastUpdated: string;
  /** The date of the counts (database/count-date.ts). */
  countedAt: string | null;
  /** Per-airline subfleet split; null on the hub (no cross-airline aggregate). */
  fleetStats: FleetStats | null;
  flightsByTail: Record<string, Flight[]>;
  /** Tails in `starlinkPlanes` counted on a listing our own checks could have
   * verified and haven't; empty where no check of ours reads Wi-Fi. */
  unverifiedTails: string[];
}

// Fleet discovery types
export type FleetSource =
  | "fr24"
  | "spreadsheet"
  | "ha_seed"
  | "as_seed"
  | "canary"
  | "flyertalk_qr"
  | "flyertalk_as"
  | "flyertalk_af"
  // Our own flight data saw the tail flying a United number (sighted-tails.ts).
  | "sighting"
  // Only the community sheet's Future tab names it (future-tails.ts).
  | "sheet_future"
  // The government's monthly flight file names it on a partner's United flights
  // (bts-tails.ts).
  | "bts";
export type StarlinkStatus = "confirmed" | "negative" | "unknown";

export interface FleetAircraft {
  id?: number;
  tail_number: string;
  aircraft_type: string | null;

  // Source tracking
  first_seen_source: FleetSource;
  first_seen_at: number;
  last_seen_at: number;

  // Fleet info
  fleet: SubfleetKey;
  operated_by: string | null;

  // Verification state
  starlink_status: StarlinkStatus;
  verified_wifi: string | null;
  verified_at: number | null;

  // Discovery scheduling
  discovery_priority: number;
  next_check_after: number;
  check_attempts: number;
  last_check_error: string | null;
  rts_until?: number | null;
  adsb_last_airborne?: number | null;
  gap_pulled_at?: number | null;
  /** 1 while the row stands on our own sightings, the sheet's Future tab or the
   * government's flight file alone (sighted-tails.ts, future-tails.ts, bts-tails.ts). */
  sighting_only?: number | null;
}

// ============ /fleet page data ============

/** `starlink_listed` is equipped on the one definition (sql/equipped.ts
 * "listed") but not yet observed carrying Starlink, so it counts inside every
 * Starlink total while staying visibly unconfirmed. */
export type WifiProvider =
  | "starlink"
  | "starlink_listed"
  | "viasat"
  | "panasonic"
  | "thales"
  | "none"
  | "unknown";
export type BodyClass = "regional" | "narrowbody" | "widebody";

export interface FleetTail {
  tail: string;
  type: string; // raw aircraft_type
  family: string; // normalized family
  provider: WifiProvider;
  fleet: SubfleetKey;
  verified_at: number | null;
  /** The roster's airline, where it can differ from the page's: Alaska's
   * /fleet lists Hawaiian's partner jets, which have no page on its host. */
  airline?: string;
  /** Only on an "unknown" tail our checks have read: the newest check's
   * provider, how many checks, and whether any read Starlink. A label, never
   * a bucket: the provider above is what every count reads. */
  read?: { wifi: string; checks: number; starlink: boolean };
}

export interface FleetFamily {
  family: string;
  body: BodyClass;
  total: number;
  starlink: number;
  tails: FleetTail[];
  /** Shown on /fleet but omitted from every denominator. */
  outsideProgramme?: { label: string };
}

export interface FleetCarrier {
  name: string;
  confirmed: number;
  total: number;
  pct: number;
  /** The catch-all row: express tails whose operator field names no regional
   * carrier. Always sorted last. */
  unattributed?: boolean;
}

/**
 * One Starlink leg the stored schedule has under way at the pulse's asOf, or
 * leaving within the hour after it (so a cached page can bring it in on time).
 * Times are scheduled ones from the flight feed: no delay, diversion or
 * cancellation shows here, and any position drawn from them is an estimate.
 */
export interface ScheduledAirborneLeg {
  tail: string;
  airline: string;
  /** The marketed number ("UA5212"), as the rest of the site prints it. */
  flightNumber: string;
  /** /check-flight/{flightNumber} serves. */
  linkable: boolean;
  origin: string;
  destination: string;
  departure: number;
  /** Cut back to the same tail's next departure where the stored legs overlap:
   * one plane is never drawn twice. */
  arrival: number;
  aircraftType: string | null;
}

export interface FleetPulse {
  /** Equipped tails the schedule has in the air at asOf, each counted once:
   * off the ground by utils/airborne-window.ts, not merely past their gate time. */
  now: number;
  /** In the air every half hour from asOf to `through`. */
  sparkline: number[];
  /** The second of the line's last sample: asOf when there is no line. */
  through: number;
  peak: number;
  totalHours: number;
  /** The second the pulse was computed for. */
  asOf: number;
  /** The last second `legs` covers: a departure after it isn't in them. */
  until: number;
  /** Departure order. */
  legs: ScheduledAirborneLeg[];
}

export interface InstallPaceWeek {
  weekStart: string;
  installs: number;
}

export interface InstallPace {
  weeks: InstallPaceWeek[];
  express: { starlink: number; total: number };
  mainline: { starlink: number; total: number };
  mainlinePaceWk: number;
  remainingMainline: number;
  projectedFinishMonth: string | null;
}

export interface FleetPageData {
  pulse: FleetPulse;
  families: FleetFamily[];
  carriers: FleetCarrier[];
  bodyClass: Record<BodyClass, Record<WifiProvider, number>>;
  allTails: FleetTail[];
  totalFleet: number;
  totalStarlink: number;
  /** The same two figures per airline, so a page over several airlines can
   * keep those known by aircraft type out of its total. */
  byAirline: Array<{ code: string; starlink: number; total: number }>;
  /** null on the hub site — install pace is a single-airline narrative. */
  installPace: InstallPace | null;
  /** Per-type install pipeline rows (empty until the fleet-progress job has run). */
  progress: FleetProgressRow[];
  /** Officially-reported fleet/Starlink figures (single-airline pages only). */
  anchors: FleetAnchorRow[];
  /** Per-tail pipeline states (empty until the color-grid ingest has run and validated). */
  progressTails: FleetProgressTailRow[];
  /** Recent pipeline transitions + newly counted planes, newest first. */
  movements: FleetMovement[];
  /** Sheet-listed tails no count includes, with the reason (United's page only). */
  sheetReported: ReportedInstall[];
  /** The sheet's Starlink hangar notes for tails that are not equipped. */
  sheetFitting: SheetModNote[];
  /** United planes counted on a ferry out of a fit line that left in the last
   * 14 days, newest first, each with its dated account (getRecentShopExits). */
  shopExits: ShopExitRow[];
  /** United planes seen leaving a fit line that no list names yet, shown as
   * likely and never counted (getLikelyShopExits). */
  likelyExits: LikelyShopExitRow[];
}

/** A plane seen leaving a fit line that no list names, for the likely lists. */
export interface LikelyShopExitRow extends Partial<ShopExitColumns> {
  tail: string;
  aircraft: string | null;
  shop_exit_family: string | null;
  /** Our first clean Starlink read of it on united.com since the exit was seen; null while none. */
  read_starlink_at: number | null;
}

/** A plane counted on its shop exit, for the pipeline's list. */
export interface ShopExitRow extends Partial<ShopExitColumns>, ShopExitTimelineColumns {
  tail: string;
  aircraft: string | null;
}

/** One per-type row of the install pipeline (United Fleet Site progress workbooks). */
export interface FleetProgressRow {
  airline: string;
  segment: string;
  type_code: string;
  total: number | null;
  starlink_complete: number | null;
  in_mod: number | null;
  verification_needed: number | null;
  sheet_updated: string | null;
  fetched_at: number;
}

export type FleetProgressTailState = "in_mod" | "verification_needed" | "scheduled";

/** One tail currently in the install pipeline, decoded from the progress
 * workbooks' cell colors (Sheets API grid read, not the CSV export). */
export interface FleetProgressTailRow {
  airline: string;
  segment: string;
  type_code: string;
  tail: string;
  state: FleetProgressTailState;
  /** Mod-line station (e.g. MLB, HKG) when the cell color maps to one. */
  mod_location: string | null;
  sheet_updated: string | null;
  fetched_at: number;
}

/**
 * A Starlink hangar note from the mainline fleet sheet, parsed strictly
 * (utils/sheet-mod-note.ts). Dates are YYYY-MM-DD and the sheet's own.
 */
export interface SheetModNote {
  airline: string;
  tail: string;
  /** Three-letter station code as the sheet types it. */
  station: string;
  /** The day the jet went in; for an induction note, the day it is due in. */
  started: string;
  /** The sheet's estimated return to service; null when it gives none. */
  due_back: string | null;
  /** The sheet itself doubts this is a Starlink fit ("SL?", "STC"). */
  unsure: boolean;
  /** The jet is due in for induction on `started`: its work has not begun. */
  induction?: boolean;
  /** The last day the note speaks for the tail. */
  holds_until: string;
  read_at: number;
}

export type PipelineEventKind = "entered_mod" | "to_verification" | "queued";

/** One observed install-pipeline transition, diffed between daily grid reads. */
export interface PipelineEventRow {
  airline: string;
  tail: string;
  type_code: string;
  segment: string;
  event: PipelineEventKind;
  mod_location: string | null;
  observed_at: number;
}

/** One line of the movements feed: pipeline transitions merged with newly
 * counted planes, "confirmed" or "listed" by their tier (sql/equipped.ts
 * equippedTier), so a line says what the plane's own page says. */
export interface FleetMovement {
  date: string; // YYYY-MM-DD
  tail: string;
  type_code: string;
  kind: PipelineEventKind | "confirmed" | "listed";
  mod_location: string | null;
}

/** An officially-reported fleet/Starlink figure from an SEC filing. */
export interface FleetAnchorRow {
  airline: string;
  as_of_date: string;
  scope: string;
  metric: string;
  value: string;
  source_form: string;
  source_url: string;
  added_at: number;
}

/** A filing the SEC watcher has already surfaced for review. */
export interface SecFilingRow {
  accession: string;
  cik: string;
  company: string;
  form: string;
  filed_date: string;
  primary_doc_url: string;
  seen_at: number;
}

/** Aggregates kept from one month of BTS FGK data (raw per-flight rows are not stored). */
export interface BtsMonthAggregates {
  rows: number;
  operators: Array<{
    op_carrier: string;
    flights: number;
    performed: number;
    distinct_tails: number;
  }>;
  tails: Array<{ tail_number: string; op_carrier: string; departures: number }>;
  routes: Array<{ origin: string; dest: string; performed: number }>;
  /** Who flew each number ("UA4926"): a number two carriers flew has a row for each. */
  flights: Array<{ flight_number: string; op_carrier: string; flights: number }>;
}

/** One ADS-B shadow sweep (aggregate row; observations carry the per-aircraft detail). */
export interface AdsbSweepRecord {
  swept_at: number;
  provider: string;
  requests: number;
  latency_ms: number;
  tails_queried: number;
  observed: number;
  airborne: number;
  matched: number;
  mismatched: number;
  no_assignment: number;
  no_callsign: number;
  non_revenue: number;
  low_speed: number;
}

/** One aircraft seen during an ADS-B shadow sweep. */
export interface AdsbObservationRecord {
  id?: number;
  observed_at: number;
  tail_number: string;
  callsign: string | null;
  hex: string | null;
  airborne: number;
  ground_speed: number | null;
  lat: number | null;
  lon: number | null;
  aircraft_type: string | null;
  provider: string;
  /** match | mismatch | no_assignment | no_callsign | non_revenue | low_speed; null on-ground. */
  shadow_result: string | null;
  assigned_flight: string | null;
  /** Airport the aircraft was reported on the ground at; absent or null when
   * airborne, unplaced, or written before the column existed. */
  ground_airport?: string | null;
}

/** One tracked tail's slice of the FAA Releasable Aircraft Registry. */
export interface FaaRegistryRow {
  tail_number: string;
  mode_s_hex: string | null;
  serial: string | null;
  year_mfr: string | null;
  /** MASTER status code ("V" = valid) or "NOT_IN_MASTER". */
  faa_status: string;
  registrant: string | null;
  faa_model: string | null;
  expiration_date: string | null;
  dereg_date: string | null;
  last_refreshed: number;
}

export interface RouteScheduleRow {
  origin: string;
  destination: string;
  departures: number;
  flight_numbers: number;
  next_departure: number;
}

export interface RouteSchedule {
  rows: RouteScheduleRow[];
  /** All departures matching the window/predicate — not capped by the row LIMIT. */
  totalDepartures: number;
  windowLabel: string;
}

export type AirportDeparture = { airport: string; count: number };
export type AirportDepartures = {
  rows: AirportDeparture[];
  windowLabel: string;
};

export interface FleetDiscoveryStats {
  /** Programme roster: the same denominator the pages print. */
  total_fleet: number;
  /** Roster tails outside the programme: checked, never part of the total. */
  outside_programme: number;
  verified_starlink: number;
  verified_non_starlink: number;
  pending_verification: number;
  discovered_not_in_spreadsheet: number;
  recent_discoveries: Array<{
    tail_number: string;
    aircraft_type: string | null;
    verified_wifi: string | null;
    verified_at: number | null;
    first_seen_source: FleetSource;
  }>;
}

// ============ /fleet/{slug} aircraft-type pages ============

export type AircraftVerdictKind =
  | "all"
  | "all_checked"
  | "most"
  | "some"
  | "verifying"
  | "installing"
  | "none"
  | "official_none"
  | "not_in_programme"
  | "unknown";

export interface AircraftTypeVariant {
  label: string;
  total: number;
  starlink: number;
}

export interface AircraftTypeInstall {
  tail: string;
  /** YYYY-MM-DD — first organic sighting with Starlink. */
  date: string;
}

export interface AircraftTypePipelineRow {
  type_code: string;
  label: string;
  total: number;
  starlink_complete: number;
  in_mod: number;
  verification_needed: number;
}

/** The type's slice of the United fleet progress sheet, summed over its codes. */
export interface AircraftTypePipeline {
  total: number;
  starlink_complete: number;
  in_mod: number;
  verification_needed: number;
  /** YYYY-MM-DD the sheet's own "Updated" stamp names, oldest of the type's
   * columns (utils/sheet-stamp.ts); null when a stamp doesn't read. */
  sheet_day: string | null;
  fetched_at: number;
  rows: AircraftTypePipelineRow[];
  tails: FleetProgressTailRow[];
  movements: FleetMovement[];
}

export interface AircraftTypeRoute {
  origin: string;
  destination: string;
  departures: number;
  /** /route-planner permalink, only when that URL serves. */
  href: string | null;
}

export interface AircraftTypeFlightNumber {
  flightNumber: string;
  /** Tail-days this flight number was observed on the type (30-day window). */
  observations: number;
  /** Share of the flight number's observed tail-days that were on this type. */
  share: number;
  href: string;
}

export interface AircraftTypePageData {
  airline: string;
  family: string;
  /** Same counting path as the /fleet family row and /api/fleet-summary. */
  total: number;
  /** Observed carrying Starlink. */
  starlink: number;
  /** Equipped on the one definition: `starlink` plus the listed-but-unconfirmed
   * tails, so it equals the /fleet family row and MCP get_fleet_stats. */
  equipped: number;
  providers: Record<WifiProvider, number>;
  checked: number;
  knownOther: number;
  unchecked: number;
  /** Of `unchecked`, the planes our checks have read but no reading settles
   * (FleetTail.read): counted there, and worded apart from a plane never read. */
  unsettled: number;
  tails: FleetTail[];
  starlinkTails: FleetTail[];
  variants: AircraftTypeVariant[] | null;
  /** Equipped, but no observation of Starlink on the tail yet. */
  listedAwaitingVerification: string[];
  firstSeen: string | null;
  recentInstalls: AircraftTypeInstall[];
  pipeline: AircraftTypePipeline | null;
  /** The airline's own per-type count from its install tracker (Alaska),
   * read daily; null where the airline publishes none. */
  officialTracker?: {
    count: number;
    /** The airline's own count of the type, not our list's. */
    total: number;
    all: boolean;
    asOf: string;
    sourceLabel: string;
    url: string;
  } | null;
  routes: AircraftTypeRoute[];
  routeTotals: { departures: number; pairs: number };
  flightNumbers: AircraftTypeFlightNumber[];
  /** "starlink_only" where the verifier logs Starlink tails only (Alaska). */
  flightNumbersScope: "all" | "starlink_only";
  lastmodIso?: string;
  /** Newest row in the airline's check log, failed checks included (unix
   * sec): the log's own "now", for rules that measure how old something is. */
  logClock: number | null;
  /** The type is outside the airline's Starlink programme. */
  outsideProgramme?: { label: string };
  /** Each subfleet of this type the airline announced with Starlink
   * (announced-subfleets.ts), with our tails the fleet sheet lists in it. */
  subfleets?: Array<{ code: string; tails: string[] }>;
}
